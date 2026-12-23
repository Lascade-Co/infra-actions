// Data-only monitoring contracts, mirrored by schema/{monitoring,agent-release,monitoring-event}.schema.json.
export type Severity = "minor" | "major" | "critical";
export type MonitoringMode = "shadow" | "live";

export interface CheckSettings {
  enabled: boolean;
  severity: Severity;
}

export interface Checks {
  http_unavailable?: CheckSettings & { duration_minutes: number };
  http_5xx?: CheckSettings & { window_minutes: number; min_ratio: number; min_errors: number };
  brand_unreachable?: CheckSettings;
  http_4xx_spike?: CheckSettings;
  container_restart?: CheckSettings;
  restart_loop?: CheckSettings & { restarts: number; window_minutes: number };
  memory_high?: CheckSettings;
  agent_silent?: CheckSettings & { minutes: number };
  flapping?: CheckSettings & { failures: number; window_minutes: number };
}

export interface DiagnosticsSettings {
  host_metrics?: boolean;
  docker_events?: boolean;
  container_logs?: boolean;
  gunicorn_logs?: boolean;
  traces?: { enabled: boolean; slow_request_seconds: number };
  local_recording?: { enabled: boolean; max_mb: number };
}

/** All sections are present; omit individual checks or diagnostics that do not apply. */
export interface Settings {
  checks: Checks;
  diagnostics: DiagnosticsSettings;
  incident: { recovery_minutes: number };
}

type PartialSettings<T> = T extends object ? { [K in keyof T]?: PartialSettings<T[K]> } : T;
export interface MonitoringOverrides extends PartialSettings<Settings> {
  profile?: string;
  mode?: MonitoringMode;
  service?: string;
  agent?: AgentPin;
  /** Exact stack/service label pairs. A supplied list replaces the previous list. */
  workloads?: string[];
}

/** The loader keeps the shorthand as written; it is normalized by the resolver. */
export type MonitoringInput = string | MonitoringOverrides;
export interface MonitoringProfile extends Settings {
  name: string;
  description?: string;
}

export interface AgentPin {
  version: string;
}
export interface AccountMonitoring {
  agent: AgentPin;
  /** The monitoring Worker's Custom Domain. Absent until monitoring-bootstrap has created it. */
  worker?: { hostname: string };
}
export type AgentArch = "linux-amd64" | "linux-arm64";
export interface ReleaseManifest {
  version: string;
  sha256: { "linux-amd64": string; "linux-arm64"?: string } | { "linux-amd64"?: string; "linux-arm64": string };
}

export interface HeartbeatPayload {
  version: string;
  configHash: string;
  bootId: string;
  features: Array<keyof DiagnosticsSettings>;
  telemetryDrops: number;
  recordingBytes: number;
}
export type HostSignal = "container_restart" | "memory_high" | "request_stalled";
export interface HostPayload {
  signal: HostSignal;
  active: boolean;
  /** An approved stack/service pair, or `host` for node-wide evidence. */
  workload: string;
  taskId?: string;
  exitCode?: number;
  oom?: boolean;
  cpuPct?: number;
  memoryPct?: number;
  traceIds?: string[];
  route?: string;
  release?: string;
}
export interface EdgeHost {
  name: string;
  ok: number;
  app4xx: number;
  blocked: number;
  rateLimited: number;
  aborted: number;
  failed: number;
  topRoutes: Array<{ route: string; failed: number }>;
  /** Only when Cloudflare estimated this host's minute from sampled requests; absent, every count is exact. */
  spread?: EdgeSpread;
}
/** How far sampled counts may be off: a variance per count (they add up across hosts and minutes), and the average
 * number of requests one recorded request stands for. */
export interface EdgeSpread { ok: number; app4xx: number; failed: number; interval: number }
export interface EdgePayload {
  minute: number;
  quality: "complete" | "idle" | "unknown";
  hosts: EdgeHost[];
  /** Only on the newest minute of a failing service: what the last `minutes` answered. */
  details?: EdgeDetails;
}
/** Counts leave out scans: clients that got 404 on many different paths. Never holds a client address or a raw path. */
export interface EdgeDetails {
  minutes: number;
  statuses: { status: number; count: number }[];
  routes: { host: string; route: string; status: number; count: number }[];
  scan?: { count: number; clients: number };
}
export interface TickPayload {
  generation: number;
  deadline: number;
}

interface Observation<K, P> {
  v: 1;
  id: string;
  service: string;
  node: string;
  /** UTC epoch milliseconds. */
  at: number;
  kind: K;
  payload: P;
}
export type AgentObservationV1 = Observation<"heartbeat", HeartbeatPayload> | Observation<"host", HostPayload>;
export type ObservationV1 = AgentObservationV1 | Observation<"edge", EdgePayload> | Observation<"tick", TickPayload>;

/** Returned only after durable acceptance. A recording window is UTC epoch milliseconds. */
export interface Receipt {
  accepted: true;
  pinWindow?: { from: number; to: number };
}
