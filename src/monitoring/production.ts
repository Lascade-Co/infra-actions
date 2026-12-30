// Production dependencies of the monitoring provider. Built once per run with no I/O: Monitoring
// state is opened on first use, read-only. While MONITORING_AGENTS_ENABLED is "true" (read once here),
// `changes` derives the approved agent plan from the same read-only inputs the applier uses (approvedIntent),
// so the plan's change ops are the applier's own. The provider's apply builds the applier (applier below)
// only for planned change ops, and the applier re-derives that plan from fresh reads before any write.
//
// Check and drift get a read-only inventory and `changes` (the head as the would-be approved commit) and
// nothing else: no monitoring secret is read. Apply also names every absent input (names only, never
// values); while any is absent, every agent row is held with that list and no applier is offered.
//
// The helpers below are the pieces of the applier's dependencies: heartbeat polling, the approval
// recheck, bump-first revocation and retirement, the transport's enrollment adapter, the credential
// key, the Worker bundle, single-node removal and the applier itself.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { isOwnedApp, lc } from "../cloudflare/bodies.js";
import type { CfClient } from "../cloudflare/client.js";
import { cloudflareClient, type CloudflareInstallerDeps } from "../cloudflare/index.js";
import { detachedAppBody, installerPolicyShape } from "../cloudflare/installer-access.js";
import { attachmentGone, INSTALLER_HOLDS, installerAccess, installerRevision, installerView, namesHost, sshHost, type InstallerRead, type InstallerReadShare } from "../cloudflare/installer-inventory.js";
import type { AccessApp } from "../cloudflare/types.js";
import { monitoredMembers, optedOut, type DesiredDroplet, type DesiredState } from "../core/desired.js";
import { ApiClient, type FetchFn } from "../core/http.js";
import type { AccountConfig, InfraConfig } from "../core/model.js";
import type { PlanOp, RunContext } from "../core/plan.js";
import { Secrets, type SecretName } from "../core/secrets.js";
import { encodePath, GITHUB_API, githubHeaders } from "../sshconfig/index.js";
import { ACTIVATION_PENDING, SWITCH_UNJOURNALED, buildAgentAllowlist, reconstructAgentIntent, type TrustedAgentTarget } from "./agent-intent.js";
import { CleanupError, type AgentApplyDeps, type ApplyEnrollment, type ApprovedAgentPlan, type FreshAgentAccess } from "./apply-agents.js";
import { BOOTSTRAP_FILE, type BootstrapRecord } from "./bootstrap.js";
import { canonicalJson, configHash } from "./canonical.js";
import { CLEAR_REFUSED, resetMonitoredService, type ClearOutcome } from "./clear-switch.js";
import { openCredentialStore, parseCredentialFile, type CoordinatorCredentialStore } from "./credentials.js";
import { verifiedAgentWith, withVerifiedAgent } from "./download.js";
import { AGENT_TRANSPORT_AVAILABLE, BASE_UNKNOWN, NO_APPROVED_RUN, notConfigured, type ApplierRun, type BuiltApplier, type MonitoringDeps,
  type MonitoringInventory } from "./index.js";
import { HEARTBEAT_DEADLINE_MS, HEARTBEAT_POLL_MS, type RemoteStatus } from "./installer.js";
export { HEARTBEAT_POLL_MS };
import { installerFile, parseInstallerRecord, putDetachingRecord, readInstallerRecords, type InstallerRecord } from "./installer-records.js";
import { describeOp, PENDING_DUE, PLAN_MISMATCH, RETIRE_CLOSING_OUT, RETIRE_DUE, RETIRED_NOTE, WITHDRAW_DUE, WITHDRAWN_NOTE, SWITCHED_DUE, removalUnderWay, retainedOnly, serviceOfOp, type AgentAccess, type AgentDue, type AgentGate } from "./plan.js";
import { createSshRemote, type SshRemote, type SshRemoteOptions } from "./remote.js";
import { INSTALLER_TOKEN, monitoringWorkerOrigin, resolveMonitoring, sameHosts, type EffectiveNode } from "./resolve.js";
import { openRolloutJournal, type RolloutService, type RolloutStorage } from "./rollout-journal.js";
import { openStateBranch, ROLLOUT_PREFIX, rolloutFile, rolloutStorage, StateBranchError, versionJournal, type StateBranch } from "./state-branch.js";
import type { AgentArch, ReleaseManifest } from "./types.js";
import { desiredAgentContent, desiredEdgeContent, serviceContent, withAccount, workerConfig, WorkerConfigError, type ServiceConfig, type Tombstone, type WorkerConfigV1, type WorkerNode } from "./worker-config.js";
import {
  ACTIVATION_WINDOW_MS, createWorkerDeployer, cohortOf, declaredHostnames, isDeclaredOrigin, parseStatus, rolloutInputs, sameContent, type ActivationJournal, type DeployDeps, type DeployEvent, type DeployResult, type PendingActivation, type ServingWorker,
  type WorkerUploader,
} from "./worker-deploy.js";
import { frozenWorkerNames } from "../workers/desired.js";
import { displayName, MAX_CLOCK_SKEW_MS, readyFeatures, trust, workerOf, workerService, type ActivationProof } from "./worker-contract.js";
import { createPropagation, type Propagation } from "./worker-propagation.js";
import type { WORKER_PAGING_SECRETS } from "./worker-bindings.js";
import { createWorkerUploader, type BundledUploader, type WorkerUploaderDeps } from "./worker-uploader.js";

/** Every secret the agent rollout needs in the apply step (production environment of this repo). */
export const MONITORING_ENV = [
  "MONITORING_CREDENTIAL_KEY", "MONITORING_OTLP_TOKEN", "MONITORING_SSH_KEY",
  "MONITORING_ACCESS_ID", "MONITORING_ACCESS_SECRET", "MONITORING_WORKER_TOKEN", "MONITORING_OPERATOR_TOKEN",
  "MONITORING_OPERATOR_READ_TOKEN",
] as const;
export type MonitoringEnvName = (typeof MONITORING_ENV)[number];

/** The Worker's own OneUptime login, by the Worker secret each one becomes. Optional: all or none. Needed only once a
 * service is live. Not named ONEUPTIME_* here: that is the tool's own, wider key. */
export const PAGING_ENV = {
  ONEUPTIME_ORIGIN: "MONITORING_PAGING_ORIGIN", ONEUPTIME_PROJECT_ID: "MONITORING_PAGING_PROJECT_ID",
  ONEUPTIME_VERSION: "MONITORING_PAGING_VERSION", ONEUPTIME_API_KEY: "MONITORING_PAGING_API_KEY",
  ONEUPTIME_ACCESS_CLIENT_ID: "MONITORING_PAGING_ACCESS_ID", ONEUPTIME_ACCESS_CLIENT_SECRET: "MONITORING_PAGING_ACCESS_SECRET",
} as const satisfies Record<(typeof WORKER_PAGING_SECRETS)[number], SecretName>;
/** The values once all six are set. `missing` names the rest when only some are. */
export function pagingInputs(secrets: Secrets): { missing: string[]; paging?: NonNullable<WorkerUploaderDeps["paging"]> } {
  const entries = Object.entries(PAGING_ENV), missing = entries.flatMap(([, name]) => secrets.has(name) ? [] : [name]);
  if (missing.length) return { missing: missing.length === entries.length ? [] : missing };
  return { missing, paging: Object.fromEntries(entries.map(([key, name]) => [key, secrets.require(name)])) as NonNullable<WorkerUploaderDeps["paging"]> };
}

/** The account file entry naming the Worker's Custom Domain. */
export const WORKER_ACCOUNT_ENTRY = "account.monitoring.worker";
export const MALFORMED_CREDENTIALS = "held: Monitoring state is malformed: the node is enrolled but has no valid credential record";
export const TRACES_HELD = "held: traces need agent 0.2.0 or later: raise the agent version or turn diagnostics.traces off for this node";
/** The first agent that accepts traces from containers on its node, without a receiver token. */
const acceptsTraces = (version: string | undefined) => {
  const [major = 0, minor = 0] = (version ?? "").split(".").map(Number);
  return major > 0 || minor >= 2;
};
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

export type { ApplierRun, BuiltApplier } from "./index.js";

export type ProductionMonitoringDeps = MonitoringDeps & {
  /** Absent apply inputs, by name. Empty in check and drift. */
  missing: readonly string[];
};

/**
 * Network edges the applier can be given instead of its production defaults, for tests that fake only the network.
 * Production passes none.
 */
export interface ApplierSeams {
  /** Monitoring state, read and written (default: the infra repo's monitoring-state branch over ctx.fetch). */
  state?: () => Promise<StateBranch | undefined>;
  /** The Cloudflare account's Access apps and policies (default: cloudflareClient(ctx), which needs CF_API_TOKEN). */
  cf?: Pick<CfClient, "listAccessApps" | "listAccessPolicies" | "updateApp">;
  /** The Worker version transport (default: createWorkerUploader over the Cloudflare API and the bundled module). */
  uploader?: WorkerUploader & Partial<Pick<BundledUploader, "outdated">>;
  /** The SSH transport (default: createSshRemote). Given exactly the options production would use. */
  remote?: (options: SshRemoteOptions) => SshRemote;
  /** Whether the agent transport is open (default: AGENT_TRANSPORT_AVAILABLE). Gates the removal's grant detach. */
  transportAvailable?: boolean;
  /** Where the default uploader reads the built Worker module (default: WORKER_BUNDLE_PATH). */
  bundlePath?: string;
  /** The Cloudflare provider's installer read of the same plan round (registry.ts): the observe-time inventory
   * classifies that read instead of making its own, so both modules agree on every node's installer access. */
  installerReads?: InstallerReadShare;
}

/**
 * Each agent node's architecture, from the reviewed release manifest it is pinned to (agent-releases/<v>.yaml in the
 * approved checkout): amd64 when it lists that, as every DigitalOcean droplet is x86, otherwise arm64. With neither, or
 * no manifest for the node's version, undefined: the intent holds the install ("agent release or architecture is
 * unverified"); removals need none. The remote script refuses a binary for another architecture before any switch.
 */
export function releaseArch(releases: Readonly<Record<string, ReleaseManifest>>): (droplet: DesiredDroplet) => AgentArch | undefined {
  return (droplet) => {
    const version = droplet.monitoring?.version;
    const manifest = version !== undefined && Object.hasOwn(releases, version) ? releases[version] : undefined;
    return (["linux-amd64", "linux-arm64"] as const).find((arch) => manifest && Object.hasOwn(manifest.sha256, arch));
  };
}

/**
 * The droplets as the installer classification must see them: a node opted in again while its removal is under way
 * counts as opted out until that removal finishes, so its recorded grant (a detaching one too) stays usable and is then
 * released, exactly as for any removal. Its next install attaches a new grant. An emergency revocation still holds it.
 */
export function releasingDroplets(droplets: readonly DesiredDroplet[], entries: ReadonlyMap<string, ApplyEnrollment>): DesiredDroplet[] {
  const underWay = (name: string) => { const e = entries.get(name); return removalUnderWay(e, e && entries.get(e.service)); };
  return droplets.map((d) => !optedOut(d) && underWay(d.name)
    ? { ...d, derivedInstaller: false, ...(d.monitoring ? { monitoring: { ...d.monitoring, needsAgent: false } } : {}) } : d);
}

/** The applier's hold reasons, value-free. */
export const APPLIER_HELD = {
  switchOff: "held: the agent rollout switch is off (MONITORING_AGENTS_ENABLED is not \"true\")",
  observe: "held: oneuptime.mode is observe: agent changes need the OneUptime routes that only mode apply verifies",
  results: "held: the Cloudflare zones or OneUptime routes this run verified are unavailable",
  ops: PLAN_MISMATCH,
  tokens: "held: the operator tokens do not match the Worker bootstrap record",
  origin: "held: monitoring.worker.hostname is claimed by a droplet or Worker file (this change's or its base's), so no operator token is sent there",
  roster: "held: Monitoring state is malformed: the rollout journals do not open for this roster",
  config: "held: the Worker configuration could not be built from desired state",
  transport: "held: MONITORING_SSH_KEY or the Access service token is malformed",
  uploader: "held: the Worker uploader could not be configured (account or token)",
} as const;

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
 * the attachments it makes and the revocations it finds; read-only in check and drift), the rollout approval,
 * exactly MONITORING_AGENTS_ENABLED === "true", read once here, and whether this build has the agent transport
 * (AGENT_TRANSPORT_AVAILABLE: while it is false every new grant is held). Nothing is opened until the provider asks,
 * which it does only when monitoring is on.
 */
export function createProductionInstallerDeps(ctx: RunContext, env: NodeJS.ProcessEnv = process.env): CloudflareInstallerDeps {
  const secrets = new Secrets(env);
  const token = secrets.has("INFRA_GH_TOKEN") ? secrets.require("INFRA_GH_TOKEN") : undefined;
  return { rolloutEnabled: env["MONITORING_AGENTS_ENABLED"] === "true", transportAvailable: AGENT_TRANSPORT_AVAILABLE,
    state: stateOpener(ctx, token, ctx.mode === "apply"),
    ...(token ? {} : { missing: "INFRA_GH_TOKEN" }) };
}

