import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fixture from "../../test/fixtures/monitoring/v1.json" with { type: "json" };
import { SETTLE_MINUTES } from "../src/edge.js";
import { acknowledge, enroll, initialState, reduce, reduceEdgeBatch, type Effect } from "../src/episodes.js";
import type { EdgeHost, EdgeObservation, ObservationV1, Settings } from "../src/types.js";

const service = "shop.example.test";
const other = "worker.example.test";
const min = 60_000;
const at = (m: number) => Date.UTC(2026, 0, 12, 10) + m * min;
const settings = fixture.settings as Settings;
const check = (checks: Settings["checks"]): Settings => ({ ...settings, checks });
const unavailable = check({ http_unavailable: settings.checks.http_unavailable });
const seq = <T>(start: number, end: number, make: (m: number) => T) => Array.from({ length: end - start + 1 }, (_, i) => make(i + start));

beforeEach(() => { vi.stubGlobal("fetch", () => { throw new Error("unexpected network"); }); });
afterEach(() => { vi.unstubAllGlobals(); });

function host(name = service, ok = 0, failed = 0, app4xx = 0): EdgeHost {
  return { name, ok, failed, app4xx, blocked: 0, rateLimited: 0, aborted: 0, topRoutes: [] };
}
function edge(m: number, hosts: EdgeHost[], quality: EdgeObservation["payload"]["quality"] = "complete"): EdgeObservation {
  return { v: 1, id: `edge:${at(m - 1)}`, service, node: service, kind: "edge", at: at(m), payload: { minute: at(m - 1), hosts, quality } };
}
const bad = (m: number) => edge(m, [host(service, 0, 4)]);
const healthy = (m: number) => edge(m, [host(service, 10)]);
const idle = (m: number) => edge(m, [], "idle");
const unknown = (m: number) => edge(m, [], "unknown");
function agent(m: number, payload: Extract<ObservationV1, { kind: "host" }>["payload"], node = service): ObservationV1 {
  return { v: 1, id: `sample:${at(m)}:${payload.signal}:${Number(payload.active)}`, service, node, kind: "host", at: at(m), payload };
}
const memory = (m: number, active: boolean, node = service, workload = "host") => agent(m, { signal: "memory_high", active, workload }, node);
const loss = (m: number, taskId: string, active = true, node = service) => agent(m, {
  signal: "container_restart", active, workload: "shop/web", taskId, exitCode: 137, oom: true, memoryPct: 99,
}, node);
const beat = (m: number, node = service): ObservationV1 => ({
  v: 1, id: `beat:${m}`, kind: "heartbeat", node, service, at: at(m), payload: {
    version: "1.2.3", bootId: "boot", configHash: "a".repeat(64), features: [], recordingBytes: 0, telemetryDrops: 0,
  },
});
const tick = (m: number, generation = 1): ObservationV1 => ({
  v: 1, id: `tick:${m}`, kind: "tick", node: service, service, at: at(m), payload: { generation, deadline: at(m) },
});
function run(events: ObservationV1[], using = settings, state = initialState(service)) {
  const effects: Effect[] = [];
  for (const event of events) {
    const r = reduce(state, event, using);
    effects.push(...r.effects);
    state = r.state;
  }
  return { state, effects, pages: effects.filter((e) => e.kind === "page") };
}

it("opens once for three brands, OOM and duplicate ticks; a healthy sibling cannot recover another brand", () => {
  const names = ["blue.example.test", "red.example.test", "green.example.test"];
  const brands = (m: number, failed: number) => edge(m, [host(service, 200), ...names.map((n, i) => i < failed ? host(n, 0, 5) : host(n, 5))]);
  const r = run([brands(-1, 3), brands(0, 3), loss(1, "first"), loss(1, "first"), tick(2), tick(2), brands(2, 1), loss(3, "first", false)]);
  expect(r.effects.filter((e) => e.kind === "open")).toHaveLength(1);
  expect(r.pages).toMatchObject([{ severity: "major" }]);
  expect(r.state.starts).toEqual([at(0)]);
  expect(Object.keys(r.state.active)).toEqual(["brand_unreachable:blue.example.test"]);
  expect(r.state.recoveredAt).toBeNull();
  expect(r.effects).toContainEqual(expect.objectContaining({ kind: "note", signals: [expect.objectContaining({ evidence: expect.objectContaining({ oom: true, memoryPct: 99 }) })] }));
  expect(reduce(r.state, brands(4, 0), settings).state.recoveredAt).toBe(at(4));
});

