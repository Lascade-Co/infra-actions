// OneUptime: members and invites, on-call policies and monitors from droplet files (B5, F1).
// See README.md in this folder.
//
// Endpoints, headers and the wire format live in ./api.ts (monitors) and ./api-people.ts (members,
// invites, policies); ./members.ts, ./policies.ts and ./monitors.ts decide what to do; ./refs.ts is
// how the monitors find the policy and user ids they point at. This file wires them into the one
// `oneuptime` provider the engine runs:
//
//   observe: members -> policies -> monitors (all reads)
//   diff:    invites (team-member), policies (on-call-policy), monitors (monitor), in that order;
//            the monitors are planned with refs built from the observed members and policies
//   apply:   ops routed by kind. Policies first (a created one is recorded in the refs), then the
//            monitors with those refreshed refs. Invites are never sent here: the PR check sends
//            them (decision 23, the engine's invite step). The first failure stops the rest.
//
// `account.oneuptime.mode: observe` is enforced by the engine, not here: it turns every OneUptime
// change into a report op, never calls apply, and refuses OneUptime writes at the fetch level.

import type { DesiredState } from "../core/desired.js";
import type { Diagnostic } from "../core/diagnostics.js";
import type { ApplyResult, ModulePlan, PlanOp, Provider, RunContext } from "../core/plan.js";
import { readOnlyPeopleClient } from "./api-people.js";
import { observeMembers, planMembers, type MembersObserved, TEAM_MEMBER_KIND } from "./members.js";
import { applyMonitors, observeMonitors, type OneUptimeObserved, planMonitors } from "./monitors.js";
import { applyPolicies, buildRefs, observePolicies, planPolicies, POLICY_KIND, type PoliciesObserved } from "./policies.js";
import { NO_REFS, type OneUptimeRefs } from "./refs.js";

export * from "./monitors.js";
export { NO_REFS, type OneUptimeRefs, refsFrom } from "./refs.js";
export { sendInvites, TEAM_MEMBER_KIND } from "./members.js";
export { POLICY_KIND } from "./policies.js";

const MODULE = "oneuptime" as const;

/**
 * The current refs (owner set → policy id, email → user id). The monitors call it once at plan time
 * and once again at apply time, after the policies were applied, so it must return refs refreshed
 * by then.
 */
export type RefsSource = () => OneUptimeRefs;

/** Everything the module reads, in the order it reads it. */
export interface OneUptimeAllObserved {
  members: MembersObserved;
  policies: PoliciesObserved;
  monitors: OneUptimeObserved;
}

/** The monitors alone, paging and owned through `refs` (the composite provider below supplies them). */
export function createMonitorsProvider(ctx: RunContext, refs: RefsSource): Provider<OneUptimeObserved> {
  return {
    module: MODULE,
    observe: () => observeMonitors(ctx),
    diff: (desired, observed) => planMonitors(desired, observed, refs()),
    apply: (ops) => applyMonitors(ctx, ops, refs()),
  };
}

/** Read-only: members, then policies (with their rules and rule users), then monitors. */
export async function observeOneUptime(ctx: RunContext): Promise<OneUptimeAllObserved> {
  if (!ctx.account.oneuptime) return { members: { rows: [], unreadable: 0 }, policies: { owned: [], foreignCount: 0 }, monitors: await observeMonitors(ctx) };
  const client = readOnlyPeopleClient(ctx);
  const members = await observeMembers(ctx, client);
  const policies = await observePolicies(ctx, client);
  const monitors = await observeMonitors(ctx);
  return { members, policies, monitors };
}

/** Reason prefix of a monitor change held because some member can't be read. */
export const MEMBERS_UNREADABLE_HOLD = "held while some OneUptime members can't be read";

/**
 * Pure: invites, then policies, then monitors (one plan). While some member's email can't be read,
 * nothing is invited and no policy changes (members.ts, policies.ts), so the monitor changes are
 * held too (report ops): a monitor would otherwise page a policy that this apply doesn't create, or
 * lose an owner whose email couldn't be matched.
 */
export function planOneUptime(desired: DesiredState, observed: OneUptimeAllObserved, refs: OneUptimeRefs): ModulePlan {
  if (!desired.account.oneuptime) return planMonitors(desired, observed.monitors);
  const members = planMembers(desired, observed.members);
  const policies = planPolicies(desired, observed.policies, observed.members);
  const monitors = planMonitors(desired, observed.monitors, refs);
  const diagnostics: Diagnostic[] = [...members.diagnostics, ...policies.diagnostics, ...monitors.diagnostics];
  let monitorOps = monitors.ops;
  if (observed.members.unreadable > 0) {
    const held = monitorOps.filter((op) => op.action !== "report").length;
    monitorOps = monitorOps.map((op) =>
      op.action === "report" ? op : { ...op, action: "report" as const, heldAction: op.action, reason: `${MEMBERS_UNREADABLE_HOLD}, would ${op.action}: ${op.reason}` },
    );
    if (held) {
      diagnostics.push({
        level: "warning",
        code: "oneuptime-monitors-held",
        message: `${held} monitor change(s) are held (shown, not applied) until every OneUptime team member's email can be read`,
      });
    }
  }
  return {
    module: MODULE,
    ops: [...members.ops, ...policies.ops, ...monitorOps],
    unchanged: members.unchanged + policies.unchanged + monitors.unchanged,
    diagnostics,
  };
}

const merge = (into: ApplyResult, from: ApplyResult) => {
  into.applied.push(...from.applied);
  into.failed.push(...from.failed);
  into.skipped.push(...from.skipped);
};

/** Skip reason of an invite op in the apply. */
export const INVITE_IN_CHECK_ONLY = "invites are sent by the pull request check only (decision 23); the next check sends it";

/**
 * The `oneuptime` provider: members, policies and monitors as one module. Ops are routed by kind:
 * applyPolicies sees only on-call-policy ops and applyMonitors only monitor ops; invites are skipped
 * (the check sends them).
 */
export function createOneUptimeProvider(ctx: RunContext): Provider<OneUptimeAllObserved> {
  let current: OneUptimeRefs = NO_REFS;
  const monitors = createMonitorsProvider(ctx, () => current);
  return {
    module: MODULE,
    observe: () => observeOneUptime(ctx),
    diff: (desired, observed) => {
      current = buildRefs(observed.members, observed.policies);
      if (!desired.account.oneuptime) return monitors.diff(desired, observed.monitors);
      return planOneUptime(desired, observed, current);
    },
    apply: async (ops: PlanOp[], observed) => {
      const result: ApplyResult = { module: MODULE, applied: [], failed: [], skipped: [] };
      const policyOps: PlanOp[] = [];
      const monitorOps: PlanOp[] = [];
      for (const op of ops) {
        if (op.kind === POLICY_KIND) policyOps.push(op);
        else if (op.kind === "monitor") monitorOps.push(op);
        else if (op.kind === TEAM_MEMBER_KIND) result.skipped.push({ op, reason: INVITE_IN_CHECK_ONLY });
        else result.skipped.push({ op, reason: `not a OneUptime object kind (${op.kind})` });
      }
      // Fresh refs from what this plan observed; applyPolicies records each policy it creates.
      const refs = buildRefs(observed.members, observed.policies);
      current = refs;
      merge(result, await applyPolicies(ctx, policyOps, { refs }));
      if (result.failed.length) {
        for (const op of monitorOps) result.skipped.push({ op, reason: "an on-call policy change failed; no monitor was changed" });
        return result;
      }
      merge(result, await monitors.apply(monitorOps, observed.monitors));
      return result;
    },
  };
}
