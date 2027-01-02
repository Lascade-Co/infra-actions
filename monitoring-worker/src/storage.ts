import type { HeartbeatPayload, MissingPage, MonitoringMode, Receipt } from "../../src/monitoring/types.js";
import type { Deployment, ServiceConfig, SwitchProof } from "../../src/monitoring/worker-contract.js";
import type { DeliveryEvent } from "./delivery.js";
import type { Effect, ServiceState, Transition } from "./episodes.js";
import type { EdgeIssue, Severity } from "./types.js";
import { emptyShadowStore, moveShadowIncidents, observeQuality, pruneShadow, route, SHADOW_BUDGET_BYTES, SHADOW_RETENTION, shadowCoverage, shadowEvictions,
  shadowRecords, type ShadowStore } from "./shadow.js";
import { MINUTE } from "./signals.js";

export type { ConfigCommand, Deployment, ServiceConfig, VerifierMaterial as Verifier, WorkerConfigV1 } from "../../src/monitoring/worker-contract.js";
type Beats = Record<string, HeartbeatPayload & { at: number }>;
interface Prepared {
  config: Deployment;
  preparedAt: number;
  heartbeats: Beats;
  ids: { node: string; id: string; at: number; receipt: Receipt }[];
}
export interface Intent {
  effect: Effect;
  attempts: number;
  reconcile: boolean;
  due: number;
  claim?: string;
  /** Last delivery claim that could have created this effect. A lookup never renews it. */
  lastWriteAt?: number;
  /** A closed generation's read-only note lookup. Never use the current incident's links for it. */
  closedIncidentId?: string;
}
interface PendingSync {
  due: number;
  attempts: number;
  lease?: { token: string; until: number };
}
type Diagnostic = Pick<DeliveryEvent, "code" | "kind"> & { attempts: number; at: number };
export interface Links { incidentId?: string; pageId?: string; notificationId?: string }
export interface Active extends Prepared {
  activatedAt: number;
  /** Bounded original activation proof, for an idempotent PUT even after the next reboot. */
  activationProofs?: Record<string, SwitchProof>;
  /** A due deadline could not fit. Drain first and retry it at this fixed time; later commits never push it back. */
  tickRetryAt?: number;
  /** Highest open/note sequence confirmed delivered for this generation: what a person could have seen. */
  confirmed?: { generation: number; sequence: number };
  /** Unseen symptoms dropped at the state limit rather than carried into a new incident. */
  skippedReopens?: number;
  state: ServiceState;
  wakeAt: number | null;
  outbox: Intent[];
  links: Links;
  /** At most one linked ladder. Sync shares the outbox lease, not its user-visible effects. */
  sync?: PendingSync;
  resolvedThrough: number;
  shadow: Record<Effect["kind"], number>;
  outboundPages: number;
  /** Our own broken links (src/links.ts), until the next minute of traffic that counts takes them along. */
  broken?: MissingPage[];
  /** An open incident moved here from another live writer, so evidence from before this activation still counts. */
  carried?: true;
  /** A switch to shadow (candidate `generation`) or a reviewed retirement (`retiring`, tombstone `generation`),
   * requested at `since`, is closing out this live writer's incident. Effects up to incident generation
   * `incident` drain; later ones are held, never sent, unless the switch or retirement is withdrawn (a restore
   * of the candidate; for a retirement, a new prepare or its tombstone no longer published). Evidence is still reduced so state stays current. */
  closingOut?: { generation: number; since: number; incident: number; retiring?: true };
}
interface Pipeline { at: number; healthy: boolean; issues: EdgeIssue[] }
export interface Snapshot {
  highWater: number;
  revision: number;
  incidentGeneration: number;
  candidate?: Prepared;
  active?: Active;
  previous?: Active;
  /** Next retention boundary of the paused shadow deployment; pruned by the regular minute transaction. */
  previousExpiry?: number;
  // A removed/rolled-back writer cannot deliver. Preserve its unresolved operations for reconciliation.
  suspended?: Active;
  cooldown: number;
  pipeline?: Pipeline;
  delivery?: Diagnostic;
}
export interface ServiceStatus {
  delivery: Diagnostic | null;
  generation: number | null;
  highWater: number;
  installed: boolean;
  activeHash: string | null;
  revision: number;
  mode: MonitoringMode | null;
  heartbeats: Beats;
  candidate: { generation: number; hash: string; preparedAt: number; heartbeats: Beats } | null;
  incidentGeneration: number;
  /** A live writer with an open incident or work still to send. New settings take it over, or wait when they can't. */
  openIncident: boolean;
  activeSeverity: Severity | null;
  pendingSeverity: Severity | null;
  recoveredAt: number | null;
  shadow: Active["shadow"];
  queued: number;
  /** A live-to-shadow switch closing out this writer's incident; `draining` effects are still to be sent. */
  closingOut: { generation: number; since: number; draining: number } | null;
  suspended: boolean;
  outboundPages: number;
  lastProcessedMinute: number | null;
  cooldown: number;
  pipeline: Pipeline | null;
  /** Of a Worker's service: up to when its run records have arrived, when its schedules were last read, and how many of
   * them the parser can't read. Null for a server's. */
  runs: { through: number | null; readAt: number | null; unreadable: number } | null;
  skippedReopens: number;
}
export const counters = () => ({ open: 0, page: 0, note: 0, resolve: 0, cancel: 0 });
export function snapshot(): Snapshot {
  return { highWater: 0, revision: 0, incidentGeneration: 0, cooldown: 0 };
}

