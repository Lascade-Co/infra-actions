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
import { isOwnedApp, lc } from "../cloudflare/bodies.js";
import type { CfClient } from "../cloudflare/client.js";
import { cloudflareClient, type CloudflareInstallerDeps } from "../cloudflare/index.js";
import { detachedAppBody, installerPolicyShape } from "../cloudflare/installer-access.js";
import { attachmentGone, INSTALLER_HOLDS, installerAccess, installerRevision, installerView, namesHost, sshHost } from "../cloudflare/installer-inventory.js";
import type { AccessApp } from "../cloudflare/types.js";
import type { DesiredDroplet, DesiredState } from "../core/desired.js";
import { ApiClient, type FetchFn } from "../core/http.js";
import type { RunContext } from "../core/plan.js";
import { Secrets } from "../core/secrets.js";
import { encodePath, GITHUB_API, githubHeaders } from "../sshconfig/index.js";
import type { AgentApplyDeps, ApplyEnrollment, FreshAgentAccess } from "./apply-agents.js";
import { BOOTSTRAP_FILE, type BootstrapRecord } from "./bootstrap.js";
import { canonicalJson } from "./canonical.js";
import { parseCredentialFile, type CoordinatorCredentialStore } from "./credentials.js";
import type { MonitoringDeps, MonitoringInventory } from "./index.js";
import { HEARTBEAT_DEADLINE_MS } from "./installer.js";
import { installerFile, parseInstallerRecord, putDetachingRecord, readInstallerRecords, type InstallerRecord } from "./installer-records.js";
import { retainedOnly, type AgentAccess } from "./plan.js";
import type { SshRemoteOptions } from "./remote.js";
import { INSTALLER_TOKEN, monitoringWorkerOrigin } from "./resolve.js";
import { openRolloutJournal, type RolloutStorage } from "./rollout-journal.js";
import { openStateBranch, ROLLOUT_PREFIX, rolloutFile, rolloutStorage, StateBranchError, type StateBranch } from "./state-branch.js";
import type { ServiceConfig, WorkerConfigV1 } from "./worker-config.js";
import { ACTIVATION_WINDOW_MS, type DeployResult, type PendingActivation, type ServingWorker } from "./worker-deploy.js";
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
  return (await readRolloutJournal(state, service)).observed;
}

/** One service's journal, opened read-only through the rollout journal's own validation. Absent file: empty. */
async function readRolloutJournal(state: StateBranch, service: string): Promise<{ observed: ReadonlyMap<string, ApplyEnrollment>; committed: ReadonlyMap<string, string> }> {
  const storage = rolloutStorage(state, service);
  const raw = await state.read(rolloutFile(service));
  if (raw === undefined) return { observed: new Map(), committed: new Map() };
  const file = raw as Record<string, unknown>;
  const agents = file["agents"], ids = file["instanceIds"];
  if (!plain(agents) || (ids !== undefined && !plain(ids))) throw new StateBranchError("malformed", "a rollout journal is not valid");
  // The roster is the file's own: its durable instance bindings, never today's live IDs.
  const journal = await openRolloutJournal(READ_ONLY_APPROVAL, [{
    service, storage, nodes: Object.keys(agents),
    ...(ids ? { instanceIds: new Map(Object.entries(ids)) as ReadonlyMap<string, number> } : {}),
  }]).catch(() => { throw new StateBranchError("malformed", "a rollout journal is not valid"); });
  return { observed: journal.observed, committed: journal.committed };
}

/**
 * Every service's committed activation (its slot hash) as the rollout journals hold it now: what the deployer's
 * `committed` input must be for a pass made after this run already committed something (a cohort, or a removal's
 * own activation). The journal's opening snapshot is stale by then.
 */