it("keeps the threshold history and clears a symptom once its failures have left it, even in reordered overlapping batches", () => {
  const using = check({ http_5xx: { enabled: true, severity: "major", window_minutes: 3, min_ratio: 0.05, min_errors: 3 } });
  const batch = { recent: [healthy(3), healthy(1), bad(2), healthy(0), bad(2)], baseline: [] };
  const result = reduceEdgeBatch(initialState(service), batch, using);
  expect(result.effects.filter((e) => e.kind === "page")).toMatchObject([{ at: at(2), severity: "major" }]);
  expect(result.state.active).toHaveProperty("http_5xx"); // One clean minute is not a recovery.
  const replay = reduceEdgeBatch(result.state, batch, using);
  expect(replay.effects).toEqual([]);
  expect(replay.state).toEqual(result.state);
  const cleared = reduceEdgeBatch(result.state, { recent: [healthy(5), healthy(4), bad(2)], baseline: [] }, using);
  expect(cleared.state).toMatchObject({ active: {}, recoveredAt: at(5), pending: null });
  const stale = reduce(cleared.state, bad(5), using);
  expect(stale.state.recoveredAt).toBe(at(5));
  expect(stale.effects.some((e) => e.kind === "page")).toBe(false);
});

it("uses last-week evidence only as a baseline, and recovers without it once the rise has left the window", () => {
  const week = 7 * 24 * 60;
  const using = check({ http_4xx_spike: settings.checks.http_4xx_spike });
  const baseline = seq(-week, 4 - week, healthy);
  const recent = [...seq(0, 3, healthy), edge(4, [host(service, 0, 0, 10)])];
  const spike = reduceEdgeBatch(initialState(service), { baseline, recent }, using);
  expect(spike.state.starts).toEqual([]); // Minor: no start for the flapping count.
  expect(spike.state.activeSeverity).toBe("minor");
  // The ten are still in the five-minute window until minute 9, and there is nothing to compare them with.
  expect(run(seq(5, 8, healthy), using, spike.state).state.recoveredAt).toBeNull();
  const recovered = run([...seq(5, 36, healthy), tick(36)], using, spike.state);
  expect(recovered.state.recoveredAt).toBe(at(9));
  expect(recovered.effects.some((e) => e.kind === "resolve")).toBe(false);
  const valid = reduceEdgeBatch(recovered.state, { baseline: seq(33 - week, 37 - week, healthy), recent: [healthy(37)] }, using);
  expect(valid.state.recoveredAt).toBe(at(9));
  expect(valid.state.edge.recent.length).toBeLessThanOrEqual(5);
  expect(valid.state.edge.baseline.length).toBeLessThanOrEqual(5);
});

it("cancels a gap's stale escalation without manufacturing a recovery or another flap on resumed errors", () => {
  const r = run([bad(-1), bad(0), idle(1), unknown(2), ...seq(3, 31, idle)], unavailable);
  expect(r.state).toMatchObject({ pending: null, recoveredAt: null, peak: "critical", starts: [at(0)] });
  expect(r.effects.filter((e) => e.kind === "cancel")).toHaveLength(1);
  expect(r.effects.some((e) => e.kind === "resolve")).toBe(false);
  const resumed = run([bad(32), bad(33)], unavailable, r.state);
  expect(resumed.pages).toHaveLength(0);
  expect(resumed.state.activeSeverity).toBe("critical");
  expect(resumed.state.generation).toBe(1);
});

it("only 30 consecutive explicit idle minutes can close as unconfirmed; another active signal vetoes it", () => {
  const input = [bad(-1), bad(0), ...seq(1, 30, idle)];
  const r = run(input);
  expect(r.effects.filter((e) => e.kind === "resolve")).toMatchObject([{ at: at(30), reason: "recovery_unconfirmed" }]);
  expect(r.effects).toContainEqual(expect.objectContaining({ kind: "note", reason: "recovery_unconfirmed" }));
  expect(run([memory(-2, true), ...input]).effects.some((e) => e.kind === "resolve")).toBe(false);
  expect(run([bad(-1), bad(0), idle(1), ...seq(3, 30, idle), tick(31)]).effects.some((e) => e.kind === "resolve")).toBe(false);
  expect(run([...seq(0, 30, idle), ...seq(31, 70, unknown)]).effects).toEqual([]);
});

