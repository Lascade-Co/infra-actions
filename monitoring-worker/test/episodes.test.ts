import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fixture from "../../test/fixtures/monitoring/v1.json" with { type: "json" };
import type { CrashMinute, RunRecord, RunsPayload } from "../../src/monitoring/types.js";
import { dueTimes, parseCron } from "../src/cron.js";
import { SETTLE_MINUTES } from "../src/edge.js";
import { acknowledge, closeOut, dismiss, enroll, initialState, reconcileClosedNote, reduce, retire, sequenceOf, type Effect, type ServiceState } from "../src/episodes.js";
import { carryRuns } from "../src/runs.js";
import type { Symptom } from "../src/signals.js";
import type { ObservationV1, Settings } from "../src/types.js";

const service = "shop.example.test";
const minute = 60_000;
const at = (m: number) => Date.UTC(2026, 0, 12, 10) + m * minute;
const time = (ms: number) => new Date(ms).toISOString().slice(11, 16);
const defaults = fixture.settings as Settings;
const settings: Settings = { ...defaults, checks: { ...defaults.checks, memory_high: { enabled: true, severity: "major" } } };

beforeEach(() => { vi.stubGlobal("fetch", () => { throw new Error("unexpected network"); }); });
afterEach(() => { vi.unstubAllGlobals(); });

function memory(m: number, active: boolean, node = service): ObservationV1 {
  return { v: 1, service, node, kind: "host", id: `memory:${at(m)}:${Number(active)}`, at: at(m),
    payload: { signal: "memory_high", workload: "host", active } };
}

function tick(m: number, generation = 1, deadline = at(m)): ObservationV1 {
  return { v: 1, service, node: service, kind: "tick", at: at(m), id: `tick:${at(m)}`, payload: { generation, deadline } };
}

function replay(inputs: ObservationV1[], from = initialState(service, "live"), using = settings) {
  const effects: Effect[] = [];
  const states: ServiceState[] = [];
  let state = from;
  for (const input of inputs) {
    const next = reduce(state, input, using);
    effects.push(...next.effects);
    states.push(next.state);
    state = next.state;
  }
  const opened = () => effects.filter((e) => e.kind === "open");
  const criticalPages = () => effects.filter((e) => e.kind === "page" && e.severity === "critical").map((e) => time(e.at));
  // OneUptime owns this policy clock. No Worker +15 timer or second notification.
  const callsAt = (clock: string) => states.filter((s, i) => time(inputs[i]!.at) === clock && s.pending?.callAt === inputs[i]!.at);
  const resolvedAt = () => effects.filter((e) => e.kind === "resolve").map((e) => time(e.at))[0];
  return { effects, states, state, opened, criticalPages, callsAt, resolvedAt };
}

// The announcing sequence of an effect: the third field of its stable ID.
const seq = (e: Effect) => Number(e.id.split(":").at(-2));
const web = (m: number, active: boolean, signal: "memory_high" | "request_stalled" = "memory_high"): ObservationV1 => ({
  v: 1, service, node: service, kind: "host", at: at(m), id: `${signal}:web:${m}:${Number(active)}`, payload: { signal, workload: "shop/web", active } });
const beat = (m: number): ObservationV1 => ({ v: 1, service, node: "other.example.test", kind: "heartbeat", id: `beat:${m}`, at: at(m),
  payload: { version: "1.2.3", configHash: "a".repeat(64), bootId: "boot", features: [], telemetryDrops: 0, recordingBytes: 0 } });
const flapping: Settings = { ...settings, checks: { ...settings.checks,
  flapping: { enabled: true, severity: "critical", failures: 3, window_minutes: 30 } } };

it("keeps flapping starts across a human closure", () => {
  const first = replay([memory(0, true)], undefined, flapping);
  const closed = dismiss(first.state, { generation: 1, at: at(1), confirmed: 1 }, flapping).state;
  const r = replay([memory(2, false), memory(5, true), memory(6, false), memory(10, true)], closed, flapping);
  expect(r.opened().map((e) => e.generation)).toEqual([2]);
  expect(r.effects.filter((e) => e.kind === "page").map((e) => [time(e.at), e.severity])).toEqual([["10:05", "major"], ["10:10", "critical"]]);
});

it.each([true, false])("counts a pressure-dropped recurrence once, even if reported again before recovery=%s", (repeat) => {
  const recovered = replay([memory(0, true), memory(1, false)], undefined, flapping);
  const recurrence = memory(5, true);
  const failed = reduce(recovered.state, recurrence, flapping);
  const closed = dismiss(failed.state, { generation: 1, at: at(5), confirmed: recovered.state.sequence, dropUnseen: true }, flapping);
  expect(closed.effects).toEqual([]);
  const quiet = replay([recurrence, beat(6)], closed.state, flapping);
  expect(quiet.effects).toEqual([]);
  const inputs = repeat ? [memory(6, true), memory(6, true), memory(6.5, true)] : [];
  const r = replay([...inputs, memory(7, false), memory(8, true)], quiet.state, flapping);
  expect(r.effects.filter((e) => e.kind === "page").map((e) => [time(e.at), e.severity])).toEqual(
    repeat ? [["10:06", "major"], ["10:08", "critical"]] : [["10:08", "critical"]]);
  expect(r.state.starts).toEqual([at(0), at(5), at(8)]);
});

it("expires a pressure-dropped flapping promotion before a much later report", () => {
  const recovered = replay([memory(0, true), memory(1, false), memory(5, true), memory(6, false)], undefined, flapping);
  const failed = reduce(recovered.state, memory(10, true), flapping);
  const closed = dismiss(failed.state, { generation: 1, at: at(10), confirmed: recovered.state.sequence, dropUnseen: true }, flapping);
  const r = replay([memory(60, true)], closed.state, flapping);
  expect(r.effects.filter((e) => e.kind === "page")).toMatchObject([{ severity: "major", callAt: at(75) }]);
  expect(r.state.starts).toEqual([]);
});

const crash = (m: number, taskId: string, active = true): ObservationV1 => ({
  v: 1, service, node: service, kind: "host", at: at(m), id: `loss:${taskId}:${m}:${Number(active)}`,
  payload: { signal: "container_restart", workload: "shop/web", active, taskId, exitCode: 137 },
});

it("does not let idle web traffic forget a deferred host loss or suppress its later announcement", () => {
  const using: Settings = { ...defaults, checks: { ...defaults.checks, container_restart: { enabled: true, severity: "major" } } };
  const idle = (m: number): ObservationV1 => ({ v: 1, kind: "edge", node: service, service, id: `idle:${m}`, at: at(m),
    payload: { minute: at(m - 1), quality: "idle", hosts: [] } });
  const first = replay([crash(0, "A"), crash(1, "B")], initialState(service, "live", true), using);
  const deferred = dismiss(first.state, { generation: 1, at: at(1), confirmed: 1, dropUnseen: true }, using).state;
  // A separate Minor opens and clears. Thirty full idle minutes cannot clear B on its behalf.
  const other = [memory(2, true), memory(3, false), ...Array.from({ length: 30 }, (_, i) => idle(i + 4))];
  const quiet = replay(other, deferred, using);
  const retry = replay([crash(34, "B"), crash(35, "B"), crash(36, "B", false)], quiet.state, using);
  expect(retry.effects.filter((e) => e.kind === "page")).toMatchObject([{ generation: 2, severity: "major", at: at(34) }]);
  expect(quiet.resolvedAt()).toBeUndefined();
  expect(retry.state.active).toEqual({});
  expect(retry.state.losses).toEqual([{ task: "A", at: at(0) }, { task: "B", at: at(1) }]);
  // An explicit paired clear, even before B is announced, restores ordinary idle resolution.
  const cleared = replay([crash(1.5, "B", false), ...other], deferred, using);
  expect(cleared.effects.filter((e) => e.kind === "resolve")).toMatchObject([{ at: at(33), reason: "recovery_unconfirmed" }]);
});

