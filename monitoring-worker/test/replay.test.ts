import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fixture from "../../test/fixtures/monitoring/v1.json" with { type: "json" };
import { main, replay, type ReplayInput } from "../scripts/replay.js";
import type { EdgeRow, Settings } from "../src/types.js";

const min = 60_000, day = 24 * 60 * min, week = 7 * day;
const start = Date.UTC(2036, 0, 12);
const at = (hour: number, minute = 0) => start + hour * 60 * min + minute * min;
const each = (from: number, to: number, step = min) => Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => from + i * step);
const defaults = fixture.settings as Settings;
const settings: Settings = { ...defaults, checks: { ...defaults.checks, scheduled_job: { enabled: true, severity: "major" },
  worker_crash: { enabled: true, severity: "major", window_minutes: 15, min_ratio: 0.05, min_errors: 3 },
  schedule_removed: { enabled: true, severity: "minor" } } };
const host = { name: "api.example.test", zoneTag: "a".repeat(32) };
const FIVE = "*/5 * * * *";

/** Runs a few seconds after each due time, as Cloudflare records them. */
const runs = (from: number, to: number, step: number, cron: string, failed: (due: number) => boolean = () => false) =>
  each(from, to, step).map((due) => ({ cron, at: due + 5000, status: failed(due) ? "exception" : "success" }));

const input = (change: Partial<ReplayInput>): ReplayInput => ({ worker: "mail-engine", settings, hosts: [], from: start, to: at(10),
  schedules: [], rows: [], canary: each(change.from ?? start, change.to ?? at(10)), crashes: [], edge: [], ...change });
const job = (change: Partial<ReplayInput>) => input({ schedules: [{ cron: FIVE, modifiedAt: start - day }], ...change });

const seen = (effects: ReturnType<typeof replay>) => effects.map((e) => [e.at.slice(11, 16), e.kind, e.severity ?? "-"].join(" "));

const response = (minute: number, status: number, count: number): EdgeRow =>
  ({ name: host.name, minute, edgeStatus: status, originStatus: status, count, sampleInterval: 1 });

beforeEach(() => { vi.stubGlobal("fetch", () => { throw new Error("unexpected network"); }); });
afterEach(() => { vi.unstubAllGlobals(); });

