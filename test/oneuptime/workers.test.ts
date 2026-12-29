// A monitored Worker is a service like a monitored droplet: its owners are invited and get on-call policies, and
// its routing is published. Fake data only (the example's mail-engine Worker, invented names).

import { describe, expect, it } from "vitest";
import { buildDesired, type DesiredState } from "../../src/core/desired.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import { RunResults, type PlanOp, type RunContext } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import { createOneUptimeProvider } from "../../src/oneuptime/index.js";
import { neededPeople } from "../../src/oneuptime/members.js";
import { EDGE_PROFILE, exampleFiles, observedDroplet } from "../helpers.js";
import { fakeOneUptimeAll } from "./fake-all.js";
import { SECRETS_ENV } from "./fake-oneuptime.js";

const OWNERS = ["dev@example.com"];
const ADMINS = ["admin@example.com", "ops@example.com"];
const SERVICE = "mail-engine.worker.internal";

/** A checkout of the example's account and Worker profile, with the mail-engine Worker (owned by shop-team) and,
 * when asked, a monitored droplet with the same owners. */
async function desired({ worker = true, droplet = false } = {}): Promise<DesiredState> {
  const example = await exampleFiles();
  const { config, diagnostics } = loadInfraFiles({
    "account.yaml": example["account.yaml"]!,
    "monitoring/worker.yaml": example["monitoring/worker.yaml"]!,
    ...(worker ? { "workers/mail-engine.yaml": "name: mail-engine\nrepo: https://github.com/example-org/app\nowners: [shop-team]\nmonitoring: worker\n" } : {}),
    ...(droplet ? {
      "monitoring/web.yaml": EDGE_PROFILE,
      "droplets/shop.example.com.yaml": "name: shop.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\nowners: [shop-team]\nweb: { access: { '/': [everyone] } }\nmonitoring: { profile: web, mode: shadow }\n",
    } : {}),
  });
  if (!config) throw new Error(JSON.stringify(diagnostics));
  return buildDesired(config, config.droplets.map(({ file }) => observedDroplet(file.name)));
}

function setup(members: readonly string[]) {
  const ou = fakeOneUptimeAll();
  ou.monitors.severities.push({ _id: "00000000-0000-4000-8000-000000000403", name: "Major", order: 2 });
  for (const e of members) ou.people.addMember(e);
  return ou;
}

const ctxFor = (d: DesiredState, fetch: RunContext["fetch"], mode: RunContext["mode"] = "apply"): RunContext => ({
  mode, account: d.account, secrets: new Secrets(SECRETS_ENV), fetch, allowWrites: mode === "apply", now: () => new Date(0), sleep: async () => {},
});

const changes = (ops: PlanOp[]) => ops.filter((o) => o.action !== "report" && !o.pending);
const policyOps = (ops: PlanOp[]) => ops.filter((o) => o.kind === "on-call-policy");

async function planned(d: DesiredState, members: readonly string[]) {
  const ou = setup(members);
  const p = createOneUptimeProvider(ctxFor(d, ou.fetch, "check"));
  const observed = await p.observe(d);
  return { ou, p, observed, plan: p.diff(d, observed) };
}

