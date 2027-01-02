import { workerOf } from "../../src/monitoring/worker-contract.js";
import type {
  ApprovedHost, EdgeCollection, EdgeDiagnostic, EdgeHistory, EdgeHost, EdgeIssue, EdgeObservation,
  EdgeRow, GraphQLRequest, ObservationV1, QueryGraphQL, SanitisedSummary, ServiceTarget, Settings,
  Severity, Signal,
} from "./types.js";

const MINUTE = 60_000;
const WEEK = 7 * 24 * 60 * MINUTE;
const OVERLAP = 5;
const ZONES_PER_REQUEST = 10;
const MAX_ROUTES = 5;
const MAX_BODY = 2 * 1024 * 1024;
const MIN_RESPONSES = 3;
/** The least share of the responses that a 4xx spike must make up. Below it a busy site's ordinary "not found" answers
 * can triple without anyone noticing. */
const MIN_4XX_SHARE = 0.05;
/** And the least number of them in the last OVERLAP minutes. */
const MIN_4XX = 10;
/** A partial 5xx failure must still be going on in this many latest minutes, and is over once their share falls under QUIET
 * of the limit or the whole lookback's under SETTLED of it. Chosen by replaying 44 hours of real traffic: short outages
 * clear within about six minutes, and services failing on and off raised a third of the alerts or fewer. */
export const LATEST = 5;
const QUIET = 0.5;
const SETTLED = 0.8;
/** Cloudflare estimates busy hosts from sampled requests. Asked for this confidence level, it returns the range the true
 * count lies in, Z standard deviations to each side. A check then acts only on what the whole range agrees on. */
const CONFIDENCE = 0.95;
export const Z = 1.959964;
/**
 * Settling margin: judge a minute only once it closed at least this many minutes before the cron.
 * Spec §3 saw analytics about a minute behind, with no freshness guarantee, and an empty minute
 * would otherwise read as `idle`. Two minutes doubles the observed lag while keeping the added
 * detection delay, and the age of `lastProcessedMinute` (3-4 minutes), inside the 5-minute drift
 * freshness bound. Newer minutes are neither queried nor reported; they stay pending.
 */
export const SETTLE_MINUTES = 2;
const SETTLE = SETTLE_MINUTES * MINUTE;

/** Data-quality reasons mark the affected service's minutes, or a missing Worker's jobs, unknown; they are not collection or Worker liveness faults. */
export const isDataQuality = (issue: EdgeIssue): boolean => issue === "sampled" || issue === "worker_missing";

/** Exclusive end of the newest minute old enough to judge at `at` (a UTC minute boundary). */
export function settledEnd(at: number): number {
  return Math.floor(at / MINUTE) * MINUTE - SETTLE;
}

function chunks<T>(values: readonly T[], width: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < values.length; i += width) result.push(values.slice(i, i + width));
  return result;
}

export function batchSizes(zones: number): number[] {
  if (!Number.isSafeInteger(zones) || zones < 0) throw new RangeError("invalid zone count");
  const full = Array<number>(Math.floor(zones / ZONES_PER_REQUEST)).fill(ZONES_PER_REQUEST);
  const tail = zones % ZONES_PER_REQUEST;
  return tail ? [...full, tail] : full;
}

/** Counts as an answer that worked: nothing sends it by accident, as a missing page or a broken sign-in would a 404 or 401. */
export const GONE = 410;

/** Classify the response seen by the user. No origin status can also mean a cache hit. */
export function classify(edge: number, origin: number): Exclude<keyof EdgeHost, "name" | "topRoutes" | "spread" | "notFound"> | "ignored" {
  if (edge === 499) return "aborted";
  if (edge === 429) return "rateLimited";
  if (edge >= 500 && edge < 600) return "failed";
  if (edge === 403 && origin === 0) return "blocked";
  // The application says on purpose that it removed this page. Crawlers ask for such pages for months.
  if (edge === GONE) return "ok";
  if (edge >= 400 && edge < 500) return "app4xx";
  if (edge >= 200 && edge < 400) return "ok";
  return "ignored"; // No final HTTP response (or a protocol upgrade).
}

const isStatus = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && (v === 0 || (v >= 100 && v < 600));
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const responses = (h: Pick<EdgeHost, "ok" | "app4xx" | "failed">) => h.ok + h.app4xx + h.failed;
const blank = (name: string): EdgeHost => ({ name, ok: 0, app4xx: 0, failed: 0, blocked: 0, rateLimited: 0, aborted: 0, topRoutes: [] });
// Reviewed exact static endpoints only, never a learned pattern from the traffic.
const isStaticPath = (p: string) => p.length <= 200 && /^\/(?:[a-zA-Z_][a-zA-Z0-9_-]*(?:\/[a-zA-Z_][a-zA-Z0-9_-]*)*\/?)?$/.test(p);
const canonicalHost = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const isoMinute = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
function topRoutes(counts: ReadonlyMap<string, number>): EdgeHost["topRoutes"] {
  return [...counts].map(([route, failed]) => ({ route, failed }))
    .sort((a, b) => b.failed - a.failed || a.route.localeCompare(b.route)).slice(0, MAX_ROUTES);
}

