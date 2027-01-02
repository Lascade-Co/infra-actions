import { DurableObject } from "cloudflare:workers";
import type { AgentObservationV1, MissingPage, Receipt, RunsPayload } from "../../src/monitoring/types.js";
import { canonicalJson } from "../../src/monitoring/canonical-json.js";
import { isCommand, MAX_CLOCK_SKEW_MS, readyFeatures, workerOf, type ActivationProof } from "../../src/monitoring/worker-contract.js";
import { observation, permits, sha256, trust } from "./auth.js";
import { isDataQuality, SETTLE_MINUTES, settledEnd } from "./edge.js";
import { createOneUptimeProvider, type DeliveryCode, type DeliveryEvent, type OneUptimeEnv, type ProviderFactory } from "./delivery.js";
import { acknowledge, canCarry, closeOut, dismiss, enroll, rearm, retire, initialState, reconcileClosedNote, reduce, reduceEdgeBatch, release, sequenceOf, type Effect, type ServiceState } from "./episodes.js";
import { carryRuns, emptyRuns, restoreRuns } from "./runs.js";
import { mergeMissing } from "./missing-pages.js";
import { runsTarget } from "./runs-collect.js";
import { observeQuality } from "./shadow.js";
import { edgeCheck, MINUTE, ordered, rank, type Symptom } from "./signals.js";
import { AGENT_RESERVE, applyTransition, CapacityError, cohortBeat, counters, EDGE_RESERVE, HISTORY_BUDGET, historyBytes, OUTBOX_LIMIT,
  linkedPending, nextProviderWork, readShadow, SETTLE_RESERVE, SHADOW_PAGE_SIZE, shared, snapshot, STATE_LIMIT, STORAGE_KEY, transact, type Active, type ConfigCommand,
  type Deployment, type Links, type Recording, type ServiceConfig, type ServiceStatus, type ShadowPage, type Snapshot } from "./storage.js";
import type { EdgeCollection, ServiceTarget, Severity } from "./types.js";

export interface ReceiptFromProvider {
  disposition: "confirmed" | "uncertain" | "rejected";
  incidentId?: string;
  pageId?: string;
  ack?: { severity: Severity; notificationId?: string };
  resolved?: boolean;
  retryAfterMs?: number;
}
export interface Provider {
  deliver(effect: Effect): Promise<ReceiptFromProvider>;
  /** null is inconclusive. Only rejected certifies no write occurred. */
  reconcile(key: string): Promise<ReceiptFromProvider | null>;
}
export interface ProviderContext extends Links {
  routing: NonNullable<ServiceConfig["routing"]>;
  /** OneUptime user ids who own the service's incidents and alerts. */
  owners?: ServiceConfig["owners"];
  effect: Effect | null;
  /** Claims of this effect so far, this one included. */
  attempts?: number;
  lastWriteAt?: number;
  /** Revalidate the durable lease immediately before each provider mutation. */
  canWrite?: () => Promise<boolean>;
  log?: (event: DeliveryEvent) => void;
}
const LEASE_MS = 30_000;
const holds: ReadonlySet<DeliveryCode> = new Set(["hold_ambiguous", "hold_unreliable", "incident_unknown", "incident_mismatch",
  "states_unusable", "link_pending", "ack_cleanup_pending", "incident_deleted", "owners_refused"]);
const root = (d: ServiceConfig) => d.nodes.find((n) => n.node === d.service)!;
const nodeSettings = (d: Deployment) => Object.fromEntries(d.nodes.map((n) => [n.node, n.settings]));
function hasWeb(d: Deployment) {
  const c = root(d).settings.checks;
  return d.hosts.length > 0 && !!(c.http_unavailable?.enabled || c.http_4xx_spike?.enabled || c.brand_unreachable?.enabled || c.http_5xx?.enabled);
}
/** What to read of a Worker's runs, or null. `since`: nothing from before an activation or restore is judged. */
const runsOf = (a: Active, now: number, pipeline?: Snapshot["pipeline"]) =>
  runsTarget(a.config.service, root(a.config).settings, a.state.runs, a.activatedAt, now,
    // Older issues say nothing about the time since: our own cron had stopped.
    pipeline && now - pipeline.at <= 5 * MINUTE ? pipeline.issues : []);
const same = (a: Deployment, b: Deployment) => a.service === b.service && a.generation === b.generation && canonicalJson(a) === canonicalJson(b);
/** A live writer with an open incident or queued work. Only the serving writer receives events, ticks
 * and alarms, so a switch away would strand its queued cancel or resolve and every cancel or resolve it
 * has yet to produce, leaving OneUptime calling. A switch or restore to another live writer therefore moves the
 * incident with everything still to send (see `carry`), or is refused (409) when the other writer couldn't close it.
 * A ready live-to-shadow activation first closes the incident out on the still-serving writer (cancel, note, resolve;
 * 409 "closing-out" until drained), and a restore to shadow is refused until it resolves. A reviewed retirement (a revoke
 * under a trusted tombstone) closes out the same way before it lands. Only a writer no longer installed is suspended. */
const unresolved = (a?: Active) => a?.config.mode === "live" && (a.state.peak !== null || a.outbox.length > 0);
/** Only the serving generation keeps a lookback. A restored one refills it; lastAt still fences replays. */
function compact(a?: Active): Active | undefined {
  if (a) a.state = { ...a.state, edge: { recent: [], baseline: [], lastAt: a.state.edge.lastAt } };
  return a;
}
function suspend(s: Snapshot, a?: Active) {
  if (unresolved(a)) {
    if (s.suspended) throw new Error("manual reconciliation required");
    s.suspended = compact(a);
  }
}
function proofMap(proofs: ActivationProof[]) {
  return Object.fromEntries(proofs.map(({ node, bootId, switchedAt }) => [node, { bootId, switchedAt }]));
}
function ready(d: NonNullable<Snapshot["candidate"]>, current: Active | undefined, proofs: ReturnType<typeof proofMap>, now: number) {
  const pending = new Set(Object.keys(proofs));
  return d.config.nodes.every(({ node, version, configHash, settings }) => {
    if (!version) return true;
    const beat = d.heartbeats[node];
    if (!beat || beat.at < Math.max(d.preparedAt, now - 2 * MINUTE) || beat.at > now + MAX_CLOCK_SKEW_MS || beat.version !== version ||
        beat.configHash !== configHash || !readyFeatures(settings.diagnostics, beat.features)) return false;
    if (shared(current?.config, d.config, node)) return true;
    const proof = proofs[node];
    return pending.delete(node) && proof && proof.bootId === beat.bootId &&
      proof.switchedAt >= d.preparedAt && proof.switchedAt < beat.at;
  }) && pending.size === 0;
}