it.each(["no retry", "fresh report", "paired clear"])("counts a pressure-dropped loss exactly once toward restart_loop: %s", (retry) => {
  const first = replay([crash(0, "A"), crash(1, "B")]);
  const closed = dismiss(first.state, { generation: 1, at: at(1), confirmed: 1, dropUnseen: true }, settings);
  const quiet = replay([crash(1, "B"), beat(2)], closed.state);
  expect(quiet.effects).toEqual([]);
  const inputs = retry === "no retry" ? [] : [crash(2, "B", retry === "fresh report")];
  const r = replay([...inputs, crash(3, "C"), crash(3, "C"), crash(4, "C")], quiet.state);
  expect(r.effects.filter((e) => e.kind === "page").map((e) => [time(e.at), e.severity])).toEqual(
    retry === "fresh report" ? [["10:02", "minor"], ["10:03", "major"]] : [["10:03", "major"]]);
  expect(r.state.losses).toEqual([{ task: "A", at: at(0) }, { task: "B", at: at(1) }, { task: "C", at: at(3) }]);
});

it.each(["memory_high", "request_stalled"] as const)("lets a late one-shot clear of a muted %s through the closure fence", (signal) => {
  const first = replay([web(0, true, signal), beat(3)]);
  const closed = dismiss(first.state, { generation: 1, at: at(4), confirmed: 1 }, settings).state;
  // Generated before the closure settled, delivered afterwards.
  const r = replay([web(2, false, signal), web(5, true, signal)], closed);
  expect(r.opened().map((e) => e.generation)).toEqual([2]);
  expect(r.effects.filter((e) => e.kind === "page")).toHaveLength(1);
});

it.each(["current", "missing clock", "superseded", "unrelated"])("checks the carried stream's own clock for a pre-closure clear: %s", (scenario) => {
  const first = replay([memory(0, true), web(1 / 60, true), beat(20 / 60)]);
  const closed = dismiss(first.state, { generation: 1, at: at(1), confirmed: 1, pendingSequence: 3 }, settings);
  const carried = reconcileClosedNote(closed.state, 1, false, at(2), settings, false);
  expect(carried.state.pending?.severity).toBe("major");
  let state = carried.state;
  if (scenario === "missing clock") state = { ...state, hostTimes: {} };
  if (scenario === "superseded") state = reduce(state, web(3, true), settings).state;
  const input = scenario === "unrelated" ? crash(10 / 60, "unrelated", false) : web(10 / 60, false);
  const next = reduce(state, input, settings);
  if (scenario === "current") {
    expect(next.effects).toMatchObject([{ kind: "cancel", notificationId: carried.state.pending!.id }, { kind: "note", reason: "recovered" }]);
    expect(next.state).toMatchObject({ generation: 2, pending: null, recoveredAt: at(2) });
    expect(reduce(next.state, input, settings).effects).toEqual([]);
  } else {
    expect(next.state.pending).toEqual(carried.state.pending);
    expect(next.state.hostTimes).toEqual(state.hostTimes);
    expect(next.state.losses).toEqual(state.losses);
    expect(next.effects).toEqual([]);
  }
});

it("judges what the person saw by announcement order, not by event or settlement clocks", () => {
  // Both failures share an event time; only the open was confirmed before the closure.
  const first = replay([memory(0, true), web(0, true)]);
  const announcing = first.effects.filter((e) => e.kind === "open" || e.kind === "note").map(seq);
  expect(announcing).toEqual([1, 3]);
  const closed = dismiss(first.state, { generation: 1, at: at(2), confirmed: 1 }, settings);
  expect(closed.effects.map((e) => [e.generation, e.kind])).toEqual([[2, "open"], [2, "page"]]);
  expect(Object.keys(closed.state.active)).toEqual([`memory_high:${service}:shop/web`]);
  expect(Object.keys(closed.state.dismissed)).toEqual([`memory_high:${service}:host`]);
});

it("does not mute an unseen symptom that was in an evidence gap at the closure", () => {
  const using: Settings = { ...settings, checks: { memory_high: { enabled: true, severity: "major" },
    http_unavailable: { enabled: true, severity: "critical", duration_minutes: 1 } } };
  const minute = (m: number, failed: number): ObservationV1 => ({ v: 1, service, node: service, kind: "edge", id: `edge:${at(m - 1)}`,
    at: at(m), payload: { minute: at(m - 1), quality: failed < 0 ? "unknown" : "complete", hosts: failed < 0 ? [] :
      [{ name: service, ok: 0, failed, app4xx: 0, blocked: 0, rateLimited: 0, aborted: 0, topRoutes: [] }] } });
  const first = replay([memory(0, true), minute(1, 4), minute(2, -1)], initialState(service, "live", true), using);
  expect(first.state.active["http_unavailable"]).toMatchObject({ uncertain: true });
  const opened = seq(first.opened()[0]!);
  const closed = dismiss(first.state, { generation: 1, at: at(2), confirmed: opened }, using).state;
  expect(Object.keys(closed.dismissed)).toEqual([`memory_high:${service}:host`]);
  const r = replay([minute(3, 4)], closed, using);
  expect(r.opened().map((e) => [e.generation, e.severity])).toEqual([[2, "critical"]]);
  // A symptom shown before the gap remains muted; stale evidence only stops blocking other starts.
  const seen = dismiss(first.state, { generation: 1, at: at(2), confirmed: first.state.sequence }, using).state;
  expect(replay([minute(40, 4)], seen, using).opened()).toEqual([]);
});

it("does not count a start after a closure while a muted symptom is still failing", () => {
  // 10:00 two symptoms; the person closes; the second clears; it then fails and recovers twice.
  const first = replay([memory(0, true), web(0, true), web(4, false)], undefined, flapping);
  const shown = Math.max(...first.effects.filter((e) => e.kind === "open" || e.kind === "note").map(seq));
  const closed = dismiss(first.state, { generation: 1, at: at(4), confirmed: shown }, flapping).state;
  const r = replay([web(5, true), web(6, false), web(8, true)], closed, flapping);
  expect(r.opened().map((e) => e.generation)).toEqual([2]);
  expect(r.effects.filter((e) => e.kind === "page").map((e) => [time(e.at), e.severity])).toEqual([["10:05", "major"], ["10:08", "major"]]);
  expect(r.state.starts).toEqual([at(0)]);
});

it("keeps a muted symptom fenced when its stream clock was evicted", () => {
  const first = replay([memory(0, true), beat(3)]);
  const closed = dismiss(first.state, { generation: 1, at: at(4), confirmed: 1 }, settings).state;
  const r = replay([memory(2, false), memory(5, true)], { ...closed, hostTimes: {} });
  expect(r.opened()).toEqual([]);
  expect(Object.keys(r.state.dismissed)).toEqual([`memory_high:${service}:host`]);
});

it("expires the 10:08 flapping Critical before a Major at 14:00, even with a freshly failing mute", () => {
  const using = flapping;
  const first = replay([memory(0, true), memory(1, false), memory(4, true), memory(5, false), memory(8, true), web(9, true)], undefined, using);
  expect(first.criticalPages()).toEqual(["10:08"]);
  const closed = dismiss(first.state, { generation: 1, at: at(12), confirmed: first.state.sequence }, using).state;
  const r = replay([memory(13, false), web(239, true), memory(240, true, "third.example.test")], closed, using);
  expect(r.effects.filter((e) => e.kind === "page")).toMatchObject([{ severity: "major", callAt: at(255) }]);
  expect(r.state.starts).toEqual([]);
});

it("allows three new starts after a stale mute without unmuting the original failure", () => {
  const first = replay([memory(0, true)], undefined, flapping);
  const closed = dismiss(first.state, { generation: 1, at: at(1), confirmed: 1 }, flapping).state;
  const r = replay([web(40, true), web(41, false), web(44, true), web(45, false), web(48, true)], closed, flapping);
  expect(r.criticalPages()).toEqual(["10:48"]);
  expect(r.state.starts).toEqual([at(40), at(44), at(48)]);
  expect(Object.keys(r.state.dismissed)).toEqual([`memory_high:${service}:host`]);
});

