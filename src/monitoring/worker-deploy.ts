// Trusted apply only. A Worker version and the coordinator's durable service slots are separate
// state machines: changing one never proves the other changed. Read back both before installing.
import { createHash } from "node:crypto";
import { domainToASCII } from "node:url";
import type { DesiredState } from "../core/desired.js";
import type { FetchFn } from "../core/http.js";
import { canonicalJson } from "./canonical.js";
import { encodeWorkerBindings, WORKER_RESERVED_BINDINGS } from "./worker-bindings.js";
import { createPropagation, PROPAGATION_READS, type Propagation } from "./worker-propagation.js";
import { isCommand, MAX_CLOCK_SKEW_MS, readyFeatures, requestedFeatures, trust, validRouting, type ActivationProof, type SwitchProof } from "./worker-contract.js";
import type { AgentObserved } from "./plan.js";
import { workerHostnames } from "./resolve.js";
import { HEARTBEAT_DEADLINE_MS, HEARTBEAT_POLL_MS } from "./installer.js";
import {
  HISTORY_BUDGET, historyBytes, serviceContent, withAccount, workerConfigJson,
  type ServiceConfig, type Tombstone, type VerifierMaterial, type WorkerConfigV1, type WorkerNode,
} from "./worker-config.js";

/** Immutable version manifest. The sealed verifier snapshot belongs to this version, not the current credential store. */
export interface ServingWorker {
  versionId: string;
  source: string;
  config: WorkerConfigV1;
  verifiers: VerifierMaterial[];
}
export interface WorkerUpload {
  source: string;
  config: string;
  /** Secret channel only; never included in MONITORING_CONFIG or sent to the operator API. */
  verifiers: VerifierMaterial[];
}
export interface WorkerUploader {
  serving(): Promise<ServingWorker | undefined>;
  /** Require an existing namespace and compatible migration history. Bootstrap and migrations are separate gated operations. */
  compatible(source: string, servingVersionId: string): Promise<boolean>;
  upload(upload: WorkerUpload): Promise<string>;
  /** Independent read-back of both public and private bindings on the inactive version. */
  staged(versionId: string): Promise<ServingWorker>;
  /** Only switch from expectedVersionId; this does NOT migrate or restore DO data. */
  promote(versionId: string, expectedVersionId: string): Promise<void>;
}
export interface OperatorEndpoint {
  origin: string;
  readToken: string;
  writeToken: string;
  fetch: FetchFn;
}
export interface CredentialStore {
  /** New agent identities only (every install, upgrade or reload). Never re-resolve an installed slot's key,
   * even on resume. configHash binds service, node and credential generation: the verifier is for the same
   * credential the transport's enrollment(node, credentialGeneration, configHash) sends to the node.
   * generation is the Worker slot only. A credential revoked during removal is never re-issued: a reinstall
   * after revocation gets a new token for the same (node, credential generation, configHash) key, so the
   * store is idempotent per issued token while it is live, not per key forever. */
  verifier(service: string, node: string, generation: number, configHash: string): Promise<string | undefined>;
}
/** A live-to-shadow activation, or a reviewed retirement's revoke, over an open live incident is answered 409
 * "closing-out" while the still-serving live writer cancels and resolves it. Resend it this often, for at most
 * this long, keeping the candidate (an activation) or the serving slot and its bindings (a retirement). */
export const CLOSE_OUT_RETRY_MS = 5_000;
export const CLOSE_OUT_WAIT_MS = 120_000;
const CLOSING_OUT = "closing-out";

export type DeployEvent = "worker-deploy-refused" | "worker-deploy-unchanged" | "worker-deploy-failed" | "worker-uploaded"
  | "worker-rolled-back" | "worker-prepared" | "worker-activated" | "worker-restored" | "worker-revoked";
/** Write-ahead record in the trusted apply journal. Hashes bind each slot to its exact verifiers.
 * An explicit null predecessor means a first installation: recovery must restore an empty service. */
export interface PendingActivation {
  service: string;
  generation: number;
  hash: string;
  previous: number | null;
  previousHash: string | null;
  approvedSha: string;
  /** Set only by markClosingOut after a close-out timed out: the exact switch proofs dispatched, so the same
   * approval can resend the same activation next run. A lost or in-flight PUT never carries them. */
  closeOutProofs?: ActivationProof[];
  /** serviceContent of the slot activated: carried to the committed row, so a plan can compare it with desired state. */
  content?: string;
}
export interface ActivationJournal {
  /** All outstanding records across runs, including services no longer requested by the checkout. */
  pending(): Promise<readonly PendingActivation[]>;
  /** Durably insert before dispatch, rejecting another outstanding activation for that service. */
  begin(record: PendingActivation): Promise<void>;
  /** Compare and delete this exact record only, on confirmed refusal, verified restore or durable commit. */
  clear(record: PendingActivation): Promise<void>;
  /** Settle a verified zero-cohort (edge-only) activation as committed. Never for a service with host members;
   * only "committed" settles it, anything else leaves the record outstanding. */
  commitEdge(record: PendingActivation): Promise<"committed" | "not-committed" | "unknown">;
  /** Atomically record on this exact outstanding record that its activation timed out closing out, with the
   * proofs dispatched. Only a verified closing-out readback (candidate kept, nothing activated) may call it. */
  markClosingOut(record: PendingActivation, proofs: ActivationProof[]): Promise<void>;
}
export interface DeployDeps {
  mode: "apply";
  journal: ActivationJournal;
  /** Independently pinned by trusted deployment settings, not a checkout field. */
  pinnedOrigin: string;
  operator: OperatorEndpoint;
  uploader: WorkerUploader;
  credentials: CredentialStore;
  /** Run the exact trusted bundle's deployment validator (including secret and cross-service invariants). */
  preflight(bindings: Record<string, string>): boolean;
  approval: { sha: string; head(): Promise<string> };
  declaredHostnames: Iterable<string>;
  holdOut?: ReadonlySet<string>;
  /** Durable installer journal: only a committed active slot hash releases its rollback pair for replacement. */
  committed?: ReadonlyMap<string, string>;
  /** Whether this approval desires exactly the given pending slot's content: only then may it resend a closing-out
   * activation that an earlier approval journaled (its own are always resent). Absent: only its own. */
  resendable?(service: string, entry: ServiceConfig): boolean;
  /** Per service, activation proofs the caller built from its members' fresh evidence for a pending row that journaled
   * none (the run stopped before its activation request, or an adopted switch). Sent as a resend would be; a refusal
   * keeps the row (the members' switch stays journaled). */
  recovered?: ReadonlyMap<string, ActivationProof[]>;
  now(): number;
  /** Waits between close-out retries. Defaults to a real timer. */
  sleep?(ms: number): Promise<void>;
  /** The run's window for answers from before a promotion, shared with the uploader and the run's other passes.
   * Default: this deployer's own. */
  propagation?: Propagation;
  log?: (event: DeployEvent, counts?: Record<string, number>) => void;
  /** Wait for the agents' next beats when only a service's settings changed, so it goes live in this run. Off for a
   * removal's own passes, which wait for their generation themselves. */
  waitForSettings?: boolean;
}

