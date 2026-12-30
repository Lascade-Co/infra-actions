// The monitoring module: plans agent installations after every droplet route and grant (only workers runs later), from read-only inventory.
// The agent gate: while MONITORING_AGENTS_ENABLED is not "true" (or a build has no agent transport), every
// agent change is a held report op and apply refuses any change op it is given. While it is open, the plan's
// change ops are the approved agent plan's own (MonitoringDeps.changes), and apply builds the applier for
// exactly those ops and runs it. Check and drift never build or call the applier.
import { monitoredMembers, type DesiredState } from "../core/desired.js";
import type { ApplyResult, ModulePlan, PlanOp, Provider, RunContext } from "../core/plan.js";
import { createAgentApplier, OVERTAKEN, UNNAMED_AGENT_OP, type AgentApplyDeps } from "./apply-agents.js";
import type { Remote } from "./installer.js";
import { PENDING_DUE, planAgents, RETIRE_CLOSING_OUT, RETIRE_DUE, RETIRED_NOTE, WITHDRAW_DUE, WITHDRAWN_NOTE, SWITCHED_DUE, type AgentAccess, type AgentGate, type AgentObserved, type Enrollment } from "./plan.js";
import type { MonitoringDelta } from "./preview.js";
import { StateBranchError } from "./state-branch.js";

/** What one inventory read returns. Only `inventory` and `access` feed the plan; the rest hold rows. */
export interface MonitoringInventory {
  inventory: ReadonlyMap<string, Enrollment>;
  access: ReadonlyMap<string, AgentAccess>;
  /** Further apply inputs found absent while reading (names only, never values): every agent row is held. */
  missing?: readonly string[];
  /** Per-node hold reasons (malformed state for that node, an unsupported setting): AgentObserved.holds. */
  holds?: ReadonlyMap<string, string>;
  /** Every service a node is enrolled in, when it is in more than one: AgentObserved.enrolledIn. */
  enrolledIn?: ReadonlyMap<string, readonly string[]>;
}

export interface MonitoringDeps {
  /**
   * Read-only controller inventory and installer-access state. Asked for the head's opted-in nodes
   * and the reviewed base-side agent nodes (so a plain opt-out is seen); it must also return every
   * cleanup tombstone the controller holds. Absent: nothing is read and agent nodes are reported
   * as unconfigured. Never a write, an SSH connection or a credential. A rejection holds every
   * agent row; it never fails the run.
   */
  inventory?: (nodes: readonly string[], desired: DesiredState) => Promise<MonitoringInventory>;
  /** Apply inputs known to be absent before anything is read (names only): every agent row is held. */
  missing?: readonly string[];
  /**
   * Offered only while MONITORING_AGENTS_ENABLED is "true" (read once per run): the approved agent plan of this run
   * over what the inventory read (AgentGate), read-only. Asked only when the transport is open and no row is held
   * as a whole. A rejection holds every agent row; it never fails the run.
   */
  changes?: (desired: DesiredState, read: MonitoringInventory) => Promise<AgentGate>;
  /**
   * The agent applier, offered in apply only and only while nothing is missing. Calling it may write (credential
   * records, the run's own Worker pass): apply calls it only for planned change ops, right before running them.
   */
  applier?: (run: ApplierRun) => Promise<BuiltApplier>;
  /** Whether the agent transport is open (default AGENT_TRANSPORT_AVAILABLE). Tests of a build without it set false. */
  transportAvailable?: boolean;
}

