import { describe, expect, it } from "vitest";
import { DNS_COMMENT_MARKER } from "../../src/core/constants.js";
import { buildDesired, type DesiredState } from "../../src/core/desired.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import type { RunContext } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import { observeMembers } from "../../src/oneuptime/members.js";
import {
  applyPolicies,
  buildRefs,
  ESCALATE_AFTER_MINUTES,
  monitoringPolicySet,
  observePolicies,
  ownedSetId,
  planPolicies,
  POLICY_KIND,
  policyDescription,
  policyName,
  REPEAT_TIMES,
  wantedSets,
} from "../../src/oneuptime/policies.js";
import { NO_REFS, refsFrom } from "../../src/oneuptime/refs.js";
import { monitoredExample, observedDroplet } from "../helpers.js";
import { desiredService } from "./fake-all.js";
import { SECRETS_ENV } from "./fake-oneuptime.js";
import { fakeId, fakePeople, type FakePeople, TEAM_OWNERS } from "./fake-policies-members.js";

const ADMINS = ["admin@example.com", "ops@example.com"];
const EVERYONE = [...ADMINS, "dev@example.com", "tools-owner@example.com"];

async function desired(changes: Record<string, string | null> = {}): Promise<DesiredState> {
  const loaded = loadInfraFiles(await monitoredExample(changes));
  if (!loaded.config) throw new Error(JSON.stringify(loaded.diagnostics));
  const live = ["db.example.com", "shop.example.com", "tools.example.net", "worker.example.com"].map((n, i) => observedDroplet(n, { id: 100 + i }));
  return buildDesired(loaded.config, live);
}

function ctxFor(d: DesiredState, fake: FakePeople, mode: RunContext["mode"] = "apply"): RunContext {
  return { mode, account: d.account, secrets: new Secrets(SECRETS_ENV), fetch: fake.fetch, allowWrites: mode === "apply", now: () => new Date(0), sleep: async () => {} };
}

const setOf = (d: DesiredState, droplet: string): string => d.droplets.find((x) => x.name === droplet)!.ownerSetId!;

async function plan(d: DesiredState, fake: FakePeople) {
  const ctx = ctxFor(d, fake);
  const members = await observeMembers(ctx);
  const policies = await observePolicies(ctx);
  return { members, policies, plan: planPolicies(d, policies, members) };
}

/** Plans and applies; returns the plan. */
async function converge(d: DesiredState, fake: FakePeople) {
  const p = await plan(d, fake);
  const res = await applyPolicies(ctxFor(d, fake), p.plan.ops);
  expect(res.failed).toEqual([]);
  return p;
}

function fakeWith(emails: readonly string[]): FakePeople {
  const fake = fakePeople();
  for (const e of emails) fake.addMember(e);
  return fake;
}

/** The fake's policy for a set, as rules -> emails. */
function stored(fake: FakePeople, setId: string) {
  const p = fake.policies.find((x) => x.name === policyName(setId))!;
  const rules = fake.rules.filter((r) => r.onCallDutyPolicyId === p._id).sort((a, b) => a.order - b.order);
  return {
    policy: p,
    rules: rules.map((r) => ({
      order: r.order,
      name: r.name,
      after: r.escalateAfterInMinutes,
      users: fake.ruleUsers
        .filter((u) => u.onCallDutyPolicyEscalationRuleId === r._id)
        .map((u) => fake.users.get(u.userId))
        .sort(),
    })),
  };
}

