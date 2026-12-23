// Offline: every transport call uses a fake runner. spawnRunner tests use short-lived Node
// fixtures, never SSH. The optional Linux harness is in remote-linux.test.ts.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { canonicalJson, configHash, type ConfigHashInput } from "../../src/monitoring/canonical.js";
import { SSH_READY_MS, HEARTBEAT_DEADLINE_MS, type RemoteRelease } from "../../src/monitoring/installer.js";
import { MAX_CLOCK_SKEW_MS } from "../../src/monitoring/worker-contract.js";
import { AGENT_REPOSITORY, createReleaseVerifier } from "../../src/monitoring/release.js";
import {
  createSshRemote, helperSelected, parseKnownHosts, spawnRunner,
  type AgentCredentials, type ProcessRunner, type RunRequest, type RunResult, type SshRemoteOptions, type WithVerifiedAgent,
} from "../../src/monitoring/remote.js";
import { REMOTE_BOOTSTRAP, REMOTE_READY_SECONDS, REMOTE_SCRIPT, REMOTE_SCRIPT_SHA256, remoteCommand } from "../../src/monitoring/remote-script.js";
import type { AgentArch, ReleaseManifest } from "../../src/monitoring/types.js";
import { AGENT_UNIT, HELPER_UNIT } from "../../src/monitoring/units.js";
import v1 from "../fixtures/monitoring/v1.json" with { type: "json" };

const node = "shop.example.com";
const route = "ssh-shop.example.com";
const other = "worker-1.example.com";
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function keyBlob(type: string, fill: number) {
  const name = Buffer.from(type);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(name.length);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(32);
  return Buffer.concat([head, name, size, Buffer.alloc(32, fill)]).toString("base64");
}
const hostKey = keyBlob("ssh-ed25519", 0x5a);
const knownHosts = `# synthetic inventory\n${node} ssh-ed25519 ${hostKey}\n${other} ssh-ed25519 ${keyBlob("ssh-ed25519", 0x33)}\n`;
const sshKey = "-----BEGIN OPENSSH PRIVATE KEY-----\nU1lOVEhFVElDLVRFU1QtS0VZLU5PVC1BLVJFQUwtS0VZ\n-----END OPENSSH PRIVATE KEY-----\n";
const accessClientId = "synthetic00000000000000000000000.access";
const accessClientSecret = "synthetic-access-secret-0000000000000000000000000000000000000000";
const credentials: AgentCredentials = {
  coordinatorOrigin: "https://coordinator.example.com",
  otlpOrigin: "https://telemetry.example.com",
  coordinatorToken: `synthetic-coordinator-token-${"1".repeat(24)}`,
  otlpToken: `synthetic-otlp-token-${"2".repeat(24)}`,
  receiverToken: `synthetic-receiver-token-${"3".repeat(24)}`,
  credentialGeneration: 0,
};
const secrets = [sshKey.split("\n")[1]!, accessClientSecret, accessClientId, credentials.coordinatorToken, credentials.otlpToken, credentials.receiverToken!];

const input = v1.hashCases[0]!.input as unknown as ConfigHashInput;
const hash = v1.hashCases[0]!.configHash;
const config = canonicalJson(input);
const binaryBytes = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]), Buffer.alloc(57), Buffer.from("synthetic agent")]);
const release: RemoteRelease = { version: "1.2.3", configHash: hash, arch: "linux-amd64", sha256: sha256(binaryBytes), config };
const reloadPayload = { version: "1.2.3", configHash: hash, config };
const old = { version: "1.2.2", configHash: "b".repeat(64) };

// ---------- fakes ----------

interface Call {
  request: RunRequest;
  op: string;
  frame: ReturnType<typeof decode>;
  files: { dir: string; dirMode: number; knownHosts: string; knownHostsMode: number; key: string; keyMode: number };
}

function decode(input: Buffer) {
  const script = input.subarray(0, REMOTE_SCRIPT.length).toString("latin1");
  let at = REMOTE_SCRIPT.length;
  const size = Number(input.subarray(at, at + 4).toString("latin1"));
  at += 4;
  const headerText = input.subarray(at, at + size).toString("latin1");
  at += size;
  const header: Record<string, string> = {};
  for (const line of headerText.split("\n").filter(Boolean)) {
    const eq = line.indexOf("=");
    header[line.slice(0, eq)] = line.slice(eq + 1);
  }
  const take = (n: number) => {
    const part = input.subarray(at, at + n);
    at += n;
    return part;
  };
  const configPart = take(Number(header.config_bytes ?? 0)).toString("utf8");
  const credentialsPart = take(Number(header.credentials_bytes ?? 0)).toString("utf8");
  const binary = take(Number(header.binary_bytes ?? 0));
  return { script, headerText, header, config: configPart, credentials: credentialsPart, binary, trailing: input.length - at };
}

const option = (args: readonly string[], name: string) => {
  const found = args.find((arg) => arg.startsWith(`${name}=`));
  return found?.slice(name.length + 1);
};

const out = (...lines: string[]): RunResult => ({ code: 0, stdout: ["IAR-BEGIN", ...lines].map((l) => `${l}\n`).join(""), stderr: "", timedOut: false });
const state = (v: { version: string; configHash: string }, boot = "candidate-boot-1") => `IAR-STATE ${v.version} ${v.configHash} ${boot}`;
const switched = (v: { version: string; configHash: string }, at: number | string, boot?: string) =>
  state(v, boot).replace("IAR-STATE", `IAR-SWITCH ${at}`);
const installed = (v: { version: string; configHash: string }, sha = release.sha256, boot?: string) =>
  state(v, boot).replace("IAR-STATE", `IAR-INSTALLED ${sha}`);

function fakeRunner(reply: (call: Call, index: number) => RunResult | Promise<RunResult>) {
  const calls: Call[] = [];
  const runner: ProcessRunner = async (request) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request.input) chunks.push(Buffer.from(chunk));
    const knownHostsPath = option(request.args, "UserKnownHostsFile")!;
    const keyPath = option(request.args, "IdentityFile")!;
    const dir = request.env.HOME!;
    const call: Call = {
      request, op: request.args.at(-1)!.split(" ").at(-1)!, frame: decode(Buffer.concat(chunks)),
      files: {
        dir, dirMode: statSync(dir).mode & 0o777,
        knownHosts: await readFile(knownHostsPath, "utf8"), knownHostsMode: statSync(knownHostsPath).mode & 0o777,
        key: await readFile(keyPath, "utf8"), keyMode: statSync(keyPath).mode & 0o777,
      },
    };
    calls.push(call);
    return reply(call, calls.length - 1);
  };
  return { runner, calls };
}

/** status probe answers `probe`; the operation answers `answer`. */
const script = (probe: RunResult, answer?: RunResult) => (call: Call) => (call.op === "status" || !answer ? probe : answer);

