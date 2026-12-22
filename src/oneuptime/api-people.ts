// OneUptime REST API for people and paging: project members (team members), invites, on-call
// policies, their escalation rules and the users on those rules. Endpoints, selects and wire
// shapes only; members.ts and policies.ts decide what to do.
//
// Learned from OneUptime 11.6.2's source (commit fe4214db), the version that runs:
//   - TeamMember (/team-member): teamId, userId, hasAcceptedInvitation; the `user` relation gives
//     email and name to an API key (/user itself is not usable with one). A person is a project
//     member when any team of the project has a row for them.
//   - Invite: POST /team-member { data: { teamId }, miscDataProps: { email } }
//     (TeamMemberService.onBeforeCreate). It creates the user when the address has no account,
//     ALWAYS sends the invitation email, and only then checks for an existing row of that user in
//     that same team (ALREADY_INVITED). So a duplicate request still emails, and someone who is in
//     another team only is added again: the tool lists every member first and invites only people
//     in no team at all. projectId is filled from the API key before that hook (DatabaseService
//     _onBeforeCreate), so `data` carries no projectId.
//   - BaseAPI also writes through POST/GET /<model>/:id/update-item and /:id/delete-item; the
//     invite-only client below therefore allows paths by exact match, never by method.
//   - OnCallDutyPolicy (/on-call-duty-policy): name (slug made from it), description,
//     repeatPolicyIfNoOneAcknowledges, repeatPolicyIfNoOneAcknowledgesNoOfTimes.
//   - OnCallDutyPolicyEscalationRule (/on-call-duty-policy-escalation-rule): onCallDutyPolicyId,
//     name (required), description, order, escalateAfterInMinutes. The worker
//     (Workers/Jobs/OnCallDutyPolicyExecutionLog/ExecutePendingExecutions.ts) runs rule `order` 1,
//     waits that rule's escalateAfterInMinutes, then runs rule order+1 (looked up by exact order,
//     so orders must be 1, 2, ... without gaps). After the last rule it waits the last rule's
//     escalateAfterInMinutes, then repeats from rule 1 while the repeat count (1 for the first
//     pass) is <= repeatPolicyIfNoOneAcknowledgesNoOfTimes: N means N passes after the first.
//     The boolean repeatPolicyIfNoOneAcknowledges is not read by that job; the tool sets both.
//     A rule with escalateAfterInMinutes null/0 moves on at the next minute's tick. Creating a
//     rule at an order that is taken shifts the others up (rearrangeOrder).
//   - OnCallDutyPolicyEscalationRuleUser (/on-call-duty-policy-escalation-rule-user):
//     onCallDutyPolicyId, onCallDutyPolicyEscalationRuleId, userId. Creating one notifies the user
//     ("added to the on-call duty policy"), deleting one notifies them too; so the tool changes
//     only the rows that differ. (A rule create also takes miscDataProps.users; the tool doesn't
//     use it, so create and update add users the same way.)
//   - Create answers the stored item (with _id); update is PUT /<model>/:id { data }; delete is
//     DELETE /<model>/:id.

import { ApiClient, type Query } from "../core/http.js";
import type { Json } from "../core/plan.js";
import { listAll, oneUptimeClient, rowId, unwrap } from "./api.js";
import type { RunContext } from "../core/plan.js";

// ---------- endpoints ----------

export const PEOPLE_PATHS = {
  teamMemberList: "/team-member/get-list",
  teamMemberCreate: "/team-member",
  policyList: "/on-call-duty-policy/get-list",
  policyCreate: "/on-call-duty-policy",
  policyUpdate: (id: string): string => `/on-call-duty-policy/${encodeURIComponent(id)}`,
  ruleList: "/on-call-duty-policy-escalation-rule/get-list",
  ruleCreate: "/on-call-duty-policy-escalation-rule",
  ruleUpdate: (id: string): string => `/on-call-duty-policy-escalation-rule/${encodeURIComponent(id)}`,
  ruleDelete: (id: string): string => `/on-call-duty-policy-escalation-rule/${encodeURIComponent(id)}`,
  ruleUserList: "/on-call-duty-policy-escalation-rule-user/get-list",
  ruleUserCreate: "/on-call-duty-policy-escalation-rule-user",
  ruleUserDelete: (id: string): string => `/on-call-duty-policy-escalation-rule-user/${encodeURIComponent(id)}`,
} as const;

export const TEAM_MEMBER_SELECT = { _id: true, teamId: true, userId: true, hasAcceptedInvitation: true, user: { _id: true, email: true, name: true } } as const;
export const ONCALL_POLICY_SELECT = {
  _id: true,
  name: true,
  description: true,
  repeatPolicyIfNoOneAcknowledges: true,
  repeatPolicyIfNoOneAcknowledgesNoOfTimes: true,
} as const;
export const RULE_SELECT = { _id: true, onCallDutyPolicyId: true, name: true, order: true, escalateAfterInMinutes: true } as const;
export const RULE_USER_SELECT = { _id: true, onCallDutyPolicyId: true, onCallDutyPolicyEscalationRuleId: true, userId: true } as const;

