// Data-only wire contracts. Trusted apply and the Worker must accept the same combined bindings.
// No Node libraries, Cloudflare globals, runtime schema compilation or provider clients here.
import schema from "../../schema/monitoring.schema.json" with { type: "json" };
import events from "../../schema/monitoring-event.schema.json" with { type: "json" };
import releases from "../../schema/agent-release.schema.json" with { type: "json" };
import { distinctRoutingIds, type RoutingIds } from "../oneuptime/refs.js";
import { canonicalJson } from "./canonical-json.js";
import type { AgentObservationV1, DiagnosticsSettings, MonitoringMode, Settings } from "./types.js";
import { decodeWorkerBinding, MAX_WORKER_BINDINGS } from "./worker-bindings.js";

/** The monitoring Worker's name in Cloudflare. Monitoring manages it, so it may have no Worker file (src/checks/workers.ts). */
export const MONITORING_WORKER = "monitoring-worker";
/** A monitored Worker's service name; every other service is a droplet, named by its domain. */
export const workerService = (worker: string): string => `${worker}.worker.internal`;
export function workerOf(service: string): string | undefined {
  return /^([a-z0-9][a-z0-9-]{0,62})\.worker\.internal$/.exec(service)?.[1];
}
export const displayName = (service: string): string => workerOf(service) ?? service;

export interface ApprovedHost {
  name: string;
  zoneTag: string;
  probeUserAgents?: readonly string[];
  failurePaths?: readonly string[];
}
export interface WorkerNode {
  node: string;
  /** Present only for a node that runs the agent. */
  version?: string;
  configHash: string;
  workloads: string[];
  settings: Settings;
}
export interface ServiceConfig {
  service: string;
  generation: number;
  /** Only the root's reviewed environment; never inferred from a hostname or linked node. */
  environment?: "prod" | "staging" | "internal";
  mode: MonitoringMode;
  nodes: WorkerNode[];
  hosts: ApprovedHost[];
  /** Live services only. */
  routing?: RoutingIds;
  /** Live services only: the OneUptime ids of the people who own the service, sorted. Its incidents and alerts are theirs,
   * so OneUptime tells them, not the project's owners. Absent when not known: nothing else depends on it. */
  owners?: string[];
}
type ServiceGeneration = Pick<ServiceConfig, "service" | "generation">;
export type Tombstone = ServiceGeneration;
export interface WorkerConfigV1 {
  v: 1;
  /** Cloudflare account id. Present only when a Worker service is published. */
  account?: string;
  services: ServiceConfig[];
  tombstones: Tombstone[];
}
/** Secret binding, kept separate from WorkerConfigV1 and never returned in operator status. */
export interface VerifierMaterial extends ServiceGeneration { node: string; sha256: string }
export interface Deployment extends ServiceConfig { verifiers: Record<string, string> }
export interface SwitchProof { bootId: string; switchedAt: number }
export interface ActivationProof extends SwitchProof { node: string }
export type ConfigCommand = ServiceGeneration & { v: 1 } & (
  | { action: "prepare" | "restore" | "revoke" }
  | { action: "activate"; proofs: ActivationProof[] }
);

// Closed data validators, without compiling JSON schemas inside the isolate.
type Check = (x: unknown) => boolean;
const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const fields = (required: Record<string, Check>, optional: Record<string, Check> = {}): Check => (x) =>
  object(x) && Object.entries(required).every(([k, test]) => Object.hasOwn(x, k) && test(x[k])) &&
  Object.keys(x).every((k) => Object.hasOwn(required, k) || (Object.hasOwn(optional, k) && optional[k]!(x[k])));
