// The agent rollout lifecycle as a pure, in-memory simulation for offline tests. It has no
// transport, callback or I/O: node replies and per-batch approval rechecks are plain data, and
// the result is marked `simulated`. Nothing here installs anything or can reach a host.
import type { PlanOp, RunMode } from "../core/plan.js";
import type { AgentAccess, AgentIdentity, AgentState, AgentObserved, AgentStep, Enrollment, Heartbeat } from "./plan.js";
import type { AgentArch } from "./types.js";

// ---------- transport seam (types only) ----------
// The stable interface a separately reviewed adapter may implement later. Nothing in this build
// implements or calls it: the provider's apply refuses every change and simulateAgents uses plain
// data. Fixed operations only: never a command, path, URL or host taken from pull request data.

export const REMOTE_OPERATIONS = ["install", "upgrade", "reload", "rollback", "status", "remove"] as const;
export type RemoteOperation = (typeof REMOTE_OPERATIONS)[number];

/** The reviewed release and exact public configuration to switch to (no secrets). */
export interface RemoteRelease extends AgentIdentity {
  arch: AgentArch;
  /** The reviewed manifest digest for this arch: the downloaded binary must match it. */
  sha256: string;
  /** canonicalJson of the public ConfigHashInput; must hash to configHash before `current` moves. */
  config: string;
}
export interface RemotePayloads {
  install: RemoteRelease;
  upgrade: RemoteRelease;
  /** Config-only change: same binary, new exact configuration. */
  reload: Omit<RemoteRelease, "arch" | "sha256">;
  /**
   * Restores the previous binary and config pair the node retained before the switch. The
   * controller cannot rebuild a previous config from its hash, so this takes no payload.
   */
  rollback: Record<string, never>;
  status: Record<string, never>;
  /** Stops and removes only units and files this tool owns; recording expires per retention. */
  remove: Record<string, never>;
}
/** Fixed failure codes: never remote stderr or other free text. */
export type RemoteFailure = "host-key" | "not-ready" | "timeout" | "unverified" | "not-owned" | "failed";
export interface RemoteStatus {
  ok: boolean;
  code?: RemoteFailure;
  /** Local readiness after the operation (none after a successful remove). */
  current?: AgentState;
  /** The binary and config identity kept for rollback. */
  previous?: AgentIdentity;
}
export interface Remote {
  run<O extends RemoteOperation>(host: string, operation: O, payload: RemotePayloads[O]): Promise<RemoteStatus>;
}

// ---------- in-memory simulation ----------

/** Trusted SSH readiness deadline. */
export const SSH_READY_MS = 180_000;
/** A fresh matching heartbeat must arrive within this long after the switch. Also the longest the deployer waits at
 * activation for an unchanged member's beat. Depends on the agent's heartbeat interval, which the agent defines:
 * infra-agent v0.1.1 beats once at start and then every minute (the heartbeat ticker at cmd/infra-agent/main.go:191 in
 * the infra-agent repository). So
 * 150 s is one interval and a margin. If a later agent release beats less often, raise this and ACTIVATION_WINDOW_MS
 * (a beat older than that is never fresh) together. */
export const HEARTBEAT_DEADLINE_MS = 150_000;
/** The operator status is polled this often while waiting for a heartbeat. */
export const HEARTBEAT_POLL_MS = 5_000;
/** One canary host first, then batches of at most this many. */
export const BATCH_MAX = 5;

/** What one node answers during the simulated run. */
export interface SimulatedNode {
  /** The verified release binary and exact config validated before touching `current`. */
  verified: boolean;
  readyAfterMs: number;
  /** When `current` was switched (UTC epoch ms): a heartbeat must be newer. */
  switchedAt: number;
  ready?: AgentState;
  heartbeat?: Heartbeat;
  /** Readiness after restoring the previous binary and config. */
  recovery?: AgentState;
  /** false: the owned units could not be removed. */
  removed?: boolean;
}
/** Rechecked before each batch. */
export interface SimulatedBatch {
  /** The current main head; must still be the approved SHA. */
  head: string;
  frozen: ReadonlySet<string>;
  /**
   * A fresh read of installer access, made right before this batch and before any revoke: an
   * emergency revocation or a newly added independent grant since planning wins.
   */
  access?: ReadonlyMap<string, AgentAccess>;
}
export interface AgentSimulation {
  mode: RunMode;
  approvedSha: string;
  nodes: ReadonlyMap<string, SimulatedNode>;
  batches: SimulatedBatch[];
}

