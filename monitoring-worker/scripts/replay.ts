// The rehearsal for a Worker's checks, before it goes live: replays recorded days through the real reducer and outbox,
// minute by minute, and prints the alerts that would have been sent. It sends nothing, asks nothing of the network and
// needs no token.
//
// Run from monitoring-worker/ (plain node can't follow the sources' `.js` import paths, so bundle first):
//   npx esbuild scripts/replay.ts --bundle --platform=node --format=esm --outfile=dist/replay.mjs &&
//     node dist/replay.mjs replay-data/my-worker.json
// The alerts go to stdout, what was read from the file to stderr. Keep recorded data in replay-data/, which git ignores.
//
// The file is one JSON object, a ReplayInput. Every time in it is in epoch milliseconds.
//   worker     the Worker's name
//   settings   its resolved monitoring settings, as published: checks, diagnostics, incident
//   hosts      its approved hostnames, { name, zoneTag }; empty without hostnames
//   from, to   what to replay, at most 31 days; `from` stands for the activation
//   schedules  { cron, modifiedAt }
//   rows       its scheduled runs, { cron, at, status }: `at` is Cloudflare's `scheduledDatetime`
//   canary     the monitoring Worker's own run minutes. Without them no run can be called missed
//   crashes    { minute, runs, crashes, interval, variance: { runs, crashes } }
//   edge       traffic, { name, minute, edgeStatus, originStatus, count, sampleInterval, variance? }. The 4xx check
//              also needs the rows of a week earlier
//
// What a rehearsal can't show: the schedules never change; every read succeeds and none is sampled unless the file says
// so; nobody acknowledges or closes an incident; and 404 scans aren't left out of the 4xx check, so it can show a 4xx
// alert that production wouldn't send.
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { CrashMinute, RunRecord, RunsPayload, ScheduleEntry } from "../../src/monitoring/types.js";
import { approved as validHost, settings as validSettings, workerOf, workerService } from "../../src/monitoring/worker-contract.js";
import { alertDescription, alertTitle, incidentDescription, incidentTitle } from "../src/delivery-text.js";
import { settledEnd, windows } from "../src/edge.js";
import { initialState, reduce, reduceEdgeBatch, type Effect } from "../src/episodes.js";
import { CRASH_SETTLE, runsTarget } from "../src/runs-collect.js";
import { emptyRuns } from "../src/runs.js";
import { rank } from "../src/signals.js";
import { applyTransition, counters, type Active } from "../src/storage.js";
import type { ApprovedHost, EdgeObservation, EdgeRow, ServiceTarget, Settings, Severity } from "../src/types.js";

const MINUTE = 60_000;
const WEEK = 7 * 24 * 60 * MINUTE;
/** A run's record can be read once the run is this old. */
const RECORD_LAG = 3 * MINUTE;
/** A longer range is a mistake in the file, such as a time in the wrong unit, and would run for hours. */
const MAX_RANGE = 31 * 24 * 60 * MINUTE;
/** A time outside these is in another unit, or a mistake. */
const EARLIEST = Date.UTC(2020, 0, 1), LATEST = Date.UTC(2101, 0, 1);

export interface ReplayInput { worker: string; settings: Settings; hosts: ApprovedHost[]; from: number; to: number;
  schedules: ScheduleEntry[]; rows: RunRecord[]; canary: number[]; crashes: CrashMinute[]; edge: EdgeRow[] }
export interface Alert { at: string; kind: "open" | "page" | "cancel" | "resolve"; severity?: Severity; text: string }

const minuteOf = (at: number) => Math.floor(at / MINUTE) * MINUTE;
const iso = (at: number) => new Date(at).toISOString();

/** The coordinator's hasWeb rule, which it doesn't export. */
const webOf = ({ hosts, settings: { checks } }: ReplayInput) => hosts.length > 0 && !!(checks.http_unavailable?.enabled ||
  checks.http_4xx_spike?.enabled || checks.brand_unreachable?.enabled || checks.http_5xx?.enabled);
/** The newest minute with traffic. After it nothing is known, which is not the same as no requests. */
const lastTraffic = (input: ReplayInput) => input.edge.reduce((last, row) => Math.max(last, row.minute), -Infinity);

