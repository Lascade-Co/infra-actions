import { describe, expect, it } from "vitest";
import type { Checks, RunRecord, RunsPayload, Settings } from "../../src/monitoring/types.js";
import { dueTimes, parseCron } from "../src/cron.js";
import { carryRuns, emptyRuns, judgeJobs, restoreRuns, type JobEvidence, type RunsState } from "../src/runs.js";

const MINUTE = 60_000, WORKER = "mail-engine", FIVE = "*/5 * * * *", HOURLY = "0 * * * *";
/** "10:05" and "10:05:48" are on the first day, "02T10:05" on the second. */
const time = (clock: string) => Date.parse(`2027-01-${clock.includes("T") ? "" : "01T"}${clock}Z`);
const clock = (at: number) => new Date(at).toISOString().slice(8, 16).replace("01T", "");
const settings = (checks: Checks = {}): Settings => ({ diagnostics: {}, incident: { recovery_minutes: 30 },
  checks: { scheduled_job: { enabled: true, severity: "major" }, schedule_removed: { enabled: true, severity: "minor" }, ...checks } });

function freeze<T>(value: T): T {
  if (value && typeof value === "object") Object.values(Object.freeze(value)).forEach(freeze);
  return value;
}
/** Every call gets a frozen state that has been through storage. */
function judge(state: RunsState, at: number, payload: RunsPayload, active: Iterable<string> = [], checks?: Checks) {
  const result = judgeJobs(freeze(JSON.parse(JSON.stringify(state)) as RunsState), at, freeze(payload), settings(checks), WORKER, [...active]);
  expect(JSON.parse(JSON.stringify(result.state))).toEqual(result.state);
  return result;
}

interface Script {
  /** What a due run did, by its due time: a status, or null for a run that never started. Others succeed. */
  runs?: Record<string, string | null>;
  /** Runs at other times, by their own time. */
  extra?: Record<string, string>;
  /** Minutes until a run's record can be read, by the run's due time. */
  late?: Record<string, number>;
  start?: string;
  end?: string;
  since?: string;
  modified?: (at: number) => string | undefined;
  /** False: the schedules can't be read at that minute. */
  schedules?: (at: number) => boolean;
  /** False: the query failed at that minute. */
  records?: (at: number) => boolean;
  canary?: (minute: number) => boolean;
  /** Cloudflare's data for that minute, ours included, can't be read yet at `at`. */
  hidden?: (minute: number, at: number) => boolean;
  checks?: Checks;
  state?: RunsState;
  active?: string[];
}

/** One payload per minute, as the collector makes them. Gives what was raised and cleared, and when. */
function play(cron: string, script: Script) {
  const { runs = {}, extra = {}, late = {} } = script;
  const start = time(script.start ?? "09:00"), end = time(script.end ?? "10:59"), since = time(script.since ?? "08:55");
  const parsed = parseCron(cron);
  const all: (RunRecord & { shown: number })[] = [];
  for (const due of parsed ? dueTimes(parsed, start - 60 * MINUTE, end) : []) {
    const status = runs[clock(due)] === undefined ? "success" : runs[clock(due)]!;
    if (status !== null) all.push({ cron, at: due + 48_000, status, shown: due + 48_000 + (late[clock(due)] ?? 3) * MINUTE });
  }
  for (const [at, status] of Object.entries(extra)) all.push({ cron, at: time(at), status, shown: time(at) + 3 * MINUTE });
  let state = script.state ?? emptyRuns();
  const active = new Set(script.active), log: string[] = [], evidence: JobEvidence[] = [];
  for (let at = start; at <= end; at += MINUTE) {
    const from = Math.max(since, Math.min(at, state.through ?? at) - 30 * MINUTE, at - 360 * MINUTE);
    const payload: RunsPayload = { since };
    if (script.records?.(at) ?? true) payload.records = { from,
      rows: all.filter((r) => r.at >= from && r.shown <= at && !script.hidden?.(r.at, at)).map(({ shown: _, ...row }) => row),
      canary: Array.from({ length: Math.ceil((at - from) / MINUTE) }, (_, i) => Math.floor(from / MINUTE + i) * MINUTE)
        .filter((m) => m <= at - 3 * MINUTE && (script.canary?.(m) ?? true) && !script.hidden?.(m, at)) };
    if ((state.readAt === null || at - state.readAt >= 10 * MINUTE) && (script.schedules?.(at) ?? true)) {
      payload.schedules = [{ cron, modifiedAt: time(script.modified?.(at) ?? "00:00") }];
    }
    const result = judge(state, at, payload, active, script.checks);
    state = result.state;
    for (const signal of result.signals) {
      expect(signal).toMatchObject({ at, source: "runs" });
      if (signal.check !== "scheduled_job" || active.has(signal.key) === signal.active) continue;
      expect(signal).toMatchObject({ key: `scheduled_job:${cron}`, severity: "major" });
      if (signal.active) active.add(signal.key); else active.delete(signal.key);
      log.push(`${clock(at)} ${signal.active ? "raised" : "cleared"}`);
      evidence.push(signal.evidence as JobEvidence);
    }
  }
  return { log, evidence, state };
}
const FAILED = "scriptThrewException";
/** Every due run from `from` on never started. */
const nothingFrom = (cron: string, from: string) =>
  Object.fromEntries(dueTimes(parseCron(cron)!, time(from) - 1, time("23:59")).map((due) => [clock(due), null]));