const REPLAY_LIMIT = 1024;
class SwitchConflict extends Error {}

/** What tells a severity apart in OneUptime. The people paged may change under an open incident; these may not. */
const severityIds = (d: Deployment) => canonicalJson(Object.fromEntries(Object.entries(d.routing ?? {}).map(([s, r]) => [s, [r.severityId, r.alertSeverityId]])));
const hostNames = (d: Deployment) => canonicalJson(d.hosts.map((h) => h.name).sort());

/** Move a live writer's open incident, with everything it still has to send, to another live writer of the same service.
 * A new agent version or setting rotates every agent, so nodes are matched by name, not by verifier. Refused unless the
 * other writer still watches everything the incident is about: only then can it see the recovery and stop the calls. */
function carry(from: Active, to: Active, now: number) {
  const { state } = from, dest = to.state, settings = nodeSettings(to.config), web = root(to.config).settings;
  const nodes = new Map(to.config.nodes.filter((n) => n.version).map((n) => [n.node, n]));
  const sameHosts = hostNames(from.config) === hostNames(to.config);
  const watched = (c: Symptom): boolean => {
    if (c.source === "edge") return sameHosts && !!web.checks[c.check]?.enabled;
    if (c.source === "runs") return !!web.checks[c.check]?.enabled;
    if (!("node" in c.evidence)) return false;
    const e = c.evidence, n = nodes.get(e.node);
    if (!n || !settings[e.node]?.checks[c.check]?.enabled) return false;
    if (!("workload" in e)) return true;
    // The agent reports a recovery only for a workload it still follows, from a source that is still on.
    const before = from.config.nodes.find((m) => m.node === e.node)?.settings.diagnostics ?? {};
    return (e.workload === "host" || n.workloads.includes(e.workload)) &&
      Object.entries(before).every(([k, on]) => on !== true || n.settings.diagnostics[k as keyof typeof before] === true);
  };
  const lookback = Math.max(5, ...[...from.config.nodes, ...to.config.nodes].map((n) => n.settings.checks.restart_loop?.window_minutes ?? 0));
  const losses = state.losses.filter((l) => l.at > now - lookback * MINUTE);
  // Lost tasks name no node, so those of a node that leaves can't be told apart: wait out their window.
  const leaving = from.config.nodes.some((n) => n.version && !nodes.has(n.node));
  if (unresolved(to) || severityIds(from.config) !== severityIds(to.config) || (state.peak && state.hasWeb !== dest.hasWeb) ||
      !Object.values(state.active).every(watched) || (leaving && losses.length) ||
      !state.edgeChecks.every((key) => sameHosts && web.checks[edgeCheck(key)]?.enabled)) throw new SwitchConflict();

  const cutoff = now - 5 * MINUTE;
  // An unchanged agent keeps its token, so its receipts still answer a replay.
  const kept = (node: string) => shared(from.config, to.config, node);
  to.ids = [...to.ids.filter((i) => i.at >= cutoff && !kept(i.node)), ...from.ids.filter((i) => i.at >= cutoff && kept(i.node))];
  if (to.ids.length > REPLAY_LIMIT) throw new CapacityError("replay capacity exceeded");
  const dismissed = Object.fromEntries(Object.entries(state.dismissed).filter(([, c]) => watched(c)));
  const heartbeats = Object.fromEntries(Object.entries(dest.heartbeats).map(([node, beat]) => {
    const prior = state.heartbeats[node], latest = prior && prior.at > beat.at ? prior : beat;
    // Raised silence ends with the next beat. An armed deadline would say that it never happened.
    const silent = `agent_silent:${node}`;
    return [node, state.active[silent] || dismissed[silent] ? { at: latest.at, deadline: null } : latest];
  }));
  const merged: ServiceState = { ...state, hasWeb: dest.hasWeb, edge: sameHosts ? state.edge : dest.edge, heartbeats, dismissed, losses,
    hostTimes: Object.fromEntries(Object.entries(state.hostTimes).filter(([key]) => nodes.has(key.split(":", 2)[1]!))),
    seen: state.seen.filter((i) => i.at >= cutoff && nodes.has(i.node)) };
  delete merged.runs;
  if (dest.runs) merged.runs = dest.runs;

  // A send in flight belongs to the old revision: its reply is dropped, and its claim makes the next try a lookup.
  const { outbox, links, sync, confirmed, resolvedThrough, outboundPages, skippedReopens } = from;
  Object.assign(to, { outbox, links, resolvedThrough, outboundPages, carried: true },
    sync && { sync }, confirmed && { confirmed }, skippedReopens && { skippedReopens });
  from.state = release(state, now);
  from.wakeAt = null;
  from.outbox = [];
  from.links = {};
  delete from.sync; delete from.confirmed; delete from.tickRetryAt;
  // As in `handoff`: recompute the wake-up without advancing the incident clock.
  applyTransition(to, reduceEdgeBatch(merged, { recent: [], baseline: [] }, web, settings));
}

/** Transfer one-shot host state with its replay fence, in either direction. Never feed
 * old observations back through the reducer: a recovery or failure has already taken
 * effect exactly once. The destination owns its own edge history and rotated agents. */
