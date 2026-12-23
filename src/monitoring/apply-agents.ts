// Apply-only orchestration. No clients, secret handling, or hookup to the report-only provider.
import { canonicalJson, configHash, type ConfigHashInput } from "./canonical.js";
import { BATCH_MAX, HEARTBEAT_DEADLINE_MS, type Remote, type RemoteOperation, type RemotePayloads, type RemoteRelease, type RemoteStatus } from "./installer.js";
import type { ApplyResult, Json, PlanOp, RunMode } from "../core/plan.js";
import { RETAINED_DATA_NOTE, retainedOnly, type AgentAccess, type AgentIdentity, type AgentState, type CleanupStage, type Enrollment, type Heartbeat } from "./plan.js";
import type { AgentArch, ReleaseManifest } from "./types.js";
import { WorkerDeployError, type DeployResult } from "./worker-deploy.js";
// One allowance for a node clock ahead of the receiver's, shared with the Worker. Only the upper bound:
// a time before dispatch or preparation is never accepted.
import { MAX_CLOCK_SKEW_MS } from "./worker-contract.js";

interface AgentTransition {
  generation: number;
  candidate: AgentIdentity;
  startedAt: number;
}

export interface ApplyEnrollment extends Enrollment {
  /** "retained" is terminal: units and files are proven gone, credentials and the derived grant are revoked,
   * and only the node's recordings and state remain for a person to delete. No further SSH or cleanup. */
  cleanup?: CleanupStage;
  /** Durable marker: the proven removal kept recordings and state under the agent's data directory. Never
   * deleted by this tool; dropped when a reinstall over it commits, or forgotten once the trusted inventory
   * proves the instance gone or replaced (a snapshot of it may still hold the recordings). */
  retained?: boolean;
  /** A prior disable-only rollback acknowledged by the transport. */
  disabled?: boolean;
  /** Set only by a person's service reset (monitoring-clear-switch): the next install goes over whatever agent this
   * tool's own installation on the node runs, with new credentials. Dropped when that install commits. */
  reinstall?: boolean;
  /** Write ahead of dispatch. Surviving journals hold writes until the cohort is reconciled. */
  transition?: AgentTransition;
}

export type ApprovedAgentChange =
  | { kind: "deploy"; config: ConfigHashInput; pin: ReleaseManifest; arch: AgentArch }
  | { kind: "remove"; held?: boolean;
    /** The recorded instance is affirmatively gone (the agent went with the droplet): no SSH remove. */
    gone?: boolean };

export interface ApprovedAgentPlan {
  sha: string;
  oneUptimeObserve: boolean;
  /** A fresh, complete owned inventory independent of the caller's PlanOps, including tombstones. */
  inventory: ReadonlyMap<string, ApplyEnrollment>;
  /** All wanted agent nodes, including unchanged ones. Re-opting in cancels pending teardown. */
  wanted: ReadonlySet<string>;
  /** Independently resolved from the approved checkout and reviewed intent, never from report ops.
   * Removes require a reviewed opt-out or an existing tombstone. `held` records these without SSH. */
  changes: ReadonlyMap<string, ApprovedAgentChange>;
  /** Finished retained-data markers whose instance the trusted inventory proves gone or replaced (a snapshot
   * of it may still hold the recordings). Journal-only: no SSH, revocation or grant write. A replaced node
   * may also have a deploy change, which then installs fresh. */
  forget?: ReadonlySet<string>;
}

export interface FreshAgentAccess extends AgentAccess {
  /** Revision for the exact access snapshot; the scoped writer must reject a concurrent edit. */
  revision: string;
}

interface HeartbeatQuery {
  node: string;
  service: string;
  ready: AgentState;
  /** Exclusive lower bound; deadline is inclusive. UTC milliseconds. */
  after: number;
  deadline: number;
}

interface ActivationProof { bootId: string; switchedAt: number }

interface TransportEvidence {
  /** Authenticated no-op: the target pair was already present, not switched by this request. */
  unchanged?: true;
  /** UTC epoch ms of the actual switch that produced this reply's ready identity and boot. */
  switchedAt?: number;
  /** Verified digest of the installed binary behind this status result, not just its state record. */
  installedSha256?: string;
}

interface CohortCommit {
  service: string;
  generation: number;
  approvedSha: string;
  members: readonly { node: string; expected: AgentTransition; entry: ApplyEnrollment }[];
}

