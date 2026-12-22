import { beforeEach, describe, expect, it } from "vitest";
import { buildDesired, type DesiredState } from "../../src/core/desired.js";
import { WriteNotAllowedError } from "../../src/core/http.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import type { ObservedDroplet } from "../../src/core/observed.js";
import type { PlanOp, RunContext } from "../../src/core/plan.js";
import { MissingSecretError, Secrets } from "../../src/core/secrets.js";
import { CRITERION, monitorData, type MonitorWant, PAGE_SIZE, PROBE_SETTLE_MS } from "../../src/oneuptime/api.js";
import {
  applyMonitors,
  createMonitorsProvider,
  EMPTY_OBSERVED,
  monitorDescription,
  NO_REFS,
  observeMonitors,
  type OneUptimeObserved,
  type OneUptimeRefs,
  ownedKey,
  planMonitors,
  projectIds,
  refsFrom,
} from "../../src/oneuptime/index.js";
import { exampleWith, observedDroplet } from "../helpers.js";
import type { FakeMonitorRows } from "./fake-monitor-rows.js";
import {
  BASE,
  fakeOneUptime,
  type FakeOneUptime,
  POLICY_ID,
  PROJECT_ID,
  reserialise,
  SECRETS_ENV,
  SEVERITY_CRITICAL,
  SEVERITY_MINOR,
  STATUS_OFFLINE,
  STATUS_OPERATIONAL,
} from "./fake-oneuptime.js";

type Fake = FakeOneUptime & FakeMonitorRows;
const fakeMonitors = (): Fake => fakeOneUptime() as Fake;

// The example checkout's monitors (defaults applied):
//   shop.example.com/healthcheck/ (origin), shop.example.net/healthcheck/ (brand), owners shop-team
//   staging-shop.example.com/healthcheck/ (staff site, "/healthcheck/": [everyone]), owners shop-team + admins
//   tools.example.net/api/health (explicit monitor, accept app 404), owner tools-owner@ (not a user below)
//   health:worker.example.com (health: http 8080/healthz on its private IP, region nyc1's probe), owners admins
const EXAMPLE_KEYS = [
  "health:worker.example.com",
  "shop.example.com/healthcheck/",
  "shop.example.net/healthcheck/",
  "staging-shop.example.com/healthcheck/",
  "tools.example.net/api/health",
];
const PROBE_NYC1 = "00000000-0000-4000-8000-000000000204"; // examples/infra/account.yaml
const PROBE_OTHER = "00000000-0000-4000-8000-000000000299";
const USER = { admin: "00000000-0000-4000-c000-000000000001", ops: "00000000-0000-4000-c000-000000000002", dev: "00000000-0000-4000-c000-000000000003" };
const STRANGER = "00000000-0000-4000-c000-000000000009";
const USERS = { "admin@example.com": USER.admin, "ops@example.com": USER.ops, "dev@example.com": USER.dev };
const policyId = (n: number) => `00000000-0000-4000-d000-${String(n).padStart(12, "0")}`;

async function desired(changes: Record<string, string | null> = {}, live?: ObservedDroplet[]): Promise<DesiredState> {
  const loaded = loadInfraFiles(await exampleWith(changes));
  if (!loaded.config) throw new Error(JSON.stringify(loaded.diagnostics));
  const observed = live ?? ["db.example.com", "shop.example.com", "tools.example.net", "worker.example.com"].map((n, i) => observedDroplet(n, { id: 100 + i }));
  return buildDesired(loaded.config, observed);
}

const setOf = (d: DesiredState, droplet: string): string => d.droplets.find((x) => x.name === droplet)!.ownerSetId!;

/** Refs with a policy for every owner set except those of `without` droplets. */
function refsFor(d: DesiredState, without: string[] = []): OneUptimeRefs {
  const policies: Record<string, string> = {};
  let n = 0;
  for (const x of d.droplets) if (x.ownerSetId && !without.includes(x.name) && !policies[x.ownerSetId]) policies[x.ownerSetId] = policyId(++n);
  return refsFrom(policies, USERS);
}

function ctxFor(d: DesiredState, fake: FakeOneUptime, mode: RunContext["mode"] = "check", env: Record<string, string> = SECRETS_ENV, sleeps?: number[]): RunContext {
  return {
    mode,
    account: d.account,
    secrets: new Secrets(env),
    fetch: fake.fetch,
    allowWrites: mode === "apply",
    now: () => new Date(0),
    sleep: async (ms) => {
      sleeps?.push(ms);
    },
  };
}

const ids = (n: number) => `00000000-0000-4000-a000-${String(n).padStart(12, "0")}`;
let seq = 0;
const newId = () => ids(++seq);
const PROJECT = { operationalStatusId: STATUS_OPERATIONAL, offlineStatusId: STATUS_OFFLINE, incidentSeverityId: SEVERITY_CRITICAL };

/** A site monitor the tool would have made for `key`, as the server stores it. */
function ownedRow(
  d: DesiredState,
  key: string,
  over: { acceptApp404?: boolean; url?: string; policies?: string[]; id?: string; type?: string; criteriaDescription?: string } = {},
): Record<string, any> {
  const droplet = d.droplets.find((x) => x.monitors.some((m) => `${m.hostname}${m.path}` === key))!;
  const m = droplet.monitors.find((x) => `${x.hostname}${x.path}` === key)!;
  const want: MonitorWant = {
    name: m.title,
    description: monitorDescription(key, droplet.source),
    type: "Website",
    target: { kind: "url", url: over.url ?? `https://${key}` },
    acceptApp404: over.acceptApp404 ?? m.acceptApp404,
    incidentTitle: m.title,
    onCallPolicyIds: over.policies ?? [],
  };
  const data = monitorData(want, PROJECT, {}, newId, true) as Record<string, any>;
  if (over.criteriaDescription !== undefined) {
    for (const c of data.monitorSteps.value.monitorStepsInstanceArray[0].value.monitorCriteria.value.monitorCriteriaInstanceArray) c.value.description = over.criteriaDescription;
  }
  return { _id: over.id ?? newId(), ...reserialise({ ...data, monitorType: over.type ?? data["monitorType"] }) };
}

const step0 = (data: any) => data.monitorSteps.value.monitorStepsInstanceArray[0].value;
const crit = (data: any) => step0(data).monitorCriteria.value.monitorCriteriaInstanceArray.map((c: any) => c.value);
const oid = (v: string) => ({ _type: "ObjectID", value: v });