function handoff(from: Active, to: Active, now: number) {
  if (unresolved(from) && to.config.mode === "live") return carry(from, to, now);
  const members = new Set(Object.keys(to.config.verifiers).filter((n) => shared(from.config, to.config, n)));
  if (!members.size) return;
  const state = from.state, dest = to.state;
  const mixed = members.size !== Object.keys(from.config.verifiers).length || members.size !== Object.keys(to.config.verifiers).length;
  // An aggregate involving another writer, an edge failure or a replaced member can't
  // be split safely. Task losses have no node attribution; wait out their lookback.
  const lookback = Math.max(5, ...[...from.config.nodes, ...to.config.nodes].map((n) => n.settings.checks.restart_loop?.window_minutes ?? 0));
  const losses = state.losses.filter((l) => l.at > now - lookback * MINUTE);
  if (unresolved(from) || unresolved(to) || state.edgeChecks.length || (state.peak && state.hasWeb !== dest.hasWeb) ||
      Object.values(state.active).some((c) => !("node" in c.evidence) || !members.has(c.evidence.node)) ||
      (mixed && (losses.length || dest.losses.some((l) => l.at > now - lookback * MINUTE)))) throw new SwitchConflict();

  const cutoff = now - 5 * MINUTE;
  to.ids = to.ids.filter((i) => i.at >= cutoff);
  from.ids = from.ids.filter((i) => {
    if (i.at < cutoff) return false;
    if (!members.has(i.node)) return true;
    to.ids.push(i);
    return false;
  });
  if (to.ids.length > REPLAY_LIMIT) throw new CapacityError("replay capacity exceeded");

  // hostKey has the shape check:node:workload[:task]. Only the same agent's clocks,
  // mutes, receipt IDs and last authenticated heartbeat may follow that agent.
  const sharedKey = (key: string) => members.has(key.split(":", 2)[1]!);
  const merge = <T>(source: Record<string, T>, prior: Record<string, T>, owns: (key: string, value: T) => boolean) => Object.fromEntries([
    ...Object.entries(prior).filter(([k, v]) => !owns(k, v)), ...Object.entries(source).filter(([k, v]) => owns(k, v)),
  ]);
  const hostTimes = merge(state.hostTimes, dest.hostTimes, sharedKey);
  const dismissed = merge(state.dismissed, dest.dismissed, (_, c) => "node" in c.evidence && members.has(c.evidence.node));
  if (Object.keys(hostTimes).length > REPLAY_LIMIT || Object.keys(dismissed).length > REPLAY_LIMIT) throw new SwitchConflict();
  const seen = [...dest.seen.filter((i) => !members.has(i.node)), ...state.seen.filter((i) => members.has(i.node))]
    .filter((i) => i.at >= cutoff);
  to.heartbeats = merge(from.heartbeats, to.heartbeats, (n) => members.has(n));
  const heartbeats = merge(state.heartbeats, dest.heartbeats, (n) => members.has(n));
  const merged = { ...state, hasWeb: dest.hasWeb, edge: dest.edge, heartbeats, hostTimes, seen, dismissed, losses };
  // An empty batch recomputes the single wake-up from all surviving deadlines, without
  // advancing the incident clock or manufacturing evidence for a paused agent.
  applyTransition(to, reduceEdgeBatch(merged, { recent: [], baseline: [] }, root(to.config).settings, nodeSettings(to.config)));
}
/** Whether a closing-out writer still has its closed incident's work (cancel, note, resolve) to send. */
const draining = (a: Active) => a.outbox.some((i) => i.effect.generation <= a.closingOut!.incident);
/** A drained close-out completes: announcements held for later generations are never sent, and the writer's state is
 * retired (it announces nothing more). Shared by the live-to-shadow switch and the reviewed retirement. */
function completeCloseOut(a: Active) {
  const { incident } = a.closingOut!;
  a.outbox = a.outbox.filter((i) => i.effect.generation <= incident);
  a.state = retire(a.state);
  delete a.closingOut;
}
function activate(s: Snapshot, now: number, activationProofs: ReturnType<typeof proofMap>) {
  const d = s.candidate!;
  const c = d.config;
  // New settings must not hide a schedule removed around the switch, nor a run that the old ones hadn't decided yet.
  const known = s.active?.state.runs;
  const runs = workerOf(c.service) === undefined ? undefined : s.active && known
    ? carryRuns(known, s.active.activatedAt, now) : emptyRuns();
  const initial = initialState(c.service, c.mode, hasWeb(c), runs);
  initial.generation = s.incidentGeneration;
  // New settings don't make a page that was already reported news.
  if (s.active?.state.missing) initial.missing = s.active.state.missing;
  const a: Active = { ...d, activatedAt: now, activationProofs, state: initial, wakeAt: null, outbox: [], links: {}, resolvedThrough: 0, shadow: counters(), outboundPages: 0 };
  for (const n of c.nodes) {
    if (n.version) applyTransition(a, enroll(a.state, n.node, d.heartbeats[n.node]!.at, n.settings));
  }
  const old = s.active;
  if (old?.closingOut) completeCloseOut(old);
  if (old) handoff(old, a, now);
  suspend(s, s.previous);
  s.previous = compact(s.active);
  s.active = a;
  delete s.candidate;
  delete s.pipeline;
  s.revision++;
}

/** Quality is a separate clock: an incident or a late overlap cannot fill a missed minute.
 * Jump directly over a long outage instead of synthesizing an observation for every minute.
 * `runsRead`: only for a Worker's service whose runs are due, whether the records were read this minute.
 */