/** An exact count, or an estimate whose range Cloudflare gave. */
const usable = (row: EdgeRow) => row.sampleInterval === 1 || (row.sampleInterval > 1 && row.variance !== undefined);

function add<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** `website`: a 404 there is judged by its page (src/missing-pages.ts). How many there are says only how many scans came by. */
function summarizeHost(rows: EdgeRow[], approved: ApprovedHost, website: boolean): EdgeHost | undefined {
  const host = blank(approved.name);
  const buckets = new Map<string, number>();
  const paths = new Map<string, number>();
  const ambiguousPaths = new Set<string>();
  const spread = { ok: 0, app4xx: 0, failed: 0 };
  let sampled = false, estimated = 0, recorded = 0;
  for (const row of rows) {
    if (row.requestSource !== undefined && row.requestSource !== "eyeball") continue;
    if (row.userAgent !== undefined && approved.probeUserAgents?.includes(row.userAgent)) continue;
    const path = row.diagnostic ? row.path : undefined;
    if (row.diagnostic && (path === undefined || !isStaticPath(path) || !approved.failurePaths?.includes(path))) continue;
    if (!isStatus(row.edgeStatus) || !isStatus(row.originStatus) || !isCount(row.count) || !usable(row)) {
      if (path === undefined) return undefined;
      ambiguousPaths.add(path);
      continue;
    }
    const absent = website && row.edgeStatus === 404;
    const kind = absent ? "ok" : classify(row.edgeStatus, row.originStatus);
    if (!row.count || kind === "ignored") continue;
    const key = `${row.edgeStatus}:${row.originStatus}:${path ?? ""}`;
    const prior = buckets.get(key);
    if (prior !== undefined) {
      if (prior === row.count) continue;
      if (path === undefined) return undefined;
      ambiguousPaths.add(path);
      continue;
    }
    buckets.set(key, row.count);
    if (path === undefined) {
      host[kind] += row.count;
      if (absent) host.notFound = (host.notFound ?? 0) + row.count;
      if (!isCount(host[kind])) return undefined;
      sampled ||= row.sampleInterval !== 1;
      estimated += row.count;
      recorded += row.count / row.sampleInterval;
      if (kind === "ok" || kind === "app4xx" || kind === "failed") spread[kind] += row.variance ?? 0;
    } else if (kind === "failed") {
      paths.set(path, (paths.get(path) ?? 0) + row.count);
    }
  }
  if (!isCount(responses(host))) return undefined;
  host.topRoutes = topRoutes(new Map([...paths].filter(([p, n]) => !ambiguousPaths.has(p) && n <= host.failed)));
  if (sampled) {
    // Rounded up: a stored minute never claims to be more accurate than it was.
    const up = (v: number) => Math.max(0, Math.ceil(v - 1e-6));
    host.spread = { ok: up(spread.ok), app4xx: up(spread.app4xx), failed: up(spread.failed), interval: up(estimated / recorded * 100) / 100 };
    if (![host.spread.ok, host.spread.app4xx, host.spread.failed].every(isCount)) return undefined;
  }
  return host;
}

function makeWindows(rows: readonly EdgeRow[], targets: readonly ServiceTarget[], minute: number,
    covered: (target: ServiceTarget) => boolean): EdgeObservation[] {
  const byHost = new Map<string, EdgeRow[]>();
  for (const row of rows) if (row.minute === minute) add(byHost, row.name, row);
  return targets.map((target): EdgeObservation => {
    const hosts: EdgeHost[] = [];
    let quality: EdgeObservation["payload"]["quality"] = "unknown";
    if (target.hosts.length && covered(target)) {
      for (const host of target.hosts) {
        const summary = summarizeHost(byHost.get(host.name) ?? [], host, workerOf(target.root) !== undefined);
        if (!summary) break;
        hosts.push(summary);
      }
      if (hosts.length === target.hosts.length && isCount(hosts.reduce((n, h) => n + responses(h), 0))) {
        quality = hosts.some((h) => responses(h) > 0) ? "complete" : "idle";
      }
    }
    return {
      v: 1, kind: "edge", at: minute + MINUTE, node: target.root, service: target.root, id: `edge:${minute}`,
      payload: { minute, quality, hosts: quality === "unknown" ? [] : hosts },
    };
  });
}

