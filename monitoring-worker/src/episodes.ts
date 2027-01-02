import type { MonitoringMode } from "../../src/monitoring/types.js";
import { SETTLE_MINUTES, settledEnd } from "./edge.js";
import type { RunsState } from "./runs.js";
import type { EdgeCollection, ObservationV1, Settings, Severity } from "./types.js";
import {
  edgeSignals, emptySources, heartbeatSignals, hostEvidence, heartbeatDeadline, hostKey, hostSignal, MINUTE, ordered, rank,
  missingSignals, recordHeartbeat, rememberAgent, runsSignals, type Sources, type Symptom,
} from "./signals.js";

/** A page names a few causes; the incident lists them all. */
const MAX_PAGE_SIGNALS = 3;

type Reason = "recurrence" | "promotion" | "symptoms" | "recovered" | "idle" | "unknown" | "late" | "recovery_unconfirmed" | CloseOutReason;
type Operation =
  /** `pageId`: the page this incident makes itself. Only of a Minor one, which messages once and has nothing to cancel. */
  | { kind: "open"; severity: Severity; signals: Symptom[]; pageId?: string }
  | { kind: "note"; reason: Reason; severity: Severity | null; peak: Severity; signals: Symptom[] }
  /** `signals`: what is wrong at this severity, so the message says so without opening the incident. Absent in old state. */
  | { kind: "page"; severity: Severity; callAt: number | null; signals?: Symptom[] }
  | { kind: "cancel"; notificationId: string }
  | { kind: "resolve"; reason: "healthy" | "recovery_unconfirmed" | CloseOutReason };
export type Effect = Operation & { id: string; generation: number; service: string; mode: MonitoringMode; at: number };

export interface ServiceState extends Sources {
  service: string;
  mode: MonitoringMode;
  hasWeb: boolean;
  generation: number;
  sequence: number;
  now: number;
  closedAt: number | null;
  peak: Severity | null;
  active: Record<string, Symptom>;
  activeSeverity: Severity | null;
  starts: number[];
  /** Notification/recording onset, including episodes excluded from the flapping count. */
  episodeOnset: number | null;
  episodeOpen: boolean;
  episodePeak: Severity | null;
  /** This episode's start is in `starts`. Only one that reached Major counts. Absent in old state, which counted every start. */
  episodeCounted?: boolean;
  flapping: Severity | null;
  recoveredAt: number | null;
  /** Unlike the running recovery clock this fence survives a gap or recurrence. */
  lastRecoveryAt: number | null;
  /** Edge time at which the last serious failure of the site cleared. Unlike the fields of an incident it survives every
   * closure: a Worker's crashes are known later than that, and older ones belong to that outage. Absent until then. */
  siteRecoveredAt?: number;
  recoverAfter: number;
  edgeChecks: string[];
  availabilityAfter: number | null;
  /** Newest host or heartbeat transition on a web service. Recovery waits for a settled edge minute
   * that closes after it: earlier minutes covering that outage may still be pending. Absent in old state. */
  settleAfter?: number | null;
  gap: "idle" | "unknown" | null;
  /** Gap kinds already noted in this episode, so a quiet site's flips don't fill the timeline. Absent in old state. */
  gapsNoted?: ("idle" | "unknown")[];
  idleSince: number | null;
  ack: Severity | null;
  notifications: { id: string; severity: Severity }[];
  /** Minor problems this incident already sent a message about. Absent in old state. */
  told?: string[];
  pending: { id: string; severity: Severity; callAt: number } | null;
  lastLateMinute: number | null;
  /** Human closure mutes repeats until clear or worsening. A provisional mute also
   * awaits the ambiguous note marker for the indicated closed generation. */
  dismissed: Record<string, Symptom & { awaiting?: number }>;
}

export interface Transition { state: ServiceState; effects: Effect[]; wakeAt: number | null }

function incident() {
  return { peak: null, active: {}, activeSeverity: null, starts: [], episodeOnset: null, episodeOpen: false, episodePeak: null, flapping: null,
    recoveredAt: null, lastRecoveryAt: null, recoverAfter: 0, edgeChecks: [], availabilityAfter: null, settleAfter: null, gap: null, gapsNoted: [], idleSince: null, ack: null, notifications: [],
    pending: null, lastLateMinute: null };
}

/** hasWeb is the root's enabled edge-monitoring capability, not the reporting node's. `runs`: only for a Worker's service. */
export function initialState(service: string, mode: MonitoringMode = "shadow", hasWeb = false, runs?: RunsState): ServiceState {
  return { service, mode, hasWeb, now: 0, generation: 0, sequence: 0, closedAt: null, dismissed: {}, ...incident(), ...emptySources(),
    ...(runs ? { runs } : {}) };
}