function recordQuality(h: Recording, a: Active, at: number, recent?: EdgeCollection["recent"], runsRead?: boolean) {
  const minute = (time: number) => Math.floor(time / MINUTE) * MINUTE;
  // Web quality follows the settled edge horizon: newer minutes are pending, not missing.
  const horizon = a.state.hasWeb ? settledEnd(at) : minute(at);
  const sample = (time: number, quality: "unknown" | "complete" | "idle") => {
    h.store = observeQuality(h.store, { generation: a.state.generation, at: time, quality }, at);
  };
  const missingUntil = (end: number) => {
    if (end <= h.nextAt) return;
    sample(h.nextAt, "unknown");
    h.nextAt = end;
  };
  if (a.state.hasWeb && recent) {
    for (const { payload } of ordered(recent)) {
      if (payload.minute < h.nextAt) continue;
      missingUntil(payload.minute);
      sample(payload.minute, payload.quality);
      h.nextAt = payload.minute + MINUTE;
    }
    // Empty, failed and truncated collections must not look like idle traffic.
    missingUntil(horizon);
  } else if (a.state.hasWeb) {
    // Allow one cycle of grace after the settling margin before marking the missing web tail.
    if (at - SETTLE_MINUTES * MINUTE < h.nextAt + 2 * MINUTE) return;
  } else {
    // A fast linked node must not mask another agent's silence. Wait for the current
    // minute to close before calling a missing beat; don't advance on an old replay.
    // A Worker without hostnames has no agent either: that its runs were read stands for the beat.
    if (runsRead === undefined && !a.config.nodes.some((n) => n.version)) return;
    const proof = runsRead ? at : cohortBeat(a, at);
    if (proof !== undefined && proof >= h.nextAt) {
      missingUntil(minute(proof));
      sample(proof, "complete");
      h.nextAt = minute(proof) + MINUTE;
    }
    missingUntil(minute(at));
  }
  // A delayed cron can replace just the first part of a provisional gap. Keep any
  // remaining tail unknown without advancing nextAt: later samples may still fill it.
  const through = Math.max(horizon, h.store.coveredThrough ?? 0);
  if (a.state.hasWeb && through > h.nextAt && h.store.observedAt !== h.nextAt) sample(h.nextAt, "unknown");
  if (through > (h.store.coveredThrough ?? 0)) h.store = { ...h.store, coveredThrough: through };
}

export class Coordinator extends DurableObject<Env & OneUptimeEnv> {
  private factory?: ProviderFactory;
  protected provider(context: ProviderContext) {
    return (this.factory ??= createOneUptimeProvider(this.env, { account: trust(this.env).account }))(context);
  }
  /** Bytes one coordinator may store. Fixed in production; tests lower it to reach the limit cheaply. */
  protected stateLimit(): number { return STATE_LIMIT; }

  private own(name: string) { return this.ctx.id.equals(this.env.COORDINATORS.idFromName(name)); }
  /** A retirement still closing out whose tombstone apply no longer publishes, nor any higher one for the service (it
   * was re-added unchanged before the revoke landed): withdrawn, so the live writer announces again. */
  private abandoned(a: Active) {
    const c = a.closingOut;
    if (c?.retiring && !trust(this.env).tombstones.some((t) => t.service === a.config.service && t.generation >= c.generation)) delete a.closingOut;
  }
  private async read() { return (await this.ctx.storage.get<Snapshot>(STORAGE_KEY)) ?? snapshot(); }
  private installed(d: Deployment, deployments = trust(this.env).deployments) {
    return this.own(d.service) && deployments.some((a) => same(a, d));
  }

  /** "closing-out": a live-to-shadow switch or a reviewed retirement is first closing the live writer's open incident (409, retry later). */
  async configure(command: ConfigCommand): Promise<number | "closing-out"> {
    if (!isCommand(command)) return 400;
    const { generation, service, action } = command;
    const trusted = trust(this.env);
    const config = trusted.deployments.find((d) => d.service === service && d.generation === generation);
    if (!this.own(service)) return 403;
    if (action === "revoke" && !trusted.tombstones.some((t) => t.service === service && t.generation === generation)) return 409;
    const available = config?.mode !== "live" || (config.routing && this.provider({ routing: config.routing, effect: null }));
    const now = Date.now();
    return transact(this.ctx.storage, now, (s): number | "closing-out" => {
      if (action === "prepare" && config && historyBytes(config) > HISTORY_BUDGET) return 409;
      if (action === "revoke") {
        if (s.highWater > generation || (s.highWater === generation && (s.active || s.candidate))) return 409;
        if (s.highWater === generation) return 200;
        const a = s.active;
        if (a && (a.closingOut || unresolved(a)) && this.installed(a.config, trusted.deployments)) {
          // A reviewed retirement first closes out the still-serving live writer, as a ready live-to-shadow switch
          // does, so nothing is left suspended. The same request lands the revoke once that work has drained.
          if (!a.closingOut) {
            a.closingOut = { generation, since: now, incident: a.state.generation, retiring: true };
            applyTransition(a, closeOut(a.state, now, root(a.config).settings, "monitoring_removed"));
            return "closing-out";
          }
          if (draining(a)) return "closing-out";
          completeCloseOut(a);
        }
        suspend(s, s.active); suspend(s, s.previous);
        delete s.active; delete s.candidate; delete s.previous;
        s.highWater = generation; s.revision++;
        return 200;
      }
      // A stale Worker version must not displace the working slot with a candidate
      // it cannot roll back. Revocation above is authorized by its own tombstone.
      if (!config || (s.active && !this.installed(s.active.config, trusted.deployments))) return 409;
      if (action === "prepare") {
        if (s.candidate && same(s.candidate.config, config)) return 200;
        if (generation <= s.highWater || s.candidate) return 409;
        s.candidate = { config, preparedAt: now, heartbeats: {}, ids: [] };
        // The service is wanted again: a retirement still closing out is withdrawn and the live writer evaluates evidence again.
        if (s.active?.closingOut?.retiring) delete s.active.closingOut;
        s.highWater = generation;
        return 200;
      }
      if (generation !== s.highWater) return 409;
      if (action === "restore") {
        if (s.candidate && same(s.candidate.config, config)) {
          // A withdrawn switch also withdraws its close-out: the live writer evaluates evidence again.
          delete s.candidate; if (s.active) delete s.active.closingOut;
          return 200;
        }
        if (!s.active || !same(s.active.config, config) || (s.previous && !this.installed(s.previous.config, trusted.deployments))) return 409;
        // see unresolved(): only this writer can stop its ladder, unless the one it goes back to takes the incident over
        if (unresolved(s.active) && (s.active.closingOut || s.previous?.config.mode !== "live")) return 409;
        if (s.previous) { delete s.previous.carried; handoff(s.active, s.previous, now); }
        suspend(s, s.active);
        const replaced = s.active.state.runs;
        s.active = s.previous; delete s.previous; delete s.pipeline;
        if (s.active) {
          const { runs } = s.active.state;
          if (runs) s.active.state = { ...s.active.state, runs: restoreRuns(runs, replaced) };
          delete s.active.closingOut;
          s.active.activatedAt = now;
          if (!s.active.state.peak) s.active.state.generation = s.incidentGeneration;
          // Beats went to the other writer meanwhile: restart each silence window from now.
          applyTransition(s.active, rearm(s.active.state, now, root(s.active.config).settings, nodeSettings(s.active.config)));
        }
        s.revision++;
        return 200;
      }
      if (command.action !== "activate") return 400;
      const proofs = proofMap(command.proofs);
      if (s.active && same(s.active.config, config)) {
        return s.active.activationProofs && canonicalJson(s.active.activationProofs) === canonicalJson(proofs) ? 200 : 409;
      }
      // Compare the installer proof to the latest durable beat in this transaction,
      // not to the one the client read before journaling or awaiting approval.
      if (!s.candidate || !same(s.candidate.config, config) || !ready(s.candidate, s.active, proofs, Date.now())) return 409;
      if (!available) return 503;
      const a = s.active;
      if (a?.closingOut) {
        // The same request completes the switch once the closed-out incident's work has drained.
        if (a.closingOut.generation !== generation) return 409;
        if (draining(a)) return "closing-out";
      } else if (a && unresolved(a) && config.mode === "shadow") {
        // Only a ready live-to-shadow switch closes out. To another live writer the incident moves with the switch.
        a.closingOut = { generation, since: now, incident: a.state.generation };
        applyTransition(a, closeOut(a.state, now, root(a.config).settings));
        return "closing-out";
      }
      if (config.mode === "live" && (s.suspended || unresolved(s.previous))) return 409;
      activate(s, now, proofs);
      return 200;
    }, 0, this.stateLimit()).catch((e: unknown) => { if (e instanceof CapacityError || e instanceof SwitchConflict) return 409; throw e; });
  }

