// The tool no longer manages OneUptime monitors: whatever monitors the project holds (also ones
// an earlier version made), they are never listed, planned or written. Fake data only.

import { describe, expect, it } from "vitest";
import { buildDesired, type DesiredState } from "../../src/core/desired.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import type { PlanOp, RunContext } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import { createOneUptimeProvider } from "../../src/oneuptime/index.js";
import { exampleWith, observedDroplet } from "../helpers.js";
import { desiredService, fakeOneUptimeAll } from "./fake-all.js";
import { SECRETS_ENV } from "./fake-oneuptime.js";

const SITE = "name: plain.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\nowners: [admins]\nweb:\n  hostnames: [plain.example.net]\n  access:\n    /: [everyone]\n";

/** The examples plus an ordinary website, none of them opted in to `monitoring:` (so without the monitored Worker). */
async function notOptedIn(): Promise<DesiredState> {
  const { config, diagnostics } = loadInfraFiles(await exampleWith({ "droplets/plain.example.com.yaml": SITE, "workers/mail-engine.yaml": null }));
  if (!config) throw new Error(JSON.stringify(diagnostics));
  return buildDesired(config, config.droplets.map(({ file }) => observedDroplet(file.name)));
}

function setup() {
  const ou = fakeOneUptimeAll();
  for (const e of ["admin@example.com", "ops@example.com", "dev@example.com"]) ou.people.addMember(e);
  ou.monitors.severities.push({ _id: "severity-major", name: "Major", order: 2 });
  // As the earlier version wrote them: one a file would have wanted, one no file wants.
  for (const key of ["plain.example.com/", "gone.example.com/"]) {
    ou.monitors.monitors.push({ _id: `monitor-${key.split(".")[0]}`, name: `${key} origin down`, monitorType: "Website", description: `managed-by:infra-sync ${key} (droplets/x.yaml; edits made here are overwritten)` });
  }
  return ou;
}

const ctxFor = (d: DesiredState, fetch: RunContext["fetch"]): RunContext => ({
  mode: "apply", account: d.account, secrets: new Secrets(SECRETS_ENV), fetch, allowWrites: true, now: () => new Date(0), sleep: async () => {},
});

describe("OneUptime monitors are not the tool's any more", () => {
  it.each([
    ["no droplet opted in", notOptedIn],
    ["an opted-in service in shadow", () => desiredService("shadow")],
    ["an opted-in live service", () => desiredService("live")],
  ] as const)("%s: no monitor op, and no request to any /monitor path in observe or apply", async (_name, make) => {
    const d = await make();
    const ou = setup();
    const before = structuredClone(ou.monitors.monitors);
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch));
    const observed = await p.observe(d);
    const plan = p.diff(d, observed);
    expect(plan.ops.map((op) => op.kind as string)).not.toContain("monitor");
    expect((await p.apply(plan.ops.filter((op) => op.action !== "report"), observed)).failed).toEqual([]);
    expect(ou.calls.length).toBeGreaterThan(0);
    expect(ou.calls.filter((c) => c.path.startsWith("/monitor"))).toEqual([]);
    expect(ou.monitors.monitors).toEqual(before);
  });

  it("without an opted-in droplet: no invite, no policy and no severity read", async () => {
    const d = await notOptedIn();
    const ou = setup();
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch));
    const plan = p.diff(d, await p.observe(d));
    expect(plan.ops).toEqual([]);
    expect(ou.calls.some((c) => c.path.includes("severity"))).toBe(false);
  });

  it("a monitor op handed to apply is not a OneUptime object kind: skipped, never sent", async () => {
    const d = await desiredService("shadow");
    const ou = setup();
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch));
    const observed = await p.observe(d);
    p.diff(d, observed);
    const op = { provider: "oneuptime", module: "oneuptime", kind: "monitor", key: "gone.example.com/", action: "delete", before: {}, after: null, reason: "forged", ids: { monitorId: "monitor-gone" } } as unknown as PlanOp;
    const res = await p.apply([op], observed);
    expect(res.applied).toEqual([]);
    expect(res.skipped).toEqual([{ op, reason: "not a OneUptime object kind (monitor)" }]);
    expect(ou.writes()).toEqual([]);
  });

  it("an unreadable incident severity list refuses live routing and only warns in shadow, whatever monitors exist", async () => {
    const ou = setup();
    ou.monitors.failures.set("POST /api/incident-severity/get-list", 403);
    const d = await desiredService("live");
    const p = createOneUptimeProvider(ctxFor(d, ou.fetch));
    const observed = await p.observe(d);
    const plan = p.diff(d, observed);
    expect(plan.diagnostics).toContainEqual(expect.objectContaining({ level: "error", code: "oneuptime-monitoring-severities" }));
    await expect(p.apply(plan.ops.filter((op) => op.action !== "report"), observed)).rejects.toThrow(/routing/i);
    expect(p.monitoringIds(d.droplets[0]!.ownerSetId!)).toBeUndefined();
    expect(ou.writes()).toEqual([]);
    const shadow = p.diff(await desiredService("shadow"), observed);
    expect(shadow.diagnostics.map((x) => [x.level, x.code])).toEqual([["warning", "oneuptime-monitoring-severities"]]);
  });
});