function stager({ bytes = binaryBytes, manifest, tamper }: { bytes?: Buffer; manifest?: ReleaseManifest; tamper?: (path: string) => Promise<void> } = {}) {
  const calls: Array<{ manifest: ReleaseManifest; arch: AgentArch }> = [];
  const dirs: string[] = [];
  const fn: WithVerifiedAgent = async (requested, arch, use) => {
    calls.push({ manifest: structuredClone(requested), arch });
    const dir = await mkdtemp(join(tmpdir(), "infra-remote-stage-"));
    dirs.push(dir);
    try {
      const path = join(dir, "infra-agent");
      const bundlePath = join(dir, "bundle.sigstore.json");
      await writeFile(path, bytes, { mode: 0o600 });
      await writeFile(bundlePath, "{}", { mode: 0o600 });
      const pin = manifest ?? requested;
      const binary = await createReleaseVerifier(async () => true)(
        { repo: AGENT_REPOSITORY, tag: `v${pin.version}`, releaseCommit: "1".repeat(40), immutable: true, arch, path, bundlePath }, pin, arch);
      if (tamper) await tamper(path);
      return await use(binary);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  return { fn, calls, dirs };
}

let tmpRoot: string;
let clock: number;
beforeEach(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), "infra-remote-test-"));
  clock = 1_800_000_000_000;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(tmpRoot, { recursive: true, force: true });
});

function remote(runner: ProcessRunner, overrides: Partial<SshRemoteOptions> = {}) {
  return createSshRemote({
    targets: new Map([[node, route], [other, "ssh-worker-1.example.com"]]),
    knownHosts, sshKey, accessClientId, accessClientSecret, user: "root",
    withVerifiedAgent: stager().fn,
    enrollment: async () => credentials,
    runner, tmpRoot,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    ...overrides,
  });
}

const leftovers = async () => readdir(tmpRoot);

// ---------- host identity and transport ----------

test("only trusted, validated hosts with an independently pinned key are contacted", async () => {
  const { runner, calls } = fakeRunner(() => out("IAR-RESULT absent"));
  const r = remote(runner, { targets: new Map([[node, route], ["unpinned.example.com", "ssh-unpinned.example.com"]]) });
  expect(await r.run("evil.example.com", "status", {})).toEqual({ ok: false, code: "failed" });
  expect(await r.run(`${node} -oProxyCommand=x`, "status", {})).toEqual({ ok: false, code: "failed" });
  // Missing pin: hold for bootstrap, never trust on first use.
  expect(await r.run("unpinned.example.com", "status", {})).toEqual({ ok: false, code: "host-key" });
  expect(calls).toHaveLength(0);
  expect(await leftovers()).toEqual([]);
});

test("ssh argv pins the host key, disables agent forwarding and interactive auth, and uses the fixed Access proxy", async () => {
  const { runner, calls } = fakeRunner(() => out("IAR-RESULT absent"));
  expect(await remote(runner).run(node, "status", {})).toEqual({ ok: true });
  expect(calls).toHaveLength(1);
  const { request, files } = calls[0]!;
  const args = request.args;
  expect(request.file).toBe("/usr/bin/ssh");
  expect(args.slice(0, 2)).toEqual(["-F", "none"]);
  for (const flag of ["-T", "-a", "-x"]) expect(args).toContain(flag);
  for (const [name, value] of Object.entries({
    BatchMode: "yes", StrictHostKeyChecking: "yes", UpdateHostKeys: "no", CheckHostIP: "no", VerifyHostKeyDNS: "no",
    GlobalKnownHostsFile: "/dev/null", HostKeyAlias: node, HostKeyAlgorithms: "ssh-ed25519",
    IdentitiesOnly: "yes", IdentityAgent: "none", ForwardAgent: "no", ForwardX11: "no", ClearAllForwardings: "yes",
    PasswordAuthentication: "no", KbdInteractiveAuthentication: "no", PreferredAuthentications: "publickey",
    PermitLocalCommand: "no", ControlMaster: "no", ControlPath: "none", EscapeChar: "none", RequestTTY: "no",
    ProxyCommand: "/usr/local/bin/cloudflared access ssh --hostname %h",
  })) expect(option(args, name), name).toBe(value);
  expect(args.join(" ")).not.toMatch(/accept-new|StrictHostKeyChecking=no|ForwardAgent=yes/);
  expect(args.slice(-4)).toEqual(["root", "--", route, remoteCommand("status", "root")]);
  expect(args.at(-5)).toBe("-l");
  // The pinned key for this node only, in private files that are gone afterwards.
  expect(files.knownHosts).toBe(`${node} ssh-ed25519 ${hostKey}\n`);
  expect(files.key).toBe(sshKey);
  expect([files.dirMode, files.knownHostsMode, files.keyMode]).toEqual([0o700, 0o600, 0o600]);
  expect(existsSync(files.dir)).toBe(false);
  expect(await leftovers()).toEqual([]);
  for (const secret of secrets) expect(args.join(" ")).not.toContain(secret);
});

test("the Access service token exists only in the child environment, which inherits nothing", async () => {
  vi.stubEnv("SSH_AUTH_SOCK", "/tmp/synthetic-agent.sock");
  vi.stubEnv("GITHUB_TOKEN", "synthetic-ambient-token");
  vi.stubEnv("TUNNEL_SERVICE_TOKEN_ID", "ambient-id");
  const { runner, calls } = fakeRunner(() => out("IAR-RESULT absent"));
  await remote(runner).run(node, "status", {});
  const { env } = calls[0]!.request;
  expect(Object.keys(env).sort()).toEqual(["HOME", "LC_ALL", "PATH", "SHELL", "TUNNEL_SERVICE_TOKEN_ID", "TUNNEL_SERVICE_TOKEN_SECRET"]);
  expect(env).toMatchObject({ TUNNEL_SERVICE_TOKEN_ID: accessClientId, TUNNEL_SERVICE_TOKEN_SECRET: accessClientSecret, SHELL: "/bin/sh", LC_ALL: "C" });
  expect(env.HOME).toBe(calls[0]!.files.dir);
  expect(process.env.TUNNEL_SERVICE_TOKEN_SECRET).toBeUndefined();
});

test("a host key mismatch stops immediately: no retry, no staging, no transfer", async () => {
  const stage = stager();
  const { runner, calls } = fakeRunner(() => ({ code: 255, stdout: "", stderr: "@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.\n", timedOut: false }));
  expect(await remote(runner, { withVerifiedAgent: stage.fn }).run(node, "install", release)).toEqual({ ok: false, code: "host-key" });
  expect(calls).toHaveLength(1);
  expect(stage.calls).toHaveLength(0);
  expect(await leftovers()).toEqual([]);
});

