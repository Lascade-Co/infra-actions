import { describe, expect, it } from "vitest";
import type { PlanOp } from "../../src/core/plan.js";
import { createAgentApplier, type AgentApplyDeps, type ApprovedAgentChange, type ApplyEnrollment } from "../../src/monitoring/apply-agents.js";
import { canonicalJson, configHash, type ConfigHashInput } from "../../src/monitoring/canonical.js";
import type { Remote, RemoteOperation, RemoteStatus } from "../../src/monitoring/installer.js";
import { MAX_CLOCK_SKEW_MS } from "../../src/monitoring/worker-contract.js";
import type { AgentIdentity, AgentState } from "../../src/monitoring/plan.js";
import { openRolloutJournal, type RolloutStorage } from "../../src/monitoring/rollout-journal.js";
import { CLOSE_OUT_WAIT_MS, type ServiceRollout } from "../../src/monitoring/worker-deploy.js";

const sha = "a".repeat(40), digest = "b".repeat(64);
const before = { version: "1.0.0", configHash: "c".repeat(64) };
const name = "canary.example.test";
const ready = (id: AgentIdentity, bootId = "new-boot"): AgentState => ({ version: id.version, configHash: id.configHash, bootId, active: true });
type FakeEvidence = { switchedAt?: number; installedSha256?: string; unchanged?: true };

function fixture() {
  let now = 1_800_000_000_000, head = sha, open = true;
  const calls: string[] = [];
  const writes: Array<{ node: string; operation: RemoteOperation; body: unknown }> = [];
  const trusted = { sha, oneUptimeObserve: false, inventory: new Map<string, ApplyEnrollment>(), wanted: new Set<string>(),
    changes: new Map<string, ApprovedAgentChange>(), forget: new Set<string>() };
  const stored = new Map<string, ApplyEnrollment>();
  const access = new Map<string, { derived: boolean; independent: boolean; revision: string; block?: "denied" | "revoked" }>();
  const frozen = new Set<string>();
  const current = new Map<string, AgentState>();
  const kept = new Map<string, AgentIdentity>();
  const rollouts = new Map<string, ServiceRollout>();
  const confirmations = new Set<string>();
  const nodeService = new Map<string, string>();
  const ops: PlanOp[] = [];
  const deps: AgentApplyDeps = {
    mode: "apply", approvedPlan: async () => trusted,
    recheck: async () => ({ head, rolloutAllowed: open, access: new Map(access), frozen: new Set(frozen) }),
    now: () => now,
    transportEvidence: (reply: RemoteStatus) => (reply as RemoteStatus & { evidence?: FakeEvidence }).evidence,
    heartbeat: async ({ node, service, ready: state }) => {
      calls.push(`heartbeat:${node}`);
      return { node, service, ...state, at: ++now, authenticated: true };
    },
    worker: {
      services: rollouts,
      prepared: (node) => rollouts.get(nodeService.get(node)!)?.state === "prepared",
      activate: async (node) => {
        calls.push(`activate:${node}`);
        confirmations.add(node);
        const r = rollouts.get(nodeService.get(node)!)!;
        if (r.cohort.every((n) => confirmations.has(n))) r.state = "activated";
      },
      restore: async (node) => { calls.push(`restore:${node}`); rollouts.get(nodeService.get(node)!)!.state = "restored"; },
    },
    inventory: {
      save: async (node, entry) => { stored.set(node, structuredClone(entry)); },
      commitCohort: async ({ members }) => {
        for (const { node, expected } of members) expect(stored.get(node)?.transition).toEqual(expected);
        for (const { node, entry } of members) stored.set(node, structuredClone(entry));
        return "committed";
      },
      clear: async (node) => { calls.push(`clear:${node}`); stored.delete(node); },
      forget: async (node) => { calls.push(`forget:${node}`); stored.delete(node); },
    },
    cleanup: {
      quiesce: async (node) => { calls.push(`quiesce:${node}`); },
      revokeNode: async (node) => { calls.push(`revoke-node:${node}`); },
      reconcileDerived: async (node, observed, operation) => {
        calls.push(`${operation}:${node}`);
        if (access.get(node)?.revision !== observed.revision) throw Error("stale access");
        access.set(node, { ...observed, derived: false });
      },
    },
  };
  const run = async (node: string, operation: RemoteOperation, body: unknown): Promise<RemoteStatus & { evidence?: FakeEvidence }> => {
    calls.push(`${operation}:${node}`);
    writes.push({ node, operation, body });
    const old = current.get(node), previous = kept.get(node);
    if (operation === "status") return { ok: true, current: old, previous, evidence: { installedSha256: digest } };
    if (operation === "rollback") {
      kept.delete(node);
      if (!previous) { current.delete(node); return { ok: true }; }
      const state = ready(previous, "recovered-boot");
      current.set(node, state);
      return { ok: true, current: state };
    }
    if (operation === "remove") { current.delete(node); return { ok: true }; }
    if (old) kept.set(node, old);
    const state = ready(body as AgentIdentity);
    current.set(node, state);
    return { ok: true, current: state, previous: old, evidence: { switchedAt: now } };
  };
  const remote: Remote = { run };
  function deploy(node = name, previous?: AgentIdentity, service = node) {
    const config: ConfigHashInput = { v: 1, mode: "shadow", node, service, version: "1.2.0", credentialGeneration: 2,
      workloads: [], settings: { checks: {}, diagnostics: {}, incident: { recovery_minutes: 30 } } };
    trusted.changes.set(node, { kind: "deploy", config, pin: { version: "1.2.0", sha256: { "linux-arm64": digest } }, arch: "linux-arm64" });
    trusted.wanted.add(node);
    access.set(node, { derived: true, independent: false, revision: "1" });
    nodeService.set(node, service);
    const rollout = rollouts.get(service) ?? { service, generation: 2, state: "prepared", cohort: [], heldOut: [] };
    rollout.cohort.push(node);
    rollouts.set(service, rollout);
    if (previous) {
      const state = ready(previous, "old-boot");
      const entry = { managed: true, service, credentialGeneration: 1, deployed: previous, ready: state };
      current.set(node, state); trusted.inventory.set(node, entry); stored.set(node, entry);
    }
    const op: PlanOp = { module: "monitoring", provider: "monitoring", kind: "agent-installation", key: node, droplet: node,
      action: previous ? "update" : "create", before: previous ? { ...previous } : null,
      after: { version: "1.2.0", configHash: configHash(config), service,
        step: !previous ? "install" : previous.version === "1.2.0" ? "config" : "upgrade" }, reason: "approved agent change" };
    ops.push(op);
    return { config, op };
  }
  function remove(node = name, held = false) {
    const entry = { managed: true, service: node, credentialGeneration: 1, deployed: before };
    trusted.changes.set(node, { kind: "remove", held }); trusted.inventory.set(node, entry); stored.set(node, entry);
    current.set(node, ready(before)); access.set(node, { derived: true, independent: false, revision: "1" });
    const op: PlanOp = { module: "monitoring", provider: "monitoring", kind: "agent-installation", key: node, droplet: node,
      action: held ? "report" : "delete", before: { service: node, ...before }, after: null, reason: "approved removal" };
    ops.push(op);
    return op;
  }
  const apply = () => createAgentApplier(deps).applyAgents(ops, remote);
  return { calls, writes, deps, trusted, access, frozen, rollouts, ops, stored, current, kept, deploy, remove, remote, run,
    apply, stale: () => { head = "d".repeat(40); }, close: () => { open = false; }, advance: (ms: number) => { now += ms; } };
}

