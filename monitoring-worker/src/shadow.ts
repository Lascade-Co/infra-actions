import type { EvidenceQuality, ShadowCoverage, ShadowRecord } from "../../src/monitoring/shadow-report.js";
import type { MonitoringMode } from "../../src/monitoring/types.js";
import type { Effect } from "./episodes.js";
import type { Severity } from "./types.js";

// Bounded would-be events for one coordinator (one service in one environment). Every function
// is pure and returns plain JSON data. Nothing here can reach a provider: the store holds
// records, never effects, and `route` never hands a shadow deployment anything to deliver.

const MINUTE = 60_000;
export const SHADOW_RETENTION = 8 * 24 * 60 * MINUTE;
/** Would-be incidents per service. */
export const SHADOW_LIMIT = 1_000;
/** Unknown-data periods, capped separately so flapping data quality can never evict an incident. */
export const SHADOW_GAP_LIMIT = 1_000;
/**
 * Serialized size of a full store at its widest (both caps full, all twelve checks, counters below 100,000).
 * It does not fit beside the coordinator's edge history inside one 1.5 MB snapshot; keep it under its own key.
 */
export const SHADOW_BUDGET_BYTES = 640 * 1024;

export interface ShadowEntry {
  generation: number;
  start: number;
  end: number | null;
  /** Latest effect or sample time. Retention counts from here (or from `end`); open gaps never age out. */
  lastAt: number;
  /** Peak severity; null for an unknown-data period. */
  severity: Severity | null;
  /** Would-be notifications. */
  pages: number;
  cancels: number;
  notes: number;
  /** Evidence that arrived after the transition it predates. */
  late: number;
  quality: EvidenceQuality;
  checks: string[];
  resolution: Extract<Effect, { kind: "resolve" }>["reason"] | null;
}

export interface ShadowStore {
  v: 1;
  service: string;
  environment: string;
  /** Oldest first, by start then generation. */
  entries: ShadowEntry[];
  evicted: { expired: number; overflow: number; gapOverflow: number };
  /** Effects whose incident is not held here: evicted, or opened before recording began. */
  orphaned: number;
  /** Latest data-quality sample. Older samples are late and change nothing. */
  observedAt: number | null;
  /**
   * The store holds every incident and gap it observed from here on. Set by `startedAt` or the first
   * sample; every eviction moves it past the evicted entry, so lost time is never reported as covered.
   */
  coveredFrom: number | null;
  /** Last instant accounted for by quality samples, never extended by incident effects. */
  coveredThrough: number | null;
}

/** Pass the activation time as `startedAt` when known; otherwise coverage begins at the first sample. */
export function emptyShadowStore(service: string, environment: string, startedAt?: number): ShadowStore {
  if (startedAt !== undefined && !Number.isFinite(startedAt)) throw new RangeError("invalid shadow start");
  return { v: 1, service, environment, entries: [], evicted: { expired: 0, overflow: 0, gapOverflow: 0 }, orphaned: 0, observedAt: null,
    coveredFrom: startedAt ?? null, coveredThrough: startedAt ?? null };
}

const rank = (severity: Severity | null) => severity === null ? 0 : { minor: 1, major: 2, critical: 3 }[severity];
const copy = (s: ShadowStore): ShadowStore => ({ ...s, evicted: { ...s.evicted }, entries: s.entries.map((e) => ({ ...e, checks: [...e.checks] })) });
const incidentOf = (s: ShadowStore, generation: number) => s.entries.find((e) => e.quality !== "unknown" && e.generation === generation);
const gapOf = (s: ShadowStore) => s.entries.find((e) => e.quality === "unknown" && e.end === null);

function touch(s: ShadowStore, at: number): void {
  if (!Number.isFinite(at)) throw new RangeError("invalid shadow sample time");
  s.coveredFrom ??= at;
  s.coveredThrough = Math.max(s.coveredThrough ?? at, at);
}

/** Drop one entry and stop vouching for any time it spanned. An open gap spans up to now. */
function evict(s: ShadowStore, entry: ShadowEntry, now: number): void {
  s.entries = s.entries.filter((e) => e !== entry);
  const through = entry.end ?? (entry.quality === "unknown" ? Math.max(now, entry.lastAt) : entry.lastAt);
  s.coveredFrom = Math.max(s.coveredFrom ?? through, through);
}