test("waits at most 180 s for SSH readiness, then reports timeout without staging", async () => {
  const stage = stager();
  const { runner, calls } = fakeRunner(() => {
    clock += 20_000;
    return { code: 255, stdout: "", stderr: "kex_exchange_identification: Connection closed by remote host\n", timedOut: false };
  });
  const start = clock;
  expect(await remote(runner, { withVerifiedAgent: stage.fn }).run(node, "install", release)).toEqual({ ok: false, code: "timeout" });
  expect(calls.length).toBeGreaterThan(2);
  expect(clock - start).toBeLessThanOrEqual(SSH_READY_MS + 20_000);
  for (const call of calls) expect(call.op).toBe("status");
  expect(Math.max(...calls.map((c) => c.request.timeoutMs))).toBeLessThanOrEqual(SSH_READY_MS);
  expect(stage.calls).toHaveLength(0);
  expect(await leftovers()).toEqual([]);
});

test("a reachable node after retries proceeds; private files are removed even when the runner throws", async () => {
  let n = 0;
  const { runner, calls } = fakeRunner(() => {
    n++;
    if (n === 1) return { code: 255, stdout: "", stderr: "Connection timed out during banner exchange\n", timedOut: false };
    throw new Error(`spawn failed ${accessClientSecret}`);
  });
  const result = await remote(runner).run(node, "status", {});
  expect(result).toEqual({ ok: false, code: "failed" });
  expect(JSON.stringify(result)).not.toContain(accessClientSecret);
  expect(calls).toHaveLength(2);
  expect(existsSync(calls[0]!.files.dir)).toBe(false);
  expect(await leftovers()).toEqual([]);
});

// ---------- fixed operations and payload ----------

test("only the fixed operations run, and payload-free operations accept no payload", async () => {
  const { runner, calls } = fakeRunner(() => out("IAR-RESULT absent"));
  const r = remote(runner);
  expect(await r.run(node, "exec" as never, {} as never)).toEqual({ ok: false, code: "failed" });
  expect(await r.run(node, "status", { command: "id" } as never)).toEqual({ ok: false, code: "failed" });
  expect(await r.run(node, "rollback", { path: "/tmp" } as never)).toEqual({ ok: false, code: "failed" });
  expect(calls).toHaveLength(0);
  expect(() => remoteCommand("exec" as never, "root")).toThrow();
  expect(() => remoteCommand("status", "root; id")).toThrow();
});

test("install: status probe, then the T13-verified binary, exact config and enrollment credentials over stdin", async () => {
  const stage = stager();
  const { runner, calls } = fakeRunner((call) => {
    if (call.op === "status") return out("IAR-RESULT absent");
    clock += 171_000;
    return out(state(release), switched(release, 1_800_000_155_123), "IAR-RESULT ok");
  });
  const r = remote(runner, { withVerifiedAgent: stage.fn });
  const result = await r.run(node, "install", release);
  expect(result).toEqual({ ok: true, current: { version: "1.2.3", configHash: hash, bootId: "candidate-boot-1", active: true } });
  expect(r.transportEvidence(result)).toEqual({ switchedAt: 1_800_000_155_123 });
  expect(r.transportEvidence(structuredClone(result))).toBeUndefined();
  expect(calls.map((c) => c.op)).toEqual(["status", "install"]);
  expect(stage.calls).toEqual([{ manifest: { version: "1.2.3", sha256: { "linux-amd64": release.sha256 } }, arch: "linux-amd64" }]);

  const probe = calls[0]!.frame;
  expect(probe.script).toBe(REMOTE_SCRIPT);
  expect(probe.headerText).toBe("op=status\n");
  expect(probe.trailing).toBe(0);

  const frame = calls[1]!.frame;
  expect(frame.script).toBe(REMOTE_SCRIPT);
  expect(Object.keys(frame.header)).toEqual(["op", "version", "arch", "sha256", "config", "config_bytes", "credentials_bytes", "binary_bytes", "helper"]);
  expect(frame.header).toMatchObject({ op: "install", version: "1.2.3", arch: "linux-amd64", sha256: release.sha256, config: hash, helper: "1" });
  expect(JSON.parse(frame.config)).toEqual({ ...input, configHash: hash });
  expect(frame.config).toBe(`${canonicalJson({ ...input, configHash: hash })}\n`);
  expect(frame.credentials).toBe([
    "COORDINATOR_ORIGIN=https://coordinator.example.com", "OTLP_ORIGIN=https://telemetry.example.com",
    `COORDINATOR_TOKEN=${credentials.coordinatorToken}`, `OTLP_TOKEN=${credentials.otlpToken}`,
    `RECEIVER_TOKEN=${credentials.receiverToken}`, "CREDENTIAL_GENERATION=0", "",
  ].join("\n"));
  expect(frame.binary.equals(binaryBytes)).toBe(true);
  expect(frame.trailing).toBe(0);
  // Node credentials never travel in argv or the environment.
  for (const call of calls) for (const token of [credentials.coordinatorToken, credentials.otlpToken]) {
    expect(call.request.args.join(" ")).not.toContain(token);
    expect(Object.values(call.request.env).join(" ")).not.toContain(token);
  }
  expect(calls[1]!.request.timeoutMs).toBeGreaterThan(calls[0]!.request.timeoutMs);
  expect(stage.dirs.every((dir) => !existsSync(dir))).toBe(true);
  expect(await leftovers()).toEqual([]);
});

test.each(["install", "upgrade", "reload"] as const)("%s without fresh enrollment credentials is refused as unverified before any connection", async (op) => {
  const { runner, calls } = fakeRunner(() => out("IAR-RESULT absent"));
  const stage = stager();
  const payload = op === "reload" ? reloadPayload : release;
  for (const enrollment of [async () => undefined, undefined]) {
    expect(await remote(runner, { enrollment, withVerifiedAgent: stage.fn }).run(node, op, payload)).toEqual({ ok: false, code: "unverified" });
  }
  expect(calls).toHaveLength(0);
  expect(stage.calls).toHaveLength(0);
  expect(await leftovers()).toEqual([]);
});

test("enrollment credentials that do not fit the exact config are refused before any connection", async () => {
  const { runner, calls } = fakeRunner(() => out("IAR-RESULT absent"));
  const bad = { ...credentials, otlpToken: credentials.coordinatorToken };
  expect(await remote(runner, { enrollment: async () => bad }).run(node, "install", release)).toEqual({ ok: false, code: "unverified" });
  const wrongGeneration = { ...credentials, credentialGeneration: 4 };
  expect(await remote(runner, { enrollment: async () => wrongGeneration }).run(node, "install", release)).toEqual({ ok: false, code: "unverified" });
  expect(calls).toHaveLength(0);
});

