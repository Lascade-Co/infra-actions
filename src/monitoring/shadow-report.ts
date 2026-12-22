// Shadow comparison: would-be grouped incidents against legacy monitor incidents.
// Pure and in-memory. Nothing here reads or writes files, logs, or calls a provider.
import type { Checks, Severity } from "./types.js";

const MINUTE = 60_000;
/** A legacy opening this close to a grouped incident's opening is the same outage. */
export const MATCH_TOLERANCE_MS = 3 * MINUTE;

export type EvidenceQuality = "complete" | "partial" | "unknown";

interface RecordBase {
  /** Canonical service key (fully qualified site name). */
  service: string;
  /** The droplet's environment, e.g. prod or staging. A record only ever matches its own environment. */
  environment: string;
  generation: number;
  /** UTC epoch milliseconds. */
  start: number;
  /** null while still open. */
  end: number | null;
  /** Output only: filled by compare. Values supplied on input are ignored. */
  legacyIncidentIds: string[];
}

/**
 * A would-be grouped incident, or (evidenceQuality "unknown") a period without usable shadow data.
 * `partial` means the incident had an evidence gap or its recovery was unconfirmed.
 */
export type ShadowRecord =
  | (RecordBase & {
    evidenceQuality: "complete" | "partial";
    /** Peak severity of the grouped incident. */
    severity: Severity;
    wouldPage: boolean;
    /** Would-be notifications, including recurrences. */
    pages?: number;
    /** Distinct checks that fired. */
    checks?: string[];
  })
  | (RecordBase & { evidenceQuality: "unknown"; severity: null; wouldPage: false });

export interface LegacyIncident {
  id: string;
  /** The caller maps the legacy monitor (often one per brand hostname) to its service and environment. */
  service: string;
  environment: string;
  /** Informational only. Brand monitors of one outage are never counted separately. */
  monitor?: string;
  start: number;
  end: number | null;
}

/**
 * The span a shadow store can vouch for: from its first sample (advanced past anything it has since
 * evicted) through its latest sample. Outside it, an absent incident or gap proves nothing.
 */
export interface ShadowCoverage {
  service: string;
  environment: string;
  from: number | null;
  through: number | null;
}

export interface CompareOptions {
  /** Count only what overlaps [from, to). Open intervals end at `to`. */
  window?: { from: number; to: number };
  /**
   * One entry per shadow store. A legacy outage is judged only inside its own service's coverage;
   * without an entry nothing for that service can be called legacy-only, and availability is null.
   */
  coverage?: readonly ShadowCoverage[];
}

/** Overlapping legacy incidents (for example one per brand) that no grouped incident accounts for. */
export interface LegacyOutage {
  service: string;
  environment: string;
  start: number;
  end: number | null;
  legacyIncidentIds: string[];
}

/** Names and legacy IDs for private review in memory. Never persist or log them. */
export interface ShadowDetail {
  incidents: ShadowRecord[];
  legacyOnly: LegacyOutage[];
  unjudged: LegacyOutage[];
}

/**
 * Agreement between shadow and legacy monitors, not accuracy. Neither side is ground truth.
 * Every enumerable field is a count. `detail` is non-enumerable, so serializing or logging the
 * report leaves it out.
 */
export interface ShadowReport {
  /** Grouped incidents with at least one associated legacy incident. */
  matched: number;
  /** Shadow-only grouped incidents. Review them; they are not proven false positives. */
  extra: number;
  /** Legacy-only outages that opened inside coverage while shadow data was usable. Not proven misses. */
  unmatchedLegacy: number;
  /** Periods without usable shadow data, merged per service and environment. */
  unknown: number;
  /** Legacy-only outages that opened during unknown data or outside coverage (within 3 minutes counts). */
  unjudgedLegacy: number;
  /** Grouped incidents with an evidence gap or unconfirmed recovery. */
  partial: number;
  /** null when an open gap has neither coverage nor a window to end it. */
  unknownMinutes: number | null;
  /** Covered minutes (within the window, if any), summed over coverage entries. null without coverage. */
  coveredMinutes: number | null;
  /** Mean share of the window that coverage entries span, 0–1. null without a window or coverage. */
  coverage: number | null;
  /** Share of covered time with usable shadow data, 0–1. null when nothing is covered. */
  availability: number | null;
  proposedPages: { incidents: number; shadowOnly: number } & Record<Severity, number>;
  shadowOnlyChecks: Record<string, number>;
  readonly detail: ShadowDetail;
}

