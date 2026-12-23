import type { CrashMinute, RunsPayload } from "../../src/monitoring/types.js";
import { LATEST, partialFailure, type Tally } from "./edge.js";
import type { Symptom } from "./signals.js";
import type { Settings } from "./types.js";

// Judges a Worker's crashes by the rule that server errors use: the share of its runs that crashed.

const MINUTE = 60_000;

export interface CrashEvidence { worker: string; crashes: number; runs: number; minutes: number; estimated?: true }

/** The `length` minutes before `end`. A minute the answer leaves out had no runs. */
function tally(answered: readonly CrashMinute[], end: number, length: number): Tally {
  const t: Tally = { failed: 0, rest: 0, app4xx: 0, spread: { failed: 0, rest: 0, app4xx: 0 }, unseen: 0 };
  for (const m of answered) {
    if (m.minute < end - length * MINUTE || m.minute >= end) continue;
    t.failed += m.crashes;
    t.rest += m.runs - m.crashes;
    t.spread.failed += m.variance.crashes;
    // The variance of all runs, a little wider than that of the others alone: the cautious side.
    t.spread.rest += m.variance.runs;
    t.unseen = Math.max(t.unseen, 3 * (m.interval - 1));
  }
  return t;
}

/** `ongoing`: the symptom was active before this minute. */
export function judgeCrashes(at: number, payload: RunsPayload, settings: Settings, worker: string, ongoing: boolean): Symptom[] {
  const rule = settings.checks.worker_crash;
  // Without an answer nothing is known. An answer without runs is known: nothing crashed.
  if (!rule?.enabled || !payload.crashes) return [];
  const { end, minutes } = payload.crashes;
  const window = rule.window_minutes, last = Math.min(LATEST, window);
  const lookback = tally(minutes, end, window), latest = tally(minutes, end, last), newest = tally(minutes, end, 1);
  const limits = { errors: rule.min_errors, ratio: rule.min_ratio };
  const signal = (active: boolean, shown: Tally, length: number): Symptom[] => [{ key: "worker_crash", check: "worker_crash",
    source: "runs", active, severity: rule.severity, at,
    evidence: { worker, crashes: shown.failed, runs: shown.failed + shown.rest, minutes: length,
      // Only sampled minutes leave anything unseen.
      ...(shown.unseen ? { estimated: true as const } : {}) } }];

  // As for server errors: only minutes since the activation or restore can raise, and until the lookback holds nothing
  // else, one clean minute is enough to clear. With the newest minute as all there is, "off" without a crash means clean.
  if (end - window * MINUTE < payload.since) {
    const clean = end - MINUTE >= payload.since && !newest.failed &&
      partialFailure({ lookback: newest, latest: newest, newest }, limits, false) === "off";
    return clean ? signal(false, newest, 1) : [];
  }
  const verdict = partialFailure({ lookback, latest, newest }, limits, ongoing);
  if (!verdict) return [];
  // A symptom that ends shows the minutes that ended it.
  return verdict === "off" && ongoing ? signal(false, latest, last) : signal(verdict === "on", lookback, window);
}
