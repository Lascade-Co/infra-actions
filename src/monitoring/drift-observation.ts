import monitoring from "../../schema/monitoring.schema.json" with { type: "json" };
import type { DesiredDroplet, DesiredState } from "../core/desired.js";
import { ENV_NAMES, type EnvName } from "../core/model.js";
import { MONITOR_TYPE } from "../oneuptime/api.js";
import { healthKey, monitorKey, ownedKey, type OneUptimeObserved } from "../oneuptime/monitors.js";
import type { LegacyShadowRead } from "./drift.js";
import type { LegacyIncident } from "./shadow-report.js";

type Scope = Pick<LegacyIncident, "service" | "environment">;
type Window = Readonly<{ from: number; to: number }>;
type HistoryRecord = Readonly<Pick<LegacyIncident, "id" | "start" | "end"> & { monitorIds: readonly string[] }>;
type Span = { from: number; through: number };
type HistoricalBinding = Readonly<Scope & Span & { monitorId: string }>;

export interface LegacyMonitorInventory {
  readonly owned: readonly OneUptimeObserved["owned"][number][];
  /** The independent local observer reached the end without truncation, filtering out potential collisions, or a read failure. */
  readonly complete: boolean;
}

/** Local contract only. Coverage vouches for contiguous incident history, including incidents
 * already open at its start. Bindings separately attest unchanged attribution from historical
 * ownership evidence, not the current inventory or the request. All pages share one snapshot. */
export interface LegacyHistoryPage {
  snapshot: string;
  coverage: Readonly<Span & { monitorIds: readonly string[] }>;
  bindings: readonly HistoricalBinding[];
  records: readonly HistoryRecord[];
  nextCursor: string | null;
}

/** The injected local source must honor the exact ID filter, window, page limit and cancellation.
 * Return undefined if a snapshot cannot attest complete history for this scope. No provider I/O. */
export type LegacyHistoryRead = (request: Readonly<{
  monitorIds: readonly string[];
  window: Window;
  limit: number;
  cursor?: string;
  signal: AbortSignal;
}>) => Promise<LegacyHistoryPage | undefined>;

const MAX_WINDOW_MS = 8 * 24 * 60 * 60_000, DEADLINE_MS = 4_000;
const PAGE_SIZE = 64, MAX_PAGES = 32, MAX_RECORDS = 2_000;
const MAX_SERVICES = 64, MAX_MONITORS = 512, MAX_INVENTORY = 8_192;
const domain = new RegExp(monitoring.definitions.domain.pattern);
const timestamp = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const opaque = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 128 && !/[^\w.:-]/.test(value);
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function monitorScope(desired: DesiredState, observed: LegacyMonitorInventory, services: readonly Scope[]): Map<string, Scope> | undefined {
  if (observed.complete !== true || !services.length || services.length > MAX_SERVICES || observed.owned.length > MAX_INVENTORY) return undefined;
  const requested = new Map<string, Scope>();
  for (const { service, environment } of services) {
    // Do not turn the operator reader's "unspecified" fallback into a reviewed environment.
    if (typeof service !== "string" || !domain.test(service) || !ENV_NAMES.includes(environment as EnvName) || requested.has(service)) return undefined;
    requested.set(service, { service, environment });
  }
  const owners = new Map<string, DesiredDroplet | null>();
  for (const node of desired.droplets) {
    for (const host of [node.name, ...(node.web?.hostnames ?? []), ...node.monitors.map((m) => m.hostname)]) {
      const owner = owners.get(host);
      if (owner !== node) owners.set(host, owner === undefined ? node : null);
    }
  }
  for (const [service, { environment }] of requested) {
    const root = owners.get(service);
    if (!root || root.name !== service || root.env !== environment || root.monitoring?.service !== service || root.monitoring.mode !== "shadow") return undefined;
  }

  const expected = new Map<string, { scope: Scope; url: string; type: string }>();
  const covered = new Set<Scope>();
  for (const node of desired.droplets) {
    const binding = node.monitoring;
    const scope = binding && requested.get(binding.service);
    if (!scope) continue;
    if (node.env !== scope.environment || owners.get(node.name) !== node) return undefined;
    const add = (key: string, url: string, type: string) => {
      if (expected.has(key) || expected.size >= MAX_MONITORS) return false;
      expected.set(key, { scope, url, type });
      covered.add(scope);
      return true;
    };
    for (const site of node.monitors) {
      if (owners.get(site.hostname) !== node || !binding.hosts.includes(site.hostname)) return undefined;
      const key = monitorKey(site);
      if (!add(key, `https://${key}`, MONITOR_TYPE.website)) return undefined;
    }
    const health = node.healthMonitor;
    if (health) {
      if (!health.privateIpv4) return undefined;
      const tcp = health.type === "tcp";
      const url = `${tcp ? "tcp" : "http"}://${health.privateIpv4}:${health.port}${tcp ? "" : (health.path ?? "/")}`;
      if (!add(healthKey(node.name), url, tcp ? MONITOR_TYPE.port : MONITOR_TYPE.website)) return undefined;
    }
  }
  if (covered.size !== requested.size) return undefined;

  const ids = new Set<string>(), duplicates = new Set<string>(), boundKeys = new Set<string>();
  const scopes = new Map<string, Scope>();
  for (const item of observed.owned) {
    if (opaque(item.id)) {
      if (ids.has(item.id)) duplicates.add(item.id);
      else ids.add(item.id);
    }
    // An empty key is marker-owned but lacks an explicit description key. A name
    // fallback can veto attribution if it collides; it can never supply an ID.
    const key = ownedKey(item.description, "");
    if (key === "" && expected.has(item.name)) return undefined;
    const wanted = key && expected.get(key);
    if (!wanted) continue;
    if (!opaque(item.id) || item.url !== wanted.url || item.type !== wanted.type || boundKeys.has(key)) return undefined;
    boundKeys.add(key);
    scopes.set(item.id, wanted.scope);
  }
  return boundKeys.size === expected.size && [...scopes.keys()].every((id) => !duplicates.has(id)) ? scopes : undefined;
}