/** What the applier is built for: the engine's full, unfiltered desired state of this run and the module's planned ops. */
export interface ApplierRun {
  desired: DesiredState;
  ops: readonly PlanOp[];
}
/** The applier's dependencies and transport for one run (createAgentApplier(deps).applyAgents(ops, remote)). */
export interface BuiltApplier {
  deps: AgentApplyDeps;
  remote: Remote;
  /**
   * Set when this run may change nothing, with the reason (names and classes only, never a value). Then no Worker,
   * state or Access write and no SSH connection was made: deps yield no approved plan (applyAgents skips every op),
   * the Worker result is inert and the remote refuses every operation.
   */
  held?: string;
  /** Planned agent change ops (by node) the applier does not run, with why: their node's change differs at apply time,
   * or their service's cohort is held by such a node. Every other planned change op runs. */
  skip?: ReadonlyMap<string, string>;
  /** For the trigger ops (the applier-only work): which are still due over the applier's fresh reads (as
   * `${kind}:${key}`), why a planned one is held at apply time, and the journal as the run left it, read afresh. */
  triggers?: {
    due: ReadonlySet<string>;
    held: ReadonlyMap<string, string>;
    after(): Promise<{ pending: ReadonlySet<string>; switched?: ReadonlySet<string>; agents: ReadonlyMap<string, { tombstone?: boolean }>;
      /** Services whose journal still holds a committed receipt (a recorded retirement drops it). */
      committed?: ReadonlySet<string>;
      /** Services whose journal still holds a retirement mark (a recorded retirement or a verified withdrawal clears it). */
      retiring?: ReadonlySet<string>;
      /** Whether the live Worker runs this build's code, read back. Set when that was planned. */
      codeLive?: boolean }>;
  };
  /** The run's main Worker pass, which did the Worker work: each monitoring-worker trigger op is reported from it. */
  pass?: { outcome: string; reason?: string; services: ReadonlyMap<string, { state: string; reason?: string; failure?: string; waiting?: "open-incident" | { nodes: string[] } }>;
    /** Per pending service: "settled" (its landed activation was recorded) or why it was not. */
    notes?: ReadonlyMap<string, string>;
    /** Per service head publishes again over an unrecorded or stalled retirement: "withdrawn" (read back, its mark
     * cleared) or why not (then a landed one left it out of the pass). */
    withdrawals?: ReadonlyMap<string, string> };
}

/** Observed agent state plus the reason this run holds every row. Per-node holds are AgentObserved.holds:
 * planAgents keeps those nodes out of every Worker cohort and retirement. */
export interface MonitoringObserved extends AgentObserved {
  /** Every monitoring row is held with this reason. */
  held?: string;
}

/**
 * Whether monitoring is on in this run, on either side: a droplet or a Worker opted in, a reviewed base-side agent node,
 * or the fleet pin (so earlier cleanup and installer records keep being read). A legacy run reads nothing.
 */
export function monitoringRelevant(desired: DesiredState, review: readonly MonitoringDelta[] | undefined): boolean {
  return monitoredMembers(desired).length > 0 || !!desired.account.monitoring || !!review?.some((d) => d.oldPin !== undefined);
}

/**
 * Whether this build has the agent transport: the one source of truth for "transport closed". Open since PR 2 (Task 9)
 * shipped the transport: MONITORING_AGENTS_ENABLED is then the only switch. Were it false:
 * - the monitoring module's plan would hold every agent change and its apply refuse every op (AgentTransportDisabledError);
 * - the Cloudflare provider would hold every new installer grant attach (TRANSPORT_CLOSED_HOLD), whatever
 *   MONITORING_AGENTS_ENABLED says (createProductionInstallerDeps passes it as CloudflareInstallerDeps.transportAvailable);
 * - the applier's removal cleanup would never detach an installer grant (RemovalCleanupOptions.transportAvailable).
 * People and group Access changes never depend on it.
 */
export const AGENT_TRANSPORT_AVAILABLE: boolean = true;

export { TRANSPORT_CLOSED_HOLD } from "./plan.js";

/** Thrown by apply when it is given a change op with no transport or no applier (a check, a drift, or an apply with an input
 * missing, where the plan holds every agent row): never a silent success. */
export class AgentTransportDisabledError extends Error {
  constructor() {
    super("monitoring agent changes are disabled in this run: no agent transport or applier, nothing was installed");
    this.name = "AgentTransportDisabledError";
  }
}

/** The reason on every monitoring row while an apply input is missing. Names only, never values. */
export const notConfigured = (names: readonly string[]): string => `monitoring is not configured: ${[...new Set(names)].join(", ")}`;
/**
 * Every monitoring row while Monitoring state cannot be read or fails validation. Carries only a value-free
 * class: the state error's code (missing, malformed, conflict, readonly, unknown), or "unexpected error" for
 * anything else. Never a message, path or value.
 */
