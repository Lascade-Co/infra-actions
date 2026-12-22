// The monitoring module: plans agent installations last in the registry, from read-only inventory.
// Fail closed: this build has no agent transport. Every agent change is a held report op, and
// apply refuses any change op it is given. Nothing in account.yaml or the environment enables it.
import type { DesiredState } from "../core/desired.js";
import type { ApplyResult, ModulePlan, PlanOp, Provider, RunContext } from "../core/plan.js";
import { planAgents, type AgentAccess, type AgentObserved, type Enrollment } from "./plan.js";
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
}

/** Observed agent state plus the reason this run holds every row. Per-node holds are AgentObserved.holds:
 * planAgents keeps those nodes out of every Worker cohort and retirement. */
export interface MonitoringObserved extends AgentObserved {
  /** Every monitoring row is held with this reason. */
  held?: string;
}

/**
 * Whether monitoring is on in this run, on either side: a droplet opted in, a reviewed base-side agent node,
 * or the fleet pin (so earlier cleanup and installer records keep being read). A legacy run reads nothing.
 */
export function monitoringRelevant(desired: DesiredState, review: readonly MonitoringDelta[] | undefined): boolean {
  return desired.droplets.some((d) => d.monitoring) || !!desired.account.monitoring || !!review?.some((d) => d.oldPin !== undefined);
}

/**
 * Whether this build has the agent transport: the one source of truth for "transport closed". PR 2 (Task 9) flips it
 * here when it ships the transport, and nowhere else. While it is false:
 * - the monitoring module's apply refuses every op (AgentTransportDisabledError);
 * - the Cloudflare provider holds every new installer grant attach (TRANSPORT_CLOSED_HOLD), whatever
 *   MONITORING_AGENTS_ENABLED says (createProductionInstallerDeps passes it as CloudflareInstallerDeps.transportAvailable);
 * - the applier's removal cleanup never detaches an installer grant (RemovalCleanupOptions.transportAvailable).
 * People and group Access changes never depend on it.
 */
export const AGENT_TRANSPORT_AVAILABLE: boolean = false;

/** Why every new installer grant is held while AGENT_TRANSPORT_AVAILABLE is false. Names the cause, never a value. */
export const TRANSPORT_CLOSED_HOLD =
  "the agent transport is not available in this build (MONITORING_AGENTS_ENABLED has no effect on installer grants until it ships)";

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

/** Every monitoring row of an apply that was not given the dispatched infra commit (ctx.run absent). */
export const NO_APPROVED_RUN = "held: no approved run: apply was not given the dispatched infra commit";
/** The "base unknown" reason, by why an apply's approved run has no base. */
export const BASE_UNKNOWN = {
  none: "base unknown: the run was given no base checkout",
  unloadable: "base unknown: the base checkout failed to load",
} as const;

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
      // ctx.run is read here, never at creation: the engine sets it after the modules are created.
      const why = ctx.run && !ctx.run.base && ctx.run.baseUnavailable ? BASE_UNKNOWN[ctx.run.baseUnavailable] : undefined;
      const base = { at: ctx.now().getTime(), ...(review ? { review } : {}), ...(why ? { baseUnknown: why } : {}) };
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
      return { ...base, inventory: read.inventory, access: read.access, ...(read.holds?.size ? { holds: read.holds } : {}),
        ...(read.enrolledIn?.size ? { enrolledIn: read.enrolledIn } : {}), ...held() };
    },
    diff: (desired, observed) => holdRows(planAgents(desired, observed), observed),
    async apply(ops: PlanOp[]): Promise<ApplyResult> {
      if (!ops.length) return { module: "monitoring", applied: [], failed: [], skipped: [] };
      if (!AGENT_TRANSPORT_AVAILABLE) throw new AgentTransportDisabledError();
      // Task 9 wires the applier here in the same change that opens the transport. Until then, never a silent success.
      throw new Error("monitoring agent changes have no applier wired in this build; nothing was installed");
    },
  };
}