const needsEdge = (s: ServiceState) => s.hasWeb || s.edgeChecks.length > 0;
const reportable = (c: Symptom) => !c.uncertain && !c.deferred;

// Edge time trails the wall clock by the settling margin. Past that, allow a collection cycle
// for the next settled minute. A missing cron must not leave an edge-only notification
// escalating, or count as positive evidence on a timer.
const EDGE_EVIDENCE = (SETTLE_MINUTES + 2) * MINUTE;
function evidenceDeadline(s: ServiceState): number | null {
  if (!s.peak || !needsEdge(s) || s.edge.lastAt === null) return null;
  const fresh = Object.values(s.active).some((signal) => signal.source === "edge" && reportable(signal));
  return fresh || !s.gap ? s.edge.lastAt + EDGE_EVIDENCE : null;
}

function wakeAt(s: ServiceState): number | null {
  let next = evidenceDeadline(s) ?? Infinity;
  if (!needsEdge(s) && s.recoveredAt !== null) next = Math.min(next, s.recoveredAt + s.recoverAfter);
  for (const { deadline } of Object.values(s.heartbeats)) next = Math.min(next, deadline ?? Infinity);
  // callAt is descriptive only. The provider, never this alarm, owns the notification ladder.
  return next === Infinity ? null : next;
}

function result(state: ServiceState, effects: Effect[] = []): Transition {
  return { state, effects, wakeAt: wakeAt(state) };
}

function emit(s: ServiceState, out: Effect[], operation: Operation): string {
  const id = `${s.service}:${s.generation}:${++s.sequence}:${operation.kind}`;
  out.push({ ...operation, id, service: s.service, generation: s.generation, mode: s.mode, at: s.now });
  return id;
}

function note(s: ServiceState, out: Effect[], reason: Reason, signals: Symptom[] = []): void {
  if (s.peak) emit(s, out, { kind: "note", reason, severity: s.activeSeverity, peak: s.peak, signals });
}

function cancel(s: ServiceState, out: Effect[]): void {
  if (!s.pending) return;
  emit(s, out, { kind: "cancel", notificationId: s.pending.id });
  s.pending = null;
}

/** Call only after installation is confirmed. Retries must not keep moving the deadline. */
export function enroll(state: ServiceState, node: string, at: number, settings: Settings): Transition {
  const prior = state.heartbeats[node];
  if (prior && (prior.passiveUntil === undefined || !settings.checks.agent_silent?.enabled)) return result(state);
  const s = { ...state };
  recordHeartbeat(s, node, at, settings);
  return result(s);
}

/** Provider ACKs cover this severity and below for this generation, not future promotions. */
export function acknowledge(state: ServiceState, ack: {
  generation: number; at: number; severity: Severity; notificationId?: string;
}): Transition {
  if (!state.peak || ack.generation !== state.generation || rank(ack.severity) <= rank(state.ack) ||
      rank(ack.severity) > rank(state.peak)) return result(state);
  if (ack.notificationId !== undefined && !state.notifications.some((page) =>
    page.id === ack.notificationId && page.severity === ack.severity)) return result(state);
  const s = { ...state, ack: ack.severity, now: Math.max(state.now, ack.at) };
  const out: Effect[] = [];
  if (s.pending && rank(s.pending.severity) <= rank(s.ack)) cancel(s, out);
  return result(s, out);
}

/** The announcing sequence of an effect, the third field of its stable `${service}:${generation}:${seq}:${kind}` ID. */
export function sequenceOf(effect: Effect): number {
  const sequence = Number(effect.id.split(":").at(-2));
  if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error("invalid announcement sequence");
  return sequence;
}

export interface Closure {
  generation: number;
  /** Settlement time of the receipt that reported the closure. */
  at: number;
  /** Highest open/note sequence of this generation the person was shown before closing it. */
  confirmed: number;
  /** Only this announcement is ambiguous; unrelated unseen failures can proceed immediately. */
  pendingSequence?: number;
  /** Extreme pressure: skip this carry without treating the evidence as seen. */
  dropUnseen?: boolean;
}

/** Seen only if an open or note that the person was shown announced it. */
export const seen = (signal: Symptom, confirmed: number) => signal.announced !== undefined && signal.announced <= confirmed;
export const canCarry = (signal: Symptom, confirmed: number) => reportable(signal) && !seen(signal, confirmed);

/**
 * The provider reports that a person closed this generation. Symptoms the person was shown are muted:
 * repeats stay quiet until they clear or worsen. Unseen symptoms continue as one episode in a fresh
 * generation, which announces and pages them; once shown there they cannot reopen it again. An unseen
 * symptom in an evidence gap is neither muted nor carried, so resumed failing evidence raises it afresh.
 */
