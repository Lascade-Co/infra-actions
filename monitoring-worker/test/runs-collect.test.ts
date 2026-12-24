import { describe, expect, it } from "vitest";
import { workerService } from "../../src/monitoring/worker-contract.js";
import { collectRuns, runsTarget, type RunsTarget } from "../src/runs-collect.js";
import { emptyRuns } from "../src/runs.js";
import type { EdgeIssue, GraphQLRequest, QueryGraphQL, Settings } from "../src/types.js";

const min = 60_000, hour = 60 * min;
const at = Date.UTC(2036, 0, 12, 10), time = (m: number, seconds = 0) => at + m * min + seconds * 1000;
const account = "c".repeat(32), OWN = "monitoring-worker", FIVE = "*/5 * * * *";
const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");

const target = (worker: string, change: Partial<RunsTarget> = {}): RunsTarget =>
  ({ service: workerService(worker), worker, since: time(-600), from: time(-30), readSchedules: false, crashMinutes: 15, ...change });
const mail = target("mail-engine"), site = target("site-engine");
const of = (t: RunsTarget) => t.service;

const run = (scriptName: string, scheduled: number, status = "success", cron = FIVE) => ({ scriptName, cron, scheduledDatetime: iso(scheduled), status });
const crash = (scriptName: string, minute: number, requests: number, errors: number, interval = 1, upper = { requests, errors }) => ({
  sum: { requests, errors }, avg: { sampleInterval: interval },
  confidence: { sum: { requests: { upper: upper.requests }, errors: { upper: upper.errors } } },
  dimensions: { scriptName, datetimeMinute: iso(minute) } });
const entry = (cron: string, modified: number) => ({ cron, created_on: iso(modified - hour), modified_on: iso(modified) });
const found = (...schedules: unknown[]) => Response.json({ result: { schedules }, success: true });
const answer = (data: object, errors: unknown = null) => Response.json({ data: { viewer: { accounts: [data] } }, errors });

interface Double { runs?: unknown[] | (() => Response | Promise<Response>); crashes?: unknown[] | (() => Response | Promise<Response>);
  schedules?: (worker: string) => Response | Promise<Response> }
async function collect(targets: RunsTarget[], { runs = [], crashes = [], schedules = () => found() }: Double = {}, now = at) {
  const requests: GraphQLRequest[] = [], read: string[] = [];
  const send: QueryGraphQL = async (request, signal) => {
    expect(signal).toBeInstanceOf(AbortSignal);
    requests.push(request);
    if (request.query.includes("workersInvocationsScheduled")) return typeof runs === "function" ? runs() : answer({ workersInvocationsScheduled: runs });
    return typeof crashes === "function" ? crashes() : answer({ workersInvocationsAdaptive: crashes });
  };
  const result = await collectRuns(targets, now, account, send, async (worker) => { read.push(worker); return schedules(worker); });
  const scheduled = requests.find((r) => r.query.includes("workersInvocationsScheduled")), adaptive = requests.find((r) => r.query.includes("workersInvocationsAdaptive"));
  return { ...result, requests, read, scheduled, adaptive };
}

describe("what is asked", () => {
  it("asks for every worker and the monitoring worker in one query, previews and scheduled runs left out of the crash query", async () => {
    const { requests, scheduled, adaptive, read } = await collect([mail, { ...site, from: time(-95, 20), crashMinutes: 60 }]);
    expect(requests).toHaveLength(2);
    expect(read).toEqual([]);
    expect(scheduled!.query).toContain("workersInvocationsScheduled(limit: 10000, orderBy: [datetime_ASC]");
    expect(scheduled!.variables).toEqual({ account, workers: ["mail-engine", "site-engine", OWN], from: iso(time(-96 + 1)), to: iso(at) });
    expect(adaptive!.query).toContain('eventType_neq: "cron", isPreview: 0');
    // The 60 minutes of the widest window, ending five minutes ago.
    expect(adaptive!.variables).toEqual({ account, workers: ["mail-engine", "site-engine"], from: iso(time(-65)), to: iso(time(-5)) });
  });

  it("asks for a range that isn't empty right after an activation later than the cron's own time", async () => {
    const { scheduled, payloads } = await collect([{ ...mail, since: time(0, 20), from: time(0, 20) }]);
    expect(scheduled!.variables).toMatchObject({ from: iso(time(-1)), to: iso(at) });
    expect(payloads.get(of(mail))).toMatchObject({ since: time(0, 20), records: { from: time(0, 20), rows: [], canary: [] } });
  });

  it("asks for schedules only where readSchedules is true", async () => {
    const { read, payloads, issues } = await collect([mail, { ...site, readSchedules: true }], { schedules: () => found(entry(FIVE, time(-90)), entry("0 4 * * *", time(-70))) });
    expect(read).toEqual(["site-engine"]);
    expect(payloads.get(of(mail))).not.toHaveProperty("schedules");
    expect(payloads.get(of(site))!.schedules).toEqual([{ cron: FIVE, modifiedAt: time(-90) }, { cron: "0 4 * * *", modifiedAt: time(-70) }]);
    expect(issues).toEqual([]);
  });

  it("sends nothing without a target", async () => {
    expect(await collect([])).toMatchObject({ requests: [], read: [], issues: [] });
  });

  it("reads at most five Workers' schedules at a time", async () => {
    let open = 0, most = 0;
    const { read } = await collect(Array.from({ length: 24 }, (_, i) => target(`engine-${i}`, { readSchedules: true })), { schedules: async () => {
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 2));
      open--;
      return found();
    } });
    expect(read).toHaveLength(24);
    expect(most).toBe(5);
  });
});

