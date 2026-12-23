import { describe, expect, it } from "vitest";
import { buildDesired, type DesiredState } from "../../src/core/desired.js";
import { ApiClient, WriteNotAllowedError } from "../../src/core/http.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import type { RunContext } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import { InviteNotAllowedError, InviteOnlyClient, inviteBody, inDomain, inviteOnlyClient, peopleClient } from "../../src/oneuptime/api-people.js";
import {
  neededPeople,
  observeMembers,
  pendingEmails,
  planMembers,
  projectPeople,
  readMembers,
  sendInvites,
  TEAM_MEMBER_KIND,
  teamEmails,
  userIdsByEmail,
} from "../../src/oneuptime/members.js";
import { monitoredExample, observedDroplet } from "../helpers.js";
import { desiredService } from "./fake-all.js";
import { SECRETS_ENV } from "./fake-oneuptime.js";
import { BASE, fakePeople, type FakePeople, TEAM_OWNERS, TEAM_VIEWERS } from "./fake-policies-members.js";

// The example checkout, opted in to monitoring: admins = admin@, ops@; shop.example.com owned by shop-team (dev@);
// staging-shop by shop-team + admins; tools.example.net by tools-owner@; worker by admins.
const ALL_NEEDED = ["admin@example.com", "dev@example.com", "ops@example.com", "tools-owner@example.com"];

async function desired(changes: Record<string, string | null> = {}): Promise<DesiredState> {
  const loaded = loadInfraFiles(await monitoredExample(changes));
  if (!loaded.config) throw new Error(JSON.stringify(loaded.diagnostics));
  const live = ["db.example.com", "shop.example.com", "tools.example.net", "worker.example.com"].map((n, i) => observedDroplet(n, { id: 100 + i }));
  return buildDesired(loaded.config, live);
}

function ctxFor(d: DesiredState, fake: FakePeople, mode: RunContext["mode"] = "check"): RunContext {
  return { mode, account: d.account, secrets: new Secrets(SECRETS_ENV), fetch: fake.fetch, allowWrites: mode === "apply", now: () => new Date(0), sleep: async () => {} };
}

const withMode = (d: DesiredState, mode: "observe" | "apply"): DesiredState => ({ ...d, account: { ...d.account, oneuptime: { ...d.account.oneuptime!, mode } } });

describe("members: observe and derived views", () => {
  it("reads every team member with the user's email, across pages, and merges a person's teams", async () => {
    const d = await desired();
    const fake = fakePeople();
    for (let i = 0; i < 120; i++) fake.addMember(`p${i}@example.com`);
    const dev = fake.addMember("dev@example.com", { teamId: TEAM_OWNERS, accepted: false });
    fake.addMember("dev@example.com", { teamId: TEAM_VIEWERS, accepted: true });
    const m = await observeMembers(ctxFor(d, fake));
    expect(m.rows).toHaveLength(122);
    expect(m.unreadable).toBe(0);
    const people = projectPeople(m);
    expect(people.get("dev@example.com")).toMatchObject({ userId: dev, accepted: true, teamIds: [TEAM_OWNERS, TEAM_VIEWERS] });
    expect(userIdsByEmail(m).get("dev@example.com")).toBe(dev);
    expect(teamEmails(m, TEAM_OWNERS)).toEqual(["dev@example.com"]);
    // Only list calls, all through the invite-only client's allowed path.
    expect(fake.calls.every((c) => c.method === "POST" && c.path === "/team-member/get-list")).toBe(true);
    expect(fake.calls.length).toBe(2);
  });

  it("holds a contradictory user relation instead of inviting or paging the wrong identity", async () => {
    const m = readMembers([
      { _id: "row", teamId: "team", userId: "one", hasAcceptedInvitation: true, user: { _id: "another", email: "dev@example.com" } },
    ]);
    expect(m.unreadable).toBe(1);
    expect(planMembers(await desiredService("live"), m).ops).toEqual([]);
  });

  it("counts rows without a readable email", () => {
    const m = readMembers([{ _id: "a", teamId: "t", userId: "u", hasAcceptedInvitation: true, user: {} }]);
    expect(m.unreadable).toBe(1);
    expect(projectPeople(m).size).toBe(0);
  });

  it("needs the service audience and admins; never invites for the linked worker separately", async () => {
    const d = await desiredService();
    expect(neededPeople(d)).toEqual([
      { email: "admin@example.com", services: [], admin: true },
      { email: "dev@example.com", services: ["shop.example.com"], admin: false },
      { email: "ops@example.com", services: [], admin: true },
    ]);
    const fake = fakePeople();
    fake.addMember("dev@example.com", { accepted: false });
    const plan = planMembers(d, await observeMembers(ctxFor(d, fake)));
    expect(plan.ops.map((o) => o.key)).toEqual(["admin@example.com", "ops@example.com"]);
    expect(plan.diagnostics.map((x) => [x.level, x.code])).toEqual([["warning", "oneuptime-invite-pending"]]);
    expect(fake.writes()).toEqual([]);
  });

  it("needs every owner of a monitored service plus admins", async () => {
    const d = await desired();
    expect(neededPeople(d).map((p) => p.email)).toEqual(ALL_NEEDED);
    expect(neededPeople(d).find((p) => p.email === "dev@example.com")).toMatchObject({ admin: false, services: ["shop.example.com", "staging-shop.example.com"] });
    expect(neededPeople(d).find((p) => p.email === "ops@example.com")?.admin).toBe(true);
  });
});