/** During activation-pending neither the Worker nor its agents can safely be compensated. */
export type RolloutState = "unchanged" | "prepared" | "activation-pending" | "activated" | "restored" | "refused" | "failed" | "revoked";
export type RefusalReason = "routing" | "history-budget" | "credentials" | "generation" | "conflict" | "held" | "uncommitted";
export type DeployFailure = "stale-approval" | "previous-unknown" | "preflight" | "bootstrap" | "migration" | "upload" | "verification"
  | "rollback-unverified" | "restore-failed" | "prepare-failed" | "activation-refused" | "activation-pending" | "revoke-failed"
  | "closing-out" | "journal" | "worker";
export interface ServiceRollout {
  service: string;
  generation: number;
  state: RolloutState;
  reason?: RefusalReason;
  /** Why a contained service failed in a pass that otherwise went ahead: its resend was definitely refused
   * (activation-refused), or its retirement's live writer was still closing out its incident (closing-out). */
  failure?: DeployFailure;
  /** What the next run is waiting for, when the activation did not happen: an open incident of the serving writer, or
   * a fresh heartbeat from these agents. */
  waiting?: "open-incident" | { nodes: string[] };
  /** Only changed agents need an installer switch. Every versioned node still needs a fresh candidate heartbeat. */
  cohort: string[];
  heldOut: string[];
}
export type { SwitchProof };
export interface DeployResult {
  outcome: "deployed" | "unchanged" | "refused" | "failed";
  reason?: DeployFailure;
  version: string;
  services: ReadonlyMap<string, ServiceRollout>;
  prepared(node: string): boolean;
  /** Supply authenticated local readiness from the installer's switch journal, including on a resumed attempt. */
  activate(node: string, proof?: SwitchProof): Promise<void>;
  /** Restore the Worker slot. The installer owns recovery and verification of every switched sibling. */
  restore(node: string): Promise<void>;
}
export type DeployErrorCode = DeployFailure | "version" | "origin" | "mode" | "token" | "not-prepared" | "proof" | "heartbeat";
export class WorkerDeployError extends Error {
  constructor(readonly code: DeployErrorCode) {
    super(`Monitoring Worker deployment: ${code}`);
    this.name = "WorkerDeployError";
  }
}
function fail(code: DeployErrorCode): never { throw new WorkerDeployError(code); }

/** A heartbeat older than this is never fresh for an activation. Assumes the agent's 1-minute interval (infra-agent
 * v0.1.1; see HEARTBEAT_DEADLINE_MS in installer.ts). */
export const ACTIVATION_WINDOW_MS = 2 * 60_000;
const digest = /^[0-9a-f]{64}$/, sha = /^[0-9a-f]{40}$/;
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const token = /^[a-zA-Z0-9._~+/-]{32,256}={0,2}$/;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const integer = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
const generation = (x: unknown): x is number => integer(x) && x > 0;
const isDigest = (x: unknown): x is string => typeof x === "string" && digest.test(x);
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const byService = (a: Tombstone, b: Tombstone) => compare(a.service, b.service) || a.generation - b.generation;
const sameSlot = (a: Tombstone, b: Tombstone) => a.service === b.service && a.generation === b.generation;
export const sameContent = (a: ServiceConfig, b: ServiceConfig) => canonicalJson({ ...a, generation: b.generation }) === canonicalJson(b);
const sameAgent = (a: WorkerNode, b: WorkerNode) => a.node === b.node && a.version === b.version && a.configHash === b.configHash;
/** Versioned nodes the installer must switch: absent from, or changed since, the predecessor slot. */
export const cohortOf = (entry: ServiceConfig, previous?: ServiceConfig) =>
  entry.nodes.filter((n) => n.version && !previous?.nodes.some((p) => sameAgent(p, n))).map((n) => n.node);
const names = (c: WorkerConfigV1) => [...new Set([...c.services, ...c.tombstones].map((s) => s.service))].sort();

/** Use the same credential generation as planAgents. Include frozen prior members even after opt-out.
 * credentialGenerations is the single source for both workerConfig and reconstructAgentIntent. */
export function rolloutInputs(desired: DesiredState, observed: Pick<AgentObserved, "inventory">) {
  const credentialGenerations = new Map<string, number>(), holdOut = new Set<string>();
  for (const d of [...desired.droplets].sort((a, b) => compare(a.name, b.name))) {
    if (d.monitoring?.needsAgent && d.monitoring.version) credentialGenerations.set(d.name, observed.inventory?.get(d.name)?.credentialGeneration ?? 0);
    if (d.frozen || d.status !== "exists") holdOut.add(d.name);
  }
  return { credentialGenerations, holdOut, declaredHostnames: declaredHostnames(desired) };
}

/** Every hostname the droplet and Worker files declare. The operator API is never one of them. */
export function declaredHostnames(desired: DesiredState): Set<string> {
  const names = desired.droplets.flatMap((d) => [d.name, d.sshHostname, d.vpcHostname, ...d.web?.hostnames ?? [], ...d.spec.allow.tunnel.map((t) => t.route)]);
  return new Set([...names.filter((n) => n !== undefined), ...workerHostnames(desired)]);
}

/** The origin's hostname is a declared one: no request may carry an operator token to it. */
export function isDeclaredOrigin(origin: string, declared: Iterable<string>): boolean {
  if (!URL.canParse(origin)) return false; // every caller refuses it for that
  const host = new URL(origin).hostname;
  return [...declared].some((name) => domainToASCII(name).toLowerCase().replace(/\.+$/, "") === host);
}