const oneOf = (...options: unknown[]): Check => (x) => options.includes(x);
const array = (test: Check, limit: number): Check => (x) => Array.isArray(x) && x.length <= limit && x.every(test) && new Set(x).size === x.length;
const integer = (min: number, max = Number.MAX_SAFE_INTEGER): Check => (x) => typeof x === "number" && Number.isSafeInteger(x) && x >= min && x <= max;
const pct = (max: number): Check => (x) => typeof x === "number" && x >= 0 && x <= max;
const text = (pattern: RegExp, max: number): Check => (x) => typeof x === "string" && x.length <= max && pattern.test(x);
const domain = text(new RegExp(schema.definitions.domain.pattern), 253);
const workload = text(new RegExp(schema.definitions.workload.pattern), 127);
const digest = text(new RegExp(releases.definitions.digest.pattern), 64);
const version = text(new RegExp(releases.definitions.version.pattern), 32);
const id = text(new RegExp(events.definitions.id.pattern), 128);
const bool = oneOf(true, false), generation = integer(1), count = integer(0), severity = oneOf("critical", "major", "minor");
const features = array(oneOf(...events.definitions.heartbeat.properties.features.items.enum), 6);
const heartbeat = fields({ version, configHash: digest, bootId: id, telemetryDrops: count, recordingBytes: count, features });
const host = fields({ active: bool, signal: oneOf("memory_high", "request_stalled", "container_restart"), workload: (x) => x === "host" || workload(x) }, {
  taskId: id, exitCode: integer(0, 255), oom: bool, cpuPct: pct(100000), memoryPct: pct(100), release: id,
  traceIds: array(text(new RegExp(events.definitions.traceId.pattern), 32), 20), route: text(new RegExp(events.definitions.route.pattern), 200),
});
const envelope = fields({ v: oneOf(1), service: domain, node: domain, at: integer(0, 8640000000000000), id,
  kind: oneOf("heartbeat", "host"), payload: object });
/** How far a node's clock may run ahead of the receiver's. NTP keeps hosts well inside it; beyond it fails closed. */
export const MAX_CLOCK_SKEW_MS = 60_000;
/** Replay window: older events are refused, newer ones deduplicated by ID. */
const FRESHNESS_MS = 300_000;
export function observation(x: unknown, now: number): x is AgentObservationV1 {
  return object(x) && envelope(x) && typeof x.at === "number" && x.at <= now + MAX_CLOCK_SKEW_MS && x.at >= now - FRESHNESS_MS &&
    (x.kind === "heartbeat" ? heartbeat(x.payload) : host(x.payload));
}
const commandBase = { v: oneOf(1), service: domain, generation };
const command = fields({ ...commandBase, action: oneOf("prepare", "restore", "revoke") });
const proofs = array(fields({ node: domain, bootId: id, switchedAt: integer(0, 8640000000000000) }), 64);
const activation = fields({ ...commandBase, action: oneOf("activate"), proofs: (x) =>
  Array.isArray(x) && proofs(x) && new Set(x.map((p) => p.node)).size === x.length });
export function isCommand(x: unknown): x is ConfigCommand { return command(x) || activation(x); }

export function requestedFeatures(diagnostics: DiagnosticsSettings, reported: string[]): boolean {
  return features(reported) && reported.every((name) => {
    const setting = diagnostics[name as keyof DiagnosticsSettings];
    return typeof setting === "boolean" ? setting : setting?.enabled;
  });
}
/** G reports recent input, not every enabled listener. Idle traces, Docker and recordings
 * are evidence gaps, not failed enrollment. Host metrics have a periodic source of their own. */
export function readyFeatures(diagnostics: DiagnosticsSettings, reported: string[]): boolean {
  return requestedFeatures(diagnostics, reported) && (!diagnostics.host_metrics || reported.includes("host_metrics"));
}