describe("what is answered", () => {
  it("splits the answer per service; a worker with no rows gets empty rows, not an absent part", async () => {
    const { payloads, issues, byService } = await collect([mail, site], {
      runs: [run("mail-engine", time(-10, 2), "scriptThrewException"), run(OWN, time(-10, 40)), run(OWN, time(-9, 1), "exceededCpu"), run(OWN, time(-9, 50))],
      crashes: [crash("mail-engine", time(-8), 20, 2), crash("mail-engine", time(-7), 5, 0)] });
    // Every minute with any record of our own Worker, whatever its status.
    const canary = [time(-10), time(-9)];
    expect(payloads.get(of(mail))).toEqual({ since: mail.since,
      records: { from: mail.from, rows: [{ cron: FIVE, at: time(-10, 2), status: "scriptThrewException" }], canary },
      crashes: { end: time(-5), minutes: [
        { minute: time(-8), runs: 20, crashes: 2, interval: 1, variance: { runs: 0, crashes: 0 } },
        { minute: time(-7), runs: 5, crashes: 0, interval: 1, variance: { runs: 0, crashes: 0 } }] } });
    expect(payloads.get(of(site))).toEqual({ since: site.since, records: { from: site.from, rows: [], canary }, crashes: { end: time(-5), minutes: [] } });
    expect(issues).toEqual([]);
    expect([...byService.values()]).toEqual([[], []]);
  });

  it("gives each service only what it asked for of a longer shared query", async () => {
    const { payloads } = await collect([mail, { ...site, from: time(-120) }], { runs: [run("mail-engine", time(-100)), run(OWN, time(-100)), run("mail-engine", time(-20)), run(OWN, time(-20))] });
    expect(payloads.get(of(mail))!.records).toEqual({ from: mail.from, rows: [{ cron: FIVE, at: time(-20), status: "success" }], canary: [time(-20)] });
    expect(payloads.get(of(site))!.records!.canary).toEqual([time(-100), time(-20)]);
  });

  it("an estimated crash minute carries its range, and an exact one none whatever range came with it", async () => {
    const { payloads } = await collect([mail], { crashes: [crash("mail-engine", time(-8), 100, 10, 10, { requests: 100 + 1.959964 * 30, errors: 10 + 1.959964 * 9 }),
      crash("mail-engine", time(-7), 5, 1, 1, { requests: 9, errors: 9 })] });
    const [estimated, exact] = payloads.get(of(mail))!.crashes!.minutes;
    expect(estimated).toMatchObject({ runs: 100, crashes: 10, interval: 10 });
    expect(estimated!.variance.runs).toBeCloseTo(900, 6);
    expect(estimated!.variance.crashes).toBeCloseTo(81, 6);
    expect(exact).toEqual({ minute: time(-7), runs: 5, crashes: 1, interval: 1, variance: { runs: 0, crashes: 0 } });
  });
});

