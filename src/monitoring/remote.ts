// Node-only, apply-only SSH transport for the agent installer: the `Remote` seam in installer.ts.
// One fixed bundled script (remote-script.ts) runs per call; the caller picks only a fixed
// operation and a typed payload, which travels over stdin. Hosts come from trusted desired state
// and need an independently pinned host key (no trust on first use). SSH goes through Cloudflare
// Access with the service token in the child's environment only; the deployment key and pinned
// keys live in private temporary files removed in `finally`. Results are typed codes: remote
// output, stderr and credentials never leave this module.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { canonicalJson, configHash, type ConfigHashInput } from "./canonical.js";
import {
  REMOTE_OPERATIONS, SSH_READY_MS,
  type Remote, type RemoteFailure, type RemoteOperation, type RemotePayloads, type RemoteRelease, type RemoteStatus,
} from "./installer.js";
import type { AgentIdentity, AgentState } from "./plan.js";
import { isVerifiedBinary, type VerifiedBinary } from "./release.js";
import { MAX_CLOCK_SKEW_MS } from "./worker-contract.js";
import {
  MAX_BINARY_BYTES, MAX_CONFIG_BYTES, MAX_CREDENTIALS_BYTES, MAX_HEADER_BYTES, MIN_BINARY_BYTES, REMOTE_SCRIPT, SSH_USER, remoteCommand,
} from "./remote-script.js";
import type { AgentArch, ReleaseManifest } from "./types.js";

/** One readiness probe attempt; attempts repeat until SSH_READY_MS (180 s) has passed. */
export const SSH_ATTEMPT_MS = 45_000;
/** A whole mutating operation: transfer (≤240 s), validation, local readiness (≤120 s) and a restore. */
export const OPERATION_TIMEOUT_MS = 600_000;
const CONNECT_TIMEOUT_SECONDS = 20;
const RETRY_FIRST_MS = 5_000;
const RETRY_MAX_MS = 30_000;
const CHUNK_BYTES = 1024 * 1024;
const MAX_STDOUT_BYTES = 16 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;
const MAX_KNOWN_HOSTS_BYTES = 256 * 1024;

