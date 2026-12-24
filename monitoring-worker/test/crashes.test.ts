import { describe, expect, it } from "vitest";
import type { Checks, CrashMinute, RunsPayload, Settings } from "../../src/monitoring/types.js";
import { judgeCrashes } from "../src/crashes.js";

const MINUTE = 60_000, WORKER = "mail-engine";
const at = Date.parse("2027-01-01T10:02:00Z"), end = at - 2 * MINUTE;
const rule = { enabled: true, severity: "major" as const, window_minutes: 15, min_ratio: 0.05, min_errors: 3 };
const settings = (checks: Checks = { worker_crash: rule }): Settings => ({ diagnostics: {}, incident: { recovery_minutes: 30 }, checks });

/** The minute that ended `ago` minutes before the newest settled one; 0 is the newest. Exact unless overridden. */
const minute = (ago: number, runs: number, crashes = 0, extra: Partial<CrashMinute> = {}): CrashMinute =>
  ({ minute: end - (ago + 1) * MINUTE, runs, crashes, interval: 1, variance: { runs: 0, crashes: 0 }, ...extra });
/** The whole lookback, `runs` a minute, crashing as `crashes` says by how many minutes ago. */
const lookback = (runs: number, crashes: Record<number, number> = {}) =>
  Array.from({ length: 15 }, (_, ago) => minute(ago, runs, crashes[ago] ?? 0));

const judge = (minutes: CrashMinute[] | undefined, ongoing = false, using = settings(), since = at - 60 * MINUTE) => {
  const payload: RunsPayload = { since, ...(minutes ? { crashes: { end, minutes } } : {}) };
  return judgeCrashes(at, payload, using, WORKER, ongoing);
};
const symptom = (active: boolean, crashes: number, runs: number, minutes = 15, estimated?: true) => [{
  key: "worker_crash", check: "worker_crash", source: "runs", active, severity: "major", at,
  evidence: { worker: WORKER, crashes, runs, minutes, ...(estimated ? { estimated } : {}) },
}];

