// Internal storage only. Neither an enrollment nor a journal entry authorizes a rollout or SSH.
import type { AgentApplyDeps, ApplyEnrollment } from "./apply-agents.js";
import { retainedOnly, type AgentIdentity } from "./plan.js";
import type { ActivationJournal, PendingActivation } from "./worker-deploy.js";

export interface RolloutStorage {
  transaction<T>(body: (tx: {
    get(key: string): Promise<unknown>;
    put(key: string, value: unknown): Promise<void>;
  }) => Promise<T>): Promise<T>;
}
export interface RolloutService {
  service: string;
  /** Trusted ownership, including retiring nodes, not the proposed checkout. A finished retained-data
   * marker may be left out: it carries no work, and leaving it out keeps it off the serving/retiring bound. */
  nodes: readonly string[];
  /** When supplied, covers the entire node roster. Omit only for legacy journal-only work. */
  instanceIds?: ReadonlyMap<string, number>;
  storage: RolloutStorage;
}
type Inventory = AgentApplyDeps["inventory"];
type Cohort = Parameters<Inventory["commitCohort"]>[0];
type Transition = NonNullable<ApplyEnrollment["transition"]>;

const KEY = "rollout-v1";
// MAX_NODES bounds the roster nodes that can carry work (serving plus retiring). Finished retained-data
// markers carry none and have their own bound, so they can never crowd out a cohort or a removal.
const MAX_SERVICES = 64, MAX_COHORT = 64, MAX_NODES = 2 * MAX_COHORT, MAX_RETAINED = MAX_NODES;
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const BOOT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA = /^[a-f0-9]{40}$/, HASH = /^[a-f0-9]{64}$/;
const CLEANUP = ["quiescing", "quiesced", "removed", "node-revoked", "retained"] as const;

interface State {
  v: 1;
  service: string;
  revision: number;
  agents: Record<string, ApplyEnrollment>;
  // Private identity fence, independent of enrollment payloads. An empty map still marks bound mode.
  instanceIds?: Record<string, number>;
  transitionSha?: string;
  // If T14 marks the deployed pair unknown, retain the pre-switch identity only as a recovery fence.
  prior?: Record<string, AgentIdentity>;
  // A definitive refusal may leave the same candidate prepared, never a different slot at this generation.
  cleared?: Pick<PendingActivation, "generation" | "hash">;
  pending?: PendingActivation;
  committed?: PendingActivation;
  /** Write-ahead: a retirement tombstone at this generation is (about to be) published for the service and is neither
   * recorded as landed nor verified withdrawn. A plan finds a stalled retirement of a service head publishes again here. */
  retiring?: { generation: number };
}
interface Session {
  service: string;
  storage: RolloutStorage;
  nodes: Set<string>;
  instanceIds?: ReadonlyMap<string, number>;
  revision: number;
  // A recreated adapter never inherits an earlier process's compensation or commit authority.
  started: Set<string>;
  intent?: PendingActivation;
  clearedGeneration?: number; // No attempt ID on the wire: reusing a cleared slot requires reopening.
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Rollout journal unavailable, invalid or stale");
}
function fields(value: object, ...allowed: string[]) {
  check(value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(k => allowed.includes(k)));
}
const matches = (value: string, pattern: RegExp) => typeof value === "string" && pattern.test(value);
const number = (n: number, min = 0) => Number.isSafeInteger(n) && n >= min;
const samePair = (a?: AgentIdentity, b?: AgentIdentity) => a?.version === b?.version && a?.configHash === b?.configHash;
const sameTransition = (a: Transition, b: Transition) => a.generation === b.generation && a.startedAt === b.startedAt && samePair(a.candidate, b.candidate);
const sameSlot = (a: PendingActivation | undefined, b: PendingActivation) => a?.service === b.service && a.generation === b.generation &&
  a.hash === b.hash && a.previous === b.previous && a.previousHash === b.previousHash && a.approvedSha === b.approvedSha;