const mutations = (f: ReturnType<typeof fixture>) => f.writes.filter(({ operation }) => operation !== "status");
const notes = (result: Awaited<ReturnType<ReturnType<typeof fixture>["apply"]>>) =>
  [...result.failed.map((f) => f.error), ...result.skipped.map((s) => s.reason)].join(" ");

describe("approved agent apply", () => {
  it("requires preparation before sending the canonical pinned release and heartbeat before activation", async () => {
    const f = fixture(); const { config } = f.deploy();
    const prepared = f.deps.worker.prepared;
    f.deps.worker.prepared = (node) => { f.calls.push(`prepared:${node}`); return prepared(node); };
    const result = await f.apply();
    expect(result.failed).toEqual([]);
    expect(result.applied.map((op) => op.key)).toEqual([name]);
    expect(f.calls.indexOf(`prepared:${name}`)).toBeLessThan(f.calls.indexOf(`install:${name}`));
    expect(f.calls.slice(-3)).toEqual([`install:${name}`, `heartbeat:${name}`, `activate:${name}`]);
    expect(mutations(f)).toEqual([{ node: name, operation: "install", body: {
      version: "1.2.0", configHash: configHash(config), config: canonicalJson(config), arch: "linux-arm64", sha256: digest,
    } }]);
    expect(f.stored.get(name)?.deployed).toEqual({ version: "1.2.0", configHash: configHash(config) });
  });

  it("reloads a config-only change without sending a binary digest or architecture", async () => {
    const f = fixture(); const { config } = f.deploy(name, { ...before, version: "1.2.0" });
    expect((await f.apply()).applied).toHaveLength(1);
    expect(mutations(f)).toEqual([{ node: name, operation: "reload", body: {
      version: "1.2.0", configHash: configHash(config), config: canonicalJson(config),
    } }]);
  });

  it.each([undefined, "f".repeat(64)])("holds config-only reload for missing or mismatched installed digest (%s)", async (installedSha256) => {
    const f = fixture(); f.deploy(name, { ...before, version: "1.2.0" });
    f.deps.transportEvidence = (reply) => ({ ...(reply as { evidence?: FakeEvidence }).evidence, installedSha256 });
    const result = await f.apply();
    expect(notes(result)).toContain("installed binary does not match the approved digest");
    expect(mutations(f)).toEqual([]);
  });

  it("holds before remote contact if the transport cannot supply switch evidence", async () => {
    const f = fixture(); f.deploy(); delete f.deps.transportEvidence;
    expect(notes(await f.apply())).toContain("trusted transport evidence is unavailable");
    expect(f.calls).toEqual([]);
  });

  it("starts the heartbeat window at the proved remote switch, not before SSH and transfer", async () => {
    const f = fixture(); f.deploy();
    const originalTime = f.deps.now();
    f.remote.run = async (node, op, body) => {
      if (op === "install") f.advance(155_000);
      return f.run(node, op, body);
    };
    const activate = f.deps.worker.activate;
    const proofs: number[] = [];
    f.deps.worker.activate = async (node, proof) => { proofs.push(proof.switchedAt); await activate(node, proof); };
    expect((await f.apply()).applied).toHaveLength(1);
    expect(proofs).toEqual([originalTime + 155_000]);
  });

  it.each([undefined, -1, MAX_CLOCK_SKEW_MS + 1])("never substitutes dispatch time for missing or implausible switch evidence (%s)", async (offset) => {
    const f = fixture(); f.deploy();
    const dispatch = f.deps.now();
    f.deps.transportEvidence = () => ({ switchedAt: offset === undefined ? undefined : dispatch + offset });
    expect(notes(await f.apply())).toContain("trusted switch timestamp");
    expect(f.calls).not.toContain(`activate:${name}`);
    expect(mutations(f).map((w) => w.operation)).toEqual(["install", "rollback"]);
  });

  it.each([1, 30_000, MAX_CLOCK_SKEW_MS])("tolerates a node clock %i ms ahead of the runner through heartbeat proof and commit", async (ahead) => {
    const f = fixture(); f.deploy();
    const proofs: number[] = [];
    f.deps.transportEvidence = (reply) => {
      const evidence = (reply as RemoteStatus & { evidence?: { switchedAt?: number } }).evidence;
      return evidence?.switchedAt === undefined ? evidence : { switchedAt: evidence.switchedAt + ahead };
    };
    // The node stamps its heartbeat on the same fast clock as its switch, 1 ms after it.
    f.deps.heartbeat = async ({ node, service, ready: state, after }) => {
      f.advance(1);
      return { node, service, ...state, at: after + 1, authenticated: true };
    };
    const activate = f.deps.worker.activate;
    f.deps.worker.activate = async (node, proof) => { proofs.push(proof.switchedAt); await activate(node, proof); };
    const dispatch = f.deps.now();
    const result = await f.apply();
    expect(result.failed).toEqual([]);
    expect(result.applied).toHaveLength(1);
    expect(proofs).toEqual([dispatch + ahead]); // Forwarded as the node reported it, never clamped.
    expect(f.stored.get(name)).toMatchObject({ deployed: { version: "1.2.0" } });
  });

  it("refuses a heartbeat stamped beyond the clock-skew allowance", async () => {
    const f = fixture(); f.deploy();
    f.deps.heartbeat = async ({ node, service, ready: state }) => ({ node, service, ...state, at: f.deps.now() + MAX_CLOCK_SKEW_MS + 1, authenticated: true });
    expect(notes(await f.apply())).toContain("no fresh authenticated heartbeat");
    expect(f.calls).not.toContain(`activate:${name}`);
  });

  it.each(["first install", "mixed service cohort"] as const)("holds an authenticated no-op race during %s", async (scenario) => {
    const f = fixture(), raced = scenario === "first install" ? name : "raced.example.test", later = "later.example.test";
    if (raced === name) f.deploy(name);
    else { f.deploy(name, before); f.deploy(raced, before, name); }
    f.deploy(later, before, name);
    let journals: Map<string, ApplyEnrollment> | undefined;
    f.remote.run = async (node, op, body) => {
      if (node !== raced || op === "status") return f.run(node, op, body);
      // Another actor installs exactly this pair after our baseline. The authenticated reply
      // reports no switch by this operation, so it carries no switch timestamp.
      const observed = await f.run(node, op, body);
      journals = structuredClone(f.stored);
      const evidence: FakeEvidence = { unchanged: true };
      return { ...observed, evidence };
    };
    const result = await f.apply();
    const touched = raced === name ? [name] : [name, raced];
    expect(f.writes.map(({ node, operation }) => [node, operation])).toEqual(touched.flatMap((node) => [
      [node, "status"], [node, raced === name ? "install" : "upgrade"],
    ]));
    expect(f.calls.filter((call) => /^(activate|restore|clear):/.test(call))).toEqual([]);
    expect(f.calls.filter((call) => call.startsWith("heartbeat:"))).toEqual(raced === name ? [] : [`heartbeat:${name}`]);
    expect(f.stored).toEqual(journals);
    expect(touched.every((node) => f.stored.get(node)?.transition?.generation === 2)).toBe(true);
    expect(result.applied).toEqual([]);
    expect(result.failed.map(({ op }) => op.key)).toEqual(touched);
    expect(result.skipped.map(({ op }) => op.key)).toEqual([later]);
    expect(notes(result)).toContain("transport reported unchanged");
  });

  it.each(["check", "drift", "closed", "observe", "stale", "missing-approval", "missing-grant", "frozen", "unprepared"] as const)(
    "%s does not contact the remote", async (mode) => {
      const f = fixture(); f.deploy();
      switch (mode) {
        case "check": case "drift": f.deps.mode = mode; break;
        case "closed": f.close(); break;
        case "observe": f.trusted.oneUptimeObserve = true; break;
        case "stale": f.stale(); break;
        case "missing-approval": f.deps.approvedPlan = async () => undefined; break;
        case "missing-grant": f.access.delete(name); break;
        case "frozen": f.frozen.add(name); break;
        case "unprepared": f.rollouts.get(name)!.state = "refused"; break;
      }
      expect((await f.apply()).applied).toEqual([]);
      expect(f.writes).toEqual([]);
      if (["closed", "observe", "stale", "check", "drift", "missing-approval"].includes(mode)) expect(f.calls).toEqual([]);
    },
  );

  it.each(["held", "forged", "duplicate", "unknown", "credentials", "pin", "arch", "partial-cohort"] as const)(
    "rejects %s work without executing a report or echoing untrusted data", async (variant) => {
      const f = fixture(); const { op } = f.deploy();
      const sensitiveText = "synthetic-secret-shaped-text";
      switch (variant) {
        case "held": Object.assign(op, { action: "report", heldAction: "create" }); break;
        case "forged": op.after = { ...op.after as object, configHash: "d".repeat(64) }; break;
        case "duplicate": f.ops.push({ ...op }); break;
        case "unknown": op.key = sensitiveText; break;
        case "credentials": op.ids = { someSecret: sensitiveText }; break;
        case "pin": Object.assign(f.trusted.changes.get(name)!, { pin: { version: "1.2.0", sha256: {} } }); break;
        case "arch": Object.assign(f.trusted.changes.get(name)!, { arch: "other" }); break;
        case "partial-cohort": f.rollouts.get(name)!.cohort.push("other.example.test"); break;
      }
      const result = await f.apply();
      expect(result.applied).toEqual([]);
      expect([...result.failed, ...result.skipped].length).toBeGreaterThan(0);
      expect(f.writes).toEqual([]);
      expect(JSON.stringify(result)).not.toContain(sensitiveText);
    },
  );

  it("does nothing to an unchanged reconciliation", async () => {
    const f = fixture(); expect((await f.apply()).applied).toEqual([]); expect(f.calls).toEqual([]);
  });

  it("runs a canary and five more, then stops at the next stale batch head", async () => {
    const f = fixture();
    for (let i = 0; i < 8; i++) f.deploy(`node${i}.example.test`);
    const check = f.deps.recheck, batches: string[][] = [];
    f.deps.recheck = async (nodes) => {
      if (nodes.length > 1) { batches.push([...nodes]); if (batches.length === 2) f.stale(); }
      return check(nodes);
    };
    const result = await f.apply();
    expect(batches.map((b) => b.length)).toEqual([5, 2]);
    expect(mutations(f).map((w) => w.node)).toEqual(f.ops.slice(0, 6).map((op) => op.key));
    expect(result.applied).toHaveLength(6);
    expect(result.skipped.map((s) => s.op.key)).toEqual(f.ops.slice(6).map((op) => op.key));
  });

  it("updates the servers of one service back to back, whatever their names sort between", async () => {
    const f = fixture();
    f.deploy("a.worker.example.test", before, "shop.example.test");
    f.deploy("b.example.test", before);
    f.deploy("c.example.test", before);
    f.deploy("shop.example.test", before);
    f.deploy("z.worker.example.test", before, "shop.example.test");
    expect((await f.apply()).applied).toHaveLength(5);
    expect(mutations(f).map((w) => w.node)).toEqual(["a.worker.example.test", "shop.example.test", "z.worker.example.test", "b.example.test", "c.example.test"]);
  });

  it.each(["wrong-boot", "wrong-node", "wrong-hash", "stale", "late", "unauthenticated", "head-changed"] as const)(
    "%s proof cannot activate; a confirmed broken first installation is disabled, not removed", async (variant) => {
      const f = fixture(); f.deploy(); const proof = f.deps.heartbeat;
      f.deps.heartbeat = async (query) => {
        const hb = (await proof(query))!;
        if (variant === "head-changed") f.stale();
        if (variant === "wrong-boot") hb.bootId = "wrong";
        if (variant === "wrong-node") hb.node = "other.example.test";
        if (variant === "wrong-hash") hb.configHash = before.configHash;
        if (variant === "stale") hb.at = query.after;
        if (variant === "late") { f.advance(150_001); hb.at = f.deps.now(); }
        if (variant === "unauthenticated") hb.authenticated = false;
        return hb;
      };
      const result = await f.apply();
      expect(result.applied).toEqual([]);
      expect(mutations(f).map((w) => w.operation)).toEqual(["install", "rollback"]);
      expect(notes(result)).toContain("disabled");
      expect(f.calls).not.toContain(`activate:${name}`);
      expect(f.stored.get(name)?.deployed).toBeUndefined();
    },
  );

  it("restores the exact previous pairs across an incomplete service cohort and leaves later hosts pending", async () => {
    const f = fixture(), later = "later.example.test";
    f.deploy(name, before); f.deploy(later, before, name); f.deploy("pending.example.test");
    const proof = f.deps.heartbeat;
    f.deps.heartbeat = (q) => q.node === later && q.ready.version !== before.version ? Promise.resolve(undefined) : proof(q);
    const result = await f.apply();
    expect(result.applied).toEqual([]);
    expect(f.calls.filter((s) => s.startsWith("restore:"))).toEqual([`restore:${name}`, "restore:pending.example.test"]);
    expect(mutations(f).map((w) => [w.node, w.operation])).toEqual([[name, "upgrade"], [later, "upgrade"], [later, "rollback"], [name, "rollback"]]);
    for (const node of [name, later]) {
      expect(f.stored.get(node)?.deployed).toEqual(before);
      expect(f.stored.get(node)?.heartbeat?.bootId).toBe("recovered-boot");
    }
    expect(result.skipped.map((s) => s.op.key)).toEqual(["pending.example.test"]);
  });

  it.each(["not-ready", "timeout"] as const)("checks %s against status and proves a healthy prior pair without a second rollback", async (code) => {
    const f = fixture(); f.deploy(name, before);
    f.remote.run = async (node, op, payload) => op !== "upgrade" ? f.run(node, op, payload) :
      { ok: false, code, ...(code === "not-ready" ? { current: f.current.get(node) } : {}) };
    const result = await f.apply();
    expect(result.applied).toEqual([]);
    expect(f.calls.filter((s) => s.startsWith("status:"))).toHaveLength(2);
    expect(f.calls).toContain(`heartbeat:${name}`);
    expect(f.calls).not.toContain(`rollback:${name}`);
    expect(f.stored.get(name)?.deployed).toEqual(before);
  });

  it("does not disable an ambiguous first install when status cannot confirm its state", async () => {
    const f = fixture(); f.deploy(); let attempted = false;
    f.remote.run = async (node, op, payload) => {
      if (op === "install") { attempted = true; return { ok: false, code: "timeout" }; }
      if (attempted && op === "status") return { ok: false, code: "timeout" };
      return f.run(node, op, payload);
    };
    expect(notes(await f.apply())).toContain("unknown");
    expect(mutations(f)).toEqual([]);
    expect(f.stored.get(name)?.unknown).toBe(true);
  });

  it("does not retry pinned host-key failure or expose adapter error strings", async () => {
    const f = fixture(); f.deploy(name, before);
    f.remote.run = async (node, op, payload) => op === "upgrade" ? { ok: false, code: "host-key" } : f.run(node, op, payload);
    expect(notes(await f.apply())).toContain("host-key"); expect(mutations(f)).toEqual([]);
    expect(f.stored.get(name)?.deployed).toEqual(before);
    const throwing = fixture(); throwing.deploy(); throwing.remote.run = async () => { throw Error("synthetic-secret-shaped-stderr"); };
    expect(JSON.stringify(await throwing.apply())).not.toContain("synthetic-secret-shaped-stderr");
  });

  it("passes authenticated same-boot transition bounds and journals before sending a release", async () => {
    const f = fixture(); f.deploy();
    const activate = f.deps.worker.activate;
    const bounds: Array<{ bootId: string; switchedAt: number }> = [];
    f.deps.worker.activate = async (node, proof) => { bounds.push(proof); await activate(node, proof); };
    const marker = f.deps.now();
    f.remote.run = async (node, op, body) => {
      if (op === "install") expect(f.stored.get(node)?.transition).toMatchObject({ startedAt: marker });
      return f.run(node, op, body);
    };
    expect((await f.apply()).applied).toHaveLength(1);
    expect(bounds).toEqual([{ bootId: "new-boot", switchedAt: marker }]);
    expect(f.stored.get(name)?.transition).toBeUndefined();
  });

  it("keeps every journal until the service inventory can commit atomically", async () => {
    const f = fixture(), other = "other.example.test";
    f.deploy(name, before); f.deploy(other, before, name);
    const save = f.deps.inventory.save;
    // A per-node commit would persist the first candidate before failing on the second.
    f.deps.inventory.save = async (node, entry) => {
      if (node === other && entry.deployed?.version === "1.2.0" && !entry.transition) throw Error("reject second write");
      await save(node, entry);
    };
    f.deps.inventory.commitCohort = async () => "not-committed";
    const restore = f.deps.worker.restore;
    let journalsAtRestore: Array<boolean | undefined> = [];
    f.deps.worker.restore = async (node) => {
      journalsAtRestore = [name, other].map((n) => !!f.stored.get(n)?.transition);
      await restore(node);
    };
    const result = await f.apply();
    expect(journalsAtRestore).toEqual([true, true]);
    expect(result.applied).toEqual([]);
    for (const node of [name, other]) expect(f.stored.get(node)?.deployed).toEqual(before);
  });

  it.each(["lost-after-commit", "unknown-before-commit"] as const)("does not undo a possibly committed cohort after %s", async (variant) => {
    const f = fixture(), other = "other.example.test";
    f.deploy(name, before); f.deploy(other, before, name);
    const commit = f.deps.inventory.commitCohort;
    f.deps.inventory.commitCohort = async (transaction) => {
      if (variant === "lost-after-commit") {
        await commit(transaction);
        throw Error("lost acknowledgement");
      }
      return "unknown";
    };
    const result = await f.apply();
    expect(notes(result)).toContain("cohort commit is unknown");
    expect(result.applied).toEqual([]);
    expect(result.failed.map((failure) => failure.op.key)).toEqual([name, other]);
    expect(f.rollouts.get(name)?.state).toBe("activated");
    expect(mutations(f).map((w) => w.operation)).toEqual(["upgrade", "upgrade"]);
    for (const node of [name, other]) expect(!!f.stored.get(node)?.transition).toBe(variant === "unknown-before-commit");
  });

  // A live-to-shadow switch: the Worker closes out the live writer's incidents while the deployer waits.
  it("commits a cohort whose Worker activation waited out a live close-out", async () => {
    const f = fixture(); const { op } = f.deploy();
    const activate = f.deps.worker.activate;
    f.deps.worker.activate = async (node, proof) => { f.advance(CLOSE_OUT_WAIT_MS); await activate(node, proof); };
    const result = await f.apply();
    expect(result.failed).toEqual([]);
    expect(result.applied).toEqual([op]);
    expect(f.calls.filter((c) => c.startsWith("restore:"))).toEqual([]);
  });

  it("holds the cohort, restoring nothing, when the close-out wait runs out", async () => {
    const f = fixture(); f.deploy();
    f.deps.worker.activate = async () => {
      f.advance(CLOSE_OUT_WAIT_MS);
      f.rollouts.get(name)!.state = "activation-pending";
      throw Object.assign(new Error("still closing out"), { code: "activation-pending" });
    };
    const result = await f.apply();
    expect(result.applied).toEqual([]);
    expect(notes(result)).toContain("activation is pending");
    expect(f.calls.filter((c) => c.startsWith("restore:"))).toEqual([]);
    expect(mutations(f).map((w) => w.operation)).toEqual(["install"]); // No host rollback or removal either.
    expect(f.stored.get(name)).toMatchObject({ transition: { generation: 2 } });
  });

  it.each(["state", "error"] as const)("keeps the whole cohort journal on a lost activation reply reported by %s", async (channel) => {
    const f = fixture(), sibling = "sibling.example.test", later = "later.example.test";
    f.deploy(name, before); f.deploy(sibling, before, name); f.deploy(later);
    const activate = f.deps.worker.activate;
    f.deps.worker.activate = async (node, proof) => {
      if (node !== sibling) { await activate(node, proof); return; }
      if (channel === "state") Object.assign(f.rollouts.get(name)!, { state: "activation-pending" });
      else throw Object.assign(new Error("lost activation reply"), { code: "activation-pending" });
    };
    const result = await f.apply();
    expect(notes(result)).toContain("activation is pending");
    expect(result.applied).toEqual([]);
    expect(result.failed.map((failure) => failure.op.key)).toEqual([name, sibling]);
    expect(result.skipped.map((skip) => skip.op.key)).toEqual([later]);
    expect(mutations(f).map((w) => w.operation)).toEqual(["upgrade", "upgrade"]);
    expect(f.calls).not.toContain(`restore:${name}`);
    for (const node of [name, sibling]) {
      expect(f.stored.get(node)).toMatchObject({ deployed: before, transition: { generation: 2 } });
      f.trusted.inventory.set(node, f.stored.get(node)!);
    }
    const calls = [...f.calls];
    expect(notes(await f.apply())).toContain("recovery is unresolved");
    expect(f.calls).toEqual(calls);
  });

  it("checks that the approved head stayed current through activation before committing the service", async () => {
    const f = fixture(); f.deploy();
    const activate = f.deps.worker.activate;
    f.deps.worker.activate = async (node, proof) => { await activate(node, proof); f.stale(); };
    expect(notes(await f.apply())).toContain("another pull request was merged while this apply ran");
    expect(f.rollouts.get(name)?.state).toBe("restored");
    expect(mutations(f).map((w) => w.operation)).toEqual(["install", "rollback"]);
  });

  it("can reconcile again only after the trusted inventory resolves an unknown prior transition", async () => {
    const f = fixture(); f.deploy(name, before);
    const known = f.trusted.inventory.get(name)!;
    f.trusted.inventory.set(name, { ...known, unknown: true, transition: { generation: 2, candidate: before, startedAt: f.deps.now() } });
    expect(notes(await f.apply())).toContain("recovery is unresolved");
    expect(f.calls).toEqual([]);
    f.trusted.inventory.set(name, known);
    expect((await f.apply()).applied).toHaveLength(1);
  });

  it("marks recovery unknown if the restored binary and config do not prove a fresh heartbeat", async () => {
    const f = fixture(); f.deploy(name, before); f.deps.heartbeat = async () => undefined;
    const result = await f.apply();
    expect(notes(result)).toContain("recovery unknown");
    expect(f.stored.get(name)).toMatchObject({ unknown: true, transition: { candidate: { version: "1.2.0" } } });
    expect(f.stored.get(name)?.deployed).toBeUndefined();
    expect(mutations(f).map((w) => w.operation)).toEqual(["upgrade", "rollback"]);
  });

  it("leaves a canary with an unreachable SSH route pending without touching later hosts", async () => {
    const f = fixture(); f.deploy(); f.deploy("later.example.test");
    f.remote.run = async (node, op, body) => {
      if (node === name && op === "status") return { ok: false, code: "timeout" };
      return f.run(node, op, body);
    };
    const result = await f.apply();
    expect(result.skipped.map((s) => s.op.key)).toEqual(["later.example.test"]);
    expect(result.failed).toMatchObject([{ op: { key: name }, error: expect.stringContaining("pending: SSH readiness") }]);
    expect(mutations(f)).toEqual([]);
  });

  it("does not switch a now-frozen candidate after its baseline was read", async () => {
    const f = fixture(); f.deploy();
    f.remote.run = async (node, op, body) => {
      if (op === "status") f.frozen.add(node);
      return f.run(node, op, body);
    };
    expect(notes(await f.apply())).toContain("frozen");
    expect(mutations(f)).toEqual([]);
    expect(f.stored.get(name)?.transition).toBeUndefined();
  });

  it("does not disable a first install when neither activation nor Worker restore is confirmed", async () => {
    const f = fixture(); f.deploy();
    f.deps.worker.activate = async () => {};
    f.deps.worker.restore = async () => { throw Error("synthetic-secret-shaped-stderr"); };
    const result = await f.apply();
    expect(result.failed).toHaveLength(1);
    expect(notes(result)).toContain("Worker service restore could not be verified");
    expect(notes(result)).toContain("the service cohort did not activate");
    expect(mutations(f).map((w) => w.operation)).toEqual(["install"]);
    expect(f.stored.get(name)).toMatchObject({ transition: { generation: 2 } });
  });

  it.each(["refused", "unavailable", "no confirmation"] as const)("leaves all switched hosts and journals untouched when Worker restoration is %s", async (outcome) => {
    const f = fixture(), sibling = "sibling.example.test", later = "later.example.test";
    f.deploy(name, before); f.deploy(sibling, before, name); f.deploy(later);
    f.deps.inventory.commitCohort = async () => "not-committed";
    const restore = f.deps.worker.restore;
    let journals: Array<ApplyEnrollment | undefined> = [];
    f.deps.worker.restore = async (node) => {
      if (node !== name) return restore(node);
      journals = structuredClone([f.stored.get(name), f.stored.get(sibling)]);
      if (outcome === "refused") throw Object.assign(new Error("rotation restore refused"), { code: "restore-refused" });
      if (outcome === "unavailable") throw Error("synthetic-secret-shaped-stderr");
      // An acknowledged request alone is not confirmation that the old verifier is serving.
    };
    const result = await f.apply();
    expect(result.applied).toEqual([]);
    expect(result.failed.map((failure) => failure.op.key)).toEqual([name, sibling]);
    expect(result.skipped.map((skip) => skip.op.key)).toEqual([later]);
    expect(result.failed.every((failure) => failure.error.includes("Worker service restore could not be verified"))).toBe(true);
    expect(notes(result)).toContain("atomic cohort commit was rejected");
    expect(notes(result)).not.toContain("synthetic-secret-shaped-stderr");
    expect(f.rollouts.get(name)?.state).toBe("activated");
    expect(f.writes.map(({ node, operation }) => [node, operation])).toEqual([
      [name, "status"], [name, "upgrade"], [sibling, "status"], [sibling, "upgrade"],
    ]);
    expect([f.stored.get(name), f.stored.get(sibling)]).toEqual(journals);
    expect(journals.every((entry) => entry?.transition?.generation === 2)).toBe(true);
    for (const node of [name, sibling]) expect(f.current.get(node)?.version).toBe("1.2.0");
  });

  it("restores rather than committing if the Worker leaves a proved cohort prepared", async () => {
    const f = fixture(); f.deploy(); f.deps.worker.activate = async () => {};
    expect((await f.apply()).applied).toEqual([]);
    expect(mutations(f).map((w) => w.operation)).toEqual(["install", "rollback"]);
  });
});