describe("on-call policies: ownership", () => {
  it("owns a policy only by the marker as the description's first word", () => {
    const id = "0123456789ab";
    expect(ownedSetId(`${DNS_COMMENT_MARKER} ${id} pages a@example.com`, "anything")).toBe(id);
    expect(ownedSetId(`${DNS_COMMENT_MARKER}`, policyName(id))).toBe(id);
    expect(ownedSetId(`${DNS_COMMENT_MARKER} not-a-set`, "hand made")).toBe("");
    expect(ownedSetId(`${DNS_COMMENT_MARKER}2 ${id}`, policyName(id))).toBeUndefined();
    expect(ownedSetId(`made by hand ${DNS_COMMENT_MARKER} ${id}`, policyName(id))).toBeUndefined();
    expect(ownedSetId(undefined, policyName(id))).toBeUndefined();
  });

  it("three keys (Critical, Major, Minor) per distinct owner set of a monitored service", async () => {
    const d = await desired();
    const sets = wantedSets(d);
    const monitored = d.droplets.filter((x) => x.monitoring);
    expect(monitored).toHaveLength(4);
    expect(sets.size).toBe(3 * new Set(monitored.map((x) => x.ownerSetId)).size);
    expect(sets.get(setOf(d, "shop.example.com"))?.owners).toEqual(["dev@example.com"]);
  });
});