// Operator I/O: a fixed DNS origin, bounded bodies, no redirects, and no upstream text in errors.
interface Beat { version: string; configHash: string; at: number; bootId: string; features: string[] }
interface Status {
  generation: number | null;
  highWater: number;
  activeHash: string | null;
  candidate: { generation: number; hash: string; preparedAt: number; heartbeats: Record<string, Beat> } | null;
  /** The live writer has an open incident. It refuses an activation that can't take the incident over. Absent from an older Worker. */
  openIncident?: boolean;
}
export function parseStatus(x: unknown): Status | undefined {
  if (!object(x) || x.installed !== true || !integer(x.highWater)) return;
  if (x.generation === null ? x.activeHash !== null : !generation(x.generation) || x.generation > x.highWater || !isDigest(x.activeHash)) return;
  const c = x.candidate;
  if (c !== null) {
    if (!object(c) || !generation(c.generation) || c.generation !== x.highWater || c.generation === x.generation ||
        !isDigest(c.hash) || !integer(c.preparedAt) || !object(c.heartbeats)) return;
    for (const b of Object.values(c.heartbeats)) {
      if (!object(b) || !integer(b.at) || !isDigest(b.configHash) || typeof b.version !== "string" || typeof b.bootId !== "string" ||
          !id.test(b.bootId) || !Array.isArray(b.features) || !b.features.every((f) => typeof f === "string")) return;
    }
  }
  return x as unknown as Status;
}
async function readJson(res: Response): Promise<unknown> {
  const reader = res.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      bytes += value.byteLength;
      if (bytes > 256 * 1024) return;
      text += decoder.decode(value, { stream: true });
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
function operatorClient(deps: DeployDeps, desired: WorkerConfigV1) {
  const { origin, readToken, writeToken, fetch } = deps.operator;
  const url = URL.canParse(origin) ? new URL(origin) : undefined;
  if (!url || origin !== deps.pinnedOrigin || origin !== url.origin || url.protocol !== "https:" || url.port ||
      !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(url.hostname) ||
      /(^|\.)xn--|\.localhost$/.test(url.hostname) || isDeclaredOrigin(origin, deps.declaredHostnames)) fail("origin");
  function checkNames(config: WorkerConfigV1) {
    if (names(config).includes(url!.hostname) || config.services.some((s) => s.nodes.some((n) => n.node === url!.hostname) ||
        s.hosts.some((h) => h.name === url!.hostname))) fail("origin");
  }
  checkNames(desired);
  if (!token.test(readToken) || !token.test(writeToken) || readToken === writeToken) fail("token");
  async function request(path: string, body?: string) {
    try {
      const res = await fetch(origin + path, {
        method: body ? "PUT" : "GET", redirect: "manual", signal: AbortSignal.timeout(10_000),
        headers: { authorization: `Bearer ${body ? writeToken : readToken}`, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body } : {}),
      });
      if (res.status !== 200 && !(body && res.status === 409)) { await res.body?.cancel().catch(() => {}); return { code: 0 }; }
      return { code: res.status, data: await readJson(res) };
    } catch { return { code: 0 }; }
  }
  return {
    checkNames,
    async status(service: string) { return parseStatus((await request(`/v1/status?service=${encodeURIComponent(service)}`)).data); },
    async command(service: string, generation: number, ...args: ["prepare" | "restore" | "revoke"] | ["activate", ActivationProof[]]) {
      const [action, proofs] = args;
      const command = { v: 1, service, generation, action, ...(action === "activate" && { proofs }) };
      if (!isCommand(command)) fail("proof");
      const { code, data } = await request("/v1/config", JSON.stringify(command));
      // A transport/5xx failure or an unexpected body does not prove that the write stopped.
      if (!object(data) || data.ok !== (code === 200)) return 0;
      // Only an activation or a retirement's revoke can be told to wait while the live writer closes out its incidents.
      return (action === "activate" || action === "revoke") && code === 409 && data.reason === CLOSING_OUT ? CLOSING_OUT : code;
    },
  };
}

// Identity of a durable slot includes its exact verifier map, not just its generation or public config.
type Bindings = Pick<ServingWorker, "config" | "verifiers">;
export function slotHash(w: Bindings, service: string, generation: number | null) {
  if (generation === null) return null;
  const entry = w.config.services.find((s) => s.service === service && s.generation === generation);
  if (!entry) return undefined;
  const verifiers = Object.fromEntries(w.verifiers.filter((k) => sameSlot(k, entry)).map((k) => [k.node, k.sha256]));
  return hash(canonicalJson({ ...entry, verifiers }));
}
function sameBindings(a: Bindings, b: Bindings) {
  return workerConfigJson(a.config) === workerConfigJson(b.config) && canonicalJson(a.verifiers) === canonicalJson(b.verifiers);
}
function sameStatus(a: Status, b: Status) {
  return a.highWater === b.highWater && a.activeHash === b.activeHash && a.candidate?.hash === b.candidate?.hash;
}
/** The node's beat of the candidate's pair (and its proof's boot), recent and after its switch; its features not judged. */
function currentBeat(node: WorkerNode, c: NonNullable<Status["candidate"]>, now: number, proof?: SwitchProof) {
  const b = c.heartbeats[node.node];
  if (!b || b.at < c.preparedAt || b.at > now + MAX_CLOCK_SKEW_MS || now - b.at > ACTIVATION_WINDOW_MS || b.version !== node.version || b.configHash !== node.configHash) return;
  if (proof && (proof.switchedAt < c.preparedAt || b.at <= proof.switchedAt || b.bootId !== proof.bootId)) return;
  return b;
}
function fresh(node: WorkerNode, c: NonNullable<Status["candidate"]>, now: number, proof?: SwitchProof) {
  const b = currentBeat(node, c, now, proof);
  return !!b && readyFeatures(node.settings.diagnostics, b.features);
}

interface Change {
  entry: ServiceConfig;
  previous: number | null;
  rollout: ServiceRollout;
  proofs: Map<string, SwitchProof>;
  intent?: PendingActivation;
  /** A recovered activation's resend: its journaled close-out proofs, or the caller's evidence-built ones. */
  resendProofs?: ActivationProof[];
}

/** One serialized apply. Never drop a slot on the strength of a transport response alone. */
class Deployment {
  private readonly client: ReturnType<typeof operatorClient>;
  private current!: ServingWorker;
  private statuses = new Map<string, Status>();
  private resends: Change[] = [];
  private readonly changes = new Map<string, Change>();
  private readonly recovery = new Map<string, Change>();
  private readonly rollouts = new Map<string, ServiceRollout>();
  private readonly withdrawing = new Set<string>();
  private readonly retiring: Tombstone[] = [];
  /** Verified, zero-cohort activations an earlier run left outstanding; settled only inside publish. */
  private readonly edges: PendingActivation[] = [];
  /** The durable receipt snapshot plus edge activations this run proves and settles. */
  private readonly committed: Map<string, string>;
  private changed = false;
  private readonly result: DeployResult;
  private readonly propagation: Propagation;

