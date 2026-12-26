// OneUptime: traffic, app routes, error logs, slow traces and incidents. Reads only.
//
// Shapes from OneUptime's API reference (POST /api/<model>/get-list and /aggregate, auth by the ApiKey header) and the
// types of @oneuptime/common 18.0.0. What the telemetry holds:
//   - site.requests / site.errors (5xx) / site.rejected (4xx): one gauge a minute per hostname, zero included
//     (monitoring-worker/src/traffic.ts). A minute with no point could not be read.
//   - infra.http.requests / errors / duration (ms, summed): deltas by http.route, from the droplet's agent.
//   - logs: masked error lines from the agent. Spans: a sample of slow and failed requests.
import type { AppStats, Incident, IncidentSummary, LogCounts, LogGroup, LogLine, Logs, Overview, Range, RouteStats, Series, ServiceStats, SlowTrace, Traffic, WorkerStats, WorkerSummary } from "../src/live/types";
import { RANGES } from "../src/live/types";
import type { Env, Outside } from "./env";
import { mean, round, shrink, sum, toSeries, windowFor, type Window } from "./series";
import type { Site } from "./site";
import { ask, part, SourceError } from "./source";

type Row = Record<string, unknown>;
type Interval = (typeof RANGES)[Range]["interval"] | "Total";

const MINUTE = 60_000;
const DAY = 86_400_000;
const SERVICE = "resource.service.name";
const HOST = "resource.host.name";
const ERROR_LEVEL = 17;
const LOG_LINES = 500;
const NAME = "OneUptime";

const iso = (ms: number): string => new Date(ms).toISOString();
/** OneUptime wraps ids and dates as { _type, value }. */
const plain = (v: unknown): unknown => (v && typeof v === "object" && "_type" in v && "value" in v ? (v as { value: unknown }).value : v);
const str = (v: unknown): string => {
  const p = plain(v);
  return typeof p === "string" ? p : typeof p === "number" ? String(p) : "";
};
const attribute = (row: Row, key: string): string => str((row.attributes as Row | undefined)?.[key]);
const time = (v: unknown): number => Date.parse(str(v));

export class OneUptime {
  constructor(
    private readonly env: Env,
    private readonly site: Site,
    private readonly out: Outside,
  ) {}

  get on(): boolean {
    return !!(this.env.ONEUPTIME_API_KEY && this.site.oneuptime);
  }
  private get dashboard(): string {
    return `${this.site.oneuptime!.url}/dashboard/${this.site.oneuptime!.projectId}`;
  }

