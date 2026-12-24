import type { RunsPayload, ScheduleEntry } from "../../src/monitoring/types.js";
import { dueTimes, moreOftenThanHourly, parseCron } from "./cron.js";
import type { Symptom } from "./signals.js";
import type { Settings } from "./types.js";

// Judges a Worker's scheduled jobs from Cloudflare's run records. A wrong "missed" is a phone call at night,
// so every doubt leaves a run unknown: it neither raises nor clears anything.

const MINUTE = 60_000;
/** A run may start this long after it was due. After that it is missed. */
const LATE = 10 * MINUTE;
/** The same for a job whose records have proved to come late, probably because it runs long. */
const LATE_RECORDS = 25 * MINUTE;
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
  /** A run called missed turned up later: this job's records come late, so it gets more time. */
  late?: true;
}
export interface RunsState {
  /** When this was last judged. */
  at: number | null;
  /** Up to where the run records are known to be complete enough. The next reading starts 30 minutes before it. */
  through: number | null;
  /** When the schedules were last read. */
  readAt: number | null;
  schedules: Record<string, KnownSchedule> | null;
  jobs: Record<string, JobState>;
  /** By schedule, when these settings took over from others: that job is judged after this time, not from the activation.
   * What the old settings hadn't decided yet, because its record was still to come, is then decided here. */
  starts?: Record<string, number>;
}
export interface JobEvidence { worker: string; cron: string; failed: number; missed: number; due: number; status?: string }
export interface ScheduleEvidence { worker: string; removed: string[]; added: string[] }

export const emptyRuns = (): RunsState => ({ at: null, through: null, readAt: null, schedules: null, jobs: {} });
/** How far before new settings a run may be due that the old ones left undecided. */
const HAND_OVER = 30 * MINUTE;
/** What new settings keep: the known schedules, which are read again at once, and where each job was left. Never the
 * outcomes, so the last one marks what was decided. `began`: when the old settings started to judge; `at`: the switch. */
export function carryRuns(s: RunsState, began: number, at: number): RunsState {
  const starts = Object.fromEntries(Object.keys(s.schedules ?? {}).map((cron) => {
    // After a restore the last outcome may be older than the start: what came between was decided by others.
    const start = s.starts?.[cron] ?? began;
    return [cron, Math.max(s.jobs[cron]?.recent.at(-1)?.due ?? start, start, at - HAND_OVER)];
  }));
  return { ...emptyRuns(), schedules: s.schedules, starts };
}
/** Restored settings judge from the restore. They go on from the schedules known to those they replace, which have already
 * reported what was removed in between. */
export function restoreRuns({ starts: _, ...s }: RunsState, replaced?: RunsState): RunsState {
  return { ...s, readAt: null, schedules: replaced?.schedules ?? s.schedules };
}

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
      // A failure at a time that was never due is dropped: with the lower limit it could page long after it ran.
      // A success stays, or the failure it settled would come back.
      jobs[cron] = { recent: [...byDue(job.recent.flatMap((run) => {
        const time = dueOf(due, run.due) ?? (run.outcome === "ok" ? run.due : undefined);
        return time === undefined ? [] : [{ ...run, due: time }];
      })).values()] };
    }
  }
  // One that is gone loses its start: put back, it is a new schedule.
  const starts = state.starts && { starts: Object.fromEntries(Object.entries(state.starts).filter(([cron]) => schedules[cron])) };
  return { ...state, readAt: at, schedules, jobs, ...starts };
}

