import { expect, it } from "vitest";
import { compare } from "../../src/monitoring/shadow-report.js";
import { SETTLE_MINUTES } from "../src/edge.js";
import type { ShadowPage } from "../src/storage.js";
import { fixture, hash, heartbeat, host, key, min, node, read, root, runtime, stage, start, switches, target, web, write } from "./runtime.js";

const at = (m: number) => start + m * min;
/** Wall time of the cron that first judges the minute closing at at(m), and of events around it. */
const wall = (m: number) => at(m + SETTLE_MINUTES);
const path = `/v1/shadow?service=${root}`;
type Client = Parameters<Parameters<typeof runtime>[1]>[0];
async function page({ send }: Client, query = ""): Promise<ShadowPage> {
  const response = await send(path + query, "GET", read);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return await response.json() as ShadowPage;
}

it("requires the operator read scope and a single trusted service before dispatch", async () => {
  await runtime({}, async ({ send, mf }) => {
    for (const token of [write, key(), ""]) expect((await send(path, "GET", token)).status).toBe(403);
    expect((await send(path, "POST", read)).status).toBe(404);
    expect((await send(`/v1/shadow?service=${stage}`, "GET", read)).status).toBe(404);
    for (const extra of ["&limit=0", "&limit=65", "&cursor=-1", "&limit=1&limit=2", `&service=${root}`, "&environment=prod"]) {
      expect((await send(path + extra, "GET", read)).status).toBe(400);
    }
    expect(await mf.listDurableObjectIds("Coordinator")).toEqual([]);
    expect((await send(path, "GET", read)).status).toBe(404); // not activated
  });
});

it("commits a redacted record once with the replay ID and alarm, not on a rejected transaction", async () => {
  await runtime({}, async (c) => {
    const { activate, calls, lookups, status, control, evict, event } = c;
    await activate();
    const input = { ...host(), payload: { ...host().payload, taskId: "private-task", release: "private-release", traceIds: ["a".repeat(32)] } };
    await control("limit", start, [130_000]);
    expect((await event(input)).status).toBe(429);
    expect((await page(c)).records).toEqual([]);
    await evict();
    expect((await event(input)).status).toBe(200);
    await evict();
    expect((await event(input)).status).toBe(200);
    const opened = await page(c);
    expect(opened.records).toEqual([{ service: root, environment: "unspecified", generation: 1, start, end: null,
      evidenceQuality: "complete", severity: "major", pages: 1, wouldPage: true, checks: ["memory_high"], legacyIncidentIds: [] }]);
    expect(opened.evictions).toEqual({ expired: 0, overflow: 0, gapOverflow: 0, orphaned: 0 });
    for (const value of ["private-", key(), "a".repeat(32), "configHash", "routing", "signals", "verifiers"]) {
      expect(JSON.stringify(opened)).not.toContain(value);
    }
    await control("advance", at(1));
    expect((await event({ ...host(at(1), false), payload: { ...input.payload, active: false } })).status).toBe(200);
    await control("alarm", at(31));
    await control("alarm", at(31));
    await evict();
    const resolved = await page(c);
    expect(resolved.records.filter((r) => r.wouldPage)).toEqual([{ ...opened.records[0], end: at(31) }]);
    const summary = await status();
    expect(summary).toMatchObject({ shadow: { open: 1, page: 1, resolve: 1 }, queued: 0, outboundPages: 0 });
    expect(summary).not.toHaveProperty("records");
    expect(calls).toEqual([]);
    expect(lookups).toEqual([]);
    await control("advance", at(9 * 1440));
    expect((await page(c)).evictions.expired).toBe(1);
    expect((await page(c)).evictions.expired).toBe(1);
  });
});

it("records missed host-only heartbeats as gaps, including across eviction and a silent alarm", async () => {
  const t = target();
  t.nodes[0]!.settings.checks.agent_silent = { enabled: true, severity: "major", minutes: 3 };
  await runtime({ bindings: fixture([t]) }, async (c) => {
    const { activate, control, event, evict, calls } = c;
    await activate();
    await control("advance", at(1));
    await event(heartbeat(root, 1, at(1)));
    await control("cron", at(3));
    await evict();
    await control("alarm", at(4));
    expect((await page(c)).records).toMatchObject([
      { start: at(2), end: null, evidenceQuality: "unknown" },
      { start: at(4), checks: ["agent_silent"], pages: 1 },
    ]);
    await control("advance", at(6));
    await event(heartbeat(root, 1, at(6)));
    await event(heartbeat(root, 1, at(5))); // late, never rewinds coverage
    await control("advance", at(9));
    await event(heartbeat(root, 1, at(9))); // cron missed too
    const result = await page(c);
    expect(result.coverage).toEqual({ service: root, environment: "unspecified", from: start, through: at(9) });
    expect(result.records.filter((r) => !r.wouldPage)).toMatchObject([
      { start: at(2), end: at(6) }, { start: at(7), end: at(9) },
    ]);
    expect(compare(result.records, [], { coverage: [result.coverage] })).toMatchObject({ unknown: 2, unknownMinutes: 6 });
    expect(calls).toEqual([]);
  });
});