export type SimulatedStep = "grant" | "prepare" | "install" | "upgrade" | "reload" | "fresh-heartbeat" | "activate"
  | "rollback" | "verify-recovery" | "disable" | "restore" | "quiesce" | "remove" | "revoke";
export type SimulatedOutcome = "installed" | "upgraded" | "reloaded" | "removed" | "rolled-back" | "disabled" | "failed"
  | "pending" | "cleanup-pending" | "cleanup-manual";

export interface SimulationResult {
  /** Always true: a simulated outcome, never a real installation. */
  simulated: true;
  /** target is a node, or a service for prepare / activate / restore. */
  steps: Array<{ target: string; step: SimulatedStep }>;
  batches: string[][];
  outcomes: Map<string, SimulatedOutcome>;
  /** The in-memory inventory and access after the run (the observed snapshot is not changed). */
  inventory: Map<string, Enrollment>;
  access: Map<string, AgentAccess>;
  stopped?: string;
}

interface EnableAfter extends AgentIdentity {
  service: string;
  step: AgentStep;
  grant: boolean;
}

const same = (a: AgentIdentity | undefined, b: AgentIdentity | undefined) =>
  !!a && !!b && a.version === b.version && a.configHash === b.configHash;

/** Never count a previous heartbeat: newer than the switch, same boot as the active readiness. */
function confirmed(n: SimulatedNode, target: AgentIdentity): boolean {
  const { ready, heartbeat: hb } = n;
  return !!ready?.active && same(ready, target) && !!hb?.authenticated && same(hb, target) && hb.bootId === ready.bootId
    && hb.at > n.switchedAt && hb.at - n.switchedAt <= HEARTBEAT_DEADLINE_MS;
}

const switched = { install: "install", upgrade: "upgrade", config: "reload" } as const;
const succeeded = { install: "installed", upgrade: "upgraded", config: "reloaded" } as const;