export function dismiss(state: ServiceState, closure: Closure, settings: Settings): Transition {
  if (!state.peak || closure.generation !== state.generation) return result(state);
  const symptoms = Object.values(state.active);
  const pending = (c: Symptom) => closure.pendingSequence !== undefined && c.announced === closure.pendingSequence && canCarry(c, closure.confirmed);
  const muted = symptoms.filter((c) => seen(c, closure.confirmed) || pending(c))
    .map((c) => pending(c) ? { ...c, awaiting: closure.generation } : c);
  // Pressure defers the announcement, not the failure. Keep its onset and task history
  // until a fresh report for that stream confirms or clears it, even across another closure.
  const continuing = symptoms.filter((c) => c.deferred || (!pending(c) && canCarry(c, closure.confirmed))).map((c) => {
    const copy = { ...c };
    delete copy.announced; // announced again by the new generation's open
    if (closure.dropUnseen) copy.deferred = true;
    return copy;
  });
  const carried = continuing.filter((c) => !c.deferred);
  const ongoing = continuing.length > 0;
  const dismissed = Object.fromEntries(Object.entries({ ...state.dismissed, ...Object.fromEntries(muted.map((m) => [m.key, m])) })
    .sort(([, a], [, b]) => b.at - a.at).slice(0, 1024));
  // Every incident field is set explicitly. Service history (sources, starts, flapping) survives a
  // closure, as does the evidence coverage of a carried episode.
  const s: ServiceState = {
    ...state,
    now: Math.max(state.now, closure.at),
    dismissed,
    active: Object.fromEntries(continuing.map((c) => [c.key, c])),
    // An ongoing symptom's delayed clear must still apply; otherwise fence at the last processed event.
    closedAt: ongoing ? state.closedAt : state.now,
    peak: null, activeSeverity: null, episodeOpen: ongoing, episodePeak: null, ack: null, notifications: [], pending: null,
    recoveredAt: null, recoverAfter: 0, idleSince: null, lastLateMinute: null,
    starts: state.starts, flapping: state.flapping, episodeOnset: ongoing ? state.episodeOnset : null,
    edgeChecks: ongoing ? state.edgeChecks : [], availabilityAfter: ongoing ? state.availabilityAfter : null,
    settleAfter: ongoing ? state.settleAfter ?? null : null,
    gap: ongoing ? state.gap : null, lastRecoveryAt: ongoing ? state.lastRecoveryAt : null,
  };
  return announceCarry(s, carried, settings);
}

/** Resolve only the provisional mutes owned by this marker. Never replay an old
 * episode into a newer generation. An absent note releases its stream for fresh evidence. */
export function reconcileClosedNote(state: ServiceState, generation: number, found: boolean, at: number,
    settings: Settings, dropUnseen: boolean): Transition {
  const s = { ...state, dismissed: { ...state.dismissed }, active: { ...state.active } };
  const carried: Symptom[] = [];
  for (const [key, muted] of Object.entries(s.dismissed)) {
    if (muted.awaiting !== generation) continue;
    const { awaiting: _, ...signal } = muted;
    if (found) { s.dismissed[key] = signal; continue; }
    delete s.dismissed[key];
    if (s.generation !== generation || s.peak || s.active[key]) continue;
    // Never re-arm an edge failure whose last positive evidence has expired or gone missing.
    if (signal.source === "edge" && (s.edge.lastAt !== signal.at || at >= signal.at + EDGE_EVIDENCE)) continue;
    delete signal.announced;
    if (dropUnseen) signal.deferred = true;
    s.active[key] = signal;
    carried.push(signal);
  }
  if (!carried.length) return result(s);
  s.now = Math.max(s.now, at);
  s.episodeOpen = true; // same failure, not a new flapping start
  s.episodeOnset = Math.min(...carried.map((c) => c.at), s.episodeOnset ?? Infinity);
  s.edgeChecks = [...new Set([...s.edgeChecks, ...carried.filter((c) => c.source === "edge").map((c) => c.key)])];
  return announceCarry(s, dropUnseen ? [] : carried, settings);
}

function announceCarry(s: ServiceState, carried: Symptom[], settings: Settings): Transition {
  if (!carried.length) return result(s);
  const out: Effect[] = [];
  failing(s, out, settings, carried.reduce<Severity>((a, b) => higher(a, b.severity) ?? a, carried[0]!.severity), carried, true);
  return result(s, out);
}

/** `at` fences later evidence. Edge verdicts pass their own minute time: it trails the wall clock by
 * the settling margin, and a wall-clock fence would discard the next settled minutes unseen. */
