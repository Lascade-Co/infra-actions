import { displayName, workerOf } from "../../src/monitoring/worker-contract.js";
import { judgeCrashes, type CrashEvidence } from "./crashes.js";
import { inspectEdge, rememberEdge } from "./edge.js";
import { judgeMissing, type MissingEvidence, type ReportedPages } from "./missing-pages.js";
import { emptyRuns, judgeJobs, type JobEvidence, type RunsState, type ScheduleEvidence } from "./runs.js";
import type { EdgeObservation, ObservationV1, SanitisedSummary, Settings, Severity } from "./types.js";

export const MINUTE = 60_000;
const WEEK = 7 * 24 * 60 * MINUTE;
const BASELINE = 5;
const MAX_STREAMS = 1024;
const REPLAY_WINDOW = 5 * MINUTE;

type Host = Extract<ObservationV1, { kind: "host" }>;
type Heartbeat = Extract<ObservationV1, { kind: "heartbeat" }>;
type Runs = Extract<ObservationV1, { kind: "runs" }>;
export interface Symptom {
  key: string;
  check: keyof Settings["checks"];
  source: "edge" | "host" | "heartbeat" | "runs";
  active: boolean;
  severity: Severity;
  at: number;
  evidence: SanitisedSummary | (Host["payload"] & { node: string }) | { node: string; deadline: number } | JobEvidence | ScheduleEvidence | CrashEvidence | MissingEvidence;
  /** Retain the last known failure during an evidence gap, without paging on it. */
  uncertain?: boolean;
  /** Capacity prevented announcing this failure. Only a fresh verdict for this key can page or clear it. */
  deferred?: true;
  repeats?: number;
  /**
   * Sequence of the open/note that first announced this symptom at its current or a higher severity, within
   * the current generation. Repeats keep it; undefined means not yet announced. No clocks are compared.
   */
  announced?: number;
}

export interface Sources {
  edge: { recent: EdgeObservation[]; baseline: EdgeObservation[]; lastAt: number | null };
  heartbeats: Record<string, { at: number; deadline: number | null; passiveUntil?: number }>;
  hostTimes: Record<string, number>;
  losses: { task: string; at: number }[];
  seen: { node: string; id: string; at: number }[];
  /** Only for a Worker's service. Absent on a server's, and in old state. */
  runs?: RunsState;
  /** A website's pages that were reported as missing. Absent until the first one. */
  missing?: ReportedPages;
}

export function emptySources(): Sources {
  return { edge: { recent: [], baseline: [], lastAt: null }, heartbeats: {}, hostTimes: {}, losses: [], seen: [] };
}

export const rank = (severity: Severity | null) => severity === null ? 0 : { minor: 1, major: 2, critical: 3 }[severity];

// These helpers update only the reducer's private working copy. Published state contains
// plain data, not Map instances, and is bounded independently of the incident lifetime.
export function rememberAgent(s: Sources, input: Host | Heartbeat): boolean {
  if (s.seen.some((e) => e.node === input.node && e.id === input.id)) return false;
  s.seen = s.seen.filter((e) => e.at >= input.at - REPLAY_WINDOW).slice(1 - MAX_STREAMS);
  s.seen.push({ node: input.node, id: input.id, at: input.at });
  return true;
}

export function heartbeatDeadline(at: number, settings: Settings): number | null {
  const check = settings.checks.agent_silent;
  return check?.enabled ? at + check.minutes * MINUTE : null;
}

export function recordHeartbeat(s: Sources, node: string, at: number, settings: Settings): void {
  if (!s.heartbeats[node] && Object.keys(s.heartbeats).length >= MAX_STREAMS) throw new Error("too many enrolled nodes");
  const deadline = heartbeatDeadline(at, settings);
  // Passive freshness for an uncleared one-shot symptom never arms a silence alarm.
  const passive = deadline === null ? { passiveUntil: at + (settings.checks.agent_silent?.minutes ?? 5) * MINUTE } : {};
  s.heartbeats = { ...s.heartbeats, [node]: { at, deadline, ...passive } };
}