  async ingest(input: AgentObservationV1, proof: string): Promise<Receipt | number> {
    const now = Date.now();
    if (!observation(input, now) || !this.own(input.service)) return 400;
    const { deployments } = trust(this.env);
    const authorized = (d: Deployment) => permits(d, input, proof) && this.installed(d, deployments);
    return transact(this.ctx.storage, now, (s, history): Receipt | number => {
      const active = s.active && authorized(s.active.config) ? s.active : undefined;
      const prepared = s.candidate && input.at >= s.candidate.preparedAt && authorized(s.candidate.config) ? s.candidate : undefined;
      const served = !active && !!prepared && !!s.active && !s.active.closingOut && this.installed(s.active.config, deployments) &&
        input.at >= s.active.activatedAt && s.active.config.nodes.some((m) => m.node === input.node && m.version);
      // The prepared generation itself judges nothing yet: a switched agent's failures and recoveries are for the live
      // writer that still serves. Agents don't resend a refused event, and an incident would never see its recovery.
      const candidate = input.kind === "heartbeat" || (served && s.active!.config.mode === "live") ? prepared : undefined;
      const slot = active ?? candidate;
      if (!slot || input.at < slot.preparedAt) return 409;
      const n = slot.config.nodes.find((n) => n.node === input.node)!;
      // Both slots can authorize this proof only for an identical node. Check identity
      // before consulting its ledger, so a bad payload never inherits a valid receipt.
      if (input.kind === "heartbeat" && (input.payload.version !== n.version || input.payload.configHash !== n.configHash)) return 409;
      slot.ids = slot.ids.filter((i) => i.at >= now - 5 * MINUTE);
      const replay = slot.ids.find((i) => i.id === input.id && i.node === input.node);
      if (replay) return replay.receipt;
      // An incident moved here is still about what happened before the switch.
      if (active && input.at < active.activatedAt && !active.carried) return 409;
      if (slot.ids.length >= REPLAY_LIMIT) return 429;
      if (input.kind === "heartbeat") {
        for (const target of [active, candidate]) {
          if (target && (target.heartbeats[input.node]?.at ?? 0) <= input.at) {
            target.heartbeats[input.node] = { ...input.payload, at: input.at };
          }
        }
      }
      const receipt: Receipt = { accepted: true };
      if (active) {
        applyTransition(active, reduce(active.state, input, root(active.config).settings, nodeSettings(active.config), now), AGENT_RESERVE.outbox, history);
        if (history) recordQuality(history, active, now);
        const onset = active.state.episodeOnset;
        if (input.kind === "heartbeat" && n.settings.diagnostics.local_recording?.enabled &&
            input.payload.features.includes("local_recording") && onset != null && onset + 5 * MINUTE >= now) {
          receipt.pinWindow = { from: Math.max(0, onset - 5 * MINUTE), to: onset + 2 * MINUTE };
        }
      }
      const serving = s.active;
      if (served && serving) {
        // A switched agent beats only the prepared generation until the rest of its service has switched too. It is alive,
        // so the serving writer must not call it silent.
        applyTransition(serving, reduce(serving.state, input, root(serving.config).settings, nodeSettings(serving.config), now),
          AGENT_RESERVE.outbox, history);
      }
      slot.ids.push({ node: input.node, id: input.id, at: input.at, receipt });
      return receipt;
    }, AGENT_RESERVE.bytes, this.stateLimit()).catch((e: unknown) => {
      // Nothing was stored, including the replay ID, so the agent's retry is evaluated afresh.
      if (e instanceof CapacityError) return 429;
      throw e;
    });
  }