describe("a failed read leaves its part absent", () => {
  const parts = (r: Awaited<ReturnType<typeof collect>>, t = mail) => Object.keys(r.payloads.get(of(t))!).sort();
  const due = { ...mail, readSchedules: true };

  it("a refused runs query leaves records absent, sets the runs issue and still returns crashes and schedules", async () => {
    for (const runs of [() => new Response("no", { status: 403 }), () => Response.json({ data: null, errors: [{ message: "private text" }] }),
      () => answer({ workersInvocationsScheduled: [] }, [{ message: "private text" }]), () => answer({}), () => new Response("{", { headers: { "content-type": "application/json" } }),
      () => Response.json({ data: { viewer: { accounts: [] } } }), () => Promise.reject(new Error("private text"))]) {
      const r = await collect([due], { runs });
      expect(parts(r)).toEqual(["crashes", "schedules", "since"]);
      expect(r.issues).toEqual(["runs"]);
      expect(r.byService.get(of(mail))).toEqual(["runs"]);
      expect(JSON.stringify([...r.byService])).not.toContain("private");
    }
  });

  it("a refused crash query leaves only the crashes absent", async () => {
    const r = await collect([due], { crashes: () => new Response(null, { status: 500 }) });
    expect(parts(r)).toEqual(["records", "schedules", "since"]);
    expect(r.issues).toEqual(["crashes"]);
  });

  const good = run("mail-engine", time(-10)), minute = crash("mail-engine", time(-10), 5, 1, 2);
  it.each([null, "row", { ...good, scriptName: "other-engine" }, { ...good, cron: "" }, { ...good, cron: 5 }, { ...good, cron: "x".repeat(300) }, { ...good, status: null },
    { ...good, status: "x".repeat(65) }, { ...good, status: "a\nb" }, { ...good, scheduledDatetime: "soon" }, { ...good, scheduledDatetime: 5 },
    { ...good, scheduledDatetime: "2036-01-12T09:50:00" }])("one malformed run record fails the part (%#)", async (bad) => {
    const r = await collect([due], { runs: [good, bad] });
    expect(parts(r)).toEqual(["crashes", "schedules", "since"]);
    expect(r.issues).toEqual(["runs"]);
  });
  it.each([null, { ...minute, sum: { requests: 5 } }, { ...minute, sum: { requests: 5, errors: 6 } }, { ...minute, sum: { requests: -1, errors: 0 } },
    { ...minute, avg: {} }, { ...minute, avg: { sampleInterval: 0.5 } }, { ...minute, confidence: null },
    crash("mail-engine", time(-10), 5, 1, 2, { requests: 4, errors: 1 }), crash("other-engine", time(-10), 5, 1), crash("mail-engine", time(-10, 1), 5, 1),
    crash("mail-engine", time(-5), 5, 1), crash("mail-engine", time(-21), 5, 1)])("one malformed crash minute fails the part (%#)", async (bad) => {
    const r = await collect([due], { crashes: [crash("mail-engine", time(-9), 5, 1), bad] });
    expect(parts(r)).toEqual(["records", "schedules", "since"]);
    expect(r.issues).toEqual(["crashes"]);
  });
  const known = entry(FIVE, time(-90));
  it.each([() => found(known, null), () => found({ ...known, cron: "" }), () => found({ ...known, modified_on: "soon" }), () => found({ ...known, created_on: undefined }),
    () => Response.json({ result: { schedules: [known] }, success: false }), () => Response.json({ result: {}, success: true }), () => Response.json([]),
    () => found(...Array.from({ length: 251 }, (_, i) => ({ ...known, cron: `${i}` }))), () => Promise.reject(new Error("private text")),
  ])("a malformed or missing schedules answer is never an empty list (%#)", async (schedules) => {
    const r = await collect([due, site], { schedules });
    expect(parts(r)).toEqual(["crashes", "records", "since"]);
    expect(r.issues).toEqual(["schedules"]);
    expect(r.byService).toEqual(new Map([[of(mail), ["schedules"]], [of(site), []]]));
  });

  it("404 for one worker's schedules sets worker_missing for it alone; 403 sets schedules", async () => {
    const r = await collect([due, { ...site, readSchedules: true }, target("shop-engine", { readSchedules: true })], {
      schedules: (worker) => worker === "mail-engine" ? new Response(null, { status: 404 }) : worker === "site-engine" ? new Response(null, { status: 403 }) : found() });
    expect(r.byService).toEqual(new Map([[of(mail), ["worker_missing"]], [of(site), ["schedules"]], [workerService("shop-engine"), []]]));
    expect([...r.issues].sort()).toEqual(["schedules", "worker_missing"]);
    expect(parts(r)).toEqual(["crashes", "records", "since"]);
    expect(r.payloads.get(workerService("shop-engine"))!.schedules).toEqual([]);
  });

  it("a rate limit is passed on with its wait, and no schedule is asked for after it", async () => {
    const limited = () => new Response(null, { status: 429, headers: { "retry-after": "180" } });
    const first = await collect([due, site], { crashes: limited });
    expect(first).toMatchObject({ retryAfterMs: 180_000, read: [] });
    expect([...first.issues].sort()).toEqual(["crashes", "rate_limited", "schedules"]);
    expect([...first.byService.get(of(site))!].sort()).toEqual(["crashes", "rate_limited"]);
    expect(parts(first)).toEqual(["records", "since"]);

    const later = await collect(Array.from({ length: 24 }, (_, i) => target(`engine-${i}`, { readSchedules: true })), { schedules: limited });
    expect(later.read.length).toBeLessThanOrEqual(5);
    expect(later.retryAfterMs).toBe(180_000);
    expect([...later.issues].sort()).toEqual(["rate_limited", "schedules"]);
    expect([...later.byService.get(workerService("engine-23"))!].sort()).toEqual(["rate_limited", "schedules"]);
  });
});