export function createProductionMonitoringDeps(ctx: RunContext, env: NodeJS.ProcessEnv = process.env, seams: ApplierSeams = {}): ProductionMonitoringDeps {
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
  // Read once per run (the job env): anything but exactly "true" offers no `changes`, so every agent change is held.
  const switchOn = env["MONITORING_AGENTS_ENABLED"] === "true";
  const transport = seams.transportAvailable !== undefined ? { transportAvailable: seams.transportAvailable } : {};

  // Opened on first use, read-only in every mode: observing never writes. A failed open is retried by a later read.
  const state = seams.state ?? stateOpener(ctx, token, false);
  /** The Cloudflare account for installer access; undefined without its token. */
  const cfAccount = (): Pick<CfClient, "listAccessApps" | "listAccessPolicies" | "updateApp"> | undefined =>
    seams.cf ?? (ctx.secrets.has("CF_API_TOKEN") ? cloudflareClient(ctx) : undefined);

  // Reads the rollout journal of every service in Monitoring state (rolloutServices), so a tombstone in a
  // service named by neither checkout is found too. Only called when monitoring is on either side
  // (index.ts): a legacy run lists and reads nothing.
  /** fresh: read installer access anew (the applier, at apply time), never the plan round's shared read. */
  async function inventory(asked: readonly string[], desired: DesiredState, fresh = false): Promise<MonitoringInventory> {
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
      const m = d.monitoring;
      if (m?.needsAgent && m.settings.diagnostics.traces?.enabled && !acceptsTraces(m.version) && !holds.has(d.name)) holds.set(d.name, TRACES_HELD);
    }
    const access = await installerAccessMap(s, [...new Set([...asked, ...found.keys()])], desired, releasingDroplets(desired.droplets, found), holds,
      fresh ? undefined : seams.installerReads?.current());
    const enrolledIn = new Map([...services].filter(([, list]) => list.length > 1));
    return { inventory: found, access, ...(absent.length ? { missing: absent } : {}), ...(holds.size ? { holds } : {}),
      ...(enrolledIn.size ? { enrolledIn } : {}) };
  }

  /**
   * Installer access per node, from the installer grant records plus a fresh, complete read of the account's
   * Access apps and reusable policies (installer-inventory.ts, the classification the Cloudflare plan uses).
   * Every node with a record is included. A node held here keeps its existing Worker entry as is; a hold already
   * set for a node stays. Any failed read: every node held, no access known. Never throws.
   * `shared`: the Cloudflare provider's read of this plan round, classified here instead of a read of its own (an
   * unread one holds every node as unreadable, as Cloudflare holds every installer change).
   * `droplets`: the desired droplets as releasingDroplets gives them.
   */
  async function installerAccessMap(s: StateBranch | undefined, asked: readonly string[], desired: DesiredState, droplets: readonly DesiredDroplet[],
    holds: Map<string, string>, shared?: InstallerRead): Promise<Map<string, AgentAccess>> {
    const access = new Map<string, AgentAccess>();
    const hold = (node: string, why: string) => { if (!holds.has(node)) holds.set(node, why); };
    let records: ReadonlyMap<string, InstallerRecord> = new Map();
    let apps, policies;
    try {
      if (shared && "unread" in shared) throw new Error("installer read failed");
      if (shared) ({ records, apps, policies } = shared);
      else {
        if (s) records = (await readInstallerRecords(s)).records;
        const cf = cfAccount();
        if (!cf) throw new Error("no Cloudflare token");
        apps = await cf.listAccessApps();
        policies = await cf.listAccessPolicies();
      }
    } catch {
      for (const node of new Set([...asked, ...records.keys()])) hold(node, INSTALLER_HOLDS.unreadable);
      return access;
    }
    const zoneNames = desired.account.cloudflare.zones;
    const principalId = desired.account.cloudflare.service_tokens[INSTALLER_TOKEN] || undefined;
    const view = installerView({ records, apps, policies, principalId, zoneNames, droplets });
    for (const node of [...new Set([...asked, ...records.keys()])].sort()) {
      const a = installerAccess(view, { apps, principalId, zoneNames, droplets }, node);
      if (a.access) access.set(node, a.access);
      // An emergency revocation on an opted-out node is not a hold: its removal is cut off at the Worker (no route
      // needed), then stops for a person (its access block says so). On an opted-in node it holds as before.
      if (a.hold && !(a.access?.block === "revoked" && optedOut(desired.droplets.find((d) => d.name === node)))) hold(node, a.hold);
    }
    return access;
  }

  /**
   * The approved agent plan of this run, read-only, over what observe read: in apply the dispatched commit and its
   * checkouts (ctx.run), in check and drift the head as the would-be approved commit (ctx.proposed). The same
   * computation as the applier's (approvedIntent), so its change ops are exactly the ones the applier will accept,
   * unless a fresh read at apply time differs (then the applier holds every agent change).
   */
  async function changes(desired: DesiredState, read: MonitoringInventory): Promise<AgentGate> {
    const source = ctx.mode === "apply"
      ? ctx.run && { sha: ctx.run.approvedSha, head: ctx.run.head, ...(ctx.run.base ? { base: ctx.run.base } : {}) }
      : ctx.proposed;
    if (!source) return { held: ctx.mode === "apply" ? NO_APPROVED_RUN : NO_PROPOSED_COMMIT };
    // As the applier: in observe mode OneUptime publishes no verified routes, so no agent change can run.
    if (ctx.account.oneuptime?.mode === "observe") return { held: APPLIER_HELD.observe };
    if (originClaimed(desired)) return { held: APPLIER_HELD.origin };
    const s = await state();
    if (!s || !(await readBootstrap(s))) return { held: `held: ${notConfigured([BOOTSTRAP_FILE])}` };
    // A first install in the apply that attaches the grant: a node whose installer grant this round's Cloudflare plan
    // attaches (and no block) is planned as if derived. Only the plan predicts: the applier reads access afresh, and a
    // node whose attach did not happen is then held with its service (reconcileChanges).
    const access = new Map(read.access);
    for (const node of seams.installerReads?.attaching() ?? []) {
      const a = access.get(node);
      if (a && a.block === undefined && !a.derived) access.set(node, { ...a, derived: true });
    }
    const r = await approvedIntent({ state: s, storage: (service) => rolloutStorage(s, service), desired, access,
      holds: read.holds ?? new Map(), approvedSha: source.sha, head: source.head, ...(source.base ? { base: source.base } : {}),
      roster: "plan" });
    if (r.status === "held") return { held: r.reason };
    const code = await codeDue(s);
    return { ops: new Map(r.intent.ops.map((op) => [op.key, op])), holds: r.intent.holds, heldServices: r.intent.heldServices,
      due: { ...r.due(r.intent), ...(code ? { code } : {}) } };
  }
  /**
   * The Worker version transport over this run's build (apply only), or why there is none. Reading with it writes
   * nothing. apply.yml builds the module (the "Bundle the monitoring Worker" step): absent, it is a named missing input.
   */
  async function openUploader(s: StateBranch, propagation?: Propagation): Promise<{ uploader: NonNullable<ApplierSeams["uploader"]> } | { hold: string }> {
    if (seams.uploader) return { uploader: seams.uploader };
    const bootstrap = await readBootstrap(s);
    const bundle = await workerBundle(env, seams.bundlePath), { paging } = pagingInputs(secrets);
    if (!bootstrap || !bundle) return { hold: notConfigured([bootstrap ? WORKER_BUNDLE_INPUT : BOOTSTRAP_FILE]) };
    try {
      return { uploader: createWorkerUploader({ mode: "apply", accountId: ctx.account.cloudflare.account_id, namespaceId: bootstrap.namespaceId,
        apiToken: secrets.require("MONITORING_WORKER_TOKEN"), fetch: ctx.fetch, operatorDigests: bootstrap.operatorDigests, bundle,
        journal: versionJournal(s), preflight: workerPreflight, telemetryToken: secrets.require("MONITORING_OTLP_TOKEN"), ...(propagation ? { propagation } : {}), ...(paging ? { paging } : {}) }) };
    } catch {
      return { hold: APPLIER_HELD.uploader };
    }
  }
  /** Whether this run has to deploy the Worker for its code alone. Not in check and drift: they build no Worker. A missing
   * build holds nothing here: the applier names it for the changes that need it. */
  async function codeDue(s: StateBranch): Promise<AgentDue["code"]> {
    if (!apply) return undefined;
    const opened = await openUploader(s);
    if (!("uploader" in opened)) return { action: "report", reason: `not checked for new Worker code: ${opened.hold}` };
    try {
      return await opened.uploader.outdated?.() ? { action: "update", reason: DUE.code } : undefined;
    } catch {
      return { action: "report", reason: CODE_UNREAD };
    }
  }
  function originClaimed(desired: DesiredState): boolean {
    const origin = monitoringWorkerOrigin(ctx.account);
    return origin !== undefined && isDeclaredOrigin(origin, declaredHostnames(desired));
  }
  const gate = switchOn ? { changes } : {};

  if (!apply || missing.length) return { missing, inventory, ...gate, ...transport };

  // ---------- the applier (apply only, nothing missing) ----------
  // Writable Monitoring state, opened on the applier's first call only.
  const ghToken: string = token;
  const writable = seams.state ?? stateOpener(ctx, ghToken, true);
  const value = (name: MonitoringEnvName) => secrets.require(name);

  async function applier(run: ApplierRun): Promise<BuiltApplier> {
    const now = () => ctx.now().getTime();
    const hold = (why: string) => heldApplier(ctx.mode, now, why);
    // Nothing is read or written unless the run was approved, the switch is on, the reviewed base loaded and this
    // run's earlier providers verified their results.
    const approvedRun = ctx.run;
    if (!approvedRun) return hold(NO_APPROVED_RUN);
    if (env["MONITORING_AGENTS_ENABLED"] !== "true") return hold(APPLIER_HELD.switchOff);
    if (!approvedRun.base) return hold(`held: ${BASE_UNKNOWN[approvedRun.baseUnavailable ?? "none"]}`);
    const refs = ctx.results?.oneuptimeRefs(), zones = ctx.results?.cloudflareZones();
    if (ctx.account.oneuptime?.mode === "observe") return hold(APPLIER_HELD.observe);
    if (!refs || !zones) return hold(APPLIER_HELD.results);
    const absent: string[] = [];
    // The agent appends /otlp itself: its OTLP origin is the OneUptime instance's origin.
    const otlpOrigin = httpsOrigin(ctx.account.oneuptime?.url);
    if (!otlpOrigin) absent.push("account.oneuptime.url");
    absent.push(...pagingInputs(secrets).missing);
    const source = env["GITHUB_SHA"];
    if (typeof source !== "string" || !SHA.test(source)) absent.push("GITHUB_SHA");
    const cf = cfAccount();
    if (!cf) absent.push("CF_API_TOKEN");
    if (absent.length || !otlpOrigin || !source || !cf) return hold(notConfigured(absent));
    try {
      return await build(run, { approvedSha: approvedRun.approvedSha, head: approvedRun.head, base: approvedRun.base, refs, zones, otlpOrigin, source, cf, now, hold });
    } catch (cause) {
      ctx.trace?.(`monitoring applier not built: ${cause instanceof Error ? `${cause.name}: ${cause.message}` : "unexpected error"}`);
      return hold(applierFailed(cause));
    }
  }

  async function build(run: ApplierRun, i: {
    approvedSha: string; head: NonNullable<RunContext["run"]>["head"]; base: NonNullable<NonNullable<RunContext["run"]>["base"]>;
    refs: NonNullable<ReturnType<NonNullable<RunContext["results"]>["oneuptimeRefs"]>>; zones: NonNullable<ReturnType<NonNullable<RunContext["results"]>["cloudflareZones"]>>;
    otlpOrigin: string; source: string; cf: Pick<CfClient, "listAccessApps" | "listAccessPolicies" | "updateApp">; now: () => number;
    hold: (why: string) => BuiltApplier;
  }): Promise<BuiltApplier> {
    const { desired } = run;
    const { approvedSha, hold, now, cf } = i;
    // Before anything is read or built, so before every request that carries an operator token.
    if (originClaimed(desired)) return hold(APPLIER_HELD.origin);
    const s = await writable();
    const bootstrap = s && await readBootstrap(s);
    if (!s || !bootstrap) return hold(notConfigured([BOOTSTRAP_FILE]));
    const readToken = value("MONITORING_OPERATOR_READ_TOKEN"), writeToken = value("MONITORING_OPERATOR_TOKEN");
    if (sha256(readToken) !== bootstrap.operatorDigests.read || sha256(writeToken) !== bootstrap.operatorDigests.write) return hold(APPLIER_HELD.tokens);

    // The observe-time reader again, fresh: per-node holds (malformed state, traces, installer) and installer access.
    const read = await inventory(desired.droplets.filter((d) => d.monitoring).map((d) => d.name).sort(), desired, true);
    if (read.missing?.length) return hold(notConfigured(read.missing));
    const holds = new Map<string, string>(read.holds ?? []);

    // The plan's own computation (approvedIntent) over these fresh reads, with the journal session writable (removalStorage).
    const r = await approvedIntent({ state: s, storage: (service) => removalStorage(s, service), desired, access: read.access, holds,
      approvedSha, head: i.head, base: i.base, roster: "apply" });
    if (r.status === "held") return hold(r.reason);
    const { inputs, roster } = r;
    const session = r.session!;
    const { credentialGenerations } = inputs;
    // Node by node: a planned change that differs from the fresh derivation holds that node (and its service's cohort);
    // the rest of the run proceeds. Holding everything stays the fail-safe when it cannot be settled per node.
    const settled = reconcileChanges(run.ops, r.intent, holds, r.rederive,
      (node) => desired.droplets.find((d) => d.name === node)?.monitoring?.service);
    if (!settled) return hold(APPLIER_HELD.ops);
    const { intent, skip } = settled;
    const approved = { ...intent.approvedPlan, wanted: new Set(intent.approvedPlan.wanted), changes: new Map(intent.approvedPlan.changes) };
    // The applier-only work still due over these fresh reads: a planned trigger op no longer in it is skipped as done.
    const still = r.due(intent);
    const due = new Set([...[...still.worker.keys()].map((k) => `monitoring-worker:${k}`), ...[...still.records.keys()].map((k) => `agent-record:${k}`)]);
    // The Worker pass below deploys this build's code whatever else it does; the row is judged by reading it back.
    const code = run.ops.find((op) => op.kind === "monitoring-worker-code");
    if (code) due.add(`${code.kind}:${code.key}`);
    // A planned trigger op no longer due because its service or node is held at apply time says so, never "done".
    const heldTriggers = new Map<string, string>();
    for (const op of run.ops) {
      const key = `${op.kind}:${op.key}`;
      if (op.kind === "agent-installation" || due.has(key)) continue;
      if (op.kind === "agent-record" && intent.holds.has(op.key)) heldTriggers.set(key, `held at apply time: ${intent.holds.get(op.key)}`);
      if (op.kind === "monitoring-worker" && intent.heldServices.has(op.key)) {
        const node = desired.droplets.find((d) => d.monitoring?.service === op.key && intent.holds.has(d.name))?.name ??
          (intent.holds.has(op.key) ? op.key : undefined);
        heldTriggers.set(key, `held: its service is held at apply time${node ? ` (${displayName(node)}: ${intent.holds.get(node)})` : ""}`);
      }
    }
    // The journal as this run left it: affirmative evidence for each trigger op's outcome, read afresh.
    const after = async () => {
      const pending = new Set<string>(), switched = new Set<string>(), agents = new Map<string, ApplyEnrollment>(), committed = new Set<string>();
      const retiring = new Set<string>();
      for (const { service } of roster) {
        const raw = await s.read(rolloutFile(service)) as { agents?: Record<string, ApplyEnrollment>; pending?: unknown; committed?: unknown;
          retiring?: unknown } | undefined;
        if (raw?.pending) pending.add(service);
        if (raw?.committed) committed.add(service);
        if (raw?.retiring) retiring.add(service);
        for (const [node, entry] of Object.entries(raw?.agents ?? {})) {
          agents.set(node, entry);
          // A switch still unjournaled after the run is as unresolved as a pending row (an unknown entry has its own row).
          if (entry.transition && entry.managed && !entry.unknown) switched.add(service);
        }
      }
      const codeLive = code ? await uploader.outdated?.().then((x) => !x, () => false) : undefined;
      return { pending, switched, agents, committed, retiring, ...(codeLive === undefined ? {} : { codeLive }) };
    };

    // Held for the deployer and quiesce: unavailable or frozen droplets, held nodes and the intent's holds. An admitted
    // removal is never held here (a gone droplet's or an emergency-revoked node's cut-off needs no route).
    const removing = new Set([...approved.changes].flatMap(([node, c]) => (c.kind === "remove" && !c.held ? [node] : [])));
    const holdOut = new Set([...inputs.holdOut, ...holds.keys(), ...intent.holds.keys()].filter((n) => !removing.has(n)));
    // The planned retirements still due: a service gone from head with no agent enrolled. Only a frozen droplet or a node
    // hold holds one: a deleted or not provisioned droplet is no reason to keep serving its slot (retirement touches the
    // Worker alone). A held node of the service (its root, or a node in a slot of it) leaves it as it is, saying so.
    const retireRows = new Set(run.ops.flatMap((op) => (op.kind === "monitoring-worker" && op.reason === DUE.retire &&
      still.worker.get(op.key) === DUE.retire ? [op.key] : [])));
    const absentOnly = (node: string) => inputs.holdOut.has(node) && !holds.has(node) && !intent.holds.has(node) &&
      desired.droplets.find((d) => d.name === node)?.frozen !== true;
    const retireHold = new Set([...holdOut].filter((node) => !absentOnly(node)));

    const origin = monitoringWorkerOrigin(ctx.account)!;
    // A held node is never issued a credential: the store derives none for it.
    const store = await openCredentialStore({ state: s, key: decodeCredentialKey(value("MONITORING_CREDENTIAL_KEY"))!,
      otlpToken: value("MONITORING_OTLP_TOKEN"), coordinatorOrigin: origin, otlpOrigin: i.otlpOrigin,
      credentialGenerations: new Map([...credentialGenerations].filter(([node]) => !holdOut.has(node))) });

    // One window for the whole run: opened by each promotion, so a run that promotes nothing never waits.
    const propagation = createPropagation(now, ctx.sleep);
    const opened = await openUploader(s, propagation);
    if (!("uploader" in opened)) return hold(opened.hold);
    const { uploader } = opened;

    const zoneNames = desired.account.cloudflare.zones;
    const serviceOf = new Map(desired.droplets.flatMap((d) => (d.monitoring?.needsAgent ? [[d.name, d.monitoring.service] as const] : [])));
    let remote: SshRemote;
    try {
      remote = (seams.remote ?? createSshRemote)({ targets: sshTargets(desired, session.observed, zoneNames),
        sshKey: value("MONITORING_SSH_KEY"), accessClientId: value("MONITORING_ACCESS_ID"),
        accessClientSecret: value("MONITORING_ACCESS_SECRET"), user: SSH_USER, withVerifiedAgent: verifiedAgentWith(env["AGENT_DOWNLOAD_TOKEN"]),
        ...(ctx.trace ? { trace: ctx.trace } : {}), enrollment: transportEnrollment(store, serviceOf) });
    } catch {
      return hold(APPLIER_HELD.transport);
    }

    // The run's own Worker pass: approved deploys only; every other agent entry, a held node's or a not yet quiesced
    // removal's, carried from the active slot as it is; retirement only with every node's counter bump committed first.
    const operator = { origin, readToken, fetch: ctx.fetch };
    let serving = await uploader.serving().catch(() => undefined);
    const heartbeat = operatorHeartbeat({ ...operator, now, sleep: ctx.sleep });
    const slots = await readWorkerSlots(serving, operatorStatus(operator));
    let config: WorkerConfigV1;
    try {
      const generations = new Map([...new Set(monitoredMembers(desired).map((m) => m.monitoring.service))]
        .map((service) => [service, slots.get(service)?.active ?? 1]));
      config = workerConfig(desired, i.refs, { zones: i.zones, generations, credentialGenerations });
      // A service whose every agent node, its root included, is finishing a removal retires as for an opt-out (a root
      // leaves the Worker only with its service); the next apply's install deploys it again.
      config = { ...config, services: config.services.filter((x) => {
        const agents = x.nodes.filter((n) => n.version).map((n) => n.node);
        return !agents.includes(x.service) || !agents.every((n) => removing.has(n));
      }) };
    } catch (e) {
      if (e instanceof WorkerConfigError) return hold(APPLIER_HELD.config);
      throw e;
    }
    const proposal = mainProposal({ desired: config, serving, active: new Map([...slots].map(([svc, x]) => [svc, x.active])), approved,
      heldServices: intent.heldServices });
    const retireHeld = new Map<string, string>();
    for (const service of retireRows) {
      const members = [service, ...(serving?.config.services ?? []).filter((x) => x.service === service).flatMap((x) => x.nodes.map((n) => n.node))];
      const node = members.find((n) => retireHold.has(n));
      if (node) retireHeld.set(service, `held: ${displayName(node)} is held (${holds.get(node) ?? intent.holds.get(node) ?? "the droplet is frozen"})`);
    }
    for (const [service, why] of retireHeld) heldTriggers.set(`monitoring-worker:${service}`, why);
    const listed = retiringServices({ serving, desired: config, highWater: new Map([...slots].map(([svc, x]) => [svc, x.highWater])), approved,
      heldServices: intent.heldServices, holdOut, enrolled: session.observed });
    // A service with agent nodes retires in the main pass, carried by its removals (bump-first). One with none (edge-only)
    // retires only on its planned row, in a pass of its own after the main pass: its failure is its row's alone.
    const retiring = new Map([...listed].filter(([, r]) => r.nodes.length));
    const retiringEdge = new Map([...retiringServices({ serving, desired: config, highWater: new Map([...slots].map(([svc, x]) => [svc, x.highWater])),
      approved, heldServices: intent.heldServices, holdOut: retireHold, enrolled: session.observed })]
      .filter(([svc, r]) => !r.nodes.length && retireRows.has(svc) && !retireHeld.has(svc)));

    const mainHead = approvedHead({ repo: ctx.account.github.infra_repo, token: ghToken, fetch: ctx.fetch, sha: approvedSha });
    // The main pass's deployer journals through the fence, so the recheck can tell the activations its worker.activate
    // begins in this run from every other outstanding one. Removal passes use the journal itself.
    const fence = activationFence(session.journal);
    const deployDeps: Omit<DeployDeps, "committed" | "holdOut"> = { mode: "apply", journal: session.journal, pinnedOrigin: origin,
      operator: { origin, readToken, writeToken, fetch: ctx.fetch }, uploader, credentials: store, preflight: workerPreflight,
      approval: { sha: approvedSha, head: mainHead }, declaredHostnames: inputs.declaredHostnames, now, sleep: ctx.sleep, propagation,
      log: (event: DeployEvent, counts?: Record<string, number>) => ctx.trace?.(`worker pass: ${event}${counts ? ` ${JSON.stringify(counts)}` : ""}`) };
    const traced = (pass: DeployResult) => {
      ctx.trace?.(`worker pass: ${pass.outcome}${pass.reason ? ` (${pass.reason})` : ""}`);
      for (const [service, r] of pass.services) {
        ctx.trace?.(`worker pass: ${displayName(service)} generation ${r.generation} ${r.state}${r.reason ?? r.failure ? ` (${r.reason ?? r.failure})` : ""}, cohort ${r.cohort.length}, held out ${r.heldOut.length}`);
      }
      return pass;
    };
    const resumable = (why: string | undefined) => why === ACTIVATION_PENDING || why === SWITCH_UNJOURNALED;
    // The deployer's hold-out, minus a node held only because its service's activation is pending or its switch unjournaled (the intent gives that
    // reason only to a node in the full installer scope, and never over another): the pass may resend that activation
    // (the same slot this approval desires), and the service itself is left out of the proposal.
    const deployHoldOut = new Set([...inputs.holdOut, ...holds.keys(),
      ...[...intent.holds].filter(([, why]) => !resumable(why)).map(([node]) => node)].filter((n) => !removing.has(n)));
    const resendable = (service: string, entry: ServiceConfig) => {
      const want = config.services.find((x) => x.service === service);
      return !!want && sameContent(entry, want);
    };
    const deploy = (desiredConfig: WorkerConfigV1, committed: ReadonlyMap<string, string>, journal = session.journal) =>
      createWorkerDeployer({ ...deployDeps, journal, committed, holdOut }).deployWorker(i.source, desiredConfig);
    const deployMain = (desiredConfig: WorkerConfigV1, committed: ReadonlyMap<string, string>) =>
      createWorkerDeployer({ ...deployDeps, waitForSettings: true, journal: fence.journal, committed, holdOut: deployHoldOut, resendable, recovered: first.proofs })
        .deployWorker(i.source, desiredConfig);
    // Resume every activation an earlier run (of any approval) left unresolved, from verified evidence only (U3): settle a
    // landed one, build fresh proofs for one not landed, adopt an unjournaled switch this commit wants. Before the Worker
    // pass, so the pass sees it committed or sends its activation; after it again, for one the pass resent.
    const resume = async (current: ServingWorker | undefined, only?: ReadonlySet<string>) => resumeActivations({
      pending: (await session.journal.pending()).filter((p) => !only || only.has(p.service)), serving: current,
      status: operatorStatus(operator), heartbeat, now,
      agents: async (service) => ((await s.read(rolloutFile(service))) as { agents?: Record<string, ApplyEnrollment> } | undefined)?.agents ?? {},
      held: (node) => holds.get(node) ?? (inputs.holdOut.has(node) ? "the droplet is frozen or unavailable" : undefined) ??
        (resumable(intent.holds.get(node)) ? undefined : intent.holds.get(node)),
      settle: (input) => session.settleLanded(input),
      approval: { sha: approvedSha, resendable },
      local: async (node) => {
        const r = await remote.run(node, "status", {});
        return r.ok ? r.current : undefined;
      },
      ...(only ? {} : { adopt: { services: roster.map((r) => r.service),
        begin: (row: PendingActivation, nodes: string[]) => session.adoptSwitched(row, nodes) } }),
    });
    const first = await resume(serving);
    const notes = first.notes;
    // Per marked service head publishes again: WITHDRAWN_NOTE, or why its withdrawal was not verified.
    const withdrawals = new Map<string, string>();
    const wantedAgain = [...session.retiring.keys()].filter((svc) => config.services.some((x) => x.service === svc)).sort(byCodePoint);
    /** Leaves a service, and its agents' deploys with it, out of this run. */
    const leaveOut = (service: string, reason: string) => {
      proposal.services = proposal.services.filter((x) => x.service !== service);
      for (const [node, change] of intent.approvedPlan.changes) {
        if (change.kind !== "deploy" || change.config.service !== service) continue;
        approved.changes.delete(node);
        // Not wanted in this run either: its finished removal's marker is then left as it is, never cancelled.
        if (session.observed.get(node)?.tombstone) approved.wanted.delete(node);
        skip.set(node, reason);
      }
    };
    // A service head publishes whose journal still holds the receipt of a slot the Worker no longer serves: its
    // retirement landed and was not recorded yet (its removals just finished, or the run stopped first). Record it now
    // (its receipt and mark dropped), so the main pass deploys the service afresh above its tombstone. The only place a
    // retired service's receipt goes before a re-add: one it cannot record is left out of this run, its installs with it
    // (the applier admits every cohort or none), never deployed over it. Not while it is held: the pass leaves it alone.
    for (const { service } of config.services) {
      if (!session.committed.has(service) || intent.heldServices.has(service) || !serving ||
          serving.config.services.some((x) => x.service === service)) continue;
      const note = await recordRetirement({ service, serving, status: operatorStatus(operator), record: (input) => session.recordRetired(input) });
      if (note === RETIRED_NOTE) continue;
      withdrawals.set(service, `its retirement landed, but ${note}`);
      leaveOut(service, `held: its service's earlier retirement landed, but ${note}; the next apply tries again`);
    }
    // Receipts read afresh: a row settled above is committed now.
    const receipts = await committedReceipts(s).catch(() => session.committed);
    // A hostname that moves to a service while another's published slot still holds it: one name in two services makes the
    // Worker refuse everything. Only the claiming service waits, as it is; the next apply finds the claim still due.
    if (withWorkers(roster)) {
      const waiting = waitingClaims({ proposal, serving, active: new Map([...slots].map(([svc, x]) => [svc, x.active])), receipts });
      for (const [service, { name, owner }] of waiting) {
        // The next plan finds the claim by the content of the slot committed last. A journal from before that was recorded
        // gets it now, from exactly the slot it committed. A service never committed, or with an agent change, is due anyway.
        const receipt = receipts.get(service);
        let found = receipt === undefined || intent.ops.some((op) => serviceOfOp(op) === service);
        if (!found) {
          const active = serving?.config.services.find((x) => x.service === service && x.generation === slots.get(service)?.active);
          found = !!serving && !!active && slotHash(serving, active) === receipt &&
            await session.recordContent({ service, hash: receipt!, content: serviceContent(active) }) === "recorded";
        }
        // Prepared by a run that stopped there, and gone from head: with no receipt nothing plans its retirement.
        const stranded = slots.get(owner)?.active === null && !receipts.has(owner) && !config.services.some((x) => x.service === owner) &&
          !retiring.has(owner);
        const why = waiting.has(owner) ? "waits too" : intent.heldServices.has(owner) || retireHeld.has(owner) ? "is held" : undefined;
        const who = displayName(owner);
        const reason = `held: ${name} is still published for ${who}` +
          (!found ? `; the journal doesn't show what ${displayName(service)} runs now, so no later apply finds this by itself: change something else in its monitoring after this apply`
            : why ? `, which ${why}; deployed by a later apply, once ${who} has let go of it`
            : stranded ? `, which was never activated, so nothing retires it: deploy ${who} once without ${name} first` : "; deployed by the next apply");
        heldTriggers.set(`monitoring-worker:${service}`, reason);
        leaveOut(service, reason);
      }
    }
    // Write-ahead: each retiring service's journal is marked before its tombstone is published; one the journal could
    // not mark is not retired in this run.
    const mark = async (service: string, generation: number) => (await session.markRetiring({ service, generation })) === "marked";
    const worker = fence.worker(traced(retiring.size
      ? await bumpBeforeRetire(store, new Map([...retiring].map(([svc, r]) => [svc, r.nodes])), async (bumped) => {
        const marked = new Set<string>();
        for (const [svc, r] of retiring) if (bumped.has(svc) && await mark(svc, r.generation)) marked.add(svc);
        return deployMain({ ...proposal, tombstones: [...retiring].filter(([svc]) => marked.has(svc))
          .map(([service, r]) => ({ service, generation: r.generation })) }, receipts);
      })
      : await deployMain(proposal, receipts)));
    // A row the pass resent and the Worker now reads back active: settle it the same way (only those: a row that did not
    // land before the pass is not waited on twice).
    // A row the evidence check already refused before the pass (landed, members unproven) is not waited on twice.
    const sent = (note: string | undefined) => note === undefined || note.startsWith("the activation has not landed") || note.startsWith("adopted");
    const resent = new Set([...worker.services].flatMap(([service, r]) => (r.state === "activated" && sent(first.notes.get(service)) ? [service] : [])));
    if (resent.size && (await session.journal.pending().catch(() => [])).some((p) => resent.has(p.service))) {
      serving = await uploader.serving().catch(() => undefined);
      // The pass has already written: a state read that fails here is a note on those rows, never a throw that would
      // report the whole run as held with nothing written. The next apply settles them.
      const settled = await resume(serving, resent).catch(() => ({ notes: new Map([...resent].map((x) => [x, "Monitoring state could not be read"] as const)) }));
      for (const [service, note] of settled.notes) notes.set(service, note);
    }

    // The edge-only retirements: the existing deployer's retirement (tombstone, revoke, slots released), one pass per
    // service naming only its tombstone, so every other service is carried as it is. Held out of it: every service with an outstanding
    // activation (the main pass resumed those; this pass never resends one). Then each planned retirement is read back from
    // the Worker and recorded in its journal, also one an earlier run left un-recorded.
    if (retireRows.size) {
      // One pass per service: the deployer stops a pass at its first failed revoke, so a shared pass would share fate.
      const failed = new Map<string, string>();
      for (const [service, r] of [...retiringEdge].sort(([a], [b]) => byCodePoint(a, b))) {
        // Fail closed: without the outstanding activations this pass could resend one the main pass left pending.
        const outstanding = await session.journal.pending().then((rows) => rows.map((p) => p.service), () => undefined);
        if (!outstanding) { failed.set(service, "the journal's outstanding activations could not be read"); continue; }
        if (!await mark(service, r.generation)) { failed.set(service, "the journal could not mark the retirement before its tombstone"); continue; }
        const pass = traced(await createWorkerDeployer({ ...deployDeps, committed: await committedReceipts(s).catch(() => session.committed),
          holdOut: new Set([...retireHold, ...outstanding]) }).deployWorker(i.source,
          { v: 1, services: [], tombstones: [{ service, generation: r.generation }] }));
        if (pass.outcome === "failed" || pass.outcome === "refused") {
          failed.set(service, `the Worker pass ${pass.outcome} (${pass.reason ?? pass.services.get(service)?.reason ?? pass.outcome})`);
        } else if (pass.services.get(service)?.failure === "closing-out") failed.set(service, RETIRE_CLOSING_OUT);
      }
      const current = await uploader.serving().catch(() => undefined);
      for (const service of [...retireRows].sort(byCodePoint)) {
        if (retireHeld.has(service)) continue;
        notes.set(service, await recordRetirement({ service, serving: current, status: operatorStatus(operator), failed: failed.get(service),
          record: (input) => session.recordRetired(input) }));
      }
    }

    // Each stalled retirement of a service head publishes again: read back from the Worker (the service serves a slot
    // with no tombstone above it: the main pass stopped publishing it, or deployed the service afresh above it), then
    // the journal's mark is cleared. A planned withdrawal row is reported from this note. Read-only on the Worker, so
    // also for a held service (say one whose pending activation this run resumed, and with it the withdrawal).
    if (wantedAgain.length) {
      const current = await uploader.serving().catch(() => undefined);
      for (const service of wantedAgain) {
        const note = await recordWithdrawal({ service, generation: session.retiring.get(service)!, serving: current,
          status: operatorStatus(operator), clear: (input) => session.clearRetiring(input) });
        if (!withdrawals.has(service)) withdrawals.set(service, note);
      }
    }
    const withdrawing = new Set(wantedAgain);

    const principalId = desired.account.cloudflare.service_tokens[INSTALLER_TOKEN] || undefined;
    // Frozen: every outstanding activation except exactly those the main pass's worker.activate began in this run (each
    // cleared by its cohort commit; the recheck between the two must see the cohort as it is). See activationFence.
    const released = freshInstallerAccess({ state: s, cf, principalId, zoneNames, droplets: releasingDroplets(desired.droplets, session.observed) });
    const fresh = productionRecheck({ env, head: mainHead, pending: fence.pending,
      roster: new Map(roster.map((r) => [r.service, r.nodes])),
      // An emergency revocation holds a node that is opted in, so also one whose earlier removal is being finished.
      access: async (nodes) => new Map([...await released(nodes)].filter(([node, a]) =>
        a.block !== "revoked" || optedOut(desired.droplets.find((d) => d.name === node)))) });
    const heldNodes = [...holds.keys()];
    const deps: AgentApplyDeps = {
      mode: ctx.mode,
      approvedPlan: async () => approved,
      // A held node is frozen for every step, whatever the fresh read says.
      recheck: async (nodes) => {
        const r = await fresh(nodes);
        return { ...r, frozen: new Set([...r.frozen, ...heldNodes]) };
      },
      now,
      transportEvidence: (reply) => remote.transportEvidence(reply),
      heartbeat,
      worker,
      inventory: session.inventory,
      cleanup: removalCleanup({ credentials: store, deploy, committed: () => committedReceipts(s), held: holdOut, withdrawing,
        serving: () => uploader.serving(), operator, rolloutEnabled: true, transportAvailable: seams.transportAvailable ?? AGENT_TRANSPORT_AVAILABLE,
        installer: { state: s, cf, principalId, zoneNames }, now, sleep: ctx.sleep }),
    };
    return { deps, remote, triggers: { due, held: heldTriggers, after },
      pass: { outcome: worker.outcome, ...(worker.reason ? { reason: worker.reason } : {}), services: worker.services, notes, withdrawals },
      ...(skip.size ? { skip } : {}) };
  }

  return { missing, inventory, applier, ...gate, ...transport };
}