function resolve(s: ServiceState, out: Effect[], reason: "healthy" | "recovery_unconfirmed", at = s.now): void {
  cancel(s, out);
  if (reason === "recovery_unconfirmed") note(s, out, reason);
  emit(s, out, { kind: "resolve", reason });
  Object.assign(s, incident(), { closedAt: at });
}

/** Why a live writer closes out its open incident: handing the service over to shadow, or a reviewed
 * retirement that removes the service from monitoring. */
export type CloseOutReason = "switched_to_shadow" | "monitoring_removed";
/** The live writer is handing the service over (to shadow, or to nothing on a reviewed retirement): stop its
 * ladder and close its open incident, with a note saying why. Evidence stays current: symptoms still failing
 * continue in a fresh generation, whose announcements the coordinator holds until the switch or retirement
 * completes (dropped) or is withdrawn (sent). */
export function closeOut(state: ServiceState, at: number, settings: Settings, reason: CloseOutReason = "switched_to_shadow"): Transition {
  if (!state.peak) return result(state);
  const s = { ...state, now: Math.max(state.now, at) };
  const out: Effect[] = [];
  cancel(s, out);
  note(s, out, reason);
  emit(s, out, { kind: "resolve", reason });
  // Nothing was seen in the sense of a person's closure: every reportable symptom continues.
  const carried = dismiss(s, { generation: s.generation, at: s.now, confirmed: 0 }, settings);
  const next = carried.state;
  // Same rule as edge recovery: a wall-clock fence would drop settled minutes not yet collected.
  if (next.hasWeb && next.closedAt === s.now) next.closedAt = Math.min(s.now, settledEnd(s.now), next.edge.lastAt ?? Infinity);
  return result(next, [...out, ...carried.effects]);
}

/** A writer handed over to another keeps its evidence but announces nothing. Its incident was closed
 * out and any later announcement was held back. A restore re-announces edge failures still in its evidence,
 * and every other failure only once it is reported again. Agent silence restarts its window at the restore. */
export function retire(state: ServiceState): ServiceState {
  if (!state.peak) return state;
  const silence = (key: string) => key.startsWith("agent_silent:");
  const active = Object.fromEntries(Object.entries(state.active).filter(([key]) => !silence(key)).map(([key, c]) => {
    // The slot hears nothing after the switch and agents never resend a one-shot clear, so a host symptom
    // kept here may be long over by a restore. So may a failing job or a crash, whose runs aren't read in the slot.
    // Only fresh evidence for its key can page or clear it.
    const copy: Symptom = c.source === "edge" ? { ...c } : { ...c, deferred: true };
    delete copy.announced;
    return [key, copy];
  }));
  // Silence is judged afresh after a restore (see rearm), so a mute from this slot must not hide it.
  const dismissed = Object.fromEntries(Object.entries(state.dismissed).filter(([key]) => !silence(key)));
  return { ...state, active, dismissed, peak: null, activeSeverity: null, episodePeak: null, ack: null, notifications: [],
    pending: null, recoveredAt: null, recoverAfter: 0, idleSince: null, lastLateMinute: null };
}

/** A writer whose open incident moved to another one has nothing left to announce or resolve. */
export function release(state: ServiceState, at: number): ServiceState {
  return { ...state, ...incident(), dismissed: {}, closedAt: at };
}

/** A restored writer heard no beats while it was in the rollback slot. Each node without raised silence
 * gets a full window from the restore: continued silence pages after it, as for a newly enrolled agent. */
export function rearm(state: ServiceState, at: number, root: Settings, nodes: Record<string, Settings> = {}): Transition {
  const heartbeats = { ...state.heartbeats };
  for (const [node, beat] of Object.entries(state.heartbeats)) {
    if (beat.passiveUntil !== undefined || state.active[`agent_silent:${node}`]) continue;
    const deadline = heartbeatDeadline(at, nodes[node] ?? root);
    if (deadline !== null) heartbeats[node] = { ...beat, deadline: Math.max(deadline, beat.deadline ?? -Infinity) };
  }
  return result({ ...state, heartbeats });
}

/** A stale mute still suppresses its own repeats, not another stream's flapping. */
function hasFailingMute(s: ServiceState, settings: Settings, at: number): boolean {
  const cutoff = at - settings.incident.recovery_minutes * MINUTE;
  return Object.values(s.dismissed).some((c) => {
    if (c.source === "host" && "node" in c.evidence) {
      if (s.hostTimes[c.key] === undefined) return false;
      // Host failures are one-shot: on enrolled nodes an uncleared symptom remains
      // current while the node is alive, even when silence alerts are disabled.
      const beat = s.heartbeats[c.evidence.node];
      if (beat) return (beat.deadline ?? beat.passiveUntil ?? 0) > at;
    }
    return c.at > cutoff;
  });
}