it("requires 30 minutes of positive edge evidence, not a recovery timer, missing or unknown minutes", () => {
  const recovered = run([bad(-1), bad(0), healthy(1), tick(31)], unavailable);
  expect(recovered.effects.some((e) => e.kind === "resolve")).toBe(false);
  // Minutes 2 to 32 have no evidence, so the clock stands still until minute 33.
  const r = run([unknown(32), ...seq(33, 61, healthy)], unavailable, recovered.state);
  expect(r.effects.some((e) => e.kind === "resolve")).toBe(false);
  expect(reduce(r.state, healthy(62), unavailable).effects).toContainEqual(expect.objectContaining({ kind: "resolve", reason: "healthy" }));
});

it("keeps independent node/workload watermarks and never lets late clears rewind a failure", () => {
  const r = run([memory(3, true), memory(2, true, other), memory(3, true, other, "shop/web"), memory(4, false), memory(5, false, other),
    memory(2, false, other, "shop/web")]);
  expect(r.state.activeSeverity).toBe("minor");
  expect(Object.keys(r.state.active)).toHaveLength(1);
  expect(r.state.recoveredAt).toBeNull();
  expect(r.effects.filter((e) => e.kind === "note" && e.reason === "late")).toMatchObject([
    { signals: [{ at: at(2), active: false, evidence: { node: other, workload: "shop/web" } }] },
  ]);
  expect(reduce(r.state, memory(6, false, other, "shop/web"), settings).state.recoveredAt).toBe(at(6));
});

it("keeps task pressure separate from the replacement, host and lost-task restart signal", () => {
  const pressure = (m: number, taskId: string, active: boolean) => agent(m, { signal: "memory_high", active, workload: "shop/web", taskId });
  const r = run([memory(0, true), pressure(1, "old", true), pressure(2, "next", true), loss(3, "old"),
    pressure(3, "old", false), memory(4, false), loss(5, "old", false)]);
  expect(r.state.activeSeverity).toBe("minor");
  expect(Object.values(r.state.active)).toMatchObject([{ evidence: { taskId: "next" } }]);
  expect(r.pages).toHaveLength(1);
  expect(r.state.starts).toEqual([]);
  expect(reduce(r.state, pressure(6, "next", false), settings).state.recoveredAt).toBe(at(6));
});

it("coalesces repeated reports in the same minute and treats a stall as availability, not another check", () => {
  const stall = agent(0, { signal: "request_stalled", workload: "shop/web", active: true, route: "/item/{id}/" });
  const r = run([stall, ...seq(1, 20, (i) => ({ ...stall, id: `repeat:${i}`, at: at(0) + i }))]);
  expect(r.pages).toMatchObject([{ severity: "critical" }]);
  expect(r.effects.filter((e) => e.kind === "note").length).toBeLessThanOrEqual(1);
  expect(r.effects[0]).toMatchObject({ signals: [{ check: "http_unavailable", evidence: { route: "/item/{id}/" } }] });
  expect(run([stall, memory(1, true), loss(1, "one")], check({})).effects).toEqual([]);
});

it("deduplicates lost tasks across OOM/die reports and counts abnormal restarts across linked nodes only", () => {
  const planned = agent(0, { signal: "container_restart", active: true, taskId: "planned", workload: "shop/web", exitCode: 0 });
  const r = run([planned, loss(1, "one"), loss(2, "one"), loss(3, "two", true, other), loss(4, "three")]);
  expect(r.pages.map((e) => [e.at, e.severity])).toEqual([[at(1), "minor"], [at(4), "major"]]);
  expect(r.state.starts).toEqual([at(4)]); // Counted once it turned Major.
  const done = run([loss(5, "one", false), loss(6, "two", false, other), loss(7, "three", false)], settings, r.state);
  expect(done.state).toMatchObject({ recoveredAt: at(7), activeSeverity: null, pending: null, peak: "major" });
  expect(run([loss(8, "three")], settings, done.state).pages).toEqual([]);
});