export interface AgentApplyDeps {
  mode: RunMode;
  approvedPlan(): Promise<ApprovedAgentPlan | undefined>;
  /** Fresh approval/guard, freeze and access reads; missing access is not a grant. */
  recheck(nodes: readonly string[]): Promise<{
    head: string;
    rolloutAllowed: boolean;
    frozen: ReadonlySet<string>;
    access: ReadonlyMap<string, FreshAgentAccess>;
  }>;
  now(): number;
  /** Set only for the supplied transport when it authenticates evidence bound to its result.
   * Decode that evidence, never manufacture timestamps or read digests from the request. */
  transportEvidence?(reply: RemoteStatus): TransportEvidence | undefined;
  /** Authenticated (not agent-supplied auth flag), exact node and service; returns by deadline. */
  heartbeat(query: HeartbeatQuery): Promise<(Heartbeat & { node: string; service: string }) | undefined>;
  worker: Pick<DeployResult, "services" | "prepared" | "restore"> & {
    activate(node: string, proof: ActivationProof): Promise<void>;
  };
  /** Durable, serialized apply inventory. Never best-effort. */
  inventory: {
    save(node: string, entry: ApplyEnrollment): Promise<void>;
    /** Compare every journal and commit all members in a single durable transaction. A definite
     * rejection leaves all journals intact. On an ambiguous outcome, independently reconcile the
     * Worker generation and transaction before attempting to resume or compensate. */
    commitCohort(commit: CohortCommit): Promise<"committed" | "not-committed" | "unknown">;
    clear(node: string): Promise<void>;
    /** Drop a finished retained-data marker (and its instance binding) whose instance the plan proved gone or
     * replaced. Refuses any other record. */
    forget?(node: string): Promise<void>;
  };
  cleanup: {
    /** Scoped, idempotent actions for this owned node. No service-wide retirement or retention writes. */
    quiesce(node: string, entry: ApplyEnrollment): Promise<void>;
    revokeNode(node: string, entry: ApplyEnrollment): Promise<void>;
    /** CAS against fresh policy and exact owned reference. `detach` must prove independent access
     * stays effective; throw on ambiguity. Never recreate access or write unrelated policies. */
    reconcileDerived(node: string, observed: FreshAgentAccess, operation: "detach" | "revoke"): Promise<void>;
  };
}

const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const BOOT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const KEYS = new Set(["module", "provider", "kind", "key", "droplet", "action", "before", "after", "reason"]);
const REFUSED = "not an explicit change in the approved agent plan";
const PENDING = "pending: rollout stopped before this node";
const ACTIVATION_PENDING = "Worker service activation is pending; reconcile before changing the cohort";
const COMMIT_UNKNOWN = "cohort commit is unknown; reconcile the durable transaction before changing the service";
const REMOTE_UNCHANGED = "transport reported unchanged; reconcile the service before changing the cohort";
const RETAINED = RETAINED_DATA_NOTE;
/** The applier's note when a retained-data marker is forgotten. Shown in reports (src/output/common.ts). */
export const RETAINED_MARKER_CLEARED =
  "retained-data marker cleared: the node's instance is gone or replaced; a snapshot of it, or a droplet built from one, may still hold its recordings";
const FORGOTTEN = RETAINED_MARKER_CLEARED;
/** The transport's proof that units and files are gone and only recordings and state remain. */
const retentionPending = (reply: RemoteStatus) => "retention" in reply && reply.retention === "pending-manual" &&
  !reply.ok && !reply.current && !reply.previous;
/** A newer merge moved the approved commit while this run worked. Its own apply does what is left. */
export const OVERTAKEN = "stopped: another pull request was merged while this apply ran, so its plan is out of date. " +
  "The apply of that merge does the rest: nothing to do unless that one fails too";
const activationPending = (state: string | undefined) => state === "activation-pending";

class Stop extends Error {}
/**
 * A cleanup step's own failure (the production removalCleanup): a fixed, value-free cause. The applier reports it as
 * it is ("cleanup pending: <cause>"), never as the generic cleanup fallback, so the failure keeps its class.
 */
export class CleanupError extends Stop {
  constructor(cause: string) {
    super(`cleanup pending: ${cause}`);
    this.name = "CleanupError";
  }
}
const requireCondition: (ok: unknown, reason: string) => asserts ok = (ok, reason) => {
  if (!ok) throw new Stop(reason);
};
/** A Stop's own text, or the fallback with the Worker deployer's fixed code; any other error's text never leaves here. */
const reason = (error: unknown, fallback: string) => error instanceof Stop ? error.message :
  error instanceof WorkerDeployError ? `${fallback} (monitoring Worker: ${error.code})` : fallback;
const identity = ({ version, configHash }: AgentIdentity) => ({ version, configHash });
const same = (a: AgentIdentity | undefined, b: AgentIdentity | undefined) =>
  !!a && !!b && a.version === b.version && a.configHash === b.configHash;