describe("worker_crash", () => {
  it("raises at 3 crashes in 60 runs over 15 minutes, all in the last 5", () => {
    expect(judge(lookback(4, { 0: 1, 2: 1, 4: 1 }))).toStrictEqual(symptom(true, 3, 60));
  });

  it("doesn't raise at 2 crashes of 2 runs, nor at 3 of 100", () => {
    expect(judge([minute(0, 2, 2)])).toStrictEqual(symptom(false, 2, 2));
    expect(judge([minute(0, 100, 3)])).toStrictEqual(symptom(false, 3, 100));
  });

  it("doesn't raise when the 3 crashes are older than 5 minutes", () => {
    // Nothing ran in the last 5 minutes, so the answer leaves them out.
    expect(judge([minute(5, 4, 1), minute(6, 4, 1), minute(7, 4, 1)])).toStrictEqual(symptom(false, 3, 12));
  });

  it("doesn't raise when the last 5 minutes are under the limit, though the newest crashed", () => {
    expect(judge([minute(0, 4, 1), minute(5, 4, 1), minute(6, 4, 1), minute(7, 4, 1)])).toStrictEqual(symptom(false, 4, 16));
  });

  it("doesn't raise while the newest minute is clean, however many crashed just before", () => {
    expect(judge(lookback(4, { 1: 2, 2: 2 }))).toStrictEqual(symptom(false, 4, 60));
  });

  it("minutes with thousands of runs and 0 crashes raise nothing", () => {
    expect(judge(lookback(5000))).toStrictEqual(symptom(false, 0, 75_000));
  });

  it("looks only at the window's minutes, whatever else the answer holds", () => {
    expect(judge([minute(15, 10, 10), minute(-1, 10, 10), minute(0, 100)])).toStrictEqual(symptom(false, 0, 100));
  });

  it("a shorter window is also the last minutes", () => {
    const short = settings({ worker_crash: { ...rule, window_minutes: 3 } });
    expect(judge(lookback(4, { 0: 3, 3: 4 }), false, short)).toStrictEqual(symptom(true, 3, 12, 3));
  });

  it("stays on while the crashes go on, also with a clean newest minute", () => {
    expect(judge(lookback(4, { 1: 2, 2: 1 }), true)).toStrictEqual(symptom(true, 3, 60));
  });

  it("clears once the last 5 minutes are under half the limit", () => {
    // 1 of 50 is 2%, under 2.5%, while the 15 minutes are still far over.
    expect(judge(lookback(10, { 0: 1, 6: 8, 7: 8 }), true)).toStrictEqual(symptom(false, 1, 50, 5));
  });

  it("clears once the 15 minutes are under 80% of the limit, though the last 5 are still over half of it", () => {
    // The last 5 minutes: 2 of 50 is 4%, over 2.5%. The 15 minutes: 5 of 150 is 3.3%, under 4% though not under 3 crashes.
    expect(judge(lookback(10, { 0: 1, 2: 1, 7: 1, 8: 1, 9: 1 }), true)).toStrictEqual(symptom(false, 2, 50, 5));
  });

  it("keeps an ongoing alert without a verdict on an exact count of 0 while crashes may have gone unseen", () => {
    // Sampled, but the ranges have no width: neither "over half the limit" nor, with 27 possibly unseen, "clean".
    const exact = [minute(0, 40, 0, { interval: 10 })];
    expect(judge(exact, true)).toEqual([]);
  });

  it("clears when the 15 minutes hold no runs at all", () => {
    expect(judge([])).toStrictEqual(symptom(false, 0, 0));
    expect(judge([], true)).toStrictEqual(symptom(false, 0, 0, 5));
  });

  it("crashes absent (the query failed): no symptom", () => {
    expect(judge(undefined)).toEqual([]);
    expect(judge(undefined, true)).toEqual([]);
  });

  it("no symptom when the check is disabled or absent", () => {
    const minutes = lookback(4, { 0: 3 });
    expect(judge(minutes, false, settings({}))).toEqual([]);
    expect(judge(minutes, true, settings({ worker_crash: { ...rule, enabled: false } }))).toEqual([]);
  });

  it("a sampled count whose range straddles the limit decides nothing", () => {
    // 6 of 100 is over 5%, but the crashes may be 1 or 11.
    const sampled = [minute(0, 100, 6, { interval: 2, variance: { runs: 100, crashes: 6 } })];
    expect(judge(sampled)).toEqual([]);
    expect(judge(sampled, true)).toEqual([]);
  });

  it("marks evidence from sampled minutes as estimated", () => {
    const sampled = [minute(0, 100, 60, { interval: 10, variance: { runs: 900, crashes: 40 } })];
    expect(judge(sampled)).toStrictEqual(symptom(true, 60, 100, 15, true));
  });

  it("a sampled minute without a seen crash doesn't clear while enough may have gone unseen", () => {
    // One record stands for 10 runs, so 27 crashes may be among these 40.
    const unseen = [minute(0, 40, 0, { interval: 10, variance: { runs: 360, crashes: 0 } })];
    expect(judge(unseen)).toEqual([]);
    expect(judge(unseen, true)).toEqual([]);
  });

  describe("since the activation or restore", () => {
    const start = end - 15 * MINUTE;
    const crashing = lookback(4, { 0: 1, 2: 1, 4: 1 });

    it("raises on a window that starts exactly there", () => {
      expect(judge(crashing, false, settings(), start)).toStrictEqual(symptom(true, 3, 60));
    });

    it("raises nothing on a window that starts before it", () => {
      expect(judge(crashing, false, settings(), start + 1)).toEqual([]);
      expect(judge(crashing, true, settings(), start + 1)).toEqual([]);
    });

    it("still clears on a clean newest minute before the window is complete", () => {
      const minutes = lookback(4, { 1: 3 });
      expect(judge(minutes, false, settings(), end - MINUTE)).toStrictEqual(symptom(false, 0, 4, 1));
      expect(judge(minutes, true, settings(), end - MINUTE)).toStrictEqual(symptom(false, 0, 4, 1));
      // The newest minute itself began before it.
      expect(judge(minutes, false, settings(), end - MINUTE + 1)).toEqual([]);
    });

    it("doesn't clear early while crashes may have gone unseen", () => {
      const unseen = [minute(0, 40, 0, { interval: 10, variance: { runs: 360, crashes: 0 } })];
      expect(judge(unseen, false, settings(), end - MINUTE)).toEqual([]);
    });

    it("leaves crashes from before it behind once the full window has passed", () => {
      // 15 minutes on from the restore: everything that crashed is older than the window.
      const before = [minute(15, 10, 10), minute(16, 10, 10), minute(0, 100, 1)];
      expect(judge(before, false, settings(), start)).toStrictEqual(symptom(false, 1, 100));
    });
  });
});