it("credits a heartbeat from a node clock ahead of the receiver to the minute it arrived, never a future one", async () => {
  await runtime({}, async (c) => {
    await c.activate();
    await c.control("advance", at(1) + 20_000);
    expect((await c.event(heartbeat(root, 1, at(2) + 10_000))).status).toBe(200);
    await c.control("advance", at(2) + 20_000);
    expect((await c.event(heartbeat(root, 1, at(3) + 10_000))).status).toBe(200);
    await c.control("cron", at(3));
    const { records, coverage } = await page(c);
    // The node was alive in minutes 1 and 2 of the receiver's clock; minute 3 has not closed.
    expect(records).toEqual([]);
    expect(compare(records, [], { coverage: [coverage] })).toMatchObject({ coveredMinutes: 3, unknownMinutes: 0 });
  });
});

function minute(m: number, quality: "unknown" | "idle" | "complete") {
  return { v: 1, id: `edge:${m}`, service: root, node: root, at: at(m + 1), kind: "edge",
    payload: { minute: at(m), quality, hosts: quality === "complete" ? [
      { name: root, ok: 0, failed: 10, app4xx: 0, blocked: 0, rateLimited: 0, aborted: 0, topRoutes: [] },
    ] : [] } };
}

it("does not let a host incident certify the uncollected web tail during the grace period", async () => {
  await runtime({ bindings: fixture([web()]) }, async (c) => {
    await c.activate();
    await c.control("edge", wall(1), [1, 1, { recent: [minute(0, "idle")], baseline: [], issues: [] }]);
    await c.control("advance", wall(3) - 1);
    expect((await c.event(host(wall(3) - 1))).status).toBe(200);
    await c.evict();
    const { coverage, records } = await page(c);
    expect(records).toMatchObject([{ start: wall(3) - 1, pages: 1 }]);
    expect(coverage.through).toBe(at(1));
    expect(compare(records, [], { coverage: [coverage], window: { from: start, to: wall(3) } }).coveredMinutes).toBe(1);
  });
});

it("does not infer coverage of the activation minute from earlier linked readiness beats", async () => {
  const t = target();
  t.nodes.push(target("shadow", 1, node).nodes[0]!);
  await runtime({ bindings: fixture([t]) }, async (c) => {
    await c.prepare();
    expect((await c.event(heartbeat(root, 1, start))).status).toBe(200);
    await c.control("advance", at(1));
    expect((await c.event(heartbeat(node, 1, at(1)), key(node))).status).toBe(200);
    expect((await c.command("activate", 1, root, switches(1, [root, node]))).status).toBe(200);
    await c.control("cron", at(2));
    const { records, coverage } = await page(c);
    expect(records).toMatchObject([{ start: at(1), end: null, evidenceQuality: "unknown" }]);
    expect(compare(records, [], { coverage: [coverage] })).toMatchObject({ coveredMinutes: 1, unknownMinutes: 1, availability: 0 });
  });
});

it("requires every linked agent's authenticated heartbeat in the same minute before marking it usable", async () => {
  const t = target();
  t.nodes.push(target("shadow", 1, node).nodes[0]!);
  await runtime({ bindings: fixture([t]) }, async (c) => {
    await c.activate(1, [root, node]);
    await c.control("advance", at(1));
    expect((await c.event(heartbeat(root, 1, at(1)))).status).toBe(200);
    await c.evict();
    // No cron: B's first post-activation beat is in minute 2, not minute 1.
    await c.control("advance", at(2));
    expect((await c.event(heartbeat(node, 1, at(2)), key(node))).status).toBe(200);
    expect((await page(c)).records).toMatchObject([{ start: at(1), end: null, evidenceQuality: "unknown" }]);
    await c.control("advance", at(2) + 500);
    expect((await c.event(heartbeat(root, 1, at(2) + 500))).status).toBe(200);
    await c.control("cron", at(3));
    const { coverage, records } = await page(c);
    expect(records).toMatchObject([{ start: at(1), end: at(2) }]);
    expect(compare(records, [], { coverage: [coverage] })).toMatchObject({ coveredMinutes: 3, unknownMinutes: 1 });
    expect(c.calls).toEqual([]);
  });
});