const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const HEX64 = /^[0-9a-f]{64}$/;
const BOOT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TOKEN = /^[A-Za-z0-9_.~-]{32,256}$/;
const ACCESS_VALUE = /^[A-Za-z0-9._-]{16,256}$/;
const EXECUTABLE = /^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/;
const OPENSSH_KEY = /^-----BEGIN OPENSSH PRIVATE KEY-----\n(?:[A-Za-z0-9+/=]{1,100}\n){1,200}-----END OPENSSH PRIVATE KEY-----\n$/;
const HOST_KEY_TYPES = new Set(["ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "ssh-rsa"]);
/** OpenSSH's own messages: used only to classify an exit 255 before the script began. */
const HOST_KEY_FAILURE = /host key verification failed|remote host identification has changed|host key for \S+ has changed|no \S+ host key is known|no matching host key type found/i;
const CONFIG_FIELDS = ["credentialGeneration", "mode", "node", "service", "settings", "v", "version", "workloads"].join();

/** Scoped enrollment material for one node's credentials.env (T15 prepares it). */
export interface AgentCredentials {
  coordinatorOrigin: string;
  otlpOrigin: string;
  coordinatorToken: string;
  otlpToken: string;
  /** Required when the node's config enables traces. */
  receiverToken?: string;
  credentialGeneration: number;
}

/** T14-D `withVerifiedAgent`: stages the reviewed release and verifies it with T13 before `use`. */
export type WithVerifiedAgent = <T>(manifest: ReleaseManifest, arch: AgentArch, use: (binary: VerifiedBinary) => Promise<T>) => Promise<T>;

export interface RunRequest {
  file: string;
  args: readonly string[];
  /** The complete child environment: nothing is inherited from this process. */
  env: Readonly<Record<string, string>>;
  input: AsyncIterable<Uint8Array>;
  timeoutMs: number;
}
export interface RunResult {
  /** Exit code; null when killed. */
  code: number | null;
  /** Bounded. Parsed into typed fields only. */
  stdout: string;
  /** Bounded. Used only to recognise an SSH host-key failure; never returned or logged. */
  stderr: string;
  timedOut: boolean;
}
export type ProcessRunner = (request: RunRequest) => Promise<RunResult>;

export interface SshRemoteOptions {
  /** Trusted desired state: node -> Access SSH route. Include pinned cleanup tombstones until removal succeeds. */
  targets: ReadonlyMap<string, string>;
  /** MONITORING_KNOWN_HOSTS: independently verified host keys, one `<node> <type> <base64>` per line. */
  knownHosts: string;
  /** MONITORING_SSH_KEY: the deployment private key (OpenSSH format). */
  sshKey: string;
  /** MONITORING_ACCESS_ID / MONITORING_ACCESS_SECRET: the derived `infra-monitoring` service token. */
  accessClientId: string;
  accessClientSecret: string;
  /** SSH login user for the deployment key: root, or a user allowed `sudo -n`. */
  user: string;
  /** Stages the T13-verified binary for install and upgrade (production: download.ts withVerifiedAgent). */
  withVerifiedAgent: WithVerifiedAgent;
  /** This node's fresh credentials.env material, required for install, upgrade and reload. Issued per
   * (service, node, credentialGeneration, configHash): configHash binds service, node and generation, so this
   * is the same credential whose verifier the Worker deployer resolves with
   * credentials.verifier(service, node, generation, configHash). Idempotent per issued token while it is live,
   * not per key forever: a credential revoked during removal is never re-issued, and a reinstall after
   * revocation gets a new token for the same (node, credentialGeneration, configHash) key. */
  enrollment?: (node: string, credentialGeneration: number, configHash: string) => Promise<AgentCredentials | undefined>;
  /** One line for the sealed log when the agent could not be staged: download.ts's fixed text, never a secret. */
  trace?: (line: string) => void;
  /** Test seams. */
  runner?: ProcessRunner;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  sshPath?: string;
  cloudflaredPath?: string;
  tmpRoot?: string;
}

export interface PinnedHostKey {
  readonly type: string;
  readonly key: string;
}

const failure = (code: RemoteFailure): RemoteStatus => ({ ok: false, code });
const same = (a: AgentIdentity, b: AgentIdentity) => a.version === b.version && a.configHash === b.configHash;
const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function blobType(key: string): string | undefined {
  const blob = Buffer.from(key, "base64");
  if (blob.toString("base64") !== key || blob.length < 4) return undefined;
  const size = blob.readUInt32BE(0);
  return size >= 1 && size <= 64 && blob.length >= 4 + size ? blob.subarray(4, 4 + size).toString("latin1") : undefined;
}

/** Plain pinned keys only: no hashed names, patterns, markers or keys whose blob names another type. */
export function parseKnownHosts(text: string): Map<string, PinnedHostKey[]> {
  const malformed = () => new Error("MONITORING_KNOWN_HOSTS must hold only plain `<node> <type> <key>` lines");
  if (typeof text !== "string" || text.length > MAX_KNOWN_HOSTS_BYTES) throw malformed();
  const pins = new Map<string, PinnedHostKey[]>();
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const fields = line.split(/[ \t]+/);
    if (fields.length !== 3) throw malformed();
    const [host, type, key] = fields as [string, string, string];
    if (!DOMAIN.test(host) || !HOST_KEY_TYPES.has(type) || key.length > 8192 || !/^[A-Za-z0-9+/]+={0,2}$/.test(key) || blobType(key) !== type) {
      throw malformed();
    }
    const keys = pins.get(host) ?? [];
    if (!keys.some((k) => k.type === type && k.key === key)) keys.push({ type, key });
    pins.set(host, keys);
  }
  return pins;
}

/** Mirrors the agent's hostevents.Needed: the root helper runs only for selected Docker inputs. */
export function helperSelected(input: ConfigHashInput): boolean {
  const d = input.settings.diagnostics;
  const c = input.settings.checks;
  return input.workloads.length > 0 && !!(d.docker_events || d.container_logs || d.gunicorn_logs
    || c.container_restart?.enabled || c.restart_loop?.enabled || c.memory_high?.enabled);
}

/** The exact credentials.env the agent accepts, or undefined. */
export function renderCredentials(c: AgentCredentials, input: ConfigHashInput): string | undefined {
  if (!isRecord(c)) return undefined;
  const origin = (v: unknown) => typeof v === "string" && v.startsWith("https://") && DOMAIN.test(v.slice("https://".length));
  const token = (v: unknown) => typeof v === "string" && TOKEN.test(v);
  if (!origin(c.coordinatorOrigin) || !origin(c.otlpOrigin) || !token(c.coordinatorToken) || !token(c.otlpToken)) return undefined;
  if (c.receiverToken !== undefined && !token(c.receiverToken)) return undefined;
  if (input.settings.diagnostics.traces?.enabled && c.receiverToken === undefined) return undefined;
  const tokens = [c.coordinatorToken, c.otlpToken, ...(c.receiverToken !== undefined ? [c.receiverToken] : [])];
  if (new Set(tokens).size !== tokens.length) return undefined;
  if (!Number.isSafeInteger(c.credentialGeneration) || c.credentialGeneration !== input.credentialGeneration) return undefined;
  const text = [
    `COORDINATOR_ORIGIN=${c.coordinatorOrigin}`, `OTLP_ORIGIN=${c.otlpOrigin}`,
    `COORDINATOR_TOKEN=${c.coordinatorToken}`, `OTLP_TOKEN=${c.otlpToken}`,
    ...(c.receiverToken !== undefined ? [`RECEIVER_TOKEN=${c.receiverToken}`] : []),
    `CREDENTIAL_GENERATION=${c.credentialGeneration}`, "",
  ].join("\n");
  return Buffer.byteLength(text) <= MAX_CREDENTIALS_BYTES ? text : undefined;
}

/** The exact canonical public config for this node, hashing to configHash, as config.yaml (JSON is YAML). */
function exactConfig(node: string, payload: Partial<RemoteRelease>) {
  const { version, configHash: hash, config } = payload;
  if (typeof version !== "string" || version.length > 32 || !VERSION.test(version) || typeof hash !== "string" || !HEX64.test(hash)) return undefined;
  if (typeof config !== "string" || config.length > MAX_CONFIG_BYTES) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(config);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || Object.keys(parsed).sort().join() !== CONFIG_FIELDS) return undefined;
  const input = parsed as unknown as ConfigHashInput;
  try {
    if (canonicalJson(input) !== config || configHash(input) !== hash) return undefined;
  } catch {
    return undefined;
  }
  if (input.version !== version || input.node !== node || !Array.isArray(input.workloads)) return undefined;
  const yaml = `${canonicalJson({ ...input, configHash: hash })}\n`;
  return Buffer.byteLength(yaml) <= MAX_CONFIG_BYTES ? { input, yaml } : undefined;
}