test("upgrade sends fresh credentials issued for exactly this node, credential generation and configHash", async () => {
  const { runner, calls } = fakeRunner(script(out(state(old), "IAR-RESULT ok"), out(state(release), switched(release, 1_800_000_000_000), `IAR-PREVIOUS ${old.version} ${old.configHash}`, "IAR-RESULT ok")));
  const lookups: unknown[][] = [];
  const fresh = { ...credentials, coordinatorToken: `synthetic-upgraded-token-${"4".repeat(24)}` };
  const r = remote(runner, { enrollment: async (...args) => { lookups.push(args); return fresh; } });
  const result = await r.run(node, "upgrade", release);
  expect(result).toEqual({ ok: true, current: { version: "1.2.3", configHash: hash, bootId: "candidate-boot-1", active: true }, previous: old });
  expect(r.transportEvidence(result)).toEqual({ switchedAt: 1_800_000_000_000 });
  // The same key the Worker deployer's credentials.verifier(service, node, generation, configHash) resolves.
  expect(lookups).toEqual([[node, input.credentialGeneration, hash]]);
  expect(calls[1]!.frame.credentials).toContain(`COORDINATOR_TOKEN=${fresh.coordinatorToken}\n`);
  expect(Number(calls[1]!.frame.header.credentials_bytes)).toBe(Buffer.byteLength(calls[1]!.frame.credentials));
});

test("reload sends fresh credentials for the new configHash with the config", async () => {
  const baseline = { ...reloadPayload, configHash: old.configHash };
  const { runner, calls } = fakeRunner(script(
    out(state(baseline), installed(baseline), "IAR-RESULT ok"),
    out(state(release, "reloaded-boot"), switched(release, 1_800_000_000_000, "reloaded-boot"), "IAR-RESULT ok"),
  ));
  const lookups: unknown[][] = [];
  const r = remote(runner, { enrollment: async (...args) => { lookups.push(args); return credentials; } });
  r.transportEvidence(await r.run(node, "status", {}));
  expect((await r.run(node, "reload", reloadPayload)).ok).toBe(true);
  expect(lookups).toEqual([[node, input.credentialGeneration, hash]]);
  expect(calls[2]!.frame.credentials).toContain(`COORDINATOR_TOKEN=${credentials.coordinatorToken}\n`);
});

test("configuration must be the exact canonical config for this node and hash to configHash", async () => {
  const { runner, calls } = fakeRunner(() => out("IAR-RESULT absent"));
  const r = remote(runner);
  const pretty = JSON.stringify(input, null, 2);
  for (const bad of [
    { ...release, config: pretty },
    { ...release, configHash: "c".repeat(64) },
    { ...release, version: "1.2.4" },
    { ...release, config: canonicalJson({ ...input, node: other }) },
    { ...release, config: canonicalJson({ ...input, extra: true }) },
    { ...release, config: "x".repeat(70_000) },
    { ...release, sha256: "not-a-digest" },
    { ...release, arch: "linux-386" as AgentArch },
  ]) expect(await r.run(node, "install", bad)).toEqual({ ok: false, code: "unverified" });
  // A config for another node may not be installed here even with its own correct hash.
  const foreign = { ...input, node: other };
  expect(await r.run(node, "install", { ...release, config: canonicalJson(foreign), configHash: configHash(foreign) })).toEqual({ ok: false, code: "unverified" });
  expect(calls).toHaveLength(0);
});

test("only a VerifiedBinary for exactly the reviewed release is transferred", async () => {
  const otherBytes = Buffer.concat([binaryBytes, Buffer.from("other")]);
  const wrong = stager({ bytes: otherBytes, manifest: { version: "1.2.3", sha256: { "linux-amd64": sha256(otherBytes) } } });
  const { runner, calls } = fakeRunner(script(out("IAR-RESULT absent"), out(state(release), "IAR-RESULT ok")));
  expect(await remote(runner, { withVerifiedAgent: wrong.fn }).run(node, "install", release)).toEqual({ ok: false, code: "unverified" });
  expect(calls.map((c) => c.op)).toEqual(["status"]);

  // Bytes changed after verification: the local recheck refuses before transfer.
  const tampered = stager({ tamper: (path) => writeFile(path, otherBytes) });
  const second = fakeRunner(script(out("IAR-RESULT absent"), out(state(release), "IAR-RESULT ok")));
  expect(await remote(second.runner, { withVerifiedAgent: tampered.fn }).run(node, "install", release)).toEqual({ ok: false, code: "unverified" });
  expect(second.calls.map((c) => c.op)).toEqual(["status"]);

  // A staging (download or attestation) failure is unverified, never a transfer.
  const failing: WithVerifiedAgent = async () => { throw new Error(`attestation failed ${accessClientSecret}`); };
  const third = fakeRunner(script(out(state(old), "IAR-RESULT ok")));
  const traced: string[] = [];
  const result = await remote(third.runner, { withVerifiedAgent: failing, trace: (line) => traced.push(line) }).run(node, "upgrade", release);
  expect(traced).toEqual([expect.stringMatching(new RegExp(`^agent download for ${node}: `))]);
  expect(result).toEqual({ ok: false, code: "unverified" });
  expect(await leftovers()).toEqual([]);
});

test("a spread copy of a verified binary is refused before transfer even with matching bytes", async () => {
  const stage = stager();
  const copied: WithVerifiedAgent = (manifest, arch, use) => stage.fn(manifest, arch, (verified) => use({ ...verified }));
  const { runner, calls } = fakeRunner(script(out("IAR-RESULT absent"),
    out(state(release), switched(release, 1_800_000_000_000), "IAR-RESULT ok")));
  expect(await remote(runner, { withVerifiedAgent: copied }).run(node, "install", release)).toEqual({ ok: false, code: "unverified" });
  expect(calls.map((c) => c.op)).toEqual(["status"]);
});

test("reload is config-only: no download, no binary, the same fixed script", async () => {
  const stage = stager();
  const baseline = { ...reloadPayload, configHash: old.configHash };
  const { runner, calls } = fakeRunner(script(
    out(state(baseline), installed(baseline), "IAR-RESULT ok"),
    out(state(release, "reloaded-boot"), switched(release, 1_800_000_000_000, "reloaded-boot"), "IAR-RESULT ok"),
  ));
  const r = remote(runner, { withVerifiedAgent: stage.fn });
  const status = await r.run(node, "status", {});
  expect(r.transportEvidence(status)).toEqual({ installedSha256: release.sha256 });
  const result = await r.run(node, "reload", reloadPayload);
  expect(result).toEqual({ ok: true, current: { version: "1.2.3", configHash: hash, bootId: "reloaded-boot", active: true } });
  expect(r.transportEvidence(result)).toEqual({ switchedAt: 1_800_000_000_000 });
  expect(stage.calls).toHaveLength(0);
  const frame = calls[2]!.frame;
  expect(frame.header).toMatchObject({ sha256: release.sha256, baseline_config: old.configHash });
  expect(Object.keys(frame.header)).toEqual(["op", "version", "sha256", "baseline_config", "config", "config_bytes", "credentials_bytes", "helper"]);
  expect(frame.binary.length).toBe(0);
  expect(frame.trailing).toBe(0);
});