/** coordinator.ts's rule for a page that is about to be sent, which it doesn't export. */
const currentPage = (a: Active, page: Extract<Effect, { kind: "page" }>) => page.generation === a.state.generation && !!a.state.peak &&
  rank(page.severity) > rank(a.state.ack) &&
  (page.callAt === null ? a.state.notifications.at(-1)?.id === page.id : a.state.pending?.id === page.id);

/** The values with `from <= time(value) < end`, from a list sorted by that time. */
function between<T>(sorted: readonly T[], time: (value: T) => number, from: number, end: number): T[] {
  const index = (at: number) => {
    let low = 0, high = sorted.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (time(sorted[middle]!) < at) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  return sorted.slice(index(from), index(end));
}

/** The title and the evidence lines as a person would read them, on one line. */
function textOf(effect: Extract<Effect, { kind: "open" | "page" }>): string {
  const [title, description] = effect.kind === "open" ? [incidentTitle(effect), incidentDescription(effect, "", "", "")]
    : [alertTitle(effect), alertDescription(effect, "", "", "", "")];
  return [title, description.split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(2)).join("; ")]
    .filter(Boolean).join(" | ");
}

export function replay(input: ReplayInput): Alert[] {
  const { settings, hosts, from } = input;
  const service = workerService(input.worker);
  const web = webOf(input);
  const target: ServiceTarget = { root: service, hosts, settings };
  const rows = [...input.rows].sort((a, b) => a.at - b.at);
  const canary = input.canary.map(minuteOf).sort((a, b) => a - b);
  const crashes = [...input.crashes].sort((a, b) => a.minute - b.minute);

  // `windows` reads every row it is given, so each minute gets only its own.
  const traffic = new Map<number, EdgeRow[]>();
  let recorded = Infinity;
  for (const row of input.edge) {
    const list = traffic.get(row.minute);
    if (list) list.push(row);
    else traffic.set(row.minute, [row]);
    recorded = Math.min(recorded, row.minute);
  }
  const ends = lastTraffic(input);
  const window = (minute: number): EdgeObservation => windows(traffic.get(minute) ?? [], [target], minute, true)[0]!;

  // The service's slot as the coordinator keeps it, so that the outbox drops what production would never send.
  const active: Active = {
    config: { service, generation: 1, mode: "live", hosts, verifiers: {}, nodes: [{ node: service, configHash: "", workloads: [], settings }] },
    preparedAt: from, heartbeats: {}, ids: [], activatedAt: from, state: initialState(service, "live", web, emptyRuns()),
    wakeAt: null, outbox: [], links: {}, resolvedThrough: 0, shadow: counters(), outboundPages: 0,
  };
  const alerts: Alert[] = [];
  /** What is left of one transaction's effects is sent. `now`: when, as far as a rehearsal can tell. */
  const send = (now: number) => {
    const at = iso(now);
    // A gap in the traffic cancels a pending call too, which must not read as a recovery.
    const unknown = web && settledEnd(now) - MINUTE > ends &&
      Object.values(active.state.active).some((s) => s.source === "edge" && s.uncertain);
    for (const { effect: e } of active.outbox) {
      if (e.kind === "open") alerts.push({ at, kind: e.kind, severity: e.severity, text: textOf(e) });
      else if (e.kind === "page" && currentPage(active, e)) {
        alerts.push({ at, kind: e.kind, severity: e.severity, text: `${textOf(e)} (${e.callAt === null ? "no call" : `call at ${iso(e.callAt)}`})` });
      } else if (e.kind === "cancel") alerts.push({ at, kind: e.kind, text: unknown ? "cancelled: no traffic data, not a recovery" : "cancelled" });
      else if (e.kind === "resolve") alerts.push({ at, kind: e.kind, text: e.reason });
    }
    active.outbox = [];
  };

  let last = from;
  for (let at = Math.ceil(from / MINUTE) * MINUTE; at <= input.to; at += MINUTE) {
    // The alarm: without hostnames nothing else would ever end an incident.
    while (active.wakeAt !== null && active.wakeAt <= at) {
      const deadline: number = active.wakeAt;
      const now = Math.max(deadline, last);
      applyTransition(active, reduce(active.state, { v: 1, service, node: service, id: `tick:${deadline}`, kind: "tick", at: now,
        payload: { generation: active.state.generation, deadline } }, settings));
      send(now);
      if (active.wakeAt === deadline) break;
    }
    last = at;
    const minute = settledEnd(at) - MINUTE;
    // Only minutes that began after `from`, which stands for the activation, and up to where the traffic was recorded.
    if (web && minute >= from && minute <= ends) {
      // The same five minutes a week earlier that the collector reads, as far as the rows reach back.
      const baseline = [4, 3, 2, 1, 0].map((i) => minute - WEEK - i * MINUTE).filter((m) => m >= recorded).map(window);
      applyTransition(active, reduceEdgeBatch(active.state, { recent: [window(minute)], baseline }, settings));
    }
    const read = runsTarget(service, settings, active.state.runs, from, at, []);
    // The traffic and the runs of a minute are one transaction: what is sent is what both leave behind.
    if (!read) { send(at); continue; }
    const seen = at - RECORD_LAG + 1, end = minuteOf(at) - CRASH_SETTLE;
    const payload: RunsPayload = {
      since: from,
      records: { from: read.from, canary: between(canary, (m) => m, minuteOf(read.from), seen),
        rows: between(rows, (r) => r.at, read.from, seen) },
      crashes: { end, minutes: between(crashes, (m) => m.minute, end - read.crashMinutes * MINUTE, end) },
      ...(read.readSchedules ? { schedules: input.schedules } : {}),
    };
    applyTransition(active, reduce(active.state, { v: 1, kind: "runs", service, node: service, id: `runs:${at}`, at, payload }, settings));
    send(at);
  }
  return alerts;
}