function activation(row: PendingActivation, service: string) {
  fields(row, "service", "generation", "hash", "previous", "previousHash", "approvedSha", "closeOutProofs", "content");
  if (row.content !== undefined) check(matches(row.content, HASH));
  // The dispatched switch proofs of a timed-out close-out, so the same approval can resend that activation.
  if (row.closeOutProofs !== undefined) {
    const proofs = row.closeOutProofs;
    check(Array.isArray(proofs) && proofs.length <= MAX_COHORT && new Set(proofs.map(p => p?.node)).size === proofs.length);
    for (const p of proofs) {
      fields(p, "node", "bootId", "switchedAt");
      check(matches(p.node, HOST) && matches(p.bootId, BOOT) && number(p.switchedAt));
    }
  }
  check(row.service === service && number(row.generation, 1) && matches(row.hash, HASH) && matches(row.approvedSha, SHA));
  check(row.previous === null ? row.previousHash === null : number(row.previous, 1) && row.previous < row.generation &&
    row.previousHash !== null && matches(row.previousHash, HASH) && row.previousHash !== row.hash);
}
function pair(id: AgentIdentity, ...extra: string[]) {
  fields(id, "version", "configHash", ...extra);
  check(matches(id.version, VERSION) && id.version.length <= 32 && matches(id.configHash, HASH));
}
function transition(t: Transition) {
  fields(t, "generation", "candidate", "startedAt");
  check(number(t.generation, 1) && number(t.startedAt));
  pair(t.candidate);
}
function enrollment(e: ApplyEnrollment, service: string) {
  fields(e, "managed", "service", "credentialGeneration", "deployed", "ready", "heartbeat", "transition", "unknown", "disabled", "tombstone", "cleanup", "retained", "reinstall");
  check(e.managed === true && e.service === service && number(e.credentialGeneration));
  for (const flag of [e.unknown, e.disabled, e.tombstone, e.retained]) check(flag === undefined || typeof flag === "boolean");
  check(e.reinstall === undefined || (e.reinstall === true && e.deployed === undefined));
  check(e.cleanup === undefined || CLEANUP.includes(e.cleanup));
  // Recordings kept by a proven removal: never with a deployed pair, never before the removal is proven.
  check(e.cleanup !== "retained" || e.retained === true);
  check(!e.retained || (e.deployed === undefined && e.cleanup !== "quiescing" && e.cleanup !== "quiesced"));
  if (e.transition !== undefined) transition(e.transition);
  if (e.deployed !== undefined) pair(e.deployed);
  if (e.ready !== undefined) {
    pair(e.ready, "active", "bootId");
    check(e.ready.active === true && matches(e.ready.bootId, BOOT) && samePair(e.ready, e.deployed));
  }
  if (e.heartbeat !== undefined) {
    pair(e.heartbeat, "authenticated", "bootId", "at");
    check(e.heartbeat.authenticated === true && number(e.heartbeat.at) && matches(e.heartbeat.bootId, BOOT) &&
      samePair(e.heartbeat, e.deployed) && e.heartbeat.bootId === e.ready?.bootId);
  }
}

/** A finished retained-data marker that today's roster no longer binds: the node is left out, or its name now
 * names another instance. It only fences the name and can only be forgotten, never adopted or changed. */
function detached(s: State, owner: Session, node: string) {
  return retainedOnly(s.agents[node]) &&
    (!owner.nodes.has(node) || (owner.instanceIds !== undefined && owner.instanceIds.get(node) !== s.instanceIds?.[node]));
}
/** Roster nodes that can carry work: everything except a finished retained-data marker. */
const working = (s: State, owner: Session) => [...owner.nodes].filter((node) => !retainedOnly(s.agents[node])).length;

