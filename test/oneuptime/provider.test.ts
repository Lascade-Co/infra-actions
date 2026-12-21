// The oneuptime provider (F1.3): observe members -> policies -> monitors, one plan in that order,
// and apply routed by kind: policies first, then monitors with refs that know the new policies;
// invites never sent here. Against the in-memory OneUptime (fake data only).

import { describe, expect, it } from "vitest";
import { buildDesired, type DesiredState } from "../../src/core/desired.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import { RunResults, type PlanOp, type RunContext } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import { createOneUptimeProvider, INVITE_IN_CHECK_ONLY, MEMBERS_UNREADABLE_HOLD, monitoringPolicySet } from "../../src/oneuptime/index.js";
import { policyName } from "../../src/oneuptime/policies.js";
import { exampleWith, observedDroplet } from "../helpers.js";
import { desiredService, fakeOneUptimeAll } from "./fake-all.js";
import { SECRETS_ENV, SEVERITY_CRITICAL, SEVERITY_MINOR } from "./fake-oneuptime.js";

const EVERYONE = ["admin@example.com", "ops@example.com", "dev@example.com", "tools-owner@example.com"];

async function desired(): Promise<DesiredState> {
  const loaded = loadInfraFiles(await exampleWith({}));
  if (!loaded.config) throw new Error(JSON.stringify(loaded.diagnostics));
  const live = ["db.example.com", "shop.example.com", "tools.example.net", "worker.example.com"].map((n, i) => observedDroplet(n, { id: 100 + i }));
  return buildDesired(loaded.config, live);
}

function setup(members: readonly string[]) {
  const ou = fakeOneUptimeAll();
  for (const e of members) ou.people.addMember(e);
  return ou;
}

const ctxFor = (d: DesiredState, fetch: RunContext["fetch"], mode: RunContext["mode"] = "apply"): RunContext => ({
  mode,
  account: d.account,
  secrets: new Secrets(SECRETS_ENV),
  fetch,
  allowWrites: mode === "apply",
  now: () => new Date(0),
  sleep: async () => {},
});

const changes = (ops: PlanOp[]) => ops.filter((o) => o.action !== "report" && !o.pending);

const major = { _id: "00000000-0000-4000-8000-000000000403", name: "mAjOr", order: 2 };
function serviceSetup() {
  const ou = setup(EVERYONE.slice(0, 3));
  ou.monitors.severities.push(major);
  return ou;
}

describe("run results (read only by monitoring)", () => {
  it("publishes the verified routes only after an apply with no failed op, and withdraws them on the next observe, diff or apply", async () => {
    const d = await desiredService("live");
    const ou = serviceSetup();
    const results = new RunResults();
    const p = createOneUptimeProvider({ ...ctxFor(d, ou.fetch), results });
    const setId = d.droplets[0]!.monitoring!.ownerSetId;
    const observed = await p.observe(d);
    const plan = p.diff(d, observed);
    expect(results.oneuptimeRefs()).toBeUndefined();
    expect((await p.apply(changes(plan.ops), observed)).failed).toEqual([]);
    const routes = p.monitoringIds(setId)!;
    expect(routes).toBeDefined();
    const refs = results.oneuptimeRefs()!;
    expect(refs.monitoringIds(setId)).toEqual(routes);
    expect(refs.monitoringIds("aaaaaaaaaaaa")).toBeUndefined();
    refs.monitoringIds(setId)!.critical.policyId = "tampered";
    expect(results.oneuptimeRefs()!.monitoringIds(setId)).toEqual(routes);

    // A converged re-plan has routes at plan time; the results have none until its own apply.
    const next = await p.observe(d);
    expect(results.oneuptimeRefs()).toBeUndefined();
    const again = p.diff(d, next);
    expect(p.monitoringIds(setId)).toEqual(routes);
    expect(results.oneuptimeRefs()).toBeUndefined();
    expect((await p.apply(changes(again.ops), next)).failed).toEqual([]);
    expect(results.oneuptimeRefs()!.monitoringIds(setId)).toEqual(routes);

    // An apply that throws (no fresh plan) leaves nothing behind.
    await expect(p.apply(changes(again.ops), next)).rejects.toThrow(/fresh matching plan/);
    expect(results.oneuptimeRefs()).toBeUndefined();
  });

  it("stays unavailable after a failed policy write and when OneUptime writes are disabled", async () => {
    const d = await desiredService("live");
    const failing = serviceSetup();
    failing.people.failures.set("POST /on-call-duty-policy", 500);
    const results = new RunResults();
    const p = createOneUptimeProvider({ ...ctxFor(d, failing.fetch), results });
    const observed = await p.observe(d);
    const res = await p.apply(changes(p.diff(d, observed).ops), observed);
    expect(res.failed.length).toBeGreaterThan(0);
    expect(results.oneuptimeRefs()).toBeUndefined();

    const ou = serviceSetup();
    const disabled = createOneUptimeProvider({ ...ctxFor(d, ou.fetch), account: { ...d.account, oneuptime: { ...d.account.oneuptime!, mode: "observe" } }, results });
    const seen = await disabled.observe(d);
    const skipped = await disabled.apply(changes(disabled.diff(d, seen).ops), seen);
    expect(skipped.applied).toEqual([]);
    expect(results.oneuptimeRefs()).toBeUndefined();
    expect(ou.writes()).toEqual([]);
  });
});