export async function committedReceipts(state: StateBranch): Promise<ReadonlyMap<string, string>> {
  const out = new Map<string, string>();
  for (const service of await rolloutServices(state)) {
    for (const [name, hash] of (await readRolloutJournal(state, service)).committed) out.set(name, hash);
  }
  return out;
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
      const a = installerAccess(view, { apps, principalId, zoneNames, droplets: desired.droplets }, node);
      if (a.access) access.set(node, a.access);
      // An emergency revocation on an opted-out node is not a hold: its removal is cut off at the Worker (no route
      // needed), then stops for a person (its access block says so). On an opted-in node it holds as before.
      const optedOut = !desired.droplets.find((d) => d.name === node)?.monitoring?.needsAgent;
      if (a.hold && !(a.access?.block === "revoked" && optedOut)) hold(node, a.hold);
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

/** The operator `GET /v1/status?service=` (read token), as a plain object; undefined on any failure. No text leaves here. */
export function operatorStatus(o: { origin: string; readToken: string; fetch: FetchFn }): (service: string) => Promise<Record<string, unknown> | undefined> {
  return async (service) => {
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
  };
}

/**
 * Polls the operator `GET /v1/status?service=` every 5 s until the node has a beat for the ready pair and
 * boot after `after`: the candidate slot's beat while a candidate is prepared (the generation being switched
 * to), else the active slot's. Undefined at the deadline. Any failure counts as no beat; no text leaves here.
 */
export function operatorHeartbeat(o: {
  origin: string; readToken: string; fetch: FetchFn; now: () => number; sleep: (ms: number) => Promise<void>;
}): AgentApplyDeps["heartbeat"] {
  const status = operatorStatus(o);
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

// ---------- single-node removal: the applier's cleanup steps ----------
//
// A node whose opt-in is removed leaves in this order (the applier runs the steps; these are their production
// implementations):
//   1. quiesce: credentials.revokeFirst(node) commits the counter bump, then
//   2. quiesce: the service's next generation, the active one without the node, is prepared and activated through
//      the existing deployer. From then on the Worker rejects the node's token and no longer expects it, so stopping
//      the agent pages no one.
//   3. the applier's SSH remove stops and uninstalls the agent, keeping its local recordings;
//   4. revokeNode: a fresh read proves the active generation (and any prepared one) holds no verifier for the node;
//   5. reconcileDerived: the derived installer grant is detached (write-ahead mark, then the Access write). Its
//      record is deleted by the commit that records the removal's completion (removalStorage).
// A failed step leaves the node cleanup-pending at that step; the next run resumes there. The grant stays until 3
// has succeeded.
//
// Contract for the pass before the applier (the run's own deployment): it must keep the Worker entry of every node
// whose removal has not quiesced yet (no cleanup stage, or "quiescing"), as it is. A manifest that drops it would
// activate the generation without the node before its counter bump: only quiesce may drop it.

/** How long quiesce waits for the remaining nodes to heartbeat into the generation without the removed node, and for
 * that generation to activate. Past it the node stays cleanup-pending (quiescing) and the next run retries. */
export const QUIESCE_WAIT_MS = HEARTBEAT_DEADLINE_MS;
/** At most this many deployer passes per quiesce, whatever the clock does. */
const QUIESCE_PASSES = 16;

export interface RemovalCleanupOptions {
  /** The run's credential store: quiesce commits the node's counter bump before any Worker change. */
  credentials: Pick<CoordinatorCredentialStore, "revokeFirst">;
  /**
   * One pass of the existing deployer over exactly `config`: createWorkerDeployer with this run's deployment deps
   * (journal, approval, operator, uploader, credentials, preflight, holdOut) and `committed` as given, then
   * deployWorker. A proposal that names one service leaves every other service as it is.
   */
  deploy(config: WorkerConfigV1, committed: ReadonlyMap<string, string>): Promise<DeployResult>;
  /** The committed receipts as the journals hold them now (committedReceipts). */
  committed(): Promise<ReadonlyMap<string, string>>;
  /**
   * The run's held nodes and services: the deployer's holdOut. A held node keeps its Worker entry as it is, so its
   * removal (or any removal from a held service) waits: no counter bump and no Worker change while held.
   */
  held: ReadonlySet<string>;
  /** The serving Worker version's manifest (the uploader's serving()). */
  serving(): Promise<ServingWorker | undefined>;
  /** The operator endpoint's read side. */
  operator: { origin: string; readToken: string; fetch: FetchFn };
  /** Exactly MONITORING_AGENTS_ENABLED === "true", read once for the run. The grant detach is gated by it too. */
  rolloutEnabled: boolean;
  /** Monitoring state (writable) and the Cloudflare account, for the derived grant. */
  installer: {
    state: StateBranch;
    cf: Pick<CfClient, "listAccessApps" | "listAccessPolicies" | "updateApp">;
    /** account.yaml cloudflare.service_tokens[infra-monitoring]. */
    principalId: string | undefined;
    zoneNames: readonly string[];
  };
  now(): number;
  sleep(ms: number): Promise<void>;
}

interface SlotStatus {
  generation: number | null;
  activeHash: string | null;
  candidate: { generation: number; hash: string; preparedAt: number; heartbeats: Record<string, unknown> } | null;
}
const positive = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0;
function slotStatus(x: Record<string, unknown> | undefined): SlotStatus | undefined {
  if (!x || x["installed"] !== true) return undefined;
  const generation = x["generation"], activeHash = x["activeHash"], c = x["candidate"];
  if (!(generation === null ? activeHash === null : positive(generation) && typeof activeHash === "string" && HEX64.test(activeHash))) return undefined;
  if (c === null) return { generation, activeHash, candidate: null } as SlotStatus;
  if (!plain(c) || !positive(c["generation"]) || typeof c["hash"] !== "string" || !HEX64.test(c["hash"]) ||
      typeof c["preparedAt"] !== "number" || !Number.isSafeInteger(c["preparedAt"]) || !plain(c["heartbeats"])) return undefined;
  return { generation, activeHash, candidate: { generation: c["generation"], hash: c["hash"], preparedAt: c["preparedAt"], heartbeats: c["heartbeats"] } } as SlotStatus;
}
/** A slot's identity as the Worker computes it (its status activeHash and candidate hash): the slot's config with its verifier map. */
function slotHash(w: ServingWorker, slot: ServiceConfig): string {
  const verifiers = Object.fromEntries(w.verifiers.filter((k) => k.service === slot.service && k.generation === slot.generation).map((k) => [k.node, k.sha256]));
  return createHash("sha256").update(canonicalJson({ ...slot, verifiers })).digest("hex");
}
/** The slot names the node: an entry, or a verifier the Worker would accept its token against. */
const holdsNode = (w: ServingWorker, slot: ServiceConfig | undefined, node: string) => !!slot &&
  (slot.nodes.some((n) => n.node === node) || w.verifiers.some((k) => k.service === slot.service && k.generation === slot.generation && k.node === node));

/** The applier's cleanup steps for one node's removal (see above). Errors carry no upstream text. */
export function removalCleanup(o: RemovalCleanupOptions): AgentApplyDeps["cleanup"] {
  const status = operatorStatus(o.operator);

  /** The service's active and prepared slots, from the serving manifest, each tied to the Worker's own hash of it. */
  async function slots(service: string) {
    const serving = await o.serving().catch(() => undefined);
    const st = slotStatus(await status(service));
    if (!serving || !st) throw new Error("the Worker could not be read");
    const find = (g: number) => serving.config.services.find((x) => x.service === service && x.generation === g);
    const active = st.generation === null ? undefined : find(st.generation);
    const candidate = st.candidate ? find(st.candidate.generation) : undefined;
    if ((st.generation !== null && (!active || slotHash(serving, active) !== st.activeHash)) ||
        (st.candidate && (!candidate || slotHash(serving, candidate) !== st.candidate.hash))) throw new Error("the serving Worker does not match its slots");
    return { serving, active, candidate };
  }

  /** Until every remaining agent has a matching beat in the prepared generation (or it is gone), bounded by deadline. */
  async function waitForBeats(service: string, proposal: ServiceConfig, deadline: number) {
    for (;;) {
      const c = slotStatus(await status(service))?.candidate;
      if (!c || proposal.nodes.every((n) => {
        const b = c.heartbeats[n.node];
        // What the deployer's activation needs: a matching beat since the prepare and within its window.
        return !n.version || (plain(b) && typeof b["at"] === "number" && b["at"] >= c.preparedAt && o.now() - b["at"] <= ACTIVATION_WINDOW_MS &&
          b["version"] === n.version && b["configHash"] === n.configHash);
      })) return;
      const left = deadline - o.now();
      if (left <= 0) return;
      await o.sleep(Math.min(HEARTBEAT_POLL_MS, left));
    }
  }

  async function quiesce(node: string, entry: ApplyEnrollment) {
    const { service } = entry;
    if (o.held.has(node) || o.held.has(service)) throw new Error("the node or its service is held");
    // The root leaves only with its service (retirement, bump-first at service scope). Once retired, no slot holds it
    // and its removal goes on like any other node's.
    const first = await slots(service);
    if (node === service && (holdsNode(first.serving, first.active, node) || holdsNode(first.serving, first.candidate, node))) {
      throw new Error("the service root's removal retires the service");
    }
    // 1. The counter bump commits before any Worker change: once it has, no later derivation re-issues the token,
    // even if this run dies here. A retry bumps again (the counter only ever grows).
    await o.credentials.revokeFirst(node);
    const deadline = o.now() + QUIESCE_WAIT_MS;
    let stalled = false;
    for (let pass = 0; ; pass++) {
      const { serving, active, candidate } = await slots(service);
      if (!holdsNode(serving, active, node) && !holdsNode(serving, candidate, node)) return;
      if (!active) throw new Error("a prepared generation names the node and none is active");
      if (pass >= QUIESCE_PASSES || o.now() >= deadline) throw new Error("the generation without the node did not activate in time");
      // 2. Removal only: the active slot as it is, without the node. Every other entry, a held node's included, is carried
      // unchanged with its bound verifier (the deployer looks up no credential for it). The deployer picks the generation.
      // A stale prepared generation that still names the node is withdrawn by the same pass.
      const proposal: ServiceConfig = holdsNode(serving, active, node)
        ? { ...active, generation: active.generation + 1, nodes: active.nodes.filter((n) => n.node !== node) } : active;
      const result = await o.deploy({ v: 1, services: [proposal], tombstones: [] }, await o.committed());
      const r = result.services.get(service);
      if (result.outcome === "failed" || result.outcome === "refused" || !r || !["prepared", "activated", "unchanged"].includes(r.state)) {
        throw new Error("the Worker did not take the generation without the node");
      }
      // A prepared generation with no switched node activates once every remaining agent has beaten into it: wait,
      // then pass again (the deployer replays the same candidate and activates it).
      if (r.state === "prepared") {
        // A pass that stayed prepared although the beats looked ready waits one poll, never spinning through passes.
        if (stalled) await o.sleep(Math.max(0, Math.min(HEARTBEAT_POLL_MS, deadline - o.now())));
        await waitForBeats(service, proposal, deadline);
        stalled = true;
      }
    }
  }

  async function revokeNode(node: string, entry: ApplyEnrollment) {
    // 4. No new Worker verb: a fresh read proves neither the active nor a prepared generation still accepts the node.
    const { serving, active, candidate } = await slots(entry.service);
    if (holdsNode(serving, active, node) || holdsNode(serving, candidate, node)) throw new Error("the Worker still holds a verifier for the node");
  }

  async function reconcileDerived(node: string, observed: FreshAgentAccess, operation: "detach" | "revoke") {
    // 5. Only the derived grant, and only alone: next to an independent grant it is never touched (held as an overlap).
    if (operation !== "revoke") throw new Error("an independent grant overlaps the derived grant");
    if (!o.rolloutEnabled) throw new Error("the rollout switch is off");
    const { state, cf, zoneNames } = o.installer;
    const principal = o.installer.principalId ? lc(o.installer.principalId) : undefined;
    const record = parseInstallerRecord(await state.read(installerFile(node)), node);
    if (!record || record.revoked) throw new Error("no recorded derived grant to revoke");
    const apps = await cf.listAccessApps();
    // Compare and swap: exactly the access the applier's fresh recheck saw, record and apps both.
    if (installerRevision(node, record, apps, zoneNames) !== observed.revision) throw new Error("installer access changed since the recheck");
    const host = sshHost(node, zoneNames);
    if (!host) throw new Error("the node has no SSH hostname");
    const covering = apps.filter((a) => namesHost(a, host));
    const mark = async () => { if (record.attached) await state.transaction((tx) => putDetachingRecord(tx, node)); };
    if (!covering.length && !apps.some((a) => a.id === record.appId)) {
      // The app is affirmatively gone (complete read), and with it the attachment: nothing to detach.
      await mark();
      return;
    }
    const app = covering.length === 1 && isOwnedApp(covering[0]!) && covering[0]!.id === record.appId ? covering[0]! : undefined;
    if (!app) throw new Error("the node's SSH app is ambiguous");
    if (!(app.policies ?? []).some((p) => p?.id === record.policyId)) {
      // Our own earlier detach landed (the record is already marked). An attached record whose link is gone is an
      // emergency revocation instead: the Cloudflare step records it; this never does.
      if (!record.attached && attachmentGone(record, apps)) return;
      throw new Error("the recorded attachment is not on the app");
    }
    const policies = await cf.listAccessPolicies();
    const found = policies.filter((p) => p?.id === record.policyId);
    if (!principal || record.principalId !== principal || found.length !== 1 || !installerPolicyShape(found[0]!, principal)) {
      throw new Error("the recorded account policy is not the installer policy");
    }
    const auth = { node, host, appId: app.id, policyId: record.policyId, principalId: principal, attached: true, approved: true,
      revoked: false, frozen: false, policy: found[0]! };
    const body = detachedAppBody(auth, node, host, app);
    if (!body) throw new Error("the node's SSH app is not in the shape a recorded attachment leaves");
    // Write-ahead, in the same run as the detach: from here a missing link is this removal's own work, never an
    // emergency revocation, and a crash before the write resumes here (the detaching record keeps derived access).
    await mark();
    const again = await cf.listAccessApps();
    if (canonicalJson(appView(again, app.id)) !== canonicalJson(appView(apps, app.id))) throw new Error("the node's SSH app changed during the removal");
    const res: AccessApp | undefined = await cf.updateApp(app.id, body);
    if (!res || res.id !== app.id || !Array.isArray(res.policies) || res.policies.some((p) => p?.id === record.policyId)) {
      throw new Error("Cloudflare answered without confirming the detach");
    }
  }

  return { quiesce, revokeNode, reconcileDerived };
}

/** The app with this id as read, reduced to what a write would replace (for a compare right before it). */
const appView = (apps: readonly AccessApp[], id: string) =>
  JSON.parse(JSON.stringify(apps.filter((a) => a.id === id).map(({ id: _i, name, domain, destinations, self_hosted_domains, policies, type }) =>
    ({ name, domain, destinations, self_hosted_domains, type, policies: (policies ?? []).map(({ id: pid, name: n, decision, include, exclude, require, reusable, precedence }) =>
      ({ id: pid, name: n, decision, include, exclude, require, reusable, precedence })) }))));

/**
 * The rollout journal's storage for one service in Monitoring state (rolloutStorage), where the commit that records a
 * removal's completion (the node leaves "node-revoked": cleared, or kept as a retained-data marker) also deletes the
 * node's installer grant record. One commit, so a later opt-in starts fresh and nothing is ever left between the two.
 * A detaching or revoked record is deleted; a record that still shows a live grant (attached, not revoked) refuses
 * the completion, which stays pending.
 */
export function removalStorage(state: StateBranch, service: string): RolloutStorage {
  const path = rolloutFile(service);
  const agents = (raw: unknown) => (plain(raw) && plain(raw["agents"]) ? raw["agents"] : {}) as Record<string, ApplyEnrollment | undefined>;
  const completing: StateBranch = {
    writable: state.writable,
    read: (p) => state.read(p),
    list: (p) => state.list(p),
    transaction: (body) => state.transaction(async (tx) => {
      const before = agents(await tx.get(path));
      const result = await body(tx);
      const after = agents(await tx.get(path));
      for (const [node, entry] of Object.entries(before)) {
        if (entry?.cleanup !== "node-revoked" || (after[node] && after[node]!.cleanup !== "retained")) continue;
        const file = installerFile(node);
        const record = parseInstallerRecord(await tx.get(file), node);
        if (!record) continue;
        // Attached and not revoked: the recorded link may still be live. A detaching record is this removal's own; a
        // revoked one (the link is already gone, emergency) is cleared only by a completed removal, as here.
        if (record.attached && !record.revoked) throw new StateBranchError("conflict", "a removal completed while its installer grant record still shows the grant");
        await tx.delete(file);
      }
      return result;
    }),
  };
  return rolloutStorage(completing, service);
}

/**
 * The applier recheck's installer access (productionRecheck `access`): a fresh read of the records, every Access app
 * and the account's reusable policies, classified as the plan and the monitoring inventory classify them, with each
 * node's revision (installerRevision) for the grant write's compare. A held node gets no entry (missing access is not
 * a grant), except an emergency revocation, which keeps its block. Any failed read: no entry for any node.
 */
export function freshInstallerAccess(o: {
  state: Pick<StateBranch, "list" | "read">;
  cf: Pick<CfClient, "listAccessApps" | "listAccessPolicies">;
  principalId: string | undefined;
  zoneNames: readonly string[];
  droplets: readonly DesiredDroplet[];
}): (nodes: readonly string[]) => Promise<ReadonlyMap<string, FreshAgentAccess>> {
  return async (nodes) => {
    const access = new Map<string, FreshAgentAccess>();
    try {
      const { records } = await readInstallerRecords(o.state);
      const apps = await o.cf.listAccessApps();
      const policies = await o.cf.listAccessPolicies();
      const scope = { principalId: o.principalId, zoneNames: o.zoneNames, droplets: o.droplets };
      const view = installerView({ records, apps, policies, ...scope });
      for (const node of nodes) {
        const a = installerAccess(view, { apps, ...scope }, node);
        if (a.access && (!a.hold || a.access.block)) access.set(node, { ...a.access, revision: installerRevision(node, records.get(node), apps, o.zoneNames) });
      }
    } catch {
      return new Map();
    }
    return access;
  };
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