// Validate both restored and newly written records. All persisted strings are bounded ASCII.
function validate(s: State, owner: Session) {
  fields(s, "v", "service", "revision", "agents", "instanceIds", "transitionSha", "prior", "cleared", "pending", "committed", "retiring");
  if (s.retiring !== undefined) {
    fields(s.retiring, "generation");
    check(number(s.retiring.generation, 1));
  }
  check(s.v === 1 && s.service === owner.service && number(s.revision, 1));
  check(Object.prototype.toString.call(s.agents) === "[object Object]");
  if (s.instanceIds === undefined) {
    // A present-day roster cannot prove the identity of an unbound enrollment.
    check(!owner.instanceIds || Object.keys(s.agents).length === 0);
  } else {
    check(owner.instanceIds && Object.prototype.toString.call(s.instanceIds) === "[object Object]");
    const bindings = Object.entries(s.instanceIds);
    check(bindings.length === Object.keys(s.agents).length);
    for (const [node, id] of bindings) {
      check(Object.hasOwn(s.agents, node) && number(id, 1) && (owner.instanceIds.get(node) === id || detached(s, owner, node)));
    }
  }
  if (s.prior !== undefined) {
    check(Object.prototype.toString.call(s.prior) === "[object Object]");
    for (const [node, id] of Object.entries(s.prior)) {
      const e = s.agents[node];
      check(e?.unknown && e.transition && !e.deployed);
      pair(id);
    }
  }
  if (s.committed !== undefined) activation(s.committed, s.service);
  if (s.cleared !== undefined) {
    fields(s.cleared, "generation", "hash");
    check(!s.pending && number(s.cleared.generation, 1) && s.cleared.generation > (s.committed?.generation ?? 0) && matches(s.cleared.hash, HASH));
  }
  if (s.pending !== undefined) {
    activation(s.pending, s.service);
    if (s.committed) check(s.pending.previous === s.committed.generation && s.pending.previousHash === s.committed.hash);
  }
  // Every write, not only open: a re-opt-in over a listed marker must not leave a journal that cannot reopen.
  check(working(s, owner) <= MAX_NODES);
  let count = 0, retained = 0, generation = s.pending?.generation;
  for (const [node, entry] of Object.entries(s.agents)) {
    enrollment(entry, s.service);
    if (retainedOnly(entry)) check(++retained <= MAX_RETAINED);
    check(owner.nodes.has(node) || detached(s, owner, node));
    if (!entry.transition) continue;
    generation ??= entry.transition.generation;
    check(++count <= MAX_COHORT && entry.transition.generation === generation && generation > (s.committed?.generation ?? 0) &&
      generation >= (s.cleared?.generation ?? 0));
  }
  check(count ? s.transitionSha !== undefined && matches(s.transitionSha, SHA) && (!s.pending || s.pending.approvedSha === s.transitionSha)
    : s.transitionSha === undefined);
  check(JSON.stringify(s).length <= 512 * 1024);
}

function decode(raw: unknown, owner: Session): State {
  if (raw === undefined) {
    check(owner.revision === 0);
    return { v: 1, service: owner.service, revision: 0, agents: {} };
  }
  const state = structuredClone(raw) as State;
  validate(state, owner);
  return state;
}
async function read(owner: Session): Promise<State> {
  const state = await owner.storage.transaction(async tx => decode(await tx.get(KEY), owner));
  check(state);
  return state;
}

// DO transactions can retry. Only the working copy changes inside the closure. Never advance
// the session fence after a thrown write or a lost reply; reopen and reconcile instead.
async function change(owner: Session, mutate: (s: State) => void | false): Promise<boolean> {
  const revision = owner.revision;
  const result = await owner.storage.transaction(async tx => {
    const s = decode(await tx.get(KEY), owner);
    check(s.revision === revision);
    if (mutate(s) === false) return 0;
    s.revision++;
    validate(s, owner);
    await tx.put(KEY, s);
    return s.revision;
  });
  if (result === 0) return false;
  check(result === revision + 1);
  owner.revision = result;
  return true;
}

function ownsCohort(s: State, owner: Session) {
  return Object.entries(s.agents).every(([node, e]) => !e.unknown && (!e.transition || (!e.tombstone && owner.started.has(node))));
}