function refreshFlapping(s: ServiceState, settings: Settings, at: number, counts: boolean): void {
  const rule = settings.checks.flapping;
  const cutoff = at - (rule?.window_minutes ?? 30) * MINUTE;
  s.starts = s.starts.filter((t) => t > cutoff);
  if (counts && !hasFailingMute(s, settings, at)) s.starts.push(at);
  // The schema caps every configurable count at 120. Older starts cannot affect the decision.
  s.starts = s.starts.slice(-120);
  s.flapping = rule?.enabled && s.starts.length >= rule.failures ? rule.severity : null;
}

function higher(a: Severity | null, b: Severity | null) { return rank(a) > rank(b) ? a : b; }
const serious = (severity: Severity) => rank(severity) >= rank("major");
/** Flapping raises Major problems. A Minor one that keeps coming back stays Minor: it messages and never calls. */
const raised = (s: ServiceState, severity: Severity): Severity => serious(severity) ? higher(severity, s.flapping)! : severity;

/** Stamp new or worsened symptoms with the open/note just emitted for them. */
function announce(s: ServiceState, changes: Symptom[]): void {
  for (const change of changes) {
    const current = s.active[change.key];
    if (change.active && current && current.announced === undefined) s.active[change.key] = { ...current, announced: s.sequence };
  }
}

/** What a person would call the same problem: each lost task of a workload is another restart of it, and each removed
 * schedule is a change of its own. */
function problem(s: Symptom): string {
  const { taskId, removed } = s.evidence as { taskId?: string; removed?: string[] };
  if (removed) return `${s.key}:${removed.join()}`;
  return taskId && s.key.endsWith(`:${taskId}`) ? s.key.slice(0, -taskId.length - 1) : s.key;
}

function failing(s: ServiceState, out: Effect[], settings: Settings, severity: Severity, changes: Symptom[], sustained: boolean): void {
  const opening = !s.peak;
  const resuming = sustained && !s.pending && rank(s.activeSeverity) < rank("major");
  // Simultaneous recovered pulses share both the distinct UTC start and its notification peak.
  const onset = changes.reduce((at, c) => c.source === "heartbeat" && c.active ? Math.min(c.at, at) : at, s.now);
  const beginning = !s.episodeOpen && s.episodeOnset !== onset;
  if (beginning) {
    s.episodePeak = null;
    s.episodeCounted = false;
    s.gapsNoted = [];
    s.episodeOnset = onset;
  }
  // Reopening a deferred episode ages its window without counting a new failure.
  // An episode counts once, when it first reaches Major.
  const counts = s.episodeCounted === false && serious(severity);
  if (beginning || opening || counts) refreshFlapping(s, settings, onset, counts);
  if (counts) s.episodeCounted = true;
  s.episodeOpen = true;
  severity = raised(s, severity);
  s.recoveredAt = null;
  s.idleSince = null;
  s.activeSeverity = severity;
  s.peak = higher(s.peak, severity);
  const increased = rank(severity) > rank(s.episodePeak);
  if (opening) {
    s.generation++;
    s.sequence = 0;
    s.told = [];
    emit(s, out, { kind: "open", severity, signals: changes });
  } else if (beginning || increased || changes.length) {
    note(s, out, beginning ? "recurrence" : increased ? "promotion" : "symptoms", changes);
  }
  announce(s, changes);
  if (s.pending && s.pending.severity !== severity) cancel(s, out);
  // A canceled Major ladder needs a fresh policy on the transition back to Major.
  // Its historical peak still suppresses repeats, in particular immediate Critical calls.
  if (increased) s.episodePeak = severity;
  else if (!resuming || severity !== "major") return;
  if (rank(severity) <= rank(s.ack)) return;
  const callAt = severity === "minor" ? null : severity === "critical" ? s.now : s.now + 15 * MINUTE;
  const worst = Object.values(s.active).filter((a) => a.severity === severity && !a.uncertain).slice(0, MAX_PAGE_SIGNALS);
  if (severity === "minor") {
    // The same Minor problem coming back is a note in the incident, not another message.
    const told = s.told ?? [], news = worst.map(problem).filter((p) => !told.includes(p));
    if (worst.length && !news.length) return;
    s.told = [...told, ...news].slice(-128);
  }
  const id = emit(s, out, { kind: "page", severity, callAt, ...(worst.length ? { signals: worst } : {}) });
  const opened = out.find((e) => e.kind === "open" && e.generation === s.generation);
  if (opened?.kind === "open" && severity === "minor") opened.pageId = id;
  // ACK correlation outlives cancellation, including for one-shot Minor notifications.
  s.notifications = [...s.notifications, { id, severity }].slice(-128);
  if (callAt !== null) s.pending = { id, severity, callAt };
}