type Row = Record<string, unknown>;

/** Every row of a list endpoint; the select may name relations (nested objects). */
export function listRows(client: ApiClient, path: string, select: Json): Promise<Row[]> {
  // listAll sends `select` as JSON as it is; its type only names the flat case.
  return listAll(client, path, select as unknown as Record<string, boolean>);
}

// ---------- reading rows ----------

const str = (v: unknown): string | undefined => {
  const u = unwrap(v);
  return typeof u === "string" ? u : typeof u === "number" ? String(u) : undefined;
};
const num = (v: unknown): number | null => {
  const u = unwrap(v);
  const n = typeof u === "number" ? u : typeof u === "string" && u.trim() !== "" ? Number(u) : NaN;
  return Number.isFinite(n) ? n : null;
};
const bool = (v: unknown): boolean => {
  const u = unwrap(v);
  return u === true || u === "true";
};
const obj = (v: unknown): Row => {
  const u = unwrap(v);
  return u && typeof u === "object" && !Array.isArray(u) ? (u as Row) : {};
};

/** One row of /team-member: a person in one team of the project. */
export interface TeamMemberRow {
  id: string;
  teamId: string;
  userId: string;
  accepted: boolean;
  /** Lowercase; undefined when the API didn't return it (then nothing may be invited). */
  email?: string;
  name?: string;
}

export function readTeamMember(r: Row): TeamMemberRow | undefined {
  const id = rowId(r);
  const user = obj(r["user"]);
  const relatedId = rowId(user);
  const userId = str(r["userId"]) ?? relatedId;
  const teamId = str(r["teamId"]);
  if (!id || !userId || !teamId || (relatedId && userId !== relatedId)) return undefined;
  const email = str(user["email"])?.trim().toLowerCase();
  const name = str(user["name"]);
  return { id, teamId, userId, accepted: bool(r["hasAcceptedInvitation"]), ...(email ? { email } : {}), ...(name ? { name } : {}) };
}

export interface PolicyRow {
  id: string;
  name: string;
  description: string;
  repeat: boolean;
  repeatTimes: number | null;
}

export function readPolicy(r: Row): PolicyRow | undefined {
  const id = rowId(r);
  if (!id) return undefined;
  return {
    id,
    name: str(r["name"]) ?? "",
    description: str(r["description"]) ?? "",
    repeat: bool(r["repeatPolicyIfNoOneAcknowledges"]),
    repeatTimes: num(r["repeatPolicyIfNoOneAcknowledgesNoOfTimes"]),
  };
}

export interface RuleRow {
  id: string;
  policyId: string;
  name: string;
  order: number | null;
  escalateAfterInMinutes: number | null;
}

export function readRule(r: Row): RuleRow | undefined {
  const id = rowId(r);
  const policyId = str(r["onCallDutyPolicyId"]);
  if (!id || !policyId) return undefined;
  return { id, policyId, name: str(r["name"]) ?? "", order: num(r["order"]), escalateAfterInMinutes: num(r["escalateAfterInMinutes"]) };
}

export interface RuleUserRow {
  id: string;
  policyId: string;
  ruleId: string;
  userId: string;
}

export function readRuleUser(r: Row): RuleUserRow | undefined {
  const id = rowId(r);
  const policyId = str(r["onCallDutyPolicyId"]);
  const ruleId = str(r["onCallDutyPolicyEscalationRuleId"]);
  const userId = str(r["userId"]);
  if (!id || !policyId || !ruleId || !userId) return undefined;
  return { id, policyId, ruleId, userId };
}

// ---------- bodies ----------

export interface PolicyFields {
  name: string;
  description: string;
  repeatTimes: number;
}

export const policyData = (p: PolicyFields): Record<string, Json> => ({
  name: p.name,
  description: p.description,
  repeatPolicyIfNoOneAcknowledges: p.repeatTimes > 0,
  repeatPolicyIfNoOneAcknowledgesNoOfTimes: p.repeatTimes,
});

export const ruleData = (policyId: string, r: { name: string; order: number; escalateAfterInMinutes: number }, forCreate: boolean): Record<string, Json> => ({
  ...(forCreate ? { onCallDutyPolicyId: policyId, order: r.order } : {}),
  name: r.name,
  escalateAfterInMinutes: r.escalateAfterInMinutes,
});

export const ruleUserData = (policyId: string, ruleId: string, userId: string): Record<string, Json> => ({
  onCallDutyPolicyId: policyId,
  onCallDutyPolicyEscalationRuleId: ruleId,
  userId,
});