const CHECKS = ["http_unavailable", "http_5xx", "brand_unreachable", "http_4xx_spike", "container_restart", "restart_loop",
  "memory_high", "agent_silent", "flapping"] as const satisfies readonly (keyof Checks)[];
const known = (check: string): boolean => (CHECKS as readonly string[]).includes(check);

type Interval = { start: number; end: number | null };
const key = (x: { service: string; environment: string }) => JSON.stringify([x.service, x.environment]);

function valid(x: Interval): boolean {
  return Number.isFinite(x.start) && (x.end === null || (Number.isFinite(x.end) && x.end >= x.start));
}

export function compare(records: readonly ShadowRecord[], legacy: readonly LegacyIncident[], options: CompareOptions = {}): ShadowReport {
  const { window } = options;
  if (window && !(Number.isFinite(window.from) && Number.isFinite(window.to) && window.to > window.from)) {
    throw new RangeError("invalid comparison window");
  }
  if (!records.every(valid)) throw new RangeError("shadow record has an invalid interval");
  if (!legacy.every((l) => valid(l) && typeof l.id === "string" && l.id.length > 0)) throw new RangeError("legacy incident has an invalid interval");

  const until = (x: Interval) => x.end ?? window?.to ?? Infinity;
  const inWindow = (x: Interval) => !window || (x.start < window.to && until(x) >= window.from);
  const byStart = <T extends Interval & { service: string; environment: string }>(a: T, b: T) =>
    key(a).localeCompare(key(b)) || a.start - b.start;

  const incidents = records.filter((r) => r.evidenceQuality !== "unknown" && inWindow(r))
    .map((r) => ({ ...r, legacyIncidentIds: [] as string[], ...("checks" in r && r.checks ? { checks: [...r.checks] } : {}) }) as ShadowRecord)
    .sort((a, b) => byStart(a, b) || a.generation - b.generation);
  const gaps = merge(records.filter((r) => r.evidenceQuality === "unknown" && inWindow(r)), until);
  const candidates = legacy.filter(inWindow).map((l) => ({ ...l })).sort((a, b) => byStart(a, b) || a.id.localeCompare(b.id));

  // Each legacy incident joins at most one grouped incident (the nearest opening), so an
  // unresolved legacy alarm cannot certify several incidents or be counted twice.
  const unassociated: LegacyIncident[] = [];
  for (const l of candidates) {
    let best: ShadowRecord | undefined;
    for (const r of incidents) {
      if (key(r) !== key(l)) continue;
      const near = Math.abs(l.start - r.start) <= MATCH_TOLERANCE_MS;
      const overlap = l.start <= until(r) && r.start <= until(l);
      if (!near && !overlap) continue;
      if (!best || Math.abs(l.start - r.start) < Math.abs(l.start - best.start)) best = r;
    }
    if (best) best.legacyIncidentIds.push(l.id);
    else unassociated.push(l);
  }

  const spans = coverageSpans(options.coverage ?? []);
  // Window edges are not uncovered time: clip only when measuring, never when judging.
  const clip = (c: { start: number; end: number }) =>
    ({ start: Math.max(c.start, window?.from ?? -Infinity), end: Math.min(c.end, window?.to ?? Infinity) });
  // Uncovered time is treated like a gap: within tolerance of it, an outage cannot be judged.
  const judged = (k: string, t: number) => (spans.get(k) ?? []).some((c) => t >= c.start + MATCH_TOLERANCE_MS && t <= c.end - MATCH_TOLERANCE_MS);
  const legacyOnly: LegacyOutage[] = [];
  const unjudged: LegacyOutage[] = [];
  for (const outage of cluster(unassociated, until)) {
    const blind = !judged(key(outage), outage.start) || gaps.some((g) => key(g) === key(outage) &&
      outage.start >= g.start - MATCH_TOLERANCE_MS && outage.start <= until(g) + MATCH_TOLERANCE_MS);
    (blind ? unjudged : legacyOnly).push(outage);
  }

  const proposedPages = { incidents: 0, shadowOnly: 0, critical: 0, major: 0, minor: 0 };
  const shadowOnlyChecks: Record<string, number> = {};
  let matched = 0, partial = 0;
  for (const r of incidents) {
    if (r.evidenceQuality === "unknown") continue;
    const shared = r.legacyIncidentIds.length > 0;
    if (shared) matched++;
    if (r.evidenceQuality === "partial") partial++;
    if (r.wouldPage) {
      proposedPages.incidents++;
      proposedPages[r.severity]++;
      if (!shared) proposedPages.shadowOnly++;
    }
    if (!shared) {
      for (const check of new Set((r.checks ?? []).map((c) => known(c) ? c : "other"))) {
        shadowOnlyChecks[check] = (shadowOnlyChecks[check] ?? 0) + 1;
      }
    }
  }

  // Unknown time counts only where it is bounded: inside coverage, else inside the window.
  let unknownMs: number | null = 0, blindMs = 0;
  for (const g of gaps) {
    const covered = spans.get(key(g));
    const bounds = covered?.map(clip) ?? [clip({ start: -Infinity, end: Infinity })];
    const length = bounds.reduce((sum, c) => sum + Math.max(0, Math.min(until(g), c.end) - Math.max(g.start, c.start)), 0);
    if (covered) blindMs += length;
    if (length === Infinity || unknownMs === null) unknownMs = null;
    else unknownMs += length;
  }
  let coveredMs = 0;
  for (const list of spans.values()) for (const c of list.map(clip)) coveredMs += Math.max(0, c.end - c.start);

  const report = {
    matched,
    extra: incidents.length - matched,
    unmatchedLegacy: legacyOnly.length,
    unknown: gaps.length,
    unjudgedLegacy: unjudged.length,
    partial,
    unknownMinutes: unknownMs === null ? null : unknownMs / MINUTE,
    coveredMinutes: spans.size ? coveredMs / MINUTE : null,
    coverage: window && spans.size ? coveredMs / ((window.to - window.from) * spans.size) : null,
    availability: coveredMs > 0 ? 1 - blindMs / coveredMs : null,
    proposedPages,
    shadowOnlyChecks,
  };
  const detail: ShadowDetail = { incidents, legacyOnly, unjudged };
  return Object.defineProperty(report, "detail", { value: detail, enumerable: false }) as ShadowReport;
}