it("raises a five-minute job on its second failure in a row, not its first", () => {
  const { log, evidence } = play(FIVE, { runs: { "10:05": FAILED, "10:10": "exceededCpu" }, end: "10:16" });
  expect(log).toEqual(["10:14 raised"]);
  expect(evidence).toEqual([{ worker: WORKER, cron: FIVE, failed: 2, missed: 0, due: time("10:10"), status: "exceededCpu" }]);
});

it("raises an hourly job on its first failure", () => {
  expect(play(HOURLY, { runs: { "10:00": FAILED } }).log).toEqual(["10:04 raised"]);
});

it("clears on the next success", () => {
  const { log, evidence } = play(FIVE, { runs: { "10:05": FAILED, "10:10": FAILED } });
  expect(log).toEqual(["10:14 raised", "10:19 cleared"]);
  expect(evidence[1]).toEqual({ worker: WORKER, cron: FIVE, failed: 0, missed: 0, due: time("10:15") });
});

it("gives fresh evidence on every call while the job keeps failing", () => {
  const { state } = play(HOURLY, { runs: { "10:00": FAILED }, end: "10:20" });
  const at = time("10:21");
  expect(judge(state, at, { since: time("08:55"), records: { from: time("09:51"), rows: [], canary: [] } }).signals)
    .toMatchObject([{ key: `scheduled_job:${HOURLY}`, active: true, at, evidence: { failed: 1, due: time("10:00"), status: FAILED } }]);
});

it("a success between two failures starts the count again", () => {
  expect(play(FIVE, { runs: { "10:05": FAILED, "10:15": FAILED } }).log).toEqual([]);
});

it("calls a run missed 10 minutes after it was due, not at 9", () => {
  const { log, evidence } = play(HOURLY, { runs: { "10:00": null } });
  expect(log).toEqual(["10:10 raised"]);
  expect(evidence).toEqual([{ worker: WORKER, cron: HOURLY, failed: 0, missed: 1, due: time("10:00") }]);
});

it("one failed and one missed run in a row raise a five-minute job", () => {
  const { log, evidence } = play(FIVE, { runs: { "10:05": FAILED, "10:10": null, "10:15": null } });
  expect(log).toEqual(["10:20 raised", "10:25 cleared"]); // 10:15 has to be decided before the success at 10:20 counts
  expect(evidence[0]).toMatchObject({ failed: 1, missed: 1, due: time("10:10"), status: FAILED });
});

it("a run that shows up after being called missed clears it", () => {
  expect(play(HOURLY, { late: { "10:00": 13 } }).log).toEqual(["10:10 raised", "10:14 cleared"]);
});

it("a run called missed stays missed when later answers can't confirm it", () => {
  const { state } = play(HOURLY, { runs: { "10:00": null }, end: "10:12", canary: (m) => m < time("10:06") });
  expect(state.jobs[HOURLY]!.recent.at(-1)).toEqual({ due: time("10:00"), outcome: "missed" });
  const next = judge(state, time("10:13"), { since: time("08:55"), records: { from: time("09:43"), rows: [], canary: [] } });
  expect(next.signals).toMatchObject([{ active: true, evidence: { missed: 1 } }]);
});