describe("approved agent cleanup", () => {
  it("quiesces, removes, revokes node credentials and scoped access, then clears inventory", async () => {
    const f = fixture(); f.remove();
    expect((await f.apply()).applied).toHaveLength(1);
    expect(f.calls).toEqual([`quiesce:${name}`, `remove:${name}`, `revoke-node:${name}`, `revoke:${name}`, `clear:${name}`]);
    expect(f.stored.has(name)).toBe(false);
  });

  it.each([false, true])("preserves a newly added independent grant (scoped detach uncertain: %s)", async (uncertain) => {
    const f = fixture(); f.remove();
    f.remote.run = (node, op, payload) => {
      if (op === "remove") f.access.set(node, { derived: true, independent: true, revision: "2" });
      return f.run(node, op, payload);
    };
    if (uncertain) f.deps.cleanup.reconcileDerived = async () => { throw Error("cannot prove scope"); };
    expect((await f.apply()).applied).toHaveLength(uncertain ? 0 : 1);
    expect(f.access.get(name)?.independent).toBe(true);
    expect(f.calls.includes(`detach:${name}`)).toBe(!uncertain);
    expect(f.calls).not.toContain(`revoke:${name}`);
    expect(f.stored.has(name)).toBe(uncertain);
  });

  it.each(["denied", "revoked", "missing", "no-grant"] as const)("honors %s access rechecked immediately before remove", async (block) => {
    const f = fixture(); f.remove(); f.deps.cleanup.quiesce = async () => {
      if (block === "missing") f.access.delete(name);
      else f.access.set(name, { derived: block !== "no-grant", independent: false, revision: "2",
        ...(block === "revoked" || block === "denied" ? { block } : {}) });
    };
    expect(notes(await f.apply())).toContain(block === "revoked" ? "manual" : "pending");
    expect(f.writes).toEqual([]);
    expect(f.stored.get(name)).toMatchObject({ tombstone: true, cleanup: "quiesced" });
  });

  describe("removal that keeps recordings (revoke, keep data)", () => {
    const retention = { ok: false, code: "failed", retention: "pending-manual" } as const;
    const marker = { managed: true, service: name, credentialGeneration: 2, tombstone: true, cleanup: "retained", retained: true } as const;

    it("revokes credentials and the derived grant after proven removal, keeps a durable marker and asks for manual deletion", async () => {
      const f = fixture(); f.remove();
      f.remote.run = async (node, operation, payload) => operation === "remove" ? (f.calls.push(`remove:${node}`), retention) : f.run(node, operation, payload);
      const result = await f.apply();
      expect(result.applied).toMatchObject([{ key: name, action: "delete" }]);
      expect(result.failed).toEqual([]);
      expect(notes(result)).toMatch(/recordings.*by hand/);
      expect(f.calls).toEqual([`quiesce:${name}`, `remove:${name}`, `revoke-node:${name}`, `revoke:${name}`]);
      // Never cleared: the marker is the only record that recordings remain on the node.
      expect(f.stored.get(name)).toEqual({ managed: true, service: name, credentialGeneration: 1, tombstone: true, cleanup: "retained", retained: true });
      expect(f.access.get(name)?.derived).toBe(false);
    });

    it("resumes an interrupted retained-data cleanup without repeating SSH", async () => {
      const f = fixture(); f.remove();
      f.remote.run = async (node, operation, payload) => operation === "remove" ? (f.calls.push(`remove:${node}`), retention) : f.run(node, operation, payload);
      const revoke = f.deps.cleanup.revokeNode;
      f.deps.cleanup.revokeNode = async () => { throw Error("synthetic revoke failure"); };
      expect((await f.apply()).applied).toEqual([]);
      expect(f.stored.get(name)).toMatchObject({ cleanup: "removed", retained: true, tombstone: true });
      f.trusted.inventory.set(name, f.stored.get(name)!); f.ops[0]!.before = { service: name };
      f.deps.cleanup.revokeNode = revoke;
      expect((await f.apply()).applied).toHaveLength(1);
      expect(f.calls.filter((c) => c === `remove:${name}`)).toHaveLength(1);
      expect(f.stored.get(name)).toMatchObject({ cleanup: "retained", retained: true });
      expect(f.calls).not.toContain(`clear:${name}`);
    });

    it("installs over retained data when monitoring is re-enabled, dropping the marker only on commit", async () => {
      const f = fixture();
      f.trusted.inventory.set(name, { ...marker }); f.stored.set(name, { ...marker });
      const { op } = f.deploy();
      f.remote.run = async (node, operation, payload) => operation === "status" && !f.current.has(node)
        ? (f.calls.push(`status:${node}`), retention) : f.run(node, operation, payload);
      const result = await f.apply();
      expect(result.failed).toEqual([]);
      expect(result.applied).toEqual([op]);
      expect(f.calls.filter((c) => c.startsWith("install:"))).toEqual([`install:${name}`]);
      expect(f.stored.get(name)).toMatchObject({ managed: true, deployed: { version: "1.2.0" } });
      for (const field of ["retained", "tombstone", "cleanup"]) expect(f.stored.get(name)).not.toHaveProperty(field);
    });

    it("forgets a gone droplet's marker with no SSH, revocation or installer access", async () => {
      const f = fixture();
      f.trusted.inventory.set(name, { ...marker }); f.stored.set(name, { ...marker });
      f.trusted.forget.add(name);
      const result = await f.apply();
      expect(result.failed).toEqual([]);
      expect(notes(result)).toMatch(/instance is gone or replaced; a snapshot/);
      expect(f.calls).toEqual([`forget:${name}`]);
      expect(f.writes).toEqual([]);
      expect(f.stored.has(name)).toBe(false);
    });

    it("forgets a replaced droplet's marker before installing the replacement fresh", async () => {
      const f = fixture();
      f.trusted.inventory.set(name, { ...marker }); f.stored.set(name, { ...marker });
      f.trusted.forget.add(name);
      const { op } = f.deploy();
      const result = await f.apply();
      expect(result.failed).toEqual([]);
      expect(result.applied).toEqual([op]);
      expect(f.calls.slice(0, 2)).toEqual([`forget:${name}`, `status:${name}`]);
      expect(f.stored.get(name)).toMatchObject({ managed: true, deployed: { version: "1.2.0" } });
      for (const field of ["retained", "tombstone", "cleanup"]) expect(f.stored.get(name)).not.toHaveProperty(field);
    });

    it("forgets a replaced droplet's marker before installing the replacement fresh in another service", async () => {
      const f = fixture();
      const other = { ...marker, service: "old-root.example.test" };
      f.trusted.inventory.set(name, other); f.stored.set(name, other);
      f.trusted.forget.add(name);
      const { op } = f.deploy();
      const result = await f.apply();
      expect(result.failed).toEqual([]);
      expect(result.applied).toEqual([op]);
      expect(f.calls.slice(0, 2)).toEqual([`forget:${name}`, `status:${name}`]);
      expect(f.stored.get(name)).toMatchObject({ managed: true, service: name, deployed: { version: "1.2.0" } });
    });

    it("through the real journal: a replaced droplet's marker is forgotten and the replacement commits bound to its own ID", async () => {
      let data = new Map<string, unknown>();
      const storage: RolloutStorage = { async transaction(body) {
        const working = new Map(data);
        const result = await body({ get: async (k) => structuredClone(working.get(k)), put: async (k, v) => { working.set(k, structuredClone(v)); } });
        data = working;
        return result;
      } };
      const roster = (id: number) => [{ service: name, storage, nodes: [name], instanceIds: new Map([[name, id]]) }];
      const original = await openRolloutJournal(sha, roster(101));
      const entry = { managed: true, service: name, credentialGeneration: 2 };
      await original.inventory.save(name, { ...entry, transition: { generation: 1, candidate: before, startedAt: 1 } });
      await original.inventory.save(name, entry);
      for (const cleanup of [undefined, "quiescing", "quiesced"] as const) await original.inventory.save(name, { ...entry, tombstone: true, ...(cleanup ? { cleanup } : {}) });
      for (const cleanup of ["removed", "node-revoked", "retained"] as const) await original.inventory.save(name, { ...entry, tombstone: true, cleanup, retained: true });

      const session = await openRolloutJournal(sha, roster(103)); // Today's roster: the replacement instance.
      const f = fixture();
      f.trusted.inventory.set(name, session.observed.get(name)!);
      f.trusted.forget.add(name);
      const { op } = f.deploy();
      f.deps.inventory = session.inventory;
      const activate = f.deps.worker.activate;
      f.deps.worker.activate = async (node, proof) => {
        await session.journal.begin({ service: name, generation: 2, hash: "e".repeat(64), previous: null, previousHash: null, approvedSha: sha });
        await activate(node, proof);
      };
      const result = await f.apply();
      expect(result.failed).toEqual([]);
      expect(result.applied).toEqual([op]);
      const reopened = await openRolloutJournal(sha, roster(103));
      expect(reopened.instanceIds).toEqual(new Map([[name, 103]]));
      expect(reopened.observed.get(name)).toMatchObject({ deployed: { version: "1.2.0" } });
      expect(reopened.observed.get(name)).not.toHaveProperty("retained");
    });

    it.each(["unfinished", "removal", "frozen", "unsupported"] as const)("refuses to forget a marker that is %s", async (why) => {
      const f = fixture();
      const entry = why === "unfinished" ? { ...marker, cleanup: "node-revoked" as const } : { ...marker };
      f.trusted.inventory.set(name, entry); f.stored.set(name, entry);
      f.trusted.forget.add(name);
      if (why === "removal") f.trusted.changes.set(name, { kind: "remove", held: true });
      if (why === "frozen") f.frozen.add(name);
      if (why === "unsupported") delete f.deps.inventory.forget;
      const result = await f.apply();
      expect(result.failed).not.toEqual([]);
      expect(f.calls).toEqual([]);
      expect(f.stored.get(name)).toEqual(entry);
    });

    it("keeps the marker when an install over retained data fails before any switch", async () => {
      const f = fixture();
      f.trusted.inventory.set(name, { ...marker }); f.stored.set(name, { ...marker });
      f.deploy();
      f.remote.run = async (node, operation) => {
        f.calls.push(`${operation}:${node}`);
        return operation === "install" ? { ok: false, code: "unverified" } : retention;
      };
      expect((await f.apply()).applied).toEqual([]);
      expect(f.stored.get(name)).toEqual({ managed: true, service: name, credentialGeneration: 2, retained: true });
    });

    it("still refuses a retention-pending baseline without the marker", async () => {
      const f = fixture(); f.deploy();
      f.remote.run = async (node, operation, payload) => operation === "status" ? retention : f.run(node, operation, payload);
      expect(notes(await f.apply())).toContain("remote baseline does not match");
      expect(mutations(f)).toEqual([]);
    });
  });

  describe("an install after a person's service reset (the reinstall marker)", () => {
    const reset = { managed: true as const, service: name, credentialGeneration: 2, reinstall: true };
    const other = { version: "1.0.0", configHash: "9".repeat(64), bootId: "boot-old", active: true };
    it.each([
      ["an agent of another pair, ready", { ok: true, current: other } as RemoteStatus],
      ["an agent that is not ready", { ok: false, code: "not-ready", current: { ...other, active: false } } as RemoteStatus],
      ["no agent", { ok: true } as RemoteStatus],
    ])("installs over %s and drops the marker on commit", async (_name, baseline) => {
      const f = fixture();
      f.trusted.inventory.set(name, { ...reset }); f.stored.set(name, { ...reset });
      f.deploy();
      let first = true;
      f.remote.run = async (node, operation, payload) => {
        if (operation === "status" && first) { first = false; f.calls.push(`status:${node}`); return baseline; }
        return f.run(node, operation, payload);
      };
      const result = await f.apply();
      expect(result.failed).toEqual([]);
      expect(f.stored.get(name)).not.toHaveProperty("reinstall");
      expect(f.stored.get(name)).toMatchObject({ credentialGeneration: 2, deployed: expect.any(Object) });
    });
    it.each(["not-owned", "unverified", "failed", "host-key"] as const)("still refuses a %s baseline", async (code) => {
      const f = fixture();
      f.trusted.inventory.set(name, { ...reset }); f.stored.set(name, { ...reset });
      f.deploy();
      f.remote.run = async (node, operation, payload) => operation === "status" ? { ok: false, code } : f.run(node, operation, payload);
      expect(notes(await f.apply())).toContain("remote baseline does not match");
      expect(f.stored.get(name)).toEqual(reset);
    });
  });

  it("keeps the grant and durable quiesce checkpoint when remote removal fails", async () => {
    const f = fixture(); f.remove(); f.remote.run = async () => ({ ok: false, code: "not-owned" });
    expect(notes(await f.apply())).toContain("not-owned");
    expect(f.calls).toEqual([`quiesce:${name}`]);
    expect(f.stored.get(name)).toMatchObject({ tombstone: true, cleanup: "quiesced" });
    expect(f.access.get(name)?.derived).toBe(true);
  });

  it("completes a removal past the SSH remove over an emergency revocation: no person is needed after the agent is gone", async () => {
    const f = fixture(); f.remove();
    const revoke = f.deps.cleanup.revokeNode;
    let grantWrites = 0;
    const reconcile = f.deps.cleanup.reconcileDerived;
    f.deps.cleanup.reconcileDerived = async (...args) => { grantWrites++; await reconcile(...args); };
    f.deps.cleanup.revokeNode = async (node, entry) => {
      await revoke(node, entry);
      f.access.set(node, { derived: false, independent: false, block: "revoked", revision: "2" });
    };
    const result = await f.apply();
    expect(result.failed).toEqual([]);
    expect(result.applied).toHaveLength(1);
    expect(grantWrites).toBe(0);
    expect(f.calls.filter((s) => s === `remove:${name}`)).toHaveLength(1);
  });

  it.each(["missing fresh read", "revoke error"] as const)("keeps a removed tombstone after %s and resumes without repeating SSH", async (variant) => {
    const f = fixture(); f.remove(); const reconcile = f.deps.cleanup.reconcileDerived;
    f.deps.cleanup.reconcileDerived = async (...args) => {
      if (variant === "revoke error") throw Error("synthetic-secret-shaped-stderr");
      await reconcile(...args);
    };
    const revoke = f.deps.cleanup.revokeNode;
    f.deps.cleanup.revokeNode = async (node, entry) => {
      await revoke(node, entry);
      if (variant === "missing fresh read") f.access.delete(node);
    };
    expect(notes(await f.apply())).toContain("pending");
    expect(f.stored.get(name)).toMatchObject({ tombstone: true, cleanup: "node-revoked" });
    f.trusted.inventory.set(name, f.stored.get(name)!); f.ops[0]!.before = { service: name };
    f.access.set(name, { derived: true, independent: false, revision: "3" });
    f.deps.cleanup.reconcileDerived = reconcile; f.deps.cleanup.revokeNode = revoke;
    expect((await f.apply()).applied).toHaveLength(1);
    expect(f.calls.filter((s) => s === `remove:${name}`)).toHaveLength(1);
    expect(f.calls.filter((s) => s === `revoke-node:${name}`)).toHaveLength(1);
  });

  it.each(["quiesce acknowledgement", "post-quiesce checkpoint"] as const)("holds a same-config re-opt-in after losing %s", async (loss) => {
    const f = fixture(); f.remove();
    let workerQuiesced = false;
    const save = f.deps.inventory.save;
    f.deps.inventory.save = async (node, entry) => {
      if (loss === "post-quiesce checkpoint" && entry.cleanup === "quiesced") throw Error("checkpoint not saved");
      await save(node, entry);
    };
    f.deps.cleanup.quiesce = async () => {
      workerQuiesced = true;
      if (loss === "quiesce acknowledgement") throw Error("response lost");
    };
    expect((await f.apply()).applied).toEqual([]);
    expect(workerQuiesced).toBe(true);
    const during = f.stored.get(name)!;
    f.trusted.inventory.set(name, during);
    f.trusted.changes.clear(); f.trusted.wanted.add(name); f.ops.length = 0;
    const result = await f.apply();
    expect(notes(result)).toContain("needs service reconciliation");
    expect(f.stored.get(name)).toMatchObject({ unknown: true });
    expect(f.stored.get(name)?.tombstone).toBeUndefined();
    expect(during.cleanup).toBe("quiescing");
    expect(mutations(f)).toEqual([]);
  });

  describe.each([undefined, "quiescing", "quiesced"] as const)("re-enrollment from cleanup %s", (cleanup) => {
    it.each([
      ["missing", "fresh installer access unavailable"],
      ["no grant", "fresh installer access unavailable"],
      ["denied", "fresh installer access unavailable"],
      ["revoked", "explicitly revoked"],
      ["frozen", "node is frozen"],
    ] as const)("preserves the tombstone and recovery evidence on a fresh %s guard", async (guard, why) => {
      const f = fixture(); f.remove(name, true);
      const prior: ApplyEnrollment = { ...f.trusted.inventory.get(name)!, tombstone: true, cleanup,
        unknown: true, transition: { generation: 2, candidate: before, startedAt: f.deps.now() } };
      f.trusted.inventory.set(name, prior); f.stored.set(name, structuredClone(prior));
      f.trusted.wanted.add(name); f.trusted.changes.clear(); f.ops.length = 0;
      const recheck = f.deps.recheck;
      f.deps.recheck = async (nodes) => {
        const snapshot = await recheck(nodes);
        if (!nodes.includes(name)) return snapshot;
        const access = new Map(snapshot.access);
        const frozen = new Set(snapshot.frozen);
        if (guard === "missing") access.delete(name);
        if (guard === "no grant") access.set(name, { derived: false, independent: false, revision: "2" });
        if (guard === "denied" || guard === "revoked") access.set(name, { ...access.get(name)!, block: guard });
        if (guard === "frozen") frozen.add(name);
        return { ...snapshot, access, frozen };
      };
      const result = await f.apply();
      expect(f.stored.get(name)).toStrictEqual(prior);
      expect(result.applied).toEqual([]);
      expect(result.failed).toMatchObject([{ op: { key: name, action: "report" }, error: expect.stringContaining(why) }]);
      expect(f.calls).toEqual([]);
    });
  });

  it("stops before any other writes or Worker compensation when the cancellation guard cannot be read", async () => {
    const f = fixture(), later = "later.example.test";
    f.remove(name, true);
    const prior = { ...f.trusted.inventory.get(name)!, tombstone: true };
    f.trusted.inventory.set(name, prior); f.stored.set(name, structuredClone(prior));
    f.trusted.wanted.add(name); f.trusted.changes.clear(); f.ops.length = 0;
    f.deploy(later);
    const recheck = f.deps.recheck;
    f.deps.recheck = (nodes) => {
      if (nodes.includes(name)) throw Error("synthetic-secret-shaped-stderr");
      return recheck(nodes);
    };
    const result = await f.apply();
    expect(f.stored.get(name)).toEqual(prior);
    expect(f.stored.has(later)).toBe(false);
    expect(f.calls).toEqual([]);
    expect(f.rollouts.get(later)?.state).toBe("prepared");
    expect(result.failed).toMatchObject([{ op: { key: name }, error: expect.stringContaining("tombstone cancellation") }]);
    expect(result.skipped.map(({ op }) => op.key)).toEqual([later]);
    expect(notes(result)).not.toContain("synthetic-secret-shaped-stderr");
  });

  it.each(["held without ops", "runnable"] as const)("records an unrelated %s opt-out before a re-enrollment refusal", async (mode) => {
    const f = fixture(), retiring = "retiring.example.test", later = "later.example.test";
    f.remove(name, true);
    const prior = { ...f.trusted.inventory.get(name)!, tombstone: true };
    f.trusted.inventory.set(name, prior); f.stored.set(name, structuredClone(prior));
    f.trusted.wanted.add(name); f.trusted.changes.clear(); f.ops.length = 0;
    f.remove(retiring, mode === "held without ops");
    const optOut = structuredClone(f.stored.get(retiring)!);
    if (mode === "held without ops") f.ops.length = 0;
    else f.deploy(later);
    const recheck = f.deps.recheck;
    f.deps.recheck = async (nodes) => {
      const snapshot = await recheck(nodes);
      if (!nodes.includes(name)) return snapshot;
      const access = new Map(snapshot.access);
      access.set(name, { derived: false, independent: false, revision: "2", block: "denied" });
      return { ...snapshot, access };
    };
    const result = await f.apply();
    expect(f.stored.get(retiring)).toStrictEqual({ ...optOut, tombstone: true });
    expect(f.stored.get(name)).toStrictEqual(prior);
    expect(result.failed).toMatchObject([{ op: { key: name }, error: expect.stringContaining("fresh installer access unavailable") }]);
    expect(result.applied).toEqual([]);
    expect(result.skipped.map(({ op }) => op.key)).toEqual(mode === "runnable" ? [retiring, later] : []);
    expect(f.calls).toEqual([]);
    expect(f.writes).toEqual([]);
    if (mode === "runnable") expect(f.rollouts.get(later)?.state).toBe("prepared");
  });

  it("cancels teardown on re-opt-in without treating unresolved recovery as healthy", async () => {
    const f = fixture(); f.remove(name, true);
    const prior = f.trusted.inventory.get(name)!;
    f.trusted.inventory.set(name, { ...prior, tombstone: true, unknown: true });
    f.trusted.wanted.add(name); f.trusted.changes.clear(); f.ops.length = 0;
    await f.apply();
    expect(f.stored.get(name)?.tombstone).toBeUndefined();
    expect(f.stored.get(name)?.unknown).toBe(true);
    expect(f.calls).toEqual([]);
  });

  it("records only trusted held removals, and clears a tombstone when wanted again", async () => {
    const f = fixture(); f.remove(name, true);
    f.ops.push({ ...f.ops[0]!, key: "forged.example.test", before: { tombstone: true } });
    expect((await f.apply()).applied).toEqual([]); expect(f.writes).toEqual([]);
    expect(f.stored.get(name)?.tombstone).toBe(true); expect(f.stored.has("forged.example.test")).toBe(false);
    f.trusted.inventory.set(name, f.stored.get(name)!); f.trusted.wanted.add(name);
    f.trusted.changes.clear(); f.ops.length = 0;
    await f.apply(); expect(f.stored.get(name)?.tombstone).toBeUndefined();
  });
});