it("an uncleared one-shot mute blocks flapping only while its node is reporting", () => {
  const other = "other.example.test";
  const initial = enroll(initialState(service, "live"), other, at(0), flapping).state;
  const first = replay([memory(0, true, other)], initial, flapping);
  const closed = dismiss(first.state, { generation: 1, at: at(1), confirmed: 1 }, flapping).state;
  const r = replay([...Array.from({ length: 40 }, (_, i) => beat(i + 1)), web(41, true), web(42, false)], closed, flapping);
  expect(r.state.starts).toEqual([]);
  // A missing stream clock is not fresh evidence, even while its node is still reporting.
  const afterEviction = replay([web(43, true)], { ...r.state, hostTimes: {} }, flapping);
  expect(afterEviction.state.starts).toEqual([at(43)]);
});

it("uses heartbeat freshness for an uncleared one-shot mute even without an agent_silent alert", () => {
  const other = "other.example.test";
  const passive = { ...flapping, checks: { ...flapping.checks, agent_silent: { enabled: false, minutes: 5, severity: "major" as const } } };
  const initial = enroll(initialState(service, "live"), other, at(0), passive).state;
  const first = replay([memory(0, true, other)], initial, passive);
  const closed = dismiss(first.state, { generation: 1, at: at(1), confirmed: 1 }, passive).state;
  const r = replay([beat(40), web(41, true), web(42, false), web(48, true)], closed, passive);
  expect(r.states[1]!.starts).toEqual([]);
  expect(r.state.starts).toEqual([at(48)]);
});

it("rejects an invalid announcement sequence rather than marking every symptom unseen", () => {
  const effect = replay([memory(0, true)]).opened()[0]!;
  expect(sequenceOf(effect)).toBe(1);
  expect(() => sequenceOf({ ...effect, id: `${service}:1:not-a-number:open` })).toThrow();
});

it("recovery_clock", () => {
  const { callsAt, opened, resolvedAt, effects, states } = replay([
    memory(0, true), memory(3, false), memory(10, true), tick(15), tick(25), memory(28, false), tick(33), tick(58),
  ]);
  expect(callsAt('10:15')).toHaveLength(0);
  expect(callsAt('10:25')).toHaveLength(1);
  expect(resolvedAt()).toBe('10:58');
  expect(opened()).toHaveLength(1);
  const pages = effects.filter((e) => e.kind === "page");
  expect(pages.map((e) => [time(e.at), e.severity, e.callAt])).toEqual([["10:00", "major", at(15)], ["10:10", "major", at(25)]]);
  expect(effects.filter((e) => e.kind === "cancel").map((e) => [time(e.at), e.notificationId])).toEqual([
    ["10:03", pages[0]!.id], ["10:28", pages[1]!.id],
  ]);
  expect(states[1]).toMatchObject({ recoveredAt: at(3), pending: null });
  expect(states[6]).toMatchObject({ recoveredAt: at(28), peak: "major" });
  expect(states[7]!.peak).toBeNull();
});

it("flap_once", () => {
  const { criticalPages, opened, state, effects } = replay([
    memory(0, true), memory(3, false), memory(10, true), memory(12, false), memory(20, true),
    memory(20, true), memory(21, true), tick(25), tick(25), memory(22, false),
  ]);
  expect(criticalPages()).toEqual(['10:20']);
  expect(opened()).toHaveLength(1);
  expect(effects.filter((e) => e.kind === "page").map((e) => e.severity)).toEqual(["major", "major", "critical"]);
  expect(state).toMatchObject({ peak: "critical", activeSeverity: null, recoveredAt: at(22), pending: null,
    starts: [at(0), at(10), at(20)] });
});

it("resumes a Major ladder once when Major returns over a still-active Minor", () => {
  const minor: ObservationV1 = { ...memory(1, true), kind: "host", id: "restart", payload: {
    signal: "container_restart", active: true, workload: "shop/web", taskId: "one" } };
  const r = replay([memory(0, true), minor, memory(2, false), memory(3, true), memory(4, true), tick(18)]);
  expect(r.effects.filter((e) => e.kind === "page").map((e) => e.callAt)).toEqual([at(15), at(18)]);
  expect(r.effects.filter((e) => e.kind === "cancel")).toHaveLength(1);
  expect(r.state.pending?.callAt).toBe(at(18));
  expect(r.state.starts).toEqual([at(0)]);
});

it.each(["minor", "major"] as const)("accepts delayed %s ACK by page ID after recovery and covers recurrence", (severity) => {
  const using = severity === "minor" ? defaults : settings;
  const recovered = replay([memory(0, true), memory(3, false)], initialState(service), using);
  const notificationId = recovered.effects.find((e) => e.kind === "page")!.id;
  const acked = acknowledge(recovered.state, { at: at(2), generation: 1, severity, notificationId });
  expect(acked.state.ack).toBe(severity);
  expect(acked.effects).toEqual([]);
  expect(replay([memory(10, true)], acked.state, using).effects.some((e) => e.kind === "page")).toBe(false);
});

it("an older Major ACK cannot claim a Critical promotion or cancel its notification", () => {
  const r = replay([memory(0, true), { ...memory(3, true), kind: "host", id: "stall", payload: {
    signal: "request_stalled", workload: "shop/web", active: true } }]);
  const notificationId = r.states[0]!.pending!.id;
  const ack = { generation: 1, notificationId, at: at(2) };
  expect(acknowledge(r.state, { ...ack, severity: "critical" }).state.ack).toBeNull();
  const accepted = acknowledge(r.state, { ...ack, severity: "major" });
  expect(accepted.state.ack).toBe("major");
  expect(accepted.state.pending).toEqual(r.state.pending);
  expect(accepted.effects).toEqual([]);
});

it("never promotes on a pre-recovery stall from an unseen stream after recurrence", () => {
  const delayed: ObservationV1 = { ...memory(0.5, true), kind: "host", id: "delayed", payload: {
    signal: "request_stalled", workload: "shop/old", active: true } };
  const recovering = replay([memory(0, true), memory(1, false)]).state;
  const recurring = reduce(recovering, memory(3, true), settings).state;
  for (const before of [recovering, recurring]) {
    const after = reduce(before, delayed, settings);
    expect(after.effects).toMatchObject([{ kind: "note", reason: "late" }]);
    expect(after.state.active).toEqual(before.active);
    expect(after.state.pending).toEqual(before.pending);
  }
  const concurrent = reduce(recurring, { ...delayed, at: at(2), id: "current" }, settings);
  expect(concurrent.state.activeSeverity).toBe("critical");
});

it("excludes a start exactly 30 minutes ago, but not one millisecond later", () => {
  const inputs = [memory(0, true), memory(3, false), memory(10, true), memory(12, false), memory(30, true)];
  expect(replay(inputs).criticalPages()).toEqual([]);
  expect(replay(inputs).state.starts).toEqual([at(10), at(30)]);
  expect(replay([{ ...inputs[0]!, at: at(0) + 1 }, ...inputs.slice(1)]).criticalPages()).toEqual(["10:30"]);
});

it("ACK at 14:59 cancels only the covered policy and survives recurrence; a promotion still pages", () => {
  const first = reduce(initialState(service), memory(0, true), settings);
  expect(first.wakeAt).toBeNull();
  const ack = { generation: 1, at: at(15) - 1000, severity: "major" as const, notificationId: first.state.pending!.id };
  const accepted = acknowledge(first.state, ack);
  expect(accepted.effects).toMatchObject([{ kind: "cancel", notificationId: ack.notificationId }]);
  expect(acknowledge(accepted.state, ack).effects).toEqual([]);
  const next = replay([tick(15), memory(16, false), memory(17, true), memory(18, false), memory(19, true)], accepted.state);
  expect(next.callsAt("10:15")).toHaveLength(0);
  expect(next.effects.filter((e) => e.kind === "page")).toMatchObject([{ at: at(19), severity: "critical", callAt: at(19) }]);
  expect(next.state.ack).toBe("major");
  expect(acknowledge(next.state, { ...ack, at: at(20), severity: "critical" }).state.pending).not.toBeNull();
});

