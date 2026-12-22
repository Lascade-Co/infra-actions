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
import type { ApplyResult, ModulePlan, PlanOp, Provider, RunContext, RunResultsWriter } from "../core/plan.js";
import { readOnlyPeopleClient } from "./api-people.js";
import { listAlertSeverities, type NamedSeverity } from "./api.js";
import { acceptedMembers, adminEmails, observeMembers, planMembers, type MembersObserved, TEAM_MEMBER_KIND } from "./members.js";
import { applyMonitors, observeMonitors, type OneUptimeObserved, planMonitors } from "./monitors.js";
import { applyPolicies, buildRefs, monitoringPolicySet, observePolicies, planPolicies, POLICY_KIND, type PoliciesObserved } from "./policies.js";
import { distinctRoutingIds, type OneUptimeRefs, type RoutingIds, severityIds } from "./refs.js";

export * from "./monitors.js";
export { NO_REFS, type OneUptimeRefs, refsFrom, type RoutingIds } from "./refs.js";
export { sendInvites, TEAM_MEMBER_KIND } from "./members.js";
export { monitoringPolicySet, POLICY_KIND } from "./policies.js";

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
  /** Absent on legacy runs. An empty or unreadable catalog cannot authorize paging. */
  alertSeverities?: NamedSeverity[];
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

/** Read-only: members, policies, monitors and, for opted-in services, alert severities. */
export async function observeOneUptime(ctx: RunContext, desired?: DesiredState): Promise<OneUptimeAllObserved> {
  if (!ctx.account.oneuptime) return { members: { rows: [], unreadable: 0 }, policies: { owned: [], foreignCount: 0 }, monitors: await observeMonitors(ctx) };
  const client = readOnlyPeopleClient(ctx);
  const members = await observeMembers(ctx, client);
  const policies = await observePolicies(ctx, client);
  const routing = desired?.droplets.some((d) => d.monitoring) ? desired : undefined;
  const monitors = await observeMonitors(ctx, routing);
  if (!routing) return { members, policies, monitors };
  // Denied/unavailable alert reads block live through diagnostics, not shadow or
  // legacy monitor reconciliation. Never use the incident list as a fallback.
  const alertSeverities = await listAlertSeverities(client).catch(() => []);
  return { members, policies, monitors, alertSeverities };
}

/** Route ids are safe to hand off only for a fully observed, converged audience.
 * A planned create/update may satisfy live in this apply; a report cannot. */
function monitoringRouting(desired: DesiredState, observed: OneUptimeAllObserved, policies: ModulePlan, refs: OneUptimeRefs) {
  const routes = new Map<string, RoutingIds>();
  const diagnostics: Diagnostic[] = [];
  const accepted = acceptedMembers(observed.members);
  const admins = adminEmails(desired);
  const severities = severityIds(observed.monitors.routingSeverities ?? [], observed.alertSeverities);
  for (const d of desired.droplets) {
    const node = d.monitoring;
    if (!node || node.service !== d.name) continue;
    const issue = (code: string, message: string) => diagnostics.push({
      code, level: node.mode === "live" ? "error" : "warning", file: d.source, droplet: d.name,
      message: `${d.name}: live monitoring requires ${message}`,
    });
    if (desired.account.oneuptime?.mode !== "apply") {
      issue("oneuptime-monitoring-disabled", "OneUptime configured in apply mode");
      continue;
    }
    if (!severities) issue("oneuptime-monitoring-severities", "readable, distinct Critical, Major and Minor severity ids for both incidents and alerts");
    if (!d.ownerEmails.length || !admins.length || node.ownerSetId !== d.ownerSetId || ![...d.ownerEmails, ...admins].every((e) => accepted.has(e))) {
      issue("oneuptime-monitoring-members", "readable, unambiguous and accepted OneUptime membership for all service owners and admins");
      continue;
    }
    if (!severities) continue;
    const keys = Object.values(monitoringPolicySet(node));
    const pending = policies.ops.filter((op) => keys.includes(op.key));
    const existing = observed.policies.owned.filter((p) => keys.includes(p.setId)).map((p) => p.id);
    const ids = refs.monitoringIds(node.ownerSetId);
    if (!distinctRoutingIds([...severities.ids, ...existing]) || pending.some((op) => op.action === "report") || (!pending.length && !ids)) {
      issue("oneuptime-monitoring-policies", "three distinct, uniquely managed on-call policies with ordered escalation rules");
    } else if (!pending.length && ids) {
      routes.set(node.ownerSetId, ids);
    }
  }
  return { routes, diagnostics };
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
  return planWithRoutes(desired, observed, refs).plan;
}

