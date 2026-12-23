import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { compare, type LegacyIncident } from "../../src/monitoring/shadow-report.js";
import fixture from "../../test/fixtures/monitoring/v1.json" with { type: "json" };
import { initialState, reduce, type Effect, type ServiceState } from "../src/episodes.js";
import {
  emptyShadowStore, observeQuality, pruneShadow, recordShadow, route, SHADOW_BUDGET_BYTES, SHADOW_GAP_LIMIT, SHADOW_LIMIT, SHADOW_RETENTION,
  shadowCoverage, shadowEvictions, shadowRecords, type ShadowStore,
} from "../src/shadow.js";
import type { MonitoringMode } from "../../src/monitoring/types.js";
import type { ObservationV1, Settings } from "../src/types.js";

// Synthetic names and a fixed UTC clock. The fake provider only counts; nothing leaves the process.
const service = "shop.example.test";
const minute = 60_000;
const at = (m: number) => Date.UTC(2026, 0, 12, 10) + m * minute;
const defaults = fixture.settings as Settings;
const settings: Settings = { ...defaults, checks: { ...defaults.checks, memory_high: { enabled: true, severity: "critical" } } };

beforeEach(() => { vi.stubGlobal("fetch", () => { throw new Error("unexpected network"); }); });
afterEach(() => { vi.unstubAllGlobals(); });

function memory(m: number, active: boolean, id = `memory:${at(m)}:${Number(active)}`): ObservationV1 {
  return { v: 1, service, node: service, kind: "host", id, at: at(m), payload: { signal: "memory_high", workload: "host", active } };
}
function frozen<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) frozen(child);
    Object.freeze(value);
  }
  return value;
}
function op(generation: number, sequence: number, time: number, operation: { kind: Effect["kind"]; [field: string]: unknown }): Effect {
  return { severity: "major", signals: [], ...operation, id: `${service}:${generation}:${sequence}:${operation.kind}`, service, generation,
    mode: "shadow", at: time } as Effect;
}

/** Fake provider boundary: counts what would reach OneUptime incident, on-call and subscriber APIs. */
function provider() {
  const outbound = { incidentWrites: 0, pages: 0, subscriberWrites: 0 };
  async function deliver(effect: Effect) {
    if (effect.kind === "page" || effect.kind === "cancel") outbound.pages++;
    else {
      outbound.incidentWrites++;
      outbound.subscriberWrites++; // creating, noting or resolving an incident can notify its subscribers
    }
    return { disposition: "confirmed" as const, incidentId: "incident-1" };
  }
  return { outbound, deliver };
}

/** Feed each T5 transition through the shadow router, as the coordinator will. */
function run(mode: MonitoringMode) {
  let state: ServiceState = initialState(service, mode);
  let store = emptyShadowStore(service, "prod");
  let wakeAt: number | null = null;
  const effects: Effect[] = [], deliver: Effect[] = [];
  const step = (input: ObservationV1) => {
    const next = reduce(state, input, settings);
    ({ state, wakeAt } = next);
    effects.push(...next.effects);
    const routed = route(frozen(store), next.effects, { mode, now: input.at });
    store = routed.store;
    deliver.push(...routed.deliver);
  };
  step(memory(0, true));
  step(memory(2, false));
  step(memory(1, true, "memory:late")); // evidence that arrives after the recovery it predates
  const deadline = wakeAt!;
  step({ v: 1, service, node: service, kind: "tick", id: `tick:${deadline}`, at: deadline, payload: { generation: state.generation, deadline } });
  return { effects, deliver, store };
}