/**
 * Tells the activations a deploy result's activate() begins from every other outstanding one. Give `journal` to the
 * deployer that made the result and wrap the result with `worker`: a record begun through the journal while that
 * activate() runs is this run's own cohort activation. `pending` is the journal's outstanding records without exactly
 * those (service, generation, hash, approval). Anything else outstanding is kept, and so freezes its service: a
 * record pending before the run, one another approval began, and one this run began elsewhere (a removal pass's,
 * through the journal itself) or left behind outside an activate() call.
 */
export function activationFence(inner: ActivationJournal): {
  journal: ActivationJournal;
  worker(result: DeployResult): DeployResult;
  pending(): Promise<readonly PendingActivation[]>;
} {
  const own = new Set<string>();
  let activating = 0;
  const keyOf = (r: PendingActivation) => canonicalJson([r.service, r.generation, r.hash, r.approvedSha]);
  const journal: ActivationJournal = {
    pending: () => inner.pending(),
    begin: async (record) => {
      const mine = activating > 0;
      await inner.begin(record);
      if (mine) own.add(keyOf(record));
    },
    clear: (record) => inner.clear(record),
    commitEdge: (record) => inner.commitEdge(record),
    markClosingOut: (record, proofs) => inner.markClosingOut(record, proofs),
  };
  return {
    journal,
    worker: (result) => new Proxy(result, {
      get(target, prop, receiver) {
        if (prop !== "activate") return Reflect.get(target, prop, receiver);
        return async (node: string, proof?: Parameters<DeployResult["activate"]>[1]) => {
          activating++;
          try { await target.activate(node, proof); } finally { activating--; }
        };
      },
    }),
    pending: async () => (await inner.pending()).filter((p) => !own.has(keyOf(p))),
  };
}