describe("members: plan", () => {
  it("invites everyone who is in no team, warns about pending ones, never removes anyone", async () => {
    const d = await desired();
    const fake = fakePeople();
    fake.addMember("admin@example.com", { teamId: TEAM_OWNERS });
    fake.addMember("ops@example.com", { accepted: false });
    fake.addMember("old-owner@example.com");
    const plan = planMembers(d, await observeMembers(ctxFor(d, fake)));
    expect(plan.ops.map((o) => [o.kind, o.action, o.key])).toEqual([
      [TEAM_MEMBER_KIND, "create", "dev@example.com"],
      [TEAM_MEMBER_KIND, "create", "tools-owner@example.com"],
    ]);
    expect(plan.ops[0]!.after).toEqual({ email: "dev@example.com", team: TEAM_VIEWERS });
    expect(plan.unchanged).toBe(2);
    expect(plan.diagnostics.map((x) => [x.level, x.code])).toEqual([
      ["warning", "oneuptime-invite-pending"],
      ["info", "oneuptime-member-unneeded"],
    ]);
    expect(plan.diagnostics[0]!.message).toContain("ops@example.com");
    expect(plan.diagnostics[1]!.message).toContain("old-owner@example.com");
    expect(plan.ops.some((o) => o.action === "delete")).toBe(false);
  });

  it("plans no invites (a warning, not an error) when some member's email can't be read", async () => {
    const d = await desired();
    const m = readMembers([{ _id: "a", teamId: TEAM_VIEWERS, userId: "u", hasAcceptedInvitation: true }]);
    const plan = planMembers(d, m);
    expect(plan.ops).toEqual([]);
    expect(plan.diagnostics.find((x) => x.code === "oneuptime-members-unreadable")?.level).toBe("warning");
    expect(plan.diagnostics.some((x) => x.level === "error")).toBe(false);
  });

  it("never invites outside email_domain", async () => {
    const d = await desired();
    const foreign = { ...d, account: { ...d.account, groups: { ...d.account.groups, admins: ["admin@example.com", "someone@example.org"] } } };
    const plan = planMembers(foreign, { rows: [], unreadable: 0 });
    expect(plan.ops.map((o) => o.key)).not.toContain("someone@example.org");
    expect(plan.diagnostics.find((x) => x.code === "oneuptime-invite-domain")?.level).toBe("error");
  });

  it("does nothing without the oneuptime section, and needs no one when nothing is monitored", async () => {
    const d = await desired({ "workers/mail-engine.yaml": null });
    const { oneuptime: _o, ...rest } = d.account;
    expect(planMembers({ ...d, account: rest }, { rows: [], unreadable: 0 }).ops).toEqual([]);
    const none = { ...d, droplets: d.droplets.map(({ monitoring: _m, ...x }) => x) };
    expect(neededPeople(none)).toEqual([]);
  });

  it("lists pending invitations", () => {
    const m = readMembers([
      { _id: "1", teamId: "t", userId: "u1", hasAcceptedInvitation: false, user: { email: "B@example.com" } },
      { _id: "2", teamId: "t", userId: "u2", hasAcceptedInvitation: true, user: { email: "a@example.com" } },
    ]);
    expect(pendingEmails(m)).toEqual(["b@example.com"]);
  });
});