it("a run already seen isn't called missed when a later answer leaves it out", () => {
  const canary = Array.from({ length: 30 }, (_, i) => time("09:41") + i * MINUTE);
  const payload = { since: time("08:55"), records: { from: time("09:41"), rows: [], canary } };
  const next = (runs: Script["runs"]) => judge(play(HOURLY, { runs, end: "10:09" }).state, time("10:11"), payload).signals;
  expect(next({})).toMatchObject([{ active: false, evidence: { due: time("10:00") } }]);
  expect(next({ "10:00": FAILED })).toMatchObject([{ active: true, evidence: { failed: 1, missed: 0 } }]);
});

it("a late run still belongs to its due time once that has left the records", () => {
  const { log, state } = play(HOURLY, { runs: { "10:00": null }, extra: { "10:04:48": "success" } });
  expect(log).toEqual([]);
  expect(state.schedules![HOURLY]!.readable).toBe(true);
});

it("runs at :48 seconds past the minute match their due minute", () => {
  const { state } = play(FIVE, { end: "10:14" });
  expect(state.jobs[FIVE]!.recent.at(-1)).toEqual({ due: time("10:10"), outcome: "ok" });
  expect(state.schedules![FIVE]).toMatchObject({ readable: true, limit: 2 });
});

it("a success wins when one due minute has several records", () => {
  expect(play(HOURLY, { runs: { "10:00": FAILED }, extra: { "10:01:48": "success" } }).log).toEqual(["10:04 raised", "10:05 cleared"]);
  expect(play(HOURLY, { extra: { "10:01:48": FAILED } }).log).toEqual([]);
});

it("settings failures: 1 raises a five-minute job on its first failure", () => {
  const checks = { scheduled_job: { enabled: true, severity: "major" as const, failures: 1 } };
  expect(play(FIVE, { runs: { "10:05": FAILED }, checks }).log).toEqual(["10:09 raised", "10:14 cleared"]);
});