function checkpoint(s: State, owner: Session, node: string, entry: ApplyEnrollment, sha: string) {
  check(!detached(s, owner, node));
  const old = s.agents[node];
  check(!old?.unknown || entry.unknown);
  if (s.pending && old && entry.tombstone && !old.tombstone) {
    // A reviewed opt-out must survive even while activation is uncertain. Patch only that bit.
    check(entry.credentialGeneration === old.credentialGeneration && entry.cleanup === old.cleanup &&
      entry.disabled === old.disabled && entry.unknown === old.unknown && samePair(entry.deployed, old.deployed) &&
      entry.ready?.bootId === old.ready?.bootId && entry.heartbeat?.at === old.heartbeat?.at &&
      (old.transition ? entry.transition && sameTransition(old.transition, entry.transition) : !entry.transition));
    old.tombstone = true;
    return;
  }
  check(!s.pending || (entry.unknown && old?.transition && entry.transition));
  // The marker appears only with the proven removal. A save never drops it: only a committed reinstall or forget().
  check(!old?.retained || entry.retained === true);
  if (entry.retained && !old?.retained) check(old?.cleanup === "quiesced" && entry.cleanup === "removed");
  if (old) {
    check(entry.credentialGeneration === old.credentialGeneration);
    check(samePair(old.deployed, entry.deployed) || (!entry.deployed && (entry.unknown || entry.cleanup === "removed")));
  } else check(entry.transition && !entry.deployed && !entry.cleanup);
  if (entry.cleanup !== old?.cleanup) {
    if (entry.cleanup) {
      const index = old?.cleanup ? CLEANUP.indexOf(old.cleanup) + 1 : 0;
      check(entry.tombstone && old?.tombstone && !old.transition && !entry.transition && !entry.unknown && CLEANUP[index] === entry.cleanup);
      if (index >= 2) check(!entry.deployed);
    } else {
      // Re-opt-in after possible quiescence cannot report healthy until reconciliation.
      check(!entry.tombstone && (entry.unknown || old?.cleanup === "removed" || old?.cleanup === "node-revoked" || old?.cleanup === "retained"));
    }
  }
  if (old?.transition) {
    if (entry.transition) check(sameTransition(old.transition, entry.transition));
    else check(!s.pending && !old.unknown && !entry.unknown && owner.started.has(node) && s.transitionSha === sha);
    if (old.tombstone && (s.pending || !entry.transition)) entry.tombstone = true;
    if (old.deployed && !entry.deployed && entry.unknown) (s.prior ??= {})[node] = old.deployed;
  } else if (entry.transition) {
    check(ownsCohort(s, owner) && !entry.unknown && !entry.tombstone && (!s.transitionSha || s.transitionSha === sha));
    s.transitionSha = sha;
  }
  if (!old && owner.instanceIds) {
    const id = owner.instanceIds.get(node);
    check(id !== undefined);
    (s.instanceIds ??= {})[node] = id;
  }
  s.agents[node] = entry;
  if (!Object.values(s.agents).some(e => e.transition)) delete s.transitionSha;
}

function matchesCohort(s: State, members: Cohort["members"]) {
  const rows = Object.values(s.agents);
  if (rows.some(e => e.unknown) || rows.filter(e => e.transition).length !== members.length || members.length > MAX_COHORT) return false;
  const seen = new Set<string>();
  for (const { node, expected, entry } of members) {
    const old = s.agents[node];
    transition(expected);
    enrollment(entry, s.service);
    if (seen.has(node) || !old?.transition || old.tombstone || !sameTransition(old.transition, expected) || entry.transition || entry.unknown ||
        entry.cleanup || entry.tombstone || entry.disabled || !samePair(entry.deployed, expected.candidate) ||
        !entry.ready || !entry.heartbeat || entry.heartbeat.at <= expected.startedAt) return false;
    seen.add(node);
  }
  return true;
}

/** One serialized, trusted apply. Supply the COMPLETE service roster, including tombstones,
 * with storage local to each service DO. Never expose this adapter or its storage to a request.
 * observed, committed and instanceIds are opening snapshots, not authorization; reopen after uncertainty. */