type Value = Record<string, unknown>;
const object = (v: unknown): v is Value => !!v && typeof v === "object" && !Array.isArray(v);
const number = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const time = (v: unknown): v is number => number(v) && v >= EARLIEST && v < LATEST;
/** A time that must start a minute: any other is never looked up. */
const minute = (v: unknown) => time(v) && v % MINUTE === 0;
const text = (v: unknown) => typeof v === "string";
const list = (v: unknown, item: (value: Value) => boolean) => Array.isArray(v) && v.every((x) => object(x) && item(x));

/** The first part of the file that isn't what a ReplayInput needs. A wrong one would rehearse something else in silence. */
function wrongPart(v: Value): string | undefined {
  const fields: Record<string, boolean> = {
    worker: typeof v["worker"] === "string" && workerOf(workerService(v["worker"])) === v["worker"],
    // The validators that production reads its settings with: a mistyped check would be one that is never run.
    settings: validSettings(v["settings"]),
    from: time(v["from"]),
    to: time(v["to"]) && time(v["from"]) && v["to"] >= v["from"] && v["to"] - v["from"] <= MAX_RANGE,
    hosts: Array.isArray(v["hosts"]) && v["hosts"].every(validHost),
    schedules: list(v["schedules"], (s) => text(s["cron"]) && time(s["modifiedAt"])),
    rows: list(v["rows"], (r) => text(r["cron"]) && time(r["at"]) && text(r["status"])),
    canary: Array.isArray(v["canary"]) && v["canary"].every(time),
    crashes: list(v["crashes"], (c) => minute(c["minute"]) && ["runs", "crashes", "interval"].every((k) => number(c[k])) &&
      object(c["variance"]) && number(c["variance"]["runs"]) && number(c["variance"]["crashes"])),
    edge: list(v["edge"], (r) => text(r["name"]) && minute(r["minute"]) &&
      ["edgeStatus", "originStatus", "count", "sampleInterval"].every((k) => number(r[k]))),
  };
  return Object.keys(fields).find((name) => !fields[name]);
}

/** What the rehearsal will read between `from` and `to`, or why the file can't rehearse anything. An empty result
 * from the wrong data would look like a healthy Worker. */
