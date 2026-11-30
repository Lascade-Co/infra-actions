// An in-memory OneUptime for the members/invites and on-call policy tests: team members (with the
// invite flow of TeamMemberService), on-call policies, escalation rules (renumbered on create and
// delete as the server does) and rule users. Reads come back the way the server serialises them
// (ObjectIDs as { _type, value }, numbers as strings). Fake data only.

import type { FetchFn } from "../../src/core/http.js";

export const BASE = "https://status.example.com";
export const TEAM_VIEWERS = "00000000-0000-4000-8000-000000000203";
export const TEAM_OWNERS = "00000000-0000-4000-8000-000000000210";

type Row = Record<string, any>;

export interface Call {
  method: string;
  path: string;
  body: any;
}

let counter = 0;
export const fakeId = () => `00000000-0000-4000-b000-${String(++counter).padStart(12, "0")}`;
const oid = (v: unknown) => (typeof v === "string" ? { _type: "ObjectID", value: v } : v);

export interface FakePeople {
  fetch: FetchFn;
  calls: Call[];
  writes: () => Call[];
  /** userId -> email */
  users: Map<string, string>;
  teamMembers: Row[];
  policies: Row[];
  rules: Row[];
  ruleUsers: Row[];
  emails: string[];
  failures: Map<string, number>;
  addMember(email: string, opts?: { teamId?: string; accepted?: boolean; userId?: string }): string;
}

export function fakePeople(): FakePeople {
  const f: FakePeople = {
    calls: [],
    writes: () => f.calls.filter((c) => !c.path.endsWith("/get-list")),
    users: new Map(),
    teamMembers: [],
    policies: [],
    rules: [],
    ruleUsers: [],
    emails: [],
    failures: new Map(),
    addMember(email, opts = {}) {
      let userId = opts.userId ?? [...f.users].find(([, e]) => e === email)?.[0];
      if (!userId) {
        userId = fakeId();
        f.users.set(userId, email);
      }
      f.teamMembers.push({ _id: fakeId(), teamId: opts.teamId ?? TEAM_VIEWERS, userId, hasAcceptedInvitation: opts.accepted ?? true });
      return userId;
    },
    fetch: async (input, init) => {
      const url = new URL(input);
      const path = url.pathname.replace(/^\/api/, "");
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      f.calls.push({ method, path, body });
      const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
      const fail = f.failures.get(`${method} ${path}`);
      if (fail) return json(fail, { message: "fake failure" });

      const list = (rows: Row[], read: (r: Row) => Row) => {
        const skip = Number(url.searchParams.get("skip") ?? 0);
        const limit = Number(url.searchParams.get("limit") ?? 10);
        return json(200, { count: rows.length, skip, limit, data: rows.slice(skip, skip + limit).map(read) });
      };
      if (method === "POST" && path === "/team-member/get-list") {
        return list(f.teamMembers, (r) => ({
          _id: r._id,
          teamId: oid(r.teamId),
          userId: oid(r.userId),
          hasAcceptedInvitation: r.hasAcceptedInvitation,
          user: { _id: r.userId, email: { _type: "Email", value: f.users.get(r.userId) }, name: { _type: "Name", value: "Fake Person" } },
        }));
      }
      if (method === "POST" && path === "/team-member") {
        const email = String(body.miscDataProps.email);
        f.emails.push(email); // the server mails before it checks for a duplicate
        let userId = [...f.users].find(([, e]) => e === email)?.[0];
        if (!userId) {
          userId = fakeId();
          f.users.set(userId, email);
        }
        if (f.teamMembers.some((m) => m.userId === userId && m.teamId === body.data.teamId)) return json(400, { message: "ALREADY_INVITED" });
        const row = { _id: fakeId(), teamId: body.data.teamId, userId, hasAcceptedInvitation: false };
        f.teamMembers.push(row);
        return json(200, row);
      }
      if (method === "POST" && path === "/on-call-duty-policy/get-list") {
        return list(f.policies, (r) => ({ ...r, repeatPolicyIfNoOneAcknowledgesNoOfTimes: String(r.repeatPolicyIfNoOneAcknowledgesNoOfTimes) }));
      }
      if (method === "POST" && path === "/on-call-duty-policy-escalation-rule/get-list") {
        return list(f.rules, (r) => ({ ...r, onCallDutyPolicyId: oid(r.onCallDutyPolicyId), order: String(r.order), escalateAfterInMinutes: r.escalateAfterInMinutes }));
      }
      if (method === "POST" && path === "/on-call-duty-policy-escalation-rule-user/get-list") {
        return list(f.ruleUsers, (r) => ({
          _id: r._id,
          onCallDutyPolicyId: oid(r.onCallDutyPolicyId),
          onCallDutyPolicyEscalationRuleId: oid(r.onCallDutyPolicyEscalationRuleId),
          userId: oid(r.userId),
        }));
      }
      if (method === "POST" && path === "/on-call-duty-policy") {
        const row = { repeatPolicyIfNoOneAcknowledges: false, repeatPolicyIfNoOneAcknowledgesNoOfTimes: 0, ...body.data, _id: fakeId() };
        f.policies.push(row);
        return json(200, row);
      }
      const put = /^\/(on-call-duty-policy|on-call-duty-policy-escalation-rule)\/([^/]+)$/.exec(path);
      if (method === "PUT" && put) {
        const rows = put[1] === "on-call-duty-policy" ? f.policies : f.rules;
        const row = rows.find((r) => r._id === put[2]);
        if (!row) return json(404, { message: "not found" });
        Object.assign(row, body.data);
        return json(200, {});
      }
      if (method === "POST" && path === "/on-call-duty-policy-escalation-rule") {
        const order = body.data.order ?? f.rules.filter((r) => r.onCallDutyPolicyId === body.data.onCallDutyPolicyId).length + 1;
        for (const r of f.rules) if (r.onCallDutyPolicyId === body.data.onCallDutyPolicyId && r.order >= order) r.order++;
        const row = { ...body.data, order, _id: fakeId() };
        f.rules.push(row);
        return json(200, row);
      }
      const delRule = /^\/on-call-duty-policy-escalation-rule\/([^/]+)$/.exec(path);
      if (method === "DELETE" && delRule) {
        const row = f.rules.find((r) => r._id === delRule[1]);
        if (!row) return json(404, { message: "not found" });
        f.rules.splice(f.rules.indexOf(row), 1);
        f.ruleUsers = f.ruleUsers.filter((u) => u.onCallDutyPolicyEscalationRuleId !== row._id);
        for (const r of f.rules) if (r.onCallDutyPolicyId === row.onCallDutyPolicyId && r.order >= row.order) r.order--;
        return json(200, {});
      }
      if (method === "POST" && path === "/on-call-duty-policy-escalation-rule-user") {
        const row = { ...body.data, _id: fakeId() };
        f.ruleUsers.push(row);
        return json(200, row);
      }
      const delUser = /^\/on-call-duty-policy-escalation-rule-user\/([^/]+)$/.exec(path);
      if (method === "DELETE" && delUser) {
        const before = f.ruleUsers.length;
        f.ruleUsers = f.ruleUsers.filter((u) => u._id !== delUser[1]);
        return json(before === f.ruleUsers.length ? 404 : 200, {});
      }
      return json(404, { message: `fake: no route ${method} ${path}` });
    },
  };
  return f;
}