describe("never missed", () => {
  const gone = { runs: nothingFrom(HOURLY, "10:00") };

  it("records absent (the query failed): no symptom raised or cleared", () => {
    expect(play(HOURLY, { ...gone, records: (at) => at < time("10:00") }).log).toEqual([]);
    expect(play(HOURLY, { runs: { "09:00": FAILED }, records: (at) => at < time("10:00") }).log).toEqual(["09:04 raised"]);
    const { state } = play(HOURLY, { runs: { "10:00": FAILED }, end: "10:10" });
    const next = judge(state, time("10:11"), { since: time("08:55") }, [`scheduled_job:${HOURLY}`]);
    expect(next.signals).toEqual([]);
    expect(next.state).toMatchObject({ through: time("10:07"), at: time("10:11") });
  });

  it("rows and canary empty: nothing", () => {
    expect(play(HOURLY, { ...gone, canary: () => false }).log).toEqual([]);
  });

  it("canary missing in the due minute, or in one of the 5 minutes after it: nothing", () => {
    for (let i = 0; i <= 5; i++) expect(play(HOURLY, { ...gone, canary: (m) => m !== time("10:00") + i * MINUTE }).log).toEqual([]);
    for (const m of ["09:59", "10:06"]) expect(play(HOURLY, { ...gone, canary: (x) => x !== time(m) }).log).toEqual(["10:10 raised"]);
  });

  it("due within 15 minutes after modifiedAt, or after the first reading: nothing", () => {
    expect(play(HOURLY, { ...gone, modified: () => "09:45" }).log).toEqual([]);
    expect(play(HOURLY, { ...gone, modified: () => "09:44" }).log).toEqual(["10:10 raised"]);
    expect(play(HOURLY, { ...gone, start: "09:45" }).log).toEqual([]);
    expect(play(HOURLY, { ...gone, start: "09:44" }).log).not.toEqual([]);
  });

  it("schedules last read before the due time: nothing", () => {
    expect(play(HOURLY, { ...gone, schedules: (at) => at < time("10:00") }).log).toEqual([]);
    expect(play(HOURLY, { ...gone, schedules: (at) => at < time("10:00") || at >= time("10:15") }).log).toEqual(["10:15 raised"]);
  });

  it("due before the records start, though the canary goes back further: nothing", () => {
    // One query serves every Worker, so our own runs can be known from before this Worker's records.
    const { state } = play(HOURLY, { end: "09:59" });
    const canary = Array.from({ length: 15 }, (_, i) => time("09:55") + i * MINUTE);
    const next = judge(state, time("10:12"), { since: time("08:55"), schedules: [{ cron: HOURLY, modifiedAt: time("00:00") }],
      records: { from: time("10:03"), rows: [], canary } });
    expect(next.signals.filter((s) => s.active)).toEqual([]);
    expect(next.state.jobs[HOURLY]!.recent.at(-1)).toEqual({ due: time("09:00"), outcome: "ok" });
  });

  it("schedules never read: nothing", () => {
    expect(play(HOURLY, { runs: { "10:00": FAILED }, schedules: () => false }).log).toEqual([]);
  });

  it("due before `since`: nothing, and a failure from before `since` doesn't count", () => {
    expect(play(HOURLY, { ...gone, since: "10:00" }).log).toEqual([]);
    const { state } = play(FIVE, { runs: { "10:05": FAILED }, end: "10:09" });
    expect(state.jobs[FIVE]!.recent.at(-1)!.outcome).toBe("failed");
    const runs = { "10:05": FAILED, "10:10": FAILED };
    expect(play(FIVE, { runs, state, start: "10:10", since: "10:07" }).log).toEqual([]);
    expect(play(FIVE, { runs, state, start: "10:10" }).log).toEqual(["10:14 raised", "10:19 cleared"]);
  });

  it("a schedule the parser can't read: nothing missed, but 2 failed runs raise", () => {
    const odd = "0 9 1 * MON";
    const { log, state } = play(odd, { extra: { "09:10:48": "success", "09:40:48": FAILED, "10:10:48": FAILED, "10:40:48": "success" } });
    expect(log).toEqual(["10:14 raised", "10:44 cleared"]);
    expect(state.schedules![odd]).toMatchObject({ readable: false, limit: 2 });
  });

  it("a run at a time the parser didn't expect turns missed runs off for that job", () => {
    const { log, state } = play(HOURLY, { ...gone, extra: { "09:30:48": "success" } });
    expect(log).toEqual([]);
    expect(state.schedules![HOURLY]).toMatchObject({ readable: false, limit: 2 });
    // Until the schedule changes: the old run is still among the records then, and must not count again.
    const changed = play(HOURLY, { ...gone, extra: { "09:30:48": "success" }, modified: (at) => at < time("09:40") ? "00:00" : "09:35" });
    expect(changed.log).toEqual(["10:10 raised"]);
    expect(changed.state.schedules![HOURLY]).toMatchObject({ readable: true, limit: 1, seenAt: time("09:00") });
  });

  it("a failed run at an unexpected time isn't blamed on the job once its schedule changed", () => {
    const { log, state } = play(HOURLY, { extra: { "10:30:48": FAILED }, modified: (at) => at < time("10:40") ? "00:00" : "10:35" });
    expect(log).toEqual([]);
    expect(state.schedules![HOURLY]).toMatchObject({ readable: true, limit: 1 });
  });

  it("a success at an unexpected time still settles the failure before it once the schedule changed", () => {
    expect(play(HOURLY, { runs: { "10:00": FAILED }, extra: { "10:25:48": "success" }, modified: (at) => at < time("10:40") ? "00:00" : "10:35" }).log)
      .toEqual(["10:04 raised", "10:29 cleared"]);
    // The run at 02:30 has already turned the due times off, so one failure raises nothing.
    const { log, state } = play("0 3 * * *", { start: "02:00", since: "01:55", end: "16:30", runs: { "03:00": FAILED },
      extra: { "02:30:48": "success", "15:00:48": "success" }, modified: (at) => at < time("16:00") ? "00:00" : "16:00" });
    expect(log).toEqual([]);
    expect(state.schedules!["0 3 * * *"]).toMatchObject({ readable: true, limit: 1 });
  });

  it("missed runs already counted are taken back when the due times prove wrong", () => {
    const { log, state } = play(HOURLY, { ...gone, extra: { "10:12:48": FAILED } });
    expect(log).toEqual(["10:10 raised"]);
    expect(state.jobs[HOURLY]!.recent).toEqual([{ due: time("10:12"), outcome: "failed", status: FAILED }]);
  });

  it("one failed run isn't counted twice when due times stop or start being used", () => {
    // Due 10:05, started 10:06:10. Then a run nobody expected.
    const cron = "5,35 * * * *", runs = { "10:05": null }, extra = { "10:06:10": FAILED, "10:20:48": "success" };
    expect(play(cron, { runs, extra, end: "10:22" }).state.jobs[cron]!.recent.at(-1)!.due).toBe(time("10:05"));
    const stopped = play(cron, { runs, extra, end: "10:30" }).state.jobs[cron]!.recent;
    expect(stopped.map((r) => clock(r.due)).slice(-2)).toEqual(["10:06", "10:20"]);
    const started = play(cron, { runs: { ...runs, "10:35": "success" }, extra: { "09:50:48": "success", "10:06:10": FAILED },
      modified: (at) => at < time("10:20") ? "00:00" : "10:15", end: "10:30" });
    expect(started.log).toEqual([]);
    expect(started.state.jobs[cron]!.recent.filter((r) => r.outcome === "failed").map((r) => clock(r.due))).toEqual(["10:05"]);
  });
});