test("rollback is payload-free and restores the node-retained pair", async () => {
  const { runner, calls } = fakeRunner(script(out(state(release), `IAR-PREVIOUS ${old.version} ${old.configHash}`, "IAR-RESULT ok"), out(state(old, "restored-boot"), "IAR-RESULT ok")));
  const result = await remote(runner).run(node, "rollback", {});
  expect(result).toEqual({ ok: true, current: { ...old, bootId: "restored-boot", active: true } });
  expect(calls.map((c) => c.op)).toEqual(["status", "rollback"]);
  expect(calls[1]!.frame.headerText).toBe("op=rollback\n");
  expect(calls[1]!.frame.trailing).toBe(0);
});

test("rollback with no kept pair only disables: ok without current or previous", async () => {
  const { runner, calls } = fakeRunner(script(out("IAR-RESULT not-ready"), out("IAR-RESULT disabled")));
  expect(await remote(runner).run(node, "rollback", {})).toEqual({ ok: true });
  expect(calls.map((c) => c.op)).toEqual(["status", "rollback"]);
  // `disabled` is only meaningful for rollback; elsewhere it fails closed.
  const other = fakeRunner(script(out(state(old), "IAR-RESULT ok"), out("IAR-RESULT disabled")));
  expect(await remote(other.runner).run(node, "upgrade", release)).toEqual({ ok: false, code: "failed" });
  // On the node, disabling stops owned units only: no deletion of binaries, config or recordings.
  const disable = /\ndisable_units\(\) \{\n[\s\S]*?\n\}\n/.exec(REMOTE_SCRIPT)?.[0] ?? "";
  expect(disable).toContain("systemctl disable --now \"$MAIN\"");
  expect(disable).not.toMatch(/\b(rm|rmdir|mv|prune|save_state)\b/);
  const rollback = /\nop_rollback\(\) \{\n[\s\S]*?\n\}\n/.exec(REMOTE_SCRIPT)?.[0] ?? "";
  expect(rollback).toMatch(/if disable_units; then finish disabled; fi/);
  expect(rollback).not.toMatch(/\bop_remove\b|\brm\b/);
});

test("remove deletes nothing unless the node's state proves ownership", async () => {
  for (const probe of [out("IAR-RESULT failed"), out("IAR-RESULT not-owned"), { code: 0, stdout: "IAR-BEGIN\n", stderr: "", timedOut: false }]) {
    const { runner, calls } = fakeRunner(script(probe, out("IAR-RESULT ok")));
    expect((await remote(runner).run(node, "remove", {})).ok).toBe(false);
    expect(calls.map((c) => c.op)).toEqual(["status"]);
  }
  // On the node: classification happens before the first deletion, and anything not proven ours
  // (no state, unreadable or foreign state, edited files) is reported as not-owned.
  const remove = /\nop_remove\(\) \{\n[\s\S]*?\n\}\n/.exec(REMOTE_SCRIPT)?.[0] ?? "";
  expect(remove.indexOf("foreign) finish not-owned")).toBeGreaterThan(remove.indexOf("classify"));
  expect(remove.indexOf("foreign) finish not-owned")).toBeLessThan(remove.indexOf("rm "));
  expect(REMOTE_SCRIPT).toMatch(/\[ ! -r "\$STATE" \]/);
});

test("the helper unit is selected only when Docker inputs are", () => {
  expect(helperSelected(input)).toBe(true);
  expect(helperSelected({ ...input, workloads: [] })).toBe(false);
  const quiet = structuredClone(input);
  quiet.settings.diagnostics = { host_metrics: true };
  for (const name of ["container_restart", "restart_loop", "memory_high"] as const) delete quiet.settings.checks[name];
  expect(helperSelected(quiet)).toBe(false);
  quiet.settings.checks.memory_high = { enabled: true, severity: "minor" };
  expect(helperSelected(quiet)).toBe(true);
});

test("a host-only config sends helper=0", async () => {
  const hostOnly = { ...input, workloads: [] };
  const payload = { ...release, config: canonicalJson(hostOnly), configHash: configHash(hostOnly) };
  const { runner, calls } = fakeRunner(script(out("IAR-RESULT absent"), out(state(payload), switched(payload, 1_800_000_000_000), "IAR-RESULT ok")));
  expect((await remote(runner).run(node, "install", payload)).ok).toBe(true);
  expect(calls[1]!.frame.header.helper).toBe("0");
});

// ---------- refusals and results ----------

test("unmanaged files are refused before anything is staged or sent", async () => {
  const stage = stager();
  const { runner, calls } = fakeRunner(script(out("IAR-RESULT not-owned")));
  const r = remote(runner, { withVerifiedAgent: stage.fn });
  for (const op of ["install", "upgrade"] as const) expect(await r.run(node, op, release)).toEqual({ ok: false, code: "not-owned" });
  expect(await r.run(node, "reload", reloadPayload)).toEqual({ ok: false, code: "not-owned" });
  expect(await r.run(node, "remove", {})).toEqual({ ok: false, code: "not-owned" });
  expect(await r.run(node, "rollback", {})).toEqual({ ok: false, code: "not-owned" });
  expect(calls.every((c) => c.op === "status")).toBe(true);
  expect(stage.calls).toHaveLength(0);
});

test("upgrade, reload and rollback need a managed install; remove of an absent agent is a no-op", async () => {
  const { runner, calls } = fakeRunner(script(out("IAR-RESULT absent")));
  const r = remote(runner);
  expect(await r.run(node, "upgrade", release)).toEqual({ ok: false, code: "failed" });
  expect(await r.run(node, "reload", reloadPayload)).toEqual({ ok: false, code: "failed" });
  expect(await r.run(node, "rollback", {})).toEqual({ ok: false, code: "failed" });
  expect(await r.run(node, "remove", {})).toEqual({ ok: true });
  expect(calls.every((c) => c.op === "status")).toBe(true);
});

test("remove stops owned units through the fixed script and reports no state", async () => {
  const { runner, calls } = fakeRunner(script(out(state(release), "IAR-RESULT ok"), out("IAR-RESULT ok")));
  expect(await remote(runner).run(node, "remove", {})).toEqual({ ok: true });
  expect(calls.map((c) => c.op)).toEqual(["status", "remove"]);
  expect(calls[1]!.frame.headerText).toBe("op=remove\n");
});

test("status maps readiness, the retained previous pair, and not-ready", async () => {
  const ready = fakeRunner(() => out(state(release), installed(release), `IAR-PREVIOUS ${old.version} ${old.configHash}`, "IAR-RESULT ok"));
  const r = remote(ready.runner);
  const status = await r.run(node, "status", {});
  expect(status).toEqual({
    ok: true, current: { version: "1.2.3", configHash: hash, bootId: "candidate-boot-1", active: true }, previous: old,
  });
  expect(r.transportEvidence(status)).toEqual({ installedSha256: release.sha256 });
  status.current!.bootId = "unproven";
  expect(r.transportEvidence(status)).toBeUndefined();
  const down = fakeRunner(() => out(`IAR-PREVIOUS ${old.version} ${old.configHash}`, "IAR-RESULT not-ready"));
  expect(await remote(down.runner).run(node, "status", {})).toEqual({ ok: false, code: "not-ready", previous: old });
});