/** Apply all changes in one observation before checking recovery or paging. `at` stamps a recovery,
 * in edge time for an edge verdict (see `resolve`). */
function update(s: ServiceState, out: Effect[], settings: Settings, signals: Symptom[], pulseKey?: string, at = s.now): void {
  const changes: Symptom[] = [];
  for (const signal of signals) {
    const previous = s.active[signal.key];
    const muted = s.dismissed[signal.key];
    if (muted && !previous) {
      if (signal.active && rank(signal.severity) <= rank(muted.severity)) {
        s.dismissed[signal.key] = { ...muted, at: Math.max(muted.at, signal.at) };
        continue;
      }
      delete s.dismissed[signal.key];
    }
    if (!signal.active && !previous) continue;
    // A repeat, a resumption after a gap or a lower severity was already announced; a worse one is new.
    const kept = previous && rank(previous.severity) >= rank(signal.severity) && previous.announced !== undefined
      ? { announced: previous.announced } : {};
    if (signal.active && previous && reportable(previous) && previous.severity === signal.severity) {
      s.active[signal.key] = { ...signal, repeats: (previous.repeats ?? 0) + 1, ...kept };
      continue;
    }
    if (signal.active) s.active[signal.key] = { ...signal, ...kept };
    else delete s.active[signal.key];
    changes.push(previous?.repeats ? { ...signal, repeats: previous.repeats } : signal);
  }
  // Spec §8: delayed data is unknown, not healthy. Edge minutes trail the wall clock by the settling
  // margin, so a host or heartbeat transition is covered only by edge minutes judged later.
  if (s.hasWeb) for (const c of changes) if (c.source !== "edge") s.settleAfter = Math.max(s.settleAfter ?? 0, Math.min(c.at, s.now));
  const remaining = Object.values(s.active);
  if (remaining.length > 1024) throw new Error("too many concurrent monitoring signals");
  const confirmed = remaining.filter(reportable);
  let severity = confirmed.reduce<Severity | null>((a, b) => higher(a, b.severity), null);
  // A recovered pulse already covered by this episode's Critical peak must not
  // cancel or conceal a surviving Major policy, regardless of alarm ordering.
  if (pulseKey && s.episodeOpen && s.episodePeak === "critical" && severity === "critical") {
    const survivor = confirmed.reduce<Severity | null>((a, b) => b.key === pulseKey ? a : higher(a, b.severity), null);
    if (survivor && raised(s, survivor) === "major") severity = survivor;
  }
  if (severity) {
    // A pulse may page on first detection, but only a signal that survives its
    // immediate clear can rearm an already-canceled policy at the same start.
    // Flapping can keep a lower-severity survivor at the same effective level as the pulse.
    const effective = raised(s, severity);
    const sustained = confirmed.some((c) => c.key !== pulseKey && raised(s, c.severity) === effective);
    return failing(s, out, settings, severity, changes, sustained);
  }
  if (!s.peak) {
    // A deferred episode can recover before it is ever re-announced. There is no incident to resolve.
    if (s.episodeOpen && !remaining.length && !s.gap) Object.assign(s, incident(), { starts: s.starts, closedAt: at });
    return;
  }
  s.activeSeverity = null;
  cancel(s, out);
  const pendingEdge = s.hasWeb && s.settleAfter != null && (s.edge.lastAt ?? -Infinity) <= s.settleAfter;
  // A gap after the recovery only pauses its clock (see `coverage`).
  if (remaining.length || pendingEdge) s.recoveredAt = null;
  if (s.gap || remaining.length || pendingEdge) {
    if (changes.length) note(s, out, "symptoms", changes);
    return;
  }
  if (s.recoveredAt === null) {
    s.episodeOpen = false;
    s.recoveredAt = at;
    s.lastRecoveryAt = at;
    s.recoverAfter = settings.incident.recovery_minutes * MINUTE;
    note(s, out, "recovered", changes);
  }
}

/** Failing server-side for visitors, also when a person closed the incident. A 4xx spike isn't the site being down. */
const siteFails = (s: ServiceState) => [...Object.values(s.active), ...Object.values(s.dismissed)]
  .some((c) => c.source === "edge" && c.check !== "http_4xx_spike");

/** At least one response reached a user, and none of them failed. */
function answering(input: Extract<ObservationV1, { kind: "edge" }>): boolean {
  const { quality, hosts } = input.payload;
  return quality === "complete" && hosts.every((h) => !h.failed) && hosts.some((h) => h.ok + h.app4xx > 0);
}