describe("monitoring policies", () => {
  it("records all three successful creates in refs and never substitutes a missing route", async () => {
    const d = await desiredService();
    const node = d.droplets[0]!.monitoring!;
    const keys = monitoringPolicySet(node);
    const fake = fakeWith(EVERYONE);
    const p = await plan(d, fake);
    const severities = ["Critical", "Major", "Minor"].map((name, order) => ({ name, id: `s${order}`, order }));
    const alerts = ["Minor", "Major", "Critical"].map((name, order) => ({ name, id: `a${order}` }));
    const refs = buildRefs(p.members, p.policies, severities, alerts);
    expect(NO_REFS.monitoringIds(node.ownerSetId)).toBeUndefined();
    expect(refs.monitoringIds(node.ownerSetId)).toBeUndefined();
    await applyPolicies(ctxFor(d, fake), p.plan.ops, { refs });
    const ids = {
      critical: { severityId: "s0", alertSeverityId: "a2", policyId: stored(fake, keys.critical).policy._id },
      major: { severityId: "s1", alertSeverityId: "a1", policyId: stored(fake, keys.major).policy._id },
      minor: { severityId: "s2", alertSeverityId: "a0", policyId: stored(fake, keys.minor).policy._id },
    };
    expect(refs.monitoringIds(node.ownerSetId)).toEqual(ids);
    expect(refs.policyIdForSet(node.ownerSetId)).toBe(ids.critical.policyId);
    const map = { [keys.critical]: ids.critical.policyId, [keys.major]: ids.major.policyId };
    expect(refsFrom(map, {}, severities, alerts).monitoringIds(node.ownerSetId)).toBeUndefined();
    const complete = { ...map, [keys.minor]: ids.minor.policyId };
    expect(refsFrom(complete, {}, severities, alerts).monitoringIds(node.ownerSetId)).toEqual(ids);
    expect(refsFrom(complete, {}, severities).monitoringIds(node.ownerSetId)).toBeUndefined();
    expect(refsFrom(complete, {}, severities, severities).monitoringIds(node.ownerSetId)).toBeUndefined();
    expect(refsFrom({ ...map, [keys.minor]: "../unsafe" }, {}, severities, alerts).monitoringIds(node.ownerSetId)).toBeUndefined();
    expect(refsFrom({ ...map, [keys.minor]: "a0" }, {}, severities, alerts).monitoringIds(node.ownerSetId)).toBeUndefined();
  });

  it("minor_does_not_escalate", async () => {
    const d = await desiredService();
    const fake = fakeWith(EVERYONE);
    const keys = monitoringPolicySet(d.droplets[0]!.monitoring!);
    const { plan } = await converge(d, fake);
    expect(plan.ops.find((op) => op.key === keys.minor)?.after).toMatchObject({ repeat: false, repeatTimes: 0 });
    const minor = stored(fake, keys.minor);
    expect(minor.rules).toEqual([expect.objectContaining({ name: "Owners", users: ["dev@example.com"] })]);
    expect(minor.policy).toMatchObject({ repeatPolicyIfNoOneAcknowledges: false, repeatPolicyIfNoOneAcknowledgesNoOfTimes: 0 });
  });

  it("major_defers_admins", async () => {
    const d = await desiredService();
    const fake = fakeWith(EVERYONE);
    const keys = monitoringPolicySet(d.droplets[0]!.monitoring!);
    await converge(d, fake);
    const major = stored(fake, keys.major);
    expect(major.rules).toEqual([
      { order: 1, name: "Owners", after: 30, users: ["dev@example.com"] },
      expect.objectContaining({ order: 2, name: "Admins", users: ADMINS }),
    ]);
    expect(major.policy).toMatchObject({ repeatPolicyIfNoOneAcknowledges: false, repeatPolicyIfNoOneAcknowledgesNoOfTimes: 0 });
    major.policy.repeatPolicyIfNoOneAcknowledges = true;
    major.policy.repeatPolicyIfNoOneAcknowledgesNoOfTimes = 3;
    expect((await converge(d, fake)).plan.ops.map((o) => [o.key, o.action])).toEqual([[keys.major, "update"]]);
    expect((await plan(d, fake)).plan.ops).toEqual([]);
  });

  it("owner_is_admin", async () => {
    const d = await desiredService();
    d.account.groups.admins = ["dev@example.com"];
    const fake = fakeWith(EVERYONE);
    await converge(d, fake);
    expect(fake.policies).toHaveLength(3);
    for (const p of fake.policies) {
      expect(fake.rules.filter((r) => r.onCallDutyPolicyId === p._id)).toEqual([expect.objectContaining({ name: "Owners" })]);
    }
  });

  it("Major escalates to the remaining admins without changing Critical's existing admin rule", async () => {
    const d = await desiredService();
    d.account.groups.admins = ["dev@example.com", "ops@example.com"];
    const fake = fakeWith(EVERYONE);
    await converge(d, fake);
    const keys = monitoringPolicySet(d.droplets[0]!.monitoring!);
    expect(stored(fake, keys.major).rules[1]!.users).toEqual(["ops@example.com"]);
    expect(stored(fake, keys.critical).rules[1]!.users).toEqual(["dev@example.com", "ops@example.com"]);
  });

  it("keeps a Critical policy that already exists unmodified, adds the missing levels, and only reports all three on opt-out", async () => {
    const d = await desiredService();
    const fake = fakeWith(EVERYONE);
    await converge(d, fake);
    const setId = setOf(d, "shop.example.com");
    const keys = monitoringPolicySet(d.droplets[0]!.monitoring!);
    expect(keys.critical).toBe(setId);
    expect(monitoringPolicySet(d.droplets[1]!.monitoring!)).toEqual(keys);
    // What an owner set of the retired monitors has: Critical alone.
    fake.policies.splice(0, fake.policies.length, ...fake.policies.filter((p) => p.name === policyName(setId)));
    const critical = structuredClone(stored(fake, setId));
    fake.calls.length = 0;
    const added = await converge(d, fake);
    expect(added.plan.ops.map((op) => [op.action, op.key])).toEqual([["create", keys.major], ["create", keys.minor]]);
    expect(new Set(fake.policies.map((p) => p.description.split(" ")[0])).size).toBe(3);
    expect(stored(fake, setId)).toEqual(critical);
    expect(fake.writes().every((c) => c.method === "POST")).toBe(true);
    expect((await plan(d, fake)).plan.ops).toEqual([]);
    const optedOut = structuredClone(d);
    for (const droplet of optedOut.droplets) delete droplet.monitoring;
    fake.calls.length = 0;
    const removed = await converge(optedOut, fake);
    expect(removed.plan.ops.map((op) => [op.action, op.key])).toEqual([["report", keys.critical], ["report", keys.major], ["report", keys.minor]]);
    expect(fake.writes()).toEqual([]);
  });
});