function insert(s: ShadowStore, entry: ShadowEntry): void {
  const index = s.entries.findIndex((e) => e.start > entry.start || (e.start === entry.start && e.generation > entry.generation));
  s.entries.splice(index < 0 ? s.entries.length : index, 0, entry);
}

function addChecks(entry: ShadowEntry, signals: readonly { check: string; active: boolean }[]): void {
  for (const { check, active } of signals) if (active && !entry.checks.includes(check)) entry.checks.push(check);
  // There are twelve checks; never let malformed input grow an entry.
  entry.checks = entry.checks.sort().slice(0, 16);
}

function fold(s: ShadowStore, effect: Effect): void {
  if (effect.service !== s.service) throw new Error("wrong service");
  if (!Number.isFinite(effect.at)) throw new RangeError("invalid shadow effect time");
  const entry = incidentOf(s, effect.generation);
  if (effect.kind === "open") {
    if (entry) return; // a replayed open is not a second incident
    const opened: ShadowEntry = { generation: effect.generation, start: effect.at, end: null, lastAt: effect.at, severity: effect.severity,
      pages: 0, cancels: 0, notes: 0, late: 0, quality: "complete", checks: [], resolution: null };
    addChecks(opened, effect.signals);
    insert(s, opened);
    return;
  }
  if (!entry) { s.orphaned++; return; }
  // Late or out-of-order effects add to the incident without moving its interval.
  entry.lastAt = Math.max(entry.lastAt, effect.at);
  switch (effect.kind) {
    case "page":
      entry.pages++;
      if (rank(effect.severity) > rank(entry.severity)) entry.severity = effect.severity;
      break;
    case "cancel":
      entry.cancels++;
      break;
    case "note":
      entry.notes++;
      if (rank(effect.peak) > rank(entry.severity)) entry.severity = effect.peak;
      if (effect.reason === "late") entry.late++;
      if (effect.reason === "unknown" || effect.reason === "recovery_unconfirmed") entry.quality = "partial";
      addChecks(entry, effect.signals);
      break;
    case "resolve":
      if (entry.end !== null) return;
      entry.end = Math.max(entry.start, effect.at);
      entry.resolution = effect.reason;
      if (effect.reason === "recovery_unconfirmed") entry.quality = "partial";
      break;
  }
}

function bound(s: ShadowStore, now: number): void {
  if (!Number.isFinite(now)) throw new RangeError("invalid shadow clock");
  const cutoff = now - SHADOW_RETENTION;
  // An open gap is the current state of the data, however old its last sample.
  for (const e of s.entries.filter((e) => !(e.quality === "unknown" && e.end === null) && (e.end ?? e.lastAt) < cutoff)) {
    evict(s, e, now);
    s.evicted.expired++;
  }
  for (const gaps of [false, true]) {
    const kind = () => s.entries.filter((e) => (e.quality === "unknown") === gaps);
    for (let list = kind(); list.length > (gaps ? SHADOW_GAP_LIMIT : SHADOW_LIMIT); list = kind()) {
      // Oldest closed entry first; the open incident and open gap are still receiving evidence.
      evict(s, list.find((e) => e.end !== null) ?? list[0]!, now);
      if (gaps) s.evicted.gapOverflow++;
      else s.evicted.overflow++;
    }
  }
}

/** Move the redacted incident aggregate, never its effects or the deployment's coverage.
 * On restore, the original incident may have resolved and another may be in progress.
 * Neither copying counters nor replaying the opener would preserve both facts. */
export function moveShadowIncidents(from: ShadowStore, to: ShadowStore, current: number | undefined,
    returning: number | undefined, now: number) {
  if (from.service !== to.service || from.environment !== to.environment) throw new Error("mismatched shadow handoff");
  const source = pruneShadow(from, now), destination = pruneShadow(to, now);
  // A paused store from before handoff support might still have an obsolete open row.
  const stale = destination.entries.find((e) => e.quality !== "unknown" && e.end === null);
  for (const generation of new Set([current, returning, stale?.generation])) {
    if (generation === undefined) continue;
    const old = incidentOf(destination, generation);
    if (old) destination.entries = destination.entries.filter((e) => e !== old);
    const entry = incidentOf(source, generation);
    if (!entry || (entry.end === null) !== (generation === current)) {
      // Retention/pressure or a legacy gap: never invent a page, duration or resolution,
      // and don't certify an incident-free interval where its record is missing.
      destination.orphaned++;
      destination.coveredFrom = Math.max(now, destination.coveredFrom ?? now);
      continue;
    }
    source.entries = source.entries.filter((e) => e !== entry);
    // The incident spans recordings with independent quality clocks. Keep its actual
    // onset, end and lastAt (moving it is neither fresh evidence nor a new page).
    insert(destination, { ...entry, quality: "partial" });
  }
  bound(destination, now);
  return { source, destination };
}

