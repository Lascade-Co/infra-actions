// Production dependencies of the monitoring provider. Built once per run with no I/O: Monitoring
// state is opened on first use, read-only. The agent gate stays closed in this build: no applier is
// built and the provider's apply refuses every agent op (index.ts).
//
// Check and drift get a read-only inventory and nothing else: no monitoring secret is read. Apply
// also names every absent input (names only, never values); while any is absent, every agent row is
// held with that list.
//
// The helpers below are the pieces of the applier's dependencies that need no run data: heartbeat
// polling, the approval recheck, bump-first revocation and retirement, the transport's enrollment
// adapter, the credential key and the Worker bundle.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { cloudflareClient, type CloudflareInstallerDeps } from "../cloudflare/index.js";
import { INSTALLER_HOLDS, installerAccess, installerView } from "../cloudflare/installer-inventory.js";
import type { DesiredState } from "../core/desired.js";
import { ApiClient, type FetchFn } from "../core/http.js";
import type { RunContext } from "../core/plan.js";
import { Secrets } from "../core/secrets.js";
import { encodePath, GITHUB_API, githubHeaders } from "../sshconfig/index.js";
import type { AgentApplyDeps, ApplyEnrollment, FreshAgentAccess } from "./apply-agents.js";
import { BOOTSTRAP_FILE, type BootstrapRecord } from "./bootstrap.js";
import { parseCredentialFile, type CoordinatorCredentialStore } from "./credentials.js";
import type { MonitoringDeps, MonitoringInventory } from "./index.js";
import { readInstallerRecords, type InstallerRecord } from "./installer-records.js";
import { retainedOnly, type AgentAccess } from "./plan.js";
import type { SshRemoteOptions } from "./remote.js";
import { INSTALLER_TOKEN, monitoringWorkerOrigin } from "./resolve.js";
import { openRolloutJournal } from "./rollout-journal.js";
import { openStateBranch, ROLLOUT_PREFIX, rolloutFile, rolloutStorage, StateBranchError, type StateBranch } from "./state-branch.js";
import type { PendingActivation } from "./worker-deploy.js";
import { MAX_CLOCK_SKEW_MS } from "./worker-contract.js";
import type { WorkerUploaderDeps } from "./worker-uploader.js";

/** Every secret the agent rollout needs in the apply step (production environment of this repo). */
export const MONITORING_ENV = [
  "MONITORING_CREDENTIAL_KEY", "MONITORING_OTLP_TOKEN", "MONITORING_SSH_KEY", "MONITORING_KNOWN_HOSTS",
  "MONITORING_ACCESS_ID", "MONITORING_ACCESS_SECRET", "MONITORING_WORKER_TOKEN", "MONITORING_OPERATOR_TOKEN",
  "MONITORING_OPERATOR_READ_TOKEN",
] as const;
export type MonitoringEnvName = (typeof MONITORING_ENV)[number];

/** The account file entry naming the Worker's Custom Domain. */
export const WORKER_ACCOUNT_ENTRY = "account.monitoring.worker";
/** The operator status is polled this often while waiting for a heartbeat. */
export const HEARTBEAT_POLL_MS = 5_000;
export const MALFORMED_CREDENTIALS = "held: Monitoring state is malformed: the node is enrolled but has no valid credential record";
export const TRACES_HELD = "held: traces are not supported yet (no receiver token): turn diagnostics.traces off for this node";
export const MULTIPLE_SERVICES = "held: Monitoring state is malformed: the node is enrolled in more than one service";

/**
 * Rollout journals opened only to validate and read them carry this approval. The journal checks it
 * only on writes, and the state branch it reads through is read-only; all zeros is never an approval
 * (agent-intent.ts refuses it), so it cannot stand in for one.
 */
const READ_ONLY_APPROVAL = "0".repeat(40);
const SHA = /^[0-9a-f]{40}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SCRIPT = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const BOOT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const KEY_TEXT = /^[A-Za-z0-9_-]{43}$/;
const MAX_STATUS_BYTES = 256 * 1024;