describe("on-call policies: plan and apply", () => {
  it("creates the policies of each owner set; Critical pages owners at once, admins after 15 min, 3 repeats; then nothing to do", async () => {
    const d = await desired();
    const fake = fakeWith(EVERYONE);
    const first = await converge(d, fake);
    const sets = [...wantedSets(d).keys()].sort();
    expect(first.plan.ops.map((o) => [o.kind, o.action, o.key])).toEqual(sets.map((s) => [POLICY_KIND, "create", s]));
    expect(first.plan.diagnostics).toEqual([]);

    const shop = stored(fake, setOf(d, "shop.example.com"));
    expect(shop.policy).toMatchObject({
      description: policyDescription(setOf(d, "shop.example.com"), ["dev@example.com"], true),
      repeatPolicyIfNoOneAcknowledges: true,
      repeatPolicyIfNoOneAcknowledgesNoOfTimes: REPEAT_TIMES,
    });
    expect(shop.policy.description.startsWith(`${DNS_COMMENT_MARKER} `)).toBe(true);
    expect(shop.rules).toEqual([
      { order: 1, name: "Owners", after: ESCALATE_AFTER_MINUTES, users: ["dev@example.com"] },
      { order: 2, name: "Admins", after: ESCALATE_AFTER_MINUTES, users: ADMINS },
    ]);
    // Owners include every admin: one level only.
    expect(stored(fake, setOf(d, "staging-shop.example.com")).rules).toEqual([
      { order: 1, name: "Owners", after: ESCALATE_AFTER_MINUTES, users: ["admin@example.com", "dev@example.com", "ops@example.com"] },
    ]);

    const again = await plan(d, fake);
    expect(again.plan.ops).toEqual([]);
    expect(again.plan.unchanged).toBe(sets.length);
    const refs = buildRefs(again.members, again.policies);
    expect(refs.policyIdForSet(setOf(d, "shop.example.com"))).toBe(shop.policy._id);
    expect(refs.userIdForEmail("DEV@example.com")).toBe([...fake.users].find(([, e]) => e === "dev@example.com")![0]);
    expect(refs.policyIdForSet("ffffffffffff")).toBeUndefined();
  });

  it("records created policies in the refs during apply", async () => {
    const d = await desired();
    const fake = fakeWith(EVERYONE);
    const p = await plan(d, fake);
    const refs = buildRefs(p.members, p.policies);
    const shopSet = setOf(d, "shop.example.com");
    expect(refs.policyIdForSet(shopSet)).toBeUndefined();
    await applyPolicies(ctxFor(d, fake), p.plan.ops, { refs });
    expect(refs.policyIdForSet(shopSet)).toBe(stored(fake, shopSet).policy._id);
  });

  it("leaves out owners who are no project member yet (warning) and adds them on a later apply", async () => {
    const d = await desired();
    const fake = fakeWith(ADMINS.concat("dev@example.com"));
    const first = await converge(d, fake);
    const toolsSet = setOf(d, "tools.example.net");
    expect(first.plan.diagnostics.map((x) => [x.level, x.code])).toEqual(Array(3).fill(["warning", "oneuptime-policy-user-missing"]));
    expect(first.plan.diagnostics[0]!.message).toContain("tools-owner@example.com");
    expect(stored(fake, toolsSet).rules[0]!.users).toEqual([]);

    fake.addMember("tools-owner@example.com", { accepted: false });
    fake.calls.length = 0;
    const second = await converge(d, fake);
    const toolsKeys = [toolsSet, `${toolsSet}:major`, `${toolsSet}:minor`];
    expect(second.plan.ops.map((o) => [o.action, o.key])).toEqual(toolsKeys.map((k) => ["update", k]));
    expect(fake.writes().map((c) => `${c.method} ${c.path}`)).toEqual(Array(3).fill("POST /on-call-duty-policy-escalation-rule-user"));
    for (const k of toolsKeys) expect(stored(fake, k).rules[0]!.users).toEqual(["tools-owner@example.com"]);
    expect((await plan(d, fake)).plan.ops).toEqual([]);
  });

  it("drops rule 2 when the owners come to include every admin, and adds it back", async () => {
    const d = await desired();
    const fake = fakeWith(EVERYONE);
    await converge(d, fake);
    const shopSet = setOf(d, "shop.example.com");
    const fewer = { ...d, account: { ...d.account, groups: { ...d.account.groups, admins: ["dev@example.com"] } } };
    fake.calls.length = 0;
    const p = await converge(fewer, fake);
    const shopOp = p.plan.ops.find((o) => o.key === shopSet)!;
    expect(shopOp.action).toBe("update");
    expect(stored(fake, shopSet).rules.map((r) => r.name)).toEqual(["Owners"]);
    expect(fake.writes().some((c) => c.method === "DELETE" && c.path.startsWith("/on-call-duty-policy/"))).toBe(false);
    expect((await plan(fewer, fake)).plan.ops).toEqual([]);

    await converge(d, fake);
    expect(stored(fake, shopSet).rules.map((r) => [r.order, r.name, r.users])).toEqual([
      [1, "Owners", ["dev@example.com"]],
      [2, "Admins", ADMINS],
    ]);
    expect((await plan(d, fake)).plan.ops).toEqual([]);
  });

  it("puts hand edits back: fields, rule timing, extra and duplicate users, changing only what differs", async () => {
    const d = await desired();
    const fake = fakeWith([...EVERYONE, "extra@example.com"]);
    await converge(d, fake);
    const shopSet = setOf(d, "shop.example.com");
    const s = stored(fake, shopSet);
    const pid = s.policy._id;
    s.policy.repeatPolicyIfNoOneAcknowledgesNoOfTimes = 1;
    const rule1 = fake.rules.find((r) => r.onCallDutyPolicyId === pid && r.order === 1)!;
    rule1.escalateAfterInMinutes = 30;
    const extraUser = [...fake.users].find(([, e]) => e === "extra@example.com")![0];
    const devUser = [...fake.users].find(([, e]) => e === "dev@example.com")![0];
    fake.ruleUsers.push({ _id: fakeId(), onCallDutyPolicyId: pid, onCallDutyPolicyEscalationRuleId: rule1._id, userId: extraUser });
    fake.ruleUsers.push({ _id: fakeId(), onCallDutyPolicyId: pid, onCallDutyPolicyEscalationRuleId: rule1._id, userId: devUser });

    fake.calls.length = 0;
    const p = await converge(d, fake);
    expect(p.plan.ops.map((o) => [o.action, o.key])).toEqual([["update", shopSet]]);
    expect(p.plan.ops[0]!.reason).toMatch(/repeatTimes, rule 1/);
    expect(fake.writes().map((c) => `${c.method} ${c.path.replace(/[0-9a-f-]{36}/, ":id")}`)).toEqual([
      "PUT /on-call-duty-policy/:id",
      "PUT /on-call-duty-policy-escalation-rule/:id",
      "DELETE /on-call-duty-policy-escalation-rule-user/:id",
      "DELETE /on-call-duty-policy-escalation-rule-user/:id",
    ]);
    expect(stored(fake, shopSet).rules[0]).toEqual({ order: 1, name: "Owners", after: ESCALATE_AFTER_MINUTES, users: ["dev@example.com"] });
    expect((await plan(d, fake)).plan.ops).toEqual([]);
  });

  it("reports owned policies no service needs, duplicates and hand-renumbered rules; never touches foreign ones", async () => {
    const d = await desired();
    const fake = fakeWith(EVERYONE);
    await converge(d, fake);
    const shopSet = setOf(d, "shop.example.com");
    const toolsSet = setOf(d, "tools.example.net");
    fake.policies.push({ _id: fakeId(), name: policyName("aaaaaaaaaaaa"), description: `${DNS_COMMENT_MARKER} aaaaaaaaaaaa pages gone@example.com` });
    fake.policies.push({ _id: "ffffffff-0000-4000-8000-000000000001", name: "copy", description: `${DNS_COMMENT_MARKER} ${shopSet} copy` });
    fake.policies.push({ _id: fakeId(), name: "hand made", description: "pages the night shift" });
    fake.policies.push({ _id: fakeId(), name: policyName("bbbbbbbbbbbb"), description: `${DNS_COMMENT_MARKER}2 bbbbbbbbbbbb` });
    const tools = stored(fake, toolsSet);
    fake.rules.find((r) => r.onCallDutyPolicyId === tools.policy._id && r.order === 2)!.order = 3;

    fake.calls.length = 0;
    const p = await plan(d, fake);
    expect(p.policies.foreignCount).toBe(2);
    expect(p.plan.ops.map((o) => [o.action, o.key])).toEqual([
      ["report", "aaaaaaaaaaaa"],
      ["report", shopSet],
      ["report", toolsSet],
    ].sort((a, b) => a[1]!.localeCompare(b[1]!)));
    const reasons = Object.fromEntries(p.plan.ops.map((o) => [o.key, o.reason]));
    expect(reasons["aaaaaaaaaaaa"]).toMatch(/no monitored service/);
    expect(reasons[shopSet]).toMatch(/duplicate/);
    expect(reasons[toolsSet]).toMatch(/renumbered by hand/);
    const res = await applyPolicies(ctxFor(d, fake), p.plan.ops);
    expect(res.applied).toEqual([]);
    expect(fake.writes()).toEqual([]);
  });

  it("writes nothing in mode observe", async () => {
    const d = await desired();
    const observe = { ...d, account: { ...d.account, oneuptime: { ...d.account.oneuptime!, mode: "observe" as const } } };
    const fake = fakeWith(EVERYONE);
    const p = await plan(observe, fake);
    expect(p.plan.ops.length).toBeGreaterThan(0);
    const res = await applyPolicies(ctxFor(observe, fake), p.plan.ops);
    expect(res.skipped.every((s) => /observe/.test(s.reason))).toBe(true);
    expect(fake.writes()).toEqual([]);
  });

  it("stops at the first failure, and a half-made policy is completed by the next apply", async () => {
    const d = await desired();
    const fake = fakeWith(EVERYONE);
    const p = await plan(d, fake);
    fake.failures.set("POST /on-call-duty-policy-escalation-rule", 500);
    const res = await applyPolicies(ctxFor(d, fake), p.plan.ops);
    expect(res.failed).toHaveLength(1);
    expect(res.skipped).toHaveLength(p.plan.ops.length - 1);
    expect(fake.policies).toHaveLength(1);
    fake.failures.clear();
    const healed = await converge(d, fake);
    expect(healed.plan.ops.filter((o) => o.action === "update")).toHaveLength(1);
    expect((await plan(d, fake)).plan.ops).toEqual([]);
  });

  it("changes no policy while some member's email can't be read (fails closed)", async () => {
    const d = await desired();
    const fake = fakeWith(EVERYONE);
    await converge(d, fake);
    const p = await plan(d, fake);
    const blind = { ...p.members, rows: p.members.rows.map((r) => (r.email === "dev@example.com" ? { ...r, email: undefined } : r)), unreadable: 1 };
    const again = planPolicies(d, p.policies, blind as typeof p.members);
    expect(again.ops).toEqual([]);
    expect(again.diagnostics.map((x) => [x.level, x.code])).toEqual([["warning", "oneuptime-policies-blocked"]]);
  });

  it("plans nothing without the oneuptime section", async () => {
    const d = await desired();
    const { oneuptime: _o, ...rest } = d.account;
    expect(planPolicies({ ...d, account: rest }, { owned: [], foreignCount: 0 }, { rows: [], unreadable: 0 }).ops).toEqual([]);
  });

  it("an owner in another team only is still a user for the policy", async () => {
    const d = await desired();
    const fake = fakeWith(ADMINS.concat("tools-owner@example.com"));
    fake.addMember("dev@example.com", { teamId: TEAM_OWNERS });
    const p = await converge(d, fake);
    expect(p.plan.diagnostics).toEqual([]);
    expect(stored(fake, setOf(d, "shop.example.com")).rules[0]!.users).toEqual(["dev@example.com"]);
  });
});