describe("a full page", () => {
  /** 10,000 records in the order of their start, the last one scheduled at `last`. */
  const page = (from: number, last: number, more: unknown[] = []) => [...Array.from({ length: 10_000 - more.length - 1 }, (_, i) =>
    run(i % 2 ? OWN : "mail-engine", from + Math.floor(i * (last - from) / 10_000 / 1000) * 1000)), ...more, run("mail-engine", last)];

  it("is used up to the minute before its last one, for records and canary alike, and is no fault", async () => {
    const long = { ...mail, from: time(-300) };
    // The last record starts at 08:20:01. One scheduled at 08:19:59 may have started after it, and be on the next page.
    const r = await collect([long], { runs: page(time(-300), time(-100, 1), [run("mail-engine", time(-101, 58), "exceededCpu")]) });
    const { rows, canary } = r.payloads.get(of(mail))!.records!;
    expect(Math.max(...rows.map((x) => x.at))).toBeLessThan(time(-101));
    expect(Math.max(...rows.map((x) => x.at))).toBeGreaterThan(time(-102));
    expect(rows.every((x) => x.status === "success")).toBe(true);
    expect(canary.at(-1)).toBe(time(-102));
    expect(r.issues).toEqual([]);
  });

  it("is a failed read for a service whose own records it doesn't reach", async () => {
    const r = await collect([{ ...mail, from: time(-300) }, site], { runs: page(time(-300), time(-100)) });
    expect(r.payloads.get(of(mail))).toHaveProperty("records");
    expect(r.payloads.get(of(site))).not.toHaveProperty("records");
    expect(r.byService).toEqual(new Map([[of(mail), []], [of(site), ["runs"]]]));
    expect(r.issues).toEqual(["runs"]);
  });

  it("is a failed read when nothing is left of it", async () => {
    const r = await collect([mail], { runs: page(time(-30), time(-29, 30)) });
    expect(r.payloads.get(of(mail))).not.toHaveProperty("records");
    expect(r.issues).toEqual(["runs"]);
  });

  it("of crashes counts as a failed read", async () => {
    const r = await collect([mail], { crashes: Array.from({ length: 5000 }, () => crash("mail-engine", time(-8), 5, 0)) });
    expect(r.payloads.get(of(mail))).not.toHaveProperty("crashes");
    expect(r.payloads.get(of(mail))).toHaveProperty("records");
    expect(r.issues).toEqual(["crashes"]);
  });

  it("fits the size limit with long names", async () => {
    const name = "e".repeat(63), rows = Array.from({ length: 9_999 }, (_, i) => run(name, time(-30, i / 10), "scriptThrewException", `${"0,".repeat(80)}1 * * * *`));
    const r = await collect([target(name)], { runs: rows });
    expect(r.issues).toEqual([]);
    expect(r.payloads.get(workerService(name))!.records!.rows).toHaveLength(9_999);
  });
});