/** Every agent row of a check or drift run given no full --commit: there is no commit to plan agent changes for. */
export const NO_PROPOSED_COMMIT = "held: no commit to plan agent changes for: the run was given no full --commit";

type ReadyIntent = Extract<ReturnType<typeof reconstructAgentIntent>, { status: "ready" }>;

/**
 * The approved agent plan over one set of reads: the rollout journal session over the complete roster (every
 * rollout/<service>.json service, so pending() covers services gone from both checkouts, plus every desired agent
 * service), the single credentialGenerations map (the Worker config, the intent and the credential store all use it),
 * the trusted allowlist and reconstructAgentIntent. The plan (`roster: "plan"`, read-only storage) and the applier
 * (`"apply"`, its writable removalStorage) both call it, so the plan's change ops are the ones the applier accepts.
 * An empty roster (no journal and no provisioned agent node) has no session: the plan derives over an empty
 * inventory, the applier holds (it needs a session, and nothing can change then).
 */
async function approvedIntent(o: {
  state: StateBranch; storage: (service: string) => RolloutStorage; desired: DesiredState;
  access: ReadonlyMap<string, AgentAccess>; holds: ReadonlyMap<string, string>;
  approvedSha: string; head: InfraConfig; base?: InfraConfig; roster: "plan" | "apply";
}): Promise<{ status: "held"; reason: string } | {
  status: "ready"; intent: ReadyIntent; inputs: ReturnType<typeof rolloutInputs>;
  roster: Omit<RolloutService, "storage">[]; session?: Awaited<ReturnType<typeof openRolloutJournal>>;
  /** The same derivation over the same reads, with more nodes held (frozen). Never reopens the journal. */
  rederive(holds: ReadonlyMap<string, string>): { status: "held"; reason: string } | { status: "ready"; intent: ReadyIntent };
  /** The work only the applier's run performs for this derivation, outside its agent change ops. */
  due(intent: ReadyIntent): AgentDue;
}> {
  const { desired, approvedSha } = o;
  const roster = await journalRoster(o.state, desired);
  if (!roster || (!roster.length && o.roster === "apply")) return { status: "held", reason: APPLIER_HELD.roster };
  let session: Awaited<ReturnType<typeof openRolloutJournal>> | undefined;
  if (roster.length) {
    try {
      session = await openRolloutJournal(approvedSha, roster.map((r) => ({ ...r, storage: o.storage(r.service) })));
    } catch {
      return { status: "held", reason: APPLIER_HELD.roster };
    }
  }
  const entries = session?.observed ?? new Map<string, ApplyEnrollment>();
  const instanceIds = session?.instanceIds ?? new Map<string, number>();
  const pendingRows = session ? await session.journal.pending() : [];
  const pendingServices = new Set(pendingRows.map((p) => p.service));
  const inputs = rolloutInputs(desired, { inventory: entries });
  const { credentialGenerations } = inputs;
  const allowlist = trustedAllowlist({ desired, entries, instanceIds, credentialGenerations, access: o.access, arch: releaseArch(o.head.agentReleases) });
  // The intent knows droplets only. A frozen Worker holds its service there as a frozen droplet does, so everything after
  // it (the plan's rows, the Worker pass, the retirement) leaves that service as it is.
  const frozenWorkers = new Map([...frozenWorkerNames(o.head, o.base)].map((name) => [workerService(name), WORKER_FROZEN]));
  // Held nodes are independent guards: the intent holds them (and their services) like frozen nodes.
  const derive = (holds: ReadonlyMap<string, string>) => {
    const intent = reconstructAgentIntent({ approvedSha, ...(o.base ? { base: o.base } : {}), head: { sha: approvedSha, config: o.head }, desired,
      inventory: { complete: true, entries, instanceIds }, allowlist, credentialGenerations, frozen: new Set(holds.keys()), pendingServices });
    if (intent.status === "ready") return { status: "ready" as const, intent: { ...intent, holds: new Map([...intent.holds, ...frozenWorkers]),
      heldServices: new Set([...intent.heldServices, ...frozenWorkers.keys()]) } };
    return { status: "held" as const, reason: `held: ${intent.reason}` };
  };
  const first = derive(o.holds);
  if (first.status === "held") return first;
  const due = (intent: ReadyIntent) => dueWork({ intent, ...(o.base ? { base: o.base } : {}), head: o.head, pending: pendingRows,
    committed: session?.committed ?? new Map(), content: session?.committedContent ?? new Map(), retiring: session?.retiring ?? new Map(),
    withWorkers: withWorkers(roster), workers: new Map(desired.workers.flatMap(({ monitoring: m }) => (m ? [[m.service, m] as const] : []))) });
  return { status: "ready", intent: first.intent, inputs, roster, rederive: derive, due, ...(session ? { session } : {}) };
}

/** Why a service is held whose Worker's file (or, once removed, its base's) says frozen. */
export const WORKER_FROZEN = "the Worker is frozen";

/** The live Worker's code could not be compared with this build's. */
export const CODE_UNREAD = "not checked: the live monitoring Worker's code could not be read, so new code would not be noticed in this run";

/** Why the applier's run has work outside any agent change op (U3). Causes only, never a value. */
export const DUE = {
  pending: (generation: number) => `${PENDING_DUE} (generation ${generation}): the Worker pass settles it, resends it, or reports it still pending`,
  switched: (generation: number) => `${SWITCHED_DUE} (generation ${generation}): the Worker pass ` +
    "adopts and activates it on its members' evidence, or reports why not",
  worker: "deploy the reviewed Worker change: no agent change in this service",
  code: "deploy the monitoring Worker's new code: this build differs from the live one. No service's settings change",
  differs: "deploy the reviewed Worker config: the service's last committed Worker config differs from it (an earlier update did not land)",
  first: "deploy the service's first Worker generation: it has no agent",
  retire: `${RETIRE_DUE}: head no longer publishes it and it has no agent node (revoked under a new tombstone ` +
    "generation if the Worker still serves it; then read back from the Worker and recorded in its journal)",
  /** A retirement a hold keeps back: a report row naming the hold, so the plan never leaves it out silently. */
  retireHeld: (cause: string) => `held: ${cause}: would ${RETIRE_DUE} (head no longer publishes it) once the hold clears`,
  /** A frozen Worker's change. A droplet's hold shows on the droplet's own row; a Worker has no other row. */
  changeHeld: (cause: string, change: string) => `held: ${cause}: once the hold clears, would ${change}`,
  withdraw: `${WITHDRAW_DUE}: head publishes it again, but the journal shows its retirement never landed (its tombstone may still ` +
    "be published above the serving slot, its live writer closing out); the Worker pass stops publishing it and reads it back",
  /** A withdrawal and a reviewed Worker change of the same service in one commit: one row names both causes. */
  withdrawWith: (change: string) => `${DUE.withdraw}; with it, ${change}`,
  withdrawHeld: (cause: string) => `held: ${cause}: would ${WITHDRAW_DUE} (head publishes it again) once the hold clears`,
  forget: "forget the retained-data marker: the instance it was kept on is gone",
  cancel: "cancel the pending removal: the node is opted in again",
  optOut: "record the reviewed opt-out: its removal is held (see its row)",
} as const;