const plain = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const exactKeys = (x: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(x).length === keys.length && keys.every((k) => Object.hasOwn(x, k));

export type ProductionMonitoringDeps = MonitoringDeps & {
  /** The agent applier's dependencies. Not built yet. ctx.run (approved commit, head and base) and ctx.results
   * (OneUptime routes, Cloudflare zones) now reach apply, and the roster comes from rolloutServices; the
   * Worker deployment, installer access and Remote do not yet. Until it is built, no agent op can run. */
  applier?: () => Promise<AgentApplyDeps>;
  /** Absent apply inputs, by name. Empty in check and drift. */
  missing: readonly string[];
};

/** MONITORING_CREDENTIAL_KEY: 32 random bytes as unpadded base64url (monitoring-bootstrap). Anything else is missing. */
export function decodeCredentialKey(text: string | undefined): Uint8Array | undefined {
  if (typeof text !== "string" || !KEY_TEXT.test(text)) return undefined;
  const key = Buffer.from(text, "base64url");
  return key.length === 32 && key.toString("base64url") === text ? new Uint8Array(key) : undefined;
}

/** The bootstrap record (written once by monitoring-bootstrap), undefined when absent. Exactly its fields and formats, or malformed state. */
export async function readBootstrap(state: Pick<StateBranch, "read">): Promise<BootstrapRecord | undefined> {
  const raw = await state.read(BOOTSTRAP_FILE);
  if (raw === undefined) return undefined;
  const r = raw as Record<string, unknown>;
  const d = r["operatorDigests"];
  const ok = plain(r) && exactKeys(r, ["v", "scriptName", "namespaceId", "operatorDigests", "versionId"]) && r["v"] === 1 &&
    typeof r["scriptName"] === "string" && SCRIPT.test(r["scriptName"]) &&
    typeof r["namespaceId"] === "string" && HEX32.test(r["namespaceId"]) &&
    typeof r["versionId"] === "string" && UUID.test(r["versionId"]) &&
    plain(d) && exactKeys(d, ["read", "write"]) && typeof d["read"] === "string" && HEX64.test(d["read"]) &&
    typeof d["write"] === "string" && HEX64.test(d["write"]) && d["read"] !== d["write"];
  if (!ok) throw new StateBranchError("malformed", "the Worker bootstrap record is not valid");
  return structuredClone(r) as unknown as BootstrapRecord;
}

/** One service's enrollments, validated by the rollout journal itself. Absent file: none. */
async function readRollout(state: StateBranch, service: string): Promise<ReadonlyMap<string, ApplyEnrollment>> {
  const storage = rolloutStorage(state, service);
  const raw = await state.read(rolloutFile(service));
  if (raw === undefined) return new Map();
  const file = raw as Record<string, unknown>;
  const agents = file["agents"], ids = file["instanceIds"];
  if (!plain(agents) || (ids !== undefined && !plain(ids))) throw new StateBranchError("malformed", "a rollout journal is not valid");
  // The roster is the file's own: its durable instance bindings, never today's live IDs.
  const journal = await openRolloutJournal(READ_ONLY_APPROVAL, [{
    service, storage, nodes: Object.keys(agents),
    ...(ids ? { instanceIds: new Map(Object.entries(ids)) as ReadonlyMap<string, number> } : {}),
  }]).catch(() => { throw new StateBranchError("malformed", "a rollout journal is not valid"); });
  return journal.observed;
}

/** True when credentials/<node>.json exists and passes the credential store's own check. A malformed record
 * (wrong version, extra key, another node) is false here, as it is refused there. Other read failures propagate. */
async function hasCredentialRecord(state: StateBranch, node: string): Promise<boolean> {
  try {
    return parseCredentialFile(await state.read(`credentials/${node}.json`), node) !== undefined;
  } catch (e) {
    if (e instanceof StateBranchError && e.code === "malformed") return false;
    throw e;
  }
}

/**
 * The complete roster of services with a rollout journal in Monitoring state, sorted by service name:
 * every rollout/<service>.json, including services gone from both checkouts and services left only as
 * tombstones. Any other .json state file under rollout/ (a nested path, a name no service can have) is
 * malformed state, never skipped: skipping it could hide a tombstone.
 */
export async function rolloutServices(state: Pick<StateBranch, "list">): Promise<string[]> {
  const services: string[] = [];
  for (const path of await state.list(ROLLOUT_PREFIX)) {
    const service = path.slice(ROLLOUT_PREFIX.length, -".json".length);
    let file: string | undefined;
    try { file = rolloutFile(service); } catch { /* malformed below */ }
    if (file !== path) throw new StateBranchError("malformed", "a rollout journal has an unsafe file name");
    services.push(service);
  }
  // By service name (code point), not path: "a-b.json" lists before "a.json" but "a" sorts before "a-b".
  return services.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Opens Monitoring state on first use (a failed open is retried by a later call); undefined without a token or a branch. */
function stateOpener(ctx: RunContext, token: string | undefined, writable: boolean): () => Promise<StateBranch | undefined> {
  let opening: Promise<StateBranch | undefined> | undefined;
  return () => {
    if (!token) return Promise.resolve(undefined);
    opening ??= openStateBranch({ repo: ctx.account.github.infra_repo, token, fetch: ctx.fetch, writable })
      .catch((e: unknown) => {
        opening = undefined;
        // No branch yet (before monitoring-bootstrap): nothing was ever enrolled or attached.
        if (e instanceof StateBranchError && e.code === "missing") return undefined;
        throw e;
      });
    return opening;
  };
}

/**
 * The Cloudflare provider's installer grant inputs: Monitoring state (writable in apply only, so apply can record
 * the attachments it makes and the revocations it finds; read-only in check and drift) and the rollout approval,
 * exactly MONITORING_AGENTS_ENABLED === "true", read once here. Nothing is opened until the provider asks, which
 * it does only when monitoring is on.
 */
export function createProductionInstallerDeps(ctx: RunContext, env: NodeJS.ProcessEnv = process.env): CloudflareInstallerDeps {
  const secrets = new Secrets(env);
  const token = secrets.has("INFRA_GH_TOKEN") ? secrets.require("INFRA_GH_TOKEN") : undefined;
  return { rolloutEnabled: env["MONITORING_AGENTS_ENABLED"] === "true", state: stateOpener(ctx, token, ctx.mode === "apply"),
    ...(token ? {} : { missing: "INFRA_GH_TOKEN" }) };
}

export function createProductionMonitoringDeps(ctx: RunContext, env: NodeJS.ProcessEnv = process.env): ProductionMonitoringDeps {
  const secrets = new Secrets(env);
  const apply = ctx.mode === "apply";
  const missing: string[] = [];
  const token = secrets.has("INFRA_GH_TOKEN") ? secrets.require("INFRA_GH_TOKEN") : undefined;
  if (apply) {
    // Names only. A credential key that does not decode to 32 bytes counts as missing.
    if (!token) missing.push("INFRA_GH_TOKEN");
    for (const name of MONITORING_ENV) {
      if (!secrets.has(name) || (name === "MONITORING_CREDENTIAL_KEY" && !decodeCredentialKey(secrets.require(name)))) missing.push(name);
    }
    if (!monitoringWorkerOrigin(ctx.account)) missing.push(WORKER_ACCOUNT_ENTRY);
  }
  if (!token) return { missing };

  // Opened on first use, read-only in every mode: observing never writes. A failed open is retried by a later read.
  const state = stateOpener(ctx, token, false);

  // Reads the rollout journal of every service in Monitoring state (rolloutServices), so a tombstone in a
  // service named by neither checkout is found too. Only called when monitoring is on either side
  // (index.ts): a legacy run lists and reads nothing.
  async function inventory(asked: readonly string[], desired: DesiredState): Promise<MonitoringInventory> {
    const found = new Map<string, ApplyEnrollment>();
    /** node -> every service whose journal enrolls it (a hold must cover each). */
    const services = new Map<string, string[]>();
    const holds = new Map<string, string>();
    const absent: string[] = [];
    const s = await state();
    if (apply && (!s || !(await readBootstrap(s)))) absent.push(BOOTSTRAP_FILE);
    if (s) {
      for (const service of await rolloutServices(s)) {
        for (const [node, entry] of await readRollout(s, service)) {
          services.set(node, [...(services.get(node) ?? []), service]);
          const prior = found.get(node);
          // A finished retained-data marker in a former service never hides a live enrollment.
          if (!prior || retainedOnly(prior)) found.set(node, entry);
          else if (!retainedOnly(entry)) holds.set(node, MULTIPLE_SERVICES);
        }
      }
      // An enrollment without its credential record would read as issue 0 and could re-derive a
      // revoked token: malformed state, held.
      for (const node of found.keys()) if (!(await hasCredentialRecord(s, node))) holds.set(node, MALFORMED_CREDENTIALS);
    }
    for (const d of desired.droplets) {
      if (d.monitoring?.needsAgent && d.monitoring.settings.diagnostics.traces?.enabled && !holds.has(d.name)) holds.set(d.name, TRACES_HELD);
    }
    const access = await installerAccessMap(s, [...new Set([...asked, ...found.keys()])], desired, holds);
    const enrolledIn = new Map([...services].filter(([, list]) => list.length > 1));
    return { inventory: found, access, ...(absent.length ? { missing: absent } : {}), ...(holds.size ? { holds } : {}),
      ...(enrolledIn.size ? { enrolledIn } : {}) };
  }

  /**
   * Installer access per node, from the installer grant records plus a fresh, complete read of the account's
   * Access apps and reusable policies (installer-inventory.ts, the classification the Cloudflare plan uses).
   * Every node with a record is included. A node held here keeps its existing Worker entry as is; a hold already
   * set for a node stays. Any failed read: every node held, no access known. Never throws.
   */
  async function installerAccessMap(s: StateBranch | undefined, asked: readonly string[], desired: DesiredState,
    holds: Map<string, string>): Promise<Map<string, AgentAccess>> {
    const access = new Map<string, AgentAccess>();
    const hold = (node: string, why: string) => { if (!holds.has(node)) holds.set(node, why); };
    let records: ReadonlyMap<string, InstallerRecord> = new Map();
    let apps, policies;
    try {
      if (s) records = (await readInstallerRecords(s)).records;
      if (!ctx.secrets.has("CF_API_TOKEN")) throw new Error("no Cloudflare token");
      const cf = cloudflareClient(ctx);
      apps = await cf.listAccessApps();
      policies = await cf.listAccessPolicies();
    } catch {
      for (const node of new Set([...asked, ...records.keys()])) hold(node, INSTALLER_HOLDS.unreadable);
      return access;
    }
    const zoneNames = desired.account.cloudflare.zones;
    const principalId = desired.account.cloudflare.service_tokens[INSTALLER_TOKEN] || undefined;
    const view = installerView({ records, apps, policies, principalId, zoneNames, droplets: desired.droplets });
    for (const node of [...new Set([...asked, ...records.keys()])].sort()) {
      const a = installerAccess(view, { apps, principalId, zoneNames }, node);
      if (a.access) access.set(node, a.access);
      if (a.hold) hold(node, a.hold);
    }
    return access;
  }

  return { missing, inventory };
}

// ---------- applier pieces that need no run data ----------

type HeartbeatQuery = Parameters<AgentApplyDeps["heartbeat"]>[0];
type Beat = NonNullable<Awaited<ReturnType<AgentApplyDeps["heartbeat"]>>>;

async function boundedJson(res: Response): Promise<unknown> {
  const reader = res.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      bytes += value.byteLength;
      if (bytes > MAX_STATUS_BYTES) return undefined;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function matchingBeat(raw: unknown, q: HeartbeatQuery, now: number): Beat | undefined {
  if (!plain(raw)) return undefined;
  const { version, configHash, bootId, at } = raw;
  if (typeof version !== "string" || !VERSION.test(version) || typeof configHash !== "string" || !HEX64.test(configHash) ||
      typeof bootId !== "string" || !BOOT.test(bootId) || typeof at !== "number" || !Number.isSafeInteger(at)) return undefined;
  if (version !== q.ready.version || configHash !== q.ready.configHash || bootId !== q.ready.bootId) return undefined;
  if (at <= q.after || at > now + MAX_CLOCK_SKEW_MS) return undefined;
  // The Worker records a heartbeat only after its bearer token verified (monitoring-worker coordinator ingest).
  return { version, configHash, bootId, at, authenticated: true, node: q.node, service: q.service };
}

/**
 * Polls the operator `GET /v1/status?service=` every 5 s until the node has a beat for the ready pair and
 * boot after `after`: the candidate slot's beat while a candidate is prepared (the generation being switched
 * to), else the active slot's. Undefined at the deadline. Any failure counts as no beat; no text leaves here.
 */
export function operatorHeartbeat(o: {
  origin: string; readToken: string; fetch: FetchFn; now: () => number; sleep: (ms: number) => Promise<void>;
}): AgentApplyDeps["heartbeat"] {
  async function status(service: string): Promise<Record<string, unknown> | undefined> {
    try {
      const res = await o.fetch(`${o.origin}/v1/status?service=${encodeURIComponent(service)}`, {
        method: "GET", redirect: "manual", signal: AbortSignal.timeout(10_000),
        headers: { authorization: `Bearer ${o.readToken}` },
      });
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => {});
        return undefined;
      }
      const data = await boundedJson(res);
      return plain(data) ? data : undefined;
    } catch {
      return undefined;
    }
  }
  return async (q) => {
    for (;;) {
      const s = await status(q.service);
      const candidate = plain(s?.["candidate"]) ? s["candidate"] : undefined;
      const beats = [candidate?.["heartbeats"], s?.["heartbeats"]];
      const now = o.now();
      for (const slot of beats) {
        const beat = plain(slot) && Object.hasOwn(slot, q.node) ? matchingBeat(slot[q.node], q, now) : undefined;
        if (beat && now <= q.deadline) return beat;
      }
      const left = q.deadline - now;
      if (left <= 0) return undefined;
      await o.sleep(Math.min(HEARTBEAT_POLL_MS, left));
    }
  };
}

/** The current head of the infra repo's main (what .github/scripts/infra-main-head.sh checks). */
export function infraMainHead(o: { repo: string; token: string; fetch: FetchFn }): () => Promise<string> {
  const gh = new ApiClient({ baseUrl: `${GITHUB_API}/repos/${o.repo}`, headers: githubHeaders(o.token),
    fetch: (url, init) => o.fetch(url, { ...init, signal: AbortSignal.timeout(20_000) }), allowWrites: false, name: "github" });
  return async () => {
    const ref = await gh.get<{ object?: { sha?: unknown } }>(`/git/ref/heads/${encodePath("main")}`);
    const sha = ref.object?.sha;
    if (typeof sha !== "string" || !SHA.test(sha)) throw new Error("the infra main head could not be read");
    return sha;
  };
}

/**
 * The applier's fresh recheck. rolloutAllowed is exactly MONITORING_AGENTS_ENABLED === "true", read once for
 * the run. frozen: every node of a service with an outstanding Worker activation in Monitoring state (and
 * the service itself). Access comes from a fresh read; a missing entry is not a grant.
 */
export function productionRecheck(o: {
  env: NodeJS.ProcessEnv;
  head: () => Promise<string>;
  pending: () => Promise<readonly PendingActivation[]>;
  /** service -> its trusted roster (including tombstones). */
  roster: ReadonlyMap<string, readonly string[]>;
  access: (nodes: readonly string[]) => Promise<ReadonlyMap<string, FreshAgentAccess>>;
}): AgentApplyDeps["recheck"] {
  const rolloutAllowed = o.env["MONITORING_AGENTS_ENABLED"] === "true";
  return async (nodes) => {
    const head = await o.head();
    const frozen = new Set<string>();
    for (const { service } of await o.pending()) {
      frozen.add(service);
      for (const node of o.roster.get(service) ?? []) frozen.add(node);
    }
    return { head, rolloutAllowed, frozen, access: await o.access(nodes) };
  };
}

/** cleanup.revokeNode: the credential counter bump commits first; the Worker revoke runs only once it has. */
export function bumpFirstRevokeNode(
  credentials: Pick<CoordinatorCredentialStore, "revokeFirst">,
  workerRevoke: (node: string, entry: ApplyEnrollment) => Promise<void>,
): AgentApplyDeps["cleanup"]["revokeNode"] {
  return async (node, entry) => {
    await credentials.revokeFirst(node); // a rejection skips the revoke; the cleanup retries next run
    await workerRevoke(node, entry);
  };
}

/**
 * Bump-first at service scope: before the deployer retires a service (which revokes every key of it), commit
 * the counter bump of each of its nodes. Call it only with services actually being retired this run. A service
 * with any failed bump is left out of `bumped`: the caller must not retire it this run (hold it out).
 */
export async function bumpBeforeRetire<T>(
  credentials: Pick<CoordinatorCredentialStore, "revokeFirst">,
  retiring: ReadonlyMap<string, readonly string[]>,
  deploy: (bumped: ReadonlySet<string>) => Promise<T>,
): Promise<T> {
  const bumped = new Set<string>();
  for (const [service, nodes] of [...retiring].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    let ok = true;
    for (const node of nodes) {
      try { await credentials.revokeFirst(node); } catch { ok = false; break; }
    }
    if (ok) bumped.add(service);
  }
  return deploy(bumped);
}

/** The SSH transport's 3-argument enrollment over the credential store's 4-argument one. Unknown node: none. */
export function transportEnrollment(
  store: Pick<CoordinatorCredentialStore, "enrollment">,
  serviceOf: ReadonlyMap<string, string>,
): NonNullable<SshRemoteOptions["enrollment"]> {
  const services = new Map(serviceOf);
  return async (node, credentialGeneration, configHash) => {
    const service = services.get(node);
    return service === undefined ? undefined : store.enrollment(node, credentialGeneration, configHash, service);
  };
}

/** The built Worker module (npm --prefix monitoring-worker run bundle) in the repo this code runs from. */
export const WORKER_BUNDLE_PATH = fileURLToPath(new URL("../../monitoring-worker/dist/worker.js", import.meta.url));

/** The uploader's bundle: this repo's commit (GITHUB_SHA) and the bundled module. Undefined when either is absent. */
export async function workerBundle(env: NodeJS.ProcessEnv, path = WORKER_BUNDLE_PATH): Promise<WorkerUploaderDeps["bundle"] | undefined> {
  const source = env["GITHUB_SHA"];
  if (typeof source !== "string" || !SHA.test(source)) return undefined;
  const module = await readFile(path, "utf8").catch(() => undefined);
  if (!module) return undefined;
  return { source, module, sha256: createHash("sha256").update(module, "utf8").digest("hex"), bindingFormat: "chunks-v1" };
}