test("a failed switch that the node restored on its own reports not-ready with the restored state", async () => {
  const { runner } = fakeRunner(script(out(state(old), "IAR-RESULT ok"), out(state(old, "restored-boot"), "IAR-RESULT not-ready")));
  expect(await remote(runner).run(node, "upgrade", release)).toEqual({ ok: false, code: "not-ready", current: { ...old, bootId: "restored-boot", active: true } });
});

test("success must report exactly the requested identity", async () => {
  const { runner } = fakeRunner(script(out("IAR-RESULT absent"), out(state(old), "IAR-RESULT ok")));
  expect(await remote(runner).run(node, "install", release)).toEqual({ ok: false, code: "failed" });
});

test.each([
  ["missing", []],
  ["malformed", [switched(release, "1e12")]],
  ["duplicate", [switched(release, 1_800_000_000_000), switched(release, 1_800_000_000_000)]],
  ["pre-dispatch", [switched(release, 1_799_999_999_999)]],
  ["beyond the clock-skew allowance", [switched(release, 1_800_000_000_000 + MAX_CLOCK_SKEW_MS + 1)]],
  ["wrong boot", [switched(release, 1_800_000_000_000, "different-boot")]],
] as const)("switch evidence rejects %s timing or binding", async (_name, proof) => {
  const { runner } = fakeRunner(script(out("IAR-RESULT absent"), out(state(release), ...proof, "IAR-RESULT ok")));
  const r = remote(runner);
  const result = await r.run(node, "install", release);
  expect(result).toEqual({ ok: false, code: "failed" });
  expect(r.transportEvidence(result)).toBeUndefined();
});

test.each([1, 30_000, MAX_CLOCK_SKEW_MS])("switch evidence accepts a node clock %i ms ahead of the runner", async (ahead) => {
  const { runner } = fakeRunner(script(out("IAR-RESULT absent"), out(state(release), switched(release, 1_800_000_000_000 + ahead), "IAR-RESULT ok")));
  const r = remote(runner);
  const result = await r.run(node, "install", release);
  expect(result.ok).toBe(true);
  expect(r.transportEvidence(result)).toEqual({ switchedAt: 1_800_000_000_000 + ahead });
});

test("an explicitly unchanged, already-ready deployment does not claim a switch", async () => {
  const { runner } = fakeRunner(script(out(state(release), installed(release), "IAR-RESULT ok"),
    out(state(release), "IAR-UNCHANGED", "IAR-RESULT ok")));
  const r = remote(runner);
  const result = await r.run(node, "upgrade", release);
  expect(result.ok).toBe(true);
  expect(r.transportEvidence(result)).toEqual({ unchanged: true });
  expect(r.transportEvidence(structuredClone(result))).toBeUndefined();
  result.current!.bootId = "unproven";
  expect(r.transportEvidence(result)).toBeUndefined();
});

test.each([
  ["missing", []],
  ["malformed", [installed(release, "g".repeat(64))]],
  ["wrong identity", [installed(old)]],
] as const)("status rejects %s installed digest proof", async (_name, proof) => {
  const { runner } = fakeRunner(() => out(state(release), ...proof, "IAR-RESULT ok"));
  const r = remote(runner);
  const result = await r.run(node, "status", {});
  expect(result).toEqual({ ok: false, code: "failed" });
  expect(r.transportEvidence(result)).toBeUndefined();
});

test("reload never replaces its observed digest with a changed preflight digest", async () => {
  const { runner, calls } = fakeRunner((_call, index) => out(state(release),
    installed(release, index === 0 ? release.sha256 : "c".repeat(64)), "IAR-RESULT ok"));
  const r = remote(runner);
  expect(r.transportEvidence(await r.run(node, "status", {}))).toEqual({ installedSha256: release.sha256 });
  expect(await r.run(node, "reload", reloadPayload)).toEqual({ ok: false, code: "unverified" });
  expect(calls.map((c) => c.op)).toEqual(["status", "status"]);
  // The failed attempt consumes the fence; a preflight probe cannot authorize a reload.
  expect(await r.run(node, "reload", reloadPayload)).toEqual({ ok: false, code: "unverified" });
  expect(calls.map((c) => c.op)).toEqual(["status", "status", "status"]);
});

test("conflicting status observations cannot replace the reload fence", async () => {
  const { runner, calls } = fakeRunner((_call, index) => out(state(release),
    installed(release, index === 0 ? release.sha256 : "c".repeat(64)), "IAR-RESULT ok"));
  const r = remote(runner);
  expect(r.transportEvidence(await r.run(node, "status", {}))).toEqual({ installedSha256: release.sha256 });
  expect(r.transportEvidence(await r.run(node, "status", {}))).toEqual({ installedSha256: "c".repeat(64) });
  expect(await r.run(node, "reload", reloadPayload)).toEqual({ ok: false, code: "unverified" });
  expect(calls.map((c) => c.op)).toEqual(["status", "status", "status"]);
});

test("operation timeouts are typed; remote output, stderr and secrets never reach the result", async () => {
  const leaky = `${accessClientSecret} ${credentials.otlpToken} password=hunter2`;
  const cases: Array<[RunResult, string]> = [
    [{ code: null, stdout: "IAR-BEGIN\n", stderr: leaky, timedOut: true }, "timeout"],
    [{ code: 0, stdout: `IAR-BEGIN\n${leaky}\nIAR-RESULT ok\n`, stderr: "", timedOut: false }, "failed"],
    [{ code: 0, stdout: "IAR-BEGIN\n", stderr: leaky, timedOut: false }, "failed"],
    [{ code: 1, stdout: "", stderr: `sudo: a password is required ${leaky}`, timedOut: false }, "failed"],
    [{ code: 0, stdout: `IAR-BEGIN\nIAR-STATE 1.2.3 ${hash} ${"x".repeat(200)}\nIAR-RESULT ok\n`, stderr: "", timedOut: false }, "failed"],
    [{ code: 0, stdout: "IAR-BEGIN\nIAR-RESULT unverified\n", stderr: leaky, timedOut: false }, "unverified"],
    [{ code: 0, stdout: "IAR-BEGIN\nIAR-RESULT not-owned\nIAR-RESULT ok\n", stderr: "", timedOut: false }, "failed"],
  ];
  for (const [answer, code] of cases) {
    const { runner } = fakeRunner(script(out("IAR-RESULT absent"), answer));
    const result = await remote(runner).run(node, "install", release);
    expect(result).toEqual({ ok: false, code });
    const text = JSON.stringify(result);
    for (const secret of [...secrets, "hunter2", "sudo"]) expect(text).not.toContain(secret);
  }
  expect(await leftovers()).toEqual([]);
});