describe("oneuptime observe", () => {
  let fake: Fake;
  beforeEach(() => {
    fake = fakeMonitors();
  });

  it("reads through Access with the API key, read-only, with an explicit select", async () => {
    const d = await desired();
    await observeMonitors(ctxFor(d, fake));
    expect(fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /api/monitor/get-list",
      "POST /api/monitor-status/get-list",
      "POST /api/incident-severity/get-list",
      "POST /api/monitor-owner-user/get-list",
      "POST /api/monitor-probe/get-list",
    ]);
    for (const c of fake.calls) {
      expect(c.headers).toMatchObject({
        "cf-access-client-id": SECRETS_ENV.ONEUP_ACCESS_CLIENT_ID,
        "cf-access-client-secret": SECRETS_ENV.ONEUP_ACCESS_CLIENT_SECRET,
        apikey: SECRETS_ENV.ONEUPTIME_API_KEY,
        projectid: PROJECT_ID,
      });
      expect(c.query).toEqual({ skip: "0", limit: String(PAGE_SIZE) });
    }
    expect(fake.calls[0]!.body).toMatchObject({ query: {}, select: { _id: true, name: true, description: true, monitorType: true, monitorSteps: true, monitoringInterval: true } });
    expect(fake.calls[3]!.body.select).toEqual({ _id: true, monitorId: true, userId: true, createdAt: true });
    expect(fake.calls[4]!.body.select).toEqual({ _id: true, monitorId: true, probeId: true, isEnabled: true, createdAt: true });
    // OneUptime 11.6.2 needs the sort field selected (DISTINCT paging with a relation select).
    for (const c of fake.calls) expect((c.body.select as Record<string, unknown>)["createdAt"]).toBe(true);
  });

  it("pages through long lists", async () => {
    const d = await desired();
    for (let i = 0; i < 230; i++) fake.monitors.push({ _id: ids(5000 + i), name: `foreign ${i}`, description: "made by hand" });
    const o = await observeMonitors(ctxFor(d, fake));
    expect(o.foreignCount).toBe(230);
    expect(fake.calls.filter((c) => c.path === "/api/monitor/get-list").map((c) => c.query["skip"])).toEqual(["0", "100", "200"]);
  });

  it("owns only monitors whose description starts with the marker word; keeps only their owner and probe rows", async () => {
    const d = await desired();
    fake.monitors.push(
      ownedRow(d, "shop.example.com/healthcheck/", { id: ids(1) }),
      { _id: ids(2), name: "legacy.example.com/", description: "managed-by:infra-sync" },
      { _id: ids(3), name: "x", description: "managed-by:infra-sync2 other tool" },
      { _id: ids(4), name: "y", description: "see managed-by:infra-sync" },
      { _id: ids(5), name: "z" },
    );
    fake.ownerUsers.push(
      { _id: ids(20), monitorId: oid(ids(1)), userId: oid(USER.dev) },
      { _id: ids(21), monitorId: oid(ids(5)), userId: oid(USER.dev) },
    );
    fake.monitorProbes.push(
      { _id: ids(30), monitorId: oid(ids(1)), probeId: oid(PROBE_NYC1), isEnabled: false },
      { _id: ids(31), monitorId: oid(ids(3)), probeId: oid(PROBE_NYC1), isEnabled: true },
    );
    const o = await observeMonitors(ctxFor(d, fake));
    expect(o.owned.map((m) => [m.id, m.key, m.type])).toEqual([
      [ids(1), "shop.example.com/healthcheck/", "Website"],
      [ids(2), "legacy.example.com/", ""],
    ]);
    expect(o.owned[0]!.url).toBe("https://shop.example.com/healthcheck/");
    expect(o.foreignCount).toBe(3);
    expect(o.statuses.map((s) => s.name).sort()).toEqual(["Degraded", "Offline", "Operational"]);
    expect(o.ownerUsers).toEqual([{ id: ids(20), monitorId: ids(1), userId: USER.dev }]);
    expect(o.monitorProbes).toEqual([{ id: ids(30), monitorId: ids(1), probeId: PROBE_NYC1, enabled: false }]);
  });

  it("does nothing without account.oneuptime", async () => {
    const d = await desired();
    const { oneuptime: _, ...account } = d.account;
    const o = await observeMonitors({ ...ctxFor(d, fake), account, secrets: new Secrets({}) });
    expect(o).toEqual(EMPTY_OBSERVED);
    expect(fake.calls).toEqual([]);
  });

  it("fails naming the missing variable, never a value", async () => {
    const d = await desired();
    const p = observeMonitors(ctxFor(d, fake, "check", { ONEUPTIME_API_KEY: SECRETS_ENV.ONEUPTIME_API_KEY }));
    await expect(p).rejects.toBeInstanceOf(MissingSecretError);
    await expect(p).rejects.toThrow("ONEUP_ACCESS_CLIENT_ID");
    expect(fake.calls).toEqual([]);
  });

  it("ownedKey reads the key after the marker (a site key or health:<droplet>), else the name", () => {
    expect(ownedKey("managed-by:infra-sync a.example.com/x (droplets/a.example.com.yaml)", "n")).toBe("a.example.com/x");
    expect(ownedKey("managed-by:infra-sync health:worker.example.com (droplets/worker.example.com.yaml)", "n")).toBe("health:worker.example.com");
    expect(ownedKey("managed-by:infra-sync", "n")).toBe("n");
    expect(ownedKey("managed-by:infra-sync note: paused for maintenance", "a.example.com/")).toBe("a.example.com/");
    expect(ownedKey("managed-by:infra-syncx", "n")).toBeUndefined();
    expect(ownedKey(undefined, "n")).toBeUndefined();
  });
});