it("a recovered restart pages once without a stuck signal or a second notification on replay", () => {
  const r = run([loss(0, "recovered", false), loss(1, "recovered", false), tick(30)]);
  expect(r.pages).toMatchObject([{ severity: "minor", callAt: null }]);
  expect(r.effects.filter((e) => e.kind === "resolve")).toMatchObject([{ at: at(30) }]);
  expect(r.state.active).toEqual({});
});

it("accepts an unpaired recovered task with unknown exit reason and never counts a paired clear as a second start", () => {
  const recovered = (m: number, taskId: string) => agent(m, { signal: "container_restart", workload: "shop/web", taskId, active: false });
  const r = run([loss(0, "one"), recovered(1, "one"), recovered(2, "one"), recovered(4, "two"), recovered(5, "two")]);
  expect(r.state).toMatchObject({ starts: [], recoveredAt: at(4), active: {} });
  // Two restarts of one workload: the second is the same Minor problem again.
  expect(r.pages.map((e) => [e.at, e.severity])).toEqual([[at(0), "minor"]]);
  expect(r.effects.filter((e) => e.kind === "note" && e.reason === "recurrence")).toHaveLength(1);
});

it("a long-running loss cannot become a standalone restart on a retried recovery after its lookback expired", () => {
  const r = run([loss(0, "one"), loss(70, "one", false), loss(71, "one", false)]);
  expect(r.pages).toHaveLength(1);
  expect(r.state.recoveredAt).toBe(at(70));
});

it("counts independently arriving task losses in one service window and unwinds the triggering loop on recovery", () => {
  const r = run([loss(3, "one"), loss(4, "two"), loss(2, "three", true, other)]);
  expect(r.state.activeSeverity).toBe("major");
  expect(r.state.starts).toHaveLength(1);
  const cleared = reduce(r.state, loss(5, "three", false, other), settings);
  expect(cleared.state).toMatchObject({ activeSeverity: "minor", peak: "major", recoveredAt: null, pending: null });
  expect(run([loss(0, "one"), loss(1, "two"), loss(60, "three")]).state.activeSeverity).toBe("minor");
});

it("does not reopen a recovered incident on a delayed older edge batch", () => {
  const r = run([memory(2, true), memory(4, false), bad(0), bad(1)]);
  expect(r.pages.map((e) => e.severity)).toEqual(["minor"]);
  expect(r.state.recoveredAt).toBe(at(4));
});

it("expires a still-failing brand even when its sibling already has incomplete evidence", () => {
  const both = (m: number) => edge(m, [host(service, 100), host("a.example.test", 0, 10), host("b.example.test", 0, 10)]);
  const r = run([both(0), both(1), edge(2, [host(service, 100), host("a.example.test", 0, 10), host("b.example.test")])]);
  expect(r.state.pending?.severity).toBe("major");
  // Edge minutes are judged SETTLE_MINUTES late; the evidence then lasts one more collection cycle.
  const expired = reduce(r.state, tick(4 + SETTLE_MINUTES), settings);
  expect(expired.effects).toContainEqual(expect.objectContaining({ kind: "cancel", notificationId: r.state.pending!.id }));
  expect(expired.state.recoveredAt).toBeNull();
  expect(expired.wakeAt).toBeNull();
});

it("does not keep a disabled heartbeat alarm due forever", () => {
  const enrolled = enroll(initialState(service), service, at(0), settings);
  const disabled = reduce(enrolled.state, tick(5, 0), check({}));
  expect(disabled.effects).toEqual([]);
  expect(disabled.wakeAt).toBeNull();
});

it.each(["recovered first", "active first"])("equal-time restart_loop Major keeps one ladder: %s", (order) => {
  const first = [loss(0, "one", false), loss(0, "two", false, other)];
  const recovered = loss(10, "three", false, "third.example.test");
  const active = loss(10, "four", true, "fourth.example.test");
  const pair = order === "recovered first" ? [recovered, active] : [active, recovered];
  const r = run([...first, ...pair, { ...active, id: "repeat", at: at(11) }]);
  expect(r.state.starts).toEqual([at(10)]);
  expect(r.state.activeSeverity).toBe("major");
  expect(r.state.pending).toMatchObject({ severity: "major", callAt: at(25) });
  const canceled = r.effects.filter((e) => e.kind === "cancel").map((e) => e.notificationId);
  const majors = r.pages.filter((page) => page.severity === "major");
  expect(majors.filter((page) => !canceled.includes(page.id))).toMatchObject([{ id: r.state.pending!.id }]);
  expect(majors).toHaveLength(order === "recovered first" ? 2 : 1);
});