describe("data that comes late", () => {
  const DAILY = "0 3 * * *", night = { start: "02:00", since: "01:55", end: "04:30" };
  const outage = (minute: number, at: number) => minute >= time("02:50") && minute < time("03:47") && at < time("03:50");

  it("a run that failed while Cloudflare's data was an hour late is still raised", () => {
    expect(play(DAILY, { ...night, runs: { "03:00": FAILED }, hidden: outage }).log).toEqual(["03:50 raised"]);
  });

  it("so is one that never started", () => {
    expect(play(DAILY, { ...night, runs: { "03:00": null }, hidden: outage }).log).toEqual(["03:50 raised"]);
  });

  it("a run that never started is raised though the schedules were read later than the records", () => {
    const out = (at: number) => at < time("02:50") || at >= time("04:00");
    const { log } = play(DAILY, { ...night, runs: { "03:00": null }, records: out, schedules: (at) => out(at) && at !== time("04:00") });
    expect(log).toEqual(["04:01 raised"]);
    // Also when that takes longer than the usual look back.
    const { log: longer } = play(DAILY, { ...night, runs: { "03:00": null }, records: out, end: "05:30",
      schedules: (at) => at < time("02:50") || at >= time("05:00") });
    expect(longer).toEqual(["05:00 raised"]);
  });

  it("a failure is found though the schedules were first read an hour later", () => {
    expect(play(DAILY, { ...night, runs: { "03:00": FAILED }, schedules: (at) => at >= time("04:00") }).log).toEqual(["04:00 raised"]);
  });

  it("`through` follows our own newest run, and never goes back", () => {
    const since = time("08:55"), from = time("09:30"), known = { ...emptyRuns(), schedules: {} };
    const through = (state: RunsState, canary: number[]) => judge(state, time("10:00"), { since, records: { from, rows: [], canary } }).state.through;
    expect(through(known, [])).toBe(from);
    expect(through(known, [time("09:57"), time("09:56")])).toBe(time("09:57"));
    expect(through({ ...known, through: time("09:50") }, [])).toBe(time("09:50"));
    expect(through({ ...known, through: time("09:50") }, [time("09:40")])).toBe(time("09:50"));
    expect(through(emptyRuns(), [time("09:57")])).toBe(from);
  });

  it("a job whose records proved late waits 25 minutes, until its schedule changes", () => {
    const daily = "0 10 * * *", late = { "10:00": 15, "02T10:00": 15 }, runs = { "03T10:00": null };
    const { log, state } = play(daily, { late, runs, end: "03T10:40" });
    expect(log).toEqual(["10:10 raised", "10:16 cleared", "03T10:25 raised"]);
    expect(state.schedules![daily]!.late).toBe(true);
    const changed = play(daily, { late, runs, end: "03T10:40", modified: (at) => at < time("02T12:00") ? "00:00" : "02T11:00" });
    expect(changed.log).toEqual(["10:10 raised", "10:16 cleared", "03T10:10 raised"]);
  });

  it("a late record proves it whatever its status", () => {
    const { log, state } = play(HOURLY, { runs: { "10:00": FAILED }, late: { "10:00": 13 } });
    expect(log).toEqual(["10:10 raised"]);
    expect(state.schedules![HOURLY]!.late).toBe(true);
  });

  it("while a late job's run is awaited, later failures wait for it but a later success counts", () => {
    // The first late record, at 09:20, is what makes the job wait.
    const late = { "09:20": 13, "10:05": 18 };
    expect(play(FIVE, { late, runs: { "10:00": FAILED, "10:10": FAILED } }).log).toEqual([]);
    expect(play(FIVE, { late: { "09:20": 13 }, runs: { "10:00": FAILED, "10:05": FAILED, "10:10": null } }).log)
      .toEqual(["10:09 raised", "10:20 cleared"]);
    // Failures after that success are in a row whatever the awaited run did.
    expect(play(FIVE, { late: { "09:20": 13 }, runs: { "10:00": null, "10:10": FAILED, "10:15": FAILED }, end: "10:22" }).log).toEqual(["10:19 raised"]);
  });
});