/** `unread`: the first due time that only a later reading of the schedules can decide. */
function judgeJob(cron: string, known: KnownSchedule, job: JobState, at: number, readAt: number | null, since: number,
    records: Records): { known: KnownSchedule; job: JobState; unread?: number } {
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
  const late = known.late || job.recent.some((run) => run.outcome === "missed" && seen.has(run.due));
  const wait = late ? LATE_RECORDS : LATE;
  const absent = (d: number) => at - d >= wait && d - known.seenAt > SPREAD && d - known.modifiedAt > SPREAD &&
    Array.from({ length: CANARY + 1 }, (_, i) => d + i * MINUTE).every((m) => canary.has(m));

  const runs = byDue(job.recent.filter((run) => run.due > since));
  let unread: number | undefined, waiting = false;
  for (const d of parsed ? due : [...seen.keys()].sort((a, b) => a - b)) {
    if (d <= since || d < records.from) continue;
    const old = runs.get(d);
    // What was seen once stays seen, also when a later answer leaves it out.
    let run: Run | undefined = old?.outcome === "ok" ? old : seen.get(d) ?? old;
    if (!run && absent(d)) {
      if (readAt !== null && readAt >= d) run = { due: d, outcome: "missed" };
      else unread ??= d;
    }
    if (run) {
      // A failure after a run still awaited may not be in a row with the one before. A success settles it either way.
      if (waiting && !old && run.outcome !== "ok") continue;
      if (run.outcome === "ok") waiting = false;
      runs.set(d, run);
    } else if (at - d < LATE) break; // Its record may still come, and could change what later runs mean.
    else if (at - d < wait) waiting = true;
  }
  return { known: late ? { ...known, late } : known, unread,
    job: { recent: [...runs.values()].sort((x, y) => x.due - y.due).slice(-KEEP) } };
}

/** `active`: keys of the symptoms that a removed schedule, or the next reading of the schedules, must clear. Never changes the given state. */
export function judgeJobs(state: RunsState, at: number, payload: RunsPayload, settings: Settings, worker: string,
    active: readonly string[]): { state: RunsState; signals: Symptom[] } {
  const { records, since } = payload;
  const signals: Symptom[] = [];
  const signal = (check: "scheduled_job" | "schedule_removed", key: string, on: boolean, evidence: JobEvidence | ScheduleEvidence) => {
    const rule = settings.checks[check];
    if (rule?.enabled) signals.push({ key, check, source: "runs", active: on, severity: rule.severity, at, evidence });
  };

  let next: RunsState = { ...state, at };
  if (payload.schedules) {
    next = readSchedules(next, at, payload.schedules);
    if (state.schedules) {
      const before = Object.keys(state.schedules), after = Object.keys(next.schedules!);
      const removed = before.filter((cron) => !after.includes(cron)), added = after.filter((cron) => !before.includes(cron));
      // One symptom each. With one for all, a removal found while the last one was still active would go unannounced.
      for (const cron of removed) signal("schedule_removed", `schedule_removed:${cron}`, true, { worker, removed: [cron], added });
      for (const key of active) {
        const cron = key.startsWith("schedule_removed:") ? key.slice("schedule_removed:".length) : undefined;
        if (cron !== undefined && !removed.includes(cron)) signal("schedule_removed", key, false, { worker, removed: [cron], added: [] });
      }
    }
  }
  if (!records) return { state: next, signals };
  const through = next.through ?? records.from;
  // Without any schedule, nothing in the records could be judged. They are read again once there is one.
  if (!next.schedules) return { state: { ...next, through }, signals };

  const schedules: Record<string, KnownSchedule> = {}, jobs: Record<string, JobState> = {};
  // Cloudflare can answer without its newest data. Our own newest run shows how far it has arrived.
  let arrived = Math.max(through, ...records.canary);
  for (const [cron, schedule] of Object.entries(next.schedules)) {
    const { known, job, unread } = judgeJob(cron, schedule, next.jobs[cron] ?? { recent: [] }, at, next.readAt, next.starts?.[cron] ?? since, records);
    schedules[cron] = known;
    jobs[cron] = job;
    // Its records must still be there once the schedules are read.
    if (unread !== undefined) arrived = Math.max(through, Math.min(arrived, unread));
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
  return { state: { ...next, through: arrived, schedules, jobs }, signals };
}