describe("members: sendInvites", () => {
  it("in mode apply, the check invites exactly the missing people through POST /team-member", async () => {
    const d = await desired();
    const fake = fakePeople();
    fake.addMember("admin@example.com");
    fake.addMember("ops@example.com");
    const plan = planMembers(d, await observeMembers(ctxFor(d, fake)));
    fake.calls.length = 0;
    const res = await sendInvites(ctxFor(d, fake, "check"), plan.ops);
    expect(res.applied.map((o) => o.key)).toEqual(["dev@example.com", "tools-owner@example.com"]);
    expect(fake.writes()).toEqual([
      { method: "POST", path: "/team-member", body: inviteBody(TEAM_VIEWERS, "dev@example.com") },
      { method: "POST", path: "/team-member", body: inviteBody(TEAM_VIEWERS, "tools-owner@example.com") },
    ]);
    expect(fake.emails).toEqual(["dev@example.com", "tools-owner@example.com"]);
    // The next plan has nothing to invite; the new people are pending.
    const next = planMembers(d, await observeMembers(ctxFor(d, fake)));
    expect(next.ops).toEqual([]);
    expect(next.diagnostics.filter((x) => x.code === "oneuptime-invite-pending")).toHaveLength(2);
  });

  it("lists first: someone who joined since the plan is not invited again (no second email)", async () => {
    const d = await desired();
    const fake = fakePeople();
    const plan = planMembers(d, await observeMembers(ctxFor(d, fake)));
    expect(plan.ops).toHaveLength(4);
    fake.addMember("dev@example.com", { teamId: TEAM_OWNERS });
    const res = await sendInvites(ctxFor(d, fake), plan.ops);
    expect(res.skipped.map((s) => [s.op.key, s.reason])).toEqual([["dev@example.com", "already in the project"]]);
    expect(fake.emails).not.toContain("dev@example.com");
  });

  it("sends nothing in mode observe or in drift", async () => {
    const d = await desired();
    const fake = fakePeople();
    const plan = planMembers(d, await observeMembers(ctxFor(d, fake)));
    fake.calls.length = 0;
    const observe = await sendInvites(ctxFor(withMode(d, "observe"), fake), plan.ops);
    expect(observe.skipped).toHaveLength(4);
    const drift = await sendInvites(ctxFor(d, fake, "drift"), plan.ops);
    expect(drift.skipped).toHaveLength(4);
    expect(fake.calls).toEqual([]);
  });

  it("records a failed invite, never retries it, and still sends the others", async () => {
    const d = await desired();
    const fake = fakePeople();
    fake.addMember("admin@example.com");
    fake.addMember("ops@example.com");
    const plan = planMembers(d, await observeMembers(ctxFor(d, fake)));
    let n = 0;
    const flaky: typeof fake.fetch = async (input, init) => {
      if (init?.method === "POST" && String(input).endsWith("/api/team-member") && n++ === 0) return new Response(JSON.stringify({ message: "nope" }), { status: 500 });
      return fake.fetch(input, init);
    };
    const res = await sendInvites({ ...ctxFor(d, fake), fetch: flaky }, plan.ops);
    expect(res.failed.map((x) => x.op.key)).toEqual(["dev@example.com"]);
    expect(res.applied.map((x) => x.key)).toEqual(["tools-owner@example.com"]);
    expect(n).toBe(2);
  });
});