function coverage(s: ServiceState, input: ObservationV1, signals: Symptom[], previousAt: number | null): void {
  if (!s.peak && !s.episodeOpen && !signals.some((c) => c.active)) return;
  const supplied = new Set(signals.map((change) => change.key));
  const required = new Set(s.edgeChecks);
  for (const signal of signals) {
    if (!signal.active) continue;
    if (signal.source === "edge") required.add(signal.key);
    // The host can detect a stall before any edge timeout. Its local clear is
    // necessary but cannot by itself prove site availability on a web service.
    if (s.hasWeb && signal.source === "host" && signal.check === "http_unavailable") {
      required.add(signal.check);
      s.availabilityAfter = Math.max(Math.min(signal.at, s.now), s.availabilityAfter ?? 0);
      s.gap = "unknown";
    }
  }
  if (required.size > 131) throw new Error("too many service edge checks"); // 128 hosts + 3 aggregate checks
  s.edgeChecks = [...required];
  if (!needsEdge(s)) return;
  if (input.kind === "edge") {
    // A sparse brand or an unavailable 4xx baseline can yield a complete *minute*
    // but no verdict for that symptom. Only an explicit verdict can clear it.
    if (s.availabilityAfter !== null && input.at > s.availabilityAfter && supplied.has("http_unavailable")) s.availabilityAfter = null;
    const missing = input.payload.quality === "unknown" || s.availabilityAfter !== null || s.edgeChecks.some((key) => !supplied.has(key));
    const idle = input.payload.quality === "idle";
    // Every symptom already cleared on its own verdict. A minute with too few requests to judge one again
    // still shows the site answering, so on a quiet site it counts as healthy.
    const quiet = s.recoveredAt !== null && s.availabilityAfter === null && answering(input);
    s.gap = idle ? "idle" : missing && !quiet ? "unknown" : null;
    // Minutes without evidence, skipped ones included, pause the recovery clock: they are neither healthy nor failing.
    if (s.recoveredAt !== null && previousAt !== null) s.recoveredAt += input.at - previousAt - (s.gap ? 0 : MINUTE);
    if (idle) {
      if (previousAt !== input.payload.minute || s.idleSince === null) s.idleSince = input.payload.minute;
    } else s.idleSince = null;
  } else {
    const expiry = evidenceDeadline(s);
    // If a host signal opened a web incident, wait for the first closed minute.
    if (s.peak && (expiry === null || input.at < expiry)) return;
    s.gap = "unknown";
    s.idleSince = null;
  }
  if (s.gap) {
    for (const old of Object.values(s.active)) {
      if (old.source === "edge" && !supplied.has(old.key)) s.active[old.key] = { ...old, uncertain: true };
    }
  }
}

/** `receivedAt` is the receiver's clock for an agent event. An agent may run up to the accepted skew ahead:
 * its own stream keeps its raw times, but shared stamps (the service clock, recovery, closure and settling
 * fences) never move past the receiver's time, so one fast clock cannot fence out another node's events. */