function historicalOwnership(bindings: unknown, scopes: ReadonlyMap<string, Scope>, window: Window,
    previous?: ReadonlyMap<string, Span>): Map<string, Span> | undefined {
  if (!Array.isArray(bindings) || bindings.length !== scopes.size) return undefined;
  const ownership = new Map<string, Span>();
  for (const item of bindings) {
    if (!object(item)) return undefined;
    const { monitorId, service, environment, from, through } = item;
    if (!opaque(monitorId) || ownership.has(monitorId) || !timestamp(from) || from > window.from ||
        !timestamp(through) || through < window.to) return undefined;
    const scope = scopes.get(monitorId);
    if (!scope || service !== scope.service || environment !== scope.environment) return undefined;
    const prior = previous?.get(monitorId);
    if (previous && (prior?.from !== from || prior.through !== through)) return undefined;
    ownership.set(monitorId, { from, through });
  }
  return ownership;
}

async function readHistory(source: LegacyHistoryRead, scopes: Map<string, Scope>, window: Window, signal: AbortSignal): Promise<LegacyIncident[] | undefined> {
  const monitorIds = Object.freeze([...scopes.keys()].sort());
  const cursors = new Set<string>(), incidents = new Set<string>();
  const result: LegacyIncident[] = [];
  let cursor: string | undefined;
  let snapshot: (Span & { id: string; ownership: Map<string, Span> }) | undefined;
  for (let i = 0; i < MAX_PAGES && !signal.aborted; i++) {
    const page: unknown = await source({ monitorIds, window, limit: PAGE_SIZE, cursor, signal });
    if (signal.aborted || !object(page)) return undefined;
    const { records, nextCursor, coverage, bindings, snapshot: id } = page;
    if (!opaque(id) || !Array.isArray(records) || records.length > PAGE_SIZE || records.length + result.length > MAX_RECORDS ||
        !(nextCursor === null || opaque(nextCursor) && records.length > 0 && !cursors.has(nextCursor)) || !object(coverage)) return undefined;
    const { from, through, monitorIds: covered } = coverage;
    if (!timestamp(from) || from > window.from || !timestamp(through) || through < window.to ||
        !Array.isArray(covered) || covered.length !== scopes.size || new Set(covered).size !== scopes.size ||
        [...covered].some((monitor) => !scopes.has(monitor))) return undefined;
    if (snapshot && (snapshot.id !== id || snapshot.from !== from || snapshot.through !== through)) return undefined;
    const ownership = historicalOwnership(bindings, scopes, window, snapshot?.ownership);
    if (!ownership) return undefined;
    snapshot ??= { id, from, through, ownership };

    for (const record of records) {
      if (!object(record)) return undefined;
      const { id, start, end, monitorIds: links } = record;
      if (!opaque(id) || incidents.has(id) || !timestamp(start) || start >= window.to ||
          !(end === null || timestamp(end) && end >= Math.max(start, window.from) && end <= through) ||
          !Array.isArray(links) || links.length === 0 || links.length > scopes.size) return undefined;
      const scope = scopes.get(links[0]);
      if (!scope || new Set(links).size !== links.length) return undefined;
      for (const link of links) {
        const binding = ownership.get(link);
        // The opening can predate the comparison window; do not relabel a carry-in.
        if (scopes.get(link) !== scope || !binding || binding.from > start || binding.through < (end ?? window.to)) return undefined;
      }
      incidents.add(id);
      result.push({ id, service: scope.service, environment: scope.environment, start, end });
    }
    if (nextCursor === null) return result;
    cursors.add(nextCursor);
    cursor = nextCursor;
  }
  return undefined;
}

/** An offline adapter. Neither reviewed targets nor observed monitor IDs come from incident text.
 * Only a complete snapshot reaches compare; unavailable history is never treated as an empty set. */
export function legacyShadowReader(desired: DesiredState, observed: LegacyMonitorInventory, source: LegacyHistoryRead): LegacyShadowRead {
  return async (services, window, parent) => {
    const deadline = performance.now() + DEADLINE_MS;
    try {
      const { from, to } = window;
      if (parent.aborted || !timestamp(from) || !timestamp(to) || to <= from || to - from > MAX_WINDOW_MS) return undefined;
      const scopes = monitorScope(desired, observed, services);
      if (!scopes || parent.aborted || performance.now() >= deadline) return undefined;
      const budget = new AbortController();
      const stop = () => budget.abort();
      parent.addEventListener("abort", stop, { once: true });
      const timer = setTimeout(stop, deadline - performance.now());
      let abortRead!: () => void;
      const expiry = new Promise<undefined>((resolve) => { abortRead = () => resolve(undefined); });
      budget.signal.addEventListener("abort", abortRead, { once: true });
      const stopped = () => {
        if (performance.now() >= deadline) stop();
        return budget.signal.aborted;
      };
      try {
        const result = await readHistory(async (request) => {
          if (stopped()) return undefined;
          const page = await Promise.race([source(request), expiry]);
          return stopped() ? undefined : page;
        }, scopes, Object.freeze({ from, to }), budget.signal);
        return stopped() ? undefined : result;
      } finally {
        clearTimeout(timer);
        parent.removeEventListener("abort", stop);
        budget.signal.removeEventListener("abort", abortRead);
      }
    } catch {
      // Transport detail, cursor values and private scope must never reach drift outputs.
      return undefined;
    }
  };
}