it.each([
  { flapping: true, ack: false, alarmFirst: false }, { flapping: true, ack: false, alarmFirst: true },
  { flapping: false, ack: false, alarmFirst: false }, { flapping: false, ack: false, alarmFirst: true },
  { flapping: true, ack: true, alarmFirst: false }, { flapping: true, ack: true, alarmFirst: true },
])("rearms only for a surviving Major, never for a Minor: major=$flapping ack=$ack alarmFirst=$alarmFirst", ({ flapping, ack, alarmFirst }) => {
  const using = check({
    http_unavailable: { enabled: true, duration_minutes: 1, severity: "major" },
    flapping: { enabled: flapping, failures: 3, window_minutes: 30, severity: "major" },
    agent_silent: { enabled: true, minutes: 5, severity: flapping ? "major" : "minor" },
    container_restart: { enabled: true, severity: "major" },
  });
  const prior = run([bad(0), healthy(1), bad(5), healthy(6), bad(10), unknown(11)], using);
  expect(prior.state.pending).toBeNull();
  const enrolled = enroll(prior.state, other, at(11), using);
  const from = ack ? acknowledge(enrolled.state, { at: at(11), generation: 1, severity: "major" }).state : enrolled.state;
  const pulse = loss(16, "recovered", false);
  const pair = alarmFirst ? [tick(16), pulse] : [pulse, tick(16)];
  const r = run([...pair, tick(16), unknown(17)], using, from);
  expect(r.state.starts).toEqual([at(0), at(5), at(10)]);
  expect(r.state.activeSeverity).toBe(flapping ? "major" : "minor");
  expect(r.effects.filter((e) => e.kind === "cancel")).toEqual([]);
  if (flapping && !ack) {
    expect(r.pages).toMatchObject([{ at: at(16), callAt: at(31), severity: "major" }]);
    expect(r.state.pending?.id).toBe(r.pages[0]!.id);
  } else {
    expect(r.pages).toEqual([]);
    expect(r.state.pending).toBeNull();
  }
});

it("two equal-time recovered restart_loop Major pulses never rearm a canceled ladder", () => {
  const r = run([loss(0, "one", false), loss(0, "two", false, other),
    loss(10, "three", false, "third.example.test"), loss(10, "four", false, "fourth.example.test")]);
  expect(r.pages.map((page) => page.severity)).toEqual(["minor", "major"]);
  expect(r.effects.filter((e) => e.kind === "cancel")).toMatchObject([{ notificationId: r.pages[1]!.id }]);
  expect(r.state.pending).toBeNull();
});

it("two independent recovered restart pulses at the third start page the crash loop just once, and never Critical", () => {
  const fourth = { ...loss(20, "four", false, other), id: "independent" };
  const r = run([loss(0, "one", false), loss(10, "two", false), loss(20, "three", false), fourth]);
  expect(r.pages.map((page) => [page.at, page.severity])).toEqual([[at(0), "minor"], [at(20), "major"]]);
  expect(r.state.starts).toEqual([at(20)]);
  expect(r.state.activeSeverity).toBeNull();
});

it("renews the Major policy on resumed evidence but does not count a new episode", () => {
  const using = check({ http_unavailable: { enabled: true, duration_minutes: 1, severity: "major" } });
  const r = run([bad(0), unknown(1), bad(2), bad(3), bad(4)], using);
  expect(r.pages.map((e) => e.callAt)).toEqual([at(15), at(17)]);
  expect(r.effects.filter((e) => e.kind === "cancel")).toHaveLength(1);
  expect(r.state.pending?.callAt).toBe(at(17));
  expect(r.state.starts).toEqual([at(0)]);
});

const stalled = [agent(0, { signal: "request_stalled", active: true, workload: "shop/web" }),
  agent(1, { signal: "request_stalled", active: false, workload: "shop/web" })];