  constructor(private readonly deps: DeployDeps, private readonly version: string, private readonly desired: WorkerConfigV1) {
    this.client = operatorClient(deps, desired);
    this.propagation = deps.propagation ?? createPropagation(deps.now, deps.sleep);
    this.committed = new Map(deps.committed);
    this.result = {
      outcome: "unchanged", version, services: this.rollouts,
      prepared: (node) => this.result.outcome !== "failed" && this.result.outcome !== "refused" && this.find(node)?.rollout.state === "prepared",
      activate: (node, proof) => this.activate(node, proof), restore: (node) => this.restore(node),
    };
  }
  private async approve() {
    const { sha: expected, head } = this.deps.approval;
    if (!sha.test(expected) || await head().catch(() => undefined) !== expected) fail("stale-approval");
  }
  private preflight(w: Bindings, allocating: boolean) {
    try {
      const { readToken, writeToken } = this.deps.operator;
      // An installed version may predate the heartbeat origin and secret. A new version uses the rule the
      // uploader applies: every fixed and paging secret plus the namespace, whatever the slots' modes.
      const fixed = allocating ? WORKER_RESERVED_BINDINGS : 5;
      const bindings = { ...encodeWorkerBindings(workerConfigJson(w.config), JSON.stringify(w.verifiers), fixed),
        OPERATOR_READ_SHA256: hash(readToken), OPERATOR_WRITE_SHA256: hash(writeToken) };
      trust(bindings);
      if (this.deps.preflight(bindings) === true) return;
    } catch { /* Never expose a validator's private diagnostics. */ }
    fail("preflight");
  }
  /** A status read; right after a promotion one that fails is read again (see worker-propagation.ts). */
  private read(name: string): Promise<Status> { return this.propagation.settled(() => this.readOnce(name)); }
  private async readOnce(name: string, w = this.current): Promise<Status> {
    const status = await this.client.status(name);
    if (!status || status.activeHash !== slotHash(w, name, status.generation) ||
        (status.candidate && status.candidate.hash !== slotHash(w, name, status.candidate.generation))) fail("verification");
    return status;
  }
  private async scan(w: ServingWorker, baseline?: ReadonlyMap<string, Status>) {
    const statuses = new Map<string, Status>();
    for (const name of names(w.config)) {
      const status = await this.readOnce(name, w);
      const before = baseline?.get(name);
      if (before && !sameStatus(before, status)) fail("verification");
      statuses.set(name, status);
    }
    return statuses;
  }
  /** `reads`: how many good reads in a row prove it, right after a promotion (single isolates can still disagree). */
  private verifyVersion(expected: ServingWorker, reads = 1) {
    return this.propagation.settled(async () => {
      const served = await this.deps.uploader.serving();
      if (!served || served.versionId !== expected.versionId || served.source !== expected.source || !sameBindings(served, expected)) fail("verification");
      return this.scan(expected, this.statuses);
    }, reads);
  }
  /**
   * Send a command and read the service back. Right after a promotion the previous version can still answer: it refuses
   * (409) or does not answer a command only the new one knows. The same command is then resent within the propagation
   * window, only while the fresh readback shows it has not landed and nothing else moved (`unlanded`). Each command is
   * safe to repeat on the Worker (coordinator.ts configure): a repeated prepare or revoke, or an activation with the
   * same proofs, answers 200 and changes nothing; a repeated restore finds no such slot and answers 409. `approve`:
   * recheck the approval before each resend.
   */
  private async send<C extends number | typeof CLOSING_OUT, T>(command: () => Promise<C>, read: () => Promise<T>, unlanded: (after: T) => boolean, approve = true) {
    let code = await command(), after = await read();
    while ((code === 409 || code === 0) && unlanded(after) && await this.propagation.pause()) {
      if (approve) await this.approve();
      code = await command();
      after = await read();
    }
    return { code, after };
  }
  private async withdraw(name: string) {
    const before = this.statuses.get(name)!;
    const now = await this.read(name);
    if (!sameStatus(now, before) || !now.candidate) fail("verification");
    await this.approve();
    const { generation } = now.candidate;
    const { after } = await this.send(() => this.client.command(name, generation, "restore"), () => this.read(name), (s) => sameStatus(s, now));
    if (after.candidate || after.activeHash !== now.activeHash || after.highWater !== now.highWater) fail("restore-failed");
    this.statuses.set(name, after);
  }
  private async publish(w: Bindings, settled: readonly PendingActivation[] = [], edges: readonly PendingActivation[] = []) {
    const previous = this.current;
    const uploader = this.deps.uploader;
    const upload = !sameBindings(previous, w) || previous.source !== this.version;
    this.preflight(w, upload || this.changes.size > 0 || this.withdrawing.size > 0 || this.retiring.length > 0);
    // Even cleanup waits for the combined proposal to fit. CAS the verified original row before
    // any new work for this service, never a row fetched after the next generation is prepared.
    for (const intent of settled) {
      await this.approve();
      await this.deps.journal.clear(intent).catch(() => fail("journal"));
    }
    // A verified edge-only activation is recorded as committed, never cleared: its rollback pair is released.
    for (const intent of edges) {
      await this.approve();
      if (await this.deps.journal.commitEdge(intent).catch(() => "unknown" as const) !== "committed") fail("journal");
    }
    let staged: ServingWorker | undefined;
    if (upload) {
      if (await uploader.compatible(this.version, previous.versionId).catch(() => false) !== true) fail("migration");
      await this.approve();
      const versionId = await uploader.upload({ source: this.version, config: workerConfigJson(w.config), verifiers: structuredClone(w.verifiers) }).catch(() => fail("upload"));
      staged = structuredClone(await uploader.staged(versionId).catch(() => fail("verification")));
      if (!versionId || versionId === previous.versionId || staged.versionId !== versionId || staged.source !== this.version || !sameBindings(staged, w)) fail("verification");
      await this.verifyVersion(previous);
    }
    // All replacement keys, combined ownership and the exact staged version have been verified first.
    for (const name of this.withdrawing) await this.withdraw(name);
    this.withdrawing.clear();
    if (!staged) return;
    await this.approve();
    this.propagation.open();
    try {
      await uploader.promote(staged.versionId, previous.versionId);
      this.statuses = await this.verifyVersion(staged, PROPAGATION_READS);
    } catch {
      // Switching the code back is not a DO rollback. Require a verified read-back of both, in a window of its own.
      this.propagation.open();
      try {
        const served = await this.propagation.settled(() => uploader.serving());
        if (served?.versionId === staged.versionId) await uploader.promote(previous.versionId, staged.versionId);
        await this.verifyVersion(previous, PROPAGATION_READS);
        this.deps.log?.("worker-rolled-back");
      } catch { fail("rollback-unverified"); }
      fail("verification");
    }
    this.changed = true;
    this.current = staged;
    this.deps.log?.("worker-uploaded", { services: w.config.services.length });
  }

  /**
   * `superseded`: this service's slots newer than the Worker's active generation, which this deployment drops (a prepared
   * candidate it replaces, or one the Worker withdrew). None of them is active or a rollback target, so their bindings
   * leave the uploaded config with them, and a digest bound only there may be bound again to the new generation (the
   * Worker's trust() still requires the same identity). Every other binding, the active and rollback slots' and other
   * services', keeps refusing a digest the node does not carry from it.
   */
  private async keys(entry: ServiceConfig, active: ServiceConfig | undefined, rollback: ServiceConfig | undefined, superseded: readonly ServiceConfig[]) {
    const all = this.current.verifiers;
    const bound = all.filter((k) => !superseded.some((s) => sameSlot(k, s)));
    const keys: VerifierMaterial[] = [];
    for (const n of entry.nodes) {
      if (!n.version) continue;
      // configHash includes credentialGeneration. Carry the exact installed key for an unchanged node, and
      // for a revert to the exact (node, version, configHash) still bound in the serving rollback slot: that
      // is the same credential, and trust() accepts a reused digest only for such an identical node. The rollback
      // carry needs the node to still run an agent in the active slot: a removal (dropped, or kept without an
      // agent) revoked that key, and a re-opt-in's transport sends a newly issued token.
      const agent = active?.nodes.some((p) => p.node === n.node && p.version);
      const slot = active?.nodes.some((p) => sameAgent(p, n)) ? active
        : agent && rollback?.nodes.some((p) => sameAgent(p, n)) ? rollback : undefined;
      const sha256 = slot ? all.find((k) => sameSlot(k, slot) && k.node === n.node)?.sha256
        : await this.deps.credentials.verifier(entry.service, n.node, entry.generation, n.configHash).catch(() => undefined);
      if (!isDigest(sha256) || (!slot && bound.some((k) => k.sha256 === sha256))) return;
      keys.push({ service: entry.service, generation: entry.generation, node: n.node, sha256 });
    }
    return keys;
  }