export function heartbeatSignals(s: Sources, input: ObservationV1, root: Settings, nodes: Record<string, Settings>): Symptom[] {
  const changes: Symptom[] = [];
  for (const [node, beat] of Object.entries(s.heartbeats)) {
    const settings = nodes[node] ?? root;
    const check = settings.checks.agent_silent;
    const reporting = input.kind === "heartbeat" && input.node === node && input.at >= beat.at;
    if (!check?.enabled) {
      if (reporting || beat.passiveUntil === undefined) recordHeartbeat(s, node, reporting ? input.at : beat.at, settings);
      continue;
    }
    if (beat.passiveUntil !== undefined) continue; // enabling silence requires confirmed enrollment
    if (reporting) {
      recordHeartbeat(s, node, input.at, settings);
      if (beat.deadline !== null) continue;
    } else {
      if (beat.deadline === null || beat.deadline > input.at) continue;
      s.heartbeats = { ...s.heartbeats, [node]: { at: input.at, deadline: null } };
    }
    changes.push({ key: `agent_silent:${node}`, source: "heartbeat", check: "agent_silent", severity: check.severity,
      active: !reporting, at: reporting ? input.at : beat.deadline ?? input.at,
      evidence: { node, deadline: beat.deadline ?? beat.at } });
  }
  return changes;
}

const hostCheck = (p: Host["payload"]) => p.signal === "request_stalled" ? "http_unavailable" : p.signal;

// A clock for one workload must not make another node's concurrently delivered event late.
export function hostKey({ node, payload: p }: Host): string {
  const task = p.signal !== "request_stalled" && p.taskId ? `:${p.taskId}` : "";
  return `${hostCheck(p)}:${node}:${p.workload}${task}`;
}

export function hostEvidence(input: Host, settings: Settings, check: Symptom["check"] = hostCheck(input.payload)): Symptom | null {
  const rule = settings.checks[check];
  if (!rule?.enabled) return null;
  return { key: hostKey(input), source: "host", check, at: input.at, severity: rule.severity,
    active: input.payload.active, evidence: { node: input.node, ...input.payload } };
}

/** retainMinutes keeps the shared loss ledger for the longest linked rule; settings evaluate the reporter. */
export function hostSignal(s: Sources & { now: number }, input: Host, current: Symptom | undefined, settings: Settings,
    retainMinutes = 0): Symptom | null {
  const key = hostKey(input);
  const { at, payload: p } = input;
  let check: Symptom["check"] = hostCheck(p);
  if (p.signal === "container_restart") {
    // Agent v1 filters planned replacements and normal recycling upstream. A known
    // clean exit isn't a crash. Allow an explicit recovery for an existing loss.
    if (current && !p.active) check = current.check;
    else {
      // A standalone recovered death can lack an exit code. Its task ID both
      // identifies the loss and distinguishes it from an unscoped healthy report.
      if (!p.oom && (p.exitCode === 0 || (!p.active && !p.taskId && p.exitCode === undefined))) return null;
      const loop = settings.checks.restart_loop;
      const window = (loop?.window_minutes ?? 5) * MINUTE;
      const now = Math.max(at, s.now);
      s.losses = s.losses.filter((loss) => loss.at > now - Math.max(window, retainMinutes * MINUTE, REPLAY_WINDOW));
      // A deferred task's first fresh failure retries its announcement, not the loss itself.
      if (current?.deferred) check = current.check;
      else if (p.taskId) {
        // A paired clear may arrive long after the loss aged out of the loop window.
        // Its watermark still prevents a retried clear from becoming another death.
        if (current || s.hostTimes[key] !== undefined || s.losses.some((loss) => loss.task === p.taskId)) return null;
        s.losses.push({ task: p.taskId, at });
        s.losses = s.losses.slice(-MAX_STREAMS);
        const count = s.losses.filter((loss) => loss.at > now - window).length;
        const single = settings.checks.container_restart;
        if (loop?.enabled && at > now - window && count >= loop.restarts && (!single?.enabled || rank(loop.severity) > rank(single.severity))) {
          check = "restart_loop";
        }
      }
    }
  }
  const signal = hostEvidence(input, settings, check);
  if (!signal) return null;
  // Retired task clocks are unnecessary beyond the authenticated replay window;
  // a live symptom also retains its last timestamp on the active signal itself.
  if (s.hostTimes[key] === undefined && Object.keys(s.hostTimes).length >= MAX_STREAMS) {
    s.hostTimes = Object.fromEntries(Object.entries(s.hostTimes).filter(([, last]) => last >= at - REPLAY_WINDOW));
    if (Object.keys(s.hostTimes).length >= MAX_STREAMS) throw new Error("too many host event streams");
  }
  s.hostTimes = { ...s.hostTimes, [key]: at };
  return signal;
}