function frame(fields: Array<[string, string]>): Buffer {
  const header = fields.map(([key, value]) => `${key}=${value}\n`).join("");
  if (header.length > MAX_HEADER_BYTES || !/^[\n\x20-\x7e]*$/.test(header)) throw new Error("invalid header");
  return Buffer.from(`${String(header.length).padStart(4, "0")}${header}`, "latin1");
}

async function readBinary(path: string): Promise<Buffer | undefined> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size < MIN_BINARY_BYTES || stat.size > MAX_BINARY_BYTES) return undefined;
      const data = await file.readFile();
      return data.length === stat.size ? data : undefined;
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

async function* chunks(parts: readonly Uint8Array[]): AsyncGenerator<Uint8Array> {
  for (const part of parts) for (let at = 0; at < part.length; at += CHUNK_BYTES) yield part.subarray(at, at + CHUNK_BYTES);
}

/** The default runner: argv only (no shell), bounded output, SIGKILL on timeout. */
export const spawnRunner: ProcessRunner = (request) => new Promise((done) => {
  // A private POSIX group includes the SSH ProxyCommand. Killing just SSH leaves the proxy
  // holding the token and the stderr pipe. This transport requires a Unix apply runner.
  const child = spawn(request.file, [...request.args], { env: { ...request.env }, stdio: ["pipe", "pipe", "pipe"], shell: false, detached: true });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let outBytes = 0, errBytes = 0, overflow = false, timedOut = false, settled = false;
  let drain: NodeJS.Timeout | undefined;
  const kill = () => {
    if (settled || !child.pid) return;
    try { process.kill(-child.pid, "SIGKILL"); }
    catch { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }
  };
  const timer = setTimeout(() => { timedOut = true; kill(); finish(null); }, request.timeoutMs);
  child.stdout.on("data", (chunk: Buffer) => {
    outBytes += chunk.length;
    if (outBytes > MAX_STDOUT_BYTES) {
      overflow = true;
      kill();
    } else out.push(chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    if (errBytes < MAX_STDERR_BYTES) err.push(chunk.subarray(0, MAX_STDERR_BYTES - errBytes));
    errBytes += chunk.length;
  });
  child.stdin.on("error", () => {});
  // The remote may stop reading early (a refusal); only a local input fault kills the child.
  const source = Readable.from((async function* () {
    try {
      yield* request.input;
    } catch {
      kill();
    }
  })());
  pipeline(source, child.stdin).catch(() => {});
  const finish = (code: number | null) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    clearTimeout(drain);
    source.destroy();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    done({ code, stdout: overflow ? "" : Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), timedOut });
  };
  child.once("exit", (code) => {
    if (settled) return;
    kill(); // Clean up any remaining proxy even if it no longer holds a pipe.
    drain = setTimeout(() => finish(code), 200);
  });
  child.once("error", () => { kill(); finish(null); });
  child.once("close", (code) => finish(code));
});

