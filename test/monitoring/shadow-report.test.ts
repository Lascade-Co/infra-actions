import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compare, driftSummary, type LegacyIncident, type ShadowCoverage, type ShadowRecord } from "../../src/monitoring/shadow-report.js";
import type { Severity } from "../../src/monitoring/types.js";

// Synthetic data only: example.test names, fixed UTC clock, no provider or network access.
const minute = 60_000;
const day = 24 * 60;
const at = (m: number) => Date.UTC(2026, 11, 1, 10) + m * minute;
const service = "shop.example.test";

function incident(generation: number, start: number, end: number | null, more: {
  severity?: Severity; wouldPage?: boolean; environment?: string; quality?: "complete" | "partial"; checks?: string[]; pages?: number;
} = {}): ShadowRecord {
  return { service, environment: more.environment ?? "prod", generation, start, end, severity: more.severity ?? "major",
    wouldPage: more.wouldPage ?? true, legacyIncidentIds: [], evidenceQuality: more.quality ?? "complete",
    ...(more.checks ? { checks: more.checks } : {}), ...(more.pages !== undefined ? { pages: more.pages } : {}) };
}
function unknown(start: number, end: number | null, environment = "prod"): ShadowRecord {
  return { service, environment, generation: 0, start, end, severity: null, wouldPage: false, legacyIncidentIds: [], evidenceQuality: "unknown" };
}
function legacy(id: string, start: number, end: number | null, more: Partial<LegacyIncident> = {}): LegacyIncident {
  return { id, service, environment: "prod", start, end, ...more };
}
function covered(from: number | null, through: number | null, environment = "prod"): ShadowCoverage {
  return { service, environment, from, through };
}
function frozen<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) frozen(child);
    Object.freeze(value);
  }
  return value;
}

