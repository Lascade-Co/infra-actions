// OneUptime: members and invites, and on-call policies, from droplet and Worker files (B5, F1). The tool
// manages no monitors: they were retired in favour of opt-in monitoring (`monitoring:`), whose
// incidents page these policies. See README.md in this folder.
//
// Endpoints, headers and the wire format live in ./api.ts and ./api-people.ts (members, invites,
// policies); ./members.ts and ./policies.ts decide what to do; ./refs.ts holds the verified ids
// monitoring pages through. This file wires them into the one `oneuptime` provider the engine runs:
//
//   observe: members -> policies -> incident and alert severities, the severities only when a
//            droplet or Worker opts in to monitoring (all reads)
//   diff:    invites (team-member), then policies (on-call-policy)
//   apply:   policies only. Invites are never sent here: the PR check sends them (decision 23,
//            the engine's invite step). The first failure stops the rest.
//
// `account.oneuptime.mode: observe` is enforced by the engine, not here: it turns every OneUptime
// change into a report op, never calls apply, and refuses OneUptime writes at the fetch level.

import { type DesiredState, monitoredMembers } from "../core/desired.js";
import type { Diagnostic } from "../core/diagnostics.js";
import type { ApplyResult, ModulePlan, PlanOp, Provider, RunContext, RunResultsWriter } from "../core/plan.js";
import { readOnlyPeopleClient } from "./api-people.js";
import { listAlertSeverities, listIncidentSeverities, type NamedSeverity } from "./api.js";
import { acceptedMembers, adminEmails, isMonitored, observeMembers, planMembers, type MembersObserved, TEAM_MEMBER_KIND } from "./members.js";
import { applyPolicies, buildRefs, monitoringPolicySet, observePolicies, planPolicies, POLICY_KIND, type PoliciesObserved } from "./policies.js";
import { distinctRoutingIds, type OneUptimeRefs, type RoutingIds, severityIds } from "./refs.js";

export { NO_REFS, type OneUptimeRefs, refsFrom, type RoutingIds } from "./refs.js";
export { sendInvites, TEAM_MEMBER_KIND } from "./members.js";
export { monitoringPolicySet, POLICY_KIND } from "./policies.js";

const MODULE = "oneuptime" as const;

/** Everything the module reads, in the order it reads it. */
export interface OneUptimeAllObserved {
  members: MembersObserved;
  policies: PoliciesObserved;
  /** Both absent when nothing opts in to monitoring. An empty or unreadable catalog cannot authorize paging. */
  incidentSeverities?: NamedSeverity[];
  alertSeverities?: NamedSeverity[];
}

/** Read-only: members, policies and, for opted-in services, incident and alert severities. */
export async function observeOneUptime(ctx: RunContext, desired?: DesiredState): Promise<OneUptimeAllObserved> {
  if (!ctx.account.oneuptime) return { members: { rows: [], unreadable: 0 }, policies: { owned: [], foreignCount: 0 } };
  const client = readOnlyPeopleClient(ctx);
  const members = await observeMembers(ctx, client);
  const policies = await observePolicies(ctx, client);
  if (!desired || !monitoredMembers(desired).length) return { members, policies };
  // A denied or unavailable severity read blocks live through diagnostics, never shadow. Neither
  // list stands in for the other.
  const incidentSeverities = await listIncidentSeverities(client).catch(() => []);
  const alertSeverities = await listAlertSeverities(client).catch(() => []);
  return { members, policies, incidentSeverities, alertSeverities };
}

/** Route ids are safe to hand off only for a fully observed, converged audience.
 * A planned create/update may satisfy live in this apply; a report cannot. */
function monitoringRouting(desired: DesiredState, observed: OneUptimeAllObserved, policies: ModulePlan, refs: OneUptimeRefs) {
  const routes = new Map<string, RoutingIds>();
  const owners = new Map<string, readonly string[]>();
  const diagnostics: Diagnostic[] = [];
  const accepted = acceptedMembers(observed.members);
  const admins = adminEmails(desired);
  const severities = severityIds(observed.incidentSeverities ?? [], observed.alertSeverities);
  for (const m of monitoredMembers(desired)) {
    if (!isMonitored(m)) continue;
    const node = m.monitoring;
    // `droplet` groups output by droplet, so a Worker's diagnostic carries only its file.
    const issue = (code: string, message: string) => diagnostics.push({
      code, level: node.mode === "live" ? "error" : "warning", file: m.source, ...(m.kind === "droplet" ? { droplet: m.label } : {}),
      message: `${m.label}: live monitoring requires ${message}`,
    });
    if (desired.account.oneuptime?.mode !== "apply") {
      issue("oneuptime-monitoring-disabled", "OneUptime configured in apply mode");
      continue;
    }
    if (!severities) issue("oneuptime-monitoring-severities", "readable, distinct Critical, Major and Minor severity ids for both incidents and alerts");
    if (!m.ownerEmails.length || !admins.length || node.ownerSetId !== m.ownerSetId || ![...m.ownerEmails, ...admins].every((e) => accepted.has(e))) {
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
      // Every owner is an accepted member here, so each has an id.
      owners.set(node.ownerSetId, m.ownerEmails.flatMap((e) => refs.userIdForEmail(e) ?? []).sort());
    }
  }
  return { routes, owners, diagnostics };
}