/** v1 has no removal-age policy. Never acknowledge cleanup while local evidence awaits review. */
export interface SshRemoteStatus extends RemoteStatus {
  retention?: "pending-manual";
}
export type SshTransportEvidence = { switchedAt: number } | { installedSha256: string } | { unchanged: true };

export interface SshRemote extends Remote {
  run<O extends RemoteOperation>(host: string, operation: O, payload: RemotePayloads[O]): Promise<SshRemoteStatus>;
  /** Read the original reply's bound proof. Reading status evidence pins the next reload on this node. */
  transportEvidence(reply: RemoteStatus): SshTransportEvidence | undefined;
}

type ScriptCode = "ok" | "absent" | "disabled" | "not-owned" | "unverified" | "not-ready" | "timeout" | "failed"
  | "removing" | "retention-pending" | "initializing";
type BoundEvidence = { bootId: string } & AgentIdentity & SshTransportEvidence;
interface Reply {
  code: ScriptCode;
  state?: AgentState;
  previous?: AgentIdentity;
  proof?: BoundEvidence | "unchanged";
}

function sameBoot(state: AgentState | undefined, proof: BoundEvidence): boolean {
  return state?.active === true && same(state, proof) && state.bootId === proof.bootId;
}

/** Strict protocol parse. Anything unexpected is `failed`; no remote text survives. */
function interpret(result: RunResult): Reply | "host-key" | "unreachable" {
  const lines = result.stdout.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines[0] !== "IAR-BEGIN") {
    if (result.code === 255 && HOST_KEY_FAILURE.test(result.stderr)) return "host-key";
    if (result.code === 255 || result.timedOut) return "unreachable";
    return { code: "failed" };
  }
  if (result.timedOut) return { code: "timeout" };
  const reply: Partial<Reply> = {};
  for (const line of lines.slice(1)) {
    let m: RegExpExecArray | null;
    if (reply.code) return { code: "failed" };
    if ((m = /^IAR-STATE (\S{1,32}) (\S{64}) (\S{1,128})$/.exec(line)) && !reply.state && VERSION.test(m[1]!) && HEX64.test(m[2]!) && BOOT_ID.test(m[3]!)) {
      reply.state = { version: m[1]!, configHash: m[2]!, bootId: m[3]!, active: true };
    } else if ((m = /^IAR-PREVIOUS (\S{1,32}) (\S{64})$/.exec(line)) && !reply.previous && VERSION.test(m[1]!) && HEX64.test(m[2]!)) {
      reply.previous = { version: m[1]!, configHash: m[2]! };
    } else if (!reply.proof && line === "IAR-UNCHANGED") {
      reply.proof = "unchanged";
    } else if (!reply.proof && (m = /^IAR-(SWITCH|INSTALLED) (\S{1,64}) (\S{1,32}) (\S{64}) (\S{1,128})$/.exec(line)) && VERSION.test(m[3]!) && HEX64.test(m[4]!) && BOOT_ID.test(m[5]!)) {
      const identity = { version: m[3]!, configHash: m[4]!, bootId: m[5]! };
      if (m[1] === "SWITCH" && /^[1-9][0-9]{3,14}$/.test(m[2]!)) {
        reply.proof = { ...identity, switchedAt: Number(m[2]) };
      } else if (m[1] === "INSTALLED" && HEX64.test(m[2]!)) {
        reply.proof = { ...identity, installedSha256: m[2]! };
      } else return { code: "failed" };
    } else if ((m = /^IAR-RESULT (ok|absent|disabled|not-owned|unverified|not-ready|timeout|failed|removing|retention-pending|initializing)$/.exec(line))) {
      reply.code = m[1] as ScriptCode;
    } else {
      return { code: "failed" };
    }
  }
  if (!reply.code || result.code !== 0) return { code: "failed" };
  if (reply.proof && (reply.code !== "ok" || !reply.state ||
    (reply.proof !== "unchanged" && !sameBoot(reply.state, reply.proof)))) return { code: "failed" };
  return reply as Reply;
}