export function windows(rows: EdgeRow[], targets: ServiceTarget[], minute: number, complete: boolean): EdgeObservation[] {
  return makeWindows(rows, targets, minute, () => complete);
}

/** Replace overlapping analytical snapshots, not counts. Pass windows for one service in fetch order. */
export function rememberEdge(history: EdgeHistory, windows: readonly EdgeObservation[]): Map<number, EdgeObservation> {
  const next = new Map(history);
  const service = next.values().next().value?.service ?? windows[0]?.service;
  for (const window of windows) {
    if (window.service !== service) throw new Error("edge history is per service");
    const minute = window.payload.minute;
    if (!next.has(minute) || window.payload.quality !== "unknown") next.set(minute, window);
  }
  return next;
}

function hostSet(window: EdgeObservation): string[] {
  return window.payload.hosts.map((h) => h.name).sort();
}

function span(window: EdgeObservation, history: EdgeHistory, length: number, end = window.payload.minute): EdgeObservation[] | undefined {
  const names = hostSet(window);
  const result: EdgeObservation[] = [];
  for (let i = 0; i < length; i++) {
    const minute = end - i * MINUTE;
    const prior = minute === window.payload.minute ? window : history.get(minute);
    if (!prior || prior.service !== window.service || prior.payload.minute !== minute || prior.payload.quality === "unknown" ||
        prior.payload.hosts.length !== names.length || hostSet(prior).some((name, index) => names[index] !== name)) return undefined;
    result.push(prior);
  }
  return result;
}

function summary(series: readonly EdgeObservation[], only?: string): SanitisedSummary {
  let n = 0, failures = 0, app4xx = 0, estimated = false;
  const hosts = new Set<string>();
  const paths = new Map<string, number>();
  for (const { payload } of series) for (const h of payload.hosts) {
    if (only !== undefined && h.name !== only) continue;
    if (responses(h)) hosts.add(h.name);
    n += responses(h);
    failures += h.failed;
    app4xx += h.app4xx;
    estimated ||= h.spread !== undefined;
    for (const { route, failed } of h.topRoutes) paths.set(route, (paths.get(route) ?? 0) + failed);
  }
  return { hosts: [...hosts].sort(), responses: n, failures, app4xx, minutes: series.length, topRoutes: topRoutes(paths),
    ...(estimated ? { estimated } : {}) };
}

/** The part of the window's details that explains a symptom. */
function explain(window: EdgeObservation, kind: "4xx" | "5xx", host?: string): Pick<SanitisedSummary, "details"> {
  const all = window.payload.details;
  if (!all) return {};
  const fits = ({ status }: { status: number }) => (status >= 500) === (kind === "5xx");
  const routes = all.routes.filter((r) => fits(r) && (host === undefined || r.host === host));
  // Statuses are totals of every host, so they say nothing about one of them.
  const statuses = host === undefined ? all.statuses.filter(fits) : [];
  const scan = kind === "4xx" && all.scan ? { scan: all.scan } : {};
  const clients = kind === "4xx" && all.clients ? { clients: all.clients } : {};
  return routes.length || "scan" in scan ? { details: { minutes: all.minutes, statuses, routes, ...scan, ...clients } } : {};
}

/** What a check may conclude. `unsure`: the limit lies inside the range of an estimate, so the minute decides nothing. */
type Verdict = "yes" | "no" | "unsure";

export interface Tally {
  failed: number;
  rest: number;
  app4xx: number;
  /** Variances; all 0 when every count is exact. */
  spread: { failed: number; rest: number; app4xx: number };
  /** How many requests of a kind nobody recorded may still have happened (95%); 0 when every count is exact. */
  unseen: number;
}

function tally(series: readonly EdgeObservation[], only?: string): Tally {
  const t: Tally = { failed: 0, rest: 0, app4xx: 0, spread: { failed: 0, rest: 0, app4xx: 0 }, unseen: 0 };
  for (const { payload } of series) for (const h of payload.hosts) {
    if (only !== undefined && h.name !== only) continue;
    t.failed += h.failed;
    t.rest += h.ok + h.app4xx;
    t.app4xx += h.app4xx;
    if (!h.spread) continue;
    t.spread.failed += h.spread.failed;
    t.spread.rest += h.spread.ok + h.spread.app4xx;
    t.spread.app4xx += h.spread.app4xx;
    t.unseen = Math.max(t.unseen, 3 * (h.spread.interval - 1));
  }
  return t;
}
const margin = (variance: number) => Z * Math.sqrt(variance);