/**
 * Pure: invites, then policies (one plan). While some member's email can't be read, nothing is
 * invited and no policy changes (members.ts, policies.ts).
 */
export function planOneUptime(desired: DesiredState, observed: OneUptimeAllObserved, refs: OneUptimeRefs): ModulePlan {
  return planWithRoutes(desired, observed, refs).plan;
}

function planWithRoutes(desired: DesiredState, observed: OneUptimeAllObserved, refs: OneUptimeRefs) {
  const members = planMembers(desired, observed.members);
  const policies = planPolicies(desired, observed.policies, observed.members);
  const routing = monitoringRouting(desired, observed, policies, refs);
  const plan: ModulePlan = {
    module: MODULE,
    ops: [...members.ops, ...policies.ops],
    unchanged: members.unchanged + policies.unchanged,
    diagnostics: [...members.diagnostics, ...policies.diagnostics, ...routing.diagnostics],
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
  /** Only verified ids; no email or contact information crosses into the coordinator. */
  monitoringIds(ownerSetId: string): RoutingIds | undefined;
  ownerUserIds(ownerSetId: string): readonly string[] | undefined;
}

/**
 * The `oneuptime` provider: members and policies as one module. applyPolicies sees only
 * on-call-policy ops; invites are skipped (the check sends them), and so is any other kind.
 */
export function createOneUptimeProvider(ctx: RunContext, results?: Pick<RunResultsWriter, "publishOneUptime">): OneUptimeProvider {
  // A successful diff authorizes one apply of that snapshot. The verified ids
  // survive success for the coordinator, but never authorize another write.
  let pending: { desired: DesiredState; observed: OneUptimeAllObserved; changes: Set<PlanOp> } | undefined;
  let routes = new Map<string, RoutingIds>();
  let owners = new Map<string, readonly string[]>();
  return {
    module: MODULE,
    monitoringIds: (setId) => routes.get(setId),
    ownerUserIds: (setId) => owners.get(setId),
    observe: (desired) => {
      pending = undefined;
      routes.clear();
      owners.clear();
      results?.publishOneUptime(undefined);
      return observeOneUptime(ctx, desired);
    },
    diff: (desired, observed) => {
      pending = undefined;
      routes.clear();
      owners.clear();
      results?.publishOneUptime(undefined);
      const refs = buildRefs(observed.members, observed.policies, observed.incidentSeverities ?? [], observed.alertSeverities);
      const { plan, routing } = planWithRoutes(desired, observed, refs);
      if (!plan.diagnostics.some((d) => d.level === "error")) {
        pending = { desired, observed, changes: new Set(plan.ops.filter((op) => op.action !== "report" && !op.pending)) };
        ({ routes, owners } = routing);
      }
      return plan;
    },
    apply: async (ops: PlanOp[], observed) => {
      const result: ApplyResult = { module: MODULE, applied: [], failed: [], skipped: [] };
      const planned = pending;
      pending = undefined;
      let verified = { routes, owners };
      routes = new Map();
      owners = new Map();
      // Withdraw first. After an apply with no failed op the run's results carry the routes read back after
      // this apply's policy writes, or, when it wrote no policy (or no droplet or Worker wants monitoring), the routes this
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
      for (const op of ops) {
        // The engine filters out held/frozen ops; it never replaces a writable op.
        if (op.kind === POLICY_KIND && op.action !== "report" && !planned.changes.delete(op)) {
          throw new Error("OneUptime change is missing from the current plan or repeated");
        }
        if (op.kind === POLICY_KIND) policyOps.push(op);
        else if (op.kind === TEAM_MEMBER_KIND) result.skipped.push({ op, reason: INVITE_IN_CHECK_ONLY });
        else result.skipped.push({ op, reason: `not a OneUptime object kind (${op.kind})` });
      }
      merge(result, await applyPolicies(ctx, policyOps));
      if (result.failed.length) return result;
      // A successful create response alone cannot prove who will be paged. Read
      // back policy rules and membership after writes, reusing observed severities.
      if (result.applied.length && monitoredMembers(planned.desired).length) {
        const client = readOnlyPeopleClient(ctx);
        const members = await observeMembers(ctx, client);
        const policies = await observePolicies(ctx, client);
        const refs = buildRefs(members, policies, observed.incidentSeverities ?? [], observed.alertSeverities);
        const remaining = planPolicies(planned.desired, policies, members);
        verified = monitoringRouting(planned.desired, { ...observed, members, policies }, remaining, refs);
      }
      if (monitoredMembers(planned.desired).some(({ monitoring }) => monitoring.mode === "live" && !verified.routes.has(monitoring.ownerSetId))) {
        throw new Error("Live monitoring routing could not be verified after OneUptime policy reconciliation");
      }
      ({ routes, owners } = verified);
      results?.publishOneUptime(routes, owners);
      return result;
    },
  };
}