export const stateUnreadable = (cause: unknown): string =>
  `held: Monitoring state could not be read (${cause instanceof StateBranchError ? cause.code : "unexpected error"})`;

/** Every monitoring row while the approved agent plan could not be built. A value-free class only, as stateUnreadable. */
export const planUnavailable = (cause: unknown): string =>
  `held: the approved agent plan could not be built (${cause instanceof StateBranchError ? `Monitoring state ${cause.code}` : "unexpected error"})`;

/** Every monitoring row of an apply that was not given the dispatched infra commit (ctx.run absent). */
export const NO_APPROVED_RUN = "held: no approved run: apply was not given the dispatched infra commit";
/** The "base unknown" reason, by why an apply's approved run has no base. */
export const BASE_UNKNOWN = {
  none: "base unknown: the run was given no base checkout",
  unloadable: "base unknown: the base checkout failed to load",
} as const;

/** A held row is never a change: it keeps its before/after and says why it is held. A change op becomes a report too. */
function holdRows(plan: ModulePlan, observed: MonitoringObserved): ModulePlan {
  const why = observed.held;
  if (!why) return plan;
  const ops = plan.ops.map((op): PlanOp => {
    const { heldAction: _held, ...rest } = op;
    return { ...rest, action: "report", reason: why };
  });
  return { ...plan, ops };
}

/** A trigger op whose work an earlier run (or this one, before it) already did. */
export const NOT_DUE = "no longer due at apply time: nothing left to do";

/**
 * Reports each trigger op from what the run left, never from the absence of a failure: a Worker op is done only if the
 * Worker pass did not fail, refuse or stop short for its service and the journal has no pending activation for it; a
 * record op only if the journal, read back after the run, shows the change (forgotten, tombstone gone, tombstone set).
 */