describe("a monitored Worker's owners and routing", () => {
  it("a checkout whose only monitored service is a Worker reads severities, invites its owners and plans three policies", async () => {
    const d = await desired();
    const { ou, observed, plan } = await planned(d, []);
    expect(observed.incidentSeverities).toHaveLength(3);
    expect(observed.alertSeverities).toHaveLength(3);
    expect(ou.calls.filter((c) => c.path.endsWith("-severity/get-list"))).toHaveLength(2);
    const invites = plan.ops.filter((o) => o.kind === "team-member");
    expect(invites.map((o) => [o.action, o.key])).toEqual([...ADMINS, ...OWNERS].sort().map((e) => ["create", e]));
    expect(invites.find((o) => o.key === OWNERS[0])!.reason).toContain("dev@example.com owns mail-engine and is not in");
    expect(policyOps(plan.ops).map((o) => [o.action, o.reason])).toEqual(Array(3).fill(["create", "owner set of mail-engine has no on-call policy"]));
    expect(JSON.stringify(plan)).not.toContain(SERVICE);
  });

  it("a droplet and a Worker with the same owners share one policy set, and its reason names both", async () => {
    const alone = await planned(await desired({ worker: false, droplet: true }), [...ADMINS, ...OWNERS]);
    const d = await desired({ droplet: true });
    const both = await planned(d, [...ADMINS, ...OWNERS]);
    expect(policyOps(both.plan.ops)).toHaveLength(3);
    const written = (ops: PlanOp[]) => policyOps(ops).map(({ key, action, after }) => ({ key, action, after }));
    expect(written(both.plan.ops)).toEqual(written(alone.plan.ops));
    expect(policyOps(both.plan.ops).map((o) => o.reason)).toEqual(Array(3).fill("owner set of shop.example.com, mail-engine has no on-call policy"));
    expect(neededPeople(d).find((p) => p.email === OWNERS[0])).toEqual({ email: OWNERS[0], admin: false, services: ["shop.example.com", "mail-engine"] });
  });

  it("a live Worker whose owner hasn't accepted is an error that names the Worker, not mail-engine.worker.internal", async () => {
    const d = await desired();
    const ou = setup(ADMINS);
    ou.people.addMember(OWNERS[0]!, { accepted: false });
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch, "check"));
    const plan = p.diff(d, await p.observe(d));
    const error = plan.diagnostics.find((x) => x.code === "oneuptime-monitoring-members")!;
    expect(error).toEqual({
      code: "oneuptime-monitoring-members", level: "error", file: "workers/mail-engine.yaml",
      message: "mail-engine: live monitoring requires readable, unambiguous and accepted OneUptime membership for all service owners and admins",
    });
    expect(plan.diagnostics).toContainEqual(expect.objectContaining({ code: "oneuptime-invite-pending", message: expect.stringContaining("(owns mail-engine)") }));
    expect(JSON.stringify(plan)).not.toContain(SERVICE);
    expect(p.monitoringIds(d.workers[0]!.ownerSetId!)).toBeUndefined();
  });

  it.each([
    ["with oneuptime.mode observe", (d: DesiredState) => ({ ...d.account.oneuptime!, mode: "observe" as const })],
    ["without a oneuptime section", () => undefined],
  ])("a live Worker %s is an error that names the plain Worker", async (_, oneuptime) => {
    const d = await desired();
    const off = { ...d, account: { ...d.account, oneuptime: oneuptime(d) } } as DesiredState;
    const { plan } = await planned(off, [...ADMINS, ...OWNERS]);
    expect(plan.diagnostics.filter((x) => x.code === "oneuptime-monitoring-disabled")).toEqual([{
      code: "oneuptime-monitoring-disabled", level: "error", file: "workers/mail-engine.yaml",
      message: "mail-engine: live monitoring requires OneUptime configured in apply mode",
    }]);
  });

  it("apply publishes the Worker's routing after reading the policies back", async () => {
    const d = await desired();
    const ou = setup([...ADMINS, ...OWNERS]);
    const results = new RunResults();
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch), results);
    const setId = d.workers[0]!.ownerSetId!;
    const observed = await p.observe(d);
    const plan = p.diff(d, observed);
    expect(plan.diagnostics).toEqual([]);
    expect(p.monitoringIds(setId)).toBeUndefined();
    expect((await p.apply(changes(plan.ops), observed)).failed).toEqual([]);
    expect(ou.calls.filter((c) => c.path === "/on-call-duty-policy/get-list")).toHaveLength(2);
    expect(results.oneuptimeRefs()!.monitoringIds(setId)).toEqual(p.monitoringIds(setId));
    expect(p.monitoringIds(setId)!.critical.policyId).toBe(ou.people.policies[0]!._id);
  });

  it("apply stops when a live Worker's routing can't be verified on reading the policies back", async () => {
    const d = await desired();
    const ou = setup([...ADMINS, ...OWNERS]);
    const results = new RunResults();
    const p = createOneUptimeProvider(ctxFor(d, async (input, init) => {
      // The owner's membership stops being accepted while the policies are being written.
      if (init?.method === "POST" && new URL(input).pathname === "/api/on-call-duty-policy") {
        for (const m of ou.people.teamMembers) m.hasAcceptedInvitation = false;
      }
      return ou.fetch(input, init);
    }), results);
    const observed = await p.observe(d);
    await expect(p.apply(changes(p.diff(d, observed).ops), observed)).rejects.toThrow(/routing could not be verified/);
    expect(results.oneuptimeRefs()).toBeUndefined();
  });
});