function planWithRoutes(desired: DesiredState, observed: OneUptimeAllObserved, refs: OneUptimeRefs) {
  const members = planMembers(desired, observed.members);
  const policies = planPolicies(desired, observed.policies, observed.members);
  const monitors = planMonitors(desired, observed.monitors, refs);
  const routing = monitoringRouting(desired, observed, policies, refs);
  const diagnostics: Diagnostic[] = [...members.diagnostics, ...policies.diagnostics, ...monitors.diagnostics, ...routing.diagnostics];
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
  const plan: ModulePlan = {
    module: MODULE,
    ops: [...members.ops, ...policies.ops, ...monitorOps],
    unchanged: members.unchanged + policies.unchanged + monitors.unchanged,
    diagnostics,
  };
  return { plan, routing };
}

const merge = (into: ApplyResult, from: ApplyResult) => {
  into.applied.push(...from.applied);
  into.failed.push(...from.failed);
  into.skipped.push(...from.skipped);
};

/** Skip reason of an invite op in the apply. */
export const INVITE_IN_CHECK_ONLY = "invites are sent by the pull request check only (decision 23); the next check sends it";

export interface OneUptimeProvider extends Provider<OneUptimeAllObserved> {
  /** Only verified ids; no member or contact information crosses into the coordinator. */
  monitoringIds(ownerSetId: string): RoutingIds | undefined;
}

/**
 * The `oneuptime` provider: members, policies and monitors as one module. Ops are routed by kind:
 * applyPolicies sees only on-call-policy ops and applyMonitors only monitor ops; invites are skipped
 * (the check sends them).
 */