/** Retryable admission failure. The surrounding storage transaction is rolled back. */
export class CapacityError extends Error {}
export const STATE_LIMIT = 1_500_000;
export const OUTBOX_LIMIT = 256;
/** Agents and the minute collector leave room for deadlines and the drain path. */
export const AGENT_RESERVE = { outbox: 224, bytes: 128 * 1024 };
export const EDGE_RESERVE = { outbox: 240, bytes: 64 * 1024 };
/** A normal settlement leaves room for the next claim; only the shrinking at-limit form may use it. */
export const SETTLE_RESERVE = 1024;
/** Edge history grows even when idle, so it is budgeted before a generation is prepared. */
export const HISTORY_BUDGET = 640 * 1024;

/** Conservative serialized size of the retained edge lookback and baseline for one generation. */
export function historyBytes(d: ServiceConfig): number {
  if (!d.hosts.length) return 0;
  const checks = d.nodes.find((n) => n.node === d.service)?.settings.checks ?? {};
  const minutes = Math.max(5, checks.http_unavailable?.duration_minutes ?? 0, checks.http_5xx?.window_minutes ?? 0);
  // Every count and variance may be a 16-digit safe integer; topRoutes are capped at five per host.
  const window = 160 + 2 * d.service.length + d.hosts.reduce((n, h) => n + h.name.length + 290 +
    Math.min(5, h.failurePaths?.length ?? 0) * (Math.max(0, ...(h.failurePaths ?? []).map((p) => p.length)) + 40), 0);
  return (minutes + 10) * window;
}

/** While closing out, only the closed-out incident's work may be sent. */
export const sendable = (a: Active, i: Intent) => !a.closingOut || i.effect.generation <= a.closingOut.incident;
const paging = (i: Intent) => i.effect.kind === "page" || i.effect.kind === "cancel" || i.effect.kind === "resolve";

/** One lease at a time, otherwise FIFO. Timeline notes are informational and never delay a page:
 * the first paging action (page, cancel or resolve) behind the notes at the head may go first once
 * the head note is held (attempted and awaiting a retry or lookup). A confirmed page's cancel need
 * not wait for that first attempt. Paging actions never overtake each other or an open, and notes
 * never overtake notes, so at most one announcement is ever uncertain. */
