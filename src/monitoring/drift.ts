// The operator reader only projects bounded, aggregate data into drift reports. No
// provider writes, SSH or filesystem access, and no response/transport errors escape it.
import releases from "../../schema/agent-release.schema.json" with { type: "json" };
import events from "../../schema/monitoring-event.schema.json" with { type: "json" };
import { monitoredMembers, type DesiredState, type MonitoredMember } from "../core/desired.js";
import type { RunContext } from "../core/plan.js";
import { HEARTBEAT_FRESH_MS, retainedOnly, targetOf, type AgentObserved } from "./plan.js";
import { workerHostnames } from "./resolve.js";
import { compare, driftSummary, type LegacyIncident, type ShadowCoverage, type ShadowRecord } from "./shadow-report.js";
import type { DiagnosticsSettings } from "./types.js";
import { MAX_CLOCK_SKEW_MS, readyFeatures, requestedFeatures } from "./worker-contract.js";

const DNS = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const BEARER = /^[a-zA-Z0-9._~+/-]{32,256}={0,2}$/;
const CURSOR = /^\d{1,16}(?:\.\d{1,16}){3}$/;
const PAGE_SIZE = 64, MAX_PAGES = 32, MAX_RECORDS = 2000, MAX_SERVICES = 64;
const MAX_BYTES = 128 * 1024;
const READ_BUDGET_MS = 25_000;
/** Run data is proven to have arrived minutes after the runs, never at once: only more than this is behind. */
const RUNS_LATE_MS = 15 * 60_000;
const SHADOW_WINDOW_MS = 8 * 24 * 60 * 60_000;
const FEATURES = events.definitions.heartbeat.properties.features.items.enum;
const BOOT_ID = new RegExp(events.definitions.id.pattern);
const VERSION = new RegExp(releases.definitions.version.pattern);
const DELIVERY_CODES = new Set(["refused", "request_failed", "internal", "hold_ambiguous", "hold_unreliable", "incident_unknown",
  "incident_mismatch", "incident_deleted", "states_unusable", "human_closure", "incident_ack_covered", "page_covered_by_ack",
  "cancel_nothing_sent", "absent_after_quiet", "link_pending", "ack_cleanup_pending", "owners_refused"]);
const DELIVERY_KINDS = new Set(["open", "note", "page", "resolve", "cancel", "sync"]);

export interface LegacyShadowRead {
  (services: readonly { service: string; environment: string }[], window: { from: number; to: number }, signal: AbortSignal):
    Promise<readonly LegacyIncident[] | undefined>;
}

interface Evictions { expired: number; overflow: number; gapOverflow: number; orphaned: number }
interface ShadowDrift {
  expected: number;
  snapshots: number;
  evictions?: Evictions;
  comparison?: string[];
  comparisonEvidence?: { coveredServices: number; availability: number | null; unknownPeriods: number };
}
export interface MonitoringDrift {
  services: number;
  statusAvailable: number;
  uninstalledDeployments: number;
  modeMismatches: number;
  versionMismatches: number;
  configMismatches: number;
  unknownAgents: number;
  missingHeartbeats: number;
  staleHeartbeats: number;
  missingHostMetrics: number;
  unexpectedFeatureReports: number;
  optionalInputsUnobserved: number;
  pendingEnrollment: number;
  prepared: number;
  retained: number;
  cronGaps: number;
  pipelineGaps: number;
  /** Schedules of monitored Workers that Cloudflare didn't let the monitoring Worker read. */
  unreadableSchedules: number;
  /** Services whose Worker checks are behind: late run records, unreadable schedules or a missing Worker, not which. */
  runGaps: number;
  queued: number;
  suspended: number;
  skippedReopens: number;
  deliveryHistory: number;
  /** Removed agents whose recordings and state were kept for manual deletion. Informational only. */
  retainedData?: number;
  /** Services whose live writer is closing out open incidents before a switch to shadow, the longest such
   * wait so far, and the effects still draining. A close-out that does not finish holds that switch. */
  closingOut?: { services: number; longestMs: number; draining: number };
  shadow?: ShadowDrift;
}