  /** Recover from the durable journal, not from today's proposals or a guessed predecessor. */
  private recoverActivations(pending: readonly PendingActivation[]): PendingActivation[] {
    const settled: PendingActivation[] = [];
    const seen = new Set<string>();
    const proposed = new Set(names(this.desired));
    for (const intent of pending) {
      const { service, generation: target, previous } = intent;
      if (seen.has(service)) fail("verification");
      seen.add(service);
      const status = this.statuses.get(service);
      const slots = this.current.config.services.filter((s) => s.service === service);
      const entry = slots.find((s) => s.generation === target);
      const predecessor = slots.find((s) => s.generation !== target);
      // A row inconsistent with what the Worker serves is contained to its service when the proposal leaves it out:
      // nothing of it is touched (its slots and verifiers are carried) and its row stays. Asked to change it, stop.
      const inconsistent = !status || !entry || !sha.test(intent.approvedSha) || status.highWater !== target ||
        intent.hash !== slotHash(this.current, service, target) || (predecessor?.generation ?? null) !== previous ||
        intent.previousHash !== slotHash(this.current, service, previous) ||
        (status.activeHash !== intent.hash && status.activeHash !== intent.previousHash) ||
        (!!status.candidate && status.candidate.hash !== intent.hash);
      if (inconsistent) {
        if (proposed.has(service)) fail("verification");
        this.rollouts.set(service, { service, generation: target, state: "activation-pending", failure: "verification", cohort: [], heldOut: [] });
        continue;
      }
      const active = status!.activeHash === intent.hash;
      if (!status.candidate && (!active || this.committed.get(service) === intent.hash)) {
        // The restore or the inventory transaction finished before the previous process exited. A restored row is
        // reported as such: the reviewed slot does not serve.
        settled.push(intent);
        if (active) this.rollouts.delete(service);
        else this.rollouts.set(service, { service, generation: target, state: "restored", cohort: [], heldOut: [] });
        continue;
      }
      if (active && !status.candidate && intent.approvedSha === this.deps.approval.sha && !cohortOf(entry, predecessor).length) {
        // An edge-only activation verified by this readback, interrupted before its settlement. It has
        // no host members, so no installer commit can follow: settle it in publish, after validation.
        this.edges.push(intent);
        this.committed.set(service, intent.hash);
        this.rollouts.delete(service);
        continue;
      }
      const rollout: ServiceRollout = { service, generation: target, state: active ? "activated" : "activation-pending", cohort: [], heldOut: [] };
      const change: Change = { entry, previous, intent, rollout, proofs: new Map() };
      this.recovery.set(service, change);
      this.rollouts.set(service, rollout);
      // A close-out that timed out: the same approval may resend its own recorded activation to the same
      // prepared candidate (verified above). A different approval or candidate, or a service or node held
      // out since, stays a refusal to proceed.
      const hold = this.deps.holdOut ?? new Set<string>();
      const approved = intent.approvedSha === this.deps.approval.sha || this.deps.resendable?.(service, structuredClone(entry)) === true;
      const proofs = intent.closeOutProofs ?? this.deps.recovered?.get(service);
      if (!active && status.candidate?.hash === intent.hash && approved &&
          !hold.has(service) && !entry.nodes.some((n) => hold.has(n.node)) &&
          Array.isArray(proofs) && isCommand({ v: 1, service, generation: target, action: "activate", proofs })) {
        change.resendProofs = structuredClone(proofs);
        this.resends.push(change);
      }
    }
    // A candidate GET is not a fence against a late activation. Leave every binding of that service in place: a service
    // the proposal leaves out (the caller holds it) is carried byte for byte, its slots and verifiers, while the others
    // deploy; asked to change it, the whole deployment stops.
    const unresolved = [...this.recovery.values()].filter((c) => c.rollout.state === "activation-pending" && !this.resends.includes(c));
    if (unresolved.some((c) => proposed.has(c.entry.service))) fail("activation-pending");
    return settled;
  }

  private async combine(): Promise<Bindings> {
    const { config, verifiers } = this.current;
    let services = [...config.services], keys = [...verifiers];
    const tombstones = new Map(config.tombstones.map((t) => [t.service, t]));
    const hold = this.deps.holdOut ?? new Set<string>();
    const proposals: (ServiceConfig | Tombstone)[] = [...this.desired.services, ...this.desired.tombstones];
    if (proposals.length !== names(this.desired).length || this.desired.services.some((s) => !Array.isArray(s.nodes)) ||
        this.desired.tombstones.some((t) => "nodes" in t)) fail("preflight");
    for (const next of proposals) {
      const { service } = next;
      const recovery = this.recovery.get(service);
      if (recovery) {
        // No new proposal (including retirement) can displace an uncommitted rollback target.
        if (!("nodes" in next) || !sameContent(recovery.entry, next)) recovery.rollout.reason = "uncommitted";
        continue;
      }
      const status = this.statuses.get(service);
      const slots = config.services.filter((s) => s.service === service);
      const active = slots.find((s) => s.generation === status?.generation);
      const rollback = slots.find((s) => active && s.generation < active.generation);
      const committed = !!status?.activeHash && this.committed.get(service) === status.activeHash;
      const r: ServiceRollout = { service, generation: next.generation, state: "unchanged", cohort: [], heldOut: [] };
      this.rollouts.set(service, r);
      const refuse = (reason: RefusalReason) => { r.state = "refused"; r.reason = reason; };
      if (!generation(next.generation)) { refuse("generation"); continue; }
      const high = status?.highWater ?? 0;
      const tombstone = tombstones.get(service);
      if (!("nodes" in next)) {
        if (slots.some((s) => s.nodes.some((n) => hold.has(n.node)))) { refuse("held"); continue; }
        const done = tombstone?.generation === next.generation && high === next.generation && !active && !status?.candidate;
        if (!done && (next.generation <= high || next.generation < (tombstone?.generation ?? 0) ||
            slots.some((s) => s.generation >= next.generation))) { refuse("generation"); continue; }
        tombstones.set(service, next);
        this.retiring.push(next);
        continue;
      }
      if (slots.some((s) => s.environment !== next.environment)) { refuse("conflict"); continue; }
      if (next.mode === "live" ? !validRouting(next.routing) : next.routing !== undefined) { refuse("routing"); continue; }
      if (historyBytes(next) > HISTORY_BUDGET) { refuse("history-budget"); continue; }
      // A frozen linked agent can keep its exact installed local policy and key, but cannot opt
      // out, change modes or diverge from the root's service-wide recovery/escalation policy.
      const frozen = active?.nodes.filter((n) => hold.has(n.node)) ?? [];
      const root = next.nodes.find((n) => n.node === service);
      if (!root) fail("preflight");
      if ((hold.has(service) && (!active || !sameContent(active, next))) || frozen.some((old) => {
        const requested = next.nodes.find((n) => n.node === old.node);
        return !requested || Boolean(old.version) !== Boolean(requested.version) || active?.mode !== next.mode ||
          old.settings.incident.recovery_minutes !== root.settings.incident.recovery_minutes ||
          canonicalJson(old.settings.checks.flapping ?? null) !== canonicalJson(root.settings.checks.flapping ?? null);
      })) { refuse("held"); continue; }
      const nodes = next.nodes.flatMap((n) => {
        if (!hold.has(n.node) || !n.version) return [n];
        const prior = frozen.find((old) => old.node === n.node);
        if (!prior || !sameAgent(prior, n)) r.heldOut.push(n.node);
        return prior ? [prior] : [];
      });
      const wanted = { ...next, nodes };
      const deployed = active && sameContent(active, wanted);
      // Never a slot below a published tombstone (a stalled retirement): the re-add goes above it, so no slot serves under it.
      const replay = slots.find((s) => (s.generation === status?.candidate?.generation || s.generation > high) && sameContent(s, wanted) &&
        s.generation > (tombstone?.generation ?? 0));
      if (!deployed && rollback && !committed) { refuse("uncommitted"); continue; }
      if (deployed) {
        r.generation = active.generation;
        // A retirement published above the active slot whose revoke never landed (its live writer was still closing out),
        // now wanted again unchanged: stop publishing its tombstone. The Worker then withdraws the close-out, and a late
        // revoke under it can no longer land.
        if (tombstone && tombstone.generation > active.generation) tombstones.delete(service);
        if (status?.candidate) this.withdrawing.add(service);
        if (!rollback || committed) {
          // Only a committed or no-longer-restorable version may release its prior names. A stale
          // candidate still has to be withdrawn and read back before this manifest can be promoted.
          services = services.filter((s) => s.service !== service || s === active);
          keys = keys.filter((k) => k.service !== service || k.generation === active.generation);
        }
        continue;
      }
      const maximum = Math.max(high, tombstone?.generation ?? 0, ...slots.map((s) => s.generation));
      const entry = replay ?? { ...wanted, generation: Math.max(next.generation, maximum + 1) };
      if (!generation(entry.generation)) { refuse("generation"); continue; }
      // Slots that never became active: newer than the Worker's active generation (none, before a first activation).
      const floor = status ? status.generation ?? 0 : Infinity;
      const superseded = slots.filter((s) => s !== active && s !== rollback && s.generation > floor);
      const material = replay ? verifiers.filter((k) => sameSlot(k, replay)) : await this.keys(entry, active, rollback, superseded);
      if (!material) { refuse("credentials"); continue; }
      if (status?.candidate && status.candidate.generation !== entry.generation) this.withdrawing.add(service);
      services = services.filter((s) => s.service !== service || s === active);
      keys = keys.filter((k) => k.service !== service || k.generation === active?.generation);
      services.push(entry); keys.push(...material);
      r.generation = entry.generation;
      r.cohort = cohortOf(entry, active);
      this.changes.set(service, { entry, previous: active?.generation ?? null, rollout: r, proofs: new Map() });
    }
    // A pass that names only other services (a removal, a retirement) says no account: the serving one stays.
    return { config: withAccount({ v: 1, services: services.sort(byService), tombstones: [...tombstones.values()].sort(byService) },
      this.desired.account ?? config.account),
      verifiers: keys.sort((a, b) => byService(a, b) || compare(a.node, b.node)) };
  }

