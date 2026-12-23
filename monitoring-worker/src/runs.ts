import type { RunsPayload, ScheduleEntry } from "../../src/monitoring/types.js";
import { dueTimes, moreOftenThanHourly, parseCron } from "./cron.js";
import type { Symptom } from "./signals.js";
import type { Settings } from "./types.js";

// Judges a Worker's scheduled jobs from Cloudflare's run records. A wrong "missed" is a phone call at night,
// so every doubt leaves a run unknown: it neither raises nor clears anything.

const MINUTE = 60_000;
/** A run may start this long after it was due. After that it is missed. */
const LATE = 10 * MINUTE;
/** Cloudflare may skip runs while a changed schedule spreads. */
const SPREAD = 15 * MINUTE;
/** Our own runs must be in the answer for the due minute and this many after it. */
const CANARY = 5;
const KEEP = 20;

export type Outcome = "ok" | "failed" | "missed";
export interface JobState {
  /** Newest last, at most 20. */
  recent: { due: number; outcome: Outcome; status?: string }[];
}
export interface KnownSchedule {
  seenAt: number;
  modifiedAt: number;
  limit: 1 | 2;
  /** Missed runs can be judged. */
  readable: boolean;
}
export interface RunsState {
  /** When the run records were last read. */
  through: number | null;
  /** When the schedules were last read. */
  readAt: number | null;
  schedules: Record<string, KnownSchedule> | null;
  jobs: Record<string, JobState>;
}
export interface JobEvidence { worker: string; cron: string; failed: number; missed: number; due: number; status?: string }
export interface ScheduleEvidence { worker: string; removed: string[]; added: string[] }

export const emptyRuns = (): RunsState => ({ through: null, readAt: null, schedules: null, jobs: {} });
/** What new settings keep: the known schedules, never the outcomes. They are read again at once. */
export const carryRuns = (s: RunsState): RunsState => ({ ...emptyRuns(), schedules: s.schedules });

type Run = JobState["recent"][number];
type Records = NonNullable<RunsPayload["records"]>;
const minuteOf = (at: number) => Math.floor(at / MINUTE) * MINUTE;
/** The due minute a run belongs to: the latest one at or before it. */
const dueOf = (due: readonly number[], at: number) => due.findLast((d) => d <= at && at - d <= LATE);

/** Outcomes by due time. A success wins over other records of the same run. */
function byDue(runs: readonly Run[]): Map<number, Run> {
  const found = new Map<number, Run>();
  for (const run of runs) if (found.get(run.due)?.outcome !== "ok") found.set(run.due, run);
  return found;
}

function readSchedules(state: RunsState, at: number, entries: readonly ScheduleEntry[]): RunsState {
  const schedules: Record<string, KnownSchedule> = {}, jobs: Record<string, JobState> = {};
  for (const { cron, modifiedAt } of entries) {
    const known = state.schedules?.[cron], job = state.jobs[cron];
    if (job) jobs[cron] = job;
    if (known?.modifiedAt === modifiedAt) { schedules[cron] = known; continue; }
    const parsed = parseCron(cron);
    schedules[cron] = { seenAt: known?.seenAt ?? at, modifiedAt, limit: parsed && !moreOftenThanHourly(parsed, at) ? 1 : 2, readable: !!parsed };
    if (job?.recent.length && parsed && !known?.readable) {
      // These were stored by the minute they ran. By due time from now on, or one run would count twice.
      const due = dueTimes(parsed, job.recent[0]!.due - LATE - 1, at, Infinity);
      jobs[cron] = { recent: [...byDue(job.recent.map((run) => ({ ...run, due: dueOf(due, run.due) ?? run.due }))).values()] };
    }
  }
  return { ...state, readAt: at, schedules, jobs };
}