export const inviteBody = (teamId: string, email: string): { data: { teamId: string }; miscDataProps: { email: string } } => ({
  data: { teamId },
  miscDataProps: { email },
});

/** The id of a created object, from the create answer. */
export function createdId(answer: unknown, what: string): string {
  const id = rowId(obj(answer));
  if (!id) throw new Error(`${what}: the create answer has no _id`);
  return id;
}

// ---------- the invite-only client (decision 23) ----------

export class InviteNotAllowedError extends Error {
  constructor(method: string, path: string, why: string) {
    super(`${method} ${path} refused: the check may only list team members and invite to the owners' team (${why})`);
    this.name = "InviteNotAllowedError";
  }
}

const EMAIL_RE = /^[a-z0-9._%+-]+@([a-z0-9-]+(\.[a-z0-9-]+)+)$/;

/** true when `email` is a plain address in `domain` (lowercase, exact domain). */
export function inDomain(email: string, domain: string): boolean {
  const m = EMAIL_RE.exec(email);
  return !!m && m[1] === domain.toLowerCase();
}

/**
 * The one client the check may write through. It permits exactly two requests:
 *   POST /team-member/get-list (marked read), to list members first;
 *   POST /team-member { data: { teamId: <the configured team> }, miscDataProps: { email: <an
 *   email_domain address> } } and nothing else in the body.
 * Every other method, path, query or body is refused before any request is made.
 */
export class InviteOnlyClient extends ApiClient {
  constructor(
    inner: ApiClient,
    private readonly allowed: { teamId: string; emailDomain: string },
  ) {
    super({ ...inner.opts, allowWrites: true, name: `${inner.opts.name} (invite only)` });
  }

  override async request<T = unknown>(method: string, path: string, opts: { query?: Query; body?: unknown; read?: boolean } = {}): Promise<T> {
    this.guard(method.toUpperCase(), path, opts);
    return super.request<T>(method, path, opts);
  }

  private guard(m: string, path: string, opts: { query?: Query; body?: unknown; read?: boolean }): void {
    const refuse = (why: string): never => {
      throw new InviteNotAllowedError(m, path, why);
    };
    if (m !== "POST") refuse("method");
    if (path === PEOPLE_PATHS.teamMemberList) {
      if (opts.read !== true) refuse("a list must be marked read");
      return;
    }
    if (path !== PEOPLE_PATHS.teamMemberCreate) refuse("path");
    if (opts.read) refuse("an invite is not a read");
    if (opts.query && Object.values(opts.query).some((v) => v !== undefined)) refuse("query");
    const body = opts.body as { data?: unknown; miscDataProps?: unknown } | undefined;
    if (!body || typeof body !== "object" || Array.isArray(body)) return refuse("body");
    if (Object.keys(body).sort().join(",") !== "data,miscDataProps") refuse("body keys");
    const data = body.data as Record<string, unknown> | null;
    const misc = body.miscDataProps as Record<string, unknown> | null;
    if (!data || typeof data !== "object" || Object.keys(data).join(",") !== "teamId" || data["teamId"] !== this.allowed.teamId) refuse("team");
    if (!misc || typeof misc !== "object" || Object.keys(misc).join(",") !== "email") refuse("miscDataProps");
    const email = misc!["email"];
    if (typeof email !== "string" || !inDomain(email, this.allowed.emailDomain)) refuse("email outside email_domain");
  }
}

/** The invite-only client for this run's OneUptime project (writes regardless of ctx.allowWrites). */
export function inviteOnlyClient(ctx: RunContext): InviteOnlyClient {
  const cfg = ctx.account.oneuptime;
  if (!cfg) throw new Error("account.yaml has no oneuptime section");
  const inner = oneUptimeClient({ url: cfg.url, projectId: cfg.project_id, secrets: ctx.secrets, fetch: ctx.fetch, allowWrites: false });
  return new InviteOnlyClient(inner, { teamId: cfg.team_id, emailDomain: ctx.account.email_domain });
}

/** A client for this run (writes only when ctx.allowWrites). */
export function peopleClient(ctx: RunContext): ApiClient {
  const cfg = ctx.account.oneuptime;
  if (!cfg) throw new Error("account.yaml has no oneuptime section");
  return oneUptimeClient({ url: cfg.url, projectId: cfg.project_id, secrets: ctx.secrets, fetch: ctx.fetch, allowWrites: ctx.allowWrites });
}

/** A read-only client for this run (refuses every write, whatever the run): observing members and policies. */
export function readOnlyPeopleClient(ctx: RunContext): ApiClient {
  const cfg = ctx.account.oneuptime;
  if (!cfg) throw new Error("account.yaml has no oneuptime section");
  return oneUptimeClient({ url: cfg.url, projectId: cfg.project_id, secrets: ctx.secrets, fetch: ctx.fetch, allowWrites: false });
}
