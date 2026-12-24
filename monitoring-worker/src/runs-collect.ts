import type { CrashMinute, RunRecord, RunsPayload, ScheduleEntry } from "../../src/monitoring/types.js";
import { MONITORING_WORKER, workerOf } from "../../src/monitoring/worker-contract.js";
import { readJson, record, retryAfter, Z } from "./edge.js";
import type { RunsState } from "./runs.js";
import type { EdgeIssue, QueryGraphQL, Settings } from "./types.js";

// Reads what runs.ts and crashes.ts judge: the run records and crashes of all monitored Workers, in one request each, and
// each Worker's schedules. A part that couldn't be read is left out, never empty: "no runs" would look like missed ones.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TIMEOUT = 4_000;
/** Read again, because records can come late (LATE_RECORDS in runs.ts). */
const OVERLAP = 30 * MINUTE;
/** After an outage, catch up at most this far. */
const CATCH_UP = 6 * HOUR;
const SCHEDULES_EVERY = 10 * MINUTE;
const RUN_LIMIT = 10_000;
const CRASH_LIMIT = 5_000;
/** A full page of run records with long names is larger than any traffic answer. */
const RUN_BODY = 6 * 1024 * 1024;
/** Run records are complete later than traffic: crashes are judged once a minute is this old. */
export const CRASH_SETTLE = 5 * MINUTE;
const MIN_CRASH_MINUTES = 5;
/** Records are ordered by when a run started, a few seconds after it was scheduled. So one scheduled at the end of a minute
 * can come after others of the next minute, and be missing from a full page that ends there. */
const START_LAG = MINUTE;
const AT_ONCE = 5;
/** Cloudflare's limit for a whole account. */
const MAX_SCHEDULES = 250;

export interface RunsTarget {
  service: string;
  worker: string;
  since: number;
  /** Read records from here. */
  from: number;
  readSchedules: boolean;
  /** How many minutes the crash check looks back. */
  crashMinutes: number;
}
export interface RunsCollection {
  payloads: Map<string, RunsPayload>;
  issues: EdgeIssue[];
  byService: Map<string, EdgeIssue[]>;
  retryAfterMs?: number;
}

/** What to read for a service now; null when it is no Worker's or its three checks are off. `issues`: its last minute's. */
export function runsTarget(service: string, { checks }: Settings, state: RunsState | undefined, since: number, now: number,
    issues: readonly EdgeIssue[]): RunsTarget | null {
  const worker = workerOf(service), jobs = !!(checks.scheduled_job?.enabled || checks.schedule_removed?.enabled);
  if (worker === undefined || (!jobs && !checks.worker_crash?.enabled)) return null;
  const readAt = state?.readAt ?? null;
  // Runs wait for the schedules, so `through` stays put while those can't be read, as for a deleted Worker. All Workers
  // share one query: it must not reach back hours for that one. In an outage the runs fail too, and are caught up later.
  const stuck = now - (readAt ?? since) > HOUR && issues.some((i) => i === "schedules" || i === "worker_missing") &&
    !issues.some((i) => i === "runs" || i === "rate_limited");
  // For crashes alone the schedules are never read, and nothing waits for the records.
  const arrived = stuck || !jobs ? now : Math.min(now, state?.through ?? since);
  // After new settings, some jobs are judged from before the activation.
  const first = Math.min(since, ...Object.values(state?.starts ?? {}));
  return { service, worker, since, from: Math.max(first, arrived - OVERLAP, now - CATCH_UP),
    readSchedules: jobs && (readAt === null || now - readAt >= SCHEDULES_EVERY),
    crashMinutes: Math.max(MIN_CRASH_MINUTES, checks.worker_crash?.enabled ? checks.worker_crash.window_minutes : 0) };
}