describe("two schedules on one Worker, due in the same minute", () => {
  const since = time("08:55"), at = time("10:12");
  const schedules = { [HOURLY]: { seenAt: since, modifiedAt: 0, limit: 1 as const, readable: true }, [FIVE]: { seenAt: since, modifiedAt: 0, limit: 2 as const, readable: true } };
  const state = { ...emptyRuns(), readAt: time("10:10"), schedules };
  const canary = Array.from({ length: 30 }, (_, i) => time("09:40") + i * MINUTE);
  const of = (runs: [string, string, string][]) => Object.fromEntries(judge(state, at, { since, records: { from: time("09:52"), canary,
    rows: runs.map(([cron, due, status]) => ({ cron, at: time(due) + 48_000, status })) } }).signals.map((s) => [s.key.slice("scheduled_job:".length), s.active]));

  it("only the five-minute job fails", () => {
    expect(of([[FIVE, "09:55", FAILED], [FIVE, "10:00", FAILED], [HOURLY, "10:00", "success"]])).toEqual({ [FIVE]: true, [HOURLY]: false });
  });
  it("only the hourly job fails", () => {
    expect(of([[FIVE, "09:55", "success"], [FIVE, "10:00", "success"], [HOURLY, "10:00", FAILED]])).toEqual({ [FIVE]: false, [HOURLY]: true });
  });
  it("only the hourly job never starts", () => {
    expect(of([[FIVE, "09:55", "success"], [FIVE, "10:00", "success"]])).toEqual({ [FIVE]: false, [HOURLY]: true });
  });
});

