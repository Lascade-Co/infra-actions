import type { EdgeDetails, EdgeHost, MissingPage, ObservationV1, Settings, Severity } from "../../src/monitoring/types.js";

export type { EdgeDetails, EdgeHost, MissingPage, ObservationV1, Settings, Severity };
export type EdgeObservation = Extract<ObservationV1, { kind: "edge" }>;

export interface ApprovedHost {
  name: string;
  zoneTag: string;
  /** Exact known synthetic user-agent signatures, scoped to this hostname. Never exclude by route alone. */
  probeUserAgents?: readonly string[];
  /** Reviewed, static route templates that also exactly match the request path, e.g. /webhook. */
  failurePaths?: readonly string[];
}

export interface ServiceTarget {
  root: string;
  hosts: readonly ApprovedHost[];
  settings: Settings;
}

/** Transient analytical group; never store these rows. Path-only groups supplement, not replace totals. */
export interface EdgeRow {
  name: string;
  /** Start of UTC minute, in epoch milliseconds. */
  minute: number;
  edgeStatus: number;
  originStatus: number;
  count: number;
  sampleInterval: number;
  /** A sampled count's variance, from Cloudflare's confidence range. Absent on an exact row, or when it gave no usable range. */
  variance?: number;
  requestSource?: string;
  userAgent?: string;
  path?: string;
  diagnostic?: boolean;
}

/** Per-service history keyed by minute. Baseline minutes retain their original (last week) timestamps. */
export type EdgeHistory = ReadonlyMap<number, EdgeObservation>;

export interface SanitisedSummary {
  /** Only approved hostnames; no raw requests, headers or user data. */
  hosts: readonly string[];
  responses: number;
  failures: number;
  app4xx: number;
  minutes: number;
  topRoutes: EdgeHost["topRoutes"];
  /** Some counts are Cloudflare's estimates from sampled requests. */
  estimated?: true;
  baseline?: { responses: number; app4xx: number };
  /** What the failing requests were, on an active symptom when Cloudflare said. */
  details?: EdgeDetails;
}

export interface Signal {
  key: string;
  active: boolean;
  severity: Severity;
  at: number;
  evidence: SanitisedSummary;
}

export interface EdgeDiagnostic {
  check: "http_4xx_spike";
  reason: "current_incomplete" | "baseline_incomplete" | "low_volume";
}

export interface GraphQLRequest {
  query: string;
  variables: Readonly<Record<string, unknown>>;
}

/** The caller owns the fixed provider URL and scoped token. It must pass the supplied signal to fetch. */
export type QueryGraphQL = (request: GraphQLRequest, signal: AbortSignal) => Promise<Response>;

/** What couldn't be read of a Worker. `worker_missing`: Cloudflare knows no Worker of that name. */
export type RunsIssue = "runs" | "crashes" | "schedules" | "worker_missing";
export type EdgeIssue = RunsIssue | "transport" | "rate_limited" | "http" | "invalid_response" | "truncated" | "budget" | "sampled" | "ambiguous";

export interface EdgeCollection {
  recent: EdgeObservation[];
  baseline: EdgeObservation[];
  /** Distinct redacted reasons only. Failure-path diagnostics never invalidate otherwise complete totals. */
  issues: EdgeIssue[];
  /** Service roots whose totals had sampled rows with no usable confidence range. Attributes the `sampled` data-quality reason. */
  readonly sampled?: readonly string[];
  readonly retryAfterMs?: number;
}