describe("replay", () => {
  it("over a day, opens and pages once at a job's second failure, and says nothing more until it recovers", () => {
    const rows = runs(start, at(24), 5 * min, FIVE, (due) => due >= at(5, 40) && due < at(7));
    const effects = replay(job({ to: at(24), rows }));
    // A record shows 3 minutes after its run, and the incident ends 30 minutes after the recovery.
    expect(seen(effects)).toEqual(["05:49 open major", "05:49 page major", "07:04 cancel -", "07:34 resolve -"]);
    expect(effects[0]!.at).toBe("2036-01-12T05:49:00.000Z");
    expect(effects[0]!.text).toContain("mail-engine: job */5 * * * * failed 2 times in a row | ");
    expect(effects[1]!.text).toContain("job `*/5 * * * *` failed 2 times in a row");
    expect(effects[1]!.text).toContain("(call at 2036-01-12T06:04:00.000Z)");
    expect(effects.map((e) => e.text).join()).not.toContain("\n");
    expect(effects.slice(2).map((e) => e.text)).toEqual(["cancelled", "healthy"]);
  });

  it("calls a job that stops starting missed", () => {
    const effects = replay(job({ rows: runs(start, at(5), 5 * min, FIVE) }));
    expect(seen(effects)).toEqual(["05:20 open major", "05:20 page major"]);
    expect(effects[1]!.text).toContain("did not start 2 times in a row");
  });

  it("calls a job that never starts missed, once its schedule has been known for a while", () => {
    // Nothing due in the 15 minutes after the first read is judged: the due times of 00:20 and 00:25 are the first two.
    const effects = replay(job({ to: at(2) }));
    expect(seen(effects)).toEqual(["00:35 open major", "00:35 page major"]);
    expect(effects[1]!.text).toContain("did not start 2 times in a row, last due 2036-01-12T00:25:00.000Z");
  });

  it("opens on crashes once their minutes are settled", () => {
    const crashes = each(start, at(3)).map((minute) => ({ minute, runs: 100, crashes: minute >= at(1) ? 20 : 0,
      interval: 1, variance: { runs: 0, crashes: 0 } }));
    const effects = replay(input({ to: at(3), crashes }));
    expect(seen(effects).slice(0, 2)).toEqual(["01:09 open major", "01:09 page major"]);
    expect(effects[1]!.text).toContain("runs crashed");
  });

  it("opens and pages an outage of a Worker's hostname from its edge rows", () => {
    const edge = each(start, at(3)).map((m) => response(m, m >= at(1) && m < at(1, 10) ? 500 : 200, 100));
    const effects = replay(input({ hosts: [host], to: at(3), edge }));
    // A minute is judged 2 minutes after it closes: the first failing one is a partial failure, the second an outage,
    // which replaces the pending call with a sooner one. The incident ends 30 minutes after the site answers again.
    expect(seen(effects)).toEqual(["01:03 open major", "01:03 page major", "01:04 cancel -", "01:04 page critical",
      "01:13 cancel -", "01:43 resolve -"]);
    expect(effects[3]!.text).toContain("`http_unavailable` critical");
    // Without hostnames there is nothing to judge the same rows by.
    expect(replay(input({ to: at(3), edge }))).toEqual([]);
  });

  it("compares 4xx answers with a week earlier only when the rows reach that far back", () => {
    const now = each(start, at(2)).flatMap((m) => [response(m, 200, 100), ...(m >= at(1) ? [response(m, 404, 80)] : [])]);
    const before = each(start - week - 10 * min, at(2) - week).map((m) => response(m, 200, 100));
    const data = input({ hosts: [host], to: at(2), edge: now });
    expect(replay(data)).toEqual([]);
    const effects = replay({ ...data, edge: [...before, ...now] });
    expect(effects.map((e) => e.kind)).toEqual(["open", "page"]);
    expect(effects[1]!.text).toContain("a week earlier");
  });

  /** A job that fails at 00:55 and 01:00 while the site starts answering 500 at 01:01: both are seen at 01:04. */
  const together = (edgeSeverity: "major" | "minor", jobSeverity: "critical" | "major") => {
    const { http_unavailable: _, ...checks } = settings.checks;
    const using: Settings = { ...settings, checks: { ...checks, http_5xx: { ...checks.http_5xx!, severity: edgeSeverity },
      scheduled_job: { enabled: true, severity: jobSeverity } } };
    return replay(job({ settings: using, hosts: [host], to: at(1, 10),
      rows: runs(start, at(1, 10), 5 * min, FIVE, (due) => due === at(0, 55) || due === at(1)),
      edge: each(start, at(1, 10)).map((m) => response(m, m >= at(1, 1) ? 500 : 200, 100)) }));
  };

  it("leaves out a page that is cancelled before it could be sent", () => {
    // The job's success, seen at 01:09, ends the call.
    expect(seen(together("major", "critical"))).toEqual(["01:04 open major", "01:04 page critical", "01:09 cancel -"]);
  });

  it("leaves out a Minor page that a higher one of the same minute replaces", () => {
    const effects = together("minor", "major");
    expect(seen(effects)).toEqual(["01:04 open minor", "01:04 page major", "01:09 cancel -"]);
  });

  it("says when a page would call", () => {
    const edge = each(start, at(0, 30)).map((m) => response(m, m >= at(0, 10) ? 500 : 200, 100));
    const { http_unavailable: _, ...checks } = settings.checks;
    const using: Settings = { ...settings, checks: { ...checks, http_5xx: { ...checks.http_5xx!, severity: "minor" } } };
    const [, page] = replay(input({ settings: using, hosts: [host], to: at(0, 30), edge }));
    expect(page!.text).toContain("(no call)");
  });

  it("stops the traffic part where the recorded rows end, and doesn't call that a recovery", () => {
    const edge = each(start, at(1, 5)).map((m) => response(m, m >= at(1) ? 500 : 200, 100));
    const effects = replay(input({ hosts: [host], to: at(3), edge }));
    expect(effects.map((e) => e.kind)).not.toContain("resolve");
    expect(effects.at(-1)).toMatchObject({ kind: "cancel", text: "cancelled: no traffic data, not a recovery" });
  });

  it("steps through 7 days of an every-minute job in under 10 seconds", () => {
    const to = start + week;
    const data = job({ to, schedules: [{ cron: "* * * * *", modifiedAt: start - day }],
      rows: runs(start, to, min, "* * * * *", (due) => due >= at(30) && due < at(31)) });
    const before = performance.now();
    const effects = replay(data);
    const took = performance.now() - before;
    console.log(`7 days, every-minute job: ${Math.round(took)} ms`);
    expect(effects.map((e) => e.kind)).toEqual(["open", "page", "cancel", "resolve"]);
    expect(took).toBeLessThan(10_000);
  });
});