export function ordered(windows: readonly EdgeObservation[]): EdgeObservation[] {
  return [...rememberEdge(new Map(), windows).values()].sort((a, b) => a.payload.minute - b.payload.minute);
}

/** Baseline samples only enter inspectEdge history. They can never run the incident clock. */
export function edgeSignals(s: Sources, input: EdgeObservation, settings: Settings, active: Readonly<Record<string, Symptom>> = {}): Symptom[] {
  const { recent, baseline, lastAt } = s.edge;
  const { minute } = input.payload;
  if (input.at !== minute + MINUTE) throw new Error("edge event must close its UTC minute");
  const length = Math.max(BASELINE, settings.checks.http_unavailable?.duration_minutes ?? 0,
    settings.checks.http_5xx?.window_minutes ?? 0);
  const through = Math.max(input.at, lastAt ?? input.at);
  const history = rememberEdge(new Map(), recent);
  const fresh = lastAt === null || input.at > lastAt;
  const ongoing = new Set(Object.keys(active));
  const signals = fresh ? inspectEdge(input, rememberEdge(history, baseline), settings, ongoing).signals : [];
  // Details explain the newest minute only; the stored lookback stays within its budget.
  const { details: _details, missing: _missing, ...payload } = input.payload;
  const next = rememberEdge(history, [{ ...input, payload }]);
  s.edge = { lastAt: through, recent: [...next.values()].filter((w) => w.at > through - length * MINUTE),
    baseline: baseline.filter((w) => w.at > through - WEEK - BASELINE * MINUTE) };
  return signals.map((signal) => ({ ...signal, source: "edge", check: edgeCheck(signal.key) }));
}

/** A website's pages that stopped working. Each is reported once, so every other minute clears the symptom, whatever traffic
 * it had: that says only that no further page is missing. Call only for a minute whose signals count. */
export function missingSignals(s: Sources, input: EdgeObservation, settings: Settings): Symptom[] {
  const rule = settings.checks.http_4xx_spike;
  if (!rule?.enabled || workerOf(input.service) === undefined) return [];
  const { fresh, reported } = judgeMissing(s.missing, input.payload.missing, input.at);
  if (fresh) s.missing = reported;
  return [{ key: MISSING_PAGE, source: "edge", check: "http_4xx_spike", severity: rule.severity, active: fresh !== null, at: input.at,
    evidence: fresh ?? { missing: [], more: 0 } }];
}

/** Judges a Worker's scheduled jobs and crashes. One that goes on is reported again on every call, so when a fence drops
 * its signal, the next call brings it back. Only a removed schedule is reported once. */
export function runsSignals(s: Sources & { siteRecoveredAt?: number }, input: Runs, settings: Settings,
    active: Readonly<Record<string, Symptom>>, dismissed: Readonly<Record<string, Symptom>>): Symptom[] {
  if (workerOf(input.service) === undefined) throw new Error("runs for a service that is not a Worker");
  const worker = displayName(input.service);
  // A removed schedule also ends a mute. Otherwise its job would still be muted when it is put back.
  const jobs = judgeJobs(s.runs ?? emptyRuns(), input.at, input.payload, settings, worker,
    [...new Set([...Object.keys(active), ...Object.keys(dismissed)])]);
  s.runs = jobs.state;
  // Crashes that a person closed still go on. Judged as new, one minute without a crash would end the mute and page again.
  const ongoing = Object.hasOwn(active, "worker_crash") || Object.hasOwn(dismissed, "worker_crash");
  // Crashes are known minutes after the site's answers. Those from before its last recovery belong to the outage that
  // ended: raised now, they would page for it again.
  const over = !ongoing && (input.payload.crashes?.end ?? Infinity) <= (s.siteRecoveredAt ?? -Infinity);
  const crashes = judgeCrashes(input.at, input.payload, settings, worker, ongoing).filter((c) => !c.active || !over);
  return [...jobs.signals, ...crashes];
}

/** Shares the setting of the 4xx check: both are about requests for what isn't there. */
export const MISSING_PAGE = "missing_page";
export function edgeCheck(key: string): Symptom["check"] {
  if (key === MISSING_PAGE) return "http_4xx_spike";
  if (key.startsWith("brand_unreachable:")) return "brand_unreachable";
  if (key === "http_5xx" || key === "http_unavailable" || key === "http_4xx_spike") return key;
  throw new Error("unknown edge check");
}