describe("shadow comparison", () => {
  it("matches_legacy_within_window", () => {
    const watched = { coverage: [covered(at(-600), at(600))] };
    const short = [incident(1, at(0), at(1))];
    expect(compare(short, [legacy("edge-early", at(-3), at(-2))], watched)).toMatchObject({ matched: 1, extra: 0, unmatchedLegacy: 0 });
    expect(compare(short, [legacy("edge-late", at(3), at(4))], watched)).toMatchObject({ matched: 1, extra: 0, unmatchedLegacy: 0 });
    // Outside ±3 minutes and after the grouped interval closed: no association.
    expect(compare(short, [legacy("beyond", at(3) + 1, at(5))], watched)).toMatchObject({ matched: 0, extra: 1, unmatchedLegacy: 1 });

    // A late legacy alarm inside the grouped interval and two brand monitors for one outage
    // all associate with the same grouped incident, which is counted once.
    const grouped = [incident(1, at(0), at(40))];
    const report = compare(grouped, [
      legacy("brand-a", at(2), at(8), { monitor: "a.example.test" }),
      legacy("brand-b", at(1), at(9), { monitor: "b.example.test" }),
      legacy("late", at(20), at(25), { monitor: "a.example.test" }),
    ], watched);
    expect(report).toMatchObject({ matched: 1, extra: 0, unmatchedLegacy: 0 });
    expect(report.detail.incidents[0]!.legacyIncidentIds).toEqual(["brand-b", "brand-a", "late"]);

    // An unresolved legacy alarm overlaps two grouped incidents. It associates with the
    // nearest opening only; it does not certify the other incident or count twice.
    const stale = compare([incident(1, at(0), at(40)), incident(2, at(120), at(160))], [legacy("stale", at(-10), null)], watched);
    expect(stale).toMatchObject({ matched: 1, extra: 1, unmatchedLegacy: 0 });
    expect(stale.detail.incidents.map((r) => r.legacyIncidentIds)).toEqual([["stale"], []]);
  });

  it("reports_missed_and_extra", () => {
    const records = frozen([
      incident(1, at(0), at(40), { severity: "critical" }),
      incident(2, at(180), at(215), { checks: ["http_5xx"] }),
      unknown(at(360), at(420)),
    ]);
    const legacyIncidents = frozen([
      legacy("prod-a", at(2), at(10), { monitor: "a.example.test" }),
      legacy("prod-b", at(1), at(10), { monitor: "b.example.test" }), // duplicate brand, same outage
      legacy("prod-late", at(20), at(30), { monitor: "a.example.test" }), // late event inside the grouped interval
      // Same service and timestamp in another environment: never matched across environments.
      legacy("staging-a", at(0), at(10), { environment: "staging", monitor: "a.example.test" }),
      legacy("staging-b", at(1), at(9), { environment: "staging", monitor: "b.example.test" }),
    ]);
    const coverage = [covered(at(-60), at(day)), covered(at(-60), at(day), "staging")];
    const report = compare(records, legacyIncidents, { coverage });
    expect(report).toMatchObject({ matched: 1, extra: 1, unmatchedLegacy: 1, unknown: 1, unjudgedLegacy: 0 });
    expect(report.detail.legacyOnly).toEqual([{ service, environment: "staging", start: at(0), end: at(10), legacyIncidentIds: ["staging-a", "staging-b"] }]);
    expect(report.proposedPages).toEqual({ incidents: 2, shadowOnly: 1, critical: 1, major: 1, minor: 0 });
    expect(report.shadowOnlyChecks).toEqual({ http_5xx: 1 });
    // Inputs are untouched; the report holds copies.
    expect(records[0]!.legacyIncidentIds).toEqual([]);
    expect(report.detail.incidents[0]!.legacyIncidentIds).toEqual(["prod-b", "prod-a", "prod-late"]);
  });

  it("reports_unknown_data_separately", () => {
    const records = [
      incident(1, at(0), at(40), { quality: "partial" }),
      unknown(at(360), at(400)), unknown(at(390), at(420)), // overlapping periods are one gap
      unknown(at(600), null),
    ];
    // A legacy alarm opening during unknown shadow data cannot be judged either way.
    const legacyIncidents = [legacy("gap", at(395), at(405)), legacy("tail", at(700), at(710))];
    const window = { from: at(-60), to: at(1380) };
    const coverage = [covered(at(-60), at(1380))];
    const report = compare(records, legacyIncidents, { window, coverage });
    expect(report).toMatchObject({ matched: 0, extra: 1, unmatchedLegacy: 0, unknown: 2, unjudgedLegacy: 2, partial: 1 });
    expect(report.unknownMinutes).toBe(60 + 780);
    expect(report.availability).toBeCloseTo(1 - 840 / 1440, 10);
    expect(report.detail.unjudged.map((o) => o.legacyIncidentIds)).toEqual([["gap"], ["tail"]]);
    // Coverage bounds an open gap even without a window.
    const bounded = compare(records, legacyIncidents, { coverage });
    expect(bounded).toMatchObject({ unknownMinutes: 840, coveredMinutes: 1440, coverage: null });
    expect(bounded.availability).toBeCloseTo(1 - 840 / 1440, 10);
    // With neither, an open gap has no measurable length: unavailable, not zero.
    expect(compare(records, legacyIncidents)).toMatchObject({ unknown: 2, unknownMinutes: null, availability: null, coveredMinutes: null });
    // A gap in another environment never excuses a legacy alarm here.
    expect(compare([unknown(at(0), at(60), "staging")], [legacy("prod", at(10), at(20))], { coverage: [covered(at(-60), at(120))] }))
      .toMatchObject({ unknown: 1, unjudgedLegacy: 0, unmatchedLegacy: 1 });
    expect(() => compare([incident(1, at(5), at(4))], [])).toThrow(RangeError);
    expect(() => compare([], [legacy("bad", Number.NaN, null)])).toThrow(RangeError);
    expect(() => compare([], [], { coverage: [covered(Number.NaN, at(1))] })).toThrow(RangeError);
  });

  it("treats time outside the store's coverage as unjudged, never as legacy-only or healthy", () => {
    const window = { from: at(0), to: at(10 * day) };
    // Scenario A: the oldest two days of a 10-day window were expired or evicted from the store.
    const a = compare([incident(1, at(5 * day), at(5 * day + 40))],
      [legacy("old", at(day), at(day + 10)), legacy("recent", at(6 * day), at(6 * day + 10))],
      { window, coverage: [covered(at(2 * day), at(10 * day))] });
    expect(a).toMatchObject({ matched: 0, extra: 1, unmatchedLegacy: 1, unjudgedLegacy: 1, availability: 1, coverage: 0.8, coveredMinutes: 8 * day });
    expect(a.detail.unjudged.map((o) => o.legacyIncidentIds)).toEqual([["old"]]);

    // Scenario B: nothing recorded. Availability is unavailable, not 100%.
    const none = compare([], [], { window });
    expect(none).toMatchObject({ availability: null, coverage: null, coveredMinutes: null });
    expect(driftSummary(none)).toEqual(expect.arrayContaining(["Data availability: unavailable", "Shadow coverage: unavailable"]));
    // Without coverage nothing can be called legacy-only.
    expect(compare([], [legacy("x", at(day), at(day + 5))], { window })).toMatchObject({ unmatchedLegacy: 0, unjudgedLegacy: 1 });

    // A recorder that began mid-window and later stopped: only [first, last sample] is judged.
    const stopped = compare([unknown(at(4 * day), at(4 * day + 60))],
      [legacy("before", at(2 * day), at(2 * day + 5)), legacy("during", at(4 * day + 600), at(4 * day + 610)), legacy("after", at(8 * day), at(8 * day + 5))],
      { window, coverage: [covered(at(3 * day), at(5 * day))] });
    expect(stopped).toMatchObject({ unmatchedLegacy: 1, unjudgedLegacy: 2, coverage: 0.2, coveredMinutes: 2 * day, unknownMinutes: 60 });
    expect(stopped.availability).toBeCloseTo(1 - 60 / (2 * day), 10);
    expect(stopped.detail.legacyOnly.map((o) => o.legacyIncidentIds)).toEqual([["during"]]);

    // Coverage emptied by eviction, or never started, is no coverage.
    expect(compare([], [], { window, coverage: [covered(at(5), at(4))] })).toMatchObject({ availability: null, coverage: 0, coveredMinutes: 0 });
    expect(compare([], [legacy("y", at(day), null)], { window, coverage: [covered(null, null)] })).toMatchObject({ availability: null, unjudgedLegacy: 1 });
  });

  it("renders a private drift summary without names and never turns a missing measurement into zero", () => {
    const window = { from: at(0), to: at(1440) };
    const report = compare(
      [incident(1, at(0), at(40), { severity: "critical", checks: ["http_unavailable"] }), incident(2, at(180), at(200), { checks: ["memory_high", "not-a-check"] }),
        unknown(at(360), at(420))],
      [legacy("prod-a", at(1), at(5)), legacy("staging-a", at(1), at(5), { environment: "staging" })],
      { window, coverage: [covered(at(-60), window.to), covered(at(-60), window.to, "staging")] },
    );
    // Names and IDs live only under a non-enumerable detail key, so a stray log of the counts cannot leak them.
    expect(Object.keys(report)).not.toContain("detail");
    expect(JSON.stringify(report)).not.toMatch(/example\.test|prod-a|staging/);
    expect(report.detail.legacyOnly).toHaveLength(1);
    const plain = driftSummary(report);
    const text = plain.join("\n");
    expect(text).not.toMatch(/example\.test|prod-a|staging|not-a-check/);
    expect(text).not.toMatch(/false positive|missed|accuracy/i);
    expect(text).toContain("not ground truth");
    expect(plain).toEqual(expect.arrayContaining([
      "Matched grouped incidents: 1",
      "Legacy-only outages: 1",
      "Shadow-only incidents: 1 (memory_high 1, other 1)",
      "Unknown-data periods: 1 (60 min); legacy outages not judged: 0",
      "Proposed pages: 2 incidents, 1 shadow-only (critical 1, major 1, minor 0)",
      "Shadow store evictions: expired unavailable, over cap unavailable, gaps over cap unavailable, orphaned effects unavailable",
      "Agent telemetry drops: unavailable",
      "Shadow coverage: 100.00% of the window",
      "Data availability: 97.92%",
      "Agent peak CPU: unavailable",
      "Agent peak memory: unavailable",
      "Agent peak disk: unavailable",
      "Agent ingest: unavailable",
    ]));

    const measured = driftSummary(compare([], []), {
      agent: { cpuPct: 0, memoryMiB: 42.5, diskMiB: Number.NaN, ingestKiBPerMinute: -1 },
      caps: { expired: 3, overflow: 0, gapOverflow: 2, orphaned: null, telemetryDrops: 7 },
    });
    expect(measured).toEqual(expect.arrayContaining([
      "Shadow coverage: unavailable",
      "Data availability: unavailable",
      "Agent peak CPU: 0%",
      "Agent peak memory: 42.5 MiB",
      "Agent peak disk: unavailable",
      "Agent ingest: unavailable",
      "Shadow store evictions: expired 3, over cap 0, gaps over cap 2, orphaned effects unavailable",
      "Agent telemetry drops: 7",
    ]));
  });

  it("keeps raw comparison data in memory", () => {
    const source = readFileSync(new URL("../../src/monitoring/shadow-report.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/from\s+"(node:)?(fs|fs\/promises|child_process|os)"/);
  });
});