it("a web stall cannot resolve on unknown or missing edge evidence, unlike a host-only service", () => {
  const web = initialState(service, "live", true);
  const r = run([...stalled, ...seq(2, 31, unknown)], unavailable, web);
  expect(r.effects.filter((e) => e.kind === "resolve")).toEqual([]);
  expect(r.state.recoveredAt).toBeNull();
  expect(run([...stalled, tick(31)], unavailable, web).effects.some((e) => e.kind === "resolve")).toBe(false);
  const hostOnly = run([...stalled, tick(31)], unavailable, initialState(service, "live", false));
  expect(hostOnly.effects.filter((e) => e.kind === "resolve")).toMatchObject([{ at: at(31), reason: "healthy" }]);
  const healthyAgain = run(seq(32, 62, healthy), unavailable, r.state);
  expect(healthyAgain.effects.filter((e) => e.kind === "resolve")).toMatchObject([{ at: at(62), reason: "healthy" }]);
});

it("web recovery needs a real verdict for the stalled check, and valid site evidence even on unrelated incidents", () => {
  const web = initialState(service, "live", true);
  const tooSparse = seq(2, 32, (m) => edge(m, [host(service, 1)]));
  const sparse = run([...stalled, ...tooSparse], unavailable, web);
  expect(sparse.effects.some((e) => e.kind === "resolve")).toBe(false);
  const missing = run([memory(0, true), memory(1, false), ...seq(2, 32, unknown)], settings, web);
  expect(missing.effects.some((e) => e.kind === "resolve")).toBe(false);
});

it("30 idle minutes following a web stall close as unconfirmed, not healthy", () => {
  const r = run([...stalled, ...seq(2, 31, idle)], unavailable, initialState(service, "live", true));
  expect(r.effects.filter((e) => e.kind === "resolve")).toMatchObject([{ at: at(31), reason: "recovery_unconfirmed" }]);
});

it("processes an earned recovery before a later heartbeat deadline on a delayed alarm", () => {
  const using = check({ memory_high: { enabled: true, severity: "major" }, agent_silent: settings.checks.agent_silent });
  const first = run([memory(0, true), memory(1, false)], using);
  const ack = acknowledge(first.state, { generation: 1, at: at(1), severity: "major" });
  const enrolled = enroll(ack.state, other, at(29), using);
  expect(enrolled.wakeAt).toBe(at(31));
  const r = reduce(enrolled.state, { ...tick(31), at: at(35) }, using);
  expect(r.effects).toMatchObject([{ kind: "resolve", generation: 1, at: at(31) },
    { kind: "open", generation: 2 }, { kind: "page", generation: 2, severity: "major" }]);
  expect(r.state.ack).toBeNull();
  expect(r.state.starts).toEqual([at(34)]);
  expect(r.state.pending?.callAt).toBe(at(50)); // policy starts when the late wake requests delivery
  const earlier = enroll(ack.state, other, at(25), using);
  const same = reduce(earlier.state, { ...tick(30), at: at(35) }, using);
  expect(same.state.generation).toBe(1);
  expect(same.state.activeSeverity).toBe("major");
  expect(same.state.ack).toBe("major");
});

it("only confirmed enrollment arms silence, independently of site traffic and the other node's heartbeats", () => {
  const empty = initialState(service);
  expect(run([beat(0), tick(5, 0)], settings, empty).effects).toEqual([]);
  const first = enroll(empty, service, at(0), settings);
  expect(first.wakeAt).toBe(at(5));
  expect(enroll(first.state, service, at(2), settings).wakeAt).toBe(at(5));
  const second = enroll(first.state, other, at(0), settings);
  const silent = run([beat(4), healthy(5), tick(5, 0), tick(5, 0), beat(3, other)], settings, second.state);
  expect(silent.pages).toMatchObject([{ severity: "major", at: at(5) }]);
  expect(Object.keys(silent.state.active)).toEqual([`agent_silent:${other}`]);
  const recovered = reduce(silent.state, beat(6, other), settings);
  expect(recovered.state.recoveredAt).toBe(at(6));
  expect(recovered.wakeAt).toBe(at(9));
  expect(reduce(recovered.state, beat(9), settings).wakeAt).toBe(at(11));
  expect(reduce(recovered.state, tick(9, 0), settings).effects).toEqual([]);
});