test("malformed transport secrets are rejected without echoing them", () => {
  const base = {
    targets: new Map([[node, route]]), knownHosts, sshKey, accessClientId, accessClientSecret, user: "root",
    withVerifiedAgent: stager().fn,
  } satisfies SshRemoteOptions;
  for (const bad of [
    { sshKey: "SYNTHETIC-NOT-A-KEY" },
    { accessClientSecret: "short" },
    { accessClientId: "has space SYNTHETIC-NOT-A-KEY" },
    { user: "root;id" },
    { cloudflaredPath: "cloudflared; id" },
    { knownHosts: `|1|SYNTHETIC-NOT-A-KEY= ssh-ed25519 ${hostKey}\n` },
    { knownHosts: `*.example.com ssh-ed25519 ${hostKey}\n` },
    { knownHosts: `@cert-authority ${node} ssh-ed25519 ${hostKey}\n` },
    { knownHosts: `${node} ssh-ed25519 ${keyBlob("ssh-rsa", 1)}\n` },
    { knownHosts: `${node} ssh-dss ${keyBlob("ssh-dss", 1)}\n` },
    { targets: new Map([[node, "ssh-shop.example.com -oProxyCommand=x"]]) },
  ]) {
    let message = "";
    try {
      createSshRemote({ ...base, ...bad });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message, JSON.stringify(Object.keys(bad))).not.toBe("");
    expect(message).not.toContain("SYNTHETIC-NOT-A-KEY");
    expect(message).not.toContain(hostKey);
  }
});

test("parseKnownHosts accepts plain pinned keys only", () => {
  const parsed = parseKnownHosts(`${knownHosts}\n${node} ecdsa-sha2-nistp256 ${keyBlob("ecdsa-sha2-nistp256", 7)}\n`);
  expect([...parsed.keys()].sort()).toEqual([node, other]);
  expect(parsed.get(node)!.map((k) => k.type)).toEqual(["ssh-ed25519", "ecdsa-sha2-nistp256"]);
});

test("algorithm mismatch is a pin failure, never a readiness retry", async () => {
  const { runner, calls } = fakeRunner(() => ({ code: 255, stdout: "", stderr: "Unable to negotiate: no matching host key type found. Their offer: ssh-rsa", timedOut: false }));
  expect(await remote(runner).run(node, "status", {})).toEqual({ ok: false, code: "host-key" });
  expect(calls).toHaveLength(1);
});

test("unsafe ssh option paths are rejected even when supplied as the temporary directory", () => {
  const { runner } = fakeRunner(() => out("IAR-RESULT absent"));
  for (const name of ["space here", "~root", "%h", "x\ny", "${HOME}"]) {
    expect(() => remote(runner, { tmpRoot: join(tmpRoot, name) })).toThrow();
  }
});

test("all deployment payloads reject unknown keys, including binary fields for reload", async () => {
  const { runner, calls } = fakeRunner(() => out(state(old), "IAR-RESULT ok"));
  const r = remote(runner);
  const bad = { ...release, command: "unexpected" };
  for (const op of ["upgrade", "install"] as const) expect(await r.run(node, op, bad)).toEqual({ ok: false, code: "failed" });
  expect(await r.run(node, "reload", release)).toEqual({ ok: false, code: "failed" });
  expect(calls).toHaveLength(0);
});

test("rollback may not report success for a different pair or disable a known previous pair", async () => {
  const probe = out(state(release), `IAR-PREVIOUS ${old.version} ${old.configHash}`, "IAR-RESULT ok");
  for (const answer of [out(state(release), "IAR-RESULT ok"), out("IAR-RESULT disabled")]) {
    const { runner } = fakeRunner(script(probe, answer));
    expect(await remote(runner).run(node, "rollback", {})).toEqual({ ok: false, code: "failed" });
  }
});

test("only remove may resume a removal; retained data keeps the cleanup tombstone pending", async () => {
  const removing = out("IAR-RESULT removing");
  const pending = out("IAR-RESULT retention-pending");
  const { runner, calls } = fakeRunner(script(removing, pending));
  const r = remote(runner);
  expect(await r.run(node, "upgrade", release)).toEqual({ ok: false, code: "failed" });
  expect(await r.run(node, "remove", {})).toEqual({ ok: false, code: "failed", retention: "pending-manual" });
  expect(calls.map((c) => c.op)).toEqual(["status", "status", "remove"]);
  const later = fakeRunner(() => pending);
  for (const op of ["status", "remove"] as const) {
    expect(await remote(later.runner).run(node, op, {})).toEqual({ ok: false, code: "failed", retention: "pending-manual" });
  }
  expect(later.calls.map((c) => c.op)).toEqual(["status", "status"]);
});

test("a removed node whose recordings were kept can be installed again, but not upgraded or reloaded", async () => {
  const pending = out("IAR-RESULT retention-pending");
  const { runner, calls } = fakeRunner((call) => {
    if (call.op === "status") return pending;
    clock += 1_000;
    return out(state(release), switched(release, clock - 500), "IAR-RESULT ok");
  });
  const r = remote(runner);
  const result = await r.run(node, "install", release);
  expect(result).toMatchObject({ ok: true, current: { version: "1.2.3", configHash: hash } });
  expect(calls.map((c) => c.op)).toEqual(["status", "install"]);
  for (const op of ["upgrade", "reload"] as const) {
    const later = fakeRunner(() => pending);
    const payload = op === "reload" ? reloadPayload : release;
    expect(await remote(later.runner).run(node, op, payload)).toMatchObject({ ok: false, code: "failed" });
    expect(later.calls.map((c) => c.op)).toEqual(["status"]);
  }
});

test("cloud-init still booting retries the probe, while failure holds the install", async () => {
  const { runner, calls } = fakeRunner((_, i) => i === 0 ? out("IAR-RESULT initializing") : out("IAR-RESULT failed"));
  expect(await remote(runner).run(node, "install", release)).toEqual({ ok: false, code: "failed" });
  expect(calls.map((c) => c.op)).toEqual(["status", "status"]);
  const busy = fakeRunner(() => out("IAR-RESULT initializing"));
  const start = clock;
  expect(await remote(busy.runner).run(node, "status", {})).toEqual({ ok: false, code: "timeout" });
  expect(clock - start).toBe(SSH_READY_MS);
});

function runNode(js: string, timeoutMs = 3000) {
  return spawnRunner({ file: process.execPath, args: ["-e", js], timeoutMs, env: { TEST_ONLY: "synthetic" },
    input: (async function* () { yield Buffer.from("fixture"); })() });
}

test("spawnRunner isolates the environment, passes stdin and bounds both output streams", async () => {
  vi.stubEnv("TEST_NOT_FOR_CHILD", "ambient");
  const reply = await runNode(`process.stdout.write([process.env.TEST_ONLY, process.env.TEST_NOT_FOR_CHILD, require('fs').readFileSync(0)].join(':'));process.stderr.write('a'.repeat(32000))`);
  expect(reply.stdout).toBe("synthetic::fixture");
  expect(reply.stderr.length).toBe(16 * 1024);
  const overflow = await runNode(`process.stdout.write('x'.repeat(32000));setTimeout(()=>{}, 1500)`);
  expect(overflow).toEqual({ code: null, stdout: "", stderr: "", timedOut: false });
});