async function reportTriggers(result: ApplyResult, triggers: readonly PlanOp[], built: BuiltApplier): Promise<ApplyResult> {
  if (!triggers.length) return result;
  const out: ApplyResult = { ...result, applied: [...result.applied], failed: [...result.failed], skipped: [...result.skipped] };
  const t = built.triggers;
  let after: Awaited<ReturnType<NonNullable<BuiltApplier["triggers"]>["after"]>> | undefined;
  try { after = await t?.after(); } catch { after = undefined; }
  // Why applyAgents did no journal work at all: its failure or skip that names no node.
  const runCause = result.failed.find((f) => f.op.key === UNNAMED_AGENT_OP)?.error ??
    result.skipped.find((x) => x.op.key === UNNAMED_AGENT_OP && x.reason !== "report only")?.reason;
  for (const op of triggers) {
    const key = `${op.kind}:${op.key}`;
    const held = t?.held.get(key);
    if (!t) out.skipped.push({ op, reason: "held: the applier did not report its trigger state" });
    else if (held) out.skipped.push({ op, reason: held });
    else if (!t.due.has(key)) out.skipped.push({ op, reason: NOT_DUE });
    else if (!after) out.failed.push({ op, error: "Monitoring state could not be read back after the run: the outcome is unknown" });
    else if (op.kind === "monitoring-worker" && op.reason.startsWith(RETIRE_DUE)) {
      // Done only on the Worker's readback of its retirement (the pass's note) and the journal's record of it, read back.
      const note = built.pass?.notes?.get(op.key);
      if (note === RETIRED_NOTE && after.committed && !after.committed.has(op.key) && !after.pending.has(op.key)) out.applied.push(op);
      else out.failed.push({ op, error: RETIRE_FAILED(note === RETIRED_NOTE ? "the journal does not show it recorded" : note ?? "the Worker pass did not retire it") });
    } else if (op.kind === "monitoring-worker" && op.reason.startsWith(WITHDRAW_DUE)) {
      // Done only on the Worker's readback of the withdrawal, the journal's mark read back gone, no activation of the
      // service left pending, and any Worker change of the same commit (named in the row) landed too.
      const note = built.pass?.withdrawals?.get(op.key);
      const change = op.reason.includes("; with it, ") ? workerOutcome(op.key, built.pass, after.pending, after.switched) : "done";
      const why = after.pending.has(op.key) ? `activation pending: still unresolved after this run; see the runbook's "If an agent rollout stops midway"`
        : note !== WITHDRAWN_NOTE ? note ?? "the Worker pass did not withdraw it"
        : !after.retiring || after.retiring.has(op.key) ? "the journal does not show it cleared"
        // Nothing to deploy (a revert: the serving slot is already head's) counts as landed.
        : change !== "done" && !("held" in change && change.held === NO_OP)
          ? `its Worker change did not land (${"error" in change ? change.error : change.held})` : undefined;
      if (why === undefined) out.applied.push(op);
      else out.failed.push({ op, error: WITHDRAW_FAILED(why) });
    } else if (op.kind === "monitoring-worker-code") {
      // Done only on the readback of the live version, whatever the pass did for the services.
      if (after.codeLive) out.applied.push(op);
      else out.failed.push({ op, error: built.pass?.reason === "stale-approval" ? OVERTAKEN
        : CODE_FAILED(built.pass?.reason ?? built.pass?.outcome ?? "no Worker pass") });
    } else if (op.kind === "monitoring-worker") {
      // A resume trigger is judged by the journal (its row settled, its switch adopted and settled); any other by what
      // the pass did for its service.
      const resumed = op.reason.startsWith(PENDING_DUE) || op.reason.startsWith(SWITCHED_DUE);
      const outcome = workerOutcome(op.key, built.pass, after.pending, after.switched, resumed);
      if (outcome === "done") out.applied.push(op);
      else if ("error" in outcome) out.failed.push({ op, error: outcome.error });
      else out.skipped.push({ op, reason: outcome.held });
    } else {
      const entry = after.agents.get(op.key);
      const work = (op.after as { record?: string } | null)?.record;
      const done = work === "forget" ? entry === undefined : work === "cancel" ? !!entry && !entry.tombstone : work === "opt-out" ? !!entry?.tombstone : false;
      const own = out.failed.findIndex((f) => f.op.key === op.key && f.op.kind === "agent-installation" && f.op.action === "report");
      const cleared = out.skipped.findIndex((x) => x.op.key === op.key && x.op.action === "report");
      if (done) {
        // forget shows as applyAgents' "marker cleared" note on its report row: this op replaces it.
        if (work === "forget" && cleared >= 0) out.skipped.splice(cleared, 1);
        out.applied.push(op);
      } else if (own >= 0) out.failed.splice(own, 1, { op, error: out.failed[own]!.error });
      else out.failed.push({ op, error: `not done in this run: ${runCause ?? "the agent run made no record change for it"}` });
    }
  }
  return out;
}