it("cancels a Major policy on promotion without counting an additional episode or repaging on demotion", () => {
  const stall = (m: number, active: boolean): ObservationV1 => ({ ...memory(m, active), kind: "host", id: `stall:${m}`,
    payload: { signal: "request_stalled", workload: "shop/web", active } });
  const r = replay([memory(0, true), stall(2, true), stall(3, false), memory(4, true), tick(15)]);
  expect(r.effects.filter((e) => e.kind === "page")).toMatchObject([{ severity: "major" }, { severity: "critical" }]);
  expect(r.effects.filter((e) => e.kind === "cancel").map((e) => e.notificationId)).toEqual([r.states[0]!.pending!.id, r.states[1]!.pending!.id]);
  expect(r.state).toMatchObject({ peak: "critical", activeSeverity: "major", starts: [at(0)], recoveredAt: null });
});

it("ignores stale/early alarms and fences delayed evidence and ACKs across generations", () => {
  const open = replay([memory(0, true), memory(1, false)]).state;
  for (const timer of [tick(30, 1, at(31)), tick(31, 0), tick(32, 1, at(30))]) {
    expect(reduce(open, timer, settings)).toEqual({ state: open, effects: [], wakeAt: at(31) });
  }
  const closed = reduce(open, tick(31), settings);
  expect(reduce(closed.state, tick(31), settings).effects).toEqual([]);
  expect(reduce(closed.state, memory(29, true, "other.example.test"), settings).effects).toEqual([]);
  const fresh = reduce(closed.state, memory(32, true), settings);
  expect(fresh.effects).toMatchObject([{ kind: "open", generation: 2 }, { kind: "page", generation: 2 }]);
  expect(acknowledge(fresh.state, { generation: 1, severity: "major", at: at(33) }).state).toEqual(fresh.state);
  expect(reduce(fresh.state, memory(30, false), settings).state.activeSeverity).toBe("major");
});

it("resolves an elapsed host recovery before opening a new generation at the exact boundary", () => {
  const r = replay([memory(0, true), memory(1, false), memory(31, true)]);
  expect(r.opened().map((e) => e.generation)).toEqual([1, 2]);
  expect(r.resolvedAt()).toBe("10:31");
  expect(r.state.starts).toEqual([at(31)]);
});

it("produces stable, distinct, JSON-safe would-be operations in shadow using the same clock", () => {
  const input = [memory(0, true), memory(1, false), memory(2, true), memory(4, false), tick(34)];
  const state = initialState(service);
  const original = structuredClone(state);
  const shadow = replay(input, state);
  expect(state).toEqual(original);
  expect(shadow.effects.every((e) => e.mode === "shadow" && e.service === service && e.generation === 1)).toBe(true);
  expect(new Set(shadow.effects.map((e) => e.id)).size).toBe(shadow.effects.length);
  expect(shadow.effects).toEqual(replay(input).effects.map((e) => ({ ...e, mode: "shadow" })));
  const persisted: ServiceState = JSON.parse(JSON.stringify(shadow.states[1]));
  expect(replay(input.slice(2), persisted).effects).toEqual(shadow.effects.filter((e) => e.at >= at(2)));
  expect(() => reduce(state, { ...input[0]!, service: "other.example.test" }, settings)).toThrow();
});

it("fences a deferred edge episode's quiet close at the edge minute, not the wall clock agents advanced", () => {
  const using: Settings = { ...settings, checks: { ...settings.checks,
    http_unavailable: { enabled: true, severity: "critical", duration_minutes: 1 } } };
  const edge = (m: number, ok: number, failed: number): ObservationV1 => ({ v: 1, kind: "edge", service, node: service, id: `edge:${m}`,
    at: at(m), payload: { minute: at(m - 1), quality: "complete", hosts: [
      { name: service, ok, failed, app4xx: 0, blocked: 0, rateLimited: 0, aborted: 0, topRoutes: [] }] } });
  const first = replay([edge(1, 0, 10)], initialState(service, "live", true), using);
  expect(first.opened()).toHaveLength(1);
  const deferred = dismiss(first.state, { generation: 1, at: at(1), confirmed: 0, dropUnseen: true }, using).state;
  expect(deferred).toMatchObject({ peak: null, episodeOpen: true });
  // An agent report moves the wall clock ahead of the settled edge minutes; the next one closes the deferred episode.
  const r = replay([memory(3.5, false), edge(2, 10, 0), edge(3, 0, 10)], deferred, using);
  expect(r.opened().map((e) => e.generation)).toEqual([2]);
});

// One settled minute of a web service. `ok` and `failed` are responses; "unknown" is a minute without usable data.
function edge(m: number, ok: number | "unknown", failed = 0): ObservationV1 {
  const n = ok === "unknown" ? 0 : ok;
  return { v: 1, kind: "edge", node: service, service, id: `edge:${m}`, at: at(m), payload: { minute: at(m - 1),
    quality: ok === "unknown" ? "unknown" : n + failed ? "complete" : "idle",
    hosts: n + failed ? [{ name: service, ok: n, app4xx: 0, failed, blocked: 0, rateLimited: 0, aborted: 0, topRoutes: [] }] : [] } };
}
const site: Settings = { ...defaults, checks: {
  http_unavailable: { enabled: true, severity: "critical", duration_minutes: 2 },
  http_5xx: { enabled: true, severity: "major", window_minutes: 15, min_ratio: 0.05, min_errors: 3 } } };
const onSite = (inputs: ObservationV1[]) => replay(inputs, initialState(service, "live", true), site);
// Healthy before, down for minutes 1 to 3, healthy again from minute 4.
const outage = [...Array.from({ length: 15 }, (_, i) => edge(i - 14, 10)), edge(1, 0, 9), edge(2, 0, 9), edge(3, 0, 9), edge(4, 10)];
const notes = (effects: Effect[]) => effects.flatMap((e) => e.kind === "note" ? [e.reason] : []);

it("closes a quiet site's incident after 30 healthy minutes, counting minutes with only a request or two", () => {
  // One minute in four has a single good response: too few to judge an outage, but no sign of one either.
  const r = onSite([...outage, ...Array.from({ length: 30 }, (_, i) => edge(i + 5, i % 4 ? 8 : 1))]);
  expect(r.opened()).toHaveLength(1);
  expect(r.resolvedAt()).toBe("10:34");
  expect(notes(r.effects).filter((n) => n === "recovered")).toHaveLength(1);
  // Nothing after the recovery adds a note.
  expect(notes(r.effects)).toEqual(["promotion", "recovered"]);
});

it.each([["no requests", 0], ["no usable data", "unknown"]] as const)("pauses the recovery clock for minutes with %s", (_, ok) => {
  // Ten healthy minutes, five without evidence, then healthy again: the five are not counted, the ten still are.
  const r = onSite([...outage, ...Array.from({ length: 40 }, (_, i) => edge(i + 5, i >= 10 && i < 15 ? ok : 8))]);
  expect(r.resolvedAt()).toBe("10:39");
  expect(notes(r.effects).filter((n) => n === "recovered")).toHaveLength(1);
});

it("does not count minutes the collector skipped", () => {
  const r = onSite([...outage, ...Array.from({ length: 40 }, (_, i) => edge(i + 5, 8)).filter((_, i) => i < 10 || i >= 15)]);
  expect(r.resolvedAt()).toBe("10:39");
});