  private async retire() {
    if (!this.retiring.length) return;
    const removed = new Set<string>();
    for (const { service, generation } of this.retiring) {
      let status = await this.read(service);
      if (status.highWater < generation) {
        await this.approve();
        // A live writer with an open incident first closes it out (cancel, note, resolve) and still serves meanwhile:
        // the same revoke is resent, as an activation's close-out is, for at most the bounded wait.
        const before = status;
        const sent = await this.whileClosingOut(() => this.client.command(service, generation, "revoke"), () => this.read(service),
          (after) => after.highWater < generation, (after) => sameStatus(after, before));
        const code = sent.code;
        status = sent.after;
        this.changed = true;
        if (code === CLOSING_OUT && status.highWater < generation) {
          // Contained to its service: its slot, tombstone and bindings stay while it drains; the next apply resends it.
          const rollout = this.rollouts.get(service)!;
          rollout.state = "failed";
          rollout.failure = "closing-out";
          continue;
        }
      }
      if (status.highWater !== generation || status.generation !== null || status.candidate) fail("revoke-failed");
      this.statuses.set(service, status);
      this.rollouts.get(service)!.state = "revoked";
      removed.add(service);
    }
    // Cleanup is independently retryable. Keep the tombstones for high-water reads on re-add.
    const { config, verifiers } = this.current;
    await this.publish({ config: withAccount({ ...config, services: config.services.filter((s) => !removed.has(s.service)) }, config.account),
      verifiers: verifiers.filter((k) => !removed.has(k.service)) });
    this.deps.log?.("worker-revoked", { services: removed.size });
  }

  private find(node: string) {
    return [...this.changes.values()].find((x) => x.rollout.cohort.includes(node));
  }
  private async prepare(change: Change) {
    const { entry, rollout } = change;
    const { service, generation } = entry;
    let status = await this.read(service);
    if (status.generation === generation && !status.candidate) return; // Already active, retain the rollback pair.
    rollout.state = "failed"; // Never expose a failed or unconfirmed prepare as an unchanged service.
    if (status.generation !== change.previous) fail("verification");
    if (!status.candidate) {
      if (status.highWater >= generation) fail("prepare-failed");
      await this.approve();
      const before = status;
      const sent = await this.send(() => this.client.command(service, generation, "prepare"), () => this.read(service), (s) => sameStatus(s, before));
      const code = sent.code;
      status = sent.after;
      if (!status.candidate && code === 409) { rollout.state = "refused"; rollout.reason = "conflict"; return; }
      this.changed = true;
    }
    if (status.candidate?.generation !== generation || status.generation !== change.previous) fail("prepare-failed");
    rollout.state = "prepared";
    this.deps.log?.("worker-prepared", { services: 1 });
  }
  private async activate(node: string, proof?: SwitchProof) {
    const change = this.find(node);
    if (!change) fail(this.result.reason === "activation-pending" ? "activation-pending" : "not-prepared");
    if (change.rollout.state === "activated") return;
    if (change.rollout.state === "activation-pending") fail("activation-pending");
    if (change.rollout.state !== "prepared" || this.result.outcome === "failed" || this.result.outcome === "refused") fail("not-prepared");
    if (!proof || !integer(proof.switchedAt) || typeof proof.bootId !== "string" || !id.test(proof.bootId)) fail("proof");
    change.proofs.set(node, { ...proof });
    if (change.rollout.cohort.every((name) => change.proofs.has(name))) await this.activateCohort(change);
  }
  /** Send the activation. While the Worker is closing out the live writer's open incidents, keep the candidate
   * and the pending intent and resend the same proofs until it activates or the bounded wait runs out. Bounded
   * by both elapsed time (slow requests) and attempts (a clock that does not advance). */
  private async dispatch(intent: PendingActivation, expected: ActivationProof[]) {
    const { service, generation } = intent;
    return this.whileClosingOut(() => this.client.command(service, generation, "activate", expected),
      () => this.read(service).catch(() => undefined),
      (after) => after?.activeHash === intent.previousHash && after.candidate?.hash === intent.hash);
  }
  /** Send a command; while the Worker answers it closing-out and the readback still `waiting`, resend it every
   * CLOSE_OUT_RETRY_MS with the approval rechecked, bounded by both elapsed time (slow requests) and attempts (a clock
   * that does not advance). Shared by an activation's and a retirement's close-out. */
  private async whileClosingOut<T>(command: () => Promise<number | typeof CLOSING_OUT>, read: () => Promise<T>, waiting: (after: T) => boolean,
    unlanded = waiting) {
    const deadline = this.deps.now() + CLOSE_OUT_WAIT_MS;
    let { code, after } = await this.send(command, read, unlanded);
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
    for (let waited = 0; code === CLOSING_OUT && waiting(after) && waited < CLOSE_OUT_WAIT_MS && this.deps.now() < deadline;
      waited += CLOSE_OUT_RETRY_MS) {
      await sleep(CLOSE_OUT_RETRY_MS);
      await this.approve();
      ({ code, after } = await this.send(command, read, unlanded));
    }
    return { code, after };
  }