export function upcoming(a: Active): Intent | undefined {
  const leased = a.outbox.find((i) => i.claim && !i.closedIncidentId && sendable(a, i));
  if (leased) return leased;
  const queue = a.outbox.filter((i) => !i.closedIncidentId && sendable(a, i));
  const head = queue[0];
  if (head?.effect.kind !== "note") return head;
  const next = queue.find((i) => i.effect.kind !== "note");
  if (!next || !paging(next) || next.due > head.due) return head;
  const e = next.effect;
  const overtakes = e.kind === "cancel" ? !a.outbox.some((p) => p.effect.id === e.notificationId) || head.attempts > 0 : head.attempts > 0;
  return overtakes ? next : head;
}

export function linkedPending(a: Active): boolean {
  const { pending, generation } = a.state;
  return a.config.mode === "live" && !!a.config.routing && generation > a.resolvedThrough &&
    !!pending && (pending.severity === "major" || pending.severity === "critical") &&
    !!a.links.incidentId && !!a.links.pageId && a.links.notificationId === pending.id &&
    pending.id.startsWith(`${a.config.service}:${generation}:`);
}

/** Use the same decision for claiming work and arming the alarm. Explicit work wins ties.
 * Even a canceled sync holds its lease until settlement or expiry; never spin on a blocked cancel. */
export function nextProviderWork(a: Active, now: number): { due: number; item?: Intent; sync?: PendingSync } | undefined {
  const sync = a.sync;
  if (sync?.lease && sync.lease.until > now) return { due: sync.lease.until };
  const item = upcoming(a);
  if (item && (item.claim || item.due <= now)) return { due: item.due, item };
  const current = sync && sync.due < (item?.due ?? Infinity) && linkedPending(a) ? { due: sync.due, sync }
    : item ? { due: item.due, item } : undefined;
  if (current && current.due <= now) return current;
  // A single read-only marker may be in flight independently. Never let it gate a
  // current delivery or sync, and do not spin on a parked marker's retry deadline.
  let marker: Intent | undefined;
  for (const i of a.outbox) {
    if (!i.closedIncidentId || !sendable(a, i)) continue;
    if (i.claim) { marker = i; break; }
    if (!marker || i.due < marker.due) marker = i;
  }
  return marker && marker.due < (current?.due ?? Infinity) ? { due: marker.due, item: marker } : current;
}

// trust() permits a common verifier only for the same complete node identity.
export const shared = (from: Deployment | undefined, to: Deployment, node: string) =>
  !!to.verifiers[node] && from?.verifiers[node] === to.verifiers[node];

/** Each activation has its own history. Only the active and rollback slots may retain one. */
export interface Recording {
  store: ShadowStore;
  version: number;
  /** Paused slot only. Its open incident moved to the new writer; take it back even if closed. */
  handedOff?: number;
  /** First unaccounted quality sample, independent of the incident clock. */
  nextAt: number;
}

/** The persisted, authenticated beat per agent is proof only for that agent's UTC minute.
 * Mixed minutes cannot certify either one, even if all the agents passed readiness.
 * A beat stamped ahead of the receiver's clock (within the allowed skew) proves no minute after `now`.
 */
export function cohortBeat(a: Active, now = Infinity): number | undefined {
  const beats = a.config.nodes.filter((n) => n.version).map((n) => Math.min(a.heartbeats[n.node]!.at, now));
  if (!beats.length) return undefined;
  const first = Math.min(...beats);
  return beats.every((at) => Math.floor(at / MINUTE) === Math.floor(first / MINUTE)) ? first : undefined;
}