test("spawnRunner kills the whole child group on timeout, including a proxy holding stderr open", async () => {
  // The fixture child has its own short finite lifetime even on the red path.
  const t = Date.now();
  const result = await runNode(`require('child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>process.stderr.write("survived"),1800)'], {stdio:['ignore','ignore','inherit']}); process.stdout.write('ready');setTimeout(()=>{},2000)`, 600);
  expect(result).toEqual({ timedOut: true, code: null, stdout: "ready", stderr: "" });
  expect(Date.now() - t).toBeLessThan(1500);
});

test("spawnRunner bounds drain even after the group leader exits", async () => {
  const reply = await runNode(`require('child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>process.stderr.write("late"),1600)'], {stdio:['ignore','ignore','inherit']}).unref();process.exit(0)`, 1000);
  expect(reply).toEqual({ code: 0, timedOut: false, stdout: "", stderr: "" });
});

// ---------- the bundled remote script ----------

test.each([
  ["inactive", 3, "confirmed"],
  ["activating", 3, "unconfirmed"],
  ["deactivating", 3, "unconfirmed"],
  ["active", 0, "unconfirmed"],
  ["failed", 3, "unconfirmed"],
  ["unknown", 4, "unconfirmed"],
  ["", 3, "unconfirmed"],
  ["inactive\nactive", 3, "unconfirmed"],
  ["inactive", 1, "unconfirmed"],
] as const)("unit_inactive read-only predicate: %j with exit %i", (state, code, expected) => {
  const predicate = /\nunit_inactive\(\) \{\n[\s\S]*?\n\}/.exec(REMOTE_SCRIPT)?.[0];
  expect(predicate).toBeDefined();
  const output = execFileSync("/bin/sh", ["-eu", "-c", `
    fixture_state=$1 fixture_code=$2
    systemctl() {
      [ "$1" = is-active ] || return 97
      shift
      quiet=0
      if [ "$1" = --quiet ]; then shift; quiet=1; fi
      [ "$#" -eq 1 ] && [ "$1" = example.service ] || return 97
      if [ "$quiet" = 0 ]; then printf '%s\\n' "$fixture_state"; fi
      return "$fixture_code"
    }
    ${predicate}
    if unit_inactive example.service; then printf confirmed; else printf unconfirmed; fi
  `, "fixture", state, String(code)], { encoding: "utf8", env: {} });
  expect(output).toBe(expected);
});

test("the bundled script is fixed, ASCII and syntactically valid POSIX sh", async () => {
  expect(REMOTE_SCRIPT_SHA256).toBe(sha256(REMOTE_SCRIPT));
  expect(REMOTE_SCRIPT).toMatch(/^[\t\n\x20-\x7e]*$/);
  const dir = await mkdtemp(join(tmpdir(), "infra-remote-sh-"));
  try {
    const path = join(dir, "remote.sh");
    await writeFile(path, REMOTE_SCRIPT, { mode: 0o600 });
    execFileSync("/bin/sh", ["-n", path], { stdio: "pipe" });
    execFileSync("/bin/sh", ["-n", "-c", REMOTE_BOOTSTRAP], { stdio: "pipe" });
    try {
      execFileSync("dash", ["-n", path], { stdio: "pipe" });
      execFileSync("dash", ["-n", "-c", REMOTE_BOOTSTRAP], { stdio: "pipe" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the bootstrap runs only the bundled script, checked by length and SHA-256", () => {
  expect(REMOTE_BOOTSTRAP).not.toContain("'");
  expect(REMOTE_BOOTSTRAP).toMatch(/^PATH=\/usr\/sbin:\/usr\/bin:\/sbin:\/bin; export PATH;/);
  expect(REMOTE_SCRIPT).toMatch(/timeout -k 5 "\$VALIDATE_SECS" .*<\/dev\/null 3>&- 9>&-/);
  expect(REMOTE_SCRIPT).toMatch(/timeout -k 2 5 .*setpriv .*head -c 4096/);
  expect(REMOTE_BOOTSTRAP).toContain(`head -c ${Buffer.byteLength(REMOTE_SCRIPT)} `);
  expect(REMOTE_BOOTSTRAP).toContain(`${REMOTE_SCRIPT_SHA256}  -`);
  expect(remoteCommand("install", "root")).toBe(`exec /bin/sh -c '${REMOTE_BOOTSTRAP}' infra-agent-installer install`);
  expect(remoteCommand("rollback", "deploy")).toBe(`exec sudo -n -- /bin/sh -c '${REMOTE_BOOTSTRAP}' infra-agent-installer rollback`);
});

test("the script embeds the reviewed systemd units verbatim and owns only fixed paths", () => {
  // Digests of infra-agent packaging/infra-agent{,-docker-events}.service as reviewed.
  expect(sha256(AGENT_UNIT)).toBe("49327498d88e2a8ea83abe26046414df3a75c9ccf5b82f59a8f04c15f6f1f038");
  expect(sha256(HELPER_UNIT)).toBe("9a5573b33dd8cd3b52d9a706cd93273c3d9970753ebbf8453ed6d92d7d133d54");
  expect(REMOTE_SCRIPT).toContain(`<<'IAR_AGENT_UNIT'\n${AGENT_UNIT}IAR_AGENT_UNIT\n`);
  expect(REMOTE_SCRIPT).toContain(`<<'IAR_HELPER_UNIT'\n${HELPER_UNIT}IAR_HELPER_UNIT\n`);
  const code = REMOTE_SCRIPT.replace(AGENT_UNIT, "").replace(HELPER_UNIT, "");
  // Never Docker, Swarm, downloads or dynamic code; recursive deletes only of fixed owned paths.
  expect(code).not.toMatch(/\b(docker|swarm|curl|wget|eval|source)\b\s/);
  const deletes = [...code.matchAll(/rm -rf -- ([^;|&\n]+)/g)].flatMap((m) => m[1]!.trim().split(/\s+/));
  expect(new Set(deletes)).toEqual(new Set(['"$STAGE"', '"$WORK"', '"$KEEP"', '"$KEEP.new"', '"$HELPER_DATA"', '"$VERSIONS/$name"', "{}", "+"]));
  for (const path of ["/opt/infra-agent", "/etc/infra-agent", "/var/lib/infra-agent/installer", "/run/infra-agent/ready.json"]) expect(code).toContain(path);
  // Bounded local readiness that leaves the controller time for a fresh heartbeat.
  expect(REMOTE_READY_SECONDS * 1000).toBeLessThan(HEARTBEAT_DEADLINE_MS);
  expect(code).toContain(`READY_SECS=${REMOTE_READY_SECONDS}`);
  for (const op of ["install", "upgrade", "reload", "rollback", "status", "remove"]) expect(code).toContain(`${op}`);
});