describe("schedules", () => {
  const since = time("08:55");
  const entry = (cron: string, modifiedAt = 0) => ({ cron, modifiedAt });
  const records = { from: time("10:00"), rows: [], canary: [] };

  it("a removed schedule raises schedule_removed with { removed, added } and clears its failing job", () => {
    const { state } = play(HOURLY, { runs: { "10:00": FAILED }, end: "10:09" });
    const { state: next, signals } = judge(state, time("10:10"), { since, records, schedules: [entry("0 4 * * *")] }, [`scheduled_job:${HOURLY}`]);
    expect(signals).toEqual([
      { key: `schedule_removed:${HOURLY}`, check: "schedule_removed", source: "runs", active: true, severity: "minor", at: time("10:10"),
        evidence: { worker: WORKER, removed: [HOURLY], added: ["0 4 * * *"] } },
      { key: `scheduled_job:${HOURLY}`, check: "scheduled_job", source: "runs", active: false, severity: "major", at: time("10:10"),
        evidence: { worker: WORKER, cron: HOURLY, failed: 0, missed: 0, due: time("10:00") } },
    ]);
    expect(Object.keys(next.schedules!)).toEqual(["0 4 * * *"]);
    expect(next.jobs[HOURLY]).toBeUndefined();
  });

  it("the next reading clears schedule_removed", () => {
    let { state } = judge(emptyRuns(), time("10:00"), { since, schedules: [entry(HOURLY), entry(FIVE)] });
    ({ state } = judge(state, time("10:10"), { since, schedules: [entry(FIVE)] }));
    expect(judge(state, time("10:11"), { since }).signals).toEqual([]);
    expect(judge(state, time("10:20"), { since, schedules: [entry(FIVE)] }, [`schedule_removed:${HOURLY}`]).signals)
      .toMatchObject([{ key: `schedule_removed:${HOURLY}`, active: false, evidence: { removed: [HOURLY], added: [] } }]);
    // Nothing to clear: nothing to say.
    expect(judge(state, time("10:20"), { since, schedules: [entry(FIVE)] }).signals).toEqual([]);
  });

  it("each removed schedule is a symptom of its own, and one that is back just clears", () => {
    let { state } = judge(emptyRuns(), time("10:00"), { since, schedules: [entry(HOURLY), entry(FIVE), entry("0 3 * * *")] });
    const first = judge(state, time("10:10"), { since, schedules: [entry("0 3 * * *"), entry("0 4 * * *")] });
    expect(first.signals.map(({ key, active, evidence }) => ({ key, active, evidence }))).toEqual([HOURLY, FIVE].map((cron) => (
      { key: `schedule_removed:${cron}`, active: true, evidence: { worker: WORKER, removed: [cron], added: ["0 4 * * *"] } })));
    ({ state } = first);
    const second = judge(state, time("10:20"), { since, schedules: [entry(HOURLY), entry("0 4 * * *")] }, first.signals.map((s) => s.key));
    expect(second.signals.map((s) => [s.key, s.active])).toEqual([
      ["schedule_removed:0 3 * * *", true], [`schedule_removed:${HOURLY}`, false], [`schedule_removed:${FIVE}`, false]]);
  });

  it("the first reading ever reports nothing removed; after carryRuns a removal is still noticed", () => {
    const first = judge(emptyRuns(), time("10:00"), { since, schedules: [entry(HOURLY)] });
    expect(first.signals).toEqual([]);
    const played = play(HOURLY, { runs: { "10:00": FAILED }, end: "10:09" }).state;
    const kept = carryRuns(played, since, time("10:09"));
    expect(kept).toEqual({ at: null, through: null, readAt: null, schedules: played.schedules, jobs: {}, starts: { [HOURLY]: time("10:00") } });
    expect(judge(kept, time("10:10"), { since, schedules: [] }).signals).toMatchObject([{ key: `schedule_removed:${HOURLY}`, active: true, evidence: { removed: [HOURLY], added: [] } }]);
  });

  it("new settings judge each job from its last outcome, or from where the old ones started, at most 30 minutes back", () => {
    const old = play(HOURLY, { runs: { "10:00": null }, end: "10:11" }).state, other = old.schedules![HOURLY]!;
    const both = { ...old, schedules: { ...old.schedules, [FIVE]: other } };
    expect(old.jobs[HOURLY]!.recent.at(-1)).toMatchObject({ due: time("10:00"), outcome: "missed" });
    expect(carryRuns(both, time("09:50"), time("10:12")).starts).toEqual({ [HOURLY]: time("10:00"), [FIVE]: time("09:50") });
    expect(carryRuns(both, time("08:55"), time("10:12")).starts).toEqual({ [HOURLY]: time("10:00"), [FIVE]: time("09:42") });
    // Again within the 30 minutes, before anything was judged.
    const again = carryRuns(carryRuns(both, time("09:50"), time("10:12")), time("10:12"), time("10:14"));
    expect(again.starts).toEqual({ [HOURLY]: time("10:00"), [FIVE]: time("09:50") });
    // Restored settings still hold outcomes from before they were paused. What came between was decided by others.
    expect(carryRuns(restoreRuns(both), time("10:05"), time("10:12")).starts).toEqual({ [HOURLY]: time("10:05"), [FIVE]: time("10:05") });
    expect(carryRuns(emptyRuns(), time("09:50"), time("10:12"))).toEqual({ ...emptyRuns(), starts: {} });
  });

  it("a start holds for its own job until its schedule goes; a new schedule is judged from the activation", () => {
    const since = time("10:01"), canary = [time("09:58"), time("09:59"), time("10:00")];
    const known = { seenAt: 0, modifiedAt: 0, limit: 1 as const, readable: true }, NEW = "0 10 * * *";
    const state: RunsState = { ...emptyRuns(), schedules: { [HOURLY]: known }, starts: { [HOURLY]: time("09:57") } };
    const records = { from: time("09:57"), canary, rows: [HOURLY, NEW].map((cron) => ({ cron, at: time("10:00"), status: FAILED })) };
    const first = judge(state, time("10:03"), { since, records, schedules: [entry(HOURLY), entry(NEW)] });
    expect(first.signals.map((s) => [s.key, s.active])).toEqual([[`scheduled_job:${HOURLY}`, true]]);
    expect(first.state.starts).toEqual({ [HOURLY]: time("09:57") });
    expect(judge(first.state, time("10:13"), { since, records, schedules: [entry(NEW)] }).state.starts).toEqual({});
    expect(judge({ ...state, starts: { [HOURLY]: time("10:00") } }, time("10:03"), { since, records }).signals).toEqual([]);
  });

  it("restored settings start anew, with the schedules known to those they replace", () => {
    const old = play(HOURLY, { end: "10:00" }).state, other = { ...old, schedules: { [FIVE]: old.schedules![HOURLY]! } };
    expect(restoreRuns({ ...old, starts: { [HOURLY]: 5 } }, other)).toEqual({ ...old, readAt: null, schedules: other.schedules });
    expect(restoreRuns(old)).toEqual({ ...old, readAt: null });
    expect(restoreRuns(old, emptyRuns()).schedules).toEqual(old.schedules);
  });

  it("a schedule that comes back isn't blamed for failures from before it was removed", () => {
    const rows = [{ cron: HOURLY, at: time("10:00:48"), status: FAILED }];
    let { state } = judge(emptyRuns(), time("10:05"), { since, schedules: [entry(HOURLY)], records: { ...records, rows } });
    ({ state } = judge(state, time("10:10"), { since, schedules: [] }));
    expect(judge(state, time("10:20"), { since, schedules: [entry(HOURLY, time("10:15"))], records: { ...records, rows } },
      [`schedule_removed:${HOURLY}`]).signals).toMatchObject([{ key: `schedule_removed:${HOURLY}`, active: false }]);
  });

  it("a changed modifiedAt keeps the outcomes", () => {
    expect(play(FIVE, { runs: { "10:05": FAILED, "10:10": FAILED }, modified: (at) => at < time("10:10") ? "00:00" : "10:08" }).log)
      .toEqual(["10:14 raised", "10:19 cleared"]);
  });

  it("checks that are off give no symptoms", () => {
    const { state } = play(HOURLY, { runs: { "10:00": FAILED }, end: "10:09" });
    const payload = { since, records, schedules: [entry(FIVE)] };
    for (const checks of [{ scheduled_job: undefined, schedule_removed: undefined },
      { scheduled_job: { enabled: false, severity: "major" as const }, schedule_removed: { enabled: false, severity: "minor" as const } }]) {
      expect(judge(state, time("10:10"), payload, [`scheduled_job:${HOURLY}`], checks).signals).toEqual([]);
    }
  });
});

it("a long outage: every-minute runs are judged once the records are back", () => {
  const { log, state } = play("* * * * *", { records: (at) => at < time("09:30") || at >= time("10:40"), end: "10:50" });
  expect(log).toEqual([]);
  expect(state.schedules!["* * * * *"]!.readable).toBe(true);
});

it("keeps at most 20 outcomes per job", () => {
  const { recent } = play("* * * * *", {}).state.jobs["* * * * *"]!;
  expect(recent).toHaveLength(20);
  expect(recent.at(-1)!.due).toBe(time("10:55"));
  expect(recent.map((r) => r.due)).toEqual(recent.map((r) => r.due).sort((a, b) => a - b));
});