export function reduce(state: ServiceState, input: ObservationV1, settings: Settings, nodes: Record<string, Settings> = {},
    receivedAt = Infinity): Transition {
  if (input.service !== state.service) throw new Error("wrong service");
  const stamp = Math.min(input.at, receivedAt);
  if (input.kind === "tick" && (input.payload.generation !== state.generation || input.payload.deadline !== wakeAt(state) ||
      input.at < input.payload.deadline)) return result(state);
  // Runs are read again every minute. The same or an older reading has nothing new, and could only undo what is known.
  if (input.kind === "runs" && state.runs && state.runs.at !== null && input.at <= state.runs.at) return result(state);
  const s = { ...state, active: { ...state.active }, dismissed: { ...state.dismissed } };
  const out: Effect[] = [];
  const signals: Symptom[] = [];
  let pulse: Symptom | null = null;
  // One loss ledger serves every node, so keep the longest linked restart window.
  const retain = Math.max(...[settings, ...Object.values(nodes)].map((c) => c.checks.restart_loop?.window_minutes ?? 0));
  if (input.kind === "edge") {
    signals.push(...edgeSignals(s, input, settings, s.active));
    if ((state.edge.lastAt !== null && input.at <= state.edge.lastAt) || input.at < (state.lastRecoveryAt ?? 0)) return result(s);
  }
  // Before any fence: what the runs showed is kept even when their signals are dropped.
  if (input.kind === "runs") signals.push(...runsSignals(s, input, settings, state.active, state.dismissed));
  if (input.kind === "host" || input.kind === "heartbeat") {
    if (!rememberAgent(s, input)) return result(state);
  }
  let carriedClear = false;
  if (input.kind === "host" && !input.payload.active) {
    const key = hostKey(input);
    // A muted symptom's one-shot clear may have been generated just before the closure settled.
    // Only a newer report of the same stream outranks it.
    // A missing stream clock (evicted under pressure) cannot prove the clear is current: stay fenced.
    const last = state.hostTimes[key];
    if (s.dismissed[key] && last !== undefined && input.at >= last) {
      delete s.dismissed[key];
      if (s.hostTimes[key] !== undefined) s.hostTimes = { ...s.hostTimes, [key]: input.at };
      return result(s);
    }
    // A missing announcement can move a provisional mute back to active after a
    // later heartbeat advanced closedAt. Only its own still-current clear may cross
    // that fence; process it normally so the new ladder is canceled on recovery.
    const prior = state.active[key];
    carriedClear = prior?.source === "host" && last !== undefined && input.at >= Math.max(last, prior.at, state.lastRecoveryAt ?? 0);
  }
  if (state.closedAt !== null && input.at < state.closedAt && !carriedClear) return result(s);
  // After the fences: a page whose report was dropped must not count as reported.
  if (input.kind === "edge") signals.push(...missingSignals(s, input, settings));
  if (input.kind === "host") {
    const key = hostKey(input);
    const local = nodes[input.node] ?? settings;
    const last = state.hostTimes[key] ?? state.active[key]?.at;
    if (input.at < Math.max(last ?? 0, state.lastRecoveryAt ?? 0)) {
      const minute = Math.floor(s.now / MINUTE);
      const evidence = hostEvidence(input, local, state.active[key]?.check);
      if (s.peak && evidence && s.lastLateMinute !== minute) {
        s.lastLateMinute = minute;
        note(s, out, "late", [evidence]);
      }
      return result(s, out);
    }
    const signal = hostSignal(s, input, s.active[key] ?? s.dismissed[key], local, retain);
    if (signal) {
      // A single already-recovered loss carries both the failure and its recovery.
      if (!signal.active && !s.active[key] && !s.dismissed[key] && input.payload.signal === "container_restart") {
        pulse = signal;
        signals.push({ ...signal, active: true });
      } else signals.push(signal);
    }
  }
  const heartbeats = heartbeatSignals(s, input, settings, nodes);
  const due = s.recoveredAt === null ? Infinity : s.recoveredAt + s.recoverAfter;
  // A delayed alarm can span multiple deadlines. Only silence already due at the
  // recovery boundary vetoes it; a later loss belongs to a new generation.
  if (!needsEdge(s) && stamp >= due && !heartbeats.some((c) => c.active && c.at <= due)) {
    s.now = due;
    resolve(s, out, "healthy");
  }
  s.now = Math.max(state.now, stamp);
  signals.push(...heartbeats);
  coverage(s, input, signals, state.edge.lastAt);
  // Edge minutes are judged after the settling margin, behind the wall clock that agent events advance.
  const evidenceAt = input.kind === "edge" ? input.at : s.now;
  update(s, out, settings, signals, pulse?.key, evidenceAt);
  if (pulse) update(s, out, settings, [pulse]);
  // Before an incident is resolved below, which also drops what never cleared.
  if (input.kind === "edge" && siteFails(state) && !siteFails(s)) s.siteRecoveredAt = Math.max(s.siteRecoveredAt ?? 0, input.at);
  // Once per episode, also after the recovery: the note is what marks the incident's evidence as partial.
  if (s.peak && s.gap && !s.gapsNoted?.includes(s.gap)) {
    s.gapsNoted = [...s.gapsNoted ?? [], s.gap];
    note(s, out, s.gap);
  }
  if (s.peak && !s.activeSeverity && input.kind === "edge") {
    // No requests can end an uncertain edge incident, but cannot clear a host failure
    // whose announcement was deferred under pressure. Its task watermark survives resolution.
    if (s.idleSince !== null && input.at - s.idleSince >= settings.incident.recovery_minutes * MINUTE &&
        !Object.values(s.active).some((signal) => signal.deferred && signal.source !== "edge")) {
      resolve(s, out, "recovery_unconfirmed", evidenceAt);
    } else if (s.recoveredAt !== null && input.at >= s.recoveredAt + s.recoverAfter) resolve(s, out, "healthy", evidenceAt);
  }
  return result(s, out);
}

/** T6 passes one service's T4 collection. History refreshes never replay a minute's transition. */
export function reduceEdgeBatch(state: ServiceState, batch: Pick<EdgeCollection, "recent" | "baseline">, settings: Settings,
    nodes: Record<string, Settings> = {}): Transition {
  if (batch.baseline.some((e) => e.service !== state.service)) throw new Error("wrong baseline service");
  const baseline = ordered([...state.edge.baseline, ...batch.baseline]).slice(-10);
  let next = result({ ...state, edge: { ...state.edge, baseline } });
  const effects: Effect[] = [];
  for (const input of ordered(batch.recent)) {
    next = reduce(next.state, input, settings, nodes);
    effects.push(...next.effects);
  }
  return result(next.state, effects);
}