/**
 * The work only the applier's run performs that no agent change op triggers: the Worker pass for a service with a
 * pending activation (recovery and resend), a reviewed Worker change with no agent change in its service (in practice an
 * edge-only service: an agent node's setting change is an agent change), an edge-only service never committed yet, and a
 * service gone from head that the Worker still serves with no agent enrolled (its retirement); and the journal-only
 * changes applyAgents makes with no op (forget a retained marker, cancel a re-opted-in node's tombstone, record a held
 * removal's opt-out). Readable in check: journal rows, committed receipts and the two checkouts, no Worker read.
 */
export function dueWork(o: { intent: ReadyIntent; base?: InfraConfig; head: InfraConfig; pending: readonly PendingActivation[];
  committed: ReadonlyMap<string, string>; content?: ReadonlyMap<string, string>;
  /** service -> the journal's write-ahead retirement mark (a retirement not yet recorded or withdrawn). */
  retiring?: ReadonlyMap<string, number>;
  /** withWorkers(roster): services with agents are compared with their committed content too. */
  withWorkers?: boolean;
  /** Cloudflare Workers' services as this run publishes them: with the name their hostname implies, if they serve it. */
  workers?: ReadonlyMap<string, EffectiveNode> }): AgentDue {
  const { intent } = o;
  const worker = new Map<string, string>();
  for (const p of o.pending) worker.set(p.service, DUE.pending(p.generation));
  // A switch an earlier run started and never journaled: the Worker pass adopts it, or reports why it cannot.
  for (const entry of intent.approvedPlan.inventory.values()) {
    // An unknown entry (an unverified rollback) is not adoptable: its own row says to check the node by hand.
    if (entry.transition && entry.managed && !entry.unknown && !worker.has(entry.service)) {
      worker.set(entry.service, DUE.switched(entry.transition.generation));
    }
  }
  // A service with an agent change op has its Worker step carried by that change.
  const carried = new Set(intent.ops.map(serviceOfOp));
  const byService = (config: InfraConfig | undefined) => {
    const out = new Map<string, { nodes: unknown[]; agents: boolean }>();
    const all = config && resolveMonitoring(config);
    for (const n of all ? [...all.nodes.values(), ...all.workers.values()] : []) {
      const x = out.get(n.service) ?? out.set(n.service, { nodes: [], agents: false }).get(n.service)!;
      x.nodes.push(n);
      x.agents ||= n.needsAgent;
    }
    return out;
  };
  // No reviewed base (never a ready intent in production): no base-to-head change, so no change-derived trigger.
  const before = byService(o.base), after = byService(o.head);
  // A live enrollment (anything but a finished retained-data marker), by service: its removal carries the service.
  const enrolled = new Set([...intent.approvedPlan.inventory.values()].flatMap((e) => (retainedOnly(e) ? [] : [e.service])));
  const held = new Map<string, string>();
  for (const service of [...new Set([...before.keys(), ...after.keys(), ...o.committed.keys()])].sort(byCodePoint)) {
    const b = before.get(service), a = after.get(service);
    if (worker.has(service) || carried.has(service)) continue;
    const retires = !a && o.committed.has(service) && !enrolled.has(service);
    // Head publishes it again over a retirement that never landed nor was withdrawn: state-based, whatever base was.
    const withdraws = !!a && !!o.retiring?.has(service);
    const nodeOf = (x: typeof a) => x?.nodes[0] as EffectiveNode | undefined;
    // The files can't tell whether a name that a hostname only implies is counted; the committed content below can.
    const onlyImplied = !!o.content?.has(service) && workerOf(service) !== undefined && !!nodeOf(a) && !!nodeOf(b) && sameHosts(nodeOf(b), nodeOf(a));
    const key = (x: typeof a) => canonicalJson((x?.nodes ?? []).map((n) => {
      if (!onlyImplied) return n;
      const { hosts: _hosts, impliedHost: _implied, ...rest } = n as EffectiveNode;
      return rest;
    }).sort((p, q) => byCodePoint((p as { node: string }).node, (q as { node: string }).node)));
    let change: string | undefined;
    if (a && o.base && key(b) !== key(a)) change = DUE.worker;
    else if (a && !a.agents && !o.committed.has(service)) change = DUE.first;
    // An edge-only service whose last committed Worker config (recorded from the slot it activated) is not what head asks
    // for: an earlier update failed before its activation was journaled. Read-only: the journal and the checkout.
    else if (o.base && a && !a.agents && o.content?.has(service)) {
      const settled = o.workers?.get(service);
      const want = desiredEdgeContent(service, settled ? [settled] : a.nodes as EffectiveNode[]);
      // Only a service head publishes: one it does not (say set to off) is not compared, so it never triggers forever.
      if (want !== undefined && want !== o.content.get(service)) change = DUE.differs;
    }
    // One with agents gains a hostname without any agent change, so a claim that had to wait (waitingClaims) shows only here.
    else if (o.withWorkers && o.base && a && o.content?.has(service)) {
      const want = desiredAgentContent(service, a.nodes as EffectiveNode[], ({ node }) => {
        const e = intent.approvedPlan.inventory.get(node);
        return e?.managed && e.service === service && e.deployed && !e.tombstone && !e.transition && !e.unknown
          ? { credentialGeneration: e.credentialGeneration, configHash: e.deployed.configHash } : undefined;
      });
      if (want !== undefined && want !== o.content.get(service)) change = DUE.differs;
    }
    if (intent.heldServices.has(service) || (retires && intent.holds.has(service))) {
      // Work a hold keeps back: name the hold (the service's own, else the first held node of it in base or head).
      const nodes = [...(b?.nodes ?? []), ...(a?.nodes ?? [])].map((n) => (n as { node: string }).node);
      const node = [service, ...nodes].find((n) => intent.holds.has(n));
      const cause = node ? `${displayName(node)} is held (${intent.holds.get(node)})` : "its cohort is held";
      if (retires) held.set(service, DUE.retireHeld(cause));
      else if (withdraws) held.set(service, DUE.withdrawHeld(cause));
      else if (change && workerOf(service) !== undefined) held.set(service, DUE.changeHeld(cause, change));
      continue;
    }
    // A service gone from head whose journal still holds a committed receipt (the Worker serves it) and no live
    // enrollment: the Worker pass retires it (an edge-only service, or one whose agents' removals all finished). A
    // service with an enrolled agent keeps today's rule: its agents' delete ops carry the retirement.
    if (!a) {
      if (retires) worker.set(service, DUE.retire);
      continue;
    }
    // A withdrawal first, naming any Worker change of the same commit with it.
    if (withdraws) worker.set(service, change ? DUE.withdrawWith(change) : DUE.withdraw);
    else if (change) worker.set(service, change);
  }
  const records = new Map<string, AgentDue["records"] extends ReadonlyMap<string, infer V> ? V : never>();
  const plan = intent.approvedPlan, changed = new Set(intent.ops.map((op) => op.key));
  for (const node of plan.forget ?? []) if (!changed.has(node)) records.set(node, { action: "delete", record: "forget", reason: DUE.forget });
  for (const node of plan.wanted) {
    if (!changed.has(node) && !records.has(node) && plan.inventory.get(node)?.tombstone) records.set(node, { action: "update", record: "cancel", reason: DUE.cancel });
  }
  for (const [node, c] of plan.changes) {
    if (c.kind === "remove" && c.held && !plan.inventory.get(node)?.tombstone) records.set(node, { action: "update", record: "opt-out", reason: DUE.optOut });
  }
  return { worker, records, held };
}

/** A planned agent change the approved plan derived at apply time no longer has (and holds nothing for): not run. */
export const NOT_NEEDED = "no longer needed at apply time: the approved agent plan derived afresh has no change for this node";

/**
 * Reconciles the planned agent change ops with the approved agent plan re-derived at apply time, node by node.
 * A node whose fresh change differs from its planned one (or that has a fresh change the plan did not show) is held
 * (frozen) and the plan derived again, until every fresh change is exactly a planned one. A held node holds its
 * service's cohort (the carried ruling), so that service's planned changes are skipped; every other service proceeds.
 * Returns the final derivation and, per planned op it does not run, why (naming the node and the op). undefined: the
 * divergence could not be settled node by node (the derivation itself became held), so the caller holds everything.
 */
export function reconcileChanges(planned: readonly PlanOp[], first: ReadyIntent, holds: Map<string, string>,
  rederive: (holds: ReadonlyMap<string, string>) => { status: "held"; reason: string } | { status: "ready"; intent: ReadyIntent },
  /** The service each desired node belongs to: names a held node with no planned op as its siblings' cause. */
  serviceOf: (node: string) => string | undefined = () => undefined,
): { intent: ReadyIntent; skip: Map<string, string> } | undefined {
  const plan = new Map(planned.filter((op) => op.kind === "agent-installation" && op.action !== "report").map((op) => [op.key, op]));
  const differs = new Map<string, string>();
  let intent = first;
  for (;;) {
    const bad = intent.ops.filter((op) => { const p = plan.get(op.key); return !p || !sameChanges([p], [op]); });
    if (!bad.length) break;
    for (const op of bad) {
      const why = `the planned ${describeOp(plan.get(op.key))} of ${op.key} differs at apply time from the approved agent plan's ${describeOp(op)}`;
      differs.set(op.key, why);
      holds.set(op.key, why);
    }
    const next = rederive(holds);
    if (next.status === "held") return undefined;
    intent = next.intent;
  }
  const applied = new Set(intent.ops.map((op) => op.key));
  const own = new Map<string, string>();
  for (const [node, op] of plan) {
    if (applied.has(node) || differs.has(node)) continue;
    const reason = intent.holds.get(node);
    if (reason) own.set(node, `the planned ${describeOp(op)} of ${node} is not in the approved agent plan at apply time: ${reason}`);
  }
  const causes = new Map([...differs, ...own]);
  const skip = new Map<string, string>();
  for (const [node, op] of plan) {
    if (applied.has(node)) continue;
    const cause = causes.get(node);
    if (cause) { skip.set(node, `held: ${cause}`); continue; }
    const service = serviceOfOp(op);
    const by = [...causes.keys()].filter((n) => n !== node && plan.get(n) && serviceOfOp(plan.get(n)!) === service);
    // A node of the service held at apply time with no planned op of its own is a cause too, named with its reason.
    const heldHere = [...intent.holds].filter(([n]) => n !== node && !plan.has(n) && service !== undefined && serviceOf(n) === service)
      .map(([n, why]) => `${n} is held (${why})`);
    if (!by.length && !heldHere.length && (service === undefined || !intent.heldServices.has(service))) {
      skip.set(node, NOT_NEEDED);
      continue;
    }
    const parts = [...(by.length ? [`${by.join(", ")} changed between the plan and the apply`] : []), ...heldHere];
    skip.set(node, `held: its service's cohort is held at apply time${parts.length ? `: ${parts.join("; ")}` : ""}`);
  }
  return { intent, skip };
}

type Member = { node: string; expected: NonNullable<ApplyEnrollment["transition"]>; entry: ApplyEnrollment };
/** A not-landed activation this commit's desired Worker config no longer matches: never sent for another slot. */
export const NOT_WANTED = "the activation has not landed, and this commit no longer wants its slot: it is resent once a commit wants exactly that slot again";

/**
 * Resumes, from verified evidence only, every activation an earlier run (of any approval) left unresolved, failing closed:
 * - a pending row that landed (the Worker's own status shows exactly its slot active, no candidate) is settled: each
 *   member it switched beats now with its candidate pair, an authenticated heartbeat after this check began;
 * - a pending row not landed (its slot still the prepared candidate over the journaled predecessor) with no journaled
 *   close-out proofs gets activation proofs built from the same evidence, for the Worker pass to send;
 * - a switch an earlier run started and never journaled (transitions, no pending row) whose candidate this approval
 *   desires exactly is adopted as this approval's pending activation, then proven the same way.
 * The members are always the slot's own cohort (its versioned nodes new since the previous slot), every one free of any
 * hold; the serving bindings must hash to the journaled slot. Returns, per service, "settled" or what it did or why not.
 */