const rule = { enabled: bool, severity }, minutes = integer(1, 1440), threshold = integer(1, 120);
export const settings = fields({
  checks: fields({}, {
    http_unavailable: fields({ ...rule, duration_minutes: minutes }),
    http_5xx: fields({ ...rule, window_minutes: minutes, min_ratio: (x) => x !== 0 && pct(1)(x), min_errors: integer(1, 1_000_000) }),
    brand_unreachable: fields(rule), http_4xx_spike: fields(rule), container_restart: fields(rule), memory_high: fields(rule),
    restart_loop: fields({ ...rule, restarts: threshold, window_minutes: minutes }), agent_silent: fields({ ...rule, minutes }),
    flapping: fields({ ...rule, failures: threshold, window_minutes: minutes }),
    scheduled_job: fields(rule, { failures: integer(1, 10) }),
    worker_crash: fields({ ...rule, window_minutes: integer(1, 60), min_ratio: (x) => x !== 0 && pct(1)(x), min_errors: integer(1, 1_000_000) }),
    schedule_removed: fields(rule),
  }),
  diagnostics: fields({}, { host_metrics: bool, docker_events: bool, container_logs: bool, gunicorn_logs: bool,
    traces: fields({ enabled: bool, slow_request_seconds: (x) => x !== 0 && pct(3600)(x) }),
    local_recording: fields({ enabled: bool, max_mb: integer(1, 500) }) }),
  incident: fields({ recovery_minutes: minutes }),
});
const cloudflareId = text(/^[a-f0-9]{32}$/, 32);
export const approved = fields({ name: domain, zoneTag: cloudflareId }, {
  probeUserAgents: array(text(/^[ -~]+$/, 200), 8),
  failurePaths: array(text(/^\/(?:[a-zA-Z_][a-zA-Z0-9_-]*(?:\/[a-zA-Z_][a-zA-Z0-9_-]*)*\/?)?$/, 200), 20),
});
const route = fields({ severityId: id, alertSeverityId: id, policyId: id });
const routes = fields({ critical: route, major: route, minor: route });
export function validRouting(ids: unknown): ids is RoutingIds {
  return routes(ids) && distinctRoutingIds(Object.values(ids as RoutingIds).flatMap((r) => [r.severityId, r.alertSeverityId, r.policyId]));
}
/** Distinct OneUptime user ids: at least one, at most this many. */
export const MAX_OWNERS = 32;
export const validOwners: Check = (x) => array(id, MAX_OWNERS)(x) && (x as string[]).length > 0 && distinctRoutingIds(x as string[]);
const service = fields({ service: domain, generation, mode: oneOf("live", "shadow"), hosts: array(approved, 128),
  nodes: array(fields({ node: domain, settings, configHash: digest, workloads: array(workload, 128) }, { version }), 64),
}, { environment: oneOf("prod", "staging", "internal"), routing: validRouting, owners: validOwners });
const config = fields({ v: oneOf(1), services: array(service, 128), tombstones: array(fields({ service: domain, generation }), 64) },
  { account: cloudflareId });