  async status(): Promise<ServiceStatus> {
    const s = await this.read();
    const a = s.active, c = s.candidate;
    // Hash a single committed snapshot, never the manifest we are trying to verify.
    // WebCrypto runs outside storage transactions. No verifier or route leaves this object.
    const { deployments } = trust(this.env);
    const activeHash = a ? await sha256(canonicalJson(a.config)) : null;
    const candidate = c ? { generation: c.config.generation, hash: await sha256(canonicalJson(c.config)),
      preparedAt: c.preparedAt, heartbeats: c.heartbeats } : null;
    const installed = (!a || this.installed(a.config, deployments)) && (!c || this.installed(c.config, deployments));
    const known = a?.state.runs;
    const runs = known ? { through: known.through, readAt: known.readAt,
      unreadable: Object.values(known.schedules ?? {}).filter((k) => !k.readable).length } : null;
    return { generation: a?.config.generation ?? null, mode: a?.config.mode ?? null, revision: s.revision,
      highWater: s.highWater, installed, activeHash, heartbeats: a?.heartbeats ?? {}, candidate,
      incidentGeneration: a?.state.generation ?? s.incidentGeneration, openIncident: unresolved(a), activeSeverity: a?.state.activeSeverity ?? null,
      pendingSeverity: a?.state.pending?.severity ?? null, recoveredAt: a?.state.recoveredAt ?? null,
      lastProcessedMinute: a?.state.edge.lastAt == null ? null : a.state.edge.lastAt - MINUTE,
      shadow: a?.shadow ?? counters(), outboundPages: a?.outboundPages ?? 0, queued: a?.outbox.length ?? 0,
      closingOut: a?.closingOut ? { generation: a.closingOut.generation, since: a.closingOut.since,
        draining: a.outbox.filter((i) => i.effect.generation <= a.closingOut!.incident).length } : null,
      suspended: !!s.suspended || !!unresolved(s.previous), pipeline: s.pipeline ?? null, runs, cooldown: s.cooldown,
      skippedReopens: a?.skippedReopens ?? 0, delivery: s.delivery ?? null };
  }

  /** The operator endpoint reads the deployment fence and its matching page atomically. */
  async shadow(limit: number, cursor: string | null): Promise<ShadowPage | 400 | 404 | 409> {
    if (!Number.isInteger(limit) || limit < 1 || limit > SHADOW_PAGE_SIZE) return 400;
    const now = Date.now();
    return this.ctx.storage.transaction(async (txn) => {
      const s = await txn.get<Snapshot>(STORAGE_KEY);
      if (s?.active?.config.mode !== "shadow" || !this.installed(s.active.config)) return 404;
      return readShadow(txn, s.active, s.revision, now, limit, cursor);
    });
  }

  async collection() {
    const { active, revision, cooldown, pipeline } = await this.read();
    const d = active?.config;
    if (d && !this.installed(d)) throw new Error("unknown deployment");
    const target: ServiceTarget | null = d && hasWeb(d) ? { root: d.service, hosts: d.hosts, settings: root(d).settings } : null;
    return { generation: d?.generation ?? null, revision, cooldown, target, runs: active ? runsOf(active, Date.now(), pipeline) : null };
  }

  async edge(generation: number | null, revision: number, batch: EdgeCollection, at = Date.now(), cooldown = 0,
      runs?: RunsPayload): Promise<boolean> {
    const now = Date.now();
    return transact(this.ctx.storage, now, (s, history) => {
      s.cooldown = Math.max(s.cooldown, cooldown);
      const a = s.active;
      if (s.revision !== revision || generation !== (a?.config.generation ?? null) || at < (s.pipeline?.at ?? 0)) return false;
      if (!a) return true;
      if (!this.installed(a.config)) return false;
      this.abandoned(a);
      s.pipeline = { at, healthy: batch.issues.every(isDataQuality), issues: batch.issues };
      const web = hasWeb(a.config), due = runsOf(a, now) !== null;
      if (web) {
        // A minute newer than the settling margin may still be loading; it is never judged or recorded.
        if (batch.recent.length > 5 || batch.baseline.length > 5 || batch.recent.some((e) => e.at > settledEnd(at))) return false;
        // Only minutes that began after activation or restore belong to this generation. With an incident that moved here,
        // so do the settled ones its last writer hadn't judged yet: they may hold its recovery.
        const since = a.carried ? a.state.edge.lastAt ?? a.activatedAt : a.activatedAt;
        const recent = batch.recent.filter((e) => e.payload.minute >= Math.min(since, a.activatedAt));
        const newest = recent.reduce((i, e, j) => e.at > (recent[i]?.at ?? a.state.edge.lastAt ?? 0) ? j : i, -1);
        if (a.broken && newest >= 0) {
          const { payload } = recent[newest]!;
          recent[newest] = { ...recent[newest]!, payload: { ...payload, missing: mergeMissing(payload.missing ?? [], a.broken) } };
          delete a.broken;
        }
        applyTransition(a, reduceEdgeBatch(a.state, { recent, baseline: batch.baseline }, root(a.config).settings, nodeSettings(a.config)),
          EDGE_RESERVE.outbox, history);
        if (history) recordQuality(history, a, at, recent);
      }
      // After the traffic, so that the runs meet what it showed in the same minute.
      if (due && runs) {
        const { service } = a.config;
        applyTransition(a, reduce(a.state, { v: 1, kind: "runs", service, node: service, id: `runs:${at}`, at, payload: runs },
          root(a.config).settings, nodeSettings(a.config)), EDGE_RESERVE.outbox, history);
      }
      if (!web && history) recordQuality(history, a, at, undefined, due ? !!runs?.records : undefined);
      return true;
    }, EDGE_RESERVE.bytes, this.stateLimit()).catch((e: unknown) => {
      if (e instanceof CapacityError) return false; // The overlapping next collection retries these minutes.
      throw e;
    });
  }

  /** What the daily look at the site's own links found. Lost when the settings change first: the next day finds it again. */
  async links(generation: number | null, broken: MissingPage[]): Promise<void> {
    await transact(this.ctx.storage, Date.now(), (s) => {
      const a = s.active;
      if (!a || a.config.generation !== generation || !this.installed(a.config)) return;
      if (broken.length) a.broken = broken;
      else delete a.broken;
    }, EDGE_RESERVE.bytes, this.stateLimit());
  }

