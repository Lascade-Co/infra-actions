// What the site's backend (../../worker) answers and the pages read. Types and small pure tables
// only: both sides import this file.

import type { PlanView } from "../../../src/output/plan-view.js";

export const RANGES = {
  "1h": { ms: 3_600_000, step: 60_000, interval: "Minute", label: "1 hour" },
  "6h": { ms: 21_600_000, step: 300_000, interval: "FiveMinutes", label: "6 hours" },
  "24h": { ms: 86_400_000, step: 900_000, interval: "FifteenMinutes", label: "24 hours" },
  "7d": { ms: 604_800_000, step: 3_600_000, interval: "Hour", label: "7 days" },
} as const;
export type Range = keyof typeof RANGES;
export const isRange = (s: unknown): s is Range => typeof s === "string" && Object.hasOwn(RANGES, s);

/** Evenly spaced values from `start` (ms), one per `step` (ms). null is a bucket nothing was recorded for. */
export interface Series {
  start: number;
  step: number;
  values: Array<number | null>;
}

/** One panel's data, or why it has none. "off": its credential is not set. "failed": the source did not answer. */
export type Part<T> = { ok: true; data: T } | { ok: false; why: "off" | "failed"; message: string };

export interface ServiceStats {
  /** As monitoring names it: the droplet's name, or a Worker's. */
  name: string;
  /** Requests per minute over the last 15 settled minutes. */
  perMinute: number;
  /** Answered 5xx in those 15 minutes. */
  errors15: number;
  /** 4xx per minute over those 15 minutes. */
  rejectedPerMinute: number;
  /** Requests per minute over the range. */
  trend: Array<number | null>;
}
export interface TrafficOverview {
  /** Requests per minute, every monitored service together. */
  requests: Series;
  /** 5xx per minute. */
  errors: Series;
  services: ServiceStats[];
}
export interface Incident {
  id: string;
  title: string;
  /** The service it is about, when the title names one. */
  service: string | null;
  severity: string | null;
  openedAt: string;
  open: boolean;
  url: string;
}
export interface IncidentSummary {
  open: Incident[];
  /** Opened in the last seven days, newest first. */
  recent: Incident[];
}
/** Logged errors of the last 24 hours, by service. */
export type LogCounts = Record<string, number>;

export interface Overview {
  at: string;
  traffic: Part<TrafficOverview>;
  incidents: Part<IncidentSummary>;
  logs: Part<LogCounts>;
}

export interface Traffic {
  requests: Series;
  errors: Series;
  rejected: Series;
  /** Requests per minute of each hostname over the range, busiest first. */
  hosts: Array<{ host: string; perMinute: number }>;
}
export interface RouteStats {
  route: string;
  requests: number;
  errors: number;
  /** Average response time in ms. */
  avgMs: number;
  /** Share of all the app's response time, 0 to 1. */
  share: number;
}
export interface AppStats {
  /** Average response time in ms. */
  duration: Series;
  routes: RouteStats[];
}
export interface LogLine {
  at: string;
  text: string;
  workload: string | null;
}
export interface LogGroup {
  text: string;
  count: number;
  last: string;
  workload: string | null;
}
export interface Logs {
  /** The newest errors of the last 24 hours. */
  latest: LogLine[];
  groups: LogGroup[];
  /** How many lines the groups were made from. */
  read: number;
  /** There were more lines than were read. */
  more: boolean;
}
export interface SlowTrace {
  id: string;
  name: string;
  at: string;
  ms: number;
  status: string | null;
  url: string;
}
export interface HostStats {
  /** Percent, 0 to 100. */
  cpu: Series | null;
  memory: Series | null;
  disk: Series | null;
  /** Mbps on the public interface. */
  netIn: Series | null;
  netOut: Series | null;
}
export interface HostNow {
  cpu: number | null;
  memory: number | null;
}
export interface WorkerStats {
  /** Per minute, from the monitoring Worker: errors are 5xx answers. With `runs`: every run, and runs that crashed. */
  requests: Series;
  errors: Series;
  /** Only Cloudflare itself knows these: null when this site has no token to ask it. */
  runs: {
    /** ms */
    cpuTypical: Series;
    cpuSlow: Series;
    /** Subrequests per minute. */
    subrequests: Series;
    outcomes: Array<{ status: string; requests: number }>;
  } | null;
}
export interface WorkerSummary {
  name: string;
  perMinute: number;
  /** Failed runs, or 5xx answers, in the last 24 hours. */
  errors24: number;
  trend: Array<number | null>;
}

export interface Status {
  email: string;
  oneuptime: boolean;
  digitalocean: boolean;
  cloudflare: boolean;
  github: boolean;
}

export interface PullRequestAsk {
  path: string;
  /** The file as this page was built with it; null when it is new. */
  original: string | null;
  /** The new text; null removes the file. */
  text: string | null;
  reason: string;
}
export interface PullRequestMade {
  url: string;
  number: number;
}

/** One open pull request on the infra repo. */
export interface OpenPull {
  number: number;
  title: string;
  author: string;
  updatedAt: string;
  draft: boolean;
}
/** A pull request with the plan its check left on it. */
export interface PullPlan {
  number: number;
  title: string;
  state: "open" | "closed" | "merged";
  url: string;
  /** Its check has written the plan comment. */
  commented: boolean;
  /** null: no comment yet, or one without the plan's data (an older one, or one too long to hold it). */
  plan: PlanView | null;
  plannedAt: string | null;
  /** Planned at an older commit than the pull request's last. */
  stale: boolean;
}