it("restarts the recovery clock when the failure returns", () => {
  const r = onSite([...outage, ...Array.from({ length: 10 }, (_, i) => edge(i + 5, 8)), edge(15, 0, 9), edge(16, 0, 9),
    ...Array.from({ length: 30 }, (_, i) => edge(i + 17, 8))]);
  expect(r.opened()).toHaveLength(1);
  expect(r.states.find((s) => s.now === at(34))!.peak).toBe("critical");
  expect(r.resolvedAt()).toBeUndefined();
  expect(onSite([...outage, edge(5, 8), edge(6, 0, 9), edge(7, 0, 9), ...Array.from({ length: 31 }, (_, i) => edge(i + 8, 8))]).resolvedAt()).toBe("10:38");
});

it("does not clear an ongoing outage on a single good response", () => {
  const r = onSite([...outage.slice(0, -1), edge(4, 1), edge(5, 1)]);
  expect(r.state).toMatchObject({ peak: "critical", recoveredAt: null });
  expect(r.effects.some((e) => e.kind === "note" && e.reason === "recovered")).toBe(false);
});

it("notes missing data once per episode, not on every flip", () => {
  const flips = Array.from({ length: 20 }, (_, i) => edge(i + 4, i % 2 ? 1 : 0));
  const r = onSite([...outage.slice(0, -1), ...flips]);
  expect(notes(r.effects).filter((n) => n === "idle" || n === "unknown").sort()).toEqual(["idle", "unknown"]);
});

// Minor problems message once; they never call. Repeating one must not turn it into a phone call.
const blip = (m: number, active: boolean): ObservationV1 => ({ ...memory(m, active), kind: "host", id: `blip:${m}:${Number(active)}`,
  payload: { signal: "memory_high", workload: "shop/web", active } });
const quietMemory: Settings = { ...flapping, checks: { ...flapping.checks, memory_high: { enabled: true, severity: "minor" } } };
const pagesOf = (effects: Effect[]) => effects.flatMap((e) => e.kind === "page" ? [[time(e.at), e.severity, e.callAt === null ? "message" : "call"]] : []);

it("keeps a repeated Minor problem Minor, however often it comes back", () => {
  const r = replay([0, 5, 10, 15, 20].flatMap((m) => [blip(m, true), blip(m + 1, false)]), undefined, quietMemory);
  expect(pagesOf(r.effects)).toEqual([["10:00", "minor", "message"]]);
  expect(notes(r.effects).filter((n) => n === "recurrence")).toHaveLength(4);
  expect(r.state).toMatchObject({ peak: "minor", starts: [], flapping: null });
});

it("still tells people about another Minor problem in the same incident, and about the same one in the next", () => {
  const other = (m: number, active: boolean): ObservationV1 => ({ ...memory(m, active), kind: "host", id: `other:${m}:${Number(active)}`,
    payload: { signal: "memory_high", workload: "shop/worker", active } });
  const r = replay([blip(0, true), blip(1, false), other(5, true), other(6, false), blip(10, true), blip(11, false), other(12, true), other(13, false)], undefined, quietMemory);
  expect(pagesOf(r.effects)).toEqual([["10:00", "minor", "message"], ["10:05", "minor", "message"]]);
  const closed = reduce(r.state, tick(60, 1, at(43)), quietMemory);
  expect(closed.effects.map((e) => e.kind)).toContain("resolve");
  const next = replay([blip(61, true)], closed.state, quietMemory);
  expect(next.effects.map((e) => e.kind)).toEqual(["open", "page"]);
});

it("still escalates repeated Major problems, and counts only those", () => {
  // Without the crash-loop check, which would make the third restart a Major of its own.
  const using: Settings = { ...flapping, checks: { ...flapping.checks, container_restart: { enabled: true, severity: "minor" },
    restart_loop: { enabled: false, severity: "major", restarts: 3, window_minutes: 60 } } };
  const lost = (m: number, active: boolean): ObservationV1 => ({ ...memory(m, active), kind: "host", id: `lost:${m}:${Number(active)}`,
    payload: { signal: "container_restart", workload: "shop/web", taskId: `task-${m - (active ? 0 : 1)}`, exitCode: 137, active } });
  const r = replay([lost(0, true), lost(1, false), memory(5, true), memory(6, false), lost(10, true), lost(11, false),
    memory(12, true), memory(13, false), lost(15, true), lost(16, false), memory(20, true)], undefined, using);
  expect(pagesOf(r.effects).filter(([, severity]) => severity === "critical")).toEqual([["10:20", "critical", "call"]]);
  expect(r.state.starts).toEqual([at(5), at(12), at(20)]);
  // The restarts messaged once, although each was another task.
  expect(pagesOf(r.effects).filter(([, severity]) => severity === "minor")).toEqual([["10:00", "minor", "message"]]);
  // Once it is flapping, another Minor blip on its own still does not call.
  const later = replay([memory(21, false), lost(22, true)], r.state, using);
  expect(pagesOf(later.effects)).toEqual([]);
});

it("counts an episode that starts Minor and turns Major", () => {
  const using: Settings = { ...flapping, checks: { ...flapping.checks, container_restart: { enabled: true, severity: "minor" } } };
  const lost: ObservationV1 = { ...memory(0, true), kind: "host", id: "lost", payload: { signal: "container_restart", workload: "shop/web", taskId: "a", exitCode: 137, active: true } };
  expect(replay([lost], undefined, using).state.starts).toEqual([]);
  const r = replay([lost, memory(2, true), memory(3, true)], undefined, using);
  expect(r.state.starts).toEqual([at(2)]);
});

// ---------- a Worker's runs ----------

const engine = "mail-engine.worker.internal", FIVE = "*/5 * * * *", FAILED = "scriptThrewException";
const workerChecks: Settings = { ...defaults, checks: { ...site.checks, flapping: flapping.checks.flapping!,
  scheduled_job: { enabled: true, severity: "major" }, schedule_removed: { enabled: true, severity: "minor" },
  worker_crash: { enabled: true, severity: "major", window_minutes: 15, min_ratio: 0.05, min_errors: 3 } } };
interface Script {
  /** The schedules at a minute. Read every ten minutes, from the first one. */
  crons?: string[] | ((m: number) => string[]);
  /** What a run due at that minute did: a status, or null for one that never started. The others succeed. */
  runs?: Record<number, string | null>;
  /** When the schedules last changed. */
  modified?: (m: number) => number;
  /** Of 10 runs in that minute, how many crashed. */
  crashes?: (m: number) => number;
}
/** What the collector gives at that minute: records come 3 minutes after a run, crashes are settled after 5. */
function runs(m: number, { crons = [FIVE], runs: did = {}, modified = () => -600, crashes = () => 0 }: Script = {}): ObservationV1 {
  const from = at(m - 30), now = typeof crons === "function" ? crons(m) : crons;
  const rows = now.flatMap((cron): RunRecord[] => dueTimes(parseCron(cron)!, from - 1, at(m - 4)).flatMap((due) => {
    const status = did[(due - at(0)) / minute];
    return status === null ? [] : [{ cron, at: due + 20_000, status: status ?? "success" }];
  }));
  const payload: RunsPayload = { since: at(-120), records: { from, rows, canary: Array.from({ length: 27 }, (_, i) => at(m - 30 + i)) },
    crashes: { end: at(m - 5), minutes: Array.from({ length: 15 }, (_, i): CrashMinute => ({ minute: at(m - 20 + i), runs: 10,
      crashes: crashes(m - 20 + i), interval: 1, variance: { runs: 0, crashes: 0 } })) },
    ...(m % 10 === 0 ? { schedules: now.map((cron) => ({ cron, modifiedAt: at(modified(m)) })) } : {}) };
  return { v: 1, kind: "runs", service: engine, node: engine, id: `runs:${at(m)}`, at: at(m), payload };
}
const every = (from: number, to: number, script?: Script) => Array.from({ length: to - from + 1 }, (_, i) => runs(from + i, script));
const traffic = (m: number, ok: number | "unknown", failed = 0) => ({ ...edge(m, ok, failed), service: engine, node: engine }) as ObservationV1;
/** Every minute as the coordinator gives it: the newest settled minute of traffic first, then the runs. */
const both = (from: number, to: number, script: Script, answers: (m: number) => [ok: number, failed: number]) =>
  every(from, to, script).flatMap((input, i) => [traffic(from + i - SETTLE_MINUTES, ...answers(from + i - SETTLE_MINUTES)), input]);
