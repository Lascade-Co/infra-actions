import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  it("opens and pages once at a job's second failure, and says nothing more until it recovers", () => {
    const rows = runs(start, at(10), 5 * min, FIVE, (due) => due >= at(5, 40) && due < at(7));
    const effects = replay(job({ rows }));
    // A record shows 3 minutes after its run, and the incident ends 30 minutes after the recovery.
    expect(seen(effects)).toEqual(["05:49 open major", "05:49 page major", "07:04 cancel -", "07:34 resolve -"]);
    expect(effects[0]!.at).toBe("2036-01-12T05:49:00.000Z");
    expect(effects[0]!.text).toContain("mail-engine: scheduled_job");
    expect(effects[1]!.text).toContain("job `*/5 * * * *` failed 2 times in a row");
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
  const run = (path?: string) => {
    const out: string[] = [], errors: string[] = [];
    return { code: main(path === undefined ? [] : [path], (l) => out.push(l), (l) => errors.push(l)), out, errors };
  };

  it("prints one line per effect, and one sentence for a file it can't use", () => {
    const dir = mkdtempSync(join(tmpdir(), "replay-"));
    try {
      const file = (name: string, content: string) => { writeFileSync(join(dir, name), content); return join(dir, name); };
      const good = run(file("good.json", JSON.stringify(job({ rows: runs(start, at(5), 5 * min, FIVE) }))));
      expect(good).toMatchObject({ code: 0, errors: [] });
      expect(good.out).toHaveLength(2);
      expect(good.out[0]).toMatch(/^2036-01-12T05:20:00\.000Z open major mail-engine: scheduled_job \| /);
      for (const path of [undefined, join(dir, "none.json"), file("text.json", "not json"), file("part.json", '{"worker":"mail-engine"}'),
        file("row.json", JSON.stringify(job({ rows: [{ cron: FIVE } as never] }))),
        file("long.json", JSON.stringify(input({ to: start + 400 * day, canary: [] })))]) {
        const bad = run(path);
        expect(bad.code, path).toBe(1);
        expect(bad.out).toEqual([]);
        expect(bad.errors).toHaveLength(1);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