/** Merged covered spans per service and environment. Empty coverage stays listed. */
function coverageSpans(coverage: readonly ShadowCoverage[]): Map<string, { start: number; end: number }[]> {
  const spans = new Map<string, { start: number; end: number }[]>();
  for (const c of coverage) {
    if ([c.from, c.through].some((t) => t !== null && !Number.isFinite(t))) throw new RangeError("invalid shadow coverage");
    const list = spans.get(key(c)) ?? [];
    spans.set(key(c), list);
    if (c.from === null || c.through === null) continue;
    if (c.through > c.from) list.push({ start: c.from, end: c.through });
  }
  for (const [k, list] of spans) {
    const merged: { start: number; end: number }[] = [];
    for (const c of list.sort((a, b) => a.start - b.start)) {
      const last = merged.at(-1);
      if (last && c.start <= last.end) last.end = Math.max(last.end, c.end);
      else merged.push({ ...c });
    }
    spans.set(k, merged);
  }
  return spans;
}

type Keyed = Interval & { service: string; environment: string };

/** Merge overlapping or touching unknown periods within each service and environment. */
function merge(periods: readonly Keyed[], until: (x: Interval) => number): Keyed[] {
  const sorted = periods.map((p) => ({ service: p.service, environment: p.environment, start: p.start, end: p.end }))
    .sort((a, b) => key(a).localeCompare(key(b)) || a.start - b.start);
  const out: Keyed[] = [];
  for (const p of sorted) {
    const last = out.at(-1);
    if (last && key(last) === key(p) && p.start <= until(last)) {
      last.end = last.end === null || p.end === null ? null : Math.max(last.end, p.end);
    } else out.push(p);
  }
  return out;
}