/** More than half of at least MIN_RESPONSES responses failed. */
function mostlyFailed(series: readonly EdgeObservation[], only?: string): Verdict {
  const { failed, rest, spread, unseen } = tally(series, only);
  const lead = failed - rest, off = margin(spread.failed + spread.rest);
  if (failed + rest - off >= MIN_RESPONSES && lead - off > 0) return "yes";
  return failed + rest < MIN_RESPONSES || lead + off + (failed ? 0 : unseen) <= 0 ? "no" : "unsure";
}

/** At least `min` failures making up at least `ratio` of the responses. */
function failingShare({ failed, rest, spread }: Tally, min: number, ratio: number): Verdict {
  const off = margin(spread.failed);
  if (!spread.failed && !spread.rest) return failed >= min && failed / (failed + rest) >= ratio ? "yes" : "no";
  // failed / (failed + rest) >= ratio, as one sum whose variance is known.
  const excess = (1 - ratio) * failed - ratio * rest, wide = margin((1 - ratio) ** 2 * spread.failed + ratio ** 2 * spread.rest);
  if (failed - off >= min && excess - wide >= 0) return "yes";
  return failed + off < min || excess + wide < 0 ? "no" : "unsure";
}

/** No failure in these minutes, or none seen and too few possibly unseen ones to matter for the share. */
export function clean({ failed, rest, unseen }: Tally, ratio: number): boolean {
  return !failed && (!unseen || unseen / (rest + unseen) < ratio);
}

/** Surely fewer than `min` failures or a smaller share than `ratio`. */
function under(t: Tally, min: number, ratio: number): boolean {
  return t.failed ? failingShare(t, min, ratio) === "no" : clean(t, ratio);
}

/** Whether a share of failures over many minutes is a problem: "on", "off", or nothing to conclude. Server errors and a
 * Worker's crashes share it. `fails`: something counts as failing in the newest minute. */
export function partialFailure({ lookback, latest, newest }: { lookback: Tally; latest: Tally; newest: Tally },
    { errors, ratio }: { errors: number; ratio: number }, ongoing: boolean, fails = newest.failed > 0): "on" | "off" | undefined {
  if (ongoing) {
    // Over once the latest minutes are well under the limit, or the whole lookback is. Until then it stays one symptom
    // instead of coming back after each clean minute.
    if (under(latest, 1, ratio * QUIET) || under(lookback, errors, ratio * SETTLED)) return "off";
    return failingShare(latest, 1, ratio * QUIET) === "yes" && failingShare(lookback, errors, ratio * SETTLED) === "yes" ? "on" : undefined;
  }
  // Both must be over the limit: old failures and one new one are not a new problem.
  const verdicts = [failingShare(lookback, errors, ratio), failingShare(latest, errors, ratio)];
  if (clean(newest, ratio) || verdicts.includes("no") && newest.failed) return "off";
  return fails && verdicts.every((v) => v === "yes") ? "on" : undefined;
}

/** At least ten app 4xx responses, making up at least MIN_4XX_SHARE of the traffic, at three times the baseline's rate or
 * more. The `scanned` ones, someone trying paths instead of using the site, don't count. */
export function tripled(recent: readonly EdgeObservation[], baseline: readonly EdgeObservation[], scanned: number): Verdict {
  const now = tally(recent), then = tally(baseline);
  const cut = Math.min(scanned, now.app4xx);
  now.app4xx -= cut;
  now.rest -= cut;
  const n = now.failed + now.rest, m = then.failed + then.rest;
  const excess = now.app4xx * m - 3 * then.app4xx * n, off = margin(now.spread.app4xx);
  // First-order variance of the difference of the two products.
  const wide = margin(m ** 2 * now.spread.app4xx + 9 * n ** 2 * then.spread.app4xx +
    now.app4xx ** 2 * (then.spread.failed + then.spread.rest) + 9 * then.app4xx ** 2 * (now.spread.failed + now.spread.rest));
  // As in failingShare: the share as one sum whose variance is known.
  const share = (1 - MIN_4XX_SHARE) * now.app4xx - MIN_4XX_SHARE * (n - now.app4xx);
  const shareOff = margin((1 - MIN_4XX_SHARE) ** 2 * now.spread.app4xx + MIN_4XX_SHARE ** 2 * (now.spread.failed + now.spread.rest - now.spread.app4xx));
  if (now.app4xx - off >= MIN_4XX && excess - wide >= 0 && share - shareOff >= -1e-9) return "yes";
  return now.app4xx + off < MIN_4XX || excess + wide < 0 || share + shareOff < -1e-9 ? "no" : "unsure";
}