it("shadow_never_pages", async () => {
  const shadow = run("shadow");
  expect(shadow.effects.map((e) => e.kind)).toEqual(["open", "page", "cancel", "note", "note", "resolve"]);
  const { outbound, deliver } = provider();
  for (const effect of shadow.deliver) await deliver(effect);
  expect(outbound.incidentWrites).toBe(0);
  expect(outbound.pages).toBe(0);
  expect(outbound.subscriberWrites).toBe(0);
  expect(shadowRecords(shadow.store)).toEqual([{ service, environment: "prod", generation: 1, start: at(0), end: at(32), severity: "critical",
    wouldPage: true, pages: 1, checks: ["memory_high"], legacyIncidentIds: [], evidenceQuality: "complete" }]);
  expect(shadow.store.entries[0]).toMatchObject({ late: 1, cancels: 1, resolution: "healthy" });
  // A complete sequence of incident effects alone says nothing about the collection window.
  expect(shadowCoverage(shadow.store)).toEqual({ service, environment: "prod", from: null, through: null });

  // Even a mis-tagged live effect is only recorded while the deployment is in shadow.
  const mislabeled = route(emptyShadowStore(service, "prod"), shadow.effects.map((e) => ({ ...e, mode: "live" as const })), { mode: "shadow", now: at(40) });
  expect(mislabeled.deliver).toEqual([]);
  expect(shadowRecords(mislabeled.store)).toHaveLength(1);

  // Control: the same fake does count a live deployment's writes, which the store never records.
  const live = run("live");
  const control = provider();
  for (const effect of live.deliver) await control.deliver(effect);
  expect(control.outbound.pages).toBe(2);
  expect(control.outbound.incidentWrites).toBe(4);
  expect(shadowRecords(live.store)).toEqual([]);
  expect(readFileSync(new URL("../src/shadow.ts", import.meta.url), "utf8")).not.toMatch(/fetch\(|from\s+"(node:)?fs"/);
});

it("keeps at most 1,000 would-be events per service for 8 days and surfaces evictions", () => {
  const incident = (g: number) => [op(g, 1, at(g), { kind: "open" }), op(g, 2, at(g) + minute, { kind: "resolve", reason: "healthy" })];
  let store: ShadowStore = emptyShadowStore(service, "prod", at(0));
  for (let g = 1; g <= SHADOW_LIMIT + 5; g++) store = recordShadow(store, incident(g), at(g));
  // Evictions overtook the activation watermark. Do not export an inverted time range.
  expect(shadowCoverage(store)).toMatchObject({ from: null, through: null });
  const through = at(SHADOW_LIMIT + 5) + minute;
  store = observeQuality(store, { generation: SHADOW_LIMIT + 5, at: through, quality: "complete" }, through);
  expect(store.entries).toHaveLength(SHADOW_LIMIT);
  expect(store.entries[0]!.generation).toBe(6);
  expect(shadowEvictions(store)).toEqual({ expired: 0, overflow: 5, gapOverflow: 0, orphaned: 0 });
  // Evicted incidents leave no record, so their time is no longer covered.
  expect(shadowCoverage(store)).toMatchObject({ from: at(5) + minute, through: at(SHADOW_LIMIT + 5) + minute });

  // Late evidence for an evicted incident is counted, never turned into a new would-be incident.
  const before = frozen(store);
  store = recordShadow(before, [op(3, 7, at(1100), { kind: "note", reason: "late", severity: null, peak: "major" })], at(1100));
  expect(shadowEvictions(store)).toEqual({ expired: 0, overflow: 5, gapOverflow: 0, orphaned: 1 });
  expect(before.orphaned).toBe(0);
  expect(store.entries).toHaveLength(SHADOW_LIMIT);
  // Live effects belong to the outbox, not here.
  expect(recordShadow(store, incident(5000).map((e) => ({ ...e, mode: "live" as const })), at(1100))).toEqual(store);
  expect(() => recordShadow(store, [{ ...op(9, 1, at(1), { kind: "open" }), service: "other.example.test" }], at(1100))).toThrow();
  expect(JSON.parse(JSON.stringify(store))).toEqual(store);

  const last = at(SHADOW_LIMIT + 5) + minute;
  const pruned = pruneShadow(store, last + SHADOW_RETENTION);
  expect(pruned.entries.map((e) => e.generation)).toEqual([SHADOW_LIMIT + 5]);
  expect(shadowEvictions(pruned)).toEqual({ expired: SHADOW_LIMIT - 1, overflow: 5, gapOverflow: 0, orphaned: 1 });
  // The orphaned note at minute 1100 is not proof of data collection.
  expect(shadowCoverage(pruned)).toMatchObject({ from: at(SHADOW_LIMIT + 4) + minute, through });
  expect(store.entries).toHaveLength(SHADOW_LIMIT);
});

it("stays inside its byte budget when every entry is at its widest", () => {
  const checks = [...Object.keys(defaults.checks), "scheduled_job", "worker_crash", "schedule_removed"].map((check) => ({ check, active: true }));
  let store = emptyShadowStore(service, "staging");
  for (let g = 1; g <= SHADOW_LIMIT; g++) {
    const base = at(g * 5);
    store = recordShadow(store, [
      op(g, 1, base, { kind: "open", severity: "critical", signals: checks }),
      ...Array.from({ length: 20 }, (_, i) => op(g, i + 2, base + i, { kind: "page", severity: "critical", callAt: base })),
      op(g, 30, base + minute, { kind: "note", reason: "unknown", severity: "critical", peak: "critical", signals: checks }),
      op(g, 31, base + 2 * minute, { kind: "resolve", reason: "recovery_unconfirmed" }),
    ], base + 2 * minute);
  }
  for (let i = 0; i < SHADOW_GAP_LIMIT; i++) {
    store = observeQuality(store, { generation: SHADOW_LIMIT, at: at(5100 + 2 * i), quality: "unknown" }, at(5100 + 2 * i));
    store = observeQuality(store, { generation: SHADOW_LIMIT, at: at(5101 + 2 * i), quality: "complete" }, at(5101 + 2 * i));
  }
  expect(store.entries).toHaveLength(SHADOW_LIMIT + SHADOW_GAP_LIMIT);
  expect(shadowEvictions(store)).toEqual({ expired: 0, overflow: 0, gapOverflow: 0, orphaned: 0 });
  expect(store.entries[0]!.checks).toHaveLength(12);
  // Widen every counter to the documented ceiling (below 100,000) and long generation numbers.
  const widest = { ...store, entries: store.entries.map((e, i) => ({ ...e, generation: 9_000_000 + i, pages: 99_999, cancels: 99_999,
    notes: 99_999, late: 99_999 })) };
  expect(new TextEncoder().encode(JSON.stringify(widest)).length).toBeLessThanOrEqual(SHADOW_BUDGET_BYTES);
});

it("records late, partial and unknown-data evidence separately", () => {
  let store = emptyShadowStore(service, "prod");
  store = recordShadow(store, [op(1, 1, at(10), { kind: "open" }), op(1, 2, at(10), { kind: "page", severity: "major", callAt: at(25) })], at(10));
  store = recordShadow(store, [op(1, 1, at(10), { kind: "open" })], at(11)); // replayed open is not a second incident
  store = recordShadow(store, [op(1, 3, at(12), { kind: "note", reason: "unknown", severity: "major", peak: "major" })], at(12));
  store = recordShadow(store, [op(1, 4, at(11), { kind: "note", reason: "late", severity: "major", peak: "major" })], at(13));
  store = recordShadow(store, [op(1, 5, at(50), { kind: "resolve", reason: "recovery_unconfirmed" })], at(50));
  expect(store.entries).toHaveLength(1);
  expect(store.entries[0]).toMatchObject({ start: at(10), end: at(50), lastAt: at(50), late: 1, notes: 2, quality: "partial", resolution: "recovery_unconfirmed" });

  // Unknown minutes form one period until usable data returns; idle traffic is usable data.
  const sample = (m: number, quality: "complete" | "idle" | "unknown") => { store = observeQuality(store, { generation: 1, at: at(m), quality }, at(m)); };
  sample(100, "unknown"); sample(101, "unknown"); sample(99, "complete"); sample(103, "idle"); sample(104, "complete");
  sample(200, "unknown");
  const records = shadowRecords(store);
  expect(records.filter((r) => r.evidenceQuality === "unknown")).toEqual([
    { service, environment: "prod", generation: 1, start: at(100), end: at(103), severity: null, wouldPage: false, legacyIncidentIds: [], evidenceQuality: "unknown" },
    { service, environment: "prod", generation: 1, start: at(200), end: null, severity: null, wouldPage: false, legacyIncidentIds: [], evidenceQuality: "unknown" },
  ]);

  // The exported records are the comparison contract.
  const legacy: LegacyIncident[] = [
    { id: "legacy-1", service, environment: "prod", start: at(11), end: at(20) },
    { id: "legacy-2", service, environment: "prod", start: at(101), end: at(102) },
  ];
  expect(compare(records, legacy, { coverage: [shadowCoverage(store)] }))
    .toMatchObject({ matched: 1, extra: 0, unmatchedLegacy: 0, unknown: 2, unjudgedLegacy: 1, partial: 1 });
});

it("keeps gaps from evicting incidents and never reports evicted or unrecorded time as covered", () => {
  expect(shadowCoverage(emptyShadowStore(service, "prod"))).toEqual({ service, environment: "prod", from: null, through: null });
  // Without a start time, coverage begins at the first sample.
  expect(shadowCoverage(observeQuality(emptyShadowStore(service, "prod"), { generation: 0, at: at(7), quality: "complete" }, at(7))))
    .toMatchObject({ from: at(7), through: at(7) });

  let store = emptyShadowStore(service, "prod", at(0));
  expect(shadowCoverage(store)).toMatchObject({ from: at(0), through: at(0) });
  store = recordShadow(store, [op(1, 1, at(1), { kind: "open" }), op(1, 2, at(2), { kind: "resolve", reason: "healthy" })], at(2));
  for (let i = 0; i < SHADOW_GAP_LIMIT + 3; i++) {
    store = observeQuality(store, { generation: 1, at: at(10 + 2 * i), quality: "unknown" }, at(10 + 2 * i));
    store = observeQuality(store, { generation: 1, at: at(11 + 2 * i), quality: "complete" }, at(11 + 2 * i));
  }
  const records = shadowRecords(store);
  expect(records.filter((r) => r.evidenceQuality !== "unknown")).toHaveLength(1);
  expect(records.filter((r) => r.evidenceQuality === "unknown")).toHaveLength(SHADOW_GAP_LIMIT);
  expect(shadowEvictions(store)).toEqual({ expired: 0, overflow: 0, gapOverflow: 3, orphaned: 0 });
  // The three evicted gaps ended at 11, 13 and 15 minutes; a legacy outage inside them is unjudged.
  const last = at(11 + 2 * (SHADOW_GAP_LIMIT + 2));
  expect(shadowCoverage(store)).toEqual({ service, environment: "prod", from: at(15), through: last });
  const legacyIncidents: LegacyIncident[] = [{ id: "evicted", service, environment: "prod", start: at(12), end: at(13) }];
  expect(compare(records, legacyIncidents, { coverage: [shadowCoverage(store)] })).toMatchObject({ unmatchedLegacy: 0, unjudgedLegacy: 1 });

  // The collector stops while data is unknown. The open gap is current state, never aged out.
  const stopped = observeQuality(store, { generation: 1, at: last + minute, quality: "unknown" }, last + minute);
  const later = pruneShadow(stopped, last + 2 * minute + SHADOW_RETENTION);
  expect(shadowRecords(later)).toEqual([{ service, environment: "prod", generation: 1, start: last + minute, end: null, severity: null,
    wouldPage: false, legacyIncidentIds: [], evidenceQuality: "unknown" }]);
  expect(shadowEvictions(later)).toEqual({ expired: SHADOW_GAP_LIMIT, overflow: 0, gapOverflow: 4, orphaned: 0 });
  expect(shadowCoverage(later)).toMatchObject({ from: last, through: last + minute });

  // A recorder that stopped sampling covers nothing after its last sample.
  const quiet = observeQuality(emptyShadowStore(service, "prod", at(0)), { generation: 0, at: at(100), quality: "complete" }, at(100));
  expect(compare(shadowRecords(quiet), [{ id: "after", service, environment: "prod", start: at(500), end: at(510) }],
    { window: { from: at(0), to: at(1000) }, coverage: [shadowCoverage(quiet)] }))
    .toMatchObject({ unmatchedLegacy: 0, unjudgedLegacy: 1, coverage: 0.1, availability: 1 });
});