function toStatus(operation: RemoteOperation, reply: Reply, target?: AgentIdentity): SshRemoteStatus {
  const previous = reply.previous ? { previous: reply.previous } : {};
  switch (reply.code) {
    case "retention-pending":
      return { ok: false, code: "failed", retention: "pending-manual" };
    case "removing":
    case "initializing":
      return failure("failed");
    case "ok":
      if (operation === "remove") return reply.state || reply.previous ? failure("failed") : { ok: true };
      if (!reply.state || (target && !same(reply.state, target))) return failure("failed");
      return { ok: true, current: reply.state, ...previous };
    case "absent":
      return (operation === "status" || operation === "remove") && !reply.state && !reply.previous ? { ok: true } : failure("failed");
    case "disabled":
      // Rollback with no kept pair: the owned units are stopped and nothing was restored.
      return operation === "rollback" && !target && !reply.state && !reply.previous ? { ok: true } : failure("failed");
    case "not-ready":
      return { ok: false, code: "not-ready", ...(reply.state ? { current: reply.state } : {}), ...previous };
    default:
      return failure(reply.code);
  }
}

interface Session {
  node: string;
  route: string;
  dir: string;
  keys: readonly PinnedHostKey[];
}
type ReloadFence = AgentIdentity & { installedSha256: string };
interface Deployment {
  operation: "install" | "upgrade" | "reload";
  target: AgentIdentity;
  release: Partial<RemoteRelease>;
  yaml: string;
  credentials: string;
  helper: boolean;
}