describe("oneuptime plan: site monitors", () => {
  let fake: Fake;
  beforeEach(() => {
    fake = fakeMonitors();
  });
  const observe = async (d: DesiredState) => observeMonitors(ctxFor(d, fake));

  it("gives brand monitors the least severe incident severity and the origin the most severe", async () => {
    const d = await desired();
    const plan = planMonitors(d, await observe(d));
    const sev = (key: string) => plan.ops.find((o) => o.key === key)!.ids!["incidentSeverityId"];
    expect(sev("shop.example.com/healthcheck/")).toBe(SEVERITY_CRITICAL);
    expect(sev("shop.example.net/healthcheck/")).toBe(SEVERITY_MINOR);
    const brand = plan.ops.find((o) => o.key === "shop.example.net/healthcheck/")!;
    expect(JSON.stringify(brand.after)).toContain("Minor Incident");
    expect(Object.keys(brand.ids!)).not.toContain("minorSeverityId");
  });

  it("creates one Website monitor per name, named and titled after the droplet and role", async () => {
    const d = await desired();
    const plan = planMonitors(d, await observe(d), refsFor(d));
    expect(plan.ops.map((o) => [o.action, o.key, o.droplet, (o.after as { name: string }).name])).toEqual([
      ["create", "health:worker.example.com", "worker.example.com", "worker.example.com: health check failed"],
      ["create", "shop.example.com/healthcheck/", "shop.example.com", "shop.example.com: origin down"],
      ["create", "shop.example.net/healthcheck/", "shop.example.com", "shop.example.com: shop.example.net failed"],
      ["create", "staging-shop.example.com/healthcheck/", "staging-shop.example.com", "staging-shop.example.com: origin down"],
      ["create", "tools.example.net/api/health", "tools.example.net", "tools.example.net: origin down"],
    ]);
    const shop = plan.ops[1]!;
    const set = setOf(d, "shop.example.com");
    expect(shop).toMatchObject({ provider: "oneuptime", module: "oneuptime", kind: "monitor", before: null });
    expect(shop.ids).toEqual({ ...PROJECT, ownerSetId: set });
    expect(shop.after).toEqual({
      name: "shop.example.com: origin down",
      description: "managed-by:infra-sync shop.example.com/healthcheck/ (droplets/shop.example.com.yaml; edits made here are overwritten)",
      type: "Website",
      interval: "* * * * *",
      url: "https://shop.example.com/healthcheck/",
      method: "GET",
      followRedirects: false,
      requestTimeoutMs: 10000,
      retryCount: 2,
      acceptApp404: false,
      incidentTitle: "shop.example.com: origin down",
      onCall: [`owners ${set}`],
      owners: ["dev@example.com"],
      defaultStatus: "Operational",
      steps: 1,
      criteria: [
        `${CRITERION.online} [All]: Response Status Code Greater Than Or Equal To 200; Response Status Code Less Than 400 -> status Operational`,
        `${CRITERION.offline} [Any]: Is Online False (All Values over 3 min); Response Status Code Greater Than Or Equal To 400 (All Values over 3 min); Response Status Code Less Than 200 (All Values over 3 min) -> status Offline -> incident "shop.example.com: origin down" (Critical Incident, auto-resolve, on-call owners ${set})`,
      ],
    });
    expect(plan.unchanged).toBe(0);
  });

  it("says when the owner set's policy is created in this apply", async () => {
    const d = await desired();
    const plan = planMonitors(d, await observe(d), refsFor(d, ["staging-shop.example.com"]));
    const op = plan.ops.find((o) => o.key === "staging-shop.example.com/healthcheck/")!;
    const set = setOf(d, "staging-shop.example.com");
    expect(op.reason).toBe(`droplets/staging-shop.example.com.yaml declares a monitor for https://staging-shop.example.com/healthcheck/; pages owners ${set} (policy created in this apply)`);
    expect((op.after as { onCall: string[] }).onCall).toEqual([`owners ${set} (policy created in this apply)`]);
    expect(op.ids).toMatchObject({ ownerSetId: set });
  });

  it("leaves out owners who aren't users yet, with a warning naming them and the count", async () => {
    const d = await desired();
    const plan = planMonitors(d, await observe(d), refsFor(d));
    const tools = plan.ops.find((o) => o.droplet === "tools.example.net")!;
    expect((tools.after as { owners: string[] }).owners).toEqual([]);
    expect(plan.diagnostics).toEqual([
      expect.objectContaining({
        level: "warning",
        code: "monitor-owners-not-users",
        droplet: "tools.example.net",
        message: expect.stringContaining("1 of 1 owner(s) of tools.example.net are not users in the OneUptime project yet (tools-owner@example.com)"),
      }),
    ]);
  });

  it("without refs (not wired yet): pages no policy, leaves owners alone, and says so", async () => {
    const d = await desired();
    const plan = planMonitors(d, await observe(d));
    const shop = plan.ops.find((o) => o.key === "shop.example.com/healthcheck/")!;
    expect((shop.after as { onCall: string[] }).onCall).toEqual([]);
    expect(shop.after).not.toHaveProperty("owners");
    expect(shop.ids).not.toHaveProperty("ownerSetId");
    expect(plan.diagnostics).toEqual([expect.objectContaining({ level: "info", code: "oneuptime-owners-not-wired" })]);
  });

  it("accepts the app's 404 before the offline criteria, and only with a body that is not a Cloudflare error", async () => {
    const d = await desired();
    const plan = planMonitors(d, await observe(d), refsFor(d));
    const tools = plan.ops.find((o) => o.key === "tools.example.net/api/health")!.after as { acceptApp404: boolean; criteria: string[] };
    expect(tools.acceptApp404).toBe(true);
    expect(tools.criteria[0]).toBe(
      `${CRITERION.app404} [All]: Response Status Code Equal To 404; Response Body Not Contains error code: 1 -> status Operational`,
    );
    expect(tools.criteria[1]).toMatch(new RegExp(`^${CRITERION.online}`));
    expect(tools.criteria[2]).toMatch(new RegExp(`^${CRITERION.offline}`));
  });

  it("is unchanged after apply: plan, apply (policies made meanwhile), observe again, plan shows no ops", async () => {
    const d = await desired();
    const first = planMonitors(d, await observe(d), refsFor(d, ["staging-shop.example.com"]));
    // The policies step created the missing policy; the engine hands apply the refreshed refs.
    const fresh = refsFor(d);
    const res = await applyMonitors(ctxFor(d, fake, "apply"), first.ops, fresh, newId);
    expect(res.failed).toEqual([]);
    expect(res.applied).toHaveLength(EXAMPLE_KEYS.length);
    const again = planMonitors(d, await observe(d), fresh);
    expect(again.ops).toEqual([]);
    expect(again.unchanged).toBe(EXAMPLE_KEYS.length);
  });

  it("is unchanged after apply without refs too", async () => {
    const d = await desired();
    const res = await applyMonitors(ctxFor(d, fake, "apply"), planMonitors(d, await observe(d)).ops, undefined, newId);
    expect(res.failed).toEqual([]);
    expect(planMonitors(d, await observe(d)).ops).toEqual([]);
  });

  it("updates an owned monitor edited by hand, keeping its step, criteria and incident ids", async () => {
    const d = await desired();
    const refs = refsFor(d);
    const row = ownedRow(d, "shop.example.com/healthcheck/", { id: ids(900), url: "https://shop.example.com/other", policies: [POLICY_ID] });
    fake.monitors.push(row);
    fake.ownerUsers.push({ _id: ids(901), monitorId: oid(ids(900)), userId: oid(USER.dev) });
    const plan = planMonitors(d, await observe(d), refs);
    const up = plan.ops.find((o) => o.action === "update")!;
    expect(up.key).toBe("shop.example.com/healthcheck/");
    expect(up.reason).toBe("url, onCall, criteria differ from droplets/shop.example.com.yaml");
    expect((up.before as { url: string; onCall: string[] }).onCall).toEqual([POLICY_ID]);
    const step = step0(row);
    const c = crit(row);
    expect(up.ids).toEqual({
      ...PROJECT,
      monitorId: ids(900),
      stepId: step.id,
      incidentId: c[1].incidents[0].id,
      "criterion.offline": c[1].id,
      "criterion.online": c[0].id,
      ownerSetId: setOf(d, "shop.example.com"),
      [`ownerRow:${ids(901)}`]: USER.dev,
      changes: "monitor",
    });

    const res = await applyMonitors(ctxFor(d, fake, "apply"), [up], refs, newId);
    expect(res.failed).toEqual([]);
    const put = fake.calls.find((x) => x.method === "PUT")!;
    expect(put.path).toBe(`/api/monitor/${ids(900)}`);
    expect(put.body.data).not.toHaveProperty("monitorType");
    const sent = step0(put.body.data);
    expect(sent.id).toBe(step.id);
    expect(crit(put.body.data).map((x: any) => x.id)).toEqual([c[0].id, c[1].id]);
    expect(crit(put.body.data)[1].incidents[0].onCallPolicyIds).toEqual([refs.policyIdForSet(setOf(d, "shop.example.com"))]);
    expect(sent.monitorDestination).toEqual({ _type: "URL", value: "https://shop.example.com/healthcheck/" });
    expect(fake.calls.some((x) => x.path.startsWith("/api/monitor-owner-user") && x.method !== "POST")).toBe(false);
    expect(planMonitors(d, await observe(d), refs).ops.filter((o) => o.action !== "create")).toEqual([]);
  });

  it("fixes criteria made with an empty description (B5's monitors)", async () => {
    const d = await desired();
    fake.monitors.push(ownedRow(d, "shop.example.com/healthcheck/", { criteriaDescription: "" }));
    const up = planMonitors(d, await observe(d)).ops.find((o) => o.key === "shop.example.com/healthcheck/")!;
    expect(up.action).toBe("update");
    expect(up.reason).toBe("criteria differs from droplets/shop.example.com.yaml");
    expect((up.before as { criteria: string[] }).criteria[0]).toMatch(/-> no description$/);
  });

  it("adds missing owner users and removes others with their own rows, without touching the monitor or owner teams", async () => {
    const d = await desired();
    const refs = refsFor(d);
    const set = setOf(d, "staging-shop.example.com");
    // staging-shop's owners are admin, dev and ops.
    const row = ownedRow(d, "staging-shop.example.com/healthcheck/", { id: ids(910), policies: [refs.policyIdForSet(set)!] });
    fake.monitors.push(row);
    fake.ownerUsers.push(
      { _id: ids(911), monitorId: oid(ids(910)), userId: oid(USER.admin) },
      { _id: ids(912), monitorId: oid(ids(910)), userId: oid(STRANGER) },
    );
    const up = planMonitors(d, await observe(d), refs).ops.find((o) => o.action === "update")!;
    expect(up.reason).toBe("owners differs from droplets/staging-shop.example.com.yaml");
    expect((up.before as { owners: string[] }).owners).toEqual(["admin@example.com", `user ${STRANGER}`]);
    expect((up.after as { owners: string[] }).owners).toEqual(["admin@example.com", "dev@example.com", "ops@example.com"]);
    expect(up.ids?.["changes"]).toBe("owners");

    const before = fake.calls.length;
    const res = await applyMonitors(ctxFor(d, fake, "apply"), [up], refs, newId);
    expect(res.failed).toEqual([]);
    const writes = fake.calls.slice(before).map((c) => `${c.method} ${c.path}${c.body?.data?.userId ? ` ${c.body.data.userId}` : ""}`);
    expect(writes.sort()).toEqual([`DELETE /api/monitor-owner-user/${ids(912)}`, `POST /api/monitor-owner-user ${USER.ops}`, `POST /api/monitor-owner-user ${USER.dev}`].sort());
    expect(fake.calls.slice(before).find((c) => c.method === "POST")!.body.data).toMatchObject({ monitorId: ids(910), isOwnerNotified: true });
    expect(planMonitors(d, await observe(d), refs).ops.filter((o) => o.key === "staging-shop.example.com/healthcheck/")).toEqual([]);
  });

  it("turning accept-app-404 on adds the criteria, with fresh ids, in front", async () => {
    const d = await desired();
    fake.monitors.push(ownedRow(d, "tools.example.net/api/health", { id: ids(920), acceptApp404: false }));
    const up = planMonitors(d, await observe(d)).ops.find((o) => o.action === "update")!;
    expect(up.reason).toBe("acceptApp404, criteria differ from droplets/tools.example.net.yaml");
    await applyMonitors(ctxFor(d, fake, "apply"), [up], undefined, newId);
    const sent = fake.calls.find((c) => c.method === "PUT")!.body.data;
    expect(crit(sent).map((c: any) => c.name)).toEqual([CRITERION.app404, CRITERION.online, CRITERION.offline]);
  });

  it("deletes owned monitors no file wants and duplicates, reports a wrong type, ignores foreign ones", async () => {
    const d = await desired();
    fake.monitors.push(
      ownedRow(d, "shop.example.com/healthcheck/", { id: ids(10) }),
      ownedRow(d, "shop.example.com/healthcheck/", { id: ids(11) }),
      ownedRow(d, "shop.example.net/healthcheck/", { id: ids(12), type: "API" }),
      { _id: ids(13), name: "old.example.com/", description: "managed-by:infra-sync old.example.com/ (droplets/old.example.com.yaml)" },
      { _id: ids(14), name: "staging-shop.example.com/healthcheck/", description: "hand-made, same URL" },
    );
    const plan = planMonitors(d, await observe(d));
    expect(plan.ops.map((o) => [o.action, o.key, o.ids?.["monitorId"] ?? null])).toEqual([
      ["create", "health:worker.example.com", null],
      ["create", "staging-shop.example.com/healthcheck/", null],
      ["create", "tools.example.net/api/health", null],
      ["delete", "old.example.com/", ids(13)],
      ["delete", "shop.example.com/healthcheck/", ids(11)],
      ["report", "shop.example.net/healthcheck/", ids(12)],
    ]);
    expect(plan.unchanged).toBe(1);
    const [gone, dup, wrongType] = plan.ops.slice(3).map((o) => o.reason);
    expect(gone).toContain("no droplet file declares old.example.com/ any more");
    expect(dup).toContain("duplicate");
    expect(wrongType).toContain("can't change a monitor's type");
    expect(JSON.stringify(plan)).not.toContain(ids(14));
  });

  it("holds monitor deletes behind the delete guard", async () => {
    const d = await desired();
    const guarded = { ...d, account: { ...d.account, cloudflare: { ...d.account.cloudflare, guards: { max_deletes: 1, max_delete_fraction: 0.3, max_tunnel_deletes: 5, allow_emptying_tunnels: false, max_worker_deletes: 5 } } } };
    fake.monitors.push(
      { _id: ids(20), name: "old1.example.com/", description: "managed-by:infra-sync old1.example.com/ (droplets/old1.example.com.yaml)" },
      { _id: ids(21), name: "old2.example.com/", description: "managed-by:infra-sync old2.example.com/ (droplets/old2.example.com.yaml)" },
    );
    const plan = planMonitors(guarded, await observe(guarded));
    const held = plan.ops.filter((o) => o.key.startsWith("old"));
    expect(held.map((o) => [o.action, o.heldAction])).toEqual([
      ["report", "delete"],
      ["report", "delete"],
    ]);
    expect(held[0]!.reason).toContain("refusing to delete 2 monitors (> guards.max_deletes=1)");
    expect(plan.diagnostics).toContainEqual(expect.objectContaining({ level: "warning", code: "oneuptime-guard" }));
    expect(plan.ops.some((o) => o.action === "delete")).toBe(false);
  });

  it("empty plan with an info diagnostic without account.oneuptime", async () => {
    const d = await desired();
    const { oneuptime: _, ...account } = d.account;
    const plan = planMonitors({ ...d, account }, EMPTY_OBSERVED, NO_REFS);
    expect(plan).toEqual({ module: "oneuptime", ops: [], unchanged: 0, diagnostics: [expect.objectContaining({ level: "info", code: "oneuptime-not-configured" })] });
  });

  it("errors when the project has no offline status or no severity", async () => {
    const d = await desired();
    fake.statuses = fake.statuses.filter((s) => s["isOfflineState"] !== true);
    fake.severities = [];
    const o = await observe(d);
    expect(projectIds(o).missing).toEqual(["a monitor status marked offline", "an incident severity"]);
    const plan = planMonitors(d, o, refsFor(d));
    expect(plan.ops).toEqual([]);
    expect(plan.diagnostics).toContainEqual(expect.objectContaining({ level: "error", code: "oneuptime-project" }));
  });

  it("errors when two droplet files declare the same monitor", async () => {
    // The loader and checks catch this earlier; the plan still never makes two.
    const d = await desired();
    const worker = d.droplets.find((x) => x.name === "worker.example.com")!;
    worker.monitors = [{ type: "http", hostname: "shop.example.com", path: "/healthcheck/", acceptApp404: false, role: "brand", title: "worker.example.com: shop.example.com failed" }];
    const plan = planMonitors(d, await observe(d));
    expect(plan.diagnostics).toContainEqual(expect.objectContaining({ level: "error", code: "duplicate-monitor", droplet: "worker.example.com" }));
    expect(plan.ops.filter((o) => o.key === "shop.example.com/healthcheck/")).toHaveLength(1);
  });

  it("plans no monitor for `monitors: []` and the same keys as the example lists", async () => {
    const d = await desired();
    const plan = planMonitors(d, await observe(d));
    expect(plan.ops.some((o) => o.droplet === "db.example.com")).toBe(false);
    expect(plan.ops.map((o) => o.key)).toEqual(EXAMPLE_KEYS);
  });
});