export async function resumeActivations(o: {
  pending: readonly PendingActivation[];
  serving: ServingWorker | undefined;
  status: (service: string) => Promise<Record<string, unknown> | undefined>;
  heartbeat: AgentApplyDeps["heartbeat"];
  agents: (service: string) => Promise<Readonly<Record<string, ApplyEnrollment>>>;
  held: (node: string) => string | undefined;
  /** worker: the Worker's own status, read again after the members' evidence; the journal checks it is exactly the row's slot. */
  settle: (input: { row: PendingActivation; worker: { generation: number | null; activeHash: string | null; candidate: unknown }; members: Member[] }) => Promise<string>;
  now: () => number;
  /** This approval, and whether it desires exactly a given slot: only then is a not-landed activation sent or adopted. */
  approval: { sha: string; resendable: (service: string, entry: ServiceConfig) => boolean };
  /** Services to look at for an unjournaled switch (adopt). */
  adopt?: { services: readonly string[]; begin: (row: PendingActivation, nodes: string[]) => Promise<string> };
  /** A member's own read-only local status over the transport. Required, with the heartbeat, before any activation is
   * sent: the pair and the boot must agree from both sources. */
  local?: (node: string) => Promise<{ version: string; configHash: string; bootId: string; active: boolean } | undefined>;
}): Promise<{ notes: Map<string, string>; proofs: Map<string, ActivationProof[]> }> {
  const notes = new Map<string, string>(), proofs = new Map<string, ActivationProof[]>();
  const slotOf = (service: string, generation: number | null) =>
    generation === null ? undefined : o.serving?.config.services.find((x) => x.service === service && x.generation === generation);
  /** The slot's cohort switched to it, each member proven now; or why not. */
  const prove = async (service: string, slot: ServiceConfig, previous: number | null, beats: unknown, generation: number, activate = false):
    Promise<Member[] | string> => {
    const agents = await o.agents(service).catch(() => undefined);
    if (!agents) return "Monitoring state could not be read";
    const switched = Object.entries(agents).filter(([, e]) => e.transition);
    const predecessor = slotOf(service, previous);
    const cohort = previous !== null && !predecessor ? undefined : cohortOf(slot, predecessor);
    if (!cohort || cohort.length !== switched.length ||
        !switched.every(([node, e]) => cohort.includes(node) && e.transition!.generation === generation)) {
      return "the switched members do not match the activation's cohort";
    }
    const members: Member[] = [];
    for (const [node, e] of switched) {
      const held = o.held(node);
      if (held) return `${node} is held (${held})`;
      const { candidate, startedAt } = e.transition!;
      const want = slot.nodes.find((n) => n.node === node);
      if (!want || want.version !== candidate.version || want.configHash !== candidate.configHash) return "the switched members do not match the activation's cohort";
      const seen = beats && typeof beats === "object" ? (beats as Record<string, unknown>)[node] : undefined;
      const bootId = seen && typeof seen === "object" && (seen as Record<string, unknown>)["version"] === candidate.version &&
        (seen as Record<string, unknown>)["configHash"] === candidate.configHash ? (seen as Record<string, unknown>)["bootId"] : undefined;
      if (typeof bootId !== "string") return `${node} has no heartbeat of its candidate`;
      const ready = { version: candidate.version, configHash: candidate.configHash, bootId, active: true };
      const after = o.now();
      const hb = await o.heartbeat({ node, service, ready, after, deadline: after + HEARTBEAT_DEADLINE_MS }).catch(() => undefined);
      if (!hb || hb.authenticated !== true || hb.node !== node || hb.service !== service || hb.bootId !== bootId ||
          hb.version !== candidate.version || hb.configHash !== candidate.configHash || !(hb.at > after) || !(hb.at > startedAt)) {
        return `${node} has no fresh authenticated heartbeat of its candidate`;
      }
      members.push({ node, expected: e.transition!, entry: { managed: true, service, credentialGeneration: e.credentialGeneration,
        deployed: { version: candidate.version, configHash: candidate.configHash }, ready,
        heartbeat: { version: candidate.version, configHash: candidate.configHash, bootId, at: hb.at, authenticated: true } } });
    }
    // An activation is sent only on two sources: each node's own transport status must show the same pair and boot.
    for (const { node, entry } of activate ? members : []) {
      const local = await o.local?.(node).catch(() => undefined);
      if (!local || local.active !== true || local.version !== entry.deployed!.version || local.configHash !== entry.deployed!.configHash ||
          local.bootId !== entry.ready!.bootId) return `${node}'s own status does not show its candidate running on the heartbeat's boot`;
    }
    return members;
  };
  /** Proofs for the Worker's own check: this boot runs the candidate, switched no earlier than its preparation. */
  const proofsOf = (members: Member[], preparedAt: number) => members.every((m) => m.expected.startedAt >= preparedAt)
    ? members.map((m) => ({ node: m.node, bootId: m.entry.ready!.bootId, switchedAt: m.expected.startedAt })) : undefined;

  for (const row of o.pending) {
    const { service } = row;
    const raw = await o.status(service).catch(() => undefined);
    const st = parseStatus(raw);
    if (!st) { notes.set(service, "the Worker status could not be read"); continue; }
    const slot = slotOf(service, row.generation);
    if (!o.serving) { notes.set(service, "the serving Worker could not be read"); continue; }
    if (!slot || slotHash(o.serving, slot) !== row.hash) { notes.set(service, "the activation has not landed"); continue; }
    const landed = st.generation === row.generation && st.activeHash === row.hash && st.candidate === null;
    const prepared = st.candidate?.generation === row.generation && st.candidate.hash === row.hash &&
      st.generation === row.previous && st.activeHash === row.previousHash;
    const withdrawn = st.candidate === null && st.generation === row.previous && st.activeHash === row.previousHash;
    if (withdrawn) { notes.set(service, "the activation did not land: the Worker withdrew its candidate and serves the previous config, so the Worker pass clears the row"); continue; }
    if (!landed && !prepared) { notes.set(service, "the activation has not landed"); continue; }
    if (prepared && row.approvedSha !== o.approval.sha && !o.approval.resendable(service, slot)) {
      notes.set(service, NOT_WANTED);
      continue;
    }
    if (prepared && row.closeOutProofs) { notes.set(service, "the activation has not landed: the Worker pass resends its journaled activation"); continue; }
    const members = await prove(service, slot, row.previous, landed ? raw?.["heartbeats"] : st.candidate!.heartbeats, row.generation, !landed);
    if (typeof members === "string") { notes.set(service, members); continue; }
    if (landed) {
      // The evidence took time: read the Worker again, and let the journal check that very readback.
      const again = parseStatus(await o.status(service).catch(() => undefined));
      if (!again) { notes.set(service, "the Worker status could not be read"); continue; }
      const worker = { generation: again.generation, activeHash: again.activeHash, candidate: again.candidate };
      const result = await o.settle({ row, worker, members }).catch(() => "unknown");
      notes.set(service, result === "committed" ? "settled" : `the journal did not settle it (${result})`);
      continue;
    }
    const built = proofsOf(members, st.candidate!.preparedAt);
    if (!built) { notes.set(service, "the activation has not landed: a member's switch predates its candidate"); continue; }
    proofs.set(service, built);
    notes.set(service, "the activation has not landed: the Worker pass activates it on its members' fresh evidence");
  }

  const pendingServices = new Set(o.pending.map((p) => p.service));
  for (const service of o.adopt?.services ?? []) {
    if (pendingServices.has(service)) continue;
    const agents = await o.agents(service).catch(() => undefined);
    const generations = new Set(Object.values(agents ?? {}).flatMap((e) => (e.transition ? [e.transition.generation] : [])));
    if (!agents || !generations.size) continue;
    const raw = await o.status(service).catch(() => undefined);
    const st = parseStatus(raw);
    const generation = [...generations][0]!;
    const slot = slotOf(service, generation), active = slotOf(service, st?.generation ?? null);
    if (!st || !o.serving) {
      notes.set(service, `an earlier run's switch is unresolved: ${!st ? "the Worker status" : "the serving Worker"} could not be read`);
      continue;
    }
    if (generations.size !== 1 || !o.serving || !slot || st.candidate?.generation !== generation ||
        st.candidate.hash !== slotHash(o.serving, slot) || (st.generation !== null && (!active || slotHash(o.serving, active) !== st.activeHash))) {
      notes.set(service, "an earlier run's switch is unresolved: the Worker does not hold its candidate prepared");
      continue;
    }
    if (!o.approval.resendable(service, slot)) {
      notes.set(service, "an earlier run's switch is unresolved: this commit does not want its candidate");
      continue;
    }
    const members = await prove(service, slot, st.generation, st.candidate.heartbeats, generation, true);
    if (typeof members === "string") { notes.set(service, `an earlier run's switch is unresolved: ${members}`); continue; }
    const built = proofsOf(members, st.candidate.preparedAt);
    if (!built) { notes.set(service, "an earlier run's switch is unresolved: a member's switch predates its candidate"); continue; }
    const row: PendingActivation = { service, generation, hash: st.candidate.hash, previous: st.generation, previousHash: st.activeHash,
      approvedSha: o.approval.sha, content: serviceContent(slot) };
    const begun = await o.adopt!.begin(row, members.map((m) => m.node)).catch(() => "unknown");
    if (begun !== "begun") { notes.set(service, `an earlier run's switch is unresolved: the journal did not adopt it (${begun})`); continue; }
    proofs.set(service, built);
    notes.set(service, "adopted an earlier run's switch: the Worker pass activates it on its members' fresh evidence");
  }
  return { notes, proofs };
}

export const CLEAR_SETUP = {
  origin: "monitoring.worker.hostname is claimed by a droplet or Worker file of the checkout, so no operator token is sent there",
  roster: "Monitoring state could not be opened (malformed, or a node enrolled in more than one service)",
} as const;

/**
 * infra monitoring-clear-switch, after its inputs are loaded: a person-run reset of one whole service (clear-switch.ts).
 * Opens the journals alone (no droplet read), reads the service's nodes over the installer's SSH transport and the
 * Worker's operator status where their values are given (reported; the Worker's read also decides what becomes of a
 * pending activation, see rollout-journal.ts resetService), then writes that service's journal in one CAS.
 * Never the Worker, never another service, never a node.
 */
export async function runServiceReset(o: { service: string; account: AccountConfig; declaredHostnames: Iterable<string>; state: StateBranch; fetch: FetchFn; secrets: Secrets;
  applyState: () => Promise<"idle" | "running" | "unreadable">; remote?: (options: SshRemoteOptions) => SshRemote; cloudflaredPath?: string }):
  Promise<ClearOutcome> {
  const origin = monitoringWorkerOrigin(o.account);
  if (origin && isDeclaredOrigin(origin, o.declaredHostnames)) return { outcome: "refused", reason: CLEAR_SETUP.origin, observed: "nothing read" };
  // Another service's journal never stops this one's reset: an unreadable one is read as empty for the roster (its
  // nodes then only miss the one-service-per-node cross-check), and only this service's journal is opened and validated.
  let own: string;
  try { own = rolloutFile(o.service); } catch { return { outcome: "refused", reason: CLEAR_REFUSED.empty, observed: "nothing read" }; }
  // Only read and list are used for the roster; the write goes through the session's own storage below.
  const lenient: StateBranch = {
    writable: false,
    list: (prefix) => o.state.list(prefix),
    read: (path) => (path === own ? o.state.read(path) : o.state.read(path).catch(() => undefined)),
    transaction: () => Promise.reject(new Error("read only")),
  };
  const roster = await journalRoster(lenient, { droplets: [], workers: [] } as unknown as DesiredState).catch(() => undefined);
  if (roster && !roster.some((r) => r.service === o.service)) return { outcome: "refused", reason: CLEAR_REFUSED.empty, observed: "nothing read" };
  let session: Awaited<ReturnType<typeof openRolloutJournal>>;
  try {
    if (!roster) throw new Error("roster");
    session = await openRolloutJournal(READ_ONLY_APPROVAL, roster.filter((r) => r.service === o.service)
      .map((r) => ({ ...r, storage: rolloutStorage(o.state, r.service) })));
  } catch {
    return { outcome: "refused", reason: CLEAR_SETUP.roster, observed: "nothing read" };
  }
  const has = (n: string) => o.secrets.has(n as Parameters<Secrets["has"]>[0]);
  let local: ((node: string) => Promise<RemoteStatus>) | undefined;
  if (["MONITORING_SSH_KEY", "MONITORING_ACCESS_ID", "MONITORING_ACCESS_SECRET"].every(has)) {
    const targets = new Map<string, string>();
    for (const [node, e] of session.observed) {
      const host = e.service === o.service ? sshHost(node, o.account.cloudflare.zones) : undefined;
      if (host) targets.set(node, host);
    }
    try {
      const remote = (o.remote ?? createSshRemote)({ targets,
        sshKey: o.secrets.require("MONITORING_SSH_KEY"), accessClientId: o.secrets.require("MONITORING_ACCESS_ID"),
        accessClientSecret: o.secrets.require("MONITORING_ACCESS_SECRET"), user: SSH_USER, withVerifiedAgent,
        ...(o.cloudflaredPath ? { cloudflaredPath: o.cloudflaredPath } : {}) });
      local = (node) => remote.run(node, "status", {});
    } catch { /* report the nodes as not read */ }
  }
  let status: ((service: string) => Promise<unknown>) | undefined;
  if (origin && has("MONITORING_OPERATOR_READ_TOKEN")) {
    const readToken = o.secrets.require("MONITORING_OPERATOR_READ_TOKEN");
    const bootstrap = await readBootstrap(o.state).catch(() => undefined);
    if (bootstrap && sha256(readToken) === bootstrap.operatorDigests.read) status = operatorStatus({ origin, readToken, fetch: o.fetch });
  }
  return resetMonitoredService({ service: o.service, session, applyState: o.applyState, ...(local ? { local } : {}), ...(status ? { status } : {}) });
}

/** The SSH login of the deployment key on every node (Global Constraints: `ubuntu` with `sudo -n`). */
export const SSH_USER = "ubuntu";

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The https origin of a URL, or undefined. */
function httpsOrigin(url: string | undefined): string | undefined {
  if (typeof url !== "string" || !URL.canParse(url)) return undefined;
  const u = new URL(url);
  return u.protocol === "https:" ? u.origin : undefined;
}

/** Why the applier could not be built: a value-free class only. */
const applierFailed = (cause: unknown): string =>
  `held: the agent applier could not be built (${cause instanceof StateBranchError ? `Monitoring state ${cause.code}` : "unexpected error"})`;

/** An applier that changes nothing: no approved plan, an inert Worker result, a remote that refuses every operation. */
function heldApplier(mode: RunContext["mode"], now: () => number, held: string): BuiltApplier {
  const refuse = async (): Promise<never> => { throw new Error(held); };
  return {
    held,
    remote: { run: async () => ({ ok: false, code: "failed" }) },
    deps: {
      mode, now, approvedPlan: async () => undefined, recheck: refuse, heartbeat: async () => undefined,
      worker: { services: new Map(), prepared: () => false, activate: refuse, restore: refuse },
      inventory: { save: refuse, commitCohort: refuse, clear: refuse },
      cleanup: { quiesce: refuse, revokeNode: refuse, reconcileDerived: refuse },
    },
  };
}

/**
 * The deployer's and uploader's preflight: the Worker's own trust() over the exact bindings, with each service at one
 * or two slots (the active one, plus a prepared candidate or the rollback slot a later pass releases). trust() itself
 * refuses a third.
 */
export function workerPreflight(bindings: Record<string, string>): boolean {
  try {
    const slots = new Map<string, number>();
    for (const d of trust(bindings).deployments) slots.set(d.service, (slots.get(d.service) ?? 0) + 1);
    return [...slots.values()].every((n) => n === 1 || n === 2);
  } catch {
    return false;
  }
}

/** The fields applyAgents matches a planned op on (apply-agents.ts KEYS). */
const OP_KEYS = new Set(["module", "provider", "kind", "key", "droplet", "action", "before", "after", "reason"]);
/**
 * True when the planned agent changes (agent-installation ops other than reports) are exactly the approved plan's ops,
 * as applyAgents will match them: anything else would prepare a Worker cohort the applier then refuses.
 */