it("does not let an alarm effect vouch for missed web minutes before a collector returns", async () => {
  await runtime({ bindings: fixture([web()]) }, async (c) => {
    await c.activate();
    await c.control("edge", wall(1), [1, 1, { recent: [minute(0, "complete")], baseline: [], issues: [] }]);
    await c.control("alarm", wall(3));
    const { records, coverage } = await page(c);
    expect(records).toMatchObject([{ pages: 1, evidenceQuality: "partial" }, { start: at(1), end: null, evidenceQuality: "unknown" }]);
    expect(compare(records, [], { coverage: [coverage] }).unknownMinutes).toBe(2);
    await c.control("edge", wall(4), [1, 1, { recent: [minute(3, "idle")], baseline: [], issues: [] }]);
    expect((await page(c)).records.at(-1)).toMatchObject({ start: at(1), end: at(3) });
  });
});

it.each([false, true])("keeps the uncollected tail unknown after delayed cron (sparse=%s)", async (sparse) => {
  await runtime({ bindings: fixture([web()]) }, async (c) => {
    await c.activate();
    const now = sparse ? 4 : 3;
    const collect = (scheduled: number, m: number, clock = now) => c.control("edge", wall(clock),
      [1, 1, { recent: [minute(m, "idle")], baseline: [], issues: [] }, wall(scheduled)]);
    await collect(1, 0, 1);
    await c.control("advance", wall(now));
    expect((await c.event(heartbeat(root, 1, wall(now)))).status).toBe(200);
    expect((await page(c)).records).toMatchObject([{ start: at(1), end: null, evidenceQuality: "unknown" }]);

    // A delayed invocation fills one minute, not the rest of the provisional gap.
    // The sparse case also leaves a missing minute before the one supplied.
    await collect(now - 1, now - 2);
    await c.evict();
    await collect(1, 0); // still older: cannot erase either side of the gap
    const prior = sparse ? [{ start: at(1), end: at(2), evidenceQuality: "unknown" }] : [];
    const partial = await page(c);
    expect(partial.coverage.through).toBe(at(now));
    expect(partial.records).toMatchObject([...prior, { start: at(now - 1), end: null, evidenceQuality: "unknown" }]);
    expect(compare(partial.records, [], { coverage: [partial.coverage] }).unknownMinutes).toBe(sparse ? 2 : 1);

    await collect(now, now - 1);
    const complete = await page(c);
    expect(complete.records).toMatchObject(prior);
    expect(compare(complete.records, [], { coverage: [complete.coverage] }).unknownMinutes).toBe(sparse ? 1 : 0);
  });
});

it("accounts for unknown, missing and empty edge collections, ignores overlapping replays and fences stale pages", async () => {
  await runtime({ bindings: fixture([web()]) }, async (c) => {
    const { activate, control, send, evict } = c;
    await activate();
    const collect = (m: number, ...recent: ReturnType<typeof minute>[]) => control("edge", wall(m), [1, 1, { recent, baseline: [], issues: [] }]);
    await collect(2, minute(1, "idle"), minute(0, "unknown"));
    await collect(5, minute(4, "complete"));
    await evict();
    await collect(5, minute(4, "complete"), minute(1, "unknown"));
    const first = await page(c, "&limit=1");
    expect(first.records).toMatchObject([{ start, end: at(1), evidenceQuality: "unknown" }]);
    expect(first.nextCursor).toBeTruthy();
    const q = `&cursor=${first.nextCursor}`;
    const more = await page(c, q);
    expect(more.records).toMatchObject([
      { start: at(2), end: at(4), evidenceQuality: "unknown" }, { start: at(5), pages: 1 },
    ]);
    expect(more.nextCursor).toBeNull();
    await collect(6);
    await collect(7, minute(6, "idle"));
    expect((await send(path + q, "GET", read)).status).toBe(409);
    const all = await page(c);
    expect(all.records.at(-1)).toMatchObject({ start: at(5), end: at(6), evidenceQuality: "unknown" });
    expect(all.coverage.through).toBe(at(7));
  });
});