const playRuns = (inputs: ObservationV1[], from = initialState(engine, "live"), using = workerChecks) => replay(inputs, from, using);
const withSite = () => initialState(engine, "live", true);
const kinds = (effects: Effect[]) => effects.map((e) => `${time(e.at)} ${e.kind}${"reason" in e ? ` ${e.reason}` : ""}`);
const twice = { 5: FAILED, 10: FAILED };

it("a job's second failure opens an incident and pages Major with a call after 15 minutes", () => {
  const r = playRuns(every(0, 18, { runs: twice }));
  expect(kinds(r.effects)).toEqual(["10:14 open", "10:14 page"]);
  expect(r.effects[1]).toMatchObject({ kind: "page", severity: "major", callAt: at(29), service: engine, signals: [
    { key: `scheduled_job:${FIVE}`, evidence: { worker: "mail-engine", cron: FIVE, failed: 2, missed: 0, due: at(10), status: FAILED } }] });
});

it("the next success cancels the call; 30 minutes later a timer resolves the incident as healthy", () => {
  const r = playRuns(every(0, 48, { runs: twice }));
  expect(kinds(r.effects)).toEqual(["10:14 open", "10:14 page", "10:19 cancel", "10:19 note recovered"]);
  const end = reduce(r.state, { ...tick(49), service: engine, node: engine } as ObservationV1, workerChecks);
  expect(end.effects).toMatchObject([{ kind: "resolve", reason: "healthy", at: at(49) }]);
  // The alarm may be late: the next reading does the same.
  expect(kinds(reduce(r.state, runs(49, { runs: twice }), workerChecks).effects)).toEqual(["10:49 resolve healthy"]);
});

it("a daily job that failed once pages once, though its symptom is repeated every minute for a day", () => {
  const daily = { crons: ["0 11 * * *"], runs: { 60: FAILED } };
  const r = playRuns(every(0, 60 + 24 * 60, daily));
  expect(kinds(r.effects)).toEqual(["11:04 open", "11:04 page"]);
  expect(r.state.active["scheduled_job:0 11 * * *"]!.repeats).toBeGreaterThan(1_400);
  // The next day's run succeeds.
  expect(kinds(playRuns(every(1501, 1504, daily), r.state).effects)).toEqual(["11:04 cancel", "11:04 note recovered"]);
});

it("a job failing on and off 3 times in 30 minutes becomes Critical", () => {
  const r = playRuns(every(0, 20, { crons: ["* * * * *"], runs: Object.fromEntries([1, 2, 6, 7, 11, 12].map((m) => [m, FAILED])) }));
  expect(pagesOf(r.effects)).toEqual([["10:06", "major", "call"], ["10:11", "major", "call"], ["10:16", "critical", "call"]]);
  expect(r.opened()).toHaveLength(1);
});

it("a runs observation not newer than the last one changes nothing", () => {
  const r = playRuns(every(0, 14, { runs: twice }));
  for (const m of [14, 13]) {
    const again = reduce(r.state, runs(m), workerChecks);
    expect(again.state).toBe(r.state);
    expect(again.effects).toEqual([]);
  }
});

it("refuses runs for a service that is no Worker, or another one", () => {
  expect(() => reduce(initialState(service, "live"), { ...runs(0), service, node: service }, workerChecks)).toThrow("not a Worker");
  expect(() => reduce(initialState("other.worker.internal", "live"), runs(0), workerChecks)).toThrow("wrong service");
});

it("a crash and an http_5xx in the same minutes are one incident with one page", () => {
  const down = (m: number) => m >= 20 && m < 40;
  const r = playRuns(both(5, 90, { crashes: (m) => down(m) ? 5 : 0 }, (m) => [down(m) ? 7 : 10, down(m) ? 3 : 0]), withSite());
  expect(r.opened()).toHaveLength(1);
  expect(pagesOf(r.effects)).toHaveLength(1);
  const shown = new Set(r.effects.flatMap((e) => "signals" in e ? e.signals ?? [] : []).filter((c) => c.active).map((c) => c.check));
  expect([...shown].sort()).toEqual(["http_5xx", "worker_crash"]);
  expect(r.effects.filter((e) => e.kind === "resolve")).toMatchObject([{ reason: "healthy" }]);
});

/** A full outage of 10 requests a minute: each fails because its run crashes. `extra`: more minutes with crashes only. */
const outages = (to: number, down: [from: number, minutes: number][], extra: (m: number) => boolean = () => false,
    crons?: Script["crons"]) => {
  const fails = (m: number) => down.some(([from, n]) => m >= from && m < from + n);
  const inputs = both(5, to, { ...(crons ? { crons } : {}), crashes: (m) => fails(m) || extra(m) ? 10 : 0 }, (m) => fails(m - 1) ? [0, 10] : [10, 0]);
  const without = inputs.map((i) => {
    if (i.kind !== "runs") return i;
    const { crashes: _, ...payload } = i.payload;
    return { ...i, payload };
  });
  return { crashing: playRuns(inputs, withSite()), without: playRuns(without, withSite()) };
};

it.each([1, 2, 3, 4, 5])("a full outage of %i minutes gives the same pages as without crash data", (minutes) => {
  const { crashing, without } = outages(80, [[30, minutes]]);
  expect(pagesOf(without.effects).length).toBeGreaterThan(0);
  expect(pagesOf(crashing.effects)).toEqual(pagesOf(without.effects));
  expect(crashing.opened()).toHaveLength(1);
  expect(crashing.state).toMatchObject({ peak: null });
});

it("two outages 15 minutes apart have the same severities as without crash data", () => {
  const { crashing, without } = outages(100, [[30, 2], [45, 2]]);
  expect(pagesOf(without.effects).length).toBeGreaterThan(2);
  expect(pagesOf(crashing.effects)).toEqual(pagesOf(without.effects));
  expect(crashing.effects.filter((e) => e.kind === "resolve")).toHaveLength(1);
});

it("crashes that go on after the site recovered page", () => {
  const { crashing, without } = outages(60, [[30, 2]], (m) => m >= 32 && m < 45);
  const more = pagesOf(crashing.effects).slice(pagesOf(without.effects).length);
  expect(more).toEqual([["10:39", "major", "call"]]);
  expect(crashing.opened()).toHaveLength(1);
});

it("crashes of an outage don't page again when a person closed its incident before they were known", () => {
  // Every request of minutes 30 and 31 fails. The site recovers at 10:33, and a person closes at 10:35.
  const down = (m: number) => m >= 30 && m < 32;
  const play = (from: number, to: number, crashes: (m: number) => boolean) =>
    both(from, to, { crashes: (m) => crashes(m) ? 10 : 0 }, (m) => down(m - 1) ? [0, 10] : [10, 0]);
  for (const [lasting, pages] of [[false, []], [true, [["10:39", "major", "call"]]]] as const) {
    const crashes = (m: number) => down(m) || lasting && m >= 32;
    const first = playRuns(play(5, 35, crashes), withSite());
    expect(first.state).toMatchObject({ recoveredAt: at(33), siteRecoveredAt: at(33) });
    const closed = dismiss(first.state, { generation: 1, at: at(35.5), confirmed: first.state.sequence }, workerChecks).state;
    expect(closed).toMatchObject({ lastRecoveryAt: null, siteRecoveredAt: at(33) });
    // Those that go on after the recovery do page.
    expect(pagesOf(playRuns(play(36, 60, crashes), closed).effects)).toEqual(pages);
  }
});