/**
 * Per-minute contract: call once for each newly settled minute in ascending UTC order, after `history`
 * holds the preceding minutes and the baseline. Skipping the onset minute loses its transition; a
 * clean minute clears a symptom at once, though a threshold lookback still contains older failures. Only
 * http_5xx, an average over many minutes, also looks at whether it is `ongoing` (the keys active before this minute).
 * Unknown and idle minutes yield no signals, nor does a check whose limit lies inside an estimate's range, so absent
 * or inconclusive data never clears or raises one.
 */
export function inspectEdge(window: ObservationV1, history: EdgeHistory, settings: Settings, ongoing: ReadonlySet<string> = new Set()): {
  signals: Signal[]; diagnostics: EdgeDiagnostic[];
} {
  const signals: Signal[] = [];
  const diagnostics: EdgeDiagnostic[] = [];
  if (window.kind !== "edge" || window.payload.quality !== "complete") return { signals, diagnostics };
  const emit = (key: string, active: boolean, severity: Severity, evidence: SanitisedSummary) =>
    signals.push({ key, active, severity, at: window.at, evidence });
  const current = summary([window]);
  const availability = settings.checks.http_unavailable;
  let serviceWide = false;
  if (availability?.enabled && current.responses >= MIN_RESPONSES) {
    const failing = mostlyFailed([window]);
    if (failing === "no") emit("http_unavailable", false, availability.severity, current);
    else if (failing === "yes") {
      const run = span(window, history, availability.duration_minutes);
      if (run?.every((w) => mostlyFailed([w]) === "yes")) {
        serviceWide = true;
        emit("http_unavailable", true, availability.severity, { ...summary(run), ...explain(window, "5xx") });
      }
    }
  }
  const brand = settings.checks.brand_unreachable;
  const isolated = new Set<string>();
  if (brand?.enabled) {
    const run = serviceWide ? undefined : span(window, history, 2);
    for (const h of window.payload.hosts) {
      const key = `brand_unreachable:${h.name}`;
      if (responses(h) < MIN_RESPONSES) continue;
      const failing = mostlyFailed([window], h.name);
      if (failing === "no") emit(key, false, brand.severity, summary([window], h.name));
      else if (failing === "yes" && run?.every((w) => mostlyFailed([w], h.name) === "yes" &&
          w.payload.hosts.some((p) => p.name !== h.name && p.ok > 0))) {
        isolated.add(h.name);
        emit(key, true, brand.severity, { ...summary(run, h.name), ...explain(window, "5xx", h.name) });
      }
    }
  }
  const partial = settings.checks.http_5xx;
  if (partial?.enabled) {
    const { min_errors: errors, min_ratio: ratio } = partial;
    const lookback = span(window, history, partial.window_minutes);
    const latest = span(window, history, Math.min(LATEST, partial.window_minutes));
    const off = (series: readonly EdgeObservation[]) => emit("http_5xx", false, partial.severity, summary(series));
    const on = (series: readonly EdgeObservation[]) =>
      emit("http_5xx", true, partial.severity, { ...summary(series), ...explain(window, "5xx") });
    // The outage itself, already reported as one. Left active, this would outlast it and be announced on its own.
    if (serviceWide) off([window]);
    // Nothing can raise it without a complete lookback, so one clean minute is enough.
    else if (!lookback || !latest) { if (clean(tally([window]), ratio)) off([window]); }
    else {
      const sustained = ongoing.has("http_5xx");
      const fails = window.payload.hosts.some((h) => h.failed && !isolated.has(h.name));
      const verdict = partialFailure({ lookback: tally(lookback), latest: tally(latest), newest: tally([window]) },
        { errors, ratio }, sustained, fails);
      if (verdict === "on") on(lookback);
      else if (verdict === "off") off(sustained ? latest : lookback);
    }
  }
  const client = settings.checks.http_4xx_spike;
  if (client?.enabled) {
    const recent = span(window, history, OVERLAP);
    const baseline = span(window, history, OVERLAP, window.payload.minute - WEEK);
    const left = recent && tally(recent);
    // Too few for a spike whatever last week looked like. Without this a quiet site, which never has enough requests to
    // compare, would keep its incident open for good.
    if (recent && left && left.app4xx + margin(left.spread.app4xx) < MIN_4XX) emit("http_4xx_spike", false, client.severity, summary(recent));
    else if (!baseline) diagnostics.push({ check: "http_4xx_spike", reason: "baseline_incomplete" });
    else if (!recent) diagnostics.push({ check: "http_4xx_spike", reason: "current_incomplete" });
    else {
      const evidence = summary(recent);
      const normal = summary(baseline);
      if (normal.responses < 30 || evidence.responses < 30) diagnostics.push({ check: "http_4xx_spike", reason: "low_volume" });
      else {
        const spike = current.app4xx > 0 ? tripled(recent, baseline, window.payload.details?.scan?.count ?? 0) : "no";
        if (spike !== "unsure") emit("http_4xx_spike", spike === "yes", client.severity, { ...evidence,
          baseline: { responses: normal.responses, app4xx: normal.app4xx }, ...(spike === "yes" ? explain(window, "4xx") : {}) });
      }
    }
  }
  return { signals, diagnostics };
}

