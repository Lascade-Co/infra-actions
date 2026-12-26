// One word for how a service is doing, from its last 15 minutes of traffic, its log errors and its open incidents.
import type { Incident, ServiceStats, WorkerSummary } from "./types";

export type Tone = "bad" | "warn" | "ok" | "off";
export interface Health {
  tone: Tone;
  text: string;
}

export const NOT_MONITORED: Health = { tone: "off", text: "Not monitored" };
/** Fewer than this many log errors a day is normal noise. */
const LOG_ERRORS_A_DAY = 1000;

export function serviceHealth(s: ServiceStats | undefined, incidents: readonly Incident[], logErrors = 0): Health {
  if (incidents.length) return { tone: "bad", text: "Incident" };
  if (!s) return { tone: "off", text: "No data" };
  const requests = s.perMinute * 15;
  if (s.errors15 >= 5 && s.errors15 >= requests * 0.01) return { tone: "warn", text: "5xx high" };
  if (logErrors >= LOG_ERRORS_A_DAY) return { tone: "warn", text: "Log errors" };
  if (s.rejectedPerMinute >= 5 && s.rejectedPerMinute >= s.perMinute * 0.1) return { tone: "warn", text: "4xx high" };
  return { tone: "ok", text: "OK" };
}

export function workerHealth(w: WorkerSummary | undefined, incidents: readonly Incident[] = []): Health {
  if (incidents.length) return { tone: "bad", text: "Incident" };
  if (!w) return { tone: "off", text: "No data" };
  const runs = w.trend.reduce<number>((a, b) => a + (b ?? 0), 0) * (1440 / Math.max(1, w.trend.length));
  return w.errors24 >= 5 && w.errors24 >= runs * 0.01 ? { tone: "warn", text: "Errors" } : { tone: "ok", text: "OK" };
}

/** Problems first, then as given. */
export const urgency: Record<Tone, number> = { bad: 0, warn: 1, ok: 2, off: 3 };