it("nor when a person closed it during the outage: the muted failure clearing is the recovery", () => {
  const down = (m: number) => m >= 30 && m < 33;
  const play = (from: number, to: number) => both(from, to, { crashes: (m) => down(m) ? 10 : 0 }, (m) => down(m - 1) ? [0, 10] : [10, 0]);
  const first = playRuns(play(5, 34), withSite());
  const closed = dismiss(first.state, { generation: 1, at: at(34.5), confirmed: first.state.sequence }, workerChecks).state;
  expect(Object.keys(closed.dismissed)).toEqual(["http_unavailable"]);
  const r = playRuns(play(35, 60), closed);
  expect(r.effects).toEqual([]);
  expect(r.state).toMatchObject({ dismissed: {}, siteRecoveredAt: at(34) });
});

it("nor when a Minor symptom outlasts the outage", () => {
  const { crashing, without } = outages(80, [[30, 2]], undefined, (m) => m < 25 ? [FIVE, "0 3 * * *"] : [FIVE]);
  expect(pagesOf(without.effects)).toEqual([["10:30", "minor", "message"], ["10:32", "major", "call"], ["10:33", "critical", "call"]]);
  expect(pagesOf(crashing.effects)).toEqual(pagesOf(without.effects));
});

it("the site's last recovery outlives the incident, a close-out and a retirement; a stored state without it sets no limit", () => {
  const { crashing: { state } } = outages(80, [[30, 2]]);
  expect(state).toMatchObject({ peak: null, lastRecoveryAt: null, siteRecoveredAt: at(33) });
  // A client-error spike says nothing about the site being down.
  const spike: Symptom = { key: "http_4xx_spike", check: "http_4xx_spike", source: "edge", active: true, severity: "minor", at: at(79),
    evidence: { hosts: [service], responses: 100, failures: 0, app4xx: 50, minutes: 5, topRoutes: [] } };
  const spiking: Settings = { ...workerChecks, checks: { ...workerChecks.checks, http_4xx_spike: { enabled: true, severity: "minor" } } };
  const cleared = playRuns([traffic(79, 10), traffic(80, 10), traffic(81, 10), traffic(82, 10), traffic(83, 10)], { ...state, active: { [spike.key]: spike } }, spiking).state;
  expect(cleared).toMatchObject({ active: {}, siteRecoveredAt: at(33) });

  const during = playRuns([traffic(81, 0, 10), traffic(82, 0, 10)], state).state;
  const out = closeOut(during, at(83), workerChecks).state;
  expect(out).toMatchObject({ peak: "critical", siteRecoveredAt: at(33) });
  expect(retire(out)).toMatchObject({ peak: null, siteRecoveredAt: at(33) });

  const { siteRecoveredAt: _, ...old } = { ...initialState(engine, "live", true), lastRecoveryAt: at(29) };
  expect(pagesOf(playRuns(every(5, 24, { crashes: (m) => m >= 15 ? 10 : 0 }), old).effects)).toEqual([["10:21", "major", "call"]]);
});

it("without hostnames, crashes from before a job recovered still page", () => {
  const r = playRuns(every(0, 22, { runs: twice, crashes: (m) => m >= 14 ? 10 : 0 }));
  expect(kinds(r.effects)).toEqual(["10:14 open", "10:14 page", "10:19 cancel", "10:19 note recovered", "10:20 note recurrence", "10:20 page"]);
});

it("a full outage of 20 minutes is one incident, with no second Major page while it winds down", () => {
  const { crashing } = outages(110, [[30, 20]]);
  expect(crashing.opened()).toHaveLength(1);
  expect(pagesOf(crashing.effects).map(([, severity]) => severity)).toEqual(["major", "critical"]);
  expect(crashing.effects.filter((e) => e.kind === "resolve")).toMatchObject([{ reason: "healthy" }]);
});

it("crashes that go on just under the limit stay one symptom", () => {
  const r = playRuns(every(0, 50, { crashes: (m) => m < 15 ? 0 : m < 40 || m % 5 < 2 ? 1 : 0 }));
  expect(pagesOf(r.effects)).toHaveLength(1);
  expect(kinds(r.effects).slice(2)).toEqual([]);
  expect(r.state.active["worker_crash"]).toMatchObject({ active: true, evidence: { worker: "mail-engine", crashes: 12, runs: 150 } });
});

it("crashes that a person closed stay quiet through a minute without one, and page again only after they really ended", () => {
  // One run in ten crashes, except in minute 32. They end at minute 50 and come back at minute 80.
  const script: Script = { crashes: (m) => m < 15 || m === 32 || (m >= 50 && m < 80) ? 0 : 1 };
  const first = playRuns(every(0, 32, script));
  expect(kinds(first.effects)).toEqual(["10:28 open", "10:28 page"]);
  const closed = dismiss(first.state, { generation: 1, at: at(32.5), confirmed: first.state.sequence }, workerChecks).state;
  const quiet = playRuns(every(33, 84, script), closed);
  expect(quiet.effects).toEqual([]);
  expect(Object.keys(quiet.states.find((s) => s.now === at(54))!.dismissed)).toEqual(["worker_crash"]);
  expect(quiet.state.dismissed).toEqual({});
  const again = playRuns(every(85, 100, script), quiet.state);
  expect(kinds(again.effects)).toEqual(["11:33 open", "11:33 page"]);
  expect(again.effects[1]).toMatchObject({ severity: "major", generation: 2 });
});

it("a recovered job cancels its call at once, while the incident waits for the site to answer requests", () => {
  // Nobody visits until 10:35.
  const r = playRuns(both(0, 80, { runs: twice }, (m) => [m >= 35 ? 10 : 0, 0]), withSite());
  expect(pagesOf(r.effects)).toEqual([["10:14", "major", "call"]]);
  expect(r.states.findLast((s) => s.now === at(35))).toMatchObject({ peak: "major", activeSeverity: null, recoveredAt: null });
  // The first answered minute is judged two minutes after it ended, and the 30 minutes count from its end.
  expect(r.states.findLast((s) => s.now === at(36))!.recoveredAt).toBe(at(35));

  expect(kinds(r.effects)).toEqual(["10:14 open", "10:14 page", "10:14 note unknown", "10:14 note idle",
    "10:19 cancel", "10:19 note symptoms", "10:36 note recovered", "11:06 resolve healthy"]);
  // Without any visit the incident ends all the same, saying that nobody could tell.
  const empty = playRuns(both(0, 80, { runs: twice }, () => [0, 0]), withSite());
  expect(kinds(empty.effects).slice(-3)).toEqual(["10:19 note symptoms", "10:48 note recovery_unconfirmed", "10:48 resolve recovery_unconfirmed"]);
});

it("a removed schedule alone opens a Minor incident without a call; during an open Major incident it's only a note", () => {
  const removed = (m: number) => m < 25 ? [FIVE, "0 3 * * *"] : [FIVE];
  const alone = playRuns(every(0, 45, { crons: removed }));
  expect(pagesOf(alone.effects)).toEqual([["10:30", "minor", "message"]]);
  expect(alone.opened()).toMatchObject([{ severity: "minor", signals: [{ check: "schedule_removed",
    evidence: { worker: "mail-engine", removed: ["0 3 * * *"], added: [] } }] }]);
  expect(kinds(alone.effects).at(-1)).toBe("10:40 note recovered");
  const failing = Object.fromEntries([5, 10, 15, 20, 25, 30, 35, 40].map((m) => [m, FAILED]));
  const during = playRuns(every(0, 45, { crons: removed, runs: failing }));
  expect(pagesOf(during.effects)).toEqual([["10:14", "major", "call"]]);
  expect(kinds(during.effects).slice(2)).toEqual(["10:30 note symptoms", "10:40 note symptoms"]);
});

/** The schedules that the messages name as removed and added, with the time. */
const removals = (effects: Effect[]) => effects.flatMap((e) => e.kind === "open" || e.kind === "note" ? e.signals.filter((c) => c.active && c.check === "schedule_removed")
  .map((c) => [time(e.at), e.kind, c.evidence as object]) : []);