export function sameChanges(planned: readonly PlanOp[], approved: readonly PlanOp[]): boolean {
  const view = (op: PlanOp) => canonicalJson({ provider: op.provider, module: op.module, kind: op.kind, key: op.key,
    droplet: op.droplet ?? op.key, action: op.action, before: op.before, after: op.after });
  const changes = planned.filter((op) => op.kind === "agent-installation" && op.action !== "report");
  if (changes.some((op) => Object.keys(op).some((k) => !OP_KEYS.has(k)))) return false;
  const got = changes.map(view).sort(), want = approved.map(view).sort();
  return got.length === want.length && got.every((v, n) => v === want[n]);
}

/**
 * The rollout journal roster (storage aside): each node in exactly one service. A node's live enrollment wins (its
 * recorded instance ID, so a replacement is held by the intent, never rebound here); then a desired agent node not
 * enrolled anywhere (its live instance ID; none: left out, nothing can bind it); then a finished retained-data marker
 * (its recorded ID). Undefined when a node is live-enrolled in two services.
 */
async function journalRoster(state: StateBranch, desired: DesiredState): Promise<Omit<RolloutService, "storage">[] | undefined> {
  const files = new Map<string, { agents: Record<string, ApplyEnrollment>; ids: Record<string, unknown> }>();
  for (const service of await rolloutServices(state)) {
    const raw = await state.read(rolloutFile(service));
    const f = plain(raw) ? raw : {};
    files.set(service, { agents: (plain(f["agents"]) ? f["agents"] : {}) as Record<string, ApplyEnrollment>, ids: plain(f["instanceIds"]) ? f["instanceIds"] : {} });
  }
  const owner = new Map<string, string>(), ids = new Map<string, unknown>();
  for (const [service, f] of files) {
    for (const [node, e] of Object.entries(f.agents)) {
      if (retainedOnly(e)) continue;
      if (owner.has(node)) return undefined;
      owner.set(node, service);
      ids.set(node, f.ids[node]);
    }
  }
  for (const d of desired.droplets) {
    const service = d.monitoring?.needsAgent ? d.monitoring.service : undefined;
    if (!service || owner.has(d.name) || d.status !== "exists" || d.observed === undefined) continue;
    owner.set(d.name, service);
    ids.set(d.name, d.observed.id);
  }
  for (const [service, f] of files) {
    for (const [node, e] of Object.entries(f.agents)) {
      if (!retainedOnly(e) || owner.has(node)) continue;
      owner.set(node, service);
      ids.set(node, f.ids[node]);
    }
  }
  // Every desired monitored service has a journal, an edge-only one (no agent node) too: its zero-cohort activation is
  // journaled write-ahead and settled there (commitEdge), like any other.
  const monitored = monitoredMembers(desired).map((m) => m.monitoring.service);
  return [...new Set([...files.keys(), ...owner.values(), ...monitored])].sort(byCodePoint).map((service) => {
    const nodes = [...owner].filter(([, s]) => s === service).map(([node]) => node).sort(byCodePoint);
    return { service, nodes, instanceIds: new Map(nodes.map((node) => [node, ids.get(node) as number])) };
  });
}

/**
 * The intent's trusted scope. Opted-in nodes: buildAgentAllowlist (each node's live instance ID) merged with its
 * architecture, its entry in the single credentialGenerations map and its installer access. A node enrolled but no
 * longer opted in (a reviewed removal, whose droplet may be gone): its enrolled service and its RECORDED instance ID,
 * never the current one, so a same-name droplet with a new instance is not proven and stays held.
 */
export function trustedAllowlist(o: {
  desired: DesiredState;
  entries: ReadonlyMap<string, ApplyEnrollment>;
  instanceIds: ReadonlyMap<string, number>;
  credentialGenerations: ReadonlyMap<string, number>;
  access: ReadonlyMap<string, AgentAccess>;
  arch: (droplet: DesiredDroplet) => AgentArch | undefined;
}): Map<string, Map<string, TrustedAgentTarget>> {
  const byName = new Map(o.desired.droplets.map((d) => [d.name, d]));
  const live = new Map(o.desired.droplets.flatMap((d) => (d.observed ? [[d.name, { id: d.observed.id, status: d.observed.status }] as const] : [])));
  const out = new Map<string, Map<string, TrustedAgentTarget>>();
  const scope = (service: string) => out.get(service) ?? out.set(service, new Map()).get(service)!;
  for (const [service, targets] of buildAgentAllowlist(o.desired, live)) {
    for (const [node, t] of targets) {
      const arch = o.arch(byName.get(node)!), credentialGeneration = o.credentialGenerations.get(node), access = o.access.get(node);
      scope(service).set(node, { ...t, ...(arch ? { arch } : {}), ...(credentialGeneration !== undefined ? { credentialGeneration } : {}),
        ...(access ? { access } : {}) });
    }
  }
  for (const [node, e] of o.entries) {
    const recorded = o.instanceIds.get(node);
    if (byName.get(node)?.monitoring || recorded === undefined || [...out.values()].some((m) => m.has(node))) continue;
    const access = o.access.get(node);
    scope(e.service).set(node, { instanceId: recorded, ...(access ? { access } : {}) });
  }
  return out;
}

/** SSH routes: each desired agent node's ssh hostname, plus every enrolled node with work left (a tombstone), by its
 * desired ssh hostname or, its file gone, the name the account's zones give it. */
function sshTargets(desired: DesiredState, entries: ReadonlyMap<string, ApplyEnrollment>, zoneNames: readonly string[]): Map<string, string> {
  const byName = new Map(desired.droplets.map((d) => [d.name, d]));
  const targets = new Map<string, string>();
  for (const d of desired.droplets) if (d.monitoring?.needsAgent && d.sshHostname) targets.set(d.name, d.sshHostname);
  for (const [node, e] of entries) {
    if (targets.has(node) || retainedOnly(e)) continue;
    const host = byName.get(node)?.sshHostname ?? sshHost(node, zoneNames);
    if (host) targets.set(node, host);
  }
  return targets;
}

/** Each serving service's active slot generation (null: none) and high-water mark, from the operator status. A service
 * whose status is unreadable is left out: its active slot is unknown. */
async function readWorkerSlots(serving: ServingWorker | undefined, status: (service: string) => Promise<Record<string, unknown> | undefined>) {
  const out = new Map<string, { active: number | null; highWater: number }>();
  for (const service of [...new Set(serving?.config.services.map((s) => s.service) ?? [])].sort(byCodePoint)) {
    const x = await status(service);
    const generation = x?.["generation"], highWater = x?.["highWater"];
    if (x?.["installed"] !== true || typeof highWater !== "number" || !Number.isSafeInteger(highWater) || highWater < 0 ||
        !(generation === null || (positive(generation) && generation <= highWater))) continue;
    out.set(service, { active: generation as number | null, highWater });
  }
  return out;
}

/**
 * The run's own Worker pass, before the applier. Per desired service not held by the intent:
 * - a node with an approved deploy change takes its new entry (the intent's exact configHash);
 * - every other agent entry in the active slot is carried as it is (a held node's, an unchanged one's, a removal's not
 *   yet quiesced: only quiesce drops an agent node, after its counter bump);
 * - an agent node the active slot lacks is never added without an approved change (a removed node is never re-added);
 * - edge-only entries follow desired state.
 * Root first, then by name (as workerConfig orders them), so an unchanged service compares equal to its active slot.
 * A service whose active slot is unknown, or that would have no root, is left out: the deployer leaves it as it is.
 */
export function mainProposal(o: {
  desired: WorkerConfigV1;
  serving: ServingWorker | undefined;
  /** service -> its active generation (null: none). Absent with slots: unknown. */
  active: ReadonlyMap<string, number | null>;
  approved: Pick<ApprovedAgentPlan, "changes">;
  heldServices: ReadonlySet<string>;
}): WorkerConfigV1 {
  const services: ServiceConfig[] = [];
  for (const next of o.desired.services) {
    const { service } = next;
    if (o.heldServices.has(service)) continue;
    const slots = o.serving?.config.services.filter((s) => s.service === service) ?? [];
    if (slots.length && !o.active.has(service)) continue;
    const g = o.active.get(service) ?? null;
    const active = g === null ? undefined : slots.find((s) => s.generation === g);
    if (g !== null && !active) continue;
    const prior = new Map(active?.nodes.map((n) => [n.node, n]) ?? []);
    const nodes: WorkerNode[] = [];
    for (const n of next.nodes) {
      const change = o.approved.changes.get(n.node), kept = prior.get(n.node);
      prior.delete(n.node);
      const approved = !!n.version && change?.kind === "deploy" && change.config.service === service && change.config.node === n.node &&
        approvedHash(change.config) === n.configHash;
      if (approved) nodes.push(n);
      else if (kept?.version) nodes.push(kept);
      else if (!n.version) nodes.push(n);
      else if (kept) nodes.push(kept);
    }
    for (const kept of prior.values()) if (kept.version) nodes.push(kept);
    if (!nodes.some((n) => n.node === service)) continue;
    nodes.sort((a, b) => (a.node === service ? -1 : b.node === service ? 1 : byCodePoint(a.node, b.node)));
    services.push({ ...next, generation: active?.generation ?? next.generation, nodes });
  }
  return withAccount({ v: 1, services, tombstones: [] }, o.desired.account);
}

/** Whether a Worker's service is, or ever was, monitored here. Without one, hostnames move as they did before Workers. */
const withWorkers = (roster: readonly { service: string }[]): boolean => roster.some((r) => workerOf(r.service) !== undefined);

/**
 * The proposed services that name a node or hostname another service's slot still holds once the pass has published: with
 * the name and that service. A slot stays unless the pass releases it: it keeps the active one, and any other only of a
 * service it leaves alone or whose active slot is not committed yet. A service left out keeps all of its slots, which
 * can make another wait too.
 */
export function waitingClaims(o: { proposal: WorkerConfigV1; serving: ServingWorker | undefined; active: ReadonlyMap<string, number | null>;
  receipts: ReadonlyMap<string, string> }): Map<string, { name: string; owner: string }> {
  const waiting = new Map<string, { name: string; owner: string }>();
  const namesOf = (x: ServiceConfig) => [...x.hosts.map((h) => h.name), ...x.nodes.map((n) => n.node)];
  const { serving } = o;
  if (!serving) return waiting;
  for (;;) {
    const owners = new Map<string, string[]>();
    for (const slot of serving.config.services) {
      const { service } = slot;
      const active = serving.config.services.find((x) => x.service === service && x.generation === o.active.get(service));
      const released = slot !== active && active && !waiting.has(service) && o.proposal.services.some((x) => x.service === service) &&
        o.receipts.get(service) === slotHash(serving, active);
      if (!released) for (const name of namesOf(slot)) owners.set(name, [...(owners.get(name) ?? []), service]);
    }
    const before = waiting.size;
    for (const next of o.proposal.services) {
      if (waiting.has(next.service)) continue;
      for (const name of namesOf(next)) {
        const owner = owners.get(name)?.find((x) => x !== next.service);
        if (owner !== undefined) { waiting.set(next.service, { name, owner }); break; }
      }
    }
    if (waiting.size === before) return waiting;
  }
}

/** The configHash of an approved config, or undefined when it is not a valid one. */
function approvedHash(config: Parameters<typeof configHash>[0]): string | undefined {
  try { return configHash(config); } catch { return undefined; }
}

/**
 * Services the run's own pass retires: in the serving Worker, gone from desired state, not held, and every agent node of
 * them (in a slot or enrolled) an admitted removal, held by nothing. An edge-only service (no agent node in any slot or
 * enrollment) has no node to remove and is listed with none. Each gets a tombstone above the high-water mark, any earlier
 * tombstone and every slot (one uploaded but never prepared too); the caller bumps every listed node's counter first
 * (bumpBeforeRetire). A service whose status was unreadable is left as it is.
 */
export function retiringServices(o: {
  serving: ServingWorker | undefined;
  desired: WorkerConfigV1;
  highWater: ReadonlyMap<string, number>;
  approved: Pick<ApprovedAgentPlan, "changes">;
  heldServices: ReadonlySet<string>;
  holdOut: ReadonlySet<string>;
  enrolled: ReadonlyMap<string, ApplyEnrollment>;
}): Map<string, { nodes: string[]; generation: number }> {
  const out = new Map<string, { nodes: string[]; generation: number }>();
  if (!o.serving) return out;
  const kept = new Set(o.desired.services.map((s) => s.service));
  const removal = (node: string) => { const c = o.approved.changes.get(node); return c?.kind === "remove" && !c.held && !o.holdOut.has(node); };
  for (const service of [...new Set(o.serving.config.services.map((s) => s.service))].sort(byCodePoint)) {
    const high = o.highWater.get(service);
    if (kept.has(service) || o.heldServices.has(service) || o.holdOut.has(service) || high === undefined) continue;
    const inSlots = o.serving.config.services.filter((s) => s.service === service).flatMap((s) => s.nodes.filter((n) => n.version).map((n) => n.node));
    const enrolled = [...o.enrolled].filter(([, e]) => e.service === service && !retainedOnly(e)).map(([node]) => node);
    const nodes = [...new Set([...inSlots, ...enrolled])].sort(byCodePoint);
    if (!nodes.every(removal)) continue;
    const prior = o.serving.config.tombstones.filter((t: Tombstone) => t.service === service).map((t) => t.generation);
    const slots = o.serving.config.services.filter((s) => s.service === service).map((s) => s.generation);
    out.set(service, { nodes, generation: Math.max(high, ...prior, ...slots) + 1 });
  }
  return out;
}

/**
 * A planned retirement read back from the Worker and recorded: its status shows no active slot and no candidate, and the
 * serving version serves no slot of it; then the journal records it (recordRetired, which checks the same readback),
 * against the service's highest tombstone when the high-water mark reads it back, else as "nothing of it is served"
 * (no provable tombstone), so a receipt the Worker can no longer prove never fails its row on every apply. Returns RETIRED_NOTE, or why not: the readback's own cause
 * first, else the retiring pass's failure. Makes no Worker write.
 */
