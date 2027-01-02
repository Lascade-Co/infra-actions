// The requests of each site's newest settled minute, as OneUptime metrics for its dashboards. The numbers are the ones the
// checks already read, so this asks Cloudflare for nothing. Best effort: a minute that fails to send is a gap in a graph
// and never touches a check, an incident or the pipeline heartbeat.
import { displayName } from "../../src/monitoring/worker-contract.js";
import type { EdgeHost } from "../../src/monitoring/types.js";
import { settledEnd } from "./edge.js";
import type { EdgeObservation } from "./types.js";

const MINUTE = 60_000, SEND_MS = 4_000;

/** Metric name -> what it counts of one host's minute. */
const METRICS: Record<string, { description: string; count(h: EdgeHost): number }> = {
  "site.requests": { description: "Requests per minute", count: (h) => h.ok + h.app4xx + h.blocked + h.rateLimited + h.aborted + h.failed },
  "site.errors": { description: "Requests per minute that failed with a server error (5xx)", count: (h) => h.failed },
  "site.rejected": { description: "Requests per minute the application rejected (4xx)", count: (h) => h.app4xx + (h.notFound ?? 0) },
};

/** The OTLP body for the minute that settled at the cron `at`, or null when it has nothing. Every host of a site that was
 * read has a value, zero included, so a quiet site draws a line and only a minute that could not be read is a gap. */
export function trafficMetrics(recent: readonly EdgeObservation[], at: number): object | null {
  const minute = settledEnd(at) - MINUTE;
  const timeUnixNano = `${minute + MINUTE}000000`;
  const resourceMetrics = recent.filter((e) => e.payload.minute === minute && e.payload.quality !== "unknown" && e.payload.hosts.length).map((e) => ({
    resource: { attributes: [{ key: "service.name", value: { stringValue: displayName(e.service) } }] },
    scopeMetrics: [{ scope: { name: "monitoring-worker" }, metrics: Object.entries(METRICS).map(([name, { description, count }]) => ({
      name, description,
      gauge: { dataPoints: e.payload.hosts.map((h) => ({ timeUnixNano, asInt: String(count(h)), attributes: [{ key: "site.host", value: { stringValue: h.name } }] })) },
    })) }],
  }));
  return resourceMetrics.length ? { resourceMetrics } : null;
}

export interface TrafficEnv { ONEUPTIME_ORIGIN?: string | undefined; TELEMETRY_OTLP_TOKEN?: string | undefined }

/** Never throws. True when sent, or when there is nothing to send or nowhere to send it. */
export async function sendTraffic(env: TrafficEnv, recent: readonly EdgeObservation[], at: number): Promise<boolean> {
  const { ONEUPTIME_ORIGIN: origin, TELEMETRY_OTLP_TOKEN: token } = env;
  const body = trafficMetrics(recent, at);
  if (!origin || !token || !body) return true;
  try {
    const url = new URL("/otlp/v1/metrics", origin);
    if (url.protocol !== "https:") return false;
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-oneuptime-token": token },
      body: JSON.stringify(body), signal: AbortSignal.timeout(SEND_MS), redirect: "manual" });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}
