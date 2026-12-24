// Pure agent planning from read-only controller inventory. Never a grant or a remote operation.
// Without an open gate (AgentObserved.gate: the agent transport and MONITORING_AGENTS_ENABLED), every change
// is a held report op (heldAction set). With it, an actionable node's row is the approved agent plan's own
// change op (reconstructAgentIntent's), and every other row stays a report. Everything that must not proceed
// is a plain report op. Ops carry public identities only.
import type { DesiredDroplet, DesiredState } from "../core/desired.js";
import type { Action, Json, ModulePlan, PlanOp } from "../core/plan.js";
import { configHash } from "./canonical.js";
import type { MonitoringDelta } from "./preview.js";
import type { EffectiveNode } from "./resolve.js";
import { MAX_CLOCK_SKEW_MS, MONITORING_WORKER, workerOf } from "./worker-contract.js";

/** An agent release and its exact resolved configuration (configHash). */
export interface AgentIdentity {
  version: string;
  configHash: string;
}
/** Local service readiness as the node reports it. */
export interface AgentState extends AgentIdentity {
  bootId: string;
  active: boolean;
}
/** The last authenticated heartbeat the controller accepted. UTC epoch ms. */
export interface Heartbeat extends AgentIdentity {
  bootId: string;
  at: number;
  authenticated: boolean;
}
/** Removal progress recorded by the applier. "retained" is terminal (see retainedOnly). */
export type CleanupStage = "quiescing" | "quiesced" | "removed" | "node-revoked" | "retained";
/** Controller inventory for one node (read-only; no secrets or credentials, only their generation). */
export interface Enrollment {
  /** Installed by this tool (its owned units). Anything else is never changed or removed. */
  managed: boolean;
  service: string;
  credentialGeneration: number;
  /** The deployed generation (binary and config) recorded by the controller. */
  deployed?: AgentIdentity;
  ready?: AgentState;
  heartbeat?: Heartbeat;
  /** A reviewed removal whose cleanup has not finished: retried until it does. */
  tombstone?: boolean;
  /** A rollback whose recovery was never verified: the deployed pair is unknown until checked by hand. */
  unknown?: boolean;
  /** Removal progress, when a reviewed removal has started. */
  cleanup?: CleanupStage;
  /** Durable marker: a proven removal kept the agent's recordings and state on the node. */
  retained?: boolean;
}

/** A finished "revoke, keep data" removal: units and files are gone, node credentials and the derived grant
 * are revoked, and only recordings and state remain for a person to delete. Information, never pending work. */
export const retainedOnly = (e: Pick<Enrollment, "cleanup" | "retained"> | undefined): boolean =>
  e?.cleanup === "retained" && e.retained === true;
/** A recorded removal already under way (a cleanup stage is set) and not finished. When its node is opted in again,
 * apply finishes it first, as any removal; the apply after that installs the agent fresh. `root`: the entry of the
 * node's service root. A root leaves the Worker only with its whole service, so once the root's removal has begun (or
 * finished) every other recorded opt-out of the service is under way too: cancelling one would keep the service, and
 * the root's removal could then never finish. */
export const removalUnderWay = (e: Pick<Enrollment, "tombstone" | "cleanup" | "retained"> | undefined,
  root: Pick<Enrollment, "cleanup"> | undefined): boolean => !!e?.tombstone && !retainedOnly(e) && (!!e.cleanup || !!root?.cleanup);
/** The reason of such a node's change op, and the start of its row while it is held. */
export const FINISH_REMOVAL = "finishing the removal before reinstalling";
/** Shown wherever a retained-data removal is reported. */
export const RETAINED_DATA_NOTE = "agent removed and node access revoked; its recordings and state were kept on the node: delete them by hand";
/**
 * Installer access on the node's SSH route, by grant source. Both sources can hold at once: the
 * derived grant (from monitoring intent) is the only one this tool may revoke, and never while an
 * independent grant (a human-listed token) exists. `block` wins over both.
 */