function inspect(input: ReplayInput): { error: string } | { lines: string[] } {
  const { from, to, hosts, settings: { checks } } = input;
  const inside = (at: number) => at >= from && at < to;
  const crons = input.schedules.map((s) => s.cron), names = hosts.map((h) => h.name);
  const stray = input.rows.find((r) => !crons.includes(r.cron));
  if (stray) return { error: `has runs of \`${stray.cron}\`, which is in none of its schedules` };
  const unknown = input.edge.find((r) => !names.includes(r.name));
  if (unknown) return { error: `has traffic rows of ${unknown.name}, which is no approved host` };

  const canary = new Set(input.canary.map(minuteOf).filter(inside)).size;
  if (checks.scheduled_job?.enabled && crons.length && !canary) {
    return { error: "has no run of the monitoring Worker between from and to, so no job could be called missed" };
  }
  const traffic = input.edge.filter((r) => inside(r.minute));
  const web = webOf(input);
  if (web && !traffic.length) return { error: "has no traffic rows between from and to, so no traffic check would run" };

  const runs = input.rows.filter((r) => inside(r.at));
  const crashes = new Set(input.crashes.map((c) => c.minute).filter(inside)).size;
  const lines = [`used: ${iso(from)} to ${iso(to)}`,
    ...crons.map((cron) => `runs of \`${cron}\`: ${runs.filter((r) => r.cron === cron).length}`),
    `monitoring Worker: its own run in ${canary} of ${Math.max(0, Math.ceil(to / MINUTE) - Math.ceil(from / MINUTE))} minutes`,
    `crash data: ${crashes} minutes`,
    ...names.map((name) => `traffic of ${name}: ${traffic.filter((r) => r.name === name).length} rows`)];
  if (web && checks.http_4xx_spike?.enabled) {
    const earlier = input.edge.reduce((first, r) => r.minute >= from - WEEK && r.minute < to - WEEK ? Math.min(first, r.minute) : first, Infinity);
    // A minute is compared with the five up to the same one a week earlier.
    const compared = earlier + WEEK + 4 * MINUTE;
    lines.push(`last week's traffic for the 4xx check: ${earlier === Infinity ? "no"
      : compared <= from + 4 * MINUTE ? "yes" : `only from ${iso(compared)}`}`);
  }
  if (!runs.length && !crashes) lines.push("warning: no run and no crash data of this Worker between from and to");
  // A Worker with hosts gets requests, so no crash data at all reads like data that was left out.
  if (checks.worker_crash?.enabled && hosts.length && !crashes) {
    lines.push("warning: no crash data between from and to, so the crash check can't raise anything");
  }
  const ends = lastTraffic(input);
  // The newest minute that gets judged is 3 minutes old.
  if (web && ends < minuteOf(to) - 3 * MINUTE) {
    lines.push(`warning: the traffic rows end at ${iso(ends)}, before "to": the traffic checks are rehearsed only up to there, and open incidents can't resolve past that point`);
  }
  return { lines };
}

export function main(args: readonly string[], print: (line: string) => void, fail: (line: string) => void): number {
  const [path, ...rest] = args;
  if (path === undefined || rest.length) { fail("Give one JSON file of recorded data."); return 1; }
  let data: unknown;
  try { data = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) {
    fail(error instanceof SyntaxError ? `${path} is not valid JSON.` : `${path} could not be read.`);
    return 1;
  }
  const wrong = object(data) ? wrongPart(data) : "content";
  if (wrong !== undefined) { fail(`${path} has a missing or malformed "${wrong}".`); return 1; }
  try {
    const input = data as unknown as ReplayInput;
    const read = inspect(input);
    if ("error" in read) { fail(`${path} ${read.error}.`); return 1; }
    for (const line of read.lines) fail(line);
    const alerts = replay(input);
    for (const a of alerts) print([a.at, a.kind, a.severity, a.text].filter(Boolean).join(" "));
    if (!alerts.length) print("no alerts");
  } catch (error) {
    fail(`${path} could not be replayed: ${error instanceof Error ? error.message : String(error)}.`);
    return 1;
  }
  return 0;
}

// Not when the test imports it. Node names the module by its real path, also when it was started through a symlink.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2), (line) => console.log(line), (line) => console.error(line));
}
