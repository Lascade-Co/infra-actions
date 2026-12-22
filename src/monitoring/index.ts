// The monitoring module: plans agent installations after every droplet route and grant, from read-only inventory.
// Fail closed: this build has no agent transport. Every agent change is a held report op, and
// apply refuses any change op it is given. Nothing in account.yaml or the environment enables it.
import type { DesiredState } from "../core/desired.js";
import type { ApplyResult, PlanOp, Provider, RunContext } from "../core/plan.js";
import { planAgents, type AgentAccess, type AgentObserved, type Enrollment } from "./plan.js";

export interface MonitoringDeps {
  /**
   * Read-only controller inventory and installer-access state. Asked for the head's opted-in nodes
   * and the reviewed base-side agent nodes (so a plain opt-out is seen); it must also return every
   * cleanup tombstone the controller holds. Absent: nothing is read and agent nodes are reported
   * as unconfigured. Never a write, an SSH connection or a credential.
   */
  inventory?: (nodes: readonly string[]) => Promise<{ inventory: ReadonlyMap<string, Enrollment>; access: ReadonlyMap<string, AgentAccess> }>;
}

export class AgentTransportDisabledError extends Error {
  constructor() {
    super("monitoring agent changes are disabled in this build: no agent transport exists, nothing was installed");
    this.name = "AgentTransportDisabledError";
  }
}

export function createMonitoringProvider(ctx: RunContext, deps: MonitoringDeps = {}): Provider<AgentObserved> {
  return {
    module: "monitoring",
    async observe(desired: DesiredState): Promise<AgentObserved> {
      const review = ctx.monitoringReview?.();
      const base = { at: ctx.now().getTime(), ...(review ? { review } : {}) };
      const nodes = new Set(desired.droplets.filter((d) => d.monitoring).map((d) => d.name));
      for (const d of review ?? []) if (d.oldPin !== undefined) nodes.add(d.node);
      // A legacy run (no monitoring on either side and no fleet pin) reads nothing. With a fleet
      // pin the inventory is still read, so earlier cleanup tombstones keep being retried.
      if (!deps.inventory || (!nodes.size && !desired.account.monitoring)) return { ...base, access: new Map() };
      const { inventory, access } = await deps.inventory([...nodes].sort());
      return { ...base, inventory, access };
    },
    diff: (desired, observed) => planAgents(desired, observed),
    async apply(ops: PlanOp[]): Promise<ApplyResult> {
      if (ops.length) throw new AgentTransportDisabledError();
      return { module: "monitoring", applied: [], failed: [], skipped: [] };
    },
  };
}