describe("what a service needs read", () => {
  const rule = { enabled: true, severity: "major" as const }, crashRule = { ...rule, window_minutes: 20, min_ratio: 0.05, min_errors: 3 };
  const settings = (checks: Settings["checks"]): Settings => ({ checks, incident: { recovery_minutes: 30 }, diagnostics: {} });
  const all = settings({ scheduled_job: rule, worker_crash: crashRule, schedule_removed: rule });
  const since = time(-600), known = (through: number | null, readAt: number | null) => ({ ...emptyRuns(), through, readAt });
  const want = (state = known(null, null), using = all, from = since, issues: EdgeIssue[] = []) =>
    runsTarget(mail.service, using, state, from, at, issues);

  it("is nothing when all three checks are off", () => {
    const off = { enabled: false, severity: "major" as const };
    for (const checks of [{}, { http_5xx: crashRule }, { scheduled_job: off, worker_crash: { ...crashRule, enabled: false }, schedule_removed: off }]) {
      expect(want(undefined, settings(checks))).toBeNull();
    }
    expect(want()).toMatchObject({ service: mail.service, worker: "mail-engine", since });
    expect(runsTarget("store.example.test", all, undefined, since, at, [])).toBeNull();
  });

  it("starts 30 minutes before the data that arrived, at the earliest at the activation or 6 hours ago", () => {
    const fresh = time(-3);
    expect(want(known(time(-3), fresh))!.from).toBe(time(-33));
    expect(want(known(time(-100), fresh))!.from).toBe(time(-130));
    expect(want(known(time(-500), fresh))!.from).toBe(time(-360));
    expect(want(known(time(-100), fresh), all, time(-110))!.from).toBe(time(-110));
  });

  it("starts at the activation when nothing was read since, at the earliest 6 hours ago", () => {
    expect(want(known(null, null), all, time(-90))!.from).toBe(time(-90));
    expect(want(undefined, all, time(-90), ["runs", "schedules"])!.from).toBe(time(-90));
    expect(want(known(null, null))!.from).toBe(time(-360));
  });

  it("starts at the earliest start of a job, from before the settings changed", () => {
    const starts = { [FIVE]: time(-12), "0 4 * * *": time(-25) };
    expect(want({ ...known(null, null), starts }, all, time(-10))!).toMatchObject({ since: time(-10), from: time(-25) });
    expect(want({ ...known(time(-3), time(-3)), starts }, all, time(-10))!.from).toBe(time(-25));
    expect(want({ ...known(time(20), time(-3)), starts: {} }, all, time(-10))!.from).toBe(time(-10));
  });

  it.each(["schedules", "worker_missing"] as const)("is only the last 30 minutes when nothing but its schedules (%s) failed for over an hour", (issue) => {
    const from = (through: number | null, readAt: number | null, issues: EdgeIssue[] = [issue], since = time(-600)) =>
      want(known(through, readAt), all, since, issues)!.from;
    expect(from(time(-200), time(-60))).toBe(time(-230));
    expect(from(time(-200), time(-61))).toBe(time(-30));
    expect(from(time(-200), null)).toBe(time(-30));
    expect(from(null, null)).toBe(time(-30));
    expect(from(time(-50), null, [issue], time(-60))).toBe(time(-60));
    expect(from(time(-200), time(-61), [issue], time(-10))).toBe(time(-10));
    expect(from(time(-200), time(-61), [issue, "crashes"])).toBe(time(-30)); // Nothing waits for the crashes.
    // An outage: the runs couldn't be read either, or nothing went wrong until our own Worker stopped.
    for (const issues of [[issue, "runs"], [issue, "rate_limited"], ["runs"], ["sampled"], []] as EdgeIssue[][]) expect(from(time(-200), time(-61), issues)).toBe(time(-230));
  });

  it("is only the last 30 minutes for crashes alone, whose schedules are never read", () => {
    const crashes = settings({ worker_crash: crashRule });
    for (const state of [undefined, known(time(-200), null), known(time(-200), time(-300))]) expect(want(state, crashes)!.from).toBe(time(-30));
  });

  it("includes the schedules every ten minutes, but not for crashes alone", () => {
    expect(want()!.readSchedules).toBe(true);
    expect(want(known(null, time(-10)))!.readSchedules).toBe(true);
    expect(want(known(null, time(-9)))!.readSchedules).toBe(false);
    expect(want(undefined, settings({ worker_crash: crashRule }))!.readSchedules).toBe(false);
    for (const checks of [{ scheduled_job: rule }, { schedule_removed: rule }]) expect(want(undefined, settings(checks))!.readSchedules).toBe(true);
  });

  it("covers the crash window, at least five minutes", () => {
    expect(want()!.crashMinutes).toBe(20);
    for (const worker_crash of [undefined, { ...crashRule, window_minutes: 1 }, { ...crashRule, enabled: false }]) {
      expect(want(undefined, settings({ scheduled_job: rule, ...(worker_crash ? { worker_crash } : {}) }))!.crashMinutes).toBe(5);
    }
  });
});