describe("coordinator routing", () => {
  it("exposes only the complete re-observed IDs in the same apply, matching severity names rather than sort order", async () => {
    const d = await desiredService("live");
    const ou = serviceSetup();
    ou.monitors.severities.push({ _id: "other", name: "Urgent", order: 0 }, { _id: "extra", name: "Informational", order: 4 });
    ou.people.addMember("dev@example.com", { teamId: "another-team", accepted: false });
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch));
    const observed = await p.observe(d);
    const plan = p.diff(d, observed);
    expect(plan.diagnostics).toEqual([]);
    const node = d.droplets[0]!.monitoring!;
    expect(p.monitoringIds(node.ownerSetId)).toBeUndefined();
    expect((await p.apply(changes(plan.ops), observed)).failed).toEqual([]);
    const keys = monitoringPolicySet(node);
    const id = (key: string) => ou.people.policies.find((row) => row.name === policyName(key))!._id;
    const routes = {
      critical: { severityId: SEVERITY_CRITICAL, alertSeverityId: "alert-critical", policyId: id(node.ownerSetId) },
      major: { severityId: major._id, alertSeverityId: "alert-major", policyId: id(keys.major) },
      minor: { severityId: SEVERITY_MINOR, alertSeverityId: "alert-minor", policyId: id(keys.minor) },
    };
    expect(p.monitoringIds(node.ownerSetId)).toEqual(routes);
    expect(p.monitoringIds("aaaaaaaaaaaa")).toBeUndefined();
    expect(ou.calls.filter((c) => c.path === "/incident-severity/get-list")).toHaveLength(1);
    expect(ou.calls.filter((c) => c.path === "/alert-severity/get-list")).toEqual([{
      method: "POST", path: "/alert-severity/get-list",
      body: { query: {}, select: { _id: true, name: true, createdAt: true }, sort: { createdAt: "ASC" } },
    }]);
    expect(ou.calls.filter((c) => c.path === "/on-call-duty-policy/get-list")).toHaveLength(2);
    const next = await p.observe(d);
    expect(changes(p.diff(d, next).ops)).toEqual([]);
    expect(p.monitoringIds(node.ownerSetId)).toEqual(routes);
    ou.people.policies.push({ ...ou.people.policies[0], _id: "duplicate-policy" });
    const duplicate = p.diff(d, await p.observe(d));
    expect(duplicate.diagnostics).toContainEqual(expect.objectContaining({ level: "error", code: "oneuptime-monitoring-policies" }));
    expect(p.monitoringIds(node.ownerSetId)).toBeUndefined();
  });

  it.each(["missing", "duplicate name", "duplicate id", "reused id"])("blocks live on %s severity but does not block shadow or change its legacy monitor", async (why) => {
    const ou = setup(EVERYONE.slice(0, 3));
    if (why === "duplicate name") ou.monitors.severities.push(major, { _id: "other", name: "Major Incident", order: 4 });
    if (why === "duplicate id") ou.monitors.severities.push({ ...major, _id: SEVERITY_MINOR });
    if (why === "reused id") ou.monitors.severities.push(major, { ...major, name: "Unknown" });
    const d = await desiredService("live", true);
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch, "check"));
    const observed = await p.observe(d);
    const live = p.diff(d, observed);
    expect(live.diagnostics).toContainEqual(expect.objectContaining({ level: "error", code: "oneuptime-monitoring-severities" }));
    const shadow = await desiredService("shadow", true);
    const before = p.diff(shadow, observed);
    expect(before.diagnostics.filter((x) => x.level === "error")).toEqual([]);
    for (const droplet of shadow.droplets) delete droplet.monitoring;
    const legacy = p.diff(shadow, observed);
    expect(before.ops.filter((op) => op.kind === "monitor")).toEqual(legacy.ops.filter((op) => op.kind === "monitor"));
    expect(ou.writes()).toEqual([]);
  });

  it.each([
    "extra Major without id", "id used as name", "missing name", "numeric id", "missing count", "partial page", "unreadable row", "incomplete second page",
  ])("checks the raw incident catalog before legacy normalization: %s", async (why) => {
    const d = await desiredService("live", true);
    const ou = serviceSetup();
    const rows = ou.monitors.severities;
    if (why === "extra Major without id") rows.push({ name: "Major Incident" });
    if (why === "id used as name") rows[2] = { _id: "Major", order: 2 };
    if (why === "missing name") rows.push({ _id: "extra" });
    if (why === "numeric id") rows[2] = { ...major, _id: 42 };
    if (why === "incomplete second page") {
      for (let i = 0; i < 97; i++) rows.push({ _id: `incident-${i}`, name: `Other ${i}` });
    }
    const p = createOneUptimeProvider(ctxFor(d, async (input, init) => {
      const res = await ou.fetch(input, init);
      const url = new URL(input);
      if (!url.pathname.endsWith("/incident-severity/get-list")) return res;
      if (why === "missing count") return Response.json({ data: rows });
      if (why === "partial page") return Response.json({ count: rows.length + 1, data: rows });
      if (why === "unreadable row") return Response.json({ count: rows.length + 1, data: [...rows, null] });
      if (why === "incomplete second page") return Response.json({ count: 101, data: url.searchParams.get("skip") === "0" ? rows : [] });
      return res;
    }));
    const observed = await p.observe(d);
    const plan = p.diff(d, observed);
    expect(plan.diagnostics).toContainEqual(expect.objectContaining({ level: "error", code: "oneuptime-monitoring-severities" }));
    await expect(p.apply(changes(plan.ops), observed)).rejects.toThrow(/routing/i);
    expect(ou.writes()).toEqual([]);
    const shadow = p.diff(await desiredService("shadow", true), observed);
    expect(shadow.diagnostics).toContainEqual(expect.objectContaining({ level: "warning", code: "oneuptime-monitoring-severities" }));
    expect(shadow.diagnostics.filter((x) => x.level === "error")).toEqual([]);
    expect(shadow.ops.find((op) => op.kind === "monitor")?.ids?.incidentSeverityId).toBe(SEVERITY_CRITICAL);
    expect(ou.calls.filter((c) => c.path === "/incident-severity/get-list")).toHaveLength(why === "incomplete second page" ? 2 : 1);
  });

  it.each(["denied", "not JSON"])("an unreadable incident page (%s) holds live and warns shadow when no legacy monitor depends on it", async (why) => {
    const ou = serviceSetup();
    const d = await desiredService("live");
    const p = createOneUptimeProvider(ctxFor(d, async (input, init) => {
      const res = await ou.fetch(input, init);
      if (!new URL(input).pathname.endsWith("/incident-severity/get-list")) return res;
      return why === "denied" ? Response.json({ message: "denied" }, { status: 403 }) : new Response("not JSON");
    }));
    const observed = await p.observe(d);
    expect(p.diff(d, observed).diagnostics).toContainEqual(expect.objectContaining({ level: "error", code: "oneuptime-monitoring-severities" }));
    const shadow = p.diff(await desiredService(), observed);
    expect(shadow.diagnostics.map((x) => [x.level, x.code])).toEqual([["warning", "oneuptime-monitoring-severities"]]);
    expect(ou.calls.filter((c) => c.path === "/incident-severity/get-list")).toHaveLength(1);
    expect(ou.writes()).toEqual([]);
    // A transport failure must still stop a legacy observation, not look like an empty project.
    await expect(p.observe(await desired())).rejects.toThrow(/incident-severity/);
  });

  it("does not restore invalid incident routes on shadow policy read-back or a converged re-plan", async () => {
    const d = await desiredService("shadow", true);
    const ou = serviceSetup();
    ou.monitors.severities.push({ name: "Major Incident" });
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch));
    const setId = d.droplets[0]!.ownerSetId!;
    const observed = await p.observe(d);
    expect(observed.monitors.severities).toHaveLength(3); // legacy view still drops the unreadable row
    const result = await p.apply(changes(p.diff(d, observed).ops), observed);
    expect(result.failed).toEqual([]);
    expect(result.applied.some((op) => op.kind === "monitor")).toBe(true);
    expect(p.monitoringIds(setId)).toBeUndefined();
    expect(ou.calls.filter((c) => c.path === "/incident-severity/get-list")).toHaveLength(1);
    const live = await desiredService("live", true);
    const next = p.diff(live, await p.observe(live));
    expect(changes(next.ops)).toEqual([]);
    expect(next.diagnostics).toContainEqual(expect.objectContaining({ level: "error", code: "oneuptime-monitoring-severities" }));
    expect(p.monitoringIds(setId)).toBeUndefined();
  });

  it.each([
    "missing label", "duplicate label", "duplicate id", "reused incident id", "unreadable id", "unreadable label", "non-string id",
    "unsafe id", "oversize id", "incident label", "unsafe incident id", "incomplete list", "denied read",
  ])("requires an independent, complete alert severity mapping for live: %s", async (why) => {
    const ou = serviceSetup();
    const alerts = ou.monitors.alertSeverities;
    if (why === "missing label") alerts.pop();
    if (why === "duplicate label") alerts.push({ _id: "also-major", name: "MAJOR Alert" });
    if (why === "duplicate id") alerts[0]!._id = "ALERT-major";
    if (why === "reused incident id") alerts[0]!._id = major._id;
    if (why === "unreadable id") alerts.push({ name: "Critical" });
    if (why === "unreadable label") alerts.push({ _id: "extra" });
    if (why === "non-string id") alerts[0]!._id = 123;
    if (why === "unsafe id") alerts[0]!._id = "../private-value";
    if (why === "oversize id") alerts[0]!._id = "a".repeat(65);
    if (why === "incident label") alerts[0]!.name = "Minor Incident";
    if (why === "unsafe incident id") ou.monitors.severities[1]!._id = "not/an/id";
    if (why === "denied read") ou.monitors.failures.set("POST /api/alert-severity/get-list", 403);
    const d = await desiredService("live");
    const p = createOneUptimeProvider(ctxFor(d, async (input, init) => {
      const res = await ou.fetch(input, init);
      if (why === "incomplete list" && new URL(input).pathname.endsWith("/alert-severity/get-list")) {
        return Response.json({ count: 4, data: alerts });
      }
      return res;
    }));
    const observed = await p.observe(d);
    const plan = p.diff(d, observed);
    expect(plan.diagnostics).toContainEqual(expect.objectContaining({ level: "error", code: "oneuptime-monitoring-severities" }));
    expect(JSON.stringify(plan.diagnostics)).not.toContain("private-value");
    expect(p.monitoringIds(d.droplets[0]!.ownerSetId!)).toBeUndefined();
    await expect(p.apply(changes(plan.ops), observed)).rejects.toThrow(/routing/i);
    const shadow = p.diff(await desiredService(), observed);
    expect(shadow.diagnostics).toContainEqual(expect.objectContaining({ level: "warning", code: "oneuptime-monitoring-severities" }));
    expect(shadow.diagnostics.filter((x) => x.level === "error")).toEqual([]);
    expect(ou.writes()).toEqual([]);
  });

  it.each(["alert-major", "../unsafe"])("blocks a colliding or unsafe policy id before creating other levels (%s)", async (id) => {
    const d = await desiredService("live");
    const ou = serviceSetup();
    const setId = d.droplets[0]!.ownerSetId!;
    ou.people.policies.push({ _id: id, name: policyName(setId), description: `managed-by:infra-sync ${setId}` });
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch));
    const observed = await p.observe(d);
    const plan = p.diff(d, observed);
    expect(plan.diagnostics).toContainEqual(expect.objectContaining({ level: "error", code: "oneuptime-monitoring-policies" }));
    await expect(p.apply(changes(plan.ops), observed)).rejects.toThrow(/routing/i);
    expect(ou.writes()).toEqual([]);
  });

  it.each([
    ["missing count", [0]], ["over cap", [0]], ["wrong offset", [0]], ["dropped row", [0]], ["unreadable id", [0]],
    ["unsafe id", [0]], ["duplicate id", [0, 100]], ["duplicate level", [0, 100]], ["changed count", [0, 100]], ["missing next count", [0, 100]],
  ] as const)("stops alert pagination on the first unverifiable full page: %s", async (why, expected) => {
    const ou = serviceSetup();
    for (let i = 0; i < 198; i++) ou.monitors.alertSeverities.push({ _id: `alert-${i}`, name: `Other ${i}` });
    const d = await desiredService("live");
    const p = createOneUptimeProvider(ctxFor(d, async (input, init) => {
      const res = await ou.fetch(input, init);
      if (!new URL(input).pathname.endsWith("/alert-severity/get-list")) return res;
      const page = await res.json() as { count?: number; skip: number; data: unknown[] };
      if (why === "missing count" || (why === "missing next count" && page.skip === 100)) delete page.count;
      if (why === "changed count" && page.skip === 100) page.count = 202;
      if (why === "over cap") page.count = 10001;
      if (why === "wrong offset") page.skip++;
      if (why === "dropped row") page.data[5] = null;
      if (why === "unreadable id") page.data[5] = { name: "Other" };
      if (why === "unsafe id") page.data[5] = { _id: "../unsafe", name: "Other" };
      if (why === "duplicate id" && page.skip === 100) page.data[5] = { _id: "ALERT-major", name: "Other" };
      if (why === "duplicate level" && page.skip === 100) page.data[5] = { _id: "other", name: "Major Alert" };
      return Response.json(page);
    }, "check"));
    const observed = await p.observe(d);
    const plan = p.diff(d, observed);
    const lists = ou.monitors.calls.filter((c) => c.path === "/api/alert-severity/get-list");
    expect(lists.map((c) => Number(c.query.skip))).toEqual(expected);
    expect(observed.alertSeverities).toEqual([]);
    expect(plan.diagnostics).toContainEqual(expect.objectContaining({ level: "error", code: "oneuptime-monitoring-severities" }));
    expect(ou.writes()).toEqual([]);
  });

  it("finishes valid alert pages and preserves legacy incident pagination even without counts", async () => {
    const ou = serviceSetup();
    for (let i = 0; i < 98; i++) {
      ou.monitors.alertSeverities.unshift({ _id: `alert-${i}`, name: "Other" });
      ou.monitors.severities.push({ _id: `incident-${i}`, name: `Other ${i}`, order: 4 });
    }
    const d = await desiredService("live");
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch, "check"));
    const observed = await p.observe(d);
    expect(p.diff(d, observed).diagnostics).toEqual([]);
    expect(ou.calls.filter((c) => c.path === "/alert-severity/get-list")).toHaveLength(2);
    const legacy = await desired();
    ou.calls.length = 0;
    const old = createOneUptimeProvider(ctxFor(legacy, async (input, init) => {
      const res = await ou.fetch(input, init);
      if (!new URL(input).pathname.endsWith("/incident-severity/get-list")) return res;
      return Response.json({ data: ((await res.json()) as { data: unknown[] }).data });
    }, "check"));
    expect((await old.observe(legacy)).monitors.severities).toHaveLength(101);
    expect(ou.calls.filter((c) => c.path === "/incident-severity/get-list")).toHaveLength(2);
    expect(ou.calls.some((c) => c.path === "/alert-severity/get-list")).toBe(false);
    expect(ou.writes()).toEqual([]);
  });

  it("never reads alert severities for legacy runs, and a monitored check reads all pages without writing", async () => {
    const ou = serviceSetup();
    const legacy = await desired();
    const p = createOneUptimeProvider(ctxFor(legacy, ou.fetch, "check"));
    p.diff(legacy, await p.observe(legacy));
    expect(ou.calls.some((c) => c.path.includes("alert-severity"))).toBe(false);
    const d = await desiredService("live");
    for (let i = 0; i < 97; i++) ou.monitors.alertSeverities.push({ _id: `extra-${i}`, name: `Other ${i}` });
    ou.monitors.alertSeverities.push({ _id: "ambiguous", name: "Minor" });
    const plan = p.diff(d, await p.observe(d));
    expect(ou.calls.filter((c) => c.path === "/alert-severity/get-list")).toHaveLength(2);
    expect(plan.diagnostics).toContainEqual(expect.objectContaining({ level: "error", code: "oneuptime-monitoring-severities" }));
    expect(ou.writes()).toEqual([]);
  });

  it.each(["missing owner", "pending owner", "missing admin", "pending admin", "unreadable", "ambiguous email", "ambiguous user"])("blocks live on %s", async (why) => {
    const d = await desiredService("live");
    const ou = serviceSetup();
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch, "check"));
    const observed = await p.observe(d);
    const { rows } = observed.members;
    const target = rows.find((r) => r.email === (why.endsWith("admin") ? "ops@example.com" : "dev@example.com"))!;
    if (why.startsWith("missing")) rows.splice(rows.indexOf(target), 1);
    if (why.startsWith("pending")) target.accepted = false;
    if (why === "unreadable") observed.members.unreadable++;
    if (why === "ambiguous email") rows.push({ ...target, id: "row-2", userId: "other-user" });
    if (why === "ambiguous user") rows.push({ ...target, id: "row-2", email: "other@example.com" });
    const plan = p.diff(d, observed);
    expect(plan.diagnostics).toContainEqual(expect.objectContaining({ level: "error", code: "oneuptime-monitoring-members" }));
    expect(p.monitoringIds(d.droplets[0]!.ownerSetId!)).toBeUndefined();
    expect(ou.writes()).toEqual([]);
  });

  it("refuses a blocked live plan before any write, even if apply is called directly", async () => {
    const d = await desiredService("live");
    const ou = serviceSetup();
    ou.people.teamMembers[0]!.hasAcceptedInvitation = false;
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch));
    const observed = await p.observe(d);
    const plan = p.diff(d, observed);
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(p.apply(changes(plan.ops), observed)).rejects.toThrow(/routing/i);
      expect(ou.writes()).toEqual([]);
    }
  });

  it("binds writes to one successful diff and its observed snapshot, not an older plan", async () => {
    const d = await desiredService("live");
    const ou = serviceSetup();
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch));
    const observed = await p.observe(d);
    const ops = changes(p.diff(d, observed).ops);
    await expect(p.apply(ops, structuredClone(observed))).rejects.toThrow(/plan/i);
    await expect(p.apply(ops, observed)).rejects.toThrow(/plan/i);
    p.diff(d, observed);
    await expect(p.apply(ops, observed)).rejects.toThrow(/plan/i);
    expect(ou.writes()).toEqual([]);
    const next = changes(p.diff(d, observed).ops);
    expect((await p.apply(next, observed)).failed).toEqual([]);
    const writes = ou.writes().length;
    expect(writes).toBeGreaterThan(0);
    await expect(p.apply(next, observed)).rejects.toThrow(/plan/i);
    expect(ou.writes()).toHaveLength(writes);
  });

  it("holds pending legacy monitors if the shadow policy read-back loses a member email", async () => {
    const d = await desiredService("shadow", true);
    const ou = serviceSetup();
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch));
    const observed = await p.observe(d);
    const ops = changes(p.diff(d, observed).ops);
    // Even an unrelated unreadable team row must trigger the membership hold.
    ou.people.users.delete(ou.people.teamMembers[0]!.userId);
    const res = await p.apply(ops, observed);
    expect(ou.calls.filter((c) => c.path === "/team-member/get-list")).toHaveLength(2);
    expect(res.applied.map((op) => op.kind)).toEqual(["on-call-policy", "on-call-policy", "on-call-policy"]);
    expect(res.skipped).toEqual([{ op: expect.objectContaining({ kind: "monitor" }), reason: MEMBERS_UNREADABLE_HOLD }]);
    expect(ou.writes().filter((c) => c.path.startsWith("/monitor"))).toEqual([]);
    expect(p.monitoringIds(d.droplets[0]!.ownerSetId!)).toBeUndefined();
  });

  it("does not wire a legacy monitor to a policy still targeting the old owner id", async () => {
    const d = await desiredService("shadow", true);
    const ou = serviceSetup();
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch));
    const observed = await p.observe(d);
    const ops = changes(p.diff(d, observed).ops);
    const owner = ou.people.teamMembers.find((r) => ou.people.users.get(r.userId) === "dev@example.com")!;
    owner.userId = "replacement";
    ou.people.users.set(owner.userId, "dev@example.com");
    const result = await p.apply(ops, observed);
    expect(result.skipped.map((s) => s.op.kind)).toEqual(["monitor"]);
    expect(ou.writes().filter((c) => c.path.startsWith("/monitor"))).toEqual([]);
  });

  it.each(["unchanged", "replaced"])("applies the approved owner-only repair only if the Critical policy scope still matches (%s)", async (policy) => {
    const d = await desiredService("shadow", true);
    const legacy = structuredClone(d);
    for (const droplet of legacy.droplets) delete droplet.monitoring;
    const ou = serviceSetup();
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch));
    const first = await p.observe(legacy);
    expect((await p.apply(changes(p.diff(legacy, first).ops), first)).failed).toEqual([]);

    ou.monitors.ownerUsers.length = 0;
    ou.calls.length = 0;
    const observed = await p.observe(d);
    const ops = changes(p.diff(d, observed).ops);
    const update = ops.find((op) => op.kind === "monitor")!;
    expect(update).toMatchObject({ action: "update", ids: { changes: "owners" } });
    if (policy === "unchanged") {
      const result = await p.apply(ops, observed);
      expect(result.applied).toContain(update);
      expect(ou.writes().filter((c) => c.path.startsWith("/monitor")).map((c) => c.path)).toEqual(["/monitor-owner-user"]);
      return;
    }
    // A valid replacement is discovered only after creating Major and Minor.
    const critical = ou.people.policies[0]!;
    for (const row of [...ou.people.rules, ...ou.people.ruleUsers]) {
      if (row.onCallDutyPolicyId === critical._id) row.onCallDutyPolicyId = "new-critical";
    }
    critical._id = "new-critical";
    const result = await p.apply(ops, observed);
    expect(result.applied.map((op) => op.kind)).toEqual(["on-call-policy", "on-call-policy"]);
    expect(result.skipped).toEqual([{ op: update, reason: expect.stringMatching(/re-plan/) }]);
    expect(ou.writes().filter((c) => c.path.startsWith("/monitor"))).toEqual([]);
    const next = await p.observe(d);
    const authorized = changes(p.diff(d, next).ops);
    expect(authorized.map((op) => op.ids?.changes)).toEqual(["monitor,owners"]);
    expect((await p.apply(authorized, next)).failed).toEqual([]);
    expect(changes(p.diff(d, await p.observe(d)).ops)).toEqual([]);
  });

  it("uses verified read-back user and policy ids for legacy monitors rather than stale create responses", async () => {
    const d = await desiredService("shadow", true);
    const ou = serviceSetup();
    const setId = d.droplets[0]!.ownerSetId!;
    const p = createOneUptimeProvider(ctxFor(d, async (input, init) => {
      if (new URL(input).pathname.endsWith("/team-member/get-list") && ou.people.policies.length) {
        const critical = ou.people.policies.find((row) => row.name === policyName(setId))!;
        const owner = ou.people.teamMembers.find((r) => ou.people.users.get(r.userId) === "dev@example.com")!;
        for (const row of [...ou.people.rules, ...ou.people.ruleUsers]) {
          if (row.onCallDutyPolicyId === critical._id) row.onCallDutyPolicyId = "verified-policy";
          if (row.userId === owner.userId) row.userId = "verified-owner";
        }
        critical._id = "verified-policy";
        owner.userId = "verified-owner";
        ou.people.users.set(owner.userId, "dev@example.com");
      }
      return ou.fetch(input, init);
    }));
    const observed = await p.observe(d);
    const res = await p.apply(changes(p.diff(d, observed).ops), observed);
    expect(res.failed).toEqual([]);
    expect(p.monitoringIds(setId)?.critical.policyId).toBe("verified-policy");
    expect(ou.writes().find((c) => c.path === "/monitor")?.body.miscDataProps.ownerUsers).toEqual(["verified-owner"]);
    expect(changes(p.diff(d, await p.observe(d)).ops)).toEqual([]);
  });

  it("does not publish routes when a policy create succeeded but the expected users are not present on read-back", async () => {
    const d = await desiredService("live");
    const ou = serviceSetup();
    const p = createOneUptimeProvider(ctxFor(d, async (input, init) => {
      const response = await ou.fetch(input, init);
      if (new URL(input).pathname.endsWith("/on-call-duty-policy-escalation-rule-user")) ou.people.ruleUsers.pop();
      return response;
    }));
    const observed = await p.observe(d);
    const plan = p.diff(d, observed);
    await expect(p.apply(changes(plan.ops), observed)).rejects.toThrow(/routing/i);
    expect(p.monitoringIds(d.droplets[0]!.ownerSetId!)).toBeUndefined();
  });

  it("cannot enable live without OneUptime, and observe mode never writes the proposed policies", async () => {
    const ou = serviceSetup();
    const d = await desiredService("live");
    delete d.account.oneuptime;
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch));
    expect(p.diff(d, await p.observe(d)).diagnostics).toContainEqual(expect.objectContaining({ level: "error" }));
    const shadow = await desiredService();
    shadow.account.oneuptime!.mode = "observe";
    const readOnly = createOneUptimeProvider(ctxFor(shadow, ou.fetch));
    const observed = await readOnly.observe(shadow);
    const plan = readOnly.diff(shadow, observed);
    expect(changes(plan.ops)).toHaveLength(3);
    expect((await readOnly.apply(changes(plan.ops), observed)).applied).toEqual([]);
    expect(ou.writes()).toEqual([]);
  });
});

