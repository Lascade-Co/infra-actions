// The rehearsal for a Worker's checks, before it goes live: replays recorded days through the real reducer, minute by
// minute, and prints the alerts that would have been sent. It sends nothing, asks nothing of the network and needs no token.
//
// Run from monitoring-worker/ (plain node can't follow the sources' `.js` import paths, so bundle first):
//   npx esbuild scripts/replay.ts --bundle --platform=node --format=esm --outfile=dist/replay.mjs &&
//     node dist/replay.mjs replay-data/my-worker.json
// The file holds a ReplayInput as JSON, times in epoch milliseconds. Keep recorded data in replay-data/, which git ignores.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { CrashMinute, RunRecord, RunsPayload, ScheduleEntry } from "../../src/monitoring/types.js";
import { workerOf, workerService } from "../../src/monitoring/worker-contract.js";
import { alertDescription, alertTitle, incidentDescription, incidentTitle } from "../src/delivery-text.js";
import { settledEnd, windows } from "../src/edge.js";
import { initialState, reduce, reduceEdgeBatch, type Effect, type Transition } from "../src/episodes.js";
import { runsTarget } from "../src/runs-collect.js";
import { emptyRuns } from "../src/runs.js";
import type { ApprovedHost, EdgeObservation, EdgeRow, ServiceTarget, Settings, Severity } from "../src/types.js";

const MINUTE = 60_000;
const WEEK = 7 * 24 * 60 * MINUTE;
/** A run's record can be read once the run is this old. */
const RECORD_LAG = 3 * MINUTE;
/** As in runs-collect.ts: crashes are judged once a minute is this old. */
const CRASH_SETTLE = 5 * MINUTE;
/** A longer range is a mistake in the file, such as a time in the wrong unit, and would run for hours. */
const MAX_RANGE = 31 * 24 * 60 * MINUTE;

export interface ReplayInput { worker: string; settings: Settings; hosts: ApprovedHost[]; from: number; to: number;
  schedules: ScheduleEntry[]; rows: RunRecord[]; canary: number[]; crashes: CrashMinute[]; edge: EdgeRow[] }
export interface Alert { at: string; kind: "open" | "page" | "cancel" | "resolve"; severity?: Severity; text: string }

const minuteOf = (at: number) => Math.floor(at / MINUTE) * MINUTE;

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
  const [title, description] = effect.kind === "open" ? [incidentTitle(effect), incidentDescription(effect, "", "")]
    : [alertTitle(effect), alertDescription(effect, "", "", "")];
  return [title, description.split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(2)).join("; ")]
    .filter(Boolean).join(" | ");
}