  async alarm(): Promise<void> {
    const now = Date.now(), token = crypto.randomUUID();
    const claim = (tick: boolean) => transact(this.ctx.storage, now, (s, history) => {
      const a = s.active;
      if (!a) return;
      if (!this.installed(a.config)) {
        suspend(s, a); delete s.active; s.revision++;
        return;
      }
      this.abandoned(a);
      const d = a.config;
      if (a.wakeAt !== null && a.wakeAt <= now) {
        // Fix the retry once; only a lapsed retry that failed again schedules the next one.
        if (!tick) { if (a.tickRetryAt === undefined || a.tickRetryAt <= now) a.tickRetryAt = now + MINUTE; }
        else {
          applyTransition(a, reduce(a.state, { v: 1, service: d.service, node: d.service, id: `tick:${a.wakeAt}`,
            kind: "tick", at: now, payload: { generation: a.state.generation, deadline: a.wakeAt } }, root(d).settings, nodeSettings(d)),
            OUTBOX_LIMIT, history);
          if (history) recordQuality(history, a, now);
        }
      }
      if (a.sync?.lease && a.sync.lease.until <= now) delete a.sync.lease;
      const next = nextProviderWork(a, now);
      if (!next || next.due > now || d.mode !== "live" || !d.routing) return;
      const base = { revision: s.revision, config: d, routing: d.routing, links: a.links, until: now + LEASE_MS };
      if (next.sync) {
        // Persist the rate limit before I/O, independently of the shorter lease. On
        // eviction even a lost reply cannot trigger a second poll in the same minute.
        next.sync.lease = { token, until: base.until };
        next.sync.due = now + MINUTE;
        next.sync.attempts++;
        return { ...base, effect: null, attempts: next.sync.attempts,
          target: { service: d.service, generation: a.state.generation, mode: d.mode } };
      }
      const item = next.item;
      if (!item) return;
      // A timed-out lease may have already sent the write: only a lookup may follow.
      const lookup = !!item.closedIncidentId || item.reconcile || !!item.claim;
      if (!lookup && item.effect.kind === "page" && !currentPage(a, item.effect)) {
        retirePage(a, item.effect.id);
        return;
      }
      // Unknown pre-upgrade claim time: start one conservative quiet window now.
      if (!lookup || item.lastWriteAt === undefined) item.lastWriteAt = now;
      item.claim = token;
      item.attempts++;
      item.due = base.until;
      const links = item.closedIncidentId ? { incidentId: item.closedIncidentId } : a.links;
      return { ...base, links, closedIncidentId: item.closedIncidentId, lookup, effect: item.effect,
        attempts: item.attempts, lastWriteAt: item.lastWriteAt };
    }, tick ? 8192 : 0, this.stateLimit()); // A tick leaves byte room for the claim-only drain below.
    // A deadline that cannot fit must not prevent the drain that would make room for it.
    const work = await claim(true).catch((e: unknown) => {
      if (e instanceof CapacityError) return claim(false);
      throw e;
    });
    if (!work) return;
    const owner = (s: Snapshot) => {
      const a = s.active;
      if (!a || s.revision !== work.revision || !same(a.config, work.config) || !this.installed(a.config)) return;
      // A parked marker owns only its original incident ID and claim, never the new writer's links.
      if (work.effect && work.closedIncidentId) {
        const marker = a.outbox.find((i) => i.claim === token);
        return marker?.closedIncidentId === work.closedIncidentId && marker.effect.id === work.effect.id ? a : undefined;
      }
      return a.links.incidentId === work.links.incidentId && a.links.pageId === work.links.pageId &&
        a.links.notificationId === work.links.notificationId ? a : undefined;
    };
    const canWrite = async () => {
      if (work.effect && work.closedIncidentId) return false;
      const a = owner(await this.read()), effect = work.effect;
      if (!a || a.config.mode !== "live" || Date.now() >= work.until) return false;
      if (!effect) return a.sync?.lease?.token === token && a.state.generation === work.target.generation && linkedPending(a);
      // An explicit cancellation still owns its old target after local recovery or a new generation.
      return (effect.kind !== "page" || currentPage(a, effect)) && effect.generation > a.resolvedThrough &&
        a.outbox.some((i) => i.claim === token && i.effect.id === effect.id);
    };
    let receipt: ReceiptFromProvider | null = null;
    let hold: DeliveryCode | undefined;
    try {
      const adapter = this.provider({ routing: work.routing, owners: work.config.owners, ...work.links, effect: work.effect,
        attempts: work.attempts, canWrite, ...(work.effect && { lastWriteAt: work.lastWriteAt }),
        log: ({ code }) => { if (holds.has(code)) hold = code; } });
      if (adapter) {
        if (!work.effect) receipt = await adapter.sync(work.target);
        else receipt = work.lookup ? await adapter.reconcile(work.effect.id) : await adapter.deliver(work.effect);
      }
    } catch { /* A transport failure never establishes that a write did not happen. */ }
    const finished = Date.now();
    const record = (atLimit: boolean) => transact(this.ctx.storage, finished, (s) => {
      const a = owner(s);
      if (!a || finished >= work.until) return;
      if (work.effect) {
        const item = a.outbox.find((i) => i.claim === token);
        if (!item) return;
        if (item.closedIncidentId) {
          settleMarker(a, item, receipt, finished, atLimit);
          if (a.state.generation !== item.effect.generation) return;
        } else settle(a, item, receipt, finished, atLimit);
      } else {
        if (a.sync?.lease?.token !== token) return;
        delete a.sync.lease;
        if (a.state.generation !== work.target.generation || !linkedPending(a)) return;
        if (receipt?.disposition === "confirmed" && receipt.incidentId === a.links.incidentId &&
            (receipt.pageId === undefined || receipt.pageId === a.links.pageId)) {
          observeProvider(a, work.target.generation, receipt, finished, atLimit);
        }
      }
      if (a.sync && receipt?.retryAfterMs) a.sync.due = Math.max(a.sync.due, finished + receipt.retryAfterMs);
      if (hold) s.delivery = { code: hold, kind: work.effect?.kind ?? "sync", attempts: work.attempts, at: finished };
    }, atLimit ? 0 : SETTLE_RESERVE, this.stateLimit());
    // A receipt must never be lost at the state limit: retry once in the bounded, shrinking form.
    await record(false).catch((e: unknown) => {
      if (e instanceof CapacityError) return record(true);
      throw e;
    });
  }
}

function currentPage(a: Active, page: Extract<Effect, { kind: "page" }>): boolean {
  return page.generation === a.state.generation && !!a.state.peak && rank(page.severity) > rank(a.state.ack) &&
    (page.callAt === null ? a.state.notifications.at(-1)?.id === page.id : a.state.pending?.id === page.id);
}