/** Fold one transition's shadow-mode effects. Live effects are ignored: they belong to the outbox. */
export function recordShadow(store: ShadowStore, effects: readonly Effect[], now: number): ShadowStore {
  const s = copy(store);
  for (const effect of effects) if (effect.mode === "shadow") fold(s, effect);
  bound(s, now);
  return s;
}

/**
 * The one split between would-be and deliverable effects. A shadow deployment records every effect,
 * whatever its tag, and delivers nothing. A live deployment delivers only live-tagged effects.
 */
export function route(store: ShadowStore, effects: readonly Effect[], context: { mode: MonitoringMode; now: number }):
    { store: ShadowStore; deliver: Effect[] } {
  if (context.mode !== "live") {
    return { store: recordShadow(store, effects.map((e) => ({ ...e, mode: "shadow" as const })), context.now), deliver: [] };
  }
  return { store: recordShadow(store, effects, context.now), deliver: effects.filter((e) => e.mode === "live") };
}

/**
 * Track periods without usable data, from each evaluated minute (`at` = minute start) or collection.
 * A failed or truncated collection is unknown. Idle traffic is usable data, not a gap.
 */
export function observeQuality(store: ShadowStore, sample: { generation: number; at: number; quality: "complete" | "idle" | "unknown" },
    now: number): ShadowStore {
  const s = copy(store);
  touch(s, sample.at);
  if (s.observedAt === null || sample.at >= s.observedAt) {
    s.observedAt = sample.at;
    const gap = gapOf(s);
    if (sample.quality === "unknown") {
      if (gap) gap.lastAt = sample.at;
      else {
        insert(s, { generation: sample.generation, start: sample.at, end: null, lastAt: sample.at, severity: null, pages: 0, cancels: 0,
          notes: 0, late: 0, quality: "unknown", checks: [], resolution: null });
      }
    } else if (gap && sample.at === gap.start) {
      s.entries = s.entries.filter((e) => e !== gap); // superseded within the same minute: no unknown time
    } else if (gap) {
      gap.end = sample.at;
      gap.lastAt = sample.at;
    }
  }
  bound(s, now);
  return s;
}

/** Apply retention and the per-service cap without new data, e.g. when reading status. */
export function pruneShadow(store: ShadowStore, now: number): ShadowStore {
  const s = copy(store);
  bound(s, now);
  return s;
}

/** Counted evictions, so a full or aged store is never mistaken for a quiet service. */
export function shadowEvictions(store: ShadowStore): { expired: number; overflow: number; gapOverflow: number; orphaned: number } {
  return { ...store.evicted, orphaned: store.orphaned };
}

/** What `compare` may judge against this store's records. Pass it in `CompareOptions.coverage`. */
export function shadowCoverage(store: ShadowStore): ShadowCoverage {
  const { service, environment, coveredFrom: from, coveredThrough: through } = store;
  // Evictions may overtake the last quality sample while host incidents keep arriving.
  if (from === null || through === null || through < from) return { service, environment, from: null, through: null };
  return { service, environment, from, through };
}

/** The comparison contract for `compare` in infra-actions. */
export function shadowRecords(store: ShadowStore): ShadowRecord[] {
  const { service, environment } = store;
  return store.entries.map((e): ShadowRecord => {
    const base = { service, environment, generation: e.generation, start: e.start, end: e.end, legacyIncidentIds: [] };
    if (e.quality === "unknown" || e.severity === null) return { ...base, severity: null, wouldPage: false, evidenceQuality: "unknown" };
    return { ...base, severity: e.severity, wouldPage: e.pages > 0, pages: e.pages, checks: [...e.checks], evidenceQuality: e.quality };
  });
}