const recordingKey = (a: Active) => `shadow-v1:${a.config.generation}`;
function startRecording(a: Active): Recording {
  const store = emptyShadowStore(a.config.service, a.config.environment ?? "unspecified", a.activatedAt);
  const minute = Math.floor(a.activatedAt / MINUTE) * MINUTE;
  const proved = !a.state.hasWeb && (cohortBeat(a) ?? -1) >= minute;
  return { store, version: 0, nextAt: proved ? minute + MINUTE : a.activatedAt };
}
async function recording(txn: DurableObjectTransaction, a: Active): Promise<Recording> {
  const saved = await txn.get<Recording>(recordingKey(a));
  if (!saved || saved.store.service !== a.config.service || saved.store.environment !== (a.config.environment ?? "unspecified")) {
    throw new Error("missing or mismatched shadow history");
  }
  return { ...saved }; // the store reducers copy their inputs, never mutate the cached value
}
async function saveRecording(txn: DurableObjectTransaction, a: Active, history: Recording, now: number) {
  const saved = { ...history, version: history.version + 1, store: pruneShadow(history.store, now) };
  if (new TextEncoder().encode(JSON.stringify(saved)).length > SHADOW_BUDGET_BYTES) throw new CapacityError("shadow capacity exceeded");
  await txn.put(recordingKey(a), saved);
  return saved.store;
}

/** A bounded view of one committed history. A cursor cannot mix two versions or deployments. */
export interface ShadowPage {
  generation: number;
  revision: number;
  records: ReturnType<typeof shadowRecords>;
  coverage: ReturnType<typeof shadowCoverage>;
  evictions: ReturnType<typeof shadowEvictions>;
  nextCursor: string | null;
}
export const SHADOW_PAGE_SIZE = 64;
export async function readShadow(txn: DurableObjectTransaction, a: Active, revision: number, now: number,
    limit: number, cursor: string | null): Promise<ShadowPage | 409> {
  const history = await recording(txn, a);
  // The read is side-effect free. Expiry can change page boundaries even without a write.
  const store = pruneShadow(history.store, now);
  const prefix = `${revision}.${history.version}.${store.evicted.expired}.`;
  const offset = cursor === null ? 0 : Number(cursor.slice(prefix.length));
  if (cursor !== null && (!cursor.startsWith(prefix) || !Number.isSafeInteger(offset) || offset < 1 || offset >= store.entries.length)) return 409;
  const end = offset + limit;
  return { generation: a.config.generation, revision, coverage: shadowCoverage(store), evictions: shadowEvictions(store),
    records: shadowRecords({ ...store, entries: store.entries.slice(offset, end) }), nextCursor: end < store.entries.length ? prefix + end : null };
}

/** Atomic: on CapacityError neither state, deadlines nor the outbox change. */
export function applyTransition(active: Active, result: Transition, limit = OUTBOX_LIMIT, history?: Recording) {
  const shadow = { ...active.shadow };
  // A clear or a worse verdict retires the provisional mute, including a lookup already in flight.
  const pending = active.outbox.some((i) => i.closedIncidentId)
    ? new Set(Object.values(result.state.dismissed).map((signal) => signal.awaiting)) : undefined;
  const outbox = active.outbox.filter((i) => !i.closedIncidentId || pending?.has(i.effect.generation));
  let deliver = result.effects;
  if (result.effects.length) {
    const { service, environment, mode } = active.config;
    const routed = route(history?.store ?? emptyShadowStore(service, environment ?? "unspecified"), result.effects, { mode, now: result.state.now });
    deliver = routed.deliver;
    if (mode === "shadow") {
      if (!history) throw new Error("shadow transition without storage");
      history.store = routed.store;
      for (const effect of result.effects) shadow[effect.kind]++;
    }
  }
  for (const effect of deliver) {
    if (effect.generation <= active.resolvedThrough) continue;
    if (effect.kind === "cancel") {
      // Nothing was sent yet: retire both halves instead of calling after recovery.
      const idx = outbox.findIndex((i) => i.effect.id === effect.notificationId && !i.claim && !i.reconcile);
      if (idx >= 0) { outbox.splice(idx, 1); continue; }
    }
    outbox.push({ effect, attempts: 0, reconcile: false, due: 0 });
  }
  if (outbox.length > active.outbox.length && outbox.length > limit) throw new CapacityError("outbox reserve exhausted");
  active.state = result.state;
  active.wakeAt = result.wakeAt;
  active.outbox = outbox;
  active.shadow = shadow;
  delete active.tickRetryAt;
}