const gone = (removed: string, ...added: string[]) => ({ worker: "mail-engine", removed: [removed], added });

it("schedules removed at two readings in a row are both announced, as are two at once", () => {
  const row = playRuns(every(0, 45, { crons: (m) => [FIVE, ...m < 15 ? ["0 3 * * *"] : [], ...m < 25 ? ["0 5 * * *"] : []] }));
  expect(removals(row.effects)).toEqual([["10:20", "open", gone("0 3 * * *")], ["10:30", "note", gone("0 5 * * *")]]);
  // The second is a note in the open Minor incident, not another message.
  expect(pagesOf(row.effects)).toEqual([["10:20", "minor", "message"]]);
  expect(kinds(row.effects).at(-1)).toBe("10:40 note recovered");
  const once = playRuns(every(0, 25, { crons: (m) => m < 15 ? [FIVE, "0 3 * * *", "0 5 * * *"] : [FIVE] }));
  expect(removals(once.effects)).toEqual([["10:20", "open", gone("0 3 * * *")], ["10:20", "open", gone("0 5 * * *")]]);
});

it("a schedule edited twice names the last addition", () => {
  const r = playRuns(every(0, 45, { crons: (m) => [m < 15 ? "0 3 * * *" : m < 25 ? "0 4 * * *" : "0 5 * * *"] }));
  expect(removals(r.effects)).toEqual([["10:20", "open", gone("0 3 * * *", "0 4 * * *")], ["10:30", "note", gone("0 4 * * *", "0 5 * * *")]]);
});

it("a removal after a person closed the first one's incident opens a new Minor incident", () => {
  const script: Script = { crons: (m) => [FIVE, ...m < 15 ? ["0 3 * * *"] : [], ...m < 25 ? ["0 5 * * *"] : []] };
  const first = playRuns(every(0, 22, script));
  const closed = dismiss(first.state, { generation: 1, at: at(22.5), confirmed: first.state.sequence }, workerChecks).state;
  const r = playRuns(every(23, 35, script), closed);
  expect(pagesOf(r.effects)).toEqual([["10:30", "minor", "message"]]);
  expect(r.opened()).toMatchObject([{ generation: 2, severity: "minor", signals: [{ evidence: gone("0 5 * * *") }] }]);
  expect(r.state.dismissed).toEqual({});
});

it("a failing job whose schedule is removed stops failing: its call is cancelled and nothing new is sent", () => {
  const r = playRuns(every(0, 32, { crons: (m) => m < 25 ? [FIVE] : ["0 4 * * *"], runs: Object.fromEntries([5, 10, 15, 20, 25].map((m) => [m, FAILED])) }));
  expect(pagesOf(r.effects)).toEqual([["10:14", "major", "call"]]);
  expect(kinds(r.effects).slice(2)).toEqual(["10:30 note symptoms", "10:30 cancel"]);
  expect(Object.keys(r.state.active)).toEqual([`schedule_removed:${FIVE}`]);
});

it("after a person closes the incident, the same failing job stays quiet until it succeeds", () => {
  const script = { runs: { 5: FAILED, 10: FAILED, 15: FAILED, 20: FAILED, 30: FAILED, 35: FAILED } };
  const first = playRuns(every(0, 16, script));
  const closed = dismiss(first.state, { generation: 1, at: at(16.5), confirmed: first.state.sequence }, workerChecks).state;
  const quiet = playRuns(every(17, 38, script), closed);
  expect(quiet.effects).toEqual([]);
  expect(Object.keys(quiet.states.find((s) => s.now === at(28))!.dismissed)).toHaveLength(1);
  expect(quiet.state.dismissed).toEqual({});
  expect(kinds(playRuns(every(39, 40, script), quiet.state).effects)).toEqual(["10:39 open", "10:39 page"]);
});

it("a muted job that is removed and put back is no longer muted", () => {
  // It never succeeds: only the removal can end the mute.
  const script: Script = { crons: (m) => m >= 20 && m < 30 ? [] : [FIVE], modified: (m) => m < 30 ? -600 : 29,
    runs: Object.fromEntries([5, 10, 15, 30, 35, 40, 45, 50, 55].map((m) => [m, FAILED])) };
  const first = playRuns(every(0, 16, script));
  const closed = dismiss(first.state, { generation: 1, at: at(16.5), confirmed: first.state.sequence }, workerChecks).state;
  const r = playRuns(every(17, 50, script), closed);
  expect(r.states.find((s) => s.now === at(20))!.dismissed).toEqual({});
  expect(pagesOf(r.effects)).toEqual([["10:20", "minor", "message"], ["10:39", "major", "call"]]);
});

it("closing out to shadow and back: the job is announced again on its next judgement", () => {
  const script = { runs: { 5: FAILED, 10: FAILED, 15: FAILED, 20: FAILED, 25: FAILED, 30: FAILED } };
  const first = playRuns(every(0, 16, script));
  const out = closeOut(first.state, at(16.5), workerChecks);
  expect(kinds(out.effects.filter((e) => e.generation === 1))).toEqual(["10:16 cancel", "10:16 note switched_to_shadow", "10:16 resolve switched_to_shadow"]);
  const paused = retire(out.state);
  expect(paused).toMatchObject({ peak: null, active: { [`scheduled_job:${FIVE}`]: { deferred: true } } });
  const back = playRuns(every(30, 34, script), paused);
  expect(kinds(back.effects)).toEqual(["10:30 open", "10:30 page"]);
  expect(back.effects[1]).toMatchObject({ severity: "major", callAt: at(45) });
  // It recovered in the meantime: nothing to say.
  const healthy = playRuns(every(40, 45, { runs: twice }), paused);
  expect(healthy.effects).toEqual([]);
  expect(healthy.state.active).toEqual({});
});

it("a stored state without `runs` reduces edge, host, heartbeat and runs observations", () => {
  const stored = JSON.parse(JSON.stringify(initialState(engine, "live", true))) as ServiceState;
  expect(stored).not.toHaveProperty("runs");
  const of = (input: ObservationV1) => ({ ...input, service: engine, node: engine }) as ObservationV1;
  const others = playRuns([traffic(1, 10), of(memory(1, true)), of(beat(2))], stored, { ...workerChecks, checks: { ...workerChecks.checks, ...settings.checks } });
  expect(others.opened()).toHaveLength(1);
  expect(others.state).not.toHaveProperty("runs");
  const r = playRuns(every(10, 14, { runs: twice }), stored);
  expect(r.opened()).toHaveLength(1);
  expect(r.state.runs).toMatchObject({ at: at(14), readAt: at(10) });
});

it("keeps what the runs showed when a fence drops their signals, and starts from the schedules it is given", () => {
  const known = carryRuns(playRuns(every(0, 5, { crons: [FIVE, "0 3 * * *"] })).state.runs!, at(-120), at(5));
  const state = initialState(engine, "live", false, known);
  expect(state.runs).toEqual(known);
  expect(pagesOf(playRuns(every(10, 10), state).effects)).toEqual([["10:10", "minor", "message"]]);
  const fenced = playRuns(every(0, 14, { runs: twice }), { ...initialState(engine, "live"), closedAt: at(14) + 1 });
  expect(fenced.effects).toEqual([]);
  expect(fenced.state.runs!.jobs[FIVE]!.recent.at(-1)).toMatchObject({ due: at(10), outcome: "failed" });
});

it("says which page a new Minor incident makes itself, and leaves the others to alerts", () => {
  const minor: Settings = { ...defaults, checks: { ...defaults.checks, memory_high: { enabled: true, severity: "minor" } } };
  const [open, page] = replay([memory(1, true)], undefined, minor).effects;
  expect([open!.kind, page!.kind]).toEqual(["open", "page"]);
  expect(open).toMatchObject({ severity: "minor", pageId: page!.id });
  expect(replay([memory(1, true)]).effects[0]).not.toHaveProperty("pageId");
});