export function createSshRemote(options: SshRemoteOptions): SshRemote {
  const { user, accessClientId, accessClientSecret, withVerifiedAgent } = options;
  if (typeof user !== "string" || !SSH_USER.test(user)) throw new Error("The monitoring SSH user is invalid");
  if (typeof accessClientId !== "string" || !ACCESS_VALUE.test(accessClientId) || typeof accessClientSecret !== "string" || !ACCESS_VALUE.test(accessClientSecret)) {
    throw new Error("MONITORING_ACCESS_ID or MONITORING_ACCESS_SECRET is missing or malformed");
  }
  const key = typeof options.sshKey === "string" ? options.sshKey.replace(/\r\n/g, "\n").replace(/\n?$/, "\n") : "";
  if (key.length > 16 * 1024 || !OPENSSH_KEY.test(key)) throw new Error("MONITORING_SSH_KEY is missing or malformed");
  const pins = parseKnownHosts(options.knownHosts);
  const ssh = options.sshPath ?? "/usr/bin/ssh";
  const cloudflared = options.cloudflaredPath ?? "/usr/local/bin/cloudflared";
  if (!EXECUTABLE.test(ssh) || !EXECUTABLE.test(cloudflared)) throw new Error("The ssh or cloudflared path is invalid");
  const targets = new Map<string, string>();
  for (const [node, route] of options.targets) {
    if (typeof node !== "string" || typeof route !== "string" || !DOMAIN.test(node) || !DOMAIN.test(route)) {
      throw new Error("Monitoring SSH targets must be validated hostnames from desired state");
    }
    targets.set(node, route);
  }
  const runner = options.runner ?? spawnRunner;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const tmpRoot = resolve(options.tmpRoot ?? tmpdir());
  // OpenSSH interprets whitespace, ~, % and expansion tokens inside -o options.
  if (!EXECUTABLE.test(tmpRoot)) throw new Error("Unsafe temporary path for agent key files");
  const script = Buffer.from(REMOTE_SCRIPT, "latin1");
  const evidence = new WeakMap<RemoteStatus, { node: string; proof: BoundEvidence }>();
  const reloadFences = new Map<string, ReloadFence | null>();
  const env = (dir: string) => ({
    HOME: dir, PATH: "/usr/bin:/bin", SHELL: "/bin/sh", LC_ALL: "C",
    TUNNEL_SERVICE_TOKEN_ID: accessClientId, TUNNEL_SERVICE_TOKEN_SECRET: accessClientSecret,
  });

  function sshArgs(s: Session, operation: RemoteOperation): string[] {
    const algorithms = [...new Set(s.keys.flatMap((k) => (k.type === "ssh-rsa" ? ["rsa-sha2-512", "rsa-sha2-256"] : [k.type])))].join(",");
    const o = (setting: string) => ["-o", setting];
    return [
      "-F", "none", "-T", "-a", "-x",
      ...o("BatchMode=yes"),
      ...o("StrictHostKeyChecking=yes"),
      ...o(`UserKnownHostsFile=${join(s.dir, "known_hosts")}`),
      ...o("GlobalKnownHostsFile=/dev/null"),
      ...o(`HostKeyAlias=${s.node}`),
      ...o(`HostKeyAlgorithms=${algorithms}`),
      ...o("UpdateHostKeys=no"), ...o("CheckHostIP=no"), ...o("VerifyHostKeyDNS=no"),
      ...o(`IdentityFile=${join(s.dir, "id")}`), ...o("IdentitiesOnly=yes"), ...o("IdentityAgent=none"),
      ...o("ForwardAgent=no"), ...o("ForwardX11=no"), ...o("ClearAllForwardings=yes"),
      ...o("PasswordAuthentication=no"), ...o("KbdInteractiveAuthentication=no"), ...o("HostbasedAuthentication=no"),
      ...o("GSSAPIAuthentication=no"), ...o("PubkeyAuthentication=yes"), ...o("PreferredAuthentications=publickey"),
      ...o("NumberOfPasswordPrompts=0"), ...o("PermitLocalCommand=no"),
      ...o("ControlMaster=no"), ...o("ControlPath=none"), ...o("EscapeChar=none"), ...o("RequestTTY=no"),
      ...o(`ConnectTimeout=${CONNECT_TIMEOUT_SECONDS}`), ...o("ConnectionAttempts=1"),
      ...o("ServerAliveInterval=15"), ...o("ServerAliveCountMax=4"), ...o("LogLevel=ERROR"),
      ...o(`ProxyCommand=${cloudflared} access ssh --hostname %h`),
      "-l", user, "--", s.route, remoteCommand(operation, user),
    ];
  }

  const runScript = (s: Session, operation: RemoteOperation, parts: readonly Uint8Array[], timeoutMs: number) =>
    runner({ file: ssh, args: sshArgs(s, operation), env: env(s.dir), input: chunks([script, ...parts]), timeoutMs });

  /** Trusted SSH readiness: the status probe, retried only while the connection itself fails. */
  async function probe(s: Session): Promise<Reply | RemoteStatus> {
    const deadline = now() + SSH_READY_MS;
    for (let delay = RETRY_FIRST_MS; ; delay = Math.min(delay * 2, RETRY_MAX_MS)) {
      const remaining = deadline - now();
      if (remaining <= 0) return failure("timeout");
      const outcome = interpret(await runScript(s, "status", [frame([["op", "status"]])], Math.min(SSH_ATTEMPT_MS, remaining)));
      if (outcome === "host-key") return failure("host-key");
      if (outcome !== "unreachable" && outcome.code !== "initializing") return outcome;
      const wait = Math.min(delay, deadline - now());
      if (wait <= 0) return failure("timeout");
      await sleep(wait);
    }
  }

  function statusWithEvidence(node: string, ready: Reply): SshRemoteStatus {
    const status = toStatus("status", ready);
    if (!status.ok || !status.current) return status;
    const proof = ready.proof;
    if (!proof || proof === "unchanged" || !("installedSha256" in proof)) return failure("failed");
    evidence.set(status, { node, proof });
    return status;
  }

  async function once(s: Session, operation: RemoteOperation, parts: readonly Uint8Array[], target?: AgentIdentity): Promise<SshRemoteStatus> {
    const dispatchedAt = target ? now() : 0;
    const outcome = interpret(await runScript(s, operation, parts, OPERATION_TIMEOUT_MS));
    if (outcome === "host-key") return failure("host-key");
    if (outcome === "unreachable") return failure("timeout");
    const status = toStatus(operation, outcome, target);
    if (!target || !status.ok || !status.current) return status;
    const proof = outcome.proof;
    if (proof === "unchanged") {
      evidence.set(status, { node: s.node, proof: { ...status.current, unchanged: true } });
      return status;
    }
    if (!proof || !("switchedAt" in proof) || proof.switchedAt < dispatchedAt || proof.switchedAt > now() + MAX_CLOCK_SKEW_MS) return failure("failed");
    evidence.set(status, { node: s.node, proof });
    return status;
  }

  async function prepare(node: string, operation: Deployment["operation"], payload: Partial<RemoteRelease>): Promise<Deployment | RemoteStatus> {
    if (operation !== "reload" && ((payload.arch !== "linux-amd64" && payload.arch !== "linux-arm64") || typeof payload.sha256 !== "string" || !HEX64.test(payload.sha256))) {
      return failure("unverified");
    }
    const exact = exactConfig(node, payload);
    if (!exact) return failure("unverified");
    // Every deployment carries the credentials for its exact config: the Worker candidate only knows the
    // verifier issued for this configHash, so keeping an older credentials.env would strand the node.
    const enrolled = options.enrollment ? await options.enrollment(node, exact.input.credentialGeneration, payload.configHash!) : undefined;
    const credentials = enrolled === undefined ? undefined : renderCredentials(enrolled, exact.input);
    if (credentials === undefined) return failure("unverified");
    const target = { version: payload.version!, configHash: payload.configHash! };
    return { operation, target, release: payload, yaml: exact.yaml, credentials, helper: helperSelected(exact.input) };
  }

  function deploymentParts(d: Deployment, binary?: Buffer, fence?: ReloadFence): Uint8Array[] {
    const config = Buffer.from(d.yaml, "utf8");
    const credentials = Buffer.from(d.credentials, "utf8");
    const fields: Array<[string, string]> = [["op", d.operation], ["version", d.target.version]];
    if (binary) fields.push(["arch", d.release.arch!], ["sha256", d.release.sha256!]);
    if (fence) fields.push(["sha256", fence.installedSha256], ["baseline_config", fence.configHash]);
    fields.push(["config", d.target.configHash], ["config_bytes", String(config.length)], ["credentials_bytes", String(credentials.length)]);
    if (binary) fields.push(["binary_bytes", String(binary.length)]);
    fields.push(["helper", d.helper ? "1" : "0"]);
    return [frame(fields), config, credentials, ...(binary ? [binary] : [])];
  }

  /** Only the T13-verified binary of exactly this release, rechecked here and again on the node. */
  async function transfer(s: Session, d: Deployment, binary: VerifiedBinary): Promise<SshRemoteStatus> {
    const r = d.release;
    if (!isVerifiedBinary(binary) || binary.version !== r.version || binary.arch !== r.arch || binary.sha256 !== r.sha256) return failure("unverified");
    const bytes = await readBinary(binary.path);
    if (!bytes || sha256(bytes) !== r.sha256) return failure("unverified");
    try {
      return await once(s, d.operation, deploymentParts(d, bytes), d.target);
    } catch {
      return failure("failed");
    }
  }

  async function execute(node: string, operation: RemoteOperation, payload: unknown): Promise<SshRemoteStatus> {
    if (!(REMOTE_OPERATIONS as readonly string[]).includes(operation)) return failure("failed");
    const route = typeof node === "string" ? targets.get(node) : undefined;
    if (!route || !isRecord(payload)) return failure("failed");
    const keys = pins.get(node);
    // No independently pinned key: hold for bootstrap. Never trust on first use.
    if (!keys?.length) return failure("host-key");

    let deployment: Deployment | undefined;
    const fence = operation === "reload" ? reloadFences.get(node) : undefined;
    if (operation === "reload") reloadFences.delete(node);
    if (operation === "install" || operation === "upgrade" || operation === "reload") {
      const expected = operation === "reload" ? "config,configHash,version" : "arch,config,configHash,sha256,version";
      if (Object.keys(payload).length !== (operation === "reload" ? 3 : 5) || Object.keys(payload).sort().join() !== expected) return failure("failed");
      const prepared = await prepare(node, operation, { ...payload });
      if ("ok" in prepared) return prepared;
      deployment = prepared;
    } else if (Object.keys(payload).length) {
      return failure("failed");
    }

    const dir = await mkdtemp(join(tmpRoot, "infra-agent-ssh-"));
    try {
      await writeFile(join(dir, "id"), key, { mode: 0o600, flag: "wx" });
      await writeFile(join(dir, "known_hosts"), keys.map((k) => `${node} ${k.type} ${k.key}\n`).join(""), { mode: 0o600, flag: "wx" });
      const session: Session = { node, route, dir, keys };

      const ready = await probe(session);
      if ("ok" in ready) return ready;
      if (operation === "status") return statusWithEvidence(node, ready);
      // A removed install whose recordings were kept is an owned tombstone: a fresh install may
      // reuse it (the node script re-checks ownership), but cleanup still awaits a person.
      if (ready.code === "absent" || (ready.code === "retention-pending" && operation === "install")) {
        if (operation === "remove") return { ok: true };
        if (operation !== "install") return failure("failed");
      } else if (ready.code === "removing") {
        // Only a requested cleanup may continue an interrupted removal. The node script
        // re-verifies every remaining owned file before it deletes anything.
        if (operation !== "remove" || ready.state || ready.previous || ready.proof) return failure("failed");
      } else if (ready.code !== "ok" && ready.code !== "not-ready") {
        // Refused (not-owned), unverifiable or failed state: nothing is staged, sent or deleted.
        return toStatus(operation, ready.code === "disabled" ? { code: "failed" } : ready);
      }

      if (!deployment) {
        const reply = await once(session, operation, [frame([["op", operation]])]);
        if (operation === "rollback" && reply.ok && ready.previous && (!reply.current || !same(reply.current, ready.previous))) {
          return failure("failed");
        }
        return reply;
      }
      if (deployment.operation === "reload") {
        const proof = ready.proof;
        if (!fence || fence.version !== deployment.target.version || !proof || proof === "unchanged" ||
          !("installedSha256" in proof) || !same(proof, fence) || proof.installedSha256 !== fence.installedSha256) {
          return failure("unverified");
        }
        return await once(session, "reload", deploymentParts(deployment, undefined, fence), deployment.target);
      }
      const d = deployment;
      const pin = { version: d.target.version, sha256: { [d.release.arch!]: d.release.sha256! } } as ReleaseManifest;
      let result: SshRemoteStatus | undefined;
      try {
        await withVerifiedAgent(pin, d.release.arch!, async (binary) => {
          result = await transfer(session, d, binary);
        });
      } catch (error) {
        // Download, provenance or staging failed; or only its cleanup did, after the transfer.
        options.trace?.(`agent download for ${node}: ${error instanceof Error ? error.message : "failed"}`);
      }
      return result ?? failure("unverified");
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 2 });
    }
  }

  return {
    async run<O extends RemoteOperation>(host: string, operation: O, payload: RemotePayloads[O]): Promise<SshRemoteStatus> {
      try {
        return await execute(host, operation, payload);
      } catch {
        return failure("failed");
      }
    },
    transportEvidence(reply) {
      const entry = evidence.get(reply);
      if (!entry || !reply.ok || !sameBoot(reply.current, entry.proof)) return undefined;
      const { node, proof } = entry;
      if ("unchanged" in proof) return { unchanged: true };
      if ("switchedAt" in proof) return { switchedAt: proof.switchedAt };
      // Use the status reply inspected by the caller, not the adapter's later readiness probe.
      // Conflicting inspected baselines cannot silently repin an outstanding reload.
      const previous = reloadFences.get(node);
      if (previous === undefined) reloadFences.set(node, proof);
      else if (previous && (!same(previous, proof) || previous.installedSha256 !== proof.installedSha256)) {
        reloadFences.set(node, null);
      }
      return { installedSha256: proof.installedSha256 };
    },
  };
}