  /** A pending activation that timed out closing out: resend the same proofs, for the same approval and the
   * same prepared candidate only. Success leaves it as a verified activation for the usual settlement. A resend
   * that does not land returns the failure, for the caller to contain to its service or stop the pass. */
  private async resend(change: Change): Promise<DeployFailure | undefined> {
    const intent = change.intent!;
    await this.approve();
    const { code, after } = await this.dispatch(intent, change.resendProofs!);
    if (!after || after.generation !== intent.generation || after.candidate || after.activeHash !== intent.hash) {
      // A definite refusal (say a node rebooted while waiting, so its proof no longer matches) with the Worker
      // untouched: clear the row, as for a first refusal, so later runs are not held forever. Only for the journaled
      // close-out proofs: an evidence-built resend keeps its row, and the next run builds fresh evidence.
      if (code === 409 && intent.closeOutProofs && after?.activeHash === intent.previousHash && after.candidate?.hash === intent.hash) {
        if (await this.deps.journal.clear(intent).then(() => true, () => false)) {
          delete change.intent;
          this.recovery.delete(intent.service);
          change.rollout.state = "failed";
          change.rollout.failure = "activation-refused";
          return "activation-refused";
        }
      }
      change.rollout.state = "activation-pending";
      if (code === 409 && after?.openIncident) change.rollout.waiting = "open-incident";
      return "activation-pending";
    }
    change.rollout.state = "activated";
    this.statuses.set(intent.service, after);
    this.changed = true;
    this.deps.log?.("worker-activated", { services: 1 });
  }

  private async activateCohort(change: Change) {
    const { entry, previous, rollout, proofs } = change;
    const { service, generation } = entry;
    let before = await this.read(service);
    if (before.generation !== generation) {
      let c = before.candidate;
      if (before.generation !== previous || c?.generation !== generation) fail("verification");
      // Capture exactly the local switch proofs being checked, before approvals or
      // journal I/O. Never adopt a replacement boot from a later status read.
      const expected = rollout.cohort.map((node) => {
        const proof = proofs.get(node);
        if (!proof) fail("proof");
        return { node, bootId: proof.bootId, switchedAt: proof.switchedAt };
      });
      const stale = (s: NonNullable<Status["candidate"]>) =>
        entry.nodes.filter((n) => n.version && !fresh(n, s, this.deps.now(), proofs.get(n.node))).map((n) => n.node);
      // The cohort's own members proved their beat before this call. A member left unchanged, which is every agent when
      // only the service's settings changed, beats on its own interval and
      // may not have beaten since the candidate was prepared: wait for it, bounded by HEARTBEAT_DEADLINE_MS (the bound apply
      // gives any agent's beat) from the preparation and from the start of the wait, polling at the heartbeat pace.
      // An unchanged member with no beat since the preparation, or only an old one, can be fixed by waiting. So can any
      // member whose beat is otherwise good but does not name its ready features yet: the agent beats as it starts, before
      // it has collected anything, and names host_metrics from its next beat, a minute later. A recent beat of another
      // pair, or a cohort member's beat that does not match its proof, is the agent's answer: the row fails at once.
      const late = (s: NonNullable<Status["candidate"]>, node: string) => {
        const beat = s.heartbeats[node];
        return !beat || beat.at < s.preparedAt || this.deps.now() - beat.at > ACTIVATION_WINDOW_MS;
      };
      const starting = (s: NonNullable<Status["candidate"]>, node: string) => {
        const n = entry.nodes.find((x) => x.node === node)!, beat = currentBeat(n, s, this.deps.now(), proofs.get(node));
        return !!beat && requestedFeatures(n.settings.diagnostics, beat.features);
      };
      const prepared = c;
      if ((rollout.cohort.length || this.deps.waitForSettings) && stale(prepared).length &&
          stale(prepared).every((node) => starting(prepared, node) || (!rollout.cohort.includes(node) && late(prepared, node)))) {
        const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
        const start = this.deps.now();
        // A just-installed member's next beat is counted from its start, not from the preparation: a slow install must not use it up.
        const deadline = stale(c).some((node) => rollout.cohort.includes(node)) ? start + HEARTBEAT_DEADLINE_MS
          : Math.min(start + HEARTBEAT_DEADLINE_MS, Math.max(start, c.preparedAt + HEARTBEAT_DEADLINE_MS + MAX_CLOCK_SKEW_MS));
        for (let polls = 0; stale(c).length && this.deps.now() < deadline && polls < Math.ceil(HEARTBEAT_DEADLINE_MS / HEARTBEAT_POLL_MS); polls++) {
          await sleep(Math.max(0, Math.min(HEARTBEAT_POLL_MS, deadline - this.deps.now())));
          // A failed poll is only a missed poll: the next one, or the final check on the last good read, decides.
          const next = await this.read(service).catch(() => undefined);
          if (!next) continue;
          if (next.generation !== previous || next.candidate?.generation !== generation || next.candidate.hash !== c.hash) fail("verification");
          before = next;
          c = next.candidate;
        }
      }
      if (stale(c).length) {
        if (rollout.cohort.length) fail("heartbeat");
        rollout.waiting = { nodes: stale(c) };
        return; // Unchanged agents can mirror fresh beats; retry on the next reconciliation.
      }
      const intent: PendingActivation = { service, generation, hash: c.hash, previous, previousHash: before.activeHash,
        approvedSha: this.deps.approval.sha, content: serviceContent(entry) };
      await this.approve();
      await this.deps.journal.begin(intent).catch(() => fail("journal"));
      try { await this.approve(); } catch (error) {
        await this.deps.journal.clear(intent).catch(() => fail("journal"));
        throw error;
      }
      // A lost PUT may still be in flight when the next GET runs. Publish uncertainty to the
      // installer before dispatch and keep both pairs until a trusted read proves the outcome.
      change.intent = intent;
      rollout.state = "activation-pending";
      const { code, after } = await this.dispatch(intent, expected);
      if (!after || after.generation !== generation || after.candidate) {
        // Still closing out: fail closed. Never clear the intent or let a caller discard the candidate. Mark the
        // row so the next run of this approval resends this same activation instead of freezing deploys.
        if (code === CLOSING_OUT) {
          if (after?.activeHash === intent.previousHash && after.candidate?.hash === intent.hash) {
            await this.deps.journal.markClosingOut(intent, expected).catch(() => fail("activation-pending"));
            change.intent = { ...intent, closeOutProofs: expected };
          }
          fail("activation-pending");
        }
        if (code === 409 && after?.activeHash === intent.previousHash && after.candidate?.hash === intent.hash) {
          await this.deps.journal.clear(intent).catch(() => fail("activation-pending"));
          delete change.intent;
          rollout.state = "prepared";
          if (after.openIncident) {
            rollout.waiting = "open-incident";
            // No installer waits on it, and nothing is left half done: only this service's row fails, not the pass.
            if (!rollout.cohort.length) return;
          }
          fail("activation-refused");
        }
        fail("activation-pending");
      }
    } else if (before.candidate) fail("verification");
    rollout.state = "activated";
    this.changed = true;
    this.deps.log?.("worker-activated", { services: 1 });
    if (change.intent && !rollout.cohort.length) {
      // Zero cohort: no installer will commit host members, so the deployer settles the verified
      // activation itself. Anything but a durable commit leaves the row outstanding, never compensable.
      const intent = change.intent;
      if (await this.deps.journal.commitEdge(intent).catch(() => "unknown" as const) !== "committed") fail("journal");
      this.committed.set(service, intent.hash);
      delete change.intent;
    }
  }
  private async restore(node: string) {
    const change = [...this.recovery.values(), ...this.changes.values()].find((x) => x.entry.nodes.some((n) => n.node === node));
    if (!change) fail(this.result.reason === "activation-pending" ? "activation-pending" : "not-prepared");
    const { entry: { service, generation }, previous, rollout } = change;
    if (rollout.state === "restored") return;
    if (rollout.state === "activation-pending") fail("activation-pending");
    if (rollout.state !== "prepared" && rollout.state !== "activated") fail("not-prepared");
    try {
      let status = await this.read(service);
      if (status.highWater !== generation) fail("restore-failed");
      // A completed inventory transaction removes its pending row. Never let an old callback
      // compensate a committed cohort, or a prepared-only handle undo a later activation.
      const row = (await this.deps.journal.pending()).find((p) => p.service === service);
      if (change.intent ? !row || canonicalJson(row) !== canonicalJson(change.intent) : row || status.generation === generation) fail("restore-failed");
      if (status.candidate?.generation === generation || status.generation === generation) {
        // This is recovery of the already-authorized switch, not a new rollout: it must also work
        // after the approved head moves. The generation and installed slot hash fence stale restores.
        const before = status;
        status = (await this.send(() => this.client.command(service, generation, "restore"), () => this.read(service),
          (s) => sameStatus(s, before) && s.generation === before.generation, false)).after;
      }
      if (status.candidate || status.generation !== previous || status.highWater !== generation) fail("restore-failed");
      if (change.intent) await this.deps.journal.clear(change.intent);
    } catch { fail("restore-failed"); }
    rollout.state = "restored";
    this.deps.log?.("worker-restored", { services: 1 });
  }