describe("oneuptime plan and apply: health monitors", () => {
  let fake: Fake;
  beforeEach(() => {
    fake = fakeMonitors();
  });
  const observe = async (d: DesiredState) => observeMonitors(ctxFor(d, fake));
  const WORKER = "droplets/worker.example.com.yaml";
  const workerFile = (health: string) => `name: worker.example.com\nenv: prod\nssh: [admins]\nowners: [admins]\nhealth:\n  ${health}\n`;

  it("http: a Website monitor on the private IP, pinned to the region's probe", async () => {
    const d = await desired();
    const op = planMonitors(d, await observe(d), refsFor(d)).ops.find((o) => o.key === "health:worker.example.com")!;
    expect(op.ids).toMatchObject({ probeId: PROBE_NYC1, ownerSetId: setOf(d, "worker.example.com") });
    expect(op.after).toMatchObject({
      name: "worker.example.com: health check failed",
      description: `managed-by:infra-sync health:worker.example.com (${WORKER}; edits made here are overwritten)`,
      type: "Website",
      url: "http://10.0.0.10:8080/healthz",
      incidentTitle: "worker.example.com: health check failed",
      owners: ["admin@example.com", "ops@example.com"],
      probes: ["nyc1"],
    });
  });

  it("tcp: a Port monitor on the private IP, judged on Is Online only", async () => {
    const d = await desired({ [WORKER]: workerFile("tcp: 5432") });
    const plan = planMonitors(d, await observe(d), refsFor(d));
    const op = plan.ops.find((o) => o.key === "health:worker.example.com")!;
    expect(op.after).toMatchObject({ type: "Port", url: "tcp://10.0.0.10:5432", probes: ["nyc1"] });
    expect((op.after as { criteria: string[] }).criteria).toEqual([
      `${CRITERION.online} [All]: Is Online True -> status Operational`,
      `${CRITERION.offline} [Any]: Is Online False (All Values over 3 min) -> status Offline -> incident "worker.example.com: health check failed" (Critical Incident, auto-resolve, on-call owners ${setOf(d, "worker.example.com")})`,
    ]);
    fake.autoProbes = [PROBE_OTHER];
    const res = await applyMonitors(ctxFor(d, fake, "apply"), [op], refsFor(d), newId);
    expect(res.failed).toEqual([]);
    const post = fake.calls.find((c) => c.method === "POST" && c.path === "/api/monitor")!;
    expect(post.body.data.monitorType).toBe("Port");
    const step = step0(post.body.data);
    expect(step.monitorDestination).toEqual({ _type: "IP", value: "10.0.0.10" });
    expect(step.monitorDestinationPort).toEqual({ _type: "Port", value: 5432 });
    expect(step).toMatchObject({ requestTimeoutInMs: 10000, retryCount: 2 });
    expect(step).not.toHaveProperty("doNotFollowRedirects");
    expect(planMonitors(d, await observe(d), refsFor(d)).ops.filter((o) => o.key === "health:worker.example.com")).toEqual([]);
  });

  it("create: waits for OneUptime's default probes, then pins the region's probe and disables the others", async () => {
    const d = await desired();
    fake.autoProbes = [PROBE_OTHER];
    const op = planMonitors(d, await observe(d), refsFor(d)).ops.find((o) => o.key === "health:worker.example.com")!;
    const sleeps: number[] = [];
    const res = await applyMonitors(ctxFor(d, fake, "apply", SECRETS_ENV, sleeps), [op], refsFor(d), newId);
    expect(res.failed).toEqual([]);
    expect(sleeps).toEqual([PROBE_SETTLE_MS]);
    const writes = fake.calls.filter((c) => c.method !== "GET" && !c.path.endsWith("/get-list")).map((c) => `${c.method} ${c.path.replace(/[0-9a-f-]{36}$/, ":id")}`);
    expect(writes).toEqual(["POST /api/monitor", "POST /api/monitor-probe", "PUT /api/monitor-probe/:id"]);
    const monitorId = fake.monitors[0]!["_id"];
    // The probe rows were read for this monitor only.
    expect(fake.calls.filter((c) => c.path === "/api/monitor-probe/get-list").at(-1)!.body.query).toEqual({ monitorId });
    expect(fake.monitorProbes.map((r) => [r["probeId"], r["isEnabled"]])).toEqual([
      [oid(PROBE_OTHER), false],
      [oid(PROBE_NYC1), true],
    ]);
    // Owners came with the create.
    expect(fake.calls.find((c) => c.path === "/api/monitor")!.body.miscDataProps).toEqual({ ownerUsers: [USER.admin, USER.ops] });
    expect(planMonitors(d, await observe(d), refsFor(d)).ops.filter((o) => o.key === "health:worker.example.com")).toEqual([]);
  });

  it("create: the region's probe attached by OneUptime itself is kept, not added twice", async () => {
    const d = await desired();
    fake.autoProbes = [PROBE_NYC1, PROBE_OTHER];
    const op = planMonitors(d, await observe(d), refsFor(d)).ops.find((o) => o.key === "health:worker.example.com")!;
    expect((await applyMonitors(ctxFor(d, fake, "apply"), [op], refsFor(d), newId)).failed).toEqual([]);
    expect(fake.calls.filter((c) => c.method === "POST" && c.path === "/api/monitor-probe")).toEqual([]);
    expect(fake.monitorProbes.map((r) => [r["probeId"], r["isEnabled"]])).toEqual([
      [oid(PROBE_NYC1), true],
      [oid(PROBE_OTHER), false],
    ]);
  });

  it("create: never touches another monitor's probe rows, even if the server ignored the monitorId query", async () => {
    const d = await desired();
    fake.ignoreQuery = true;
    fake.monitorProbes.push(
      { _id: ids(940), monitorId: oid(ids(941)), probeId: oid(PROBE_OTHER), isEnabled: true },
      { _id: ids(942), monitorId: oid(ids(941)), probeId: oid(PROBE_NYC1), isEnabled: true },
    );
    const op = planMonitors(d, await observe(d), refsFor(d)).ops.find((o) => o.key === "health:worker.example.com")!;
    expect((await applyMonitors(ctxFor(d, fake, "apply"), [op], refsFor(d), newId)).failed).toEqual([]);
    expect(fake.monitorProbes.slice(0, 2).map((r) => r["isEnabled"])).toEqual([true, true]);
    // Its own pin was created, not mistaken for the other monitor's row.
    expect(fake.calls.filter((c) => c.method === "POST" && c.path === "/api/monitor-probe")).toHaveLength(1);
  });

  it("apply fails rather than drop a planned owner who no longer resolves", async () => {
    const d = await desired();
    const op = planMonitors(d, await observe(d), refsFor(d)).ops.find((o) => o.key === "health:worker.example.com")!;
    const noUsers = refsFrom({ [setOf(d, "worker.example.com")]: policyId(1) }, {});
    const res = await applyMonitors(ctxFor(d, fake, "apply"), [op], noUsers, newId);
    expect(res.failed[0]!.error).toBe("2 planned owner(s) are not OneUptime users at apply (admin@example.com, ops@example.com); the refs must include the members");
    expect(fake.monitors).toEqual([]);
  });

  it("update: an other probe enabled again by hand is disabled, without touching the monitor", async () => {
    const d = await desired();
    await applyMonitors(ctxFor(d, fake, "apply"), planMonitors(d, await observe(d), refsFor(d)).ops, refsFor(d), newId);
    const monitorId = fake.monitors.find((m) => String(m["description"]).includes("health:"))!["_id"] as string;
    fake.monitorProbes.push({ _id: ids(950), monitorId: oid(monitorId), probeId: oid(PROBE_OTHER), isEnabled: true });
    const up = planMonitors(d, await observe(d), refsFor(d)).ops.find((o) => o.key === "health:worker.example.com")!;
    expect(up.action).toBe("update");
    expect(up.reason).toBe(`probes differs from ${WORKER}`);
    expect(up.before).toMatchObject({ probes: [PROBE_OTHER, "nyc1"].sort() });
    expect(up.ids?.["changes"]).toBe("probes");
    const before = fake.calls.length;
    expect((await applyMonitors(ctxFor(d, fake, "apply"), [up], refsFor(d), newId)).failed).toEqual([]);
    expect(fake.calls.slice(before).map((c) => `${c.method} ${c.path}`)).toEqual([`PUT /api/monitor-probe/${ids(950)}`]);
    expect(fake.calls.at(-1)!.body).toEqual({ data: { isEnabled: false } });
  });

  it("update: a pin already added meanwhile counts as done", async () => {
    const d = await desired();
    await applyMonitors(ctxFor(d, fake, "apply"), planMonitors(d, await observe(d), refsFor(d)).ops, refsFor(d), newId);
    fake.monitorProbes.splice(0); // the pin is gone ...
    const up = planMonitors(d, await observe(d), refsFor(d)).ops.find((o) => o.key === "health:worker.example.com")!;
    expect(up.before).toMatchObject({ probes: [] });
    const monitorId = fake.monitors.find((m) => String(m["description"]).includes("health:"))!["_id"] as string;
    fake.monitorProbes.push({ _id: ids(960), monitorId: oid(monitorId), probeId: oid(PROBE_NYC1), isEnabled: true }); // ... and back before apply
    const res = await applyMonitors(ctxFor(d, fake, "apply"), [up], refsFor(d), newId);
    expect(res.failed).toEqual([]);
    expect(fake.monitorProbes).toHaveLength(1);
  });

  it("a droplet created in this apply: pending until it has a private IP", async () => {
    const d = await desired({
      "droplets/worker-2.example.com.yaml": "name: worker-2.example.com\nprofile: ubuntu-4\nenv: prod\nssh: [admins]\nowners: [admins]\nhealth:\n  tcp: 9000\n",
    });
    const op = planMonitors(d, await observe(d), refsFor(d)).ops.find((o) => o.key === "health:worker-2.example.com")!;
    expect(op).toMatchObject({ action: "create", pending: true });
    expect((op.after as { url: string }).url).toBe("tcp://(known after create):9000");
    const res = await applyMonitors(ctxFor(d, fake, "apply"), [op], refsFor(d), newId);
    expect(res.failed[0]!.error).toContain("waits for the droplet's private IP");
  });

  it("no probe in the droplet's region: nothing planned, and an existing monitor is held, not reported", async () => {
    const live = ["db.example.com", "shop.example.com", "tools.example.net"].map((n, i) => observedDroplet(n, { id: 100 + i }));
    const d = await desired({}, [...live, observedDroplet("worker.example.com", { id: 103, region: "sfo3" })]);
    fake.monitors.push({ _id: ids(970), name: "worker.example.com: health check failed", description: monitorDescription("health:worker.example.com", WORKER), monitorType: "Website" });
    const plan = planMonitors(d, await observe(d), refsFor(d));
    expect(plan.ops.filter((o) => o.key === "health:worker.example.com")).toEqual([]);
  });

  it("a droplet without a private IP: a warning, nothing planned", async () => {
    const live = ["db.example.com", "shop.example.com", "tools.example.net"].map((n, i) => observedDroplet(n, { id: 100 + i }));
    const { privateIpv4: _, ...noIp } = observedDroplet("worker.example.com", { id: 103 });
    const d = await desired({}, [...live, noIp as ObservedDroplet]);
    const plan = planMonitors(d, await observe(d), refsFor(d));
    expect(plan.ops.filter((o) => o.key === "health:worker.example.com")).toEqual([]);
    expect(plan.diagnostics).toContainEqual(expect.objectContaining({ level: "warning", code: "health-monitor-no-ip", droplet: "worker.example.com" }));
  });

  it("http -> tcp can't change the type: reported", async () => {
    const before = await desired();
    await applyMonitors(ctxFor(before, fake, "apply"), planMonitors(before, await observe(before), refsFor(before)).ops, refsFor(before), newId);
    const d = await desired({ [WORKER]: workerFile("tcp: 5432") });
    const op = planMonitors(d, await observe(d), refsFor(d)).ops.find((o) => o.key === "health:worker.example.com")!;
    expect(op.action).toBe("report");
    expect(op.reason).toContain("monitor type is Website, not Port");
  });
});