/** Evaluate each settled minute once in chronological order per service. Lookbacks establish onset,
 * but a later healthy minute can clear the symptom even when older failures remain in history.
 * Refresh older buckets as evidence only; do not replay their state transitions.
 */
export function evaluateEdge(window: ObservationV1, history: EdgeHistory, settings: Settings, ongoing?: ReadonlySet<string>): Signal[] {
  return inspectEdge(window, history, settings, ongoing).signals;
}

interface Scope {
  zone: string;
  hosts: ApprovedHost[];
  start: number;
  end: number;
}

interface CollectOptions {
  baseline?: boolean;
  /** Lower limits for smaller account budgets; hard caps remain in place. */
  maxRequests?: number;
  rowLimit?: number;
}

function buildRequest(scopes: Scope[], limit: number, paths: boolean): GraphQLRequest {
  const definitions: string[] = [];
  const fields: string[] = [];
  const variables: Record<string, unknown> = {};
  scopes.forEach(({ zone, hosts, start, end }, i) => {
    // Cloudflare's analytics schema uses the custom lowercase `string` scalar for zone IDs.
    definitions.push(`$zone${i}: string`, `$scope${i}: ZoneHttpRequestsAdaptiveGroupsFilter_InputObject!`);
    variables[`zone${i}`] = zone;
    variables[`scope${i}`] = {
      datetime_geq: isoMinute(start), datetime_lt: isoMinute(end), requestSource: "eyeball",
      ...(paths ? { edgeResponseStatus_geq: 500, edgeResponseStatus_lt: 600 } : {}),
      OR: hosts.map((host) => ({
        clientRequestHTTPHost: host.name,
        ...(host.probeUserAgents?.length ? { AND: host.probeUserAgents.map((ua) => ({ userAgent_neq: ua })) } : {}),
        ...(paths ? { clientRequestPath_in: host.failurePaths?.filter(isStaticPath) } : {}),
      })),
    };
    fields.push(`z${i}: zones(filter: {zoneTag: $zone${i}}) {
      httpRequestsAdaptiveGroups(limit: ${limit}, filter: $scope${i}${paths ? ", orderBy: [count_DESC]" : ""}) {
        count avg { sampleInterval } confidence(level: ${CONFIDENCE}) { count { upper } }
        dimensions { clientRequestHTTPHost datetimeMinute edgeResponseStatus originResponseStatus${paths ? " clientRequestPath" : ""} }
      }
    }`);
  });
  return { query: `query ${paths ? "EdgePaths" : "EdgeTotals"}(${definitions.join(", ")}) { viewer { ${fields.join("\n")} } }`, variables };
}

export const record = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : undefined;