/** The single alarm: earliest deadline or runnable intent. A capacity-blocked deadline stays armed for a retry. */
export function wakeTime(s: Pick<Snapshot, "active">, now: number): number | null {
  const a = s.active;
  if (!a) return null;
  const deadline = a.wakeAt === null ? Infinity : Math.max(a.wakeAt, a.tickRetryAt ?? -Infinity);
  const due = Math.min(deadline, nextProviderWork(a, now)?.due ?? Infinity);
  return due === Infinity ? null : due;
}

// The snapshot and shadow history use separate size budgets but commit with the same
// replay ledger and alarm. A retried transaction always reduces the last committed history.
export const STORAGE_KEY = "snapshot-v1";
export async function transact<T>(storage: DurableObjectStorage, now: number, change: (s: Snapshot, history?: Recording) => T, reserve = 0,
    limit = STATE_LIMIT): Promise<T> {
  return storage.transaction(async (txn) => {
    const s = structuredClone((await txn.get<Snapshot>(STORAGE_KEY)) ?? snapshot());
    const { active, previous } = s;
    const history = active?.config.mode === "shadow" ? await recording(txn, active) : undefined;
    const before = history?.store;
    const result = change(s, history);
    s.incidentGeneration = Math.max(s.incidentGeneration, s.active?.state.generation ?? 0);
    if (active && history && s.active === active && history.store !== before) await saveRecording(txn, active, history, now);
    if (s.active && s.active !== active && s.active.config.mode === "shadow") {
      const incoming = s.active;
      const restored = incoming === previous;
      const next = restored ? await recording(txn, incoming) : startRecording(incoming);
      // The coordinator has already accepted the shared stream handoff. Move its
      // aggregate before saving either slot, in the same transaction as the reducer.
      if (active && history && Object.keys(incoming.config.verifiers).some((node) => shared(active.config, incoming.config, node))) {
        const current = incoming.state.peak ? incoming.state.generation : undefined;
        const moved = moveShadowIncidents(history.store, next.store, current, next.handedOff, now);
        history.store = moved.source;
        next.store = moved.destination;
        if (!restored && current !== undefined) history.handedOff = current;
        delete next.handedOff;
      }
      if (restored && next.nextAt < now) {
        // There is no evidence for the paused interval. Only a fresh post-restore sample can close it.
        next.store = observeQuality(next.store, { generation: incoming.state.generation, at: next.nextAt, quality: "unknown" }, now);
        next.nextAt = now;
      }
      await saveRecording(txn, incoming, next, now);
    }
    if (s.previous !== previous) delete s.previousExpiry;
    if (s.previous?.config.mode === "shadow" && (s.previous === active || now > (s.previousExpiry ?? Infinity))) {
      const paused = s.previous === active && history ? history : await recording(txn, s.previous);
      paused.nextAt = Math.min(now, paused.nextAt);
      const store = await saveRecording(txn, s.previous, paused, now);
      delete s.previousExpiry;
      for (const entry of store.entries) {
        if (entry.end === null && entry.quality === "unknown") continue;
        s.previousExpiry = Math.min(s.previousExpiry ?? Infinity, (entry.end ?? entry.lastAt) + SHADOW_RETENTION);
      }
    }
    if (new TextEncoder().encode(JSON.stringify(s)).length > limit - reserve) throw new CapacityError("state capacity exceeded");
    for (const old of [active, previous]) {
      if (old?.config.mode === "shadow" && old !== s.active && old !== s.previous) await txn.delete(recordingKey(old));
    }
    await txn.put(STORAGE_KEY, s);
    const due = wakeTime(s, now);
    if (due === null) await txn.deleteAlarm();
    else await txn.setAlarm(Math.max(now, due));
    return result;
  });
}