type Dict = Record<string, unknown>;
const object = (v: unknown): v is Dict => typeof v === "object" && v !== null && !Array.isArray(v);
const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const generation = (n: unknown): n is number => count(n) && n > 0;
const six = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const plus = (a: number, b: number) => Math.min(Number.MAX_SAFE_INTEGER, a + b);

interface Cohort { service: string; root?: MonitoredMember; nodes: MonitoredMember[] }
function cohorts(desired: DesiredState, observed: AgentObserved): Cohort[] {
  const groups = new Map<string, Cohort>();
  for (const node of monitoredMembers(desired)) {
    const { service } = node.monitoring;
    const group = groups.get(service) ?? { service, nodes: [] };
    if (node.name === service) group.root = node;
    if (node.monitoring.needsAgent && node.monitoring.version) group.nodes.push(node);
    groups.set(service, group);
  }
  for (const item of observed.inventory?.values() ?? []) {
    // A finished retained-data removal has no agent or Worker slot left to read.
    if (item.managed && !retainedOnly(item) && !groups.has(item.service)) groups.set(item.service, { service: item.service, nodes: [] });
  }
  return [...groups.values()].sort((a, b) => a.service.localeCompare(b.service));
}

function urlHostname(value: string | undefined): string | undefined {
  try { return value ? new URL(value).hostname.toLowerCase().replace(/\.$/, "") : undefined; }
  catch { return undefined; }
}
function operatorOrigin(raw: string, desired: DesiredState): string | undefined {
  // Match the literal spelling, before URL parsing could normalize ports, numeric IPs,
  // Unicode, encoded hostnames, empty queries or trailing dots.
  const host = /^https:\/\/([a-z0-9.-]+)\/?$/.exec(raw)?.[1];
  if (!host || !DNS.test(host) || host.endsWith(".localhost")) return undefined;
  const names = new Set<string>();
  const add = (name: string | undefined) => { if (name) names.add(name.toLowerCase().replace(/\.$/, "")); };
  add(urlHostname(desired.account.oneuptime?.url));
  add(urlHostname(desired.account.cloudflare.team_domain));
  for (const node of desired.droplets) {
    for (const name of [node.name, node.sshHostname, node.vpcHostname, node.monitoring?.service, urlHostname(node.web?.origin),
      ...(node.web?.hostnames ?? []), ...(node.monitoring?.hosts ?? [])]) add(name);
  }
  for (const node of desired.unmanaged) add(node.name);
  for (const name of workerHostnames(desired)) add(name);
  return names.has(host) ? undefined : `https://${host}`;
}

type Reply = { status: 200; data: unknown } | { status: 409 } | undefined;
type ReadOperator = (path: "/v1/status" | "/v1/shadow", service: string, cursor?: string) => Promise<Reply>;
function operatorReader(ctx: RunContext, origin: string, token: string, deadline: AbortSignal): ReadOperator {
  return async (path, service, cursor) => {
    if (!DNS.test(service) || deadline.aborted) return undefined;
    const url = new URL(path, origin);
    url.searchParams.set("service", service);
    if (path === "/v1/shadow") url.searchParams.set("limit", String(PAGE_SIZE));
    if (cursor !== undefined) url.searchParams.set("cursor", cursor);
    try {
      const signal = AbortSignal.any([deadline, AbortSignal.timeout(4_000)]);
      const response = await ctx.fetch(url.href, {
        method: "GET", redirect: "manual", signal,
        headers: { accept: "application/json", "cache-control": "no-store", authorization: `Bearer ${token}` },
      });
      const length = response.headers.get("content-length");
      if (response.redirected || response.status !== 200 ||
          !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "") ||
          !/(?:^|,)\s*no-store\s*(?:,|$)/i.test(response.headers.get("cache-control") ?? "") ||
          (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES))) {
        await response.body?.cancel();
        return !response.redirected && response.status === 409 ? { status: 409 } : undefined;
      }
      if (!response.body) return undefined;
      const reader = response.body.getReader();
      try {
        const bytes = new Uint8Array(MAX_BYTES);
        let size = 0;
        for (;;) {
          if (signal.aborted) return undefined;
          const chunk = await reader.read();
          if (chunk.done) break;
          if (size + chunk.value.byteLength > MAX_BYTES) return undefined;
          bytes.set(chunk.value, size);
          size += chunk.value.byteLength;
        }
        return { status: 200, data: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size))) as unknown };
      } finally {
        try { await reader.cancel(); } finally { reader.releaseLock(); }
      }
    } catch { return undefined; }
  };
}