function judgeJob(cron: string, known: KnownSchedule, job: JobState, at: number, readAt: number | null, since: number,
    records: Records): { known: KnownSchedule; job: JobState } {
  const rows = records.rows.filter((r) => r.cron === cron && r.at >= records.from &&
    // A schedule first seen after its last change may have existed before, and been removed for failing.
    (known.seenAt < known.modifiedAt || r.at >= known.modifiedAt));
  const parsed = known.readable ? parseCron(cron) : undefined;
  // From before the first record, so a late run still finds its due time.
  const due = parsed ? dueTimes(parsed, records.from - LATE - 1, at, Infinity) : [];
  // Only a run since the last change counts: an older one may still be among the records after a change.
  if (known.readable && (!parsed || rows.some((r) => r.at >= known.modifiedAt && dueOf(due, r.at) === undefined))) {
    // Outcomes found with due times that proved wrong go too. The records at hand are read again by their own minute.
    return judgeJob(cron, { ...known, readable: false, limit: 2 }, { recent: [] }, at, readAt, since, records);
  }
  const seen = byDue(rows.flatMap((r): Run[] => {
    const time = parsed ? dueOf(due, r.at) : minuteOf(r.at);
    return time === undefined ? [] : [r.status === "success" ? { due: time, outcome: "ok" } : { due: time, outcome: "failed", status: r.status }];
  }));
  const canary = new Set(records.canary.map(minuteOf));
  const missed = (d: number) => at - d >= LATE && d - known.seenAt > SPREAD && d - known.modifiedAt > SPREAD &&
    readAt !== null && readAt >= d && Array.from({ length: CANARY + 1 }, (_, i) => d + i * MINUTE).every((m) => canary.has(m));

  const runs = byDue(job.recent.filter((run) => run.due > since));
  for (const d of parsed ? due : [...seen.keys()].sort((a, b) => a - b)) {
    if (d <= since || d < records.from) continue;
    const old = runs.get(d);
    // What was seen once stays seen, also when a later answer leaves it out.
    const run: Run | undefined = old?.outcome === "ok" ? old : seen.get(d) ?? old ?? (missed(d) ? { due: d, outcome: "missed" } : undefined);
    if (run) runs.set(d, run);
    // Its record may still come, and could change what later runs mean.
    else if (at - d < LATE) break;
  }
  return { known, job: { recent: [...runs.values()].sort((a, b) => a.due - b.due).slice(-KEEP) } };
}

/** `active`: keys of the symptoms that a removed schedule must clear. Never changes the given state. */
export function judgeJobs(state: RunsState, at: number, payload: RunsPayload, settings: Settings, worker: string,
    active: readonly string[]): { state: RunsState; signals: Symptom[] } {
  const { records, since } = payload;
  const signals: Symptom[] = [];
  const signal = (check: "scheduled_job" | "schedule_removed", key: string, on: boolean, evidence: JobEvidence | ScheduleEvidence) => {
    const rule = settings.checks[check];
    if (rule?.enabled) signals.push({ key, check, source: "runs", active: on, severity: rule.severity, at, evidence });
  };

  let next = state;
  if (payload.schedules) {
    next = readSchedules(state, at, payload.schedules);
    if (state.schedules) {
      const before = Object.keys(state.schedules), after = Object.keys(next.schedules!);
      const removed = before.filter((cron) => !after.includes(cron)), added = after.filter((cron) => !before.includes(cron));
      signal("schedule_removed", "schedule_removed", removed.length > 0, { worker, removed, added });
    }
  }
  if (!records) return { state: next, signals };
  next = { ...next, through: at };
  if (!next.schedules) return { state: next, signals };

  const schedules: Record<string, KnownSchedule> = {}, jobs: Record<string, JobState> = {};
  for (const [cron, schedule] of Object.entries(next.schedules)) {
    const { known, job } = judgeJob(cron, schedule, next.jobs[cron] ?? { recent: [] }, at, next.readAt, since, records);
    schedules[cron] = known;
    jobs[cron] = job;
    const last = job.recent.at(-1);
    if (!last) continue;
    const streak = job.recent.slice(job.recent.findLastIndex((run) => run.outcome === "ok") + 1);
    const limit = settings.checks.scheduled_job?.failures ?? known.limit;
    // Between the two, the job neither starts nor stops failing.
    if (streak.length && streak.length < limit) continue;
    const failed = streak.filter((run) => run.outcome === "failed"), status = failed.at(-1)?.status;
    signal("scheduled_job", `scheduled_job:${cron}`, streak.length > 0, { worker, cron, failed: failed.length,
      missed: streak.length - failed.length, due: last.due, ...(status === undefined ? {} : { status }) });
  }
  for (const key of active) {
    const cron = key.startsWith("scheduled_job:") ? key.slice("scheduled_job:".length) : undefined;
    if (cron === undefined || schedules[cron]) continue;
    signal("scheduled_job", key, false, { worker, cron, failed: 0, missed: 0, due: state.jobs[cron]?.recent.at(-1)?.due ?? at });
  }
  return { state: { ...next, schedules, jobs }, signals };
}