const active = (state: AgentState | undefined, id: AgentIdentity | undefined): state is AgentState =>
  state?.active === true && same(state, id) && BOOT.test(state.bootId);
const readiness = (state: AgentState): AgentState => ({ ...identity(state), active: true, bootId: state.bootId });
const remoteCode = (reply: RemoteStatus) => {
  switch (reply.code) {
    case "host-key": case "not-ready": case "timeout": case "unverified": case "not-owned": return reply.code;
    default: return "failed";
  }
};
/** The key of applyAgents' report row for a failure or skip that names no node. */
export const UNNAMED_AGENT_OP = "unverified-agent-operation";
const report = (node = UNNAMED_AGENT_OP): PlanOp => ({ module: "monitoring", provider: "monitoring",
  kind: "agent-installation", key: node, action: "report", before: null, after: null, reason: "agent operation not performed" });
const opFor = (node: string, action: PlanOp["action"], before: Json, after: Json): PlanOp => ({ ...report(node),
  droplet: node, action, before, after, reason: "approved agent change" });

interface Deploy {
  kind: "deploy";
  node: string;
  service: string;
  op: PlanOp;
  step: "install" | "upgrade" | "reload";
  payload: RemoteRelease;
  credentialGeneration: number;
}
interface Remove { kind: "remove"; node: string; op: PlanOp; gone: boolean }
type Work = Deploy | Remove;
interface Attempt { work: Deploy; previous: ApplyEnrollment | undefined; transition: AgentTransition; reply?: RemoteStatus;
  proof?: { ready: AgentState; heartbeat: Heartbeat; switchedAt: number } }
interface Cohort { nodes: Deploy[]; attempts: Attempt[]; generation: number; commit: "pending" | "activation-pending" | "remote-unchanged" | "unknown" | "committed" }

function deployment(node: string, change: Extract<ApprovedAgentChange, { kind: "deploy" }>, old?: ApplyEnrollment): Deploy {
  const { arch, pin, config: { v, version, mode, service, credentialGeneration, workloads, settings } } = change;
  requireCondition(change.config.node === node && HOSTNAME.test(service) && (mode === "shadow" || mode === "live"), REFUSED);
  requireCondition(!old || (old.managed && !old.unknown && !old.transition && old.service === service), "agent ownership, service move or recovery is unresolved");
  requireCondition(typeof version === "string" && version.length <= 32 && VERSION.test(version) && pin.version === version &&
    (arch === "linux-amd64" || arch === "linux-arm64") && Object.hasOwn(pin.sha256, arch), "agent release pin or architecture is unverified");
  const sha256 = pin.sha256[arch];
  requireCondition(typeof sha256 === "string" && DIGEST.test(sha256), "agent release digest is unverified");
  const input = { v, version, mode, service, node, credentialGeneration, workloads, settings };
  const hash = configHash(input);
  const payload = { version, configHash: hash, arch, sha256, config: canonicalJson(input) };
  requireCondition(!same(old?.deployed, payload), REFUSED);
  const step = !old?.deployed ? "install" : old.deployed.version === version ? "reload" : "upgrade";
  const op = opFor(node, step === "install" ? "create" : "update", old?.deployed ? identity(old.deployed) : null,
    { version, configHash: hash, service, step: step === "reload" ? "config" : step });
  return { kind: "deploy", node, service, op, step, payload, credentialGeneration };
}

function matches(op: PlanOp, expected: PlanOp): boolean {
  return Object.keys(op).every((key) => KEYS.has(key)) && op.kind === expected.kind && op.provider === expected.provider &&
    op.module === expected.module && op.key === expected.key && (op.droplet === undefined || op.droplet === expected.droplet) &&
    op.action === expected.action && canonicalJson(op.before) === canonicalJson(expected.before) && canonicalJson(op.after) === canonicalJson(expected.after);
}