interface Beat { version: string; configHash: string; at: number; telemetryDrops: number; features: string[] }
interface Status {
  installed: boolean;
  generation: number | null;
  mode: "live" | "shadow" | null;
  pipeline: { at: number; healthy: boolean } | null;
  candidate: boolean;
  closingOut: { since: number; draining: number } | null;
  runs: { through: number | null; unreadable: number } | null;
  heartbeats: Map<string, Beat>;
  lastProcessedMinute: number | null;
  queued: number;
  skippedReopens: number;
  suspended: boolean;
  deliveryHistory: boolean;
}
const timestamp = (n: unknown, now: number): n is number => count(n) && n <= now;

function readBeats(value: unknown, now: number): Map<string, Beat> | undefined {
  if (!object(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length > 64) return undefined;
  const beats = new Map<string, Beat>();
  for (const [node, beat] of entries) {
    if (!DNS.test(node) || !object(beat) || typeof beat.version !== "string" || beat.version.length > 32 || !VERSION.test(beat.version) ||
        !six(beat.configHash) || !timestamp(beat.at, now + MAX_CLOCK_SKEW_MS) || !count(beat.telemetryDrops) || !count(beat.recordingBytes) ||
        typeof beat.bootId !== "string" || beat.bootId.length > events.definitions.id.maxLength || !BOOT_ID.test(beat.bootId) ||
        !Array.isArray(beat.features) || beat.features.length > FEATURES.length || new Set(beat.features).size !== beat.features.length ||
        !beat.features.every((feature) => typeof feature === "string" && FEATURES.includes(feature))) return undefined;
    beats.set(node, { version: beat.version, configHash: beat.configHash, at: beat.at, telemetryDrops: beat.telemetryDrops, features: beat.features });
  }
  return beats;
}

function validDelivery(value: unknown, now: number): boolean {
  return object(value) && Object.keys(value).length === 4 && typeof value.code === "string" && DELIVERY_CODES.has(value.code) &&
    typeof value.kind === "string" && DELIVERY_KINDS.has(value.kind) && timestamp(value.at, now) && count(value.attempts);
}

function statusOf(value: unknown, now: number): Status | undefined {
  if (!object(value)) return undefined;
  const { generation: gen, installed, activeHash, highWater, revision, mode, candidate, pipeline, heartbeats,
    lastProcessedMinute, queued, skippedReopens, suspended, delivery, closingOut, runs } = value;
  if (typeof installed !== "boolean" || !count(highWater) || !count(revision) || !count(queued) || !count(skippedReopens) || typeof suspended !== "boolean" ||
      !(gen === null ? mode === null && activeHash === null : generation(gen) && gen <= highWater && six(activeHash) && (mode === "live" || mode === "shadow")) ||
      !(candidate === null || (object(candidate) && generation(candidate.generation) && candidate.generation === highWater && candidate.generation !== gen &&
        six(candidate.hash) && timestamp(candidate.preparedAt, now) && readBeats(candidate.heartbeats, now) !== undefined)) ||
      !(pipeline === null || (object(pipeline) && timestamp(pipeline.at, now) && typeof pipeline.healthy === "boolean")) ||
      !(lastProcessedMinute === null || timestamp(lastProcessedMinute, now)) || (delivery != null && !validDelivery(delivery, now)) ||
      // Additive: an older Worker omits it. Present, it names the prepared generation being switched to.
      !(closingOut == null || (object(closingOut) && closingOut.generation === highWater && timestamp(closingOut.since, now) &&
        count(closingOut.draining))) ||
      // Additive too, and null for a droplet's service.
      !(runs == null || (object(runs) && (runs.through === null || timestamp(runs.through, now)) && (runs.readAt === null || timestamp(runs.readAt, now)) &&
        count(runs.unreadable)))) return undefined;
  const beats = readBeats(heartbeats, now);
  if (!beats || (gen === null && beats.size)) return undefined;
  return { installed, generation: gen as Status["generation"], mode: mode as Status["mode"], candidate: candidate !== null,
    pipeline: pipeline as Status["pipeline"], heartbeats: beats, lastProcessedMinute, queued, skippedReopens, suspended, deliveryHistory: delivery != null,
    closingOut: closingOut == null ? null : { since: closingOut.since as number, draining: closingOut.draining as number },
    runs: runs == null ? null : { through: runs.through as number | null, unreadable: runs.unreadable as number } };
}

interface ShadowPage { records: ShadowRecord[]; coverage: ShadowCoverage; evictions: Evictions; revision: number; next: string | null }
function shadowRecord(value: unknown, service: string, environment: string): ShadowRecord | undefined {
  if (!object(value)) return undefined;
  const { start, end, generation: gen, evidenceQuality, severity, wouldPage, pages, checks } = value;
  if (value.service !== service || value.environment !== environment || !count(gen) || !count(start) ||
      !(end === null || count(end) && end >= start) || !Array.isArray(value.legacyIncidentIds) ||
      !value.legacyIncidentIds.every((id) => typeof id === "string")) return undefined;
  const base = { service, environment, generation: gen, start, end, legacyIncidentIds: [] };
  if (evidenceQuality === "unknown") {
    return severity === null && wouldPage === false ? { ...base, evidenceQuality, severity, wouldPage } : undefined;
  }
  // Before the first incident a quality gap carries incident generation zero.
  if (gen === 0 || (evidenceQuality !== "complete" && evidenceQuality !== "partial") ||
      (severity !== "critical" && severity !== "major" && severity !== "minor") || typeof wouldPage !== "boolean" ||
      (pages !== undefined && !count(pages)) || (checks !== undefined && (!Array.isArray(checks) || !checks.every((c) => typeof c === "string")))) return undefined;
  return { ...base, evidenceQuality, severity, wouldPage, ...(pages === undefined ? {} : { pages }), ...(checks === undefined ? {} : { checks }) };
}

function shadowPage(value: unknown, gen: number, service: string, environment: string): ShadowPage | undefined {
  if (!object(value) || value.generation !== gen) return undefined;
  const { coverage, evictions, revision, records, nextCursor } = value;
  if (!count(revision) || !Array.isArray(records) || records.length > PAGE_SIZE ||
      !(nextCursor === null || typeof nextCursor === "string" && CURSOR.test(nextCursor) && records.length > 0) ||
      !object(coverage) || coverage.service !== service || coverage.environment !== environment ||
      !object(evictions) || !count(evictions.expired) || !count(evictions.overflow) || !count(evictions.gapOverflow) || !count(evictions.orphaned)) return undefined;
  const { from, through } = coverage;
  if (!(from === null && through === null || count(from) && count(through) && through >= from)) return undefined;
  const parsed = records.map((row) => shadowRecord(row, service, environment));
  if (parsed.some((r) => r === undefined)) return undefined;
  return { revision, coverage: { service, environment, from, through },
    evictions: { expired: evictions.expired, overflow: evictions.overflow, gapOverflow: evictions.gapOverflow, orphaned: evictions.orphaned },
    records: parsed as ShadowRecord[], next: nextCursor };
}

type ShadowSnapshot = Pick<ShadowPage, "coverage" | "evictions" | "records">;
async function readShadowAttempt(read: ReadOperator, gen: number, service: string, environment: string): Promise<ShadowSnapshot | "stale" | undefined> {
  let cursor: string | undefined, first: ShadowPage | undefined;
  const seen = new Set<string>();
  const records: ShadowRecord[] = [];
  for (let requests = 0; requests < MAX_PAGES; requests++) {
    const reply = await read("/v1/shadow", service, cursor);
    if (reply?.status === 409 && cursor !== undefined) return "stale";
    const page = reply?.status === 200 ? shadowPage(reply.data, gen, service, environment) : undefined;
    if (!page || records.length + page.records.length > MAX_RECORDS) return undefined;
    if (!first) first = page;
    if (first.revision !== page.revision || first.coverage.from !== page.coverage.from || first.coverage.through !== page.coverage.through ||
        (Object.keys(first.evictions) as (keyof Evictions)[]).some((k) => first!.evictions[k] !== page.evictions[k])) return undefined;
    records.push(...page.records);
    if (page.next === null) return { records, coverage: first.coverage, evictions: first.evictions };
    if (seen.has(page.next)) return undefined;
    seen.add(page.next);
    cursor = page.next;
  }
  return undefined;
}

async function readShadow(read: ReadOperator, gen: number, service: string, environment: string): Promise<ShadowSnapshot | undefined> {
  const first = await readShadowAttempt(read, gen, service, environment);
  if (first !== "stale") return first;
  // Start with no cursor, records or metadata. Each attempt has the same page/record
  // caps (at most 64 requests total) and still shares the operator read deadline.
  const retry = await readShadowAttempt(read, gen, service, environment);
  return retry === "stale" ? undefined : retry;
}

/** Whether `through` should move: only a Worker whose schedules are read. For crashes alone it stays where it was, and a
 * failed crash read already shows through `pipeline.healthy`. */
function expectsRuns(root: MonitoredMember | undefined): boolean {
  const c = root?.monitoring.settings.checks;
  return root?.kind === "worker" && !!(c?.scheduled_job?.enabled || c?.schedule_removed?.enabled);
}

function expectsEdgeProgress(root: MonitoredMember | undefined): boolean {
  const monitoring = root?.monitoring;
  if (!monitoring?.hosts.length) return false;
  // Match Coordinator.hasWeb: hosts alone do not schedule an edge collection.
  const c = monitoring.settings.checks;
  return !!(c.http_unavailable?.enabled || c.http_4xx_spike?.enabled || c.brand_unreachable?.enabled || c.http_5xx?.enabled);
}

/** An independent, approved pin is mandatory as well as both private Drift inputs. No default pin. */
export async function observeDrift(ctx: RunContext, desired: DesiredState, observed: AgentObserved, trustedOperatorOrigin: string,
    legacyShadow?: LegacyShadowRead): Promise<MonitoringDrift | undefined> {
  if (ctx.mode !== "drift" || ctx.allowWrites) return undefined;
  const groups = cohorts(desired, observed);
  if (groups.length === 0) return undefined;
  const shadowGroups = groups.filter((c) => c.root?.monitoring?.mode === "shadow");
  const retained = [...observed.inventory?.values() ?? []].filter((e) => e.managed && retainedOnly(e)).length;
  const out: MonitoringDrift = { services: groups.length, statusAvailable: 0, uninstalledDeployments: 0, modeMismatches: 0, versionMismatches: 0,
    configMismatches: 0, unknownAgents: 0, missingHeartbeats: 0, staleHeartbeats: 0, missingHostMetrics: 0, unexpectedFeatureReports: 0,
    optionalInputsUnobserved: 0, pendingEnrollment: 0, prepared: 0, retained: 0, cronGaps: 0, pipelineGaps: 0, unreadableSchedules: 0, runGaps: 0,
    queued: 0, suspended: 0, skippedReopens: 0, deliveryHistory: 0,
    ...(retained ? { retainedData: retained } : {}),
    ...(shadowGroups.length ? { shadow: { expected: shadowGroups.length, snapshots: 0 } } : {}) };
  const origin = ctx.secrets.has("MONITORING_DRIFT_ORIGIN")
    ? operatorOrigin(ctx.secrets.require("MONITORING_DRIFT_ORIGIN"), desired) : undefined;
  const token = ctx.secrets.has("MONITORING_DRIFT_READ_TOKEN") ? ctx.secrets.require("MONITORING_DRIFT_READ_TOKEN") : undefined;
  if (!origin || origin !== trustedOperatorOrigin || !token || !BEARER.test(token) || groups.length > MAX_SERVICES) {
    out.unknownAgents = groups.reduce((n, c) => n + c.nodes.length, 0);
    return out;
  }
  const budget = new AbortController();
  const timer = setTimeout(() => budget.abort(), READ_BUDGET_MS);
  try {
    return await measureDrift(ctx, observed, groups, out, operatorReader(ctx, origin, token, budget.signal), budget.signal, legacyShadow);
  } finally {
    clearTimeout(timer);
  }
}

async function beforeDeadline<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  let stop!: () => void;
  const expired = new Promise<undefined>((resolve) => { stop = () => resolve(undefined); });
  signal.addEventListener("abort", stop, { once: true });
  try {
    const result = await Promise.race([read(), expired]);
    return signal.aborted ? undefined : result;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

async function measureDrift(ctx: RunContext, observed: AgentObserved, groups: Cohort[], out: MonitoringDrift,
    read: ReadOperator, deadline: AbortSignal, legacyShadow?: LegacyShadowRead): Promise<MonitoringDrift> {
  const snapshots: ShadowSnapshot[] = [];
  let telemetryDrops = 0, telemetryBeats = 0;
  // Prioritize status; one long shadow history cannot make another service's status unavailable.
  const shadowReads: Array<{ group: Cohort; generation: number }> = [];
  for (const group of groups) {
    const reply = await read("/v1/status", group.service);
    const readAt = ctx.now().getTime();
    const status = reply?.status === 200 ? statusOf(reply.data, readAt) : undefined;
    if (!status?.installed) {
      if (status) out.uninstalledDeployments++;
      out.unknownAgents += group.nodes.length;
      continue;
    }
    out.statusAvailable++;
    if (status.deliveryHistory) out.deliveryHistory++;
    out.queued = plus(out.queued, status.queued);
    out.skippedReopens = plus(out.skippedReopens, status.skippedReopens);
    if (status.suspended) out.suspended++;
    if (status.candidate) out.prepared++;
    if (status.closingOut) {
      const c = out.closingOut ??= { services: 0, longestMs: 0, draining: 0 };
      c.services++;
      c.longestMs = Math.max(c.longestMs, readAt - status.closingOut.since);
      c.draining = plus(c.draining, status.closingOut.draining);
    }
    const root = group.root;
    const mode = root?.monitoring?.mode;
    if (status.generation !== null) {
      if (!mode) out.retained++;
      else if (mode !== status.mode) out.modeMismatches++;
      if (status.pipeline === null || readAt - status.pipeline.at > HEARTBEAT_FRESH_MS) out.cronGaps++;
      if (status.pipeline?.healthy === false || (expectsEdgeProgress(root) && (status.lastProcessedMinute === null ||
          readAt - status.lastProcessedMinute > HEARTBEAT_FRESH_MS))) out.pipelineGaps++;
      if (status.runs && expectsRuns(root)) {
        const { through, unreadable } = status.runs;
        out.unreadableSchedules = plus(out.unreadableSchedules, unreadable);
        // The status doesn't say since when the service is active, so nothing proven yet counts too.
        if (through === null || readAt - through > RUNS_LATE_MS) out.runGaps++;
      }
      if (mode === "shadow" && status.mode === "shadow") shadowReads.push({ group, generation: status.generation });
    } else if (mode) {
      // No active deployment: even an edge-only cohort is pending.
      out.modeMismatches++;
    }
    for (const node of group.nodes) {
      const enrollment = observed.inventory?.get(node.name);
      const known = enrollment?.managed && !enrollment.unknown && !enrollment.tombstone && enrollment.service === group.service && count(enrollment.credentialGeneration);
      const beat = status.heartbeats.get(node.name);
      if (status.generation === null || !beat || (known && !enrollment.deployed)) out.pendingEnrollment++;
      if (!beat) { if (status.generation !== null) out.missingHeartbeats++; continue; }
      const { monitoring } = node;
      if (readAt - beat.at > HEARTBEAT_FRESH_MS) out.staleHeartbeats++;
      else {
        const diagnostics = monitoring.settings.diagnostics;
        if (!requestedFeatures(diagnostics, beat.features)) out.unexpectedFeatureReports++;
        else if (!readyFeatures(diagnostics, beat.features)) out.missingHostMetrics++;
        // G only reports recent inputs. Absence of an enabled optional input is diagnostic
        // coverage, not an enrollment failure or evidence that a site is down.
        out.optionalInputsUnobserved += FEATURES.filter((feature) => {
          const setting = diagnostics[feature as keyof DiagnosticsSettings];
          return feature !== "host_metrics" && (typeof setting === "boolean" ? setting : setting?.enabled) && !beat.features.includes(feature);
        }).length;
        if (mode === "shadow" && status.mode === "shadow") { telemetryDrops = plus(telemetryDrops, beat.telemetryDrops); telemetryBeats++; }
      }
      if (beat.version !== monitoring.version) out.versionMismatches++;
      if (known) {
        if (beat.configHash !== targetOf(monitoring, enrollment).configHash) out.configMismatches++;
      } else out.unknownAgents++;
    }
  }
  for (const { group, generation: gen } of shadowReads) {
    const snapshot = await readShadow(read, gen, group.service, group.root?.env ?? "unspecified");
    if (snapshot) snapshots.push(snapshot);
  }
  const shadow = out.shadow;
  if (!shadow) return out;
  shadow.snapshots = snapshots.length;
  if (snapshots.length !== shadow.expected) return out;
  const evictions = shadow.evictions = { expired: 0, overflow: 0, gapOverflow: 0, orphaned: 0 };
  const keys = Object.keys(evictions) as (keyof Evictions)[];
  for (const snapshot of snapshots) for (const k of keys) evictions[k] = plus(evictions[k], snapshot.evictions[k]);
  if (!legacyShadow) return out;

  const window = { from: Math.max(0, observed.at - SHADOW_WINDOW_MS), to: observed.at };
  const coverage = snapshots.map((s) => s.coverage);
  try {
    const services = coverage.map(({ service, environment }) => ({ service, environment }));
    const legacy = await beforeDeadline(deadline, () => legacyShadow(services, window, deadline));
    // Undefined means the source could not read a complete set (a genuine empty set is []).
    if (!Array.isArray(legacy) || legacy.length > MAX_RECORDS ||
        !legacy.every((l) => coverage.some((c) => c.service === l.service && c.environment === l.environment))) return out;
    const result = compare(snapshots.flatMap((s) => s.records), legacy, { coverage, window });
    shadow.comparisonEvidence = {
      coveredServices: coverage.filter(({ from, through }) => from !== null && through !== null &&
        Math.min(through, window.to) > Math.max(from, window.from)).length,
      availability: result.availability,
      unknownPeriods: result.unknown,
    };
    shadow.comparison = driftSummary(result, { caps: { ...evictions,
      telemetryDrops: telemetryBeats > 0 && telemetryBeats === shadowReads.reduce((n, { group }) => n + group.nodes.length, 0) ? telemetryDrops : null,
    } });
  } catch { /* Unavailable: never expose legacy provider detail or count it as an empty read. */ }
  return out;
}

function shadowEvidenceIncomplete(shadow: ShadowDrift): boolean {
  const evidence = shadow.comparisonEvidence;
  return !shadow.comparison || !evidence || evidence.coveredServices < shadow.expected || evidence.availability !== 1 || evidence.unknownPeriods > 0;
}

export function monitoringDriftLines(r: MonitoringDrift | undefined): string[] {
  if (!r) return ["Monitoring runtime: unavailable (no status read)"];
  const unknown = r.services - r.statusAvailable;
  return [
    r.statusAvailable ? `Monitoring runtime: ${r.statusAvailable} of ${r.services} service statuses available (${unknown} unknown)`
      : `Monitoring runtime: unavailable (${unknown} service statuses unknown)`,
    ...(r.statusAvailable ? [
      `Mode mismatches: ${r.modeMismatches}; agent version mismatches: ${r.versionMismatches}; config mismatches: ${r.configMismatches}`,
      `Missing heartbeats: ${r.missingHeartbeats}; stale heartbeats: ${r.staleHeartbeats}; pending enrollments: ${r.pendingEnrollment}`,
      `Missing required host metrics: ${r.missingHostMetrics}; unexpected feature reports: ${r.unexpectedFeatureReports}; optional inputs not recently observed: ${r.optionalInputsUnobserved}`,
      `Prepared cohorts: ${r.prepared}; retained cohorts without config: ${r.retained}; cron gaps: ${r.cronGaps}; pipeline gaps: ${r.pipelineGaps}`,
      ...(r.unreadableSchedules || r.runGaps ? [`Worker schedules that can't be read: ${r.unreadableSchedules}; services whose Worker checks are behind: ${r.runGaps}`] : []),
      `Queued effects: ${r.queued}; suspended cohorts: ${r.suspended}; skipped reopens: ${r.skippedReopens}`,
    ] : []),
    ...(r.closingOut ? [`Closing out live incidents before a switch to shadow: ${r.closingOut.services} service(s), the longest for ` +
      `${Math.floor(r.closingOut.longestMs / 60_000)} min (${r.closingOut.draining} effect(s) still draining)`] : []),
    ...(r.uninstalledDeployments ? [`Uninstalled deployments: ${r.uninstalledDeployments}`] : []),
    ...(r.deliveryHistory ? [`Historical delivery diagnostics: ${r.deliveryHistory} (not proof of currently pending delivery)`] : []),
    `Agents with unverified runtime identity: ${r.unknownAgents}`,
    ...(r.retainedData ? [`Removed agents whose recordings were kept for manual deletion: ${r.retainedData} (informational)`] : []),
    ...(r.shadow ? [ `Shadow snapshots: ${r.shadow.snapshots} of ${r.shadow.expected} available`,
      ...(!r.shadow.comparison && r.shadow.evictions ? [`Shadow store evictions: expired ${r.shadow.evictions.expired}, over cap ${r.shadow.evictions.overflow}, gaps over cap ${r.shadow.evictions.gapOverflow}, orphaned effects ${r.shadow.evictions.orphaned}`] : []),
      ...(r.shadow.comparison ?? ["Shadow comparison: unavailable"]),
      ...(r.shadow.comparison && shadowEvidenceIncomplete(r.shadow) ? ["Shadow comparison evidence: unknown or incomplete"] : []),
    ] : []),
  ];
}

export function monitoringDriftNeedsAttention(r: MonitoringDrift): boolean {
  return r.statusAvailable < r.services || !!(r.modeMismatches || r.versionMismatches || r.configMismatches || r.missingHeartbeats ||
    r.staleHeartbeats || r.unknownAgents || r.pendingEnrollment || r.missingHostMetrics || r.unexpectedFeatureReports ||
    r.prepared || r.retained || r.cronGaps || r.pipelineGaps || r.unreadableSchedules || r.runGaps || r.queued || r.suspended || r.skippedReopens || r.closingOut ||
    (r.shadow && shadowEvidenceIncomplete(r.shadow)));
}
