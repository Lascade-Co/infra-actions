// The oneuptime provider (F1.3): observe members -> policies -> monitors, one plan in that order,
// and apply routed by kind: policies first, then monitors with refs that know the new policies;
// invites never sent here. Against the in-memory OneUptime (fake data only).

import { describe, expect, it } from "vitest";
import { buildDesired, type DesiredState } from "../../src/core/desired.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import type { PlanOp, RunContext } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import { createOneUptimeProvider, INVITE_IN_CHECK_ONLY, MEMBERS_UNREADABLE_HOLD } from "../../src/oneuptime/index.js";
import { exampleWith, observedDroplet } from "../helpers.js";
import { fakeOneUptimeAll } from "./fake-all.js";
import { SECRETS_ENV } from "./fake-oneuptime.js";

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