function retirePage(a: Active, id: string) {
  a.outbox = a.outbox.filter(({ effect }) => effect.id !== id && !(effect.kind === "cancel" && effect.notificationId === id));
}

/** Highest announcement the person was shown before closing this generation. A closed create was itself shown. */
function shownThrough(a: Active, generation: number, e?: Effect): number {
  const confirmed = a.confirmed?.generation === generation ? a.confirmed.sequence : 0;
  return e?.kind === "open" ? Math.max(confirmed, sequenceOf(e)) : confirmed;
}

function backoff(item: Active["outbox"][number], result: ReceiptFromProvider | null, now: number) {
  delete item.claim;
  item.due = now + Math.max(1000 * 2 ** Math.min(8, item.attempts), result?.retryAfterMs ?? 0);
}

/** A closed note proves visibility only. It cannot ACK, resolve, replace links or delay a newer ladder. */
function settleMarker(a: Active, item: Active["outbox"][number], result: ReceiptFromProvider | null, now: number, atLimit: boolean) {
  const found = result?.disposition === "confirmed" && result.incidentId === item.closedIncidentId;
  if (!found && result?.disposition !== "rejected") return backoff(item, result, now);
  a.outbox = a.outbox.filter((i) => i !== item);
  const next = reconcileClosedNote(a.state, item.effect.generation, found, now, root(a.config).settings, atLimit);
  if (a.state.generation !== item.effect.generation || found) {
    a.state.dismissed = next.state.dismissed; // leave the current writer's deadlines and capacity retry alone
    return;
  }
  if (atLimit) {
    const dropped = Object.values(next.state.active).filter((c) => c.deferred && !a.state.active[c.key]?.deferred);
    if (dropped.length) a.skippedReopens = (a.skippedReopens ?? 0) + dropped.length;
  }
  applyTransition(a, next);
}

/** At capacity, record the closure but leave unseen symptoms eligible on their next report. */
function settle(a: Active, item: Active["outbox"][number], result: ReceiptFromProvider | null, now: number, atLimit = false) {
  const e = item.effect;
  // Each settlement can free reserved room, so a blocked deadline gets another attempt.
  delete a.tickRetryAt;
  if (result?.disposition !== "confirmed" || !result.incidentId || result.incidentId.length > 128 ||
      (a.links.incidentId && result.incidentId !== a.links.incidentId) || (result.pageId?.length ?? 0) > 128) {
    item.reconcile = result?.disposition !== "rejected";
    // Cancellation could have been queued during delivery or reconciliation.
    // Once absence is certain, neither the original page nor its cancel is due.
    if (e.kind === "page" && !item.reconcile && !currentPage(a, e)) {
      retirePage(a, e.id);
      return;
    }
    return backoff(item, result, now);
  }
  a.outbox = a.outbox.filter((i) => i !== item);
  a.links.incidentId = result.incidentId;
  if (e.kind === "page") {
    a.outboundPages++;
    if (e.callAt !== null) {
      a.links.notificationId = e.id;
      a.links.pageId = result.pageId;
      if (linkedPending(a)) a.sync = { due: now + MINUTE, attempts: 0 };
    }
  }
  if (e.kind === "cancel") { delete a.links.notificationId; delete a.links.pageId; delete a.sync; }
  // A confirmed page was shown too. It may have overtaken a held note (see upcoming()), and it
  // shows the person every announcement before it: notes never overtake notes.
  if (!result.resolved && (e.kind === "open" || e.kind === "note" || e.kind === "page") && e.generation === a.state.generation) {
    a.confirmed = { generation: e.generation, sequence: Math.max(shownThrough(a, e.generation), sequenceOf(e)) };
  }
  observeProvider(a, e.generation, result, now, atLimit, e);
}

/** A sync or verified cancel can observe closure while a lost note is backing off. Fence
 * the generation immediately, but never infer whether that announcement was shown. */
function closeGeneration(a: Active, generation: number, now: number, atLimit: boolean, e?: Effect) {
  a.resolvedThrough = Math.max(a.resolvedThrough, generation);
  delete a.sync;
  // FIFO permits only one uncertain announcement. A linked page implies a confirmed open.
  // Detach the note's lookup but close the reducer now, including if no marker ever returns.
  const marker = e?.kind !== "resolve" && a.state.generation === generation && a.links.incidentId
    ? a.outbox.find((i) => i.effect.generation === generation && i.effect.kind === "note" && i.reconcile) : undefined;
  if (marker) marker.closedIncidentId = a.links.incidentId;
  const pendingSequence = marker && sequenceOf(marker.effect);
  a.outbox = a.outbox.filter((i) => i.closedIncidentId || i.effect.generation > generation);
  const shown = shownThrough(a, generation, e);
  a.links = {};
  delete a.confirmed;
  if (e?.kind === "resolve") return;
  if (atLimit && a.state.generation === generation) {
    const dropped = Object.values(a.state.active).filter((c) => canCarry(c, shown) &&
      (pendingSequence === undefined || c.announced !== pendingSequence));
    a.skippedReopens = (a.skippedReopens ?? 0) + dropped.length;
  }
  applyTransition(a, dismiss(a.state, { generation, at: now, confirmed: shown, pendingSequence, dropUnseen: atLimit }, root(a.config).settings));
}

/** Sync has no effect or announcement. It can carry the same evidence of a person's action as a receipt. */
function observeProvider(a: Active, generation: number, result: ReceiptFromProvider, now: number, atLimit: boolean, e?: Effect) {
  if (e?.kind === "resolve" || result.resolved || generation <= a.resolvedThrough) {
    closeGeneration(a, generation, now, atLimit, e);
  } else if (result.ack && a.state.generation === generation) {
    applyTransition(a, acknowledge(a.state, { ...result.ack, at: now, generation }));
    // One-shot Minor notifications have no corresponding cancel effect.
    a.outbox = a.outbox.filter(({ effect }) => effect.kind !== "page" || rank(effect.severity) > rank(a.state.ack));
  }
}