describe("oneuptime apply", () => {
  let fake: Fake;
  beforeEach(() => {
    fake = fakeMonitors();
  });

  it("creates with the documented wire format", async () => {
    const d = await desired();
    const refs = refsFor(d);
    const plan = planMonitors(d, await observeMonitors(ctxFor(d, fake)), refs);
    const shop = plan.ops.find((o) => o.key === "shop.example.com/healthcheck/")!;
    await applyMonitors(ctxFor(d, fake, "apply"), [shop], refs, newId);
    const post = fake.calls.find((c) => c.method === "POST" && c.path === "/api/monitor")!;
    expect(post.headers["apikey"]).toBe(SECRETS_ENV.ONEUPTIME_API_KEY);
    expect(post.body.miscDataProps).toEqual({ ownerUsers: [USER.dev] });
    const data = post.body.data;
    expect(data).toMatchObject({ name: "shop.example.com: origin down", monitorType: "Website", monitoringInterval: "* * * * *" });
    expect(data.monitorSteps._type).toBe("MonitorSteps");
    expect(data.monitorSteps.value.defaultMonitorStatusId).toBe(STATUS_OPERATIONAL);
    // One step: 11.6.2 judges only the first.
    expect(data.monitorSteps.value.monitorStepsInstanceArray).toHaveLength(1);
    const step = data.monitorSteps.value.monitorStepsInstanceArray[0];
    expect(step._type).toBe("MonitorStep");
    expect(step.value).toMatchObject({ requestType: "GET", doNotFollowRedirects: true, monitorDestination: { _type: "URL", value: "https://shop.example.com/healthcheck/" } });
    expect(step.value.id).toMatch(/^[0-9a-f-]{36}$/);
    // Healthy is judged first, so a check that is healthy now is never marked down.
    const [online, offline] = crit(data);
    expect(offline).toMatchObject({ monitorStatusId: STATUS_OFFLINE, createIncidents: true, createAlerts: false });
    expect(offline.incidents[0]).toMatchObject({
      title: "shop.example.com: origin down",
      incidentSeverityId: SEVERITY_CRITICAL,
      onCallPolicyIds: [refs.policyIdForSet(setOf(d, "shop.example.com"))],
      autoResolveIncident: true,
    });
    expect(offline.incidents[0].description).toBeTruthy();
    expect(online).toMatchObject({ monitorStatusId: STATUS_OPERATIONAL, createIncidents: false });
    // Non-empty descriptions: 11.6.2's dashboard refuses to save criteria without one.
    for (const c of crit(data)) expect(c.description).toBeTruthy();
  });

  it("marks a site down only after 3 failing minutes, retries within a check (never 0), and recovers at once", async () => {
    const d = await desired();
    const plan = planMonitors(d, await observeMonitors(ctxFor(d, fake)));
    const picked = plan.ops.filter((o) => o.key === "shop.example.com/healthcheck/" || o.key === "tools.example.net/api/health");
    await applyMonitors(ctxFor(d, fake, "apply"), picked, undefined, newId);
    const posts = fake.calls.filter((c) => c.method === "POST" && c.path === "/api/monitor");
    expect(posts).toHaveLength(2);
    for (const post of posts) {
      const step = step0(post.body.data);
      expect(step).toMatchObject({ requestTimeoutInMs: 10000, retryCount: 2 });
      const criteria = crit(post.body.data);
      expect(criteria.at(-1).name).toBe(CRITERION.offline);
      const offline = criteria.at(-1);
      expect(offline.filterCondition).toBe("Any");
      expect(offline.filters).toHaveLength(3);
      for (const f of offline.filters) {
        expect(f).toMatchObject({ evaluateOverTime: true, evaluateOverTimeOptions: { timeValueInMinutes: 3, evaluateOverTimeType: "All Values" } });
      }
      // Recovery (and the app's own 404) are judged on the latest check alone.
      for (const c of criteria.slice(0, -1)) for (const f of c.filters) expect(f.evaluateOverTime).toBeUndefined();
    }
  });

  it("updates a monitor made before the 3-minute window (no window, OneUptime's default retries)", async () => {
    const d = await desired();
    const strip = (v: any): any => {
      if (Array.isArray(v)) return v.map(strip);
      if (v && typeof v === "object") {
        const out: Record<string, any> = {};
        for (const [k, x] of Object.entries(v)) if (!["evaluateOverTime", "evaluateOverTimeOptions", "retryCount", "requestTimeoutInMs"].includes(k)) out[k] = strip(x);
        return out;
      }
      return v;
    };
    fake.monitors.push(strip(ownedRow(d, "shop.example.com/healthcheck/")));
    const plan = planMonitors(d, await observeMonitors(ctxFor(d, fake)));
    const up = plan.ops.find((o) => o.key === "shop.example.com/healthcheck/")!;
    expect(up.action).toBe("update");
    expect(up.reason).toBe("requestTimeoutMs, retryCount, criteria differ from droplets/shop.example.com.yaml");
    expect((up.before as { requestTimeoutMs: unknown }).requestTimeoutMs).toBeNull();
  });

  it("fails an op whose owner set's policy still doesn't exist at apply", async () => {
    const d = await desired();
    const plan = planMonitors(d, await observeMonitors(ctxFor(d, fake)), refsFor(d, ["shop.example.com"]));
    const shop = plan.ops.find((o) => o.key === "shop.example.com/healthcheck/")!;
    const res = await applyMonitors(ctxFor(d, fake, "apply"), [shop], refsFor(d, ["shop.example.com"]), newId);
    expect(res.failed[0]!.error).toBe(`the on-call policy of owners ${setOf(d, "shop.example.com")} does not exist; the policies must be applied before the monitors`);
    expect(fake.monitors).toEqual([]);
  });

  it("refuses to write in a read-only run", async () => {
    const d = await desired();
    const plan = planMonitors(d, await observeMonitors(ctxFor(d, fake)), refsFor(d));
    const before = fake.calls.length;
    const res = await applyMonitors(ctxFor(d, fake, "check"), plan.ops, refsFor(d), newId);
    expect(res.applied).toEqual([]);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0]!.error).toContain(new WriteNotAllowedError("POST", "/monitor").message);
    expect(res.skipped).toHaveLength(EXAMPLE_KEYS.length - 1);
    expect(fake.calls.length).toBe(before);
  });

  it("stops at the first failure: later ops, deletes included, are skipped", async () => {
    const d = await desired();
    const plan = planMonitors(d, await observeMonitors(ctxFor(d, fake)));
    const [a, b, c] = plan.ops;
    const report: PlanOp = { ...a!, action: "report", reason: "test" };
    const del: PlanOp = { ...a!, action: "delete", reason: "test" };
    fake.failures.set("POST /api/monitor", 500);
    const res = await applyMonitors(ctxFor(d, fake, "apply"), [report, a!, b!, c!, del], undefined, newId);
    expect(res.applied).toEqual([]);
    expect(res.failed.map((f) => f.op.key)).toEqual([a!.key]);
    expect(res.failed[0]!.error).toBe("oneuptime POST /monitor: HTTP 500 (You do not have permission to do this)");
    expect(res.skipped.map((s) => s.reason)).toEqual(["report only", "an earlier monitor change failed", "an earlier monitor change failed", "an earlier monitor change failed"]);
    expect(fake.calls.some((x) => x.method === "DELETE")).toBe(false);
    expect(fake.calls.filter((x) => x.method === "POST" && x.path === "/api/monitor")).toHaveLength(1);
  });

  it("deletes an unwanted owned monitor, and counts one already gone as done", async () => {
    const d = await desired();
    fake.monitors.push(
      { _id: ids(30), name: "old.example.com/", description: "managed-by:infra-sync old.example.com/ (droplets/old.example.com.yaml)" },
      { _id: ids(31), name: "gone.example.com/", description: "managed-by:infra-sync gone.example.com/ (droplets/gone.example.com.yaml)" },
    );
    const plan = planMonitors(d, await observeMonitors(ctxFor(d, fake)));
    const dels = plan.ops.filter((o) => o.action === "delete");
    expect(dels.map((o) => o.ids?.["monitorId"])).toEqual([ids(31), ids(30)]);
    fake.monitors = fake.monitors.filter((r) => r["_id"] !== ids(31)); // deleted by hand since the plan
    const res = await applyMonitors(ctxFor(d, fake, "apply"), dels, undefined, newId);
    expect(res.failed).toEqual([]);
    expect(res.applied.map((o) => o.ids?.["monitorId"])).toEqual([ids(31), ids(30)]);
    expect(fake.calls.filter((x) => x.method === "DELETE").map((x) => x.path)).toEqual([`/api/monitor/${ids(31)}`, `/api/monitor/${ids(30)}`]);
    expect(fake.monitors.some((r) => r["_id"] === ids(30))).toBe(false);
  });

  it("never puts a secret in an error", async () => {
    const d = await desired();
    const plan = planMonitors(d, await observeMonitors(ctxFor(d, fake)));
    const leaky: RunContext = {
      ...ctxFor(d, fake, "apply"),
      fetch: async () => {
        throw new Error(`connect failed with ${SECRETS_ENV.ONEUPTIME_API_KEY}`);
      },
    };
    const res = await applyMonitors(leaky, plan.ops.slice(0, 1), undefined, newId);
    expect(res.failed[0]!.error).toBe("connect failed with ***");
  });

  it("the monitors provider wires observe, diff and apply, and asks for refs again at apply", async () => {
    const d = await desired();
    let refs = refsFor(d, ["shop.example.com"]);
    const p = createMonitorsProvider(ctxFor(d, fake, "apply"), () => refs);
    const o: OneUptimeObserved = await p.observe(d);
    const plan = p.diff(d, o);
    expect(plan.ops.find((x) => x.key === "shop.example.com/healthcheck/")!.reason).toContain("(policy created in this apply)");
    refs = refsFor(d); // the policies step ran
    const res = await p.apply(plan.ops, o);
    expect(res.failed).toEqual([]);
    expect(res.applied).toHaveLength(EXAMPLE_KEYS.length);
    expect(fake.monitors.map((m) => m["name"]).sort()).toEqual([
      "shop.example.com: origin down",
      "shop.example.com: shop.example.net failed",
      "staging-shop.example.com: origin down",
      "tools.example.net: origin down",
      "worker.example.com: health check failed",
    ]);
    expect(new URL(fake.calls[0]!.path, BASE).origin).toBe(BASE);
  });
});