function workerOutcome(service: string, pass: BuiltApplier["pass"], pending: ReadonlySet<string>, switched?: ReadonlySet<string>,
  resumed = false): "done" | { held: string } | { error: string } {
  const rollout = pass?.services.get(service);
  const detail = pass?.notes?.get(service) ?? pass?.reason ?? rollout?.failure ?? rollout?.state ?? pass?.outcome ?? "no Worker pass";
  // The Worker's own reason first: it says what to do, where the generic text only names a runbook section.
  if (rollout?.waiting === "open-incident") return { error: OPEN_INCIDENT };
  if (pass?.reason === "stale-approval") return { error: OVERTAKEN };
  if (pending.has(service)) {
    return { error: `activation pending: still unresolved after this run (${detail}); see the runbook's "If an agent rollout stops midway"` };
  }
  if (switched?.has(service)) {
    return { error: `switch unresolved: an earlier run's cohort switch is still unjournaled after this run (${detail}); see the runbook's "If an agent rollout stops midway"` };
  }
  if (!pass) return { error: "the Worker pass did not run" };
  // Its landed activation was recorded in this run, on the Worker's readback and its members' evidence.
  if (pass.notes?.get(service) === "settled") return "done";
  if (pass.outcome === "failed") return { error: `the Worker pass failed (${pass.reason ?? "worker"})` };
  if (rollout?.state === "refused") {
    return rollout.reason === "held" ? { held: "held: the Worker pass held this service" } : { error: `the Worker refused this service (${rollout.reason ?? "refused"})` };
  }
  if (rollout?.state === "restored") return { error: RESTORED };
  if (rollout?.failure === "closing-out") return { error: RETIRE_FAILED(RETIRE_CLOSING_OUT) };
  if (rollout?.failure) {
    return { error: `the Worker refused this service's resent activation (${rollout.failure}): the row is cleared and the next apply plans the change again or resumes its switch` };
  }
  if (rollout?.state === "prepared") {
    const nodes = rollout.waiting?.nodes.join(", ");
    return { error: nodes ? `not live yet: no fresh heartbeat from ${nodes}, and the new settings need one. Check the agent there ` +
      "(systemctl status infra-agent), then run apply again. The previous settings stay active until then"
      : "not live yet: the Worker prepared the new settings but did not switch to them. Run apply again" };
  }
  if (rollout && !["unchanged", "activated"].includes(rollout.state)) return { error: `the Worker pass left this service ${rollout.state}` };
  if (pass.outcome === "refused") {
    const reasons = [...pass.services.values()].filter((r) => r.state === "refused").map((r) => r.reason ?? "refused");
    return reasons.length && reasons.every((r) => r === "held") ? { held: "held: the Worker pass held the deployment" }
      : { error: `the Worker pass refused the deployment (${[...new Set(reasons)].join(", ") || pass.reason || "refused"})` };
  }
  // Left out of the pass: its earlier retirement landed and could not be recorded.
  const unrecorded = pass.withdrawals?.get(service);
  if (!rollout && unrecorded !== undefined && unrecorded !== WITHDRAWN_NOTE) return { error: `not deployed: ${unrecorded}` };
  // Nothing deployed for the service: reported as such, never "applied".
  if (!resumed && (!rollout || rollout.state === "unchanged")) return { held: NO_OP };
  return "done";
}

/** The Worker's new code did not go live. The next apply finds that by itself. */
export const CODE_FAILED = (why: string): string => `the new Worker code is not live (${why}): the previous version still runs. Run apply again`;

/** An open incident moves to a live service's new settings. It holds them back only when they would never see it end:
 * a server, hostname, workload or check that it is about is no longer watched. */
export const OPEN_INCIDENT = "not live yet: this service has an open incident about something the new settings no longer watch " +
  "(a server, hostname, workload or check). Run apply again once the incident closes. The previous settings stay active until then";

/** A pending row whose activation never landed: the Worker serves the previous slot, so the pass cleared the row. */
export const RESTORED = "not deployed: the earlier run's activation never landed and the Worker serves the previous config; " +
  "the row is cleared: run apply again (see the runbook's \"Apply problems and their fixes\")";

/** A retirement row not done in this run, with why. The Worker's state is left as the run left it; the next apply resumes
 * or settles it from the Worker's own readback. */
/** A withdrawal row not done in this run, with why. The next apply plans it again from the journal's mark. */
export const WITHDRAW_FAILED = (why: string): string =>
  `not withdrawn: ${why}; the next apply withdraws it again from the journal's mark (see the runbook's "Retiring a service from the Worker")`;

export const RETIRE_FAILED = (why: string): string =>
  `not retired: ${why}; the next apply resumes or records it from the Worker's readback (see the runbook's "Retiring a service from the Worker")`;

/** A Worker trigger op whose pass had nothing to deploy for its service (it already serves the reviewed config). */
export const NO_OP = "no-op: the Worker pass had nothing to deploy for this service";