function sharedBindings() {
  const second = { ...target(), generation: 2 };
  const bindings = fixture([target(), second]);
  bindings.MONITORING_VERIFIERS = bindings.MONITORING_VERIFIERS.replace(hash(key(root, 2)), hash(key()));
  return bindings;
}

async function switchShared(c: Client) {
  await c.prepare(2, at(1));
  expect((await c.event(heartbeat(root, 1, at(1)))).status).toBe(200);
  expect((await c.command("activate", 2)).status).toBe(200);
  await c.evict();
}

it.each([false, true])("reconciles a shared shadow incident resolved before restore, including a later opening (%s)", async (reopen) => {
  await runtime({ bindings: sharedBindings() }, async (c) => {
    await c.activate();
    expect((await c.event(host())).status).toBe(200);
    const opened = (await page(c)).records[0]!;
    await switchShared(c);
    expect(await page(c)).toMatchObject({ generation: 2, coverage: { from: at(1) }, evictions: { orphaned: 0 },
      records: [{ ...opened, evidenceQuality: "partial" }] });
    expect(await c.control("retained", at(1))).toBe(1); // one physical record across both slots
    expect((await c.status()).shadow).toMatchObject({ open: 0, page: 0 });
    await c.control("advance", at(2));
    const clear = host(at(2), false);
    expect((await c.event(clear)).status).toBe(200);
    expect((await c.event(clear)).status).toBe(200);
    await c.control("alarm", at(32));
    await c.evict();
    const resolved = await page(c);
    const expected = { ...opened, end: at(32), evidenceQuality: "partial" };
    expect(resolved.records.filter((r) => r.wouldPage)).toEqual([expected]);
    expect(resolved.evictions.orphaned).toBe(0);
    expect((await c.status()).shadow).toMatchObject({ open: 0, page: 0, resolve: 1 });
    await c.control("advance", at(33));
    if (reopen) expect((await c.event(host(at(33)))).status).toBe(200);
    expect((await c.command("restore", 2)).status).toBe(200);
    await c.evict();
    expect((await c.event(heartbeat(root, 1, at(33)))).status).toBe(200);
    const restored = await page(c);
    expect(restored.generation).toBe(1);
    expect(restored.records.filter((r) => r.wouldPage)).toEqual(reopen
      ? [expected, { ...opened, generation: 2, start: at(33), evidenceQuality: "partial" }] : [expected]);
    expect(restored.records.filter((r) => !r.wouldPage)).toMatchObject([{ start: at(1), end: at(33), evidenceQuality: "unknown" }]);
    expect(restored.evictions.orphaned).toBe(0);
    expect(compare(restored.records, [], { coverage: [restored.coverage] }).unknownMinutes).toBe(32);
    expect(c.calls).toEqual([]);
  });
});

it("carries a shared shadow incident opened during the rollback window and resolves it once after restore", async () => {
  await runtime({ bindings: sharedBindings() }, async (c) => {
    await c.activate();
    await switchShared(c);
    await c.control("advance", at(2));
    const failure = host(at(2));
    expect((await c.event(failure)).status).toBe(200);
    const opened = (await page(c)).records.find((r) => r.wouldPage)!;
    await c.control("advance", at(3));
    expect((await c.command("restore", 2)).status).toBe(200);
    await c.evict();
    expect((await c.event(failure)).status).toBe(200);
    expect((await c.event(heartbeat(root, 1, at(3)))).status).toBe(200);
    expect((await page(c)).records.filter((r) => r.wouldPage)).toEqual([{ ...opened, evidenceQuality: "partial" }]);
    expect((await c.event(host(at(3), false))).status).toBe(200);
    await c.control("alarm", at(33));
    await c.control("alarm", at(33));
    await c.evict();
    const restored = await page(c);
    expect(restored.records.filter((r) => r.wouldPage)).toEqual([{ ...opened, end: at(33), evidenceQuality: "partial" }]);
    expect(restored.evictions.orphaned).toBe(0);
    expect((await c.status()).shadow).toMatchObject({ open: 0, page: 0, resolve: 1 });
    expect(c.calls).toEqual([]);
  });
});