describe("the command line", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "replay-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const file = (name: string, content: unknown) => {
    writeFileSync(join(dir, name), typeof content === "string" ? content : JSON.stringify(content));
    return join(dir, name);
  };
  const run = (path?: string) => {
    const out: string[] = [], errors: string[] = [];
    return { code: main(path === undefined ? [] : [path], (l) => out.push(l), (l) => errors.push(l)), out, errors };
  };
  const refused = (path: string | undefined, sentence: RegExp) => {
    const bad = run(path);
    expect(bad, path).toMatchObject({ code: 1, out: [] });
    expect(bad.errors).toHaveLength(1);
    expect(bad.errors[0]).toMatch(sentence);
  };
  const missed = () => job({ to: at(5), rows: runs(start, at(4), 5 * min, FIVE) });
  const site = (change: Partial<ReplayInput> = {}) => job({ hosts: [host], to: at(2), rows: runs(start, at(2), 5 * min, FIVE),
    edge: each(start, at(2)).map((m) => response(m, 200, 10)), ...change });

  it("prints one line per effect, and what it used on the other stream", () => {
    const good = run(file("good.json", missed()));
    expect(good.code).toBe(0);
    expect(good.out).toHaveLength(2);
    expect(good.out[0]).toMatch(/^2036-01-12T04:20:00\.000Z open major mail-engine: job \*\/5 \* \* \* \* did not start 2 times in a row \| /);
    expect(good.errors).toEqual(["used: 2036-01-12T00:00:00.000Z to 2036-01-12T05:00:00.000Z",
      "runs of `*/5 * * * *`: 49", "monitoring Worker: its own run in 300 of 300 minutes", "crash data: 0 minutes"]);
  });

  it("says so when nothing would alert, with the traffic it read", () => {
    const good = run(file("quiet.json", site()));
    expect(good).toMatchObject({ code: 0, out: ["no alerts"] });
    expect(good.errors).toContain("traffic of api.example.test: 120 rows");
    expect(good.errors).toContain("last week's traffic for the 4xx check: no");
    const back = each(start - week - 10 * min, at(2) - week).map((m) => response(m, 200, 10));
    expect(run(file("week.json", site({ edge: [...back, ...site().edge] }))).errors).toContain("last week's traffic for the 4xx check: yes");
  });

  it("warns about a Worker without runs or crashes, and about traffic rows that end early", () => {
    const empty = run(file("empty.json", input({ to: at(2) })));
    expect(empty).toMatchObject({ code: 0, out: ["no alerts"] });
    expect(empty.errors.at(-1)).toMatch(/^warning: no run and no crash data/);
    const short = run(file("short.json", site({ edge: each(start, at(1)).map((m) => response(m, 200, 10)) })));
    expect(short.code).toBe(0);
    expect(short.errors.at(-1)).toMatch(/^warning: the traffic rows end at 2036-01-12T01:00:00\.000Z/);
  });

  it("warns when the crash check of a Worker with hostnames has no crash data", () => {
    const warning = "warning: no crash data between from and to, so the crash check can't raise anything";
    expect(run(file("none.json", site())).errors).toContain(warning);
    const counted = { minute: at(1), runs: 100, crashes: 0, interval: 1, variance: { runs: 0, crashes: 0 } };
    expect(run(file("some.json", site({ crashes: [counted] }))).errors).not.toContain(warning);
    // Only from the range that is replayed.
    expect(run(file("outside.json", site({ crashes: [{ ...counted, minute: at(3) }] }))).errors).toContain(warning);
    const { worker_crash: _, ...checks } = settings.checks;
    expect(run(file("off.json", site({ settings: { ...settings, checks } }))).errors).not.toContain(warning);
  });

  it("says that no open incident resolves past the end of the traffic rows", () => {
    const edge = each(start, at(1)).map((m) => response(m, m >= at(0, 30) && m < at(0, 40) ? 500 : 200, 100));
    const short = run(file("open.json", site({ edge })));
    expect(short.out.join("\n")).toContain(" open ");
    expect(short.out.join("\n")).not.toContain(" resolve ");
    expect(short.errors.at(-1)).toMatch(/and open incidents can't resolve past that point$/);
    // The same outage, recorded to the end, does resolve.
    const all = each(start, at(2)).map((m) => response(m, m >= at(0, 30) && m < at(0, 40) ? 500 : 200, 100));
    expect(run(file("closed.json", site({ edge: all }))).out.join("\n")).toContain(" resolve ");
  });

  it("refuses data that would rehearse something else", () => {
    refused(undefined, /Give one JSON file/);
    refused(join(dir, "none.json"), /could not be read/);
    refused(file("text.json", "not json"), /not valid JSON/);
    refused(file("part.json", '{"worker":"mail-engine"}'), /"settings"/);
    refused(file("row.json", job({ rows: [{ cron: FIVE } as never] })), /"rows"/);
    refused(file("long.json", input({ to: start + 400 * day, canary: [] })), /"to"/);
    refused(file("canary.json", { ...missed(), canary: [] }), /monitoring Worker/);
    refused(file("edge.json", site({ edge: [] })), /no traffic rows/);
    refused(file("cron.json", job({ rows: runs(start, at(1), 5 * min, "*/10 * * * *") })), /`\*\/10 \* \* \* \*`/);
    refused(file("host.json", site({ hosts: [{ ...host, name: "www.example.test" }] })), /api\.example\.test/);
  });

  it("refuses settings and hosts that production would refuse", () => {
    const using = (checks: object) => ({ ...missed(), settings: { ...settings, checks: { ...settings.checks, ...checks } } });
    const { min_ratio: _, ...partial } = settings.checks.worker_crash!;
    refused(file("typo.json", using({ scheduled_jobs: { enabled: true, severity: "major" } })), /"settings"/);
    refused(file("types.json", using({ scheduled_job: { enabled: "yes", severity: "Major" } })), /"settings"/);
    refused(file("ratio.json", using({ worker_crash: partial })), /"settings"/);
    refused(file("zone.json", site({ hosts: [{ ...host, zoneTag: "zone" }] })), /"hosts"/);
  });

  it("refuses times that aren't epoch milliseconds of this century", () => {
    const seconds = (ms: number) => ms / 1000;
    const data = missed();
    refused(file("s.json", { ...data, from: seconds(data.from), to: seconds(data.to) }), /"from"/);
    refused(file("rows.json", { ...data, rows: data.rows.map((r) => ({ ...r, at: seconds(r.at) })) }), /"rows"/);
    refused(file("canary.json", { ...data, canary: data.canary.map(seconds) }), /"canary"/);
    refused(file("modified.json", { ...data, schedules: [{ cron: FIVE, modifiedAt: seconds(start) }] }), /"schedules"/);
    refused(file("late.json", { ...data, canary: [Date.UTC(2101, 0, 1)] }), /"canary"/);
    refused(file("crash.json", { ...data, crashes: [{ minute: seconds(start), runs: 1, crashes: 0, interval: 1,
      variance: { runs: 0, crashes: 0 } }] }), /"crashes"/);
    refused(file("traffic.json", site({ edge: [response(seconds(start), 200, 1)] })), /"edge"/);
  });

  it("runs when it is started through a symlinked path", () => {
    const bundle = join(dir, "replay.mjs");
    buildSync({ entryPoints: [fileURLToPath(new URL("../scripts/replay.ts", import.meta.url))], bundle: true, platform: "node",
      format: "esm", outfile: bundle, logLevel: "silent" });
    symlinkSync(bundle, join(dir, "link.mjs"));
    const out = execFileSync(process.execPath, [join(dir, "link.mjs"), file("good.json", missed())], { encoding: "utf8", stdio: "pipe" });
    expect(out).toContain("open major mail-engine");
  });
});