export async function recordRetirement(o: {
  service: string;
  serving: ServingWorker | undefined;
  status: (service: string) => Promise<Record<string, unknown> | undefined>;
  /** Why this run's retiring pass did not retire it, when it failed or refused. */
  failed?: string;
  record(input: { service: string; tombstone: number | null; worker: { generation: number | null; highWater: number; candidate: unknown } }): Promise<string>;
}): Promise<string> {
  const { service } = o;
  const st = parseStatus(await o.status(service).catch(() => undefined));
  if (!st) return "the Worker status could not be read";
  const why = (cause: string) => o.failed ?? cause;
  if (!o.serving) return why("the serving Worker could not be read");
  if (o.serving.config.services.some((x) => x.service === service)) return why("the Worker still serves it");
  if (st.generation !== null || st.candidate !== null) return why("the Worker's status names a slot the serving version does not serve");
  // The tombstone's own readback, else (no tombstone, say a re-bootstrapped Worker, or a high-water mark past it) only
  // the fact that nothing of the service is served: nothing is left to retire, so the receipt can go.
  const tombstones = o.serving.config.tombstones.filter((t) => t.service === service).map((t) => t.generation);
  const tombstone = tombstones.length && st.highWater === Math.max(...tombstones) ? st.highWater : null;
  const result = await o.record({ service, tombstone, worker: { generation: st.generation, highWater: st.highWater, candidate: st.candidate } })
    .catch(() => "unknown");
  return result === "retired" ? RETIRED_NOTE : `the journal did not record it (${result})`;
}

/**
 * A stalled retirement of a service head publishes again, read back from the Worker and cleared from the journal: the
 * service's status names an active slot the serving version serves, and no tombstone of it is published above that slot.
 * Returns WITHDRAWN_NOTE, or why not. Makes no Worker write.
 */
export async function recordWithdrawal(o: {
  service: string;
  generation: number;
  serving: ServingWorker | undefined;
  status: (service: string) => Promise<Record<string, unknown> | undefined>;
  clear(input: { service: string; generation: number }): Promise<string>;
}): Promise<string> {
  const { service } = o;
  const st = parseStatus(await o.status(service).catch(() => undefined));
  if (!st) return "the Worker status could not be read";
  if (!o.serving) return "the serving Worker could not be read";
  if (st.generation === null) return "the Worker serves no slot of it";
  if (!o.serving.config.services.some((x) => x.service === service && x.generation === st.generation)) {
    return "the serving Worker does not serve the slot its status names";
  }
  if (o.serving.config.tombstones.some((t) => t.service === service && t.generation > st.generation!)) {
    return "the Worker still publishes its retirement tombstone above the serving slot";
  }
  const result = await o.clear({ service, generation: o.generation }).catch(() => "unknown");
  return result === "cleared" ? WITHDRAWN_NOTE : `the journal did not record it (${result})`;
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

/**
 * The commit this run applies, `sha`, while infra's main still holds it; else main's head. A merge during the run
 * doesn't end the approval: its own apply waits for this one. Only a rewritten main does.
 */
export function approvedHead(o: { repo: string; token: string; fetch: FetchFn; sha: string }): () => Promise<string> {
  const gh = new ApiClient({ baseUrl: `${GITHUB_API}/repos/${o.repo}`, headers: githubHeaders(o.token),
    fetch: (url, init) => o.fetch(url, { ...init, signal: AbortSignal.timeout(20_000) }), allowWrites: false, name: "github" });
  let confirmed = o.sha;
  return async () => {
    const ref = await gh.get<{ object?: { sha?: unknown } }>(`/git/ref/heads/${encodePath("main")}`);
    const head = ref.object?.sha;
    if (typeof head !== "string" || !SHA.test(head)) throw new Error("the infra main head could not be read");
    if (head !== confirmed) {
      const { status } = await gh.get<{ status?: unknown }>(`/compare/${o.sha}...${head}?per_page=1`);
      if (status !== "ahead" && status !== "identical") return head;
      confirmed = head;
    }
    return o.sha;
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
/** Quiesce's cause when the remaining agents beat with the right pair but lack the features their settings require. */
export const QUIESCE_FEATURES = "the generation without the node did not activate: a remaining agent does not report the features its settings require";

export interface RemovalCleanupOptions {
  /** Services head publishes again over a stalled retirement (the journal's mark): quiesce names that as its hold. */
  withdrawing?: ReadonlySet<string>;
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
  /** Exactly AGENT_TRANSPORT_AVAILABLE in production. Absent or false: the grant detach is held, never attempted. */
  transportAvailable?: boolean;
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
    if (!serving || !st) throw new CleanupError("the Worker could not be read");
    const find = (g: number) => serving.config.services.find((x) => x.service === service && x.generation === g);
    const active = st.generation === null ? undefined : find(st.generation);
    const candidate = st.candidate ? find(st.candidate.generation) : undefined;
    if ((st.generation !== null && (!active || slotHash(serving, active) !== st.activeHash)) ||
        (st.candidate && (!candidate || slotHash(serving, candidate) !== st.candidate.hash))) throw new CleanupError("the serving Worker does not match its slots");
    return { serving, active, candidate };
  }

  /**
   * Whether every remaining agent has what the deployer's activation needs in the prepared generation: a matching beat
   * since the prepare and within its window ("beats" when one has none), reporting the features its settings require
   * ("features" when every beat matches but one lacks them: waiting longer is not what holds it up).
   */
  function beatsReady(c: NonNullable<SlotStatus["candidate"]>, proposal: ServiceConfig): "ready" | "beats" | "features" {
    let features = true;
    for (const n of proposal.nodes) {
      if (!n.version) continue;
      const b = c.heartbeats[n.node];
      if (!(plain(b) && typeof b["at"] === "number" && b["at"] >= c.preparedAt && o.now() - b["at"] <= ACTIVATION_WINDOW_MS &&
        b["version"] === n.version && b["configHash"] === n.configHash)) return "beats";
      const reported = b["features"];
      if (!Array.isArray(reported) || !reported.every((f) => typeof f === "string") || !readyFeatures(n.settings.diagnostics, reported)) features = false;
    }
    return features ? "ready" : "features";
  }

  /** Until every remaining agent is ready in the prepared generation (or it is gone), bounded by deadline. Returns what
   * still held it up when the wait ended ("ready" when nothing did). */
  async function waitForBeats(service: string, proposal: ServiceConfig, deadline: number): Promise<"ready" | "beats" | "features"> {
    for (;;) {
      const c = slotStatus(await status(service))?.candidate;
      const ready = c ? beatsReady(c, proposal) : "ready";
      if (ready === "ready") return ready;
      const left = deadline - o.now();
      if (left <= 0) return ready;
      await o.sleep(Math.min(HEARTBEAT_POLL_MS, left));
    }
  }

  async function quiesce(node: string, entry: ApplyEnrollment) {
    const { service } = entry;
    if (o.held.has(node) || o.held.has(service)) throw new CleanupError("the node or its service is held");
    // The root leaves only with its service (retirement, bump-first at service scope). Once retired, no slot holds it
    // and its removal goes on like any other node's.
    const first = await slots(service);
    if (node === service && (holdsNode(first.serving, first.active, node) || holdsNode(first.serving, first.candidate, node))) {
      throw new CleanupError("the service root's removal retires the service");
    }
    // A published retirement whose revoke has not landed (its live writer still closing out an incident): the service
    // leaves as a whole once it lands. Cutting a node off first would prepare a generation that withdraws the close-out.
    if (first.active && first.serving.config.tombstones.some((t) => t.service === service && t.generation > first.active!.generation)) {
      throw new CleanupError(o.withdrawing?.has(service)
        ? "the service's stalled retirement is being withdrawn (head publishes it again): its tombstone is still published above the serving slot"
        : "the service's retirement has not landed: the Worker still serves it");
    }
    // 1. The counter bump commits before any Worker change: once it has, no later derivation re-issues the token,
    // even if this run dies here. A retry bumps again (the counter only ever grows).
    await o.credentials.revokeFirst(node);
    const deadline = o.now() + QUIESCE_WAIT_MS;
    let stalled = false;
    /** What held the prepared generation up at the last wait: its real cause when quiesce gives up. */
    let waited: "ready" | "beats" | "features" = "ready";
    for (let pass = 0; ; pass++) {
      const { serving, active, candidate } = await slots(service);
      if (!holdsNode(serving, active, node) && !holdsNode(serving, candidate, node)) return;
      if (!active) throw new CleanupError("a prepared generation names the node and none is active");
      if (pass >= QUIESCE_PASSES || o.now() >= deadline) {
        throw new CleanupError(waited === "features" ? QUIESCE_FEATURES : "the generation without the node did not activate in time");
      }
      // 2. Removal only: the active slot as it is, without the node. Every other entry, a held node's included, is carried
      // unchanged with its bound verifier (the deployer looks up no credential for it). The deployer picks the generation.
      // A stale prepared generation that still names the node is withdrawn by the same pass.
      const proposal: ServiceConfig = holdsNode(serving, active, node)
        ? { ...active, generation: active.generation + 1, nodes: active.nodes.filter((n) => n.node !== node) } : active;
      const result = await o.deploy({ v: 1, services: [proposal], tombstones: [] }, await o.committed());
      const r = result.services.get(service);
      if (result.outcome === "failed" || result.outcome === "refused" || !r || !["prepared", "activated", "unchanged"].includes(r.state)) {
        throw new CleanupError("the Worker did not take the generation without the node");
      }
      // A prepared generation with no switched node activates once every remaining agent has beaten into it: wait,
      // then pass again (the deployer replays the same candidate and activates it).
      if (r.state === "prepared") {
        // A pass that stayed prepared although the beats looked ready waits one poll, never spinning through passes.
        if (stalled) await o.sleep(Math.max(0, Math.min(HEARTBEAT_POLL_MS, deadline - o.now())));
        waited = await waitForBeats(service, proposal, deadline);
        stalled = true;
      }
    }
  }

  async function revokeNode(node: string, entry: ApplyEnrollment) {
    // 4. No new Worker verb: a fresh read proves neither the active nor a prepared generation still accepts the node.
    const { serving, active, candidate } = await slots(entry.service);
    if (holdsNode(serving, active, node) || holdsNode(serving, candidate, node)) throw new CleanupError("the Worker still holds a verifier for the node");
  }

  async function reconcileDerived(node: string, observed: FreshAgentAccess, operation: "detach" | "revoke") {
    // 5. Only the derived grant, and only alone: next to an independent grant it is never touched (held as an overlap).
    if (operation !== "revoke") throw new CleanupError("an independent grant overlaps the derived grant");
    if (!o.rolloutEnabled) throw new CleanupError("the rollout switch is off");
    if (o.transportAvailable !== true) throw new CleanupError("the agent transport is not available in this build");
    const { state, cf, zoneNames } = o.installer;
    const principal = o.installer.principalId ? lc(o.installer.principalId) : undefined;
    const record = parseInstallerRecord(await state.read(installerFile(node)), node);
    if (!record || record.revoked) throw new CleanupError("no recorded derived grant to revoke");
    const apps = await cf.listAccessApps();
    // Compare and swap: exactly the access the applier's fresh recheck saw, record and apps both.
    if (installerRevision(node, record, apps, zoneNames) !== observed.revision) throw new CleanupError("installer access changed since the recheck");
    const host = sshHost(node, zoneNames);
    if (!host) throw new CleanupError("the node has no SSH hostname");
    const covering = apps.filter((a) => namesHost(a, host));
    const mark = async () => { if (record.attached) await state.transaction((tx) => putDetachingRecord(tx, node)); };
    if (!covering.length && !apps.some((a) => a.id === record.appId)) {
      // The app is affirmatively gone (complete read), and with it the attachment: nothing to detach.
      await mark();
      return;
    }
    const app = covering.length === 1 && isOwnedApp(covering[0]!) && covering[0]!.id === record.appId ? covering[0]! : undefined;
    if (!app) throw new CleanupError("the node's SSH app is ambiguous");
    if (!(app.policies ?? []).some((p) => p?.id === record.policyId)) {
      // Our own earlier detach landed (the record is already marked). An attached record whose link is gone is an
      // emergency revocation instead: the Cloudflare step records it; this never does.
      if (!record.attached && attachmentGone(record, apps)) return;
      throw new CleanupError("the recorded attachment is not on the app");
    }
    const policies = await cf.listAccessPolicies();
    const found = policies.filter((p) => p?.id === record.policyId);
    if (!principal || record.principalId !== principal || found.length !== 1 || !installerPolicyShape(found[0]!, principal)) {
      throw new CleanupError("the recorded account policy is not the installer policy");
    }
    const auth = { node, host, appId: app.id, policyId: record.policyId, principalId: principal, attached: true, approved: true,
      revoked: false, frozen: false, policy: found[0]! };
    const body = detachedAppBody(auth, node, host, app);
    if (!body) throw new CleanupError("the node's SSH app is not in the shape a recorded attachment leaves");
    // Write-ahead, in the same run as the detach: from here a missing link is this removal's own work, never an
    // emergency revocation, and a crash before the write resumes here (the detaching record keeps derived access).
    await mark();
    const again = await cf.listAccessApps();
    if (canonicalJson(appView(again, app.id)) !== canonicalJson(appView(apps, app.id))) throw new CleanupError("the node's SSH app changed during the removal");
    const res: AccessApp | undefined = await cf.updateApp(app.id, body);
    if (!res || res.id !== app.id || !Array.isArray(res.policies) || res.policies.some((p) => p?.id === record.policyId)) {
      throw new CleanupError("Cloudflare answered without confirming the detach");
    }
  }

  /** Each step's failure keeps its class: its own cause, or a Monitoring state error's code. Anything else, as thrown. */
  const step = <A extends unknown[]>(fn: (...args: A) => Promise<void>) => async (...args: A): Promise<void> => {
    try {
      await fn(...args);
    } catch (e) {
      if (e instanceof StateBranchError) throw new CleanupError(`Monitoring state ${e.code}`);
      throw e;
    }
  };
  return { quiesce: step(quiesce), revokeNode: step(revokeNode), reconcileDerived: step(reconcileDerived) };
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
/** The bundle's name in a hold reason (notConfigured): its path in this repo. */
export const WORKER_BUNDLE_INPUT = "monitoring-worker/dist/worker.js";

/** The uploader's bundle: this repo's commit (GITHUB_SHA) and the bundled module. Undefined when either is absent. */
export async function workerBundle(env: NodeJS.ProcessEnv, path = WORKER_BUNDLE_PATH): Promise<WorkerUploaderDeps["bundle"] | undefined> {
  const source = env["GITHUB_SHA"];
  if (typeof source !== "string" || !SHA.test(source)) return undefined;
  const module = await readFile(path, "utf8").catch(() => undefined);
  if (!module) return undefined;
  return { source, module, sha256: createHash("sha256").update(module, "utf8").digest("hex"), bindingFormat: "chunks-v1" };
}