/** Overlapping legacy incidents, or openings within tolerance, are one outage (for example one per brand). */
function cluster(incidents: readonly LegacyIncident[], until: (x: Interval) => number): LegacyOutage[] {
  const out: (LegacyOutage & { lastStart: number })[] = [];
  for (const l of incidents) {
    const last = out.at(-1);
    if (last && key(last) === key(l) && (l.start - last.lastStart <= MATCH_TOLERANCE_MS || l.start <= until(last))) {
      last.end = last.end === null || l.end === null ? null : Math.max(last.end, l.end);
      last.lastStart = l.start;
      last.legacyIncidentIds.push(l.id);
    } else {
      out.push({ service: l.service, environment: l.environment, start: l.start, end: l.end, legacyIncidentIds: [l.id], lastStart: l.start });
    }
  }
  return out.map(({ lastStart: _, ...outage }) => outage);
}

/** Peak values over the comparison window. Omit (or pass null) what was not measured. */
export interface AgentUsage {
  cpuPct?: number | null;
  memoryMiB?: number | null;
  diskMiB?: number | null;
  ingestKiBPerMinute?: number | null;
}
export interface DriftMeasurements {
  /** Overrides the report's derived availability of covered time (0–1), e.g. with the Worker's own figure. */
  availability?: number | null;
  agent?: AgentUsage;
  /** Shadow store evictions (age, incident cap, gap cap), effects with no stored incident, and agent telemetry drops. */
  caps?: { expired?: number | null; overflow?: number | null; gapOverflow?: number | null; orphaned?: number | null; telemetryDrops?: number | null };
}

const measured = (value: number | null | undefined): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const show = (value: number | null | undefined, unit = "") => measured(value) ? `${Number(value.toFixed(2))}${unit}` : "unavailable";
const share = (value: number | null | undefined, suffix = "") =>
  measured(value) && value <= 1 ? `${(value * 100).toFixed(2)}%${suffix}` : "unavailable";

/**
 * Private drift summary. Counts only: no service names, hostnames, environments or incident IDs, so the
 * lines are safe for sealed output. A missing or invalid measurement reads "unavailable", never zero.
 */
export function driftSummary(report: ShadowReport, measurements: DriftMeasurements = {}): string[] {
  const { agent = {}, caps = {} } = measurements;
  const pages = report.proposedPages;
  const checks = Object.entries(report.shadowOnlyChecks)
    .filter(([check]) => check === "other" || known(check))
    .sort(([a], [b]) => (a === "other" ? 1 : 0) - (b === "other" ? 1 : 0) || a.localeCompare(b))
    .map(([check, count]) => `${check} ${count}`);
  const availability = measurements.availability ?? report.availability;
  return [
    "Shadow comparison: agreement with legacy monitors, which are a reference and not ground truth",
    `Matched grouped incidents: ${report.matched}`,
    `Legacy-only outages: ${report.unmatchedLegacy}`,
    `Shadow-only incidents: ${report.extra}${checks.length ? ` (${checks.join(", ")})` : ""}`,
    `Unknown-data periods: ${report.unknown} (${report.unknownMinutes === null ? "unavailable" : `${show(report.unknownMinutes)} min`}); ` +
      `legacy outages not judged: ${report.unjudgedLegacy}`,
    `Incidents with partial evidence: ${report.partial}`,
    `Proposed pages: ${pages.incidents} incidents, ${pages.shadowOnly} shadow-only (critical ${pages.critical}, major ${pages.major}, minor ${pages.minor})`,
    `Shadow store evictions: expired ${show(caps.expired)}, over cap ${show(caps.overflow)}, gaps over cap ${show(caps.gapOverflow)}, ` +
      `orphaned effects ${show(caps.orphaned)}`,
    `Agent telemetry drops: ${show(caps.telemetryDrops)}`,
    `Shadow coverage: ${share(report.coverage, " of the window")}`,
    `Data availability: ${share(availability)}`,
    `Agent peak CPU: ${show(agent.cpuPct, "%")}`,
    `Agent peak memory: ${show(agent.memoryMiB, " MiB")}`,
    `Agent peak disk: ${show(agent.diskMiB, " MiB")}`,
    `Agent ingest: ${show(agent.ingestKiBPerMinute, " KiB/min")}`,
  ];
}