export async function openRolloutJournal(approvedSha: string, roster: readonly RolloutService[]) {
  check(matches(approvedSha, SHA) && roster.length > 0 && roster.length <= MAX_SERVICES);
  const services = new Map<string, Session>(), nodes = new Map<string, Session>(), stores = new Set<RolloutStorage>();
  const seenIds = new Set<number>();
  for (const { service, storage, nodes: names, instanceIds } of roster) {
    check(matches(service, HOST) && !services.has(service) && names.length <= MAX_NODES + MAX_RETAINED);
    check(typeof storage?.transaction === "function" && !stores.has(storage));
    const owner: Session = { service, storage, nodes: new Set(names), revision: 0, started: new Set() };
    if (instanceIds !== undefined) {
      check(instanceIds && instanceIds.size === names.length && typeof instanceIds.get === "function");
      const ids = new Map<string, number>();
      for (const node of names) {
        const id = instanceIds.get(node);
        check(id !== undefined && number(id, 1) && !seenIds.has(id));
        ids.set(node, id);
        seenIds.add(id);
      }
      owner.instanceIds = ids;
    }
    stores.add(storage);
    services.set(service, owner);
    for (const node of names) {
      check(matches(node, HOST) && !nodes.has(node));
      nodes.set(node, owner);
    }
  }
  const observed = new Map<string, ApplyEnrollment>(), committed = new Map<string, string>(), committedContent = new Map<string, string>();
  const retiring = new Map<string, number>();
  const recordedIds = new Map<string, number>(), retainedOwners = new Map<string, Session[]>();
  for (const owner of services.values()) {
    const s = await read(owner);
    check(working(s, owner) <= MAX_NODES); // Also for an empty journal, which validate() never sees.
    owner.revision = s.revision;
    for (const [node, entry] of Object.entries(s.agents)) {
      const fence = detached(s, owner, node);
      if (fence) (retainedOwners.get(node) ?? retainedOwners.set(node, []).get(node)!).push(owner);
      // A detached marker never hides a live enrollment of the same name in another service.
      if (fence && observed.has(node)) continue;
      observed.set(node, entry);
      const id = s.instanceIds?.[node];
      if (id !== undefined) recordedIds.set(node, id);
    }
    if (s.committed) committed.set(s.service, s.committed.hash);
    if (s.committed?.content) committedContent.set(s.service, s.committed.content);
    if (s.retiring) retiring.set(s.service, s.retiring.generation);
  }

  const journal: ActivationJournal = {
    async pending() {
      const outstanding: PendingActivation[] = [];
      for (const owner of services.values()) {
        const { pending } = await read(owner);
        if (pending) outstanding.push(pending);
      }
      return outstanding;
    },
    async begin(input) {
      const row = structuredClone(input), owner = services.get(row.service);
      check(owner && row.approvedSha === approvedSha);
      activation(row, owner.service);
      await change(owner, s => {
        check(!s.pending && owner.clearedGeneration !== row.generation && ownsCohort(s, owner));
        if (s.cleared) check(row.generation > s.cleared.generation || (row.generation === s.cleared.generation && row.hash === s.cleared.hash));
        delete s.cleared;
        s.pending = row;
      });
      owner.intent = row;
    },
    async clear(input) {
      const row = structuredClone(input), owner = services.get(row.service);
      check(owner);
      activation(row, owner.service);
      await change(owner, s => {
        check(sameSlot(s.pending, row));
        s.cleared = { generation: row.generation, hash: row.hash };
        delete s.pending; // restoration never settles a host transition
      });
      owner.clearedGeneration = row.generation;
      delete owner.intent;
    },
    // The deployer's settlement of a verified zero-cohort activation. Host cohorts commit through commitCohort.
    commitEdge: (verified) => commitEdge(verified),
    async markClosingOut(input, proofs) {
      const row = structuredClone(input), owner = services.get(row.service);
      check(owner && row.closeOutProofs === undefined);
      const marked = { ...row, closeOutProofs: structuredClone(proofs) };
      activation(marked, owner.service);
      await change(owner, s => {
        check(sameSlot(s.pending, row) && s.pending!.closeOutProofs === undefined);
        s.pending = marked;
      });
      owner.intent = marked;
    },
  };

  const commitEdge = (verified: PendingActivation) => commit(verified, { ...verified, members: [] }, true);

  /**
   * Settle a pending activation that landed, whichever approval began it (a cancelled or timed-out earlier run): the
   * caller's current approval records a fact the Worker's own readback proves (the row's exact slot active, no
   * candidate), with each switched member's verified candidate pair, readiness and fresh authenticated heartbeat
   * (matchesCohort). An edge activation has no member. Only the exact journaled pending row is settled.
   */
  async function settleLanded(input: { row: PendingActivation; worker: { generation: number | null; activeHash: string | null; candidate: unknown };
    members: Cohort["members"] }) {
    try {
      const row = structuredClone(input.row), members = structuredClone(input.members), owner = services.get(row?.service);
      check(owner);
      activation(row, owner.service);
      const w = input.worker;
      check(w && w.generation === row.generation && w.activeHash === row.hash && w.candidate === null);
      const written = await change(owner, s => {
        check(sameSlot(s.pending, row));
        try {
          if (!matchesCohort(s, members)) return false;
        } catch { return false; }
        for (const { node, entry } of members) s.agents[node] = entry;
        delete s.transitionSha;
        s.committed = s.pending;
        delete s.pending;
      });
      if (!written) return "not-committed" as const;
      delete owner.intent;
      owner.started.clear();
      return "committed" as const;
    } catch { return "unknown" as const; }
  }

  // Only a definite rejection of our *still pending* activation permits T14 compensation.
  // A missing or replaced row may mean another process already committed it.
  async function commit(verified: PendingActivation | undefined, request: Cohort, edge: boolean) {
    try {
      const row = structuredClone(verified), c = structuredClone(request), owner = services.get(c.service);
      check(owner && row && c.approvedSha === approvedSha && row.approvedSha === approvedSha && row.generation === c.generation);
      activation(row, owner.service);
      const written = await change(owner, s => {
        check(sameSlot(s.pending, row));
        try {
          if (edge !== (c.members.length === 0) || !matchesCohort(s, c.members)) return false;
        } catch { return false; }
        for (const { node, entry } of c.members) s.agents[node] = entry;
        delete s.transitionSha;
        s.committed = s.pending;
        delete s.pending;
      });
      if (!written) return "not-committed" as const;
      delete owner.intent;
      owner.started.clear();
      return "committed" as const;
    } catch { return "unknown" as const; }
  }

  const inventory: Inventory = {
    async save(node, input) {
      const owner = nodes.get(node), entry = structuredClone(input);
      check(owner);
      enrollment(entry, owner.service);
      let started = false;
      await change(owner, s => {
        started = !s.agents[node]?.transition && !!entry.transition;
        checkpoint(s, owner, node, entry, approvedSha);
      });
      if (started) owner.started.add(node);
      if (!entry.transition) owner.started.delete(node);
    },
    async clear(node) {
      const owner = nodes.get(node);
      check(owner);
      await change(owner, s => {
        const e = s.agents[node];
        check(!s.pending && e?.tombstone && e.cleanup === "node-revoked" && !e.retained && !e.unknown && !e.transition && !e.deployed);
        delete s.agents[node];
        if (s.instanceIds) delete s.instanceIds[node];
      });
    },
    // The caller proves from a trusted inventory that the instance whose recordings were kept is gone or
    // replaced. Only a finished marker is forgotten, with its instance binding; nothing else changes.
    async forget(node) {
      const owners = new Set(retainedOwners.get(node)), listed = nodes.get(node);
      if (listed) owners.add(listed);
      let forgotten = false;
      for (const owner of owners) {
        forgotten = await change(owner, s => {
          if (!Object.hasOwn(s.agents, node)) return false;
          const e = s.agents[node]!;
          check(!s.pending && retainedOnly(e) && e.tombstone === true && !e.deployed && !e.transition && !e.unknown);
          delete s.agents[node];
          if (s.instanceIds) delete s.instanceIds[node];
        }) || forgotten;
      }
      check(forgotten);
    },
    commitCohort: c => commit(services.get(c.service)?.intent, c, false),
  };
  /**
   * A person-run reset of one whole service (infra monitoring-clear-switch), never called by apply: an engineer is
   * working on the service and accepts its monitoring being off until the next apply reinstalls it. In one CAS write
   * (the session's revision): every unfinished switch, unknown entry and recovery fence of the service and its pending
   * activation go. Each agent entry becomes a bare enrollment on credential generation + 1, so the next apply plans a
   * fresh install of the desired release with new credentials (a new configHash, token and verifier: no stale agent or
   * dead Worker slot can match them). A finished retained-data marker is kept as it is. A cleared pending row is fenced
   * like any cleared activation. A recorded removal is carried through: its tombstone and cleanup stage stay, so the
   * next apply runs the removal (or, when head opts the node in again, the cancel and a reinstall) through the existing
   * paths. Refused only when the service has no agent entry (or on a CAS conflict). The Worker is never touched: the
   * next apply deploys a new generation for the service the normal way. A retirement mark is kept: the next apply
   * records, resumes or withdraws that retirement from the Worker's readback.
   *
   * The pending row needs the Worker's word, read by the caller just before: if the Worker serves the row's slot (the
   * activation landed and was never journaled), the row becomes the committed activation, so the next generation has
   * it as its predecessor (cleared, the deployer would refuse to drop the old rollback slot forever). If the Worker
   * serves anything else, the row is cleared. Without a Worker read the row is kept, and the person runs it again.
   */
  async function resetService(service: string, worker?: { generation: number | null; activeHash: string | null }):
    Promise<{ result: "cleared"; pending: "none" | "committed" | "cleared" | "kept" } | { result: "empty" | "unknown" }> {
    try {
      const owner = services.get(service);
      if (!owner) return { result: "empty" };
      let refusal: "empty" | undefined;
      let pending: "none" | "committed" | "cleared" | "kept" = "none";
      const written = await change(owner, s => {
        const live = Object.entries(s.agents).filter(([, e]) => !retainedOnly(e));
        if (!live.length) { refusal = "empty"; return false; }
        for (const [node, e] of live) {
          // Past "quiesced" the agent is removed or being removed: no reinstall marker (a re-opt-in there is a new install).
          const running = !e.cleanup || e.cleanup === "quiescing" || e.cleanup === "quiesced";
          s.agents[node] = { managed: true, service: e.service, credentialGeneration: e.credentialGeneration + 1, ...(running ? { reinstall: true } : {}),
            ...(e.tombstone ? { tombstone: true } : {}), ...(e.cleanup ? { cleanup: e.cleanup } : {}), ...(e.retained ? { retained: true } : {}) };
        }
        const row = s.pending;
        if (row && !worker) pending = "kept";
        else if (row && worker!.generation === row.generation && worker!.activeHash === row.hash) {
          s.committed = row;
          delete s.cleared;
          delete s.pending;
          pending = "committed";
        } else if (row) {
          s.cleared = { generation: row.generation, hash: row.hash };
          delete s.pending;
          pending = "cleared";
        }
        delete s.prior;
        delete s.transitionSha;
      });
      if (!written) return { result: refusal ?? "unknown" };
      owner.started.clear();
      delete owner.intent;
      return { result: "cleared", pending };
    } catch { return { result: "unknown" }; }
  }

  /**
   * Adopt, as this approval's own pending activation, a cohort switch an earlier run started and never journaled (it was
   * cancelled or stopped between the switch and the activation's journal write). Only for exactly the switched nodes
   * (every transition, all of this generation, none unknown or tombstoned), over the committed predecessor, and never
   * over a pending row. The caller proves first that the Worker holds that slot prepared and each member runs it.
   */
  async function adoptSwitched(input: PendingActivation, nodes: readonly string[]) {
    try {
      const row = structuredClone(input), owner = services.get(row?.service);
      check(owner && row.approvedSha === approvedSha && Array.isArray(nodes));
      activation(row, owner.service);
      const written = await change(owner, s => {
        check(!s.pending && row.closeOutProofs === undefined);
        check(row.previous === (s.committed?.generation ?? null) && row.previousHash === (s.committed?.hash ?? null));
        if (s.cleared) check(row.generation > s.cleared.generation || (row.generation === s.cleared.generation && row.hash === s.cleared.hash));
        const switched = Object.entries(s.agents).filter(([, e]) => e.transition);
        check(switched.length > 0 && switched.length === nodes.length && new Set(nodes).size === nodes.length &&
          switched.every(([n, e]) => nodes.includes(n) && e.transition!.generation === row.generation && !e.unknown && !e.tombstone));
        delete s.cleared;
        s.pending = row;
        // The switched transitions are this approval's own from here (the pending row and its transitions agree).
        s.transitionSha = approvedSha;
      });
      if (!written) return "not-begun" as const;
      owner.intent = row;
      for (const n of nodes) owner.started.add(n);
      return "begun" as const;
    } catch { return "unknown" as const; }
  }

  /**
   * Record that the Worker retired a service: its committed receipt is dropped, so no later plan asks to retire it again
   * and a re-add's first activation starts with no predecessor (the retired slot no longer serves). Only on the Worker's
   * own readback of the tombstone (no active slot, no candidate, its high-water mark exactly the tombstone generation),
   * above the receipt; or, with tombstone null, on a readback that the Worker serves nothing of it (no provable tombstone:
   * a re-bootstrapped Worker, say). Never over a pending activation, or over an agent with no recorded removal
   * (nothing planned this retirement for it) unless a person's reset left it bare for its reinstall. A removal still
   * finishing needs no receipt. The only way a retired service's receipt goes. Never touches the Worker. "not-retired": nothing to record, or not over this journal.
   */
  async function recordRetired(input: { service: string; tombstone: number | null;
    worker: { generation: number | null; highWater: number; candidate: unknown } }) {
    try {
      const p = structuredClone(input), owner = services.get(p?.service);
      // tombstone null: no provable tombstone, only a Worker that serves nothing of the service (the caller's readback).
      check(owner && (p.tombstone === null || number(p.tombstone, 1)));
      const w = p.worker;
      check(w && w.generation === null && w.candidate === null && number(w.highWater) && (p.tombstone === null || w.highWater === p.tombstone));
      const written = await change(owner, s => {
        if (s.pending || !s.committed || (p.tombstone !== null && s.committed.generation >= p.tombstone)) return false;
        if (Object.values(s.agents).some(e => e.transition || e.unknown || (!e.tombstone && !e.reinstall))) return false;
        delete s.committed;
        delete s.retiring;
      });
      return written ? "retired" as const : "not-retired" as const;
    } catch { return "unknown" as const; }
  }

  /** Write-ahead, before a retirement's tombstone is published: mark the service retiring at that generation (a resumed
   * retirement moves the mark up to its new tombstone). "marked" also when it already was. Never touches the Worker. */
  async function markRetiring(input: { service: string; generation: number }) {
    try {
      const p = structuredClone(input), owner = services.get(p?.service);
      check(owner && number(p.generation, 1));
      await change(owner, s => {
        if (s.retiring?.generation === p.generation) return false;
        s.retiring = { generation: p.generation };
      });
      return "marked" as const;
    } catch { return "unknown" as const; }
  }

  /** Clear a retirement mark once its withdrawal is verified on the Worker (the service serves a slot with no tombstone
   * above it). Only the mark the caller read: a mark moved since is left for its own verification. "cleared" also when
   * there is no mark any more (say the retirement was recorded meanwhile). */
  async function clearRetiring(input: { service: string; generation: number }) {
    try {
      const p = structuredClone(input), owner = services.get(p?.service);
      check(owner && number(p.generation, 1));
      let moved = false;
      await change(owner, s => {
        if (!s.retiring) return false;
        if (s.retiring.generation !== p.generation) { moved = true; return false; }
        delete s.retiring;
      });
      return moved ? "not-cleared" as const : "cleared" as const;
    } catch { return "unknown" as const; }
  }

  /** Record the serviceContent of a committed slot journaled before it was recorded, so a plan can compare the service with
   * its file. Only for exactly that slot (`hash`, which the caller checked against the Worker's), and never replaced. */
  async function recordContent(input: { service: string; hash: string; content: string }) {
    try {
      const p = structuredClone(input), owner = services.get(p?.service);
      check(owner && matches(p.hash, HASH) && matches(p.content, HASH));
      let other = false;
      await change(owner, s => {
        if (s.committed?.hash !== p.hash) { other = true; return false; }
        if (s.committed.content !== undefined) return false;
        s.committed = { ...s.committed, content: p.content };
      });
      return other ? "not-recorded" as const : "recorded" as const;
    } catch { return "unknown" as const; }
  }

  return {
    recordContent, adoptSwitched, recordRetired, markRetiring, clearRetiring,
    /** service -> the generation of its write-ahead retirement mark (an opening snapshot). */
    retiring: retiring as ReadonlyMap<string, number>,
    journal, inventory, observed, committed, resetService,
    /** service -> serviceContent of its committed slot, where the journal recorded one (an opening snapshot). */
    committedContent: committedContent as ReadonlyMap<string, string>,
    /** Existing bound enrollments only. Never include roster-only nodes or send this over the wire. */
    instanceIds: recordedIds as ReadonlyMap<string, number>,
    /** Caller must independently verify activation and, on resume, the exact member proofs. */
    resumeCohort: (verified: PendingActivation, c: Cohort) => commit(verified, c, false),
    commitEdge,
    settleLanded,
  };
}