/** Only held agent changes run (report ops with heldAction); blocked and forged ops are ignored. */
export function simulateAgents(ops: readonly PlanOp[], observed: AgentObserved, sim: AgentSimulation): SimulationResult {
  const inventory = new Map([...(observed.inventory ?? [])].map(([name, e]) => [name, structuredClone(e)]));
  const access = new Map(observed.access);
  const result: SimulationResult = { simulated: true, steps: [], batches: [], outcomes: new Map(), inventory, access };
  const held = ops.filter((op) => op.provider === "monitoring" && op.kind === "agent-installation" && op.action === "report" && op.heldAction);
  const queue = [...held.filter((op) => op.heldAction !== "delete"), ...held.filter((op) => op.heldAction === "delete")];
  for (const op of queue) result.outcomes.set(op.key, "pending");
  if (sim.mode !== "apply") {
    result.stopped = "check and drift never operate agents";
    return result;
  }
  // Record every reviewed removal (held, frozen or blocked alike) before the first batch, so a run
  // that stops early still leaves a tombstone the next apply retries.
  for (const op of ops) {
    if (op.provider !== "monitoring" || op.kind !== "agent-installation" || op.after !== null) continue;
    const e = inventory.get(op.key);
    if (e && (op.before as { tombstone?: boolean } | null)?.tombstone === true) e.tombstone = true;
  }
  const step = (target: string, s: SimulatedStep) => result.steps.push({ target, step: s });
  const members = new Map<string, string[]>();
  for (const op of queue) {
    if (op.heldAction === "delete") continue;
    const { service } = op.after as unknown as EnableAfter;
    members.set(service, [...(members.get(service) ?? []), op.key]);
  }
  const prepared = new Set<string>(), activated = new Set<string>();

  /** The batch's fresh access read for a node, recorded over the planning-time value. */
  const fresh = (name: string, batch: SimulatedBatch): AgentAccess | undefined => {
    const read = batch.access?.get(name);
    if (read) access.set(name, read);
    return access.get(name);
  };
  const revokedNow = (name: string, a: AgentAccess | undefined) => {
    if (a?.block !== "revoked") return false;
    result.outcomes.set(name, "cleanup-manual");
    return true;
  };

  const enable = (op: PlanOp, batch: SimulatedBatch): boolean => {
    const name = op.key, after = op.after as unknown as EnableAfter;
    if (batch.frozen.has(name)) return true;
    const a = fresh(name, batch);
    if (revokedNow(name, a) || a?.block === "denied") return true;
    if (after.grant && a && !a.derived && !a.independent) {
      step(name, "grant");
      access.set(name, { ...a, derived: true });
    }
    if (!prepared.has(after.service)) {
      step(after.service, "prepare");
      prepared.add(after.service);
    }
    const reply = sim.nodes.get(name);
    if (!reply || reply.readyAfterMs > SSH_READY_MS) return false;
    if (!reply.verified) {
      result.outcomes.set(name, "failed");
      return false;
    }
    const target = { version: after.version, configHash: after.configHash };
    const e: Enrollment = inventory.get(name) ?? { managed: true, service: after.service, credentialGeneration: 0 };
    const previous = e.deployed;
    inventory.set(name, e);
    step(name, switched[after.step]);
    e.deployed = target;
    if (confirmed(reply, target)) {
      step(name, "fresh-heartbeat");
      Object.assign(e, { ready: reply.ready, heartbeat: reply.heartbeat });
      result.outcomes.set(name, succeeded[after.step]);
      return true;
    }
    if (!previous) {
      step(name, "disable");
      delete e.deployed;
      delete e.ready;
      delete e.heartbeat;
      result.outcomes.set(name, "disabled");
      return false;
    }
    step(name, "rollback");
    e.deployed = previous;
    step(name, "verify-recovery");
    if (reply.recovery?.active && same(reply.recovery, previous)) {
      e.ready = reply.recovery;
      result.outcomes.set(name, "rolled-back");
    } else {
      // Unverified: never record the previous pair as deployed.
      delete e.deployed;
      delete e.ready;
      e.unknown = true;
      result.outcomes.set(name, "failed");
    }
    return false;
  };

  const remove = (op: PlanOp, batch: SimulatedBatch): boolean => {
    const name = op.key, e = inventory.get(name);
    if (batch.frozen.has(name)) return true;
    if (e) e.tombstone = true;
    if (revokedNow(name, fresh(name, batch))) return true;
    const reply = sim.nodes.get(name);
    result.outcomes.set(name, "cleanup-pending");
    if (!reply || reply.readyAfterMs > SSH_READY_MS) return false;
    step(name, "quiesce");
    if (reply.removed === false) return false;
    step(name, "remove");
    inventory.delete(name);
    // Only the derived grant, only after cleanup succeeded, and never while an independent grant
    // holds the same access: then only the derived record is dropped and the route is left alone.
    const a = fresh(name, batch);
    if (a?.derived && !a.block) {
      if (!a.independent) step(name, "revoke");
      access.set(name, { ...a, derived: false });
    }
    result.outcomes.set(name, "removed");
    return true;
  };

  for (let i = 0, b = 0; i < queue.length; b++) {
    const batch = sim.batches[b];
    if (!batch || batch.head !== sim.approvedSha) {
      result.stopped = "stopped: the approved head changed before this batch";
      break;
    }
    const chunk = queue.slice(i, i + (b === 0 ? 1 : BATCH_MAX));
    i += chunk.length;
    result.batches.push(chunk.map((op) => op.key));
    const failed = chunk.find((op) => !(op.heldAction === "delete" ? remove(op, batch) : enable(op, batch)));
    for (const service of prepared) {
      if (activated.has(service) || !members.get(service)!.every((n) => /^(installed|upgraded|reloaded)$/.test(result.outcomes.get(n)!))) continue;
      step(service, "activate");
      activated.add(service);
    }
    if (failed) {
      result.stopped = `stopped after ${failed.key}: later nodes are pending`;
      break;
    }
  }
  for (const service of prepared) if (!activated.has(service)) step(service, "restore");
  return result;
}