describe("oneuptime provider", () => {
  it("observes members, then policies, then monitors, read-only", async () => {
    const d = await desired();
    const ou = setup(EVERYONE);
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch, "check"));
    await p.observe(d);
    const lists = ou.calls.map((c) => c.path);
    expect(lists.indexOf("/team-member/get-list")).toBeLessThan(lists.indexOf("/on-call-duty-policy/get-list"));
    expect(lists.indexOf("/on-call-duty-policy-escalation-rule-user/get-list")).toBeLessThan(lists.indexOf("/monitor/get-list"));
    expect(ou.writes()).toEqual([]);
  });

  it("plans invites, then policies, then monitors; monitors page the policy created in this apply", async () => {
    const d = await desired();
    const ou = setup(EVERYONE.slice(0, 2));
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch, "check"));
    const plan = p.diff(d, await p.observe(d));
    const kinds = plan.ops.map((o) => o.kind);
    expect(kinds.lastIndexOf("team-member")).toBeLessThan(kinds.indexOf("on-call-policy"));
    expect(kinds.lastIndexOf("on-call-policy")).toBeLessThan(kinds.indexOf("monitor"));
    expect(plan.ops.filter((o) => o.kind === "team-member").map((o) => o.key)).toEqual(["dev@example.com", "tools-owner@example.com"]);
    expect(plan.ops.find((o) => o.key === "shop.example.com/healthcheck/")!.reason).toContain("(policy created in this apply)");
    expect(plan.diagnostics.map((x) => x.code)).not.toContain("oneuptime-owners-not-wired");
  });

  it("apply routes by kind: every policy write before the first monitor write, invites skipped, monitors page the new ids", async () => {
    const d = await desired();
    const ou = setup(EVERYONE);
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch));
    const observed = await p.observe(d);
    const plan = p.diff(d, observed);
    const invite = { ...plan.ops[0]!, kind: "team-member" as const, key: "new@example.com", action: "create" as const };
    const res = await p.apply([invite, ...changes(plan.ops)], observed);
    expect(res.failed).toEqual([]);
    expect(res.skipped).toEqual([{ op: invite, reason: INVITE_IN_CHECK_ONLY }]);
    const writes = ou.writes().map((c) => `${c.method} ${c.path}`);
    expect(writes.some((x) => x.startsWith("POST /team-member"))).toBe(false);
    const lastPolicy = Math.max(...writes.flatMap((x, i) => (x.includes("on-call-duty-policy") ? [i] : [])));
    expect(writes.findIndex((x) => x.startsWith("POST /monitor"))).toBeGreaterThan(lastPolicy);
    expect(res.applied.map((o) => o.kind).filter((k, i, a) => a.indexOf(k) === i)).toEqual(["on-call-policy", "monitor"]);
    // A second plan finds nothing to do.
    const again = p.diff(d, await p.observe(d));
    expect(changes(again.ops)).toEqual([]);
  });

  it("a failed policy write skips every monitor (none would page a missing policy)", async () => {
    const d = await desired();
    const ou = setup(EVERYONE);
    ou.people.failures.set("POST /on-call-duty-policy", 500);
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch));
    const observed = await p.observe(d);
    const plan = p.diff(d, observed);
    const res = await p.apply(changes(plan.ops), observed);
    expect(res.failed).toHaveLength(1);
    const monitorSkips = res.skipped.filter((s) => s.op.kind === "monitor");
    expect(monitorSkips.length).toBe(changes(plan.ops).filter((o) => o.kind === "monitor").length);
    expect(monitorSkips[0]!.reason).toBe("an on-call policy change failed; no monitor was changed");
    expect(ou.writes().filter((c) => c.path.startsWith("/monitor"))).toEqual([]);
  });

  it("while a member's email can't be read: no invite, no policy change, monitor changes held (warnings, no error)", async () => {
    const d = await desired();
    const ou = setup(EVERYONE.slice(0, 3));
    ou.people.teamMembers.push({ _id: "row-unreadable", teamId: "t", userId: "u-unknown", hasAcceptedInvitation: true }); // no user email in the fake
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch, "check"));
    const plan = p.diff(d, await p.observe(d));
    expect(changes(plan.ops)).toEqual([]);
    const held = plan.ops.filter((o) => o.kind === "monitor" && o.heldAction);
    expect(held.length).toBeGreaterThan(0);
    expect(held[0]!.reason.startsWith(`${MEMBERS_UNREADABLE_HOLD}, would create: `)).toBe(true);
    expect(plan.diagnostics.filter((x) => x.level === "error")).toEqual([]);
    expect(plan.diagnostics.map((x) => x.code)).toEqual(expect.arrayContaining(["oneuptime-members-unreadable", "oneuptime-policies-blocked", "oneuptime-monitors-held"]));
  });

  it("without the oneuptime section plans nothing and reads nothing", async () => {
    const d = await desired();
    const { oneuptime: _o, ...account } = d.account;
    const bare = { ...d, account };
    const ou = setup([]);
    const p = createOneUptimeProvider(ctxFor(bare, ou.fetch, "check"));
    const plan = p.diff(bare, await p.observe(bare));
    expect(plan.ops).toEqual([]);
    expect(plan.diagnostics.map((x) => x.code)).toEqual(["oneuptime-not-configured"]);
    expect(ou.calls).toEqual([]);
  });
});