  private async post(path: string, body: unknown): Promise<Row[]> {
    const { ONEUPTIME_API_KEY: key, ONEUP_ACCESS_CLIENT_ID: id, ONEUP_ACCESS_CLIENT_SECRET: secret } = this.env;
    const answer = await ask(NAME, this.out, `${this.site.oneuptime!.url}/api${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ApiKey: key!,
        ...(id && secret ? { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret } : {}),
      },
      body: JSON.stringify(body),
    });
    const rows = (answer as { data?: unknown } | null)?.data;
    if (!Array.isArray(rows)) throw new SourceError(`${NAME} sent an answer this site can't read.`);
    return rows.filter((r): r is Row => !!r && typeof r === "object");
  }

  private list(model: string, limit: number, query: Row, select: string[], sort: Row): Promise<Row[]> {
    return this.post(`/${model}/get-list?skip=0&limit=${limit}`, { query, select: Object.fromEntries(select.map((s) => [s, true])), sort });
  }

  private sumMetric(metric: string, w: Pick<Window, "start" | "end">, interval: Interval, by: string[], attributes: Row = {}): Promise<Row[]> {
    // The end is exclusive here and inclusive there.
    const [start, end] = [iso(w.start), iso(w.end - 1)];
    return this.post("/metrics/aggregate", {
      aggregateBy: {
        aggregateColumnName: "value",
        aggregationType: "Sum",
        aggregationTimestampColumnName: "time",
        aggregationInterval: interval,
        startTimestamp: start,
        endTimestamp: end,
        query: { name: metric, time: { _type: "InBetween", startValue: start, endValue: end }, ...(Object.keys(attributes).length ? { attributes } : {}) },
        ...(by.length ? { groupByAttributeKeys: by } : {}),
        limit: 10_000,
        skip: 0,
      },
    });
  }

  /** Everything the Overview and the map colour by. Its parts fail one by one. */
  async overview(range: Range): Promise<Overview> {
    const now = this.out.now();
    const [traffic, incidents, logs] = await Promise.all([
      part(NAME, this.on, () => this.trafficOverview(range, now)),
      part(NAME, this.on, () => this.incidents(now)),
      part(NAME, this.on, () => this.logCounts(now)),
    ]);
    return { at: iso(now), traffic, incidents, logs };
  }

  private async trafficOverview(range: Range, now: number) {
    const { interval, step } = RANGES[range];
    const w = windowFor(RANGES[range], now);
    const recent = windowFor({ ms: 15 * MINUTE, step: MINUTE }, now);
    const [requests, errors, requests15, errors15, rejected15] = await Promise.all([
      this.sumMetric("site.requests", w, interval, [SERVICE]),
      this.sumMetric("site.errors", w, interval, []),
      ...["site.requests", "site.errors", "site.rejected"].map((m) => this.sumMetric(m, recent, "Total", [SERVICE])),
    ]) as [Row[], Row[], Row[], Row[], Row[]];
    const perMinute = (v: number) => v / (step / MINUTE);
    const point = (r: Row) => [time(r.timestamp), Number(r.value)] as const;
    const byService = new Map<string, Row[]>();
    for (const r of requests) {
      const name = attribute(r, SERVICE);
      if (name) byService.set(name, [...(byService.get(name) ?? []), r]);
    }
    const totals = (rows: Row[]) => {
      const m = new Map<string, number>();
      for (const r of rows) m.set(attribute(r, SERVICE), (m.get(attribute(r, SERVICE)) ?? 0) + Number(r.value));
      return m;
    };
    const [req, err, rej] = [totals(requests15), totals(errors15), totals(rejected15)];
    const services = [...new Set([...byService.keys(), ...req.keys()])].filter(Boolean).map(
      (name): ServiceStats => ({
        name,
        perMinute: round((req.get(name) ?? 0) / 15),
        errors15: Math.round(err.get(name) ?? 0),
        rejectedPerMinute: round((rej.get(name) ?? 0) / 15),
        trend: shrink(toSeries((byService.get(name) ?? []).map(point), w, (v) => perMinute(sum(v))).values, 32),
      }),
    );
    services.sort((a, b) => b.perMinute - a.perMinute || (a.name < b.name ? -1 : 1));
    const total = (rows: Row[]): Series => toSeries(rows.map(point), w, (v) => perMinute(sum(v)));
    return { requests: total(requests), errors: total(errors), services };
  }

  /** The last 30 days' incidents, so that one left open for weeks still shows. */
  private async incidents(now: number): Promise<IncidentSummary> {
    const [rows, states, severities] = await Promise.all([
      this.list("incident", 1000, { createdAt: { _type: "GreaterThan", value: iso(now - 30 * DAY) } },
        ["title", "createdAt", "declaredAt", "currentIncidentStateId", "incidentSeverityId"], { createdAt: "DESC" }),
      this.list("incident-state", 50, {}, ["name", "isResolvedState", "createdAt"], { createdAt: "ASC" }),
      this.list("incident-severity", 50, {}, ["name", "createdAt"], { createdAt: "ASC" }),
    ]);
    const resolved = new Set(states.filter((s) => s.isResolvedState === true).map((s) => str(s._id)));
    if (!resolved.size) throw new SourceError(`${NAME} did not say which incidents are resolved.`);
    const severity = new Map(severities.map((s) => [str(s._id), str(s.name)]));
    const known = (name: string | undefined) => (name && (this.site.droplets.has(name) || this.site.workers.has(name)) ? name : null);
    const all = rows.map((r): Incident => {
      const title = str(r.title);
      return {
        id: str(r._id),
        title,
        // The coordinator titles every incident "<service>: what happened".
        service: known(/^([^\s:]+): /.exec(title)?.[1]),
        severity: severity.get(str(r.incidentSeverityId)) ?? null,
        openedAt: str(r.declaredAt) || str(r.createdAt),
        open: !resolved.has(str(r.currentIncidentStateId)),
        url: `${this.dashboard}/incidents/${encodeURIComponent(str(r._id))}`,
      };
    });
    return { open: all.filter((i) => i.open), recent: all.filter((i) => Date.parse(i.openedAt) >= now - 7 * DAY) };
  }

  /** Logs can't be grouped by an attribute, only by OneUptime's own service id: the traffic's rows tell whose it is. */
  private async logCounts(now: number): Promise<LogCounts> {
    const w = { start: now - DAY, end: now };
    const [rows, names] = await Promise.all([
      this.post("/logs/aggregate", {
        aggregateBy: {
          aggregateColumnName: "severityNumber",
          aggregationType: "Count",
          aggregationTimestampColumnName: "time",
          aggregationInterval: "Total",
          startTimestamp: iso(w.start),
          endTimestamp: iso(w.end),
          query: {
            time: { _type: "InBetween", startValue: iso(w.start), endValue: iso(w.end) },
            severityNumber: { _type: "GreaterThanOrEqual", value: ERROR_LEVEL },
          },
          groupBy: { primaryEntityId: true },
          limit: 1000,
          skip: 0,
        },
      }),
      this.sumMetric("site.requests", { start: now - 60 * MINUTE, end: now }, "Total", [SERVICE, "oneuptime.service.id"]),
    ]);
    const name = new Map(names.map((r) => [attribute(r, "oneuptime.service.id"), attribute(r, SERVICE)]));
    const counts: LogCounts = {};
    for (const r of rows) {
      const service = name.get(str(r.primaryEntityId)) || "other";
      counts[service] = (counts[service] ?? 0) + Number(r.value);
    }
    return counts;
  }

  async traffic(service: string, range: Range): Promise<Traffic> {
    const { interval, step } = RANGES[range];
    const w = windowFor(RANGES[range], this.out.now());
    const of = { [SERVICE]: service };
    const [requests, errors, rejected] = await Promise.all([
      this.sumMetric("site.requests", w, interval, ["site.host"], of),
      this.sumMetric("site.errors", w, interval, [], of),
      this.sumMetric("site.rejected", w, interval, [], of),
    ]);
    const series = (rows: Row[]): Series =>
      toSeries(rows.map((r) => [time(r.timestamp), Number(r.value)] as const), w, (v) => sum(v) / (step / MINUTE));
    const hosts = new Map<string, number>();
    for (const r of requests) hosts.set(attribute(r, "site.host"), (hosts.get(attribute(r, "site.host")) ?? 0) + Number(r.value));
    const minutes = (w.end - w.start) / MINUTE;
    return {
      requests: series(requests),
      errors: series(errors),
      rejected: series(rejected),
      hosts: [...hosts].map(([host, n]) => ({ host, perMinute: round(n / minutes) })).sort((a, b) => b.perMinute - a.perMinute),
    };
  }

  /** The Workers the monitoring Worker watches. It sends their hostnames' traffic under the Worker's name. */
  async workers(): Promise<WorkerSummary[]> {
    const { interval, step } = RANGES["24h"];
    const now = this.out.now();
    const w = windowFor(RANGES["24h"], now);
    const [trend, recent, errors] = (await Promise.all([
      this.sumMetric("site.requests", w, interval, [SERVICE]),
      this.sumMetric("site.requests", windowFor({ ms: 15 * MINUTE, step: MINUTE }, now), "Total", [SERVICE]),
      this.sumMetric("site.errors", w, "Total", [SERVICE]),
    ])) as [Row[], Row[], Row[]];
    return [...this.site.workers].sort().flatMap((name): WorkerSummary[] => {
      const own = (rows: Row[]) => rows.filter((r) => attribute(r, SERVICE) === name);
      const total = (rows: Row[]) => sum(own(rows).map((r) => Number(r.value)));
      if (!own(trend).length) return [];
      const points = own(trend).map((r) => [time(r.timestamp), Number(r.value)] as const);
      return [{ name, perMinute: round(total(recent) / 15), errors24: Math.round(total(errors)), trend: shrink(toSeries(points, w, (v) => sum(v) / (step / MINUTE)).values, 32) }];
    });
  }

  async worker(name: string, range: Range): Promise<WorkerStats> {
    const { requests, errors, hosts } = await this.traffic(name, range);
    if (!hosts.length) throw new SourceError("The monitoring Worker has sent nothing about this Worker in this time. Its file turns that on.");
    return { requests, errors, runs: null };
  }

  /** null when the droplet's app reports no routes. */
  async app(host: string, range: Range): Promise<AppStats | null> {
    const { interval } = RANGES[range];
    const w = windowFor(RANGES[range], this.out.now());
    const of = { [HOST]: host };
    const by = (metric: string, every: Interval, keys: string[]) => this.sumMetric(metric, w, every, keys, of);
    const [ms, n, routeMs, routeN, routeErrors] = await Promise.all([
      by("infra.http.duration", interval, []),
      by("infra.http.requests", interval, []),
      by("infra.http.duration", "Total", ["http.route"]),
      by("infra.http.requests", "Total", ["http.route"]),
      by("infra.http.errors", "Total", ["http.route"]),
    ]);
    if (!routeN.length) return null;
    const requestsAt = new Map(n.map((r) => [time(r.timestamp), Number(r.value)]));
    const averages = ms.flatMap((r) => {
      const at = time(r.timestamp), count = requestsAt.get(at) ?? 0;
      return count > 0 ? [[at, Number(r.value) / count] as const] : [];
    });
    const total = (rows: Row[]) => {
      const m = new Map<string, number>();
      for (const r of rows) m.set(attribute(r, "http.route"), (m.get(attribute(r, "http.route")) ?? 0) + Number(r.value));
      return m;
    };
    const [spent, count, failed] = [total(routeMs), total(routeN), total(routeErrors)];
    const all = sum([...spent.values()]) || 1;
    const routes = [...count].filter(([, requests]) => requests > 0).map(([route, requests]): RouteStats => {
      const t = spent.get(route) ?? 0;
      return { route: route || "unknown", requests, errors: failed.get(route) ?? 0, avgMs: round(t / requests), share: round(t / all) };
    });
    routes.sort((a, b) => b.share - a.share || b.requests - a.requests);
    return { duration: toSeries(averages, w, mean), routes: routes.slice(0, 12) };
  }

  async logs(host: string): Promise<Logs> {
    const rows = await this.list("logs", LOG_LINES,
      {
        time: { _type: "GreaterThan", value: iso(this.out.now() - DAY) },
        severityNumber: { _type: "GreaterThanOrEqual", value: ERROR_LEVEL },
        attributes: { [HOST]: host },
      },
      ["time", "body", "attributes"], { time: "DESC" });
    const lines = rows.map((r): LogLine => ({ at: str(r.time), text: str(r.body).slice(0, 2000), workload: attribute(r, "infra.workload") || null }));
    return { latest: lines.slice(0, 50), groups: groupLines(lines).slice(0, 20), read: lines.length, more: lines.length >= LOG_LINES };
  }

  async traces(host: string, range: Range): Promise<SlowTrace[]> {
    const start = this.out.now() - RANGES[range].ms;
    const rows = await this.list("span", 10,
      { startTime: { _type: "GreaterThan", value: iso(start) }, parentSpanId: "", attributes: { [HOST]: host } },
      ["name", "startTime", "durationUnixNano", "traceId", "attributes"], { durationUnixNano: "DESC" });
    return rows.map((r) => {
      const at = time(r.startTime);
      // A search around the trace: the dashboard's own address for a single trace is not documented.
      const search = new URLSearchParams({ search: `@infra.request_id:${attribute(r, "infra.request_id")}`, range: "Custom", start: iso(at - 5 * MINUTE), end: iso(at + 5 * MINUTE) });
      return {
        id: str(r.traceId),
        name: str(r.name),
        at: str(r.startTime),
        ms: Math.round(Number(plain(r.durationUnixNano)) / 1e6),
        status: attribute(r, "http.response.status_code") || null,
        url: `${this.dashboard}/traces?${search}`,
      };
    });
  }
}

/** Lines that differ only in their numbers, ids and quoted values are one error. */
export const fingerprint = (text: string): string =>
  text
    .replace(/https?:\/\/[^\s'"]+/g, (u) => u.replace(/\?.*$/, ""))
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27}\b|\b[0-9a-f]{12,}\b/gi, "…")
    .replace(/\d+(?:\.\d+)?/g, "#")
    .trim();

export function groupLines(lines: LogLine[]): LogGroup[] {
  const groups = new Map<string, LogGroup>();
  // Newest first, so the first line of a group is its latest.
  for (const l of lines) {
    const key = `${l.workload ?? ""}\n${fingerprint(l.text)}`;
    const g = groups.get(key);
    if (g) g.count++;
    else groups.set(key, { text: l.text, count: 1, last: l.at, workload: l.workload });
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || (a.last < b.last ? 1 : -1));
}
