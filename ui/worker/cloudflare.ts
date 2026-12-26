// Cloudflare's GraphQL analytics: how the account's own Workers run. The API allows 300 queries per five minutes for
// each token or user, and the monitoring Worker, whose token this is, uses most of that. So this site asks to be counted
// against the account's own budget instead, and leaves the monitoring Worker's alone.
import type { Range, WorkerStats, WorkerSummary } from "../src/live/types";
import { RANGES } from "../src/live/types";
import type { Env, Outside } from "./env";
import { mean, shrink, sum, toSeries, windowFor } from "./series";
import type { Site } from "./site";
import { ask, SourceError } from "./source";

const NAME = "Cloudflare";
const BUCKET: Record<Range, string> = { "1h": "datetimeMinute", "6h": "datetimeFiveMinutes", "24h": "datetimeFifteenMinutes", "7d": "datetimeHour" };

interface Row {
  sum?: { requests?: number; errors?: number; subrequests?: number };
  quantiles?: { cpuTimeP50?: number; cpuTimeP99?: number };
  dimensions?: { at?: string; status?: string; scriptName?: string };
}

export class Cloudflare {
  constructor(
    private readonly env: Env,
    private readonly site: Site,
    private readonly out: Outside,
  ) {}
  get on(): boolean {
    return !!(this.env.ANALYTICS_TOKEN && this.site.accountId);
  }

  private async query(fields: string, variables: Record<string, unknown>): Promise<Record<string, Row[]>> {
    const answer = (await ask(NAME, this.out, "https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: { "content-type": "application/json", "x-rate-limit-type": "account-based", authorization: `Bearer ${this.env.ANALYTICS_TOKEN}` },
      body: JSON.stringify({
        query: `query InfraUi($account: string!, $workers: [string!], $from: string!, $to: string!) { viewer { accounts(filter: { accountTag: $account }) { ${fields} } } }`,
        variables: { account: this.site.accountId, ...variables },
      }),
    })) as { data?: { viewer?: { accounts?: Array<Record<string, Row[]>> } }; errors?: unknown[] } | null;
    const account = answer?.data?.viewer?.accounts?.[0];
    // Errors come with HTTP 200. Most often: a token without Account Analytics Read.
    if (answer?.errors?.length || !account) throw new SourceError(`${NAME} refused this query.`);
    return account;
  }

  async worker(name: string, range: Range): Promise<WorkerStats> {
    const w = windowFor(RANGES[range], this.out.now());
    const filter = "filter: { datetime_geq: $from, datetime_lt: $to, scriptName_in: $workers, isPreview: 0 }";
    const { series = [], outcomes = [] } = await this.query(
      `series: workersInvocationsAdaptive(limit: 1000, ${filter}) { sum { requests errors subrequests } quantiles { cpuTimeP50 cpuTimeP99 } dimensions { at: ${BUCKET[range]} } }
       outcomes: workersInvocationsAdaptive(limit: 50, ${filter}) { sum { requests } dimensions { status } }`,
      { workers: [name], from: new Date(w.start).toISOString(), to: new Date(w.end).toISOString() },
    );
    const minutes = w.step / 60_000;
    const of = (value: (r: Row) => number | undefined) => series.map((r) => [Date.parse(r.dimensions?.at ?? ""), value(r) ?? NaN] as const);
    // Cloudflare lists only the buckets that had a run: the others were quiet, not missing.
    const rate = (value: (r: Row) => number | undefined) => {
      const s = toSeries(of(value), w, (v) => sum(v) / minutes);
      return { ...s, values: s.values.map((v) => v ?? 0) };
    };
    return {
      requests: rate((r) => r.sum?.requests),
      errors: rate((r) => r.sum?.errors),
      runs: {
        subrequests: rate((r) => r.sum?.subrequests),
        // Microseconds.
        cpuTypical: toSeries(of((r) => (r.quantiles?.cpuTimeP50 ?? NaN) / 1000), w, mean),
        cpuSlow: toSeries(of((r) => (r.quantiles?.cpuTimeP99 ?? NaN) / 1000), w, mean),
        outcomes: outcomes.map((r) => ({ status: r.dimensions?.status ?? "unknown", requests: r.sum?.requests ?? 0 })).sort((a, b) => b.requests - a.requests),
      },
    };
  }

  async workers(): Promise<WorkerSummary[]> {
    const names = [...this.site.workers].sort();
    if (!names.length) return [];
    const w = windowFor(RANGES["24h"], this.out.now());
    const recent = w.end - 2 * w.step;
    const { rows = [] } = await this.query(
      `rows: workersInvocationsAdaptive(limit: 10000, filter: { datetime_geq: $from, datetime_lt: $to, scriptName_in: $workers, isPreview: 0 }) { sum { requests errors } dimensions { scriptName at: ${BUCKET["24h"]} } }`,
      { workers: names, from: new Date(w.start).toISOString(), to: new Date(w.end).toISOString() },
    );
    return names.map((name) => {
      const own = rows.filter((r) => r.dimensions?.scriptName === name);
      const points = own.map((r) => [Date.parse(r.dimensions?.at ?? ""), r.sum?.requests ?? 0] as const);
      const trend = toSeries(points, w, (v) => sum(v) / (w.step / 60_000)).values.map((v) => v ?? 0);
      return {
        name,
        perMinute: sum(points.filter(([at]) => at >= recent).map((p) => p[1])) / ((w.end - recent) / 60_000),
        errors24: sum(own.map((r) => r.sum?.errors ?? 0)),
        trend: shrink(trend, 32),
      };
    });
  }
}