export function createOneUptimeProvider(ctx: RunContext, results?: Pick<RunResultsWriter, "publishOneUptime">): OneUptimeProvider {
  // A successful diff authorizes one apply of that snapshot. The verified ids
  // survive success for the coordinator, but never authorize another write.
  let pending: { desired: DesiredState; observed: OneUptimeAllObserved; changes: Set<PlanOp> } | undefined;
  let routes = new Map<string, RoutingIds>();
  return {
    module: MODULE,
    monitoringIds: (setId) => routes.get(setId),
    observe: (desired) => {
      pending = undefined;
      routes.clear();
      results?.publishOneUptime(undefined);
      return observeOneUptime(ctx, desired);
    },
    diff: (desired, observed) => {
      pending = undefined;
      routes.clear();
      results?.publishOneUptime(undefined);
      const refs = buildRefs(observed.members, observed.policies, observed.monitors.routingSeverities ?? [], observed.alertSeverities);
      const { plan, routing } = planWithRoutes(desired, observed, refs);
      if (!plan.diagnostics.some((d) => d.level === "error")) {
        pending = { desired, observed, changes: new Set(plan.ops.filter((op) => op.action !== "report" && !op.pending)) };
        routes = routing.routes;
      }
      return plan;
    },
    apply: async (ops: PlanOp[], observed) => {
      const result: ApplyResult = { module: MODULE, applied: [], failed: [], skipped: [] };
      const planned = pending;
      pending = undefined;
      let verified = routes;
      routes = new Map();
      // Withdraw first. After an apply with no failed op the run's results carry the routes read back after
      // this apply's policy writes, or, when it wrote no policy (or no droplet wants monitoring), the routes this
      // run's own diff observed. Never a previous run's or a failed apply's.
      results?.publishOneUptime(undefined);
      if (ctx.mode !== "apply" || !ctx.allowWrites || ctx.account.oneuptime?.mode !== "apply") {
        result.skipped = ops.map((op) => ({ op, reason: "OneUptime writes disabled for this run" }));
        return result;
      }
      if (!planned || planned.observed !== observed) {
        throw new Error("OneUptime writes require a fresh matching plan with valid routing");
      }
      const policyOps: PlanOp[] = [];
      const monitorOps: PlanOp[] = [];
      for (const op of ops) {
        // The engine filters out held/frozen ops; it never replaces a writable op.
        if ((op.kind === POLICY_KIND || op.kind === "monitor") && op.action !== "report" && !planned.changes.delete(op)) {
          throw new Error("OneUptime change is missing from the current plan or repeated");
        }
        if (op.kind === POLICY_KIND) policyOps.push(op);
        else if (op.kind === "monitor") monitorOps.push(op);
        else if (op.kind === TEAM_MEMBER_KIND) result.skipped.push({ op, reason: INVITE_IN_CHECK_ONLY });
        else result.skipped.push({ op, reason: `not a OneUptime object kind (${op.kind})` });
      }
      // Fresh refs from what this plan observed; applyPolicies records each policy it creates.
      let refs = buildRefs(observed.members, observed.policies, observed.monitors.routingSeverities ?? [], observed.alertSeverities);
      merge(result, await applyPolicies(ctx, policyOps, { refs }));
      if (result.failed.length) {
        for (const op of monitorOps) result.skipped.push({ op, reason: "an on-call policy change failed; no monitor was changed" });
        return result;
      }
      // A successful create response alone cannot prove who will be paged. Read
      // back policy rules and membership after writes, reusing observed severities.
      let ready = monitorOps;
      if (result.applied.length && planned.desired.droplets.some((d) => d.monitoring)) {
        const client = readOnlyPeopleClient(ctx);
        const members = await observeMembers(ctx, client);
        const policies = await observePolicies(ctx, client);
        refs = buildRefs(members, policies, observed.monitors.routingSeverities ?? [], observed.alertSeverities);
        const remaining = planPolicies(planned.desired, policies, members);
        verified = monitoringRouting(planned.desired, { ...observed, members, policies }, remaining, refs).routes;

        // The plan's membership hold also applies to read-back. A changed id is
        // usable only when its legacy owner policy still matches the audience.
        const unresolved = new Set(remaining.ops.map((op) => op.key));
        // Recompute update masks without authorizing any new writes. A replacement
        // policy can turn an owner/probe-only repair into a criteria rewrite.
        const masks = new Map<string, string>();
        if (!members.unreadable && monitorOps.some((op) => op.action === "update")) {
          for (const op of planMonitors(planned.desired, observed.monitors, refs).ops) {
            if (op.action === "update" && !op.pending && op.ids?.changes) masks.set(op.key, op.ids.changes);
          }
        }
        ready = monitorOps.filter((op) => {
          const setId = op.ids?.["ownerSetId"];
          if (members.unreadable) result.skipped.push({ op, reason: MEMBERS_UNREADABLE_HOLD });
          else if (setId && unresolved.has(setId)) result.skipped.push({ op, reason: "owner policy not verified on read-back; re-plan before changing this monitor" });
          else if (op.action === "update" && (!op.ids?.changes || masks.get(op.key) !== op.ids.changes)) {
            result.skipped.push({ op, reason: "monitor update scope changed on read-back; re-plan before changing this monitor" });
          } else return true;
          return false;
        });
      }
      if (planned.desired.droplets.some((d) => d.monitoring?.mode === "live" && !verified.has(d.monitoring.ownerSetId))) {
        throw new Error("Live monitoring routing could not be verified after OneUptime policy reconciliation");
      }
      merge(result, await applyMonitors(ctx, ready, refs));
      if (!result.failed.length) {
        routes = verified;
        results?.publishOneUptime(verified);
      }
      return result;
    },
  };
}