const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
const minuteOf = (at: number) => Math.floor(at / MINUTE) * MINUTE;
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
/** Printable and short: a schedule and a status are stored, and shown in messages. */
const isText = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max && /^[ -~]+$/.test(v);
const isCron = (v: unknown): v is string => isText(v, 256);
/** Without a time zone the text would be read as local time. */
function instant(v: unknown): number | undefined {
  const ms = typeof v === "string" && /T.*(?:Z|[+-]\d\d:\d\d)$/.test(v) ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

/** All rows, or undefined when one of them is malformed. */
function every<T>(rows: readonly unknown[], parse: (row: Record<string, unknown> | undefined) => T | undefined): T[] | undefined {
  const parsed: T[] = [];
  for (const row of rows) {
    const value = parse(record(row));
    if (value === undefined) return undefined;
    parsed.push(value);
  }
  return parsed;
}

type Run = RunRecord & { worker: string };
function parseRun(row: Record<string, unknown> | undefined, workers: ReadonlySet<string>): Run | undefined {
  // Not `datetime`, when the run started: only the scheduled time stays inside the minute the run was due.
  const worker = row?.["scriptName"], cron = row?.["cron"], status = row?.["status"], at = instant(row?.["scheduledDatetime"]);
  return typeof worker === "string" && workers.has(worker) && isCron(cron) && isText(status, 64) && at !== undefined
    ? { worker, cron, at, status } : undefined;
}

type Crash = CrashMinute & { worker: string };
function parseCrash(row: Record<string, unknown> | undefined, workers: ReadonlySet<string>, from: number, end: number): Crash | undefined {
  const sum = record(row?.["sum"]), dims = record(row?.["dimensions"]), range = record(record(row?.["confidence"])?.["sum"]);
  const worker = dims?.["scriptName"], minute = instant(dims?.["datetimeMinute"]);
  // A visitor who left early is no crash. Cloudflare counts none in `errors`, though the status of such a run isn't "success".
  const runs = sum?.["requests"], crashes = sum?.["errors"], interval = record(row?.["avg"])?.["sampleInterval"];
  if (typeof worker !== "string" || !workers.has(worker) || minute === undefined || minute % MINUTE !== 0 || minute < from || minute >= end ||
      !isCount(runs) || !isCount(crashes) || crashes > runs || typeof interval !== "number" || !Number.isFinite(interval) || interval < 1) return undefined;
  if (interval === 1) return { worker, minute, runs, crashes, interval, variance: { runs: 0, crashes: 0 } };
  const variance = (field: string, value: number) => {
    const upper = record(range?.[field])?.["upper"];
    return typeof upper === "number" && Number.isFinite(upper) && upper >= value ? ((upper - value) / Z) ** 2 : undefined;
  };
  const wide = variance("requests", runs), off = variance("errors", crashes);
  return wide === undefined || off === undefined ? undefined : { worker, minute, runs, crashes, interval, variance: { runs: wide, crashes: off } };
}

function parseSchedule(row: Record<string, unknown> | undefined): ScheduleEntry | undefined {
  const cron = row?.["cron"], modifiedAt = instant(row?.["modified_on"]);
  return isCron(cron) && instant(row?.["created_on"]) !== undefined && modifiedAt !== undefined ? { cron, modifiedAt } : undefined;
}

// Variable types as in Cloudflare's own examples, which use `string` for times too.
const query = (name: string, field: string, workers: readonly string[], account: string, from: number, to: number) => ({
  query: `query ${name}($account: string!, $workers: [string!], $from: string!, $to: string!) {
    viewer { accounts(filter: { accountTag: $account }) { ${field} } } }`,
  variables: { account, workers, from: iso(from), to: iso(to) },
});
const RUNS = `workersInvocationsScheduled(limit: ${RUN_LIMIT}, orderBy: [datetime_ASC],
      filter: { datetime_geq: $from, datetime_lt: $to, scriptName_in: $workers })
      { scriptName cron scheduledDatetime status }`;
const CRASHES = `workersInvocationsAdaptive(limit: ${CRASH_LIMIT},
      filter: { datetime_geq: $from, datetime_lt: $to, scriptName_in: $workers, eventType_neq: "cron", isPreview: 0 })
      { sum { requests errors } avg { sampleInterval }
        confidence(level: 0.95) { sum { requests { upper } errors { upper } } }
        dimensions { scriptName datetimeMinute } }`;

/** The rows of one dataset, or undefined when the answer isn't a complete one. */
function rowsOf(body: Record<string, unknown> | undefined, dataset: string): unknown[] | undefined {
  const errors = body?.["errors"], accounts = record(record(body?.["data"])?.["viewer"])?.["accounts"];
  if (!(errors == null || (Array.isArray(errors) && !errors.length)) || !Array.isArray(accounts) || accounts.length !== 1) return undefined;
  const rows = record(accounts[0])?.[dataset];
  return Array.isArray(rows) ? rows : undefined;
}

/** `at` is the cron's scheduled time. Never throws for what Cloudflare does: that becomes an issue. */
export async function collectRuns(targets: readonly RunsTarget[], at: number, account: string, send: QueryGraphQL,
    readSchedules: (worker: string, signal: AbortSignal) => Promise<Response>): Promise<RunsCollection> {
  const payloads = new Map(targets.map((t): [string, RunsPayload] => [t.service, { since: t.since }]));
  // The two queries and the rate limit concern every Worker.
  const shared = new Set<EdgeIssue>(), own = new Map(targets.map((t) => [t.service, new Set<EdgeIssue>()]));
  let retryAfterMs: number | undefined;

  /** `body` only of a 200. Status 0: no answer. */
  async function ask(request: (signal: AbortSignal) => Promise<Response>, maxBody?: number): Promise<{ status: number; body?: Record<string, unknown> }> {
    try {
      const response = await request(AbortSignal.timeout(TIMEOUT));
      if (response.status === 200) return { status: 200, body: record(await readJson(response, maxBody)) };
      if (response.status === 429) {
        shared.add("rate_limited");
        const wait = retryAfter(response, at);
        if (wait !== undefined) retryAfterMs = Math.max(retryAfterMs ?? 0, wait);
      }
      await response.body?.cancel();
      return { status: response.status };
    } catch { return { status: 0 }; }
  }

  async function records() {
    const to = at, from = Math.min(minuteOf(Math.min(...targets.map((t) => t.from))), minuteOf(to) - MINUTE);
    const workers = new Set([...targets.map((t) => t.worker), MONITORING_WORKER]);
    const { body } = await ask((signal) => send(query("WorkerRuns", RUNS, [...workers], account, from, to), signal), RUN_BODY);
    const rows = rowsOf(body, "workersInvocationsScheduled"), runs = rows && every(rows, (row) => parseRun(row, workers));
    if (!runs) { shared.add("runs"); return; }
    // A full page ends somewhere on the way. What comes before is complete, and the next minute continues from there.
    const end = runs.length < RUN_LIMIT ? Infinity : minuteOf(runs.at(-1)!.at) - START_LAG;
    const canary = [...new Set(runs.filter((r) => r.worker === MONITORING_WORKER && r.at < end).map((r) => minuteOf(r.at)))].sort((a, b) => a - b);
    for (const { service, worker, from } of targets) {
      if (end <= from) { own.get(service)!.add("runs"); continue; }
      payloads.get(service)!.records = { from, canary: canary.filter((m) => m >= minuteOf(from)),
        rows: runs.flatMap((r) => r.worker === worker && r.at >= from && r.at < end ? [{ cron: r.cron, at: r.at, status: r.status }] : []) };
    }
  }

  async function crashes() {
    const end = minuteOf(at) - CRASH_SETTLE, from = end - Math.max(...targets.map((t) => t.crashMinutes)) * MINUTE;
    const workers = new Set(targets.map((t) => t.worker));
    const { body } = await ask((signal) => send(query("WorkerCrashes", CRASHES, [...workers], account, from, end), signal));
    const rows = rowsOf(body, "workersInvocationsAdaptive");
    const minutes = rows && rows.length < CRASH_LIMIT ? every(rows, (row) => parseCrash(row, workers, from, end)) : undefined;
    if (!minutes) { shared.add("crashes"); return; }
    for (const { service, worker } of targets) {
      payloads.get(service)!.crashes = { end, minutes: minutes.flatMap(({ worker: name, ...minute }) => name === worker ? [minute] : []) };
    }
  }

  async function schedules({ service, worker }: RunsTarget) {
    // After a rate limit the rest is left for a later minute.
    const { status, body } = shared.has("rate_limited") ? { status: 429 } : await ask((signal) => readSchedules(worker, signal));
    const rows = body?.["success"] === true ? record(body["result"])?.["schedules"] : undefined;
    const entries = Array.isArray(rows) && rows.length <= MAX_SCHEDULES ? every(rows, parseSchedule) : undefined;
    if (entries) payloads.get(service)!.schedules = entries;
    else own.get(service)!.add(status === 404 ? "worker_missing" : "schedules");
  }

  if (targets.length) {
    await Promise.all([records(), crashes()]);
    const waiting = targets.filter((t) => t.readSchedules);
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let next = waiting.shift(); next; next = waiting.shift()) await schedules(next);
    }));
  }
  const byService = new Map([...own].map(([service, issues]): [string, EdgeIssue[]] => [service, [...new Set([...shared, ...issues])]]));
  return { payloads, byService, issues: [...new Set([...shared, ...[...byService.values()].flat()])], ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
}
