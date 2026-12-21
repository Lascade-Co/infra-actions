// The monitoring module: plans agent installations last in the registry, from read-only inventory.
// Fail closed: this build has no agent transport. Every agent change is a held report op, and
// apply refuses any change op it is given. Nothing in account.yaml or the environment enables it.
import type { DesiredState } from "../core/desired.js";
import type { ApplyResult, ModulePlan, PlanOp, Provider, RunContext } from "../core/plan.js";
import { planAgents, type AgentAccess, type AgentObserved, type Enrollment } from "./plan.js";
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
}

/** Observed agent state plus the reason this run holds every row. Per-node holds are AgentObserved.holds:
 * planAgents keeps those nodes out of every Worker cohort and retirement. */
export interface MonitoringObserved extends AgentObserved {
  /** Every monitoring row is held with this reason. */
  held?: string;
}

export class AgentTransportDisabledError extends Error {
  constructor() {
    super("monitoring agent changes are disabled in this build: no agent transport exists, nothing was installed");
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

/** A held row is never a change: it keeps its before/after and says why it is held. */
function holdRows(plan: ModulePlan, observed: MonitoringObserved): ModulePlan {
  const why = observed.held;
  if (!why) return plan;
  const ops = plan.ops.map((op): PlanOp => {
    const { heldAction: _held, ...rest } = op;
    return { ...rest, action: "report", reason: why };
  });
  return { ...plan, ops };
}

export function createMonitoringProvider(ctx: RunContext, deps: MonitoringDeps = {}): Provider<MonitoringObserved> {
  return {
    module: "monitoring",
    async observe(desired: DesiredState): Promise<MonitoringObserved> {
      const review = ctx.monitoringReview?.();
      const base = { at: ctx.now().getTime(), ...(review ? { review } : {}) };
      const nodes = new Set(desired.droplets.filter((d) => d.monitoring).map((d) => d.name));
      for (const d of review ?? []) if (d.oldPin !== undefined) nodes.add(d.node);
      // A legacy run (no monitoring on either side and no fleet pin) reads nothing. With a fleet
      // pin the inventory is still read, so earlier cleanup tombstones keep being retried.
      if (!nodes.size && !desired.account.monitoring) return { ...base, access: new Map() };
      const missing = [...deps.missing ?? []];
      const unconfigured = () => (missing.length ? { held: notConfigured(missing) } : {});
      if (!deps.inventory) return { ...base, access: new Map(), ...unconfigured() };
      let read: MonitoringInventory;
      try {
        read = await deps.inventory([...nodes].sort(), desired);
      } catch (cause) {
        // Never fail the observe stage (which would stop every other module's apply) over monitoring state.
        const unreadable = stateUnreadable(cause);
        return { ...base, access: new Map(), held: missing.length ? `${notConfigured(missing)}; ${unreadable}` : unreadable };
      }
      missing.push(...read.missing ?? []);
      return { ...base, inventory: read.inventory, access: read.access, ...(read.holds?.size ? { holds: read.holds } : {}),
        ...(read.enrolledIn?.size ? { enrolledIn: read.enrolledIn } : {}), ...unconfigured() };
    },
    diff: (desired, observed) => holdRows(planAgents(desired, observed), observed),
    async apply(ops: PlanOp[]): Promise<ApplyResult> {
      if (ops.length) throw new AgentTransportDisabledError();
      return { module: "monitoring", applied: [], failed: [], skipped: [] };
    },
  };
}