export function replay(input: ReplayInput): Alert[] {
  const { settings, hosts, from } = input;
  const service = workerService(input.worker);
  const checks = settings.checks;
  // The coordinator's hasWeb rule, which it doesn't export.
  const web = hosts.length > 0 && !!(checks.http_unavailable?.enabled || checks.http_4xx_spike?.enabled ||
    checks.brand_unreachable?.enabled || checks.http_5xx?.enabled);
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
  const window = (minute: number): EdgeObservation => windows(traffic.get(minute) ?? [], [target], minute, true)[0]!;

  const alerts: Alert[] = [];
  let state = initialState(service, "live", web, emptyRuns());
  let wakeAt: number | null = null;
  /** `now`: when the coordinator would have done this, and so when it would have sent it. */
  const apply = (now: number, next: Transition) => {
    ({ state, wakeAt } = next);
    const at = new Date(now).toISOString();
    for (const e of next.effects) {
      if (e.kind === "open" || e.kind === "page") alerts.push({ at, kind: e.kind, severity: e.severity, text: textOf(e) });
      else if (e.kind === "cancel") alerts.push({ at, kind: e.kind, text: "cancelled" });
      else if (e.kind === "resolve") alerts.push({ at, kind: e.kind, text: e.reason });
    }
  };

  let last = from;
  for (let at = Math.ceil(from / MINUTE) * MINUTE; at <= input.to; at += MINUTE) {
    // The alarm: without hostnames nothing else would ever end an incident.
    while (wakeAt !== null && wakeAt <= at) {
      const deadline: number = wakeAt;
      const now = Math.max(deadline, last);
      apply(now, reduce(state, { v: 1, service, node: service, id: `tick:${deadline}`, kind: "tick", at: now,
        payload: { generation: state.generation, deadline } }, settings));
      if (wakeAt === deadline) break;
    }
    last = at;
    const minute = settledEnd(at) - MINUTE;
    // Only minutes that began after `from`, which stands for the activation.
    if (web && minute >= from) {
      // The same five minutes a week earlier that the collector reads, as far as the rows reach back.
      const baseline = [4, 3, 2, 1, 0].map((i) => minute - WEEK - i * MINUTE).filter((m) => m >= recorded).map(window);
      apply(at, reduceEdgeBatch(state, { recent: [window(minute)], baseline }, settings));
    }
    const read = runsTarget(service, settings, state.runs, from, at, []);
    if (!read) continue;
    const seen = at - RECORD_LAG + 1, end = minuteOf(at) - CRASH_SETTLE;
    const payload: RunsPayload = {
      since: from,
      records: { from: read.from, canary: between(canary, (m) => m, minuteOf(read.from), seen),
        rows: between(rows, (r) => r.at, read.from, seen) },
      crashes: { end, minutes: between(crashes, (m) => m.minute, end - read.crashMinutes * MINUTE, end) },
      ...(read.readSchedules ? { schedules: input.schedules } : {}),
    };
    apply(at, reduce(state, { v: 1, kind: "runs", service, node: service, id: `runs:${at}`, at, payload }, settings));
  }
  return alerts;
}

type Value = Record<string, unknown>;
const object = (v: unknown): v is Value => !!v && typeof v === "object" && !Array.isArray(v);
const number = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const text = (v: unknown) => typeof v === "string";
const list = (v: unknown, item: (value: Value) => boolean) => Array.isArray(v) && v.every((x) => object(x) && item(x));

/** The first part of the file that isn't what a ReplayInput needs. A wrong one would rehearse something else in silence. */
function wrongPart(v: Value): string | undefined {
  const settings = v["settings"];
  const fields: Record<string, boolean> = {
    worker: typeof v["worker"] === "string" && workerOf(workerService(v["worker"])) === v["worker"],
    settings: object(settings) && object(settings["checks"]) && object(settings["incident"]) && number(settings["incident"]["recovery_minutes"]),
    from: number(v["from"]),
    to: number(v["to"]) && number(v["from"]) && v["to"] >= v["from"] && v["to"] - v["from"] <= MAX_RANGE,
    hosts: list(v["hosts"], (h) => text(h["name"]) && text(h["zoneTag"])),
    schedules: list(v["schedules"], (s) => text(s["cron"]) && number(s["modifiedAt"])),
    rows: list(v["rows"], (r) => text(r["cron"]) && number(r["at"]) && text(r["status"])),
    canary: Array.isArray(v["canary"]) && v["canary"].every(number),
    crashes: list(v["crashes"], (c) => ["minute", "runs", "crashes", "interval"].every((k) => number(c[k])) &&
      object(c["variance"]) && number(c["variance"]["runs"]) && number(c["variance"]["crashes"])),
    edge: list(v["edge"], (r) => text(r["name"]) && ["minute", "edgeStatus", "originStatus", "count", "sampleInterval"].every((k) => number(r[k]))),
  };
  return Object.keys(fields).find((name) => !fields[name]);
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
    for (const a of replay(data as unknown as ReplayInput)) print([a.at, a.kind, a.severity, a.text].filter(Boolean).join(" "));
  } catch (error) {
    fail(`${path} could not be replayed: ${error instanceof Error ? error.message : String(error)}.`);
    return 1;
  }
  return 0;
}

// Not when the test imports it.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2), (line) => console.log(line), (line) => console.error(line));
}