it("does not resurrect an expired shared shadow incident or certify its missing evidence", async () => {
  await runtime({ bindings: sharedBindings() }, async (c) => {
    await c.activate();
    expect((await c.event(host())).status).toBe(200);
    await switchShared(c);
    const late = at(9 * 1440);
    await c.control("advance", late);
    expect((await c.command("restore", 2)).status).toBe(200);
    await c.evict();
    expect((await c.event(heartbeat(root, 1, late))).status).toBe(200);
    const restored = await page(c);
    expect(restored.records.filter((r) => r.wouldPage)).toEqual([]);
    expect(restored.evictions.orphaned).toBeGreaterThan(0);
    expect(restored.coverage.from).toBe(late);
  });
});

it("isolates service and environment on activation and restores the paused history with a gap", async () => {
  const bindings = fixture([{ ...target(), environment: "prod" }, { ...target("shadow", 2), environment: "prod" },
    { ...target("shadow", 1, stage), environment: "staging" }]);
  await runtime({ bindings }, async (c) => {
    const { activate, control, event, command, evict, send } = c;
    await activate();
    await event(host());
    await c.prepare(1, start, stage);
    expect((await event(heartbeat(stage), key(stage))).status).toBe(200);
    expect((await command("activate", 1, stage, switches(1, [stage]))).status).toBe(200);
    expect(await (await send(`/v1/shadow?service=${stage}`, "GET", read)).json()).toMatchObject({
      records: [], coverage: { service: stage, environment: "staging" },
    });
    await control("advance", at(1));
    await activate(2, [root], at(1));
    expect(await page(c)).toMatchObject({ generation: 2, records: [], coverage: { environment: "prod", from: at(1) } });
    await event(host(at(1)), key(root, 2));
    expect((await page(c)).records).toMatchObject([{ environment: "prod", start: at(1) }]);
    await evict();
    await control("advance", at(5));
    expect((await command("restore", 2)).status).toBe(200);
    await event(heartbeat(root, 1, at(5)));
    expect(await page(c)).toMatchObject({ generation: 1, coverage: { environment: "prod", from: start, through: at(5) },
      records: [{ environment: "prod", start, pages: 1 }, { environment: "prod", start: at(1), end: at(5), evidenceQuality: "unknown" }] });
    expect((await command("revoke", 9)).status).toBe(200);
    expect((await send(path, "GET", read)).status).toBe(404);
  });
});

it("expires paused history in storage even if the previous activation is never restored", async () => {
  await runtime({ bindings: fixture([target(), target("live", 2)]) }, async (c) => {
    await c.activate();
    await c.event(host());
    await c.activate(2);
    const boundary = at(8 * 1440);
    await c.control("cron", boundary);
    expect(await c.control("retained", boundary)).toBe(1);
    await c.control("cron", boundary + min);
    await c.evict();
    expect(await c.control("retained", boundary + min)).toBe(0);
    expect(c.calls).toEqual([]);
  });
});

it("does not publish a live incident as shadow or replay a shadow page when enabling live", async () => {
  const live = target("live", 2);
  live.nodes[0]!.settings.incident.recovery_minutes = 1;
  await runtime({ bindings: fixture([target(), live]) }, async (c) => {
    const { activate, event, control, calls, send, command } = c;
    await activate();
    await event(host());
    await activate(2);
    await event(host(), key(root, 2));
    await control("alarm"); await control("alarm");
    expect(calls.map((e) => [e.kind, e.mode])).toEqual([["open", "live"], ["page", "live"]]);
    expect((await send(path, "GET", read)).status).toBe(404);
    // The live writer alone can cancel and resolve its incident: no rollback until it has.
    expect((await command("restore", 2)).status).toBe(409);
    await control("advance", at(1)); await event(host(at(1), false), key(root, 2));
    for (let i = 0; i < 4; i++) await control("alarm", at(2));
    expect(calls.map((e) => [e.kind, e.mode]).slice(2)).toEqual([["cancel", "live"], ["note", "live"], ["resolve", "live"]]);
    expect((await command("restore", 2)).status).toBe(200);
    // Its own page once, then the paused live interval as an unknown gap.
    expect((await page(c)).records).toMatchObject([{ pages: 1, generation: 1, severity: "major" },
      { evidenceQuality: "unknown", wouldPage: false }]);
  });
});

it("makes no monitoring requests when no services are active", async () => {
  await runtime({ bindings: fixture([]) }, async ({ control, calls, heartbeatResponses }) => {
    await control("cron", at(1));
    expect(heartbeatResponses).toEqual([]);
    expect(calls).toEqual([]);
  });
});