export interface AgentAccess {
  derived: boolean;
  independent: boolean;
  /** Refused by Access, or removed by an operator's emergency revocation (never recreated). */
  block?: "denied" | "revoked";
}

export const accessLabel = (a: AgentAccess | undefined): string =>
  !a ? "unknown" : a.block ?? ([a.derived && "derived", a.independent && "independent"].filter(Boolean).join("+") || "none");

export interface AgentObserved {
  /** When the inventory was read (UTC epoch ms). */
  at: number;
  /** Reviewed intent against the base (previewMonitoring); undefined without a base. */
  review?: readonly MonitoringDelta[];
  /** Why there is no reviewed base, when the run knows (an apply given no base, or one whose base failed to load). */
  baseUnknown?: string;
  /** Keyed by node. Undefined when no inventory is configured or it could not be read. */
  inventory?: ReadonlyMap<string, Enrollment>;
  access: ReadonlyMap<string, AgentAccess>;
  /** Nodes held by the inventory reader (malformed state for the node, an unsupported setting), with the reason.
   * A held node is never a change. In every service it is desired or enrolled in, its existing Worker entry is
   * kept as is: never added to a new cohort, never dropped, never retired, and its credential is never re-issued. */
  holds?: ReadonlyMap<string, string>;
  /** Every service each node is enrolled in, from all the rollout journals read, when that is more than its
   * inventory entry shows (a node enrolled in two services). A hold covers each of them. */
  enrolledIn?: ReadonlyMap<string, readonly string[]>;
  /** The open agent gate of this run, when the transport is available and MONITORING_AGENTS_ENABLED is "true".
   * Absent: every change is held behind AGENT_GUARD_REASON (TRANSPORT_CLOSED_HOLD when transportClosed). */
  gate?: AgentGate;
  /** This build has no agent transport (AGENT_TRANSPORT_AVAILABLE false, or the seam says so). */
  transportClosed?: true;
}

/**
 * The approved agent plan of this run (reconstructAgentIntent over the run's inputs; in check and drift, the head as
 * the would-be approved commit), or why it is held as a whole. The plan's change ops must be exactly `ops`: apply
 * re-derives the plan and holds every agent change when they differ (sameChanges).
 */
export type AgentGate =
  | { held: string }
  | {
    /** The applier's own change op per node, by node. */
    ops: ReadonlyMap<string, PlanOp>;
    /** Why the approved plan holds a node. */
    holds: ReadonlyMap<string, string>;
    /** Services whose cohort the approved plan holds as a whole. */
    heldServices: ReadonlySet<string>;
    /** Work only the applier's run performs, outside these ops: each becomes a change op that triggers it. */
    due?: AgentDue;
  };

/** The start of a Worker trigger op's reason when it resumes an earlier run's pending activation. */
export const PENDING_DUE = "resume the Worker activation an earlier run left pending";
export const SWITCHED_DUE = "resume the cohort switch an earlier run left unjournaled";
/** The start of a Worker trigger op's reason when it retires a service head no longer publishes. */
export const RETIRE_DUE = "retire the service from the Worker";
/** The Worker pass's note for a retirement it read back from the Worker and recorded in the journal. */
export const RETIRED_NOTE = "retired";
/** A service head publishes again whose retirement stalled (the journal's write-ahead mark): its withdrawal row. */
export const WITHDRAW_DUE = "withdraw the service's stalled retirement from the Worker";
export const WITHDRAWN_NOTE = "withdrawn";
/** Why a retirement's revoke did not land: the Worker was still closing out the live writer's open incident. */
export const RETIRE_CLOSING_OUT = "the Worker's live writer is still closing out its open incident (cancel, note, resolve) " +
  "and still serves it until that drains";