const verifiers = array(fields({ service: domain, node: domain, generation, sha256: digest }), 512);

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error("invalid deployment");
}
function parse(env: object, field: "MONITORING_CONFIG" | "MONITORING_VERIFIERS"): unknown {
  try { return JSON.parse(decodeWorkerBinding(env, field)); }
  catch { throw new Error("invalid deployment"); } // JSON syntax errors can include private input.
}
export function trust(env: object) {
  check(object(env) && Object.keys(env).length <= MAX_WORKER_BINDINGS);
  const data = parse(env, "MONITORING_CONFIG") as WorkerConfigV1;
  const keys = parse(env, "MONITORING_VERIFIERS") as VerifierMaterial[];
  check(config(data) && verifiers(keys));
  const read = env.OPERATOR_READ_SHA256, write = env.OPERATOR_WRITE_SHA256;
  check(digest(read) && digest(write) && read !== write);
  const deployments: Deployment[] = [];
  const names = new Set<string>();
  const ownership = new Map<string, string>();
  const identities = new Map<string, string>();
  const unused = new Set(keys);
  for (const s of data.services) {
    const peers = deployments.filter((d) => d.service === s.service);
    // An environment change requires retirement and a separate enrollment, even for
    // edge-only services or a switch between unspecified and a named environment.
    check(peers.length < 2 && peers.every((d) => d.generation !== s.generation && d.environment === s.environment));
    const root = s.nodes.find((n) => n.node === s.service);
    check(root && new Set(s.nodes.map((n) => n.node)).size === s.nodes.length);
    check(new Set(s.hosts.map((h) => h.name)).size === s.hosts.length);
    check((s.mode === "live") === !!s.routing && (!s.owners || s.mode === "live"));
    // A Worker has no droplet: it is its own only node, runs no agent, and is read through the account's API.
    if (workerOf(s.service) !== undefined) check(data.account && s.nodes.length === 1 && !root.version);
    const scoped: Record<string, string> = {};
    for (const name of [...s.nodes.map((n) => n.node), ...s.hosts.map((h) => h.name)]) {
      check(!ownership.has(name) || ownership.get(name) === s.service);
      ownership.set(name, s.service);
    }
    for (const n of s.nodes) {
      check(n.settings.incident.recovery_minutes === root.settings.incident.recovery_minutes);
      if (!n.version) continue;
      const key = keys.find((k) => k.service === s.service && k.node === n.node && k.generation === s.generation);
      check(key && unused.delete(key) && key.sha256 !== read && key.sha256 !== write);
      // configHash binds credentialGeneration. Also compare the visible node fields so a
      // reused hash cannot quietly broaden workloads or features in a second generation.
      const identity = canonicalJson([s.service, s.environment ?? null, s.mode, n]);
      check(!identities.has(key.sha256) || identities.get(key.sha256) === identity);
      identities.set(key.sha256, identity);
      scoped[n.node] = key.sha256;
    }
    deployments.push({ ...s, verifiers: scoped });
    names.add(s.service);
  }
  for (const t of data.tombstones) {
    check(!deployments.some((s) => s.service === t.service && s.generation === t.generation));
    names.add(t.service);
  }
  check(unused.size === 0 && names.size <= 64);
  return { deployments, names, tombstones: data.tombstones, account: data.account };
}

// Heartbeat values: the one rule set for the Worker's pipeline heartbeat (monitoring-worker/src/index.ts)
// and the bootstrap that creates them (src/monitoring/bootstrap.ts). Checks against the other bindings'
// values and digests stay with each caller: the Worker hashes with WebCrypto, the bootstrap with Node.

/** Reject obviously weak or header-unsafe values; independent random generation is a deploy requirement. */
export function heartbeatCredential(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{32,256}$/.test(value) && new Set(value.toLowerCase()).size >= 8;
}

/** The parsed heartbeat URL and its path key, or why the Worker must not ping with these values. */
export function heartbeatTarget(raw: unknown, origin: unknown, secret: unknown): { url: URL; pathSecret: string } | { problem: string } {
  if (!heartbeatCredential(secret)) return { problem: "the heartbeat secret is not a strong header value" };
  if (typeof raw !== "string" || raw.length > 2048 || !raw.startsWith("https://") || /[^\x21-\x7e]|[%@?#\\]/.test(raw)) {
    return { problem: "the heartbeat URL is not a plain HTTPS URL" };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { problem: "the heartbeat URL does not parse" };
  }
  if (url.port || url.origin !== origin) return { problem: "the heartbeat URL has a port or another origin" };
  // Compare the bare canonical origin above and reject path aliases before the fetch can normalize them.
  const startOfPath = raw.indexOf("/", "https://".length);
  if (startOfPath <= "https://".length) return { problem: "the heartbeat URL has no path" };
  const path = raw.slice(startOfPath);
  if (url.pathname !== path || !/^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]+$/.test(path)) return { problem: "the heartbeat URL path is not plain" };
  const pathSecret = path.slice(path.lastIndexOf("/") + 1);
  if (!heartbeatCredential(pathSecret)) return { problem: "the heartbeat URL does not end in a strong key" };
  if (url.href.toLowerCase().includes(secret.toLowerCase()) || secret.toLowerCase().includes(pathSecret.toLowerCase())) {
    return { problem: "the heartbeat secret and URL key overlap" };
  }
  return { url, pathSecret };
}