export function createAgentApplier(deps: AgentApplyDeps) {
  async function applyAgents(ops: readonly PlanOp[], remote: Remote): Promise<ApplyResult> {
    const result: ApplyResult = { module: "monitoring", applied: [], failed: [], skipped: [] };
    const fail = (op: PlanOp, error: string) => {
      const prior = result.failed.find((f) => f.op === op);
      if (prior) prior.error += `; ${error}`;
      else result.failed.push({ op, error });
    };
    const skipInput = (why: string) => {
      for (const _ of ops) result.skipped.push({ op: report(), reason: why });
      return result;
    };
    if (deps.mode !== "apply") return skipInput("check and drift never operate agents");
    let approved: ApprovedAgentPlan | undefined;
    try { approved = await deps.approvedPlan(); } catch { /* fail closed */ }
    if (!approved || !SHA.test(approved.sha)) return skipInput("approved agent plan unavailable");
    if (approved.oneUptimeObserve !== false) return skipInput("agent rollout is held in observe mode");
    const sha = approved.sha;
    const queue: Work[] = [];
    const expected = new Map<string, Work>();
    const cohorts = new Map<string, Cohort>();
    const inventory = new Map(approved.inventory);
    const removals = new Set<string>();
    const forget = [...approved.forget ?? []], forgetting = new Set(forget);
    // Match the entire explicit plan before touching anything. Never authorize by a report's
    // heldAction, reason, target, config, ownership, or tombstone bit.
    try {
      for (const [node, change] of approved.changes) {
        requireCondition(HOSTNAME.test(node), REFUSED);
        // A marker being forgotten is no prior installation: its replacement installs fresh, in any service.
        const old = forgetting.has(node) ? undefined : inventory.get(node);
        if (change.kind === "remove") {
          requireCondition(!approved.wanted.has(node) && old?.managed && HOSTNAME.test(old.service), REFUSED);
          removals.add(node);
          if (change.held) continue;
          requireCondition(!old.unknown && !old.transition, "agent recovery is unresolved");
          expected.set(node, { kind: "remove", node, gone: change.gone === true, op: opFor(node, "delete",
            { service: old.service, ...(old.deployed ? identity(old.deployed) : {}) }, null) });
        } else {
          requireCondition(change.kind === "deploy" && approved.wanted.has(node), REFUSED);
          expected.set(node, deployment(node, change, old));
        }
      }
      const seen = new Set<string>();
      for (const op of ops) {
        if (op.action === "report") {
          result.skipped.push({ op: report(removals.has(op.key) ? op.key : undefined), reason: "report only" });
          continue;
        }
        const work = expected.get(op.key);
        requireCondition(work && !seen.has(work.node) && matches(op, work.op), REFUSED);
        seen.add(work.node);
        queue.push(work);
      }
      requireCondition(seen.size === expected.size, REFUSED);
      for (const node of forget) {
        requireCondition(HOSTNAME.test(node) && retainedOnly(inventory.get(node)) && !removals.has(node), REFUSED);
        requireCondition(typeof deps.inventory.forget === "function", "retained-data marker cleanup is unavailable");
      }
      for (const work of queue) {
        if (work.kind !== "deploy") continue;
        requireCondition(typeof deps.transportEvidence === "function", "trusted transport evidence is unavailable");
        requireCondition(typeof deps.inventory.commitCohort === "function", "atomic cohort inventory is unavailable");
        const cohort = cohorts.get(work.service) ?? { nodes: [], attempts: [], generation: 0, commit: "pending" };
        cohort.nodes.push(work);
        cohorts.set(work.service, cohort);
      }
      for (const [service, cohort] of cohorts) {
        const r = deps.worker.services.get(service), selected = new Set(cohort.nodes.map((n) => n.node));
        requireCondition(r?.service === service && r.state === "prepared" && Number.isSafeInteger(r.generation) && r.generation > 0 && !r.heldOut.length &&
          r.cohort.length === selected.size && new Set(r.cohort).size === selected.size && r.cohort.every((n) => selected.has(n)),
          "the prepared service cohort does not match the approved agent plan");
        cohort.generation = r.generation;
      }
    } catch (error) {
      result.failed.push({ op: report(), error: reason(error, REFUSED) });
      return result;
    }

    const save = async (node: string, entry: ApplyEnrollment) => {
      await deps.inventory.save(node, entry);
      inventory.set(node, entry);
    };
    const check = async (nodes: readonly string[], forward = true) => {
      const snapshot = await deps.recheck(nodes);
      if (forward) {
        requireCondition(snapshot.rolloutAllowed === true, "agent rollout guard is closed");
        requireCondition(snapshot.head === sha, OVERTAKEN);
      }
      return snapshot;
    };
    /** needsRoute "known": a removal step that needs known access but no SSH route and goes ahead after an emergency
     * revocation: the counter bump and Worker cut-off, every step of a removal whose instance is gone, and the steps
     * after the SSH remove. Only the SSH remove of a present instance needs a person after a revocation. */
    function accessFor(snapshot: Awaited<ReturnType<typeof check>>, node: string, needsRoute: boolean | "known", cutOffDone = false) {
      const a = snapshot.access.get(node);
      requireCondition(!snapshot.frozen.has(node), "pending: node is frozen");
      if (needsRoute === "known") {
        requireCondition(a && a.revision && (!a.block || a.block === "revoked"), "pending: fresh installer access unavailable");
        return a;
      }
      requireCondition(a?.block !== "revoked", `cleanup manual: installer access was explicitly revoked; ${cutOffDone ? "its token is revoked and the Worker no longer accepts it; " : ""}a person must uninstall the agent by hand, then remove the node's opt-in and delete the droplet or restore its access`);
      requireCondition(!(cutOffDone && needsRoute && a?.revision && !a.block && !a.derived && !a.independent),
        "cleanup pending: no SSH route to the node; its token is revoked and the Worker no longer accepts it; a person must restore its SSH access or delete the droplet");
      requireCondition(a && a.revision && !a.block && (!needsRoute || a.derived || a.independent), "pending: fresh installer access unavailable");
      return a;
    }
    const fresh = async (node: string, needsRoute: boolean | "known" = true, forward = true, cutOffDone = false) =>
      accessFor(await check([node], forward), node, needsRoute, cutOffDone);
    const invoke = async <O extends RemoteOperation>(node: string, op: O, payload: RemotePayloads[O]): Promise<RemoteStatus> => {
      try { return await remote.run(node, op, payload); } catch { return { ok: false, code: "failed" }; }
    };
    const prove = async (node: string, service: string, state: AgentState, after: number) => {
      const deadline = after + HEARTBEAT_DEADLINE_MS;
      requireCondition(deps.now() <= deadline, "authenticated heartbeat deadline elapsed");
      const hb = await deps.heartbeat({ node, service, ready: readiness(state), after, deadline });
      const now = deps.now();
      requireCondition(hb && hb.authenticated === true && hb.node === node && hb.service === service &&
        same(hb, state) && hb.bootId === state.bootId && Number.isSafeInteger(hb.at) && hb.at > after && hb.at <= now + MAX_CLOCK_SKEW_MS && now <= deadline,
      "no fresh authenticated heartbeat for the ready pair and boot");
      return { ready: readiness(state), heartbeat: { ...identity(hb), bootId: hb.bootId, at: hb.at, authenticated: true } };
    };
    const baseEntry = (a: Attempt): ApplyEnrollment => a.previous ?? {
      managed: true, service: a.work.service, credentialGeneration: a.work.credentialGeneration,
    };

    async function deploy(work: Deploy) {
      const { node, service, step, payload } = work;
      const cohort = cohorts.get(service)!;
      requireCondition(deps.worker.prepared(node), "the service generation is not prepared");
      await fresh(node);
      const previous = inventory.get(node);
      const baseline = await invoke(node, "status", {});
      const old = previous?.deployed;
      requireCondition(baseline.code !== "timeout", "pending: SSH readiness was not confirmed (timeout)");
      // A first install may go over retained recordings only for a node whose durable marker says so, and over an
      // agent this tool installed (any pair, ready or not) only after a person reset the service.
      requireCondition(old ? baseline.ok && active(baseline.current, old) :
        previous?.reinstall === true ? baseline.ok || baseline.code === "not-ready" || retentionPending(baseline) :
        !baseline.current && !baseline.previous && (baseline.ok || (previous?.disabled && baseline.code === "not-ready") ||
          (previous?.retained === true && retentionPending(baseline))),
      `remote baseline does not match approved inventory (${remoteCode(baseline)})`);
      if (step === "reload") {
        requireCondition(deps.transportEvidence!(baseline)?.installedSha256 === payload.sha256,
          "installed binary does not match the approved digest");
      }
      const transition = { generation: cohort.generation, candidate: identity(payload), startedAt: deps.now() };
      const attempt: Attempt = { work, previous, transition };
      await save(node, { ...baseEntry(attempt), transition });
      cohort.attempts.push(attempt);
      await fresh(node);
      requireCondition(deps.worker.prepared(node) && deps.worker.services.get(service)?.generation === cohort.generation,
        "the service generation is no longer prepared");
      const dispatchedAt = deps.now();
      const reply = attempt.reply = step === "reload" ? await invoke(node, step, { ...identity(payload), config: payload.config }) :
        await invoke(node, step, payload);
      const evidence = deps.transportEvidence!(reply);
      if (evidence?.unchanged === true) {
        // A matching pair is not evidence that this apply switched it. Its prior pair and Worker
        // state may belong to another actor. Keep all attempted cohort journals for reconciliation.
        cohort.commit = "remote-unchanged";
        throw new Stop(REMOTE_UNCHANGED);
      }
      requireCondition(reply.ok && active(reply.current, payload), `agent ${step} did not confirm readiness (${remoteCode(reply)})`);
      const switchedAt = evidence?.switchedAt;
      requireCondition(typeof switchedAt === "number" && Number.isSafeInteger(switchedAt) && switchedAt >= dispatchedAt && switchedAt <= deps.now() + MAX_CLOCK_SKEW_MS,
        "trusted switch timestamp is unavailable or outside the operation window");
      attempt.proof = { ...await prove(node, service, reply.current, switchedAt), switchedAt };
      if (cohort.attempts.length !== cohort.nodes.length) return;
      const members = cohort.nodes.map((n) => n.node);
      const checkCohort = async () => {
        const snapshot = await check(members);
        for (const member of members) accessFor(snapshot, member, true);
      };
      const holdActivation = () => {
        cohort.commit = "activation-pending";
        throw new Stop(ACTIVATION_PENDING);
      };
      for (const done of cohort.attempts) {
        await checkCohort();
        const { ready, switchedAt } = done.proof!;
        try {
          await deps.worker.activate(done.work.node, { bootId: ready.bootId, switchedAt });
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "activation-pending") holdActivation();
          throw error;
        }
        if (activationPending(deps.worker.services.get(service)?.state)) holdActivation();
      }
      const serving = deps.worker.services.get(service);
      requireCondition(serving?.state === "activated" && serving.generation === cohort.generation, "the service cohort did not activate");
      // The adapter checks immediately before its own write. Recheck before committing the fleet
      // journal too: a head/access change in the activation call requires compensation.
      await checkCohort();
      const transaction: CohortCommit = { service, generation: cohort.generation, approvedSha: sha,
        members: cohort.attempts.map((done) => ({ node: done.work.node, expected: done.transition,
          entry: { managed: true, service, credentialGeneration: done.work.credentialGeneration,
            deployed: identity(done.work.payload), ready: done.proof!.ready, heartbeat: done.proof!.heartbeat } })),
      };
      // An acknowledgement can be lost after the transaction commits. Keep the Worker on the
      // candidate unless the store definitively reports that none of the cohort was committed.
      cohort.commit = "unknown";
      const outcome = await deps.inventory.commitCohort(transaction).catch(() => "unknown" as const);
      if (outcome === "not-committed") cohort.commit = "pending";
      requireCondition(outcome === "committed", outcome === "not-committed" ? "atomic cohort commit was rejected" : COMMIT_UNKNOWN);
      cohort.commit = "committed";
      for (const { node, entry } of transaction.members) inventory.set(node, entry);
      result.applied.push(...cohort.nodes.map((n) => n.op));
    }

    async function recover(attempt: Attempt, cause: string) {
      const { work: { node, payload, service, op }, reply } = attempt;
      const previous = baseEntry(attempt), old = previous.deployed;
      let outcome: string;
      try {
        // These typed refusals happen before the remote adapter switches any pair.
        if (!reply || (!reply.ok && ["host-key", "unverified", "not-owned"].includes(remoteCode(reply)))) {
          await save(node, previous);
          return `${cause}; no remote switch`;
        }
        await fresh(node, true, false);
        let after = deps.now(), status = await invoke(node, "status", {});
        if (old && active(status.current, old) && status.ok) {
          // Not-ready can already mean restored. Timeout can mean the switch never happened.
          outcome = "prior pair verified without another rollback";
        } else if (!old && !status.current && !status.previous && (status.ok || (previous.retained === true && retentionPending(status)))) {
          await save(node, previous);
          return `${cause}; no agent now present`;
        } else {
          const candidate = status.ok && active(status.current, payload);
          const canRestore = old && same(status.previous, old) && (candidate ||
            (!status.current && !status.ok && status.code === "not-ready"));
          const canDisable = !old && candidate && !status.previous;
          requireCondition(canRestore || canDisable, "remote state is unknown; no blind rollback");
          await fresh(node, true, false);
          after = deps.now();
          const rollback = await invoke(node, "rollback", {});
          if (canDisable) {
            requireCondition(rollback.ok && !rollback.current && !rollback.previous, "disable not confirmed");
            await save(node, { ...previous, disabled: true });
            return `${cause}; first install disabled (data retained)`;
          }
          // A lost rollback response can still leave the previous pair running. Verify, never repeat.
          await fresh(node, true, false);
          status = await invoke(node, "status", {});
          outcome = "rolled back; prior pair verified";
        }
        requireCondition(status.ok && active(status.current, old), "prior pair is not ready");
        const proof = await prove(node, previous.service || service, status.current, after);
        await save(node, { ...previous, ...proof });
        return `${cause}; ${outcome}`;
      } catch {
        const { deployed: _deployed, ready: _ready, heartbeat: _heartbeat, ...rest } = previous;
        try { await save(node, { ...rest, unknown: true, transition: attempt.transition }); }
        catch { fail(op, "agent recovery inventory could not be saved"); }
        return `${cause}; recovery unknown, manual reconciliation required`;
      }
    }

    async function remove(work: Remove) {
      const { node, gone } = work;
      let entry = inventory.get(node)!;
      if (!entry.cleanup) {
        await fresh(node, "known");
        entry = { ...entry, cleanup: "quiescing" };
        await save(node, entry);
      }
      if (entry.cleanup === "quiescing") {
        await fresh(node, "known");
        await deps.cleanup.quiesce(node, entry);
        entry = { ...entry, cleanup: "quiesced" };
        await save(node, entry);
      }
      if (entry.cleanup === "quiesced") {
        // From here the agent is gone or going: a person's reinstall marker has nothing left to install over.
        const { deployed: _pair, ready: _state, heartbeat: _hb, disabled: _disabled, reinstall: _reinstall, ...rest } = entry;
        if (gone) {
          // The instance is affirmatively gone, and the agent with it (its recordings too): nothing to remove over SSH.
          await fresh(node, "known", true, true);
          entry = { ...rest, cleanup: "removed" };
        } else {
          await fresh(node, true, true, true);
          const reply = await invoke(node, "remove", {});
          // Revoke, keep data: retention-pending proves the units and files are gone. Continue the cleanup,
          // but record that recordings remain; this tool never deletes them.
          const retained = retentionPending(reply);
          requireCondition(retained || (reply.ok && !reply.current && !reply.previous), `cleanup pending: remote remove not confirmed (${remoteCode(reply)})`);
          entry = { ...rest, cleanup: "removed", ...(retained ? { retained: true } : {}) };
        }
        await save(node, entry);
      }
      if (entry.cleanup === "removed") {
        await fresh(node, "known", true, true);
        await deps.cleanup.revokeNode(node, entry);
        entry = { ...entry, cleanup: "node-revoked" };
        await save(node, entry);
      }
      const access = await fresh(node, "known", true, true);
      if (access.derived) await deps.cleanup.reconcileDerived(node, access, access.independent ? "detach" : "revoke");
      if (entry.retained) {
        // Keep the marker instead of clearing: later applies skip the node, and a person is told once here.
        await save(node, { ...entry, cleanup: "retained" });
        result.applied.push(work.op);
        result.skipped.push({ op: report(node), reason: RETAINED });
        return;
      }
      await deps.inventory.clear(node);
      result.applied.push(work.op);
    }

    const open = new Set(queue);
    let failure: { work: Work; error: string } | undefined;
    let stopped: string | undefined;
    let admitted = false;
    let canceling: string | undefined;
    try {
      await check([]);
      // Journal-only: a gone or replaced instance needs no access, only the approval and freeze rechecks.
      for (const node of forget) {
        const snapshot = await check([node]);
        requireCondition(!snapshot.frozen.has(node), "pending: node is frozen");
        await deps.inventory.forget!(node);
        inventory.delete(node);
        result.skipped.push({ op: report(node), reason: FORGOTTEN });
      }
      // Persist independent opt-outs before a denied re-enrollment can stop this reconciliation.
      for (const node of removals) {
        const e = inventory.get(node)!;
        // A reinstall marker stays: if head opts the node in again, the cancel keeps it and the install goes over the agent.
        if (!e.tombstone) await save(node, { ...e, tombstone: true });
      }
      for (const node of approved.wanted) {
        const e = inventory.get(node);
        const possiblyQuiesced = e?.cleanup === "quiesced" || e?.cleanup === "quiescing";
        const needsReconciliation = possiblyQuiesced && !expected.has(node);
        if (!e || (!e.tombstone && !needsReconciliation)) continue;
        canceling = node;
        // Re-enrollment can be inventory-only. Recheck this node before saving, and do not
        // admit remote work or Worker compensation if the cancellation guard is refused.
        await fresh(node);
        if (needsReconciliation) {
          // A lost quiesce acknowledgement or failed checkpoint can still leave the Worker
          // ignoring this node. Cancel teardown, but hold until coverage is reconciled.
          const { tombstone: _tombstone, cleanup: _cleanup, ...next } = e;
          await save(node, { ...next, unknown: true });
          fail(report(node), "re-opted-in quiesced node needs service reconciliation");
        } else {
          const { tombstone: _tombstone, cleanup, ...next } = e;
          // For an approved replacement, keep uncertain quiesce state until cohort commit.
          await save(node, possiblyQuiesced ? { ...next, cleanup } : next);
        }
        canceling = undefined;
      }
      admitted = true;
      // Ordered canary then bounded batches. Removals run after deploy work.
      // A service's servers go back to back: its new settings are live only once all of them switched, and an unrelated
      // server in between only makes that take longer.
      const deploys = queue.filter((w) => w.kind === "deploy");
      const ordered = [...[...new Set(deploys.map((w) => w.service))].flatMap((service) => deploys.filter((w) => w.service === service)),
        ...queue.filter((w) => w.kind === "remove")];
      for (let pos = 0; pos < ordered.length;) {
        const batch = ordered.slice(pos, pos + (pos === 0 ? 1 : BATCH_MAX));
        pos += batch.length;
        const snapshot = await check(batch.map((w) => w.node));
        for (const work of batch) {
          try {
            const stage = inventory.get(work.node)?.cleanup;
            // Only the SSH remove of a present instance (stage "quiesced") needs the route.
            const needsRoute = work.kind === "deploy" ? true : stage === "quiesced" && !work.gone ? true : "known" as const;
            accessFor(snapshot, work.node, needsRoute, work.kind === "remove" && stage !== undefined && stage !== "quiescing");
            if (work.kind === "deploy") await deploy(work); else await remove(work);
            open.delete(work);
          } catch (error) {
            failure = { work, error: reason(error, work.kind === "remove" ? "cleanup pending: checkpoint or scoped cleanup failed" : "agent apply dependency failed") };
            open.delete(work);
            break;
          }
        }
        if (failure) break;
      }
    } catch (error) {
      stopped = reason(error, canceling ? "tombstone cancellation recheck or inventory write failed" : "agent approval recheck or inventory write failed");
      result.failed.push({ op: report(canceling), error: stopped });
    }

    // Service commit is all-or-nothing. Withdraw prepared candidates before recovering the
    // old pairs so their credentials can authenticate. Previously committed services are untouched.
    let accounted = false;
    for (const [service, cohort] of cohorts) {
      if (!admitted || cohort.commit === "committed") continue;
      const remoteUnchanged = cohort.commit === "remote-unchanged";
      const activationUncertain = cohort.commit === "activation-pending" || activationPending(deps.worker.services.get(service)?.state);
      if (remoteUnchanged || activationUncertain || cohort.commit === "unknown") {
        // Do not compensate a cohort with uncertain ownership, an unresolved Worker write or an
        // unresolved inventory commit. Retained journals fence retries until reconciliation.
        const affected = remoteUnchanged ? cohort.attempts.map((attempt) => attempt.work) : cohort.nodes;
        for (const work of affected) {
          fail(work.op, remoteUnchanged ? REMOTE_UNCHANGED : activationUncertain ? ACTIVATION_PENDING : COMMIT_UNKNOWN);
          open.delete(work);
          if (failure?.work === work) accounted = true;
        }
        continue;
      }
      const representative = cohort.nodes[0]!;
      try {
        const serving = deps.worker.services.get(service);
        if (serving?.state === "prepared" || serving?.state === "activated") {
          requireCondition(serving.generation === cohort.generation, "Worker generation changed during recovery");
          await deps.worker.restore(representative.node);
        }
        const restored = deps.worker.services.get(service);
        requireCondition(restored?.state === "restored" && restored.generation === cohort.generation,
          "Worker service restore could not be verified");
      } catch {
        // Restoring a host now could strand it with credentials the still-serving Worker
        // rejects. Do not probe or mutate these hosts; preserve every journal for reconciliation.
        const affected = cohort.attempts.length ? cohort.attempts.map((attempt) => attempt.work) : [representative];
        for (const work of affected) {
          const why = "Worker service restore could not be verified; host recovery held";
          if (failure?.work === work) {
            fail(work.op, `${failure.error}; ${why}`);
            accounted = true;
          } else {
            fail(work.op, why);
          }
          open.delete(work);
        }
        continue;
      }
      for (const attempt of [...cohort.attempts].reverse()) {
        const cause = failure?.work === attempt.work ? failure.error : "service cohort did not commit";
        const error = await recover(attempt, cause);
        fail(attempt.work.op, error);
        if (failure?.work === attempt.work) accounted = true;
      }
    }
    if (failure && !accounted) fail(failure.work.op, failure.error);
    for (const work of open) result.skipped.push({ op: work.op, reason: stopped ? `pending: ${stopped}` : PENDING });
    return result;
  }
  return { applyAgents };
}