/** Work only the applier's run performs that no agent change op triggers (production dueWork). */
export interface AgentDue {
  /** Service -> why the Worker pass has work for it (a pending activation, a Worker-only change). */
  worker: ReadonlyMap<string, string>;
  /** Node -> the journal-only change applyAgents makes for it with no op. */
  records: ReadonlyMap<string, { action: "update" | "delete"; record: AgentRecordWork; reason: string }>;
  /** Service -> why a hold keeps back the Worker work it would have (a retirement): a report row, never a change. */
  held?: ReadonlyMap<string, string>;
  /** The live Worker runs other code than this build ("update"), or that could not be read ("report"). Apply only. */
  code?: { action: "update" | "report"; reason: string };
}
/** A journal-only change: forget a retained-data marker, cancel a tombstone, record a held removal's opt-out. */
export type AgentRecordWork = "forget" | "cancel" | "opt-out";

/** The due work as change ops: a monitoring-worker update per service (replacing its report row), one for
 * the Worker's own code, an agent-record op per node. Applying one builds the applier, whose run does the work; apply reports each from that run's result. */
function withDue(plan: ModulePlan, due: AgentDue | undefined): ModulePlan {
  if (!due || (!due.worker.size && !due.records.size && !due.held?.size && !due.code)) return plan;
  const ops = plan.ops.filter((op) => !(op.kind === "monitoring-worker" && due.worker.has(op.key)));
  const base = { provider: "monitoring", module: "monitoring", before: null, after: null } as const;
  // A Worker's service names its Worker, so the reports list it with that Worker's other changes.
  const row = (service: string) => { const worker = workerOf(service); return { ...base, kind: "monitoring-worker" as const, key: service, ...(worker !== undefined ? { worker } : {}) }; };
  for (const [service, reason] of due.worker) ops.push({ ...row(service), action: "update", reason });
  if (due.code) {
    const { action, reason } = due.code;
    ops.push({ ...base, kind: "monitoring-worker-code", key: MONITORING_WORKER, action, ...(action === "report" ? { heldAction: "update" as const } : {}), reason });
  }
  // A held retirement shows as a report row, unless the agent plan already has a row for the service.
  for (const [service, reason] of due.held ?? []) {
    if (!ops.some((op) => op.kind === "monitoring-worker" && op.key === service)) {
      ops.push({ ...row(service), action: "report", heldAction: "update", reason });
    }
  }
  for (const [node, { action, record, reason }] of due.records) {
    ops.push({ ...base, kind: "agent-record", key: node, droplet: node, action, after: { record }, reason });
  }
  return { ...plan, ops };
}

/** Every agent row while the approved agent plan's change ops differ from the ones this plan would make. */
export const PLAN_MISMATCH = "held: the planned agent changes do not match the approved agent plan";
/** Added to the hold of a node with no installer grant yet: its install is planned in the round whose Cloudflare plan
 * attaches the grant (a held attach, or one another hold blocks, plans no install). */
const GRANT_PENDING = "no installer grant on the node yet: it installs in the apply whose Cloudflare plan attaches the grant";

export type AgentStep = "install" | "upgrade" | "config";

/** A heartbeat older than this is stale, never evidence of anything else. */
export const HEARTBEAT_FRESH_MS = 5 * 60_000;
/** Prefix of every held agent change while the rollout guard is closed: the MONITORING_AGENTS_ENABLED switch (read once
 * per run) is not "true". The Cloudflare plan holds a new installer grant with it too. A build without the agent
 * transport says TRANSPORT_CLOSED_HOLD instead. */
export const AGENT_GUARD_REASON = "held: rollout guard closed: MONITORING_AGENTS_ENABLED is not \"true\"";
/** Why every new installer grant and agent change is held while AGENT_TRANSPORT_AVAILABLE is false. Names the cause, never a value. */
export const TRANSPORT_CLOSED_HOLD =
  "the agent transport is not available in this build (MONITORING_AGENTS_ENABLED has no effect on installer grants until it ships)";

const same = (a: AgentIdentity | undefined, b: AgentIdentity | undefined) =>
  !!a && !!b && a.version === b.version && a.configHash === b.configHash;

/** Matching active readiness and a fresh authenticated heartbeat from the same boot. */
export function healthy(e: Enrollment, target: AgentIdentity, at: number): boolean {
  const { ready, heartbeat: hb } = e;
  return !!ready?.active && same(ready, target) && !!hb?.authenticated && same(hb, target)
    && hb.bootId === ready.bootId && hb.at <= at + MAX_CLOCK_SKEW_MS && at - hb.at <= HEARTBEAT_FRESH_MS;
}