export async function readJson(response: Response, maxBody = MAX_BODY): Promise<unknown> {
  if (!response.body || !response.headers.get("content-type")?.toLowerCase().includes("json")) {
    await response.body?.cancel();
    return undefined;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0, text = "";
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) return JSON.parse(text + decoder.decode()) as unknown;
      total += next.value.byteLength;
      if (total > maxBody) {
        await reader.cancel();
        return undefined;
      }
      text += decoder.decode(next.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

/** How long a 429 asks to wait, when it says so. */
export function retryAfter(response: Response, now: number): number | undefined {
  const after = response.headers.get("retry-after");
  if (after && /^\d{1,8}$/.test(after)) return Number(after) * 1_000;
  return after && Number.isFinite(Date.parse(after)) ? Math.max(0, Date.parse(after) - now) : undefined;
}

function parseGroups(groups: unknown[], scope: Scope, paths: boolean): EdgeRow[] | undefined {
  const rows: EdgeRow[] = [];
  const allowed = new Map(scope.hosts.map((h) => [h.name, h]));
  for (const value of groups) {
    const group = record(value);
    const dims = record(group?.["dimensions"]);
    const name = dims?.["clientRequestHTTPHost"];
    const date = dims?.["datetimeMinute"];
    const edgeStatus = dims?.["edgeResponseStatus"];
    const originStatus = dims?.["originResponseStatus"];
    const count = group?.["count"];
    const sampleInterval = record(group?.["avg"])?.["sampleInterval"];
    if (typeof name !== "string" || typeof date !== "string" || !date.endsWith("Z") || !isStatus(edgeStatus) || !isStatus(originStatus) ||
        !isCount(count) || typeof sampleInterval !== "number" || !Number.isFinite(sampleInterval) || sampleInterval < 1) return undefined;
    const minute = Date.parse(date);
    const host = allowed.get(name);
    if (!host || !Number.isFinite(minute) || minute % MINUTE !== 0 || minute < scope.start || minute >= scope.end) return undefined;
    const path = dims?.["clientRequestPath"];
    if (paths && (typeof path !== "string" || !isStaticPath(path) || !host.failurePaths?.includes(path))) continue;
    // An exact row's range has no width. A sampled row without a usable one stays without a variance: unknown, as before.
    const upper = record(record(group?.["confidence"])?.["count"])?.["upper"];
    const variance = sampleInterval > 1 && typeof upper === "number" && Number.isFinite(upper) && upper > count
      ? ((upper - count) / Z) ** 2 : undefined;
    rows.push({ name, minute, edgeStatus, originStatus, count, sampleInterval, ...(variance === undefined ? {} : { variance }),
      ...(paths && typeof path === "string" ? { path, diagnostic: true } : {}) });
  }
  return rows;
}

function groupScopes(hosts: readonly ApprovedHost[], start: number, end: number): Scope[] {
  const zones = new Map<string, ApprovedHost[]>();
  for (const host of hosts) add(zones, host.zoneTag, host);
  return [...zones].map(([zone, hosts]) => ({ zone, hosts, start, end }));
}

function split(scope: Scope): Scope[] {
  const minutes = (scope.end - scope.start) / MINUTE;
  if (minutes > 1) {
    const mid = scope.start + Math.floor(minutes / 2) * MINUTE;
    return [{ ...scope, end: mid }, { ...scope, start: mid }];
  }
  if (scope.hosts.length <= 1) return [];
  return chunks(scope.hosts, Math.ceil(scope.hosts.length / 2)).map((hosts) => ({ ...scope, hosts }));
}

/** Call with the cron's scheduledTime. Only queries analytics through the supplied transport. */
export async function collectEdge(
  targets: readonly ServiceTarget[], scheduledAt: number, send: QueryGraphQL, options: CollectOptions = {},
): Promise<EdgeCollection> {
  const end = settledEnd(scheduledAt);
  if (!Number.isSafeInteger(end) || end < OVERLAP * MINUTE || end > 8.64e15) throw new RangeError("invalid edge collection time");
  const issues = new Set<EdgeIssue>();
  const sampledHosts = new Set<string>();
  const maxRequests = Math.min(options.maxRequests ?? 12, 12);
  const limit = Math.min(options.rowLimit ?? 500, 500);
  if (!Number.isInteger(maxRequests) || maxRequests < 1 || !Number.isInteger(limit) || limit < 1) throw new RangeError("invalid edge budget");
  let requests = 0, zoneQueries = 0, throttled = false;
  let retryAfterMs: number | undefined;

  async function query(scopes: Scope[], paths: boolean): Promise<Record<string, unknown> | undefined> {
    if (throttled) return undefined;
    // The provider counts zone × dataset queries. Leave headroom below 300 per five minutes.
    if (requests >= maxRequests || zoneQueries + scopes.length > 50) {
      issues.add("budget");
      return undefined;
    }
    requests++;
    zoneQueries += scopes.length;
    try {
      const response = await send(buildRequest(scopes, limit, paths), AbortSignal.timeout(4_000));
      if (response.status === 429) {
        throttled = true;
        issues.add("rate_limited");
        retryAfterMs = retryAfter(response, scheduledAt) ?? retryAfterMs;
        await response.body?.cancel();
        return undefined;
      }
      if (!response.ok) {
        issues.add("http");
        await response.body?.cancel();
        return undefined;
      }
      const envelope = record(await readJson(response).catch(() => undefined));
      const errors = envelope?.["errors"];
      const viewer = record(record(envelope?.["data"])?.["viewer"]);
      if (!viewer || !(errors == null || (Array.isArray(errors) && errors.length === 0))) {
        issues.add("invalid_response");
        return undefined;
      }
      return viewer;
    } catch {
      issues.add("transport");
      return undefined;
    }
  }

  type Accept = (scope: Scope, rows: EdgeRow[]) => void;

  async function collect(scopes: Scope[], paths: boolean, accept: Accept): Promise<Scope[]> {
    const viewer = await query(scopes, paths);
    if (!viewer) return [];
    const retry: Scope[] = [];
    for (const [i, scope] of scopes.entries()) {
      const zones = viewer[`z${i}`];
      const groups = Array.isArray(zones) && zones.length === 1 ? record(zones[0])?.["httpRequestsAdaptiveGroups"] : undefined;
      if (!Array.isArray(groups)) { issues.add("invalid_response"); continue; }
      if (groups.length >= limit) {
        const smaller = split(scope);
        if (smaller.length) retry.push(...smaller);
        else issues.add("truncated");
        continue;
      }
      const parsed = parseGroups(groups, scope, paths);
      if (!parsed) { issues.add("invalid_response"); continue; }
      for (const row of parsed) {
        if (usable(row)) continue;
        issues.add("sampled");
        // Estimates of unknown accuracy leave that service's minute unknown: a data-quality state, not a collection fault.
        if (!row.diagnostic) sampledHosts.add(row.name);
      }
      accept(scope, parsed);
    }
    return retry;
  }

  /** Queries every zone batch once. The returned continuation refines what was truncated. */
  async function firstPass(scopes: Scope[], paths: boolean, accept: Accept): Promise<() => Promise<void>> {
    const pending: Scope[] = [];
    for (const batch of chunks(scopes, ZONES_PER_REQUEST)) pending.push(...await collect(batch, paths, accept));
    return async () => {
      // Breadth first, with one refinement scope per request to avoid aliasing the same zone.
      for (const scope of pending) pending.push(...await collect([scope], paths, accept));
    };
  }

  async function collectRange(services: readonly ServiceTarget[], until: number) {
    const start = until - OVERLAP * MINUTE;
    const hosts = services.flatMap((t) => [...t.hosts]);
    const coverage = new Map<number, Set<string>>();
    const rows = new Map<number, EdgeRow[]>();
    const append = (_scope: Scope, items: EdgeRow[]) => {
      for (const item of items) add(rows, item.minute, item);
    };
    const refine = await firstPass(groupScopes(hosts, start, until), false, (scope, items) => {
      append(scope, items);
      for (let time = scope.start; time < scope.end; time += MINUTE) {
        let covered = coverage.get(time);
        if (!covered) { covered = new Set(); coverage.set(time, covered); }
        for (const host of scope.hosts) covered.add(host.name);
      }
    });
    const normalize = (): EdgeObservation[] => {
      const out: EdgeObservation[] = [];
      for (let time = start; time < until; time += MINUTE) {
        const covered = (target: ServiceTarget) => target.hosts.every((host) => coverage.get(time)?.has(host.name));
        const data = rows.get(time) ?? [];
        const normalized = makeWindows(data, services, time, covered);
        normalized.forEach((obs, i) => {
          const target = services[i]!;
          if (obs.payload.quality === "unknown" && target.hosts.length && covered(target) &&
              !data.some((r) => !usable(r) && target.hosts.some((h) => h.name === r.name))) issues.add("ambiguous");
        });
        out.push(...normalized);
      }
      return out;
    };
    return { normalize, append, start, hosts, refine };
  }

  // Coverage keys are hostnames. Reject ambiguous ownership instead of blending services.
  const roots = new Set<string>(), names = new Set<string>();
  for (const target of targets) {
    if (!canonicalHost.test(target.root) || roots.has(target.root) || target.hosts.length > 128) {
      throw new Error("invalid edge service configuration");
    }
    roots.add(target.root);
    for (const host of target.hosts) {
      if (!canonicalHost.test(host.name) || names.has(host.name) || !/^[a-f0-9]{32}$/.test(host.zoneTag)) {
        throw new Error("invalid edge hostname configuration");
      }
      names.add(host.name);
    }
  }

  // Budget order: every first-pass zone batch (recent, then baseline), then refinement of truncated
  // scopes, then optional route details. A zone whose batch was never queried stays unknown.
  const current = await collectRange(targets, end);
  const history = options.baseline !== false && end - WEEK >= OVERLAP * MINUTE
    ? await collectRange(targets.filter((t) => t.settings.checks.http_4xx_spike?.enabled), end - WEEK) : undefined;
  await current.refine();
  await history?.refine();
  let recent = current.normalize();
  const failing = new Set(recent.flatMap((obs) => obs.payload.hosts.filter((h) => h.failed > 0).map((h) => h.name)));
  const wanted = current.hosts.filter((h) => failing.has(h.name) && h.failurePaths?.some(isStaticPath));
  if (wanted.length) {
    const refinePaths = await firstPass(groupScopes(wanted, current.start, end), true, current.append);
    await refinePaths();
    recent = current.normalize();
  }
  const sampled = targets.filter((t) => t.hosts.some((h) => sampledHosts.has(h.name))).map((t) => t.root);
  return {
    recent, baseline: history?.normalize() ?? [], issues: [...issues], ...(sampled.length ? { sampled } : {}),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
}