  async run(): Promise<DeployResult> {
    try {
      const pending = structuredClone(await this.deps.journal.pending().catch(() => fail("journal")));
      // Project the durable no-compensation fence before either read can fail. These rows are
      // informational only: recoverActivations must verify both identities before granting recovery.
      for (const { service, generation } of pending) {
        this.rollouts.set(service, { service, generation, state: "activation-pending", cohort: [], heldOut: [] });
      }
      let serving: ServingWorker | undefined;
      try { serving = await this.deps.uploader.serving(); }
      catch { fail(pending.length ? "activation-pending" : "previous-unknown"); }
      if (!serving && pending.length) fail("activation-pending");
      if (!serving || !names(serving.config).length) {
        if (pending.length) fail("verification");
        if (!names(this.desired).length) return this.result;
      }
      if (!serving) fail("bootstrap");
      this.current = structuredClone(serving);
      this.client.checkNames(serving.config);
      await this.approve();
      this.preflight(this.current, false);
      this.statuses = await this.propagation.settled(() => this.scan(this.current)).catch(() => fail(pending.length ? "activation-pending" : "verification"));
      const settled = this.recoverActivations(pending);
      // A resend that does not land is contained to its service when the proposal leaves that service out (the caller
      // holds it): its bindings stay byte for byte, its row stays (unless definitely refused), and its trigger row fails.
      // Asked to change it, the whole deployment stops, as for any unresolved activation.
      const proposed = new Set(names(this.desired));
      for (const change of this.resends) {
        const failure = await this.resend(change);
        if (failure) {
          if (proposed.has(change.entry.service)) fail(failure);
          continue;
        }
        const { entry, previous, intent } = change;
        // A host cohort is settled by its installer's evidence, and another approval's row by the caller's settleLanded
        // (on the Worker's readback): never committed here.
        if (cohortOf(entry, this.current.config.services.find((s) => s.service === entry.service && s.generation === previous)).length ||
            intent!.approvedSha !== this.deps.approval.sha) continue;
        // An edge-only activation has no installer commit: settle it in publish, as a verified edge.
        this.edges.push(intent!);
        this.committed.set(entry.service, intent!.hash);
        this.recovery.delete(entry.service);
        this.rollouts.delete(entry.service);
      }
      const combined = await this.combine();
      // Only a freeze or an unavailable node is service-local. A bad proposal, approval failure,
      // unresolved transaction or ownership conflict must still stop the whole deployment.
      const rows = [...this.rollouts.values()];
      const blocked = rows.some((r) => r.reason === "uncommitted" || (r.state === "refused" && r.reason !== "held"));
      const heldOnly = rows.some((r) => r.reason === "held") && !this.changes.size && !this.retiring.length && !this.withdrawing.size;
      if (blocked || heldOnly) {
        this.result.outcome = "refused";
        return this.result;
      }
      await this.publish(combined, settled, this.edges);
      await this.retire();
      for (const change of this.changes.values()) {
        await this.prepare(change);
        if (change.rollout.state === "refused") { this.result.outcome = "refused"; return this.result; }
      }
      for (const change of this.changes.values()) {
        if (change.rollout.state !== "prepared" || change.rollout.cohort.length) continue;
        // There is no candidate-only restore verb. Even a refused activation is not an
        // authorization to roll back a subsequently activated generation.
        await this.activateCohort(change);
      }
      this.result.outcome = this.changed ? "deployed" : "unchanged";
    } catch (error) {
      const reason = error instanceof WorkerDeployError ? error.code : "worker";
      this.result.outcome = reason === "stale-approval" || reason === "bootstrap" ? "refused" : "failed";
      this.result.reason = reason as DeployFailure;
      this.deps.log?.(this.result.outcome === "failed" ? "worker-deploy-failed" : "worker-deploy-refused");
    }
    return this.result;
  }
}

export function createWorkerDeployer(inputs: DeployDeps) {
  // Snapshot the reviewed inputs once. A retry must not see an exhausted hostname iterator or a
  // caller's replacement approval while waiting for operator reads. Only head() and now() are live.
  const deps: DeployDeps = { ...inputs, declaredHostnames: [...inputs.declaredHostnames], operator: { ...inputs.operator },
    holdOut: new Set(inputs.holdOut), committed: new Map(inputs.committed), approval: { ...inputs.approval } };
  return {
    async deployWorker(version: string, config: WorkerConfigV1): Promise<DeployResult> {
      if (deps.mode !== "apply") fail("mode");
      if (!sha.test(version)) fail("version");
      return new Deployment(deps, version, structuredClone(config)).run();
    },
  };
}