export function targetOf(node: EffectiveNode, e: Enrollment | undefined): AgentIdentity {
  const { version, service, mode, workloads, settings } = node;
  const credentialGeneration = e?.credentialGeneration ?? 0;
  return { version: version!, configHash: configHash({ v: 1, version, mode, service, node: node.node, credentialGeneration, workloads, settings }) };
}

const verb = { install: "install", upgrade: "upgrade", config: "reload the configuration of" } as const;
const MANUAL_REMOVAL = "a person must uninstall the agent by hand, then remove the node's opt-in and delete the droplet or restore its access";
const RESTORE_ROUTE = "a person must restore its SSH access or delete the droplet";
/** Said only once the removal's cut-off (counter bump, generation without the node) has completed. */
const CUT_OFF = "its token is revoked and the Worker no longer accepts it";

/** A planned or approved agent change in words: its action and step ("create (install 1.2.3)"). */
export function describeOp(op: PlanOp | undefined): string {
  if (!op) return "no change";
  const after = op.after as { step?: unknown; version?: unknown } | null;
  return typeof after?.step === "string" ? `${op.action} (${after.step}${typeof after.version === "string" ? ` ${after.version}` : ""})` : op.action;
}
/** The service an agent change op is for (after for an install or update, before for a removal). */
export const serviceOfOp = (op: PlanOp): string | undefined => {
  const service = (op.after as { service?: unknown } | null)?.service ?? (op.before as { service?: unknown } | null)?.service;
  return typeof service === "string" ? service : undefined;
};

export function planAgents(desired: DesiredState, observed: AgentObserved): ModulePlan {
  const plan = planRows(desired, observed);
  const gate = observed.gate;
  if (!gate || "held" in gate) return plan;
  // The change ops must be exactly the approved plan's. An approved change this plan cannot act on (its row is
  // blocked here) would be refused at apply time, and a held node holds its whole service: so hold that service's
  // approved changes here, naming the node and op, and plan every other service's. Every change op planRows emits is
  // one of gate.ops (never another), so the missing ones are exactly the approved changes not emitted.
  const emitted = new Set(plan.ops.filter((op) => op.action !== "report").map((op) => op.key));
  const missing = [...gate.ops.values()].filter((op) => !emitted.has(op.key));
  if (!missing.length) return withDue(plan, gate.due);
  const services = new Set(missing.map(serviceOfOp));
  if (services.has(undefined)) return planRows(desired, { ...observed, gate: { held: PLAN_MISMATCH } });
  const holds = new Map(gate.holds);
  const skipped = new Set(missing.map((op) => op.key));
  const cause = (service: string | undefined) => `its service's cohort is held: ${missing.filter((m) => serviceOfOp(m) === service)
    .map((m) => `the approved ${describeOp(m)} of ${m.key}`).join(", ")} cannot be planned here`;
  // Every other node of those services says why (an approved change of theirs, or none): never a generic hold.
  for (const op of gate.ops.values()) if (services.has(serviceOfOp(op)) && !skipped.has(op.key)) holds.set(op.key, cause(serviceOfOp(op)));
  for (const d of desired.droplets) {
    const service = d.monitoring?.service;
    if (services.has(service) && !skipped.has(d.name) && !holds.has(d.name)) holds.set(d.name, cause(service));
  }
  const narrowed: AgentGate = { ops: new Map([...gate.ops].filter(([, op]) => !services.has(serviceOfOp(op)))), holds,
    heldServices: new Set([...gate.heldServices, ...services as Set<string>]) };
  const again = planRows(desired, { ...observed, gate: narrowed });
  // Fail-safe: should the narrowed plan still not match, hold every agent change.
  if (again.ops.filter((op) => op.action !== "report").length !== narrowed.ops.size) {
    return planRows(desired, { ...observed, gate: { held: PLAN_MISMATCH } });
  }
  return withDue(again, gate.due);
}