export function createMonitoringProvider(ctx: RunContext, deps: MonitoringDeps = {}): Provider<MonitoringObserved> {
  const transport = deps.transportAvailable ?? AGENT_TRANSPORT_AVAILABLE;
  /** The desired state of the last plan (diff): after a droplet re-plan, the new one. The applier is built for it. */
  let planned: DesiredState | undefined;
  return {
    module: "monitoring",
    async observe(desired: DesiredState): Promise<MonitoringObserved> {
      const review = ctx.monitoringReview?.();
      // ctx.run is read here, never at creation: the engine sets it after the modules are created.
      const why = ctx.run && !ctx.run.base && ctx.run.baseUnavailable ? BASE_UNKNOWN[ctx.run.baseUnavailable] : undefined;
      const base = { at: ctx.now().getTime(), ...(review ? { review } : {}), ...(why ? { baseUnknown: why } : {}) };
      // Droplets only: the inventory is of agents and installer grants, and a Worker has neither.
      const nodes = new Set(desired.droplets.filter((d) => d.monitoring).map((d) => d.name));
      for (const d of review ?? []) if (d.oldPin !== undefined) nodes.add(d.node);
      // A legacy run (no monitoring on either side and no fleet pin) reads nothing. With a fleet
      // pin the inventory is still read, so earlier cleanup tombstones keep being retried.
      if (!monitoringRelevant(desired, review)) return { ...base, access: new Map() };
      const missing = [...deps.missing ?? []];
      // An apply without its approved run holds every row, saying so (names only).
      const runHeld = ctx.mode === "apply" && !ctx.run ? [NO_APPROVED_RUN] : [];
      const held = (...more: string[]) => {
        const all = [...(missing.length ? [notConfigured(missing)] : []), ...runHeld, ...more];
        return all.length ? { held: all.join("; ") } : {};
      };
      if (!deps.inventory) return { ...base, access: new Map(), ...held() };
      let read: MonitoringInventory;
      try {
        read = await deps.inventory([...nodes].sort(), desired);
      } catch (cause) {
        // Never fail the observe stage (which would stop every other module's apply) over monitoring state.
        return { ...base, access: new Map(), ...held(stateUnreadable(cause)) };
      }
      missing.push(...read.missing ?? []);
      const holdAll = held();
      // The open gate: the approved agent plan, asked only when nothing holds every row (its reasons win).
      let gate: AgentGate | undefined;
      if (transport && deps.changes && !holdAll.held) gate = await deps.changes(desired, read).catch((cause: unknown) => ({ held: planUnavailable(cause) }));
      return { ...base, ...(transport ? {} : { transportClosed: true as const }), inventory: read.inventory, access: read.access, ...(read.holds?.size ? { holds: read.holds } : {}),
        ...(read.enrolledIn?.size ? { enrolledIn: read.enrolledIn } : {}), ...(gate ? { gate } : {}), ...holdAll };
    },
    diff: (desired, observed) => {
      planned = desired;
      return holdRows(planAgents(desired, observed), observed);
    },
    async apply(ops: PlanOp[]): Promise<ApplyResult> {
      if (!ops.length) return { module: "monitoring", applied: [], failed: [], skipped: [] };
      // Never a silent success: no transport or no applier (an input missing) refuses every change op.
      if (!transport || !deps.applier) throw new AgentTransportDisabledError();
      if (!planned) throw new Error("monitoring apply was called before its plan; nothing was installed");
      // Built here, for exactly these planned change ops, and only now: building it may write (credential records, the
      // run's own Worker pass). It re-derives the approved plan and holds everything unless the ops match it.
      const built = await deps.applier({ desired: planned, ops });
      if (built.held) return { module: "monitoring", applied: [], failed: [], skipped: ops.map((op) => ({ op, reason: built.held! })) };
      // A planned change the applier holds (its node diverged at apply time, or its service's cohort is held) is skipped
      // with why; applyAgents gets exactly the rest, which are the re-derived approved plan's own ops. Trigger ops (the
      // applier-only work: monitoring-worker, agent-record) never reach it: the run did their work; each is reported.
      const skip = built.skip ?? new Map<string, string>();
      const agent = ops.filter((op) => op.kind === "agent-installation");
      const triggers = ops.filter((op) => op.kind !== "agent-installation");
      const held = agent.filter((op) => skip.has(op.key)).map((op) => ({ op, reason: skip.get(op.key)! }));
      const result = await createAgentApplier(built.deps).applyAgents(agent.filter((op) => !skip.has(op.key)), built.remote);
      return await reportTriggers({ ...result, skipped: [...held, ...result.skipped] }, triggers, built);
    },
  };
}