describe("the invite-only client", () => {
  const ACCOUNT = { teamId: TEAM_VIEWERS, emailDomain: "example.com" };
  function client(): { c: InviteOnlyClient; fake: FakePeople } {
    const fake = fakePeople();
    const inner = new ApiClient({ baseUrl: `${BASE}/api`, headers: {}, fetch: fake.fetch, allowWrites: false, name: "oneuptime" });
    return { c: new InviteOnlyClient(inner, ACCOUNT), fake };
  }

  it("allows the member list and one well-formed invite", async () => {
    const { c, fake } = client();
    await c.request("POST", "/team-member/get-list", { query: { skip: 0, limit: 10 }, body: { query: {}, select: {} }, read: true });
    await c.request("POST", "/team-member", { body: inviteBody(TEAM_VIEWERS, "new@example.com") });
    expect(fake.calls.map((x) => `${x.method} ${x.path}`)).toEqual(["POST /team-member/get-list", "POST /team-member"]);
  });

  const refused: Array<[string, string, { body?: unknown; read?: boolean; query?: Record<string, string> }]> = [
    ["GET", "/team-member/get-list", {}],
    ["POST", "/team-member/get-list", {}],
    ["PUT", "/team-member/abc", { body: { data: {} } }],
    ["DELETE", "/team-member/abc", {}],
    ["PATCH", "/team-member", { body: inviteBody(TEAM_VIEWERS, "new@example.com") }],
    ["GET", "/team-member", {}],
    ["POST", "/team-member/", { body: inviteBody(TEAM_VIEWERS, "new@example.com") }],
    ["POST", "/team-member?x=1", { body: inviteBody(TEAM_VIEWERS, "new@example.com") }],
    ["POST", "/team-member", { body: inviteBody(TEAM_VIEWERS, "new@example.com"), query: { x: "1" } }],
    ["POST", "/team-member", { body: inviteBody(TEAM_VIEWERS, "new@example.com"), read: true }],
    ["POST", "/team-member/abc/update-item", { body: { data: {} } }],
    ["GET", "/team-member/abc/update-item", {}],
    ["POST", "/team-member/abc/delete-item", {}],
    ["GET", "/team-member/abc/delete-item", {}],
    ["POST", "/team-member/abc/leave", {}],
    ["POST", "/team-member/is-user-registered", { body: { email: "new@example.com" } }],
    ["POST", "/team-member/count", { body: { query: {} }, read: true }],
    ["POST", "/monitor/get-list", { body: { query: {} }, read: true }],
    ["POST", "/monitor", { body: { data: { name: "x" } } }],
    ["POST", "/on-call-duty-policy", { body: { data: { name: "x" } } }],
    ["POST", "/team", { body: { data: { name: "x" } } }],
    ["POST", "/team-member", { body: inviteBody(TEAM_OWNERS, "new@example.com") }],
    ["POST", "/team-member", { body: inviteBody(TEAM_VIEWERS, "new@example.org") }],
    ["POST", "/team-member", { body: inviteBody(TEAM_VIEWERS, "new@sub.example.com") }],
    ["POST", "/team-member", { body: inviteBody(TEAM_VIEWERS, "not an email") }],
    ["POST", "/team-member", { body: { data: { teamId: TEAM_VIEWERS, userId: "u" }, miscDataProps: { email: "new@example.com" } } }],
    ["POST", "/team-member", { body: { data: { teamId: TEAM_VIEWERS }, miscDataProps: { email: "new@example.com", name: "x" } } }],
    ["POST", "/team-member", { body: { data: { teamId: TEAM_VIEWERS }, miscDataProps: { email: "new@example.com" }, extra: 1 } }],
    ["POST", "/team-member", { body: { data: { teamId: TEAM_VIEWERS } } }],
    ["POST", "/team-member", {}],
    ["POST", "/team-member", { body: [] }],
  ];
  it.each(refused)("refuses %s %s %j", async (method, path, opts) => {
    const { c, fake } = client();
    await expect(c.request(method, path, opts)).rejects.toBeInstanceOf(InviteNotAllowedError);
    await expect(c.get(path)).rejects.toBeInstanceOf(InviteNotAllowedError);
    expect(fake.calls).toEqual([]);
  });

  it("is built from the run's account and writes even in a read-only run", async () => {
    const d = await desired();
    const fake = fakePeople();
    const ctx = ctxFor(d, fake, "check");
    expect(ctx.allowWrites).toBe(false);
    const c = inviteOnlyClient(ctx);
    await c.request("POST", "/team-member", { body: inviteBody(TEAM_VIEWERS, "new@example.com") });
    await expect(c.request("POST", "/team-member", { body: inviteBody(TEAM_VIEWERS, "new@example.org") })).rejects.toBeInstanceOf(InviteNotAllowedError);
    // The general client of the same run stays read-only.
    await expect(peopleClient(ctx).request("POST", "/team-member", { body: inviteBody(TEAM_VIEWERS, "new@example.com") })).rejects.toBeInstanceOf(WriteNotAllowedError);
  });

  it("matches the email domain exactly", () => {
    expect(inDomain("a.b+c@example.com", "example.com")).toBe(true);
    expect(inDomain("a@example.com.evil.org", "example.com")).toBe(false);
    expect(inDomain("A@example.com", "example.com")).toBe(false);
  });
});