function planRows(desired: DesiredState, observed: AgentObserved): ModulePlan {
  const plan: ModulePlan = { module: "monitoring", ops: [], unchanged: 0, diagnostics: [] };
  const gate = observed.gate;
  const byName = new Map(desired.droplets.map((d) => [d.name, d]));
  const wanted = (d: DesiredDroplet | undefined) => (d?.monitoring?.needsAgent && d.monitoring.version ? d.monitoring : undefined);
  const { inventory, access, review } = observed;
  const holds = observed.holds ?? new Map<string, string>();
  // Per service: held nodes desired or enrolled in it. Their existing Worker entries are kept as is.
  const heldBy = new Map<string, string[]>();
  const names = new Set(desired.droplets.filter((d) => wanted(d)).map((d) => d.name));
  for (const name of inventory?.keys() ?? []) names.add(name);
  const observe = desired.account.oneuptime?.mode === "observe";
  const closed = observed.transportClosed ? `held: ${TRANSPORT_CLOSED_HOLD}` : AGENT_GUARD_REASON;
  const guard = observe ? `${closed}; oneuptime.mode observe` : closed;
  const delta = new Map(review?.map((d) => [d.node, d]));
  const cohorts = new Map<string, string[]>();

  /** Nodes whose row is the approved plan's change op (an open gate only). */
  const changed = new Set<string>();
  /** Why an actionable node is held by the gate; undefined: it is not held there (no gate, or its change op). */
  const gateHold = (name: string, after: Json | null): string | undefined => {
    if (!gate) return undefined;
    if ("held" in gate) return gate.held;
    if (gate.ops.has(name)) return undefined;
    const service = byName.get(name)?.monitoring?.service ?? inventory?.get(name)?.service;
    // A sibling names each held node of its service (with its reason), even one with no change of its own.
    const by = service ? [...gate.holds].filter(([n]) => n !== name &&
      (byName.get(n)?.monitoring?.service ?? inventory?.get(n)?.service) === service).map(([n, w]) => `${n} is held (${w})`) : [];
    const why = gate.holds.get(name) ?? (service && gate.heldServices.has(service)
      ? `its service's cohort is held by the approved agent plan${by.length ? `: ${by.join("; ")}` : ""}` : "not a change in the approved agent plan");
    const pending = (after as { grant?: unknown } | null)?.grant === true;
    return `held: ${why}${pending ? `; ${GRANT_PENDING}` : ""}`;
  };
  const push = (name: string, before: Json | null, after: Json | null, would: string, held: Exclude<Action, "report"> | undefined, blocked?: string) => {
    const frozen = !!byName.get(name)?.frozen;
    const open = !frozen && !blocked;
    const change = open && held && gate && !("held" in gate) ? gate.ops.get(name) : undefined;
    if (change) {
      changed.add(name);
      plan.ops.push(change);
      return true;
    }
    const gated = open && held ? gateHold(name, after) : undefined;
    const reason = frozen ? `frozen droplet, would ${would}: held` : blocked ? `${blocked}; would ${would}` : `${gated ?? guard}: would ${would}`;
    plan.ops.push({
      provider: "monitoring", module: "monitoring", kind: "agent-installation", key: name, droplet: name,
      action: "report", before, after, reason, ...(held && open ? { heldAction: held } : {}),
    });
    // With an approved plan, only a node it changes joins a Worker cohort or retirement.
    return open && !(gate && !("held" in gate));
  };
  // A removal's counter bump and Worker cut-off need no SSH route and go ahead after an emergency revocation; only
  // the SSH remove of a present instance (stage "quiesced") needs the route, or a person after a revocation. A removal
  // whose droplet is gone (the agent went with it) needs neither. The token claim is made only once the cut-off is done.
  const conflicts = desired.droplets.some((d) => d.status === "conflict");
  /** Affirmatively gone in this complete read: no droplet of that name, managed or not, and no duplicate hiding one. */
  const dropletGone = (name: string) => {
    const d = byName.get(name);
    return !conflicts && !desired.unmanaged.some((u) => u.name === name) &&
      (!d || (!d.observed && (d.status === "missing" || d.status === "create")));
  };
  const accessBlock = (a: AgentAccess | undefined, removal: boolean, stage?: Enrollment["cleanup"], gone = false): string | undefined => {
    const sshStage = removal && stage === "quiesced" && !gone;
    if (a?.block === "revoked") {
      if (removal && !sshStage) return undefined;
      return `emergency revocation: installer access is not recreated; ${removal ? `${CUT_OFF}; ` : ""}${MANUAL_REMOVAL}`;
    }
    if (a?.block === "denied") return "installer access denied";
    if (a === undefined) return "installer access unknown";
    if (sshStage && !a.derived && !a.independent) return `cleanup pending: no SSH route to the node; ${CUT_OFF}; ${RESTORE_ROUTE}`;
    return undefined;
  };
  /** What follows the cut-off of a removal that cannot finish over SSH by itself. */
  const afterCutOff = (a: AgentAccess | undefined, gone: boolean) => gone ? "no SSH remove: the droplet is gone, and its agent with it"
    : a?.block === "revoked" ? MANUAL_REMOVAL : a && !a.derived && !a.independent ? RESTORE_ROUTE : undefined;
  // Every opted-in node of a service, also when held: the Worker keeps expecting it (a held node's existing
  // entry is kept as is; see heldBy).
  const underWay = (name: string) => { const e = inventory?.get(name); return removalUnderWay(e, e && inventory?.get(e.service)); };
  const members = new Set(desired.droplets.flatMap((d) => (wanted(d) && !underWay(d.name) ? [wanted(d)!.service] : [])));
  const retired = new Map<string, string[]>();
  const retire = (service: string, name: string) => retired.set(service, [...(retired.get(service) ?? []), name]);

  for (const name of [...names].sort()) {
    const d = byName.get(name);
    const node = wanted(d);
    if (!inventory) {
      if (node) push(name, null, { version: node.version! }, `install agent ${node.version}`, undefined, "agent state unknown: the controller inventory is not configured, nothing will be installed");
      continue;
    }
    const e = inventory.get(name);
    const a = access.get(name);
    const held = holds.get(name);
    if (held) {
      // Every service the node is in: a hold in one must not let another prepare it, drop it or retire it.
      for (const service of new Set([node?.service, e?.service, ...observed.enrolledIn?.get(name) ?? []])) {
        if (service) heldBy.set(service, [...(heldBy.get(service) ?? []), name]);
      }
    }
    const finishing = !!node && !!e?.managed && underWay(name);
    if (node && !finishing) {
      const target = targetOf(node, e);
      if (e && !e.managed) {
        push(name, null, null, `install agent ${target.version}`, undefined, "an agent this tool did not install is present: ownership ambiguous");
        continue;
      }
      if (e?.unknown) {
        push(name, null, null, `install agent ${target.version}`, undefined, "agent state unknown after an unverified rollback: check the node by hand");
        continue;
      }
      if (same(e?.deployed, target)) {
        if (held) push(name, { ...target }, { ...target }, "keep the deployed agent as it is", undefined, held);
        else if (healthy(e!, target, observed.at)) plan.unchanged++;
        else push(name, { ...target }, { ...target }, "keep the deployed agent as it is", undefined,
          "stale: the deployed agent has no fresh matching heartbeat and active readiness (drift reports it)");
        continue;
      }
      const step: AgentStep = !e?.deployed ? "install" : e.deployed.version !== target.version ? "upgrade" : "config";
      const unknown = !review || delta.get(name)?.kind === "unknown";
      const blocked = held ?? (unknown ? (!review && observed.baseUnknown) || "base unknown: no reviewed base to compare" : accessBlock(a, false));
      const executable = push(name, e?.deployed ? { ...e.deployed } : null,
        { service: node.service, version: target.version, configHash: target.configHash, step, grant: !!a && !a.derived && !a.independent },
        `${verb[step]} agent ${target.version}`, step === "install" ? "create" : "update", blocked);
      if (executable) {
        cohorts.set(node.service, [...(cohorts.get(node.service) ?? []), name]);
        if (e && e.service !== node.service) retire(e.service, name);
      }
      continue;
    }
    if (!e) continue;
    if (e.managed && retainedOnly(e)) {
      // Nothing left for this tool to do: no op, no Worker retirement, just information.
      plan.diagnostics.push({ level: "info", code: "monitoring-retained-data", droplet: name, message: RETAINED_DATA_NOTE });
      continue;
    }
    const would = `remove agent${e.deployed ? ` ${e.deployed.version}` : ""}${finishing ? `, ${FINISH_REMOVAL}` : ""}`;
    const d0 = delta.get(name);
    // A reviewed removal is recorded as a cleanup tombstone when apply starts (also while frozen
    // or blocked), so a later commit that no longer names the node still retries it.
    const reviewed = e.managed && (!!e.tombstone || (!!d0 && d0.kind !== "unknown" && d0.oldPin !== undefined && d0.newPin === undefined));
    const before = { service: e.service, ...(e.deployed ?? {}), access: accessLabel(a), tombstone: reviewed };
    if (!e.managed) {
      push(name, before, null, would, undefined, "an agent this tool did not install: left alone");
      continue;
    }
    const gone = dropletGone(name);
    const then = !held && reviewed && (e.cleanup === undefined || e.cleanup === "quiescing") ? afterCutOff(a, gone) : undefined;
    const removing = then ? `${would}; removal pending: cutting the node off at the Worker; then ${then}` : would;
    if (push(name, before, null, removing, "delete", held ?? (reviewed ? accessBlock(a, true, e.cleanup, gone) : "ownership ambiguous: no reviewed removal, nothing deleted"))) retire(e.service, name);
  }

  const keptAsIs = "held nodes keep their existing Worker entry as is until their holds clear: never added to a new cohort, " +
    "dropped or retired, and no credential is issued for them (see each node's row)";
  const notRetired = "held: the service is not retired while a node of it is held (see each node's row)";
  for (const service of [...new Set([...cohorts.keys(), ...retired.keys(), ...heldBy.keys()])].sort()) {
    const nodes = cohorts.get(service) ?? [], removed = retired.get(service) ?? [], held = heldBy.get(service) ?? [];
    const keep = members.has(service);
    const after = { nodes, ...(removed.length ? { removed } : {}), ...(held.length ? { held } : {}) };
    const base = { provider: "monitoring", module: "monitoring", kind: "monitoring-worker", key: service, action: "report", before: null } as const;
    if (!keep && held.length) {
      // Retirement revokes every key of the service, the held node's too: never while a node of it is held.
      plan.ops.push({ ...base, after: { nodes: [], held, steps: [] }, reason: notRetired });
      continue;
    }
    if (!nodes.length && !removed.length) {
      // Only held nodes: no Worker change, just why.
      plan.ops.push({ ...base, after: { ...after, steps: [] }, reason: `held: ${keptAsIs}` });
      continue;
    }
    const steps = keep ? ["prepare", "activate"] : ["retire"];
    if ([...nodes, ...removed].some((n) => changed.has(n))) {
      // The approved agent changes carry this Worker step: the applier makes it (never an op of its own).
      const reason = keep
        ? "the agent changes prepare the service's reviewed generation and activate it after every changed node reports a fresh matching heartbeat"
        : "the agent changes retire the service's generation after cleanup, so the Worker stops expecting heartbeats";
      plan.ops.push({ ...base, after: { ...after, steps }, reason: held.length ? `${reason}; ${keptAsIs}` : reason });
      continue;
    }
    const why = gate && "held" in gate ? gate.held : guard;
    const reason = keep
      ? `${why}: would prepare the service's reviewed generation and activate it after every changed node reports a fresh matching heartbeat`
      : `${why}: would retire the service's generation after cleanup, so the Worker stops expecting heartbeats`;
    plan.ops.push({ ...base, heldAction: "update", after: { ...after, steps }, reason: held.length ? `${reason}; ${keptAsIs}` : reason });
  }
  return plan;
}
