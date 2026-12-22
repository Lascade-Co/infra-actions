import { describe, expect, it } from "vitest";
import type { PlanOp } from "../../src/core/plan.js";
import { AGENT_GUARD_REASON, planAgents, type AgentAccess, type AgentObserved } from "../../src/monitoring/plan.js";
import { previewMonitoring } from "../../src/monitoring/preview.js";
import { MAX_CLOCK_SKEW_MS } from "../../src/monitoring/worker-contract.js";
import { access, config, desiredOf, enrolled, expected, fixture, now, old, shop, tokenId, workerName } from "./fake-transport.js";

const agentOps = (ops: PlanOp[]) => ops.filter((op) => op.kind === "agent-installation");
const held = (op: PlanOp | undefined) => [op?.action, op?.heldAction];

describe("planAgents", () => {
  it("plans nothing for a legacy checkout, with or without a configured inventory", () => {
    const head = config();
    for (const { file } of head.droplets) delete file.monitoring;
    const desired = desiredOf(head);
    for (const observed of [{ at: now, access: new Map() }, { at: now, review: [], inventory: new Map(), access: new Map() }] satisfies AgentObserved[]) {
      expect(planAgents(desired, observed)).toEqual({ module: "monitoring", ops: [], unchanged: 0, diagnostics: [] });
    }
  });

  it("holds a reviewed first install behind the fail-closed guard and shows the derived grant, not credentials", () => {
    const { desired, observed } = fixture();
    const plan = planAgents(desired, observed);
    expect(plan.diagnostics).toEqual([]);
    const [install, worker] = plan.ops;
    expect(install).toMatchObject({
      provider: "monitoring", module: "monitoring", kind: "agent-installation", key: shop, droplet: shop,
      action: "report", heldAction: "create", before: null,
      after: { service: shop, version: "1.2.3", configHash: expected.configHash, step: "install", grant: true },
    });
    expect(install!.reason).toMatch(/^held: .*MONITORING_AGENTS_ENABLED.*would install agent 1\.2\.3/);
    // With the transport in this build, the guard names its one cause: the switch (the runbook quotes it).
    expect(install!.reason.startsWith(AGENT_GUARD_REASON)).toBe(true);
    expect(AGENT_GUARD_REASON).toBe('held: rollout guard closed: MONITORING_AGENTS_ENABLED is not "true"');
    expect(worker).toMatchObject({ kind: "monitoring-worker", key: shop, action: "report", heldAction: "update", after: { nodes: [shop], steps: ["prepare", "activate"] } });
    expect(plan.ops.every((op) => op.action === "report" && !op.appliesWhenFrozen && !op.sshAccess && !op.ids && !op.pending)).toBe(true);
    const text = JSON.stringify(plan);
    for (const secret of [tokenId, "dev@example.com", "admin@example.com", "prior-boot", "credential", "c".repeat(64)]) expect(text).not.toContain(secret);
  });

  it("is a stable no-op for a healthy matching agent, and reports a stale one without reinstalling it", () => {
    const { desired, observed } = fixture(1, expected);
    expect(planAgents(desired, observed)).toMatchObject({ ops: [], unchanged: 1 });
    const stale = (change: (e: ReturnType<typeof enrolled>) => void) => {
      const e = enrolled();
      change(e);
      observed.inventory.set(shop, e);
      const ops = planAgents(desired, observed).ops;
      expect(ops).toHaveLength(1);
      expect(held(ops[0])).toEqual(["report", undefined]);
      expect(ops[0]!.reason).toMatch(/^stale: /);
      return ops[0]!;
    };
    stale((e) => { e.heartbeat!.at = now - 10 * 60_000; });
    stale((e) => { e.heartbeat!.bootId = "other-boot"; });
    stale((e) => { e.heartbeat!.authenticated = false; });
    stale((e) => { e.ready!.active = false; });
    // Absence of a heartbeat is not evidence of uninstall: no delete, no reinstall.
    expect(stale((e) => { delete e.heartbeat; }).reason).not.toMatch(/remove|install/);
  });

  it.each([[30_000, 1], [MAX_CLOCK_SKEW_MS, 1], [MAX_CLOCK_SKEW_MS + 1, 0]])(
    "accepts a heartbeat from a node clock %i ms ahead only within the skew allowance (unchanged: %i)", (ahead, unchanged) => {
      const { desired, observed } = fixture(1, expected);
      const e = enrolled();
      e.heartbeat!.at = now + ahead;
      observed.inventory.set(shop, e);
      expect(planAgents(desired, observed)).toMatchObject({ unchanged, ops: unchanged ? [] : [expect.objectContaining({ reason: expect.stringMatching(/^stale: /) })] });
    });

  it("plans an upgrade and a config-only reload from the deployed identity", () => {
    const upgrade = fixture(1, old);
    expect(planAgents(upgrade.desired, upgrade.observed).ops[0]).toMatchObject({
      heldAction: "update", before: { version: "1.2.2", configHash: old.configHash }, after: { step: "upgrade", grant: false, configHash: expected.configHash },
    });
    const reload = fixture(1, { version: "1.2.3", configHash: old.configHash });
    expect(planAgents(reload.desired, reload.observed).ops[0]).toMatchObject({ heldAction: "update", after: { step: "config", version: "1.2.3" } });
  });

  it("hashes each node's resolved settings with its own credential generation", () => {
    const { desired, observed } = fixture(2, old);
    const rotated = enrolled(old);
    rotated.credentialGeneration = 1;
    observed.inventory.set(shop, rotated);
    const hashes = agentOps(planAgents(desired, observed).ops).map((op) => (op.after as { configHash: string }).configHash);
    expect(hashes[0]).not.toBe(expected.configHash);
    expect(hashes[1]).not.toBe(hashes[0]);
    observed.inventory.set(shop, enrolled(old));
    expect((planAgents(desired, observed).ops[0]!.after as { configHash: string }).configHash).toBe(expected.configHash);
  });

  it("blocks frozen, denied, emergency-revoked and unowned nodes without a held action", () => {
    const blocked = (setup: (f: ReturnType<typeof fixture>) => void, reason: RegExp) => {
      const f = fixture(1, old);
      setup(f);
      const ops = planAgents(f.desired, f.observed).ops;
      expect(ops.map(held)).toEqual([["report", undefined]]);
      expect(ops[0]!.reason).toMatch(reason);
    };
    blocked((f) => { f.desired.droplets[0]!.frozen = true; }, /^frozen droplet, would upgrade agent/);
    blocked((f) => f.observed.access.set(shop, access.denied), /installer access denied/);
    blocked((f) => f.observed.access.set(shop, { ...access.both, block: "revoked" }), /emergency revocation.*not recreated.*uninstall the agent by hand/);
    blocked((f) => f.observed.access.delete(shop), /installer access unknown/);
    blocked((f) => { f.observed.inventory.get(shop)!.managed = false; }, /did not install.*ambiguous/);
    // A rollback whose recovery was never verified: the deployed pair is unknown, not "previous".
    blocked((f) => { Object.assign(f.observed.inventory.get(shop)!, { unknown: true }); }, /agent state unknown after an unverified rollback/);
  });

  it("needs no derived grant where an independent grant already opens the route", () => {
    const f = fixture();
    f.observed.access.set(shop, access.independent);
    expect(planAgents(f.desired, f.observed).ops[0]).toMatchObject({ heldAction: "create", after: { grant: false } });
  });

  it("names observe mode among the hold reasons", () => {
    const { desired, observed } = fixture(1, undefined, { observe: true });
    expect(planAgents(desired, observed).ops[0]!.reason).toMatch(/^held: .*oneuptime\.mode observe/);
  });

  it("holds changes without a reviewed base, but still retries a reviewed cleanup tombstone", () => {
    const { desired, observed } = fixture();
    const gone = "gone.example.com";
    const tombstone = { ...enrolled(), tombstone: true };
    const missing: AgentObserved = { ...observed, review: undefined, inventory: new Map([[gone, tombstone]]), access: new Map<string, AgentAccess>([[shop, access.none], [gone, access.derived]]) };
    const ops = planAgents(desired, missing).ops;
    expect(ops.filter((op) => op.kind === "agent-installation").map((op) => [op.key, op.action, op.heldAction])).toEqual([[gone, "report", "delete"], [shop, "report", undefined]]);
    expect(ops[0]).toMatchObject({ droplet: gone, before: { service: shop, version: "1.2.3", access: "derived", tombstone: true }, after: null });
    expect(ops[1]!.reason).toMatch(/base unknown/);
    const unknownBase = previewMonitoring(undefined, config());
    expect(unknownBase[0]!.kind).toBe("unknown");
    expect(held(planAgents(desired, { ...observed, review: unknownBase }).ops[0])).toEqual(["report", undefined]);
  });

  it("reports a finished retained-data removal as information, never as pending removal or retirement", () => {
    const { desired, observed } = fixture();
    const gone = "gone.example.com";
    const marker = { managed: true, service: gone, credentialGeneration: 0, tombstone: true, cleanup: "retained", retained: true } as const;
    for (const [node, service] of [[gone, gone], [shop, shop]] as const) {
      const f = fixture();
      const inventory = new Map(node === shop ? [] : [...f.observed.inventory]);
      inventory.set(node, { ...marker, service });
      const head = node === shop ? config() : undefined;
      if (head) for (const { file } of head.droplets) delete file.monitoring;
      // Even without a reviewed base (review undefined) there is nothing to do for it.
      const plan = planAgents(head ? desiredOf(head) : desired, { ...f.observed, ...(head ? { review: undefined } : {}), inventory,
        access: new Map([[node, access.none]]) });
      expect(plan.ops.filter((op) => op.key === node)).toEqual([]);
      expect(plan.ops.some((op) => op.kind === "monitoring-worker" && (op.after as { steps?: string[] }).steps?.includes("retire"))).toBe(false);
      expect(plan.diagnostics).toEqual([{ level: "info", code: "monitoring-retained-data", droplet: node,
        message: expect.stringMatching(/recordings and state were kept on the node.*delete them by hand/) }]);
    }
    // An unfinished stage is still cleanup work.
    const inventory = new Map([...observed.inventory, [gone, { ...marker, cleanup: "node-revoked" as const }]]);
    expect(planAgents(desired, { ...observed, inventory, access: new Map([[gone, access.derived]]) }).ops.find((op) => op.key === gone))
      .toMatchObject({ heldAction: "delete" });
  });

  it("removes only after a reviewed opt-out, never an ambiguous or unmanaged agent", () => {
    const f = fixture(1, expected, { remove: true });
    const [remove, ...rest] = agentOps(planAgents(f.desired, f.observed).ops);
    expect(rest).toEqual([]);
    expect(remove).toMatchObject({ key: shop, heldAction: "delete", before: { service: shop, version: "1.2.3", access: "derived", tombstone: true }, after: null });
    expect(remove!.reason).toMatch(/would remove agent 1\.2\.3/);
    const ambiguous = planAgents(f.desired, { ...f.observed, review: [] }).ops;
    expect(ambiguous.map(held)).toEqual([["report", undefined]]);
    expect(ambiguous[0]!.reason).toMatch(/ownership ambiguous/);
    expect(ambiguous[0]!.before).toMatchObject({ tombstone: false });
    f.observed.inventory.get(shop)!.managed = false;
    expect(planAgents(f.desired, f.observed).ops[0]!.reason).toMatch(/did not install/);
    f.observed.inventory.get(shop)!.managed = true;
    // An emergency revocation or no SSH route: the cut-off still goes ahead (no route needed), saying what follows.
    for (const a of [access.revoked, access.none]) {
      f.observed.access.set(shop, a);
      expect(planAgents(f.desired, f.observed).ops[0]).toMatchObject({ heldAction: "delete", before: { tombstone: true },
        reason: expect.stringMatching("block" in a ? /removal pending: cutting the node off at the Worker; then a person must uninstall the agent by hand/
          : /removal pending: cutting the node off at the Worker; then a person must restore its SSH access or delete the droplet/) });
      expect(planAgents(f.desired, f.observed).ops[0]!.reason).not.toMatch(/token is revoked/);
    }
    // Once cut off, the removal waits for a person, and now says the token is revoked.
    f.observed.inventory.get(shop)!.cleanup = "quiesced";
    f.observed.inventory.get(shop)!.tombstone = true;
    f.observed.access.set(shop, access.revoked);
    const manual = planAgents(f.desired, f.observed).ops[0]!;
    expect(manual.heldAction).toBeUndefined();
    expect(manual.reason).toMatch(/emergency revocation.*its token is revoked and the Worker no longer accepts it.*uninstall the agent by hand/);
    f.observed.access.set(shop, access.none);
    expect(planAgents(f.desired, f.observed).ops[0]!.reason).toMatch(/^cleanup pending: no SSH route to the node; its token is revoked and the Worker no longer accepts it; a person must restore its SSH access or delete the droplet/);
    delete f.observed.inventory.get(shop)!.cleanup;
    f.observed.access.set(shop, access.both);
    expect(planAgents(f.desired, f.observed).ops[0]).toMatchObject({ heldAction: "delete", before: { access: "derived+independent" } });
  });

  it("marks a reviewed opt-out on a frozen node for a tombstone, though nothing is held for it", () => {
    const f = fixture(1, expected, { remove: true });
    f.desired.droplets[0]!.frozen = true;
    const ops = planAgents(f.desired, f.observed).ops;
    expect(ops.map(held)).toEqual([["report", undefined]]);
    expect(ops[0]).toMatchObject({ reason: expect.stringMatching(/^frozen droplet, would remove agent/), before: { tombstone: true } });
  });

  it("tells the Worker to stop expecting a removed or moved node", () => {
    const f = fixture(1, expected, { remove: true });
    expect(planAgents(f.desired, f.observed).ops[1]).toMatchObject({
      kind: "monitoring-worker", key: shop, heldAction: "update", after: { nodes: [], removed: [shop], steps: ["retire"] },
    });
    const moved = fixture(2, expected);
    moved.observed.inventory.set(workerName(1), enrolled(expected, "old.example.com"));
    const workers = planAgents(moved.desired, moved.observed).ops.filter((op) => op.kind === "monitoring-worker");
    expect(workers.map((op) => [op.key, op.after])).toEqual([
      ["old.example.com", { nodes: [], removed: [workerName(1)], steps: ["retire"] }],
      [shop, { nodes: [workerName(1)], steps: ["prepare", "activate"] }],
    ]);
  });

  it("reports nodes that need an agent when the inventory is not configured, and nothing else", () => {
    const { desired, observed } = fixture(3);
    desired.droplets[2]!.monitoring!.needsAgent = false;
    const ops = planAgents(desired, { at: now, review: observed.review, access: new Map() }).ops;
    expect(ops.map((op) => [op.key, op.action, op.heldAction])).toEqual([[shop, "report", undefined], [workerName(1), "report", undefined]]);
    expect(ops[0]!.reason).toMatch(/inventory is not configured/);
  });
});

describe("planAgents: the open agent gate (AgentObserved.gate)", () => {
  /** The applier's own change op for a node, as reconstructAgentIntent builds it. */
  const change = (node: string, action: "create" | "update" | "delete", before: PlanOp["before"], after: PlanOp["after"]): PlanOp => ({
    module: "monitoring", provider: "monitoring", kind: "agent-installation", key: node, droplet: node, action, before, after, reason: "approved agent change",
  });
  const install = (node = shop) => change(node, "create", null, { service: shop, version: "1.2.3", configHash: expected.configHash, step: "install" });
  const ready = (ops: PlanOp[], holds: [string, string][] = [], heldServices: string[] = []) =>
    ({ ops: new Map(ops.map((op) => [op.key, op])), holds: new Map(holds), heldServices: new Set(heldServices) });

  it("emits the approved change op itself for an actionable node, and a plain report for its Worker cohort", () => {
    const f = fixture();
    f.observed.access.set(shop, access.derived);
    const op = install();
    const plan = planAgents(f.desired, { ...f.observed, gate: ready([op]) });
    expect(plan.ops[0]).toBe(op);
    expect(plan.ops.filter((o) => o.action !== "report")).toEqual([op]);
    const worker = plan.ops[1]!;
    expect(worker).toMatchObject({ kind: "monitoring-worker", key: shop, action: "report", after: { nodes: [shop], steps: ["prepare", "activate"] } });
    expect(worker.heldAction).toBeUndefined();
    expect(worker.reason).not.toMatch(/^held/);
  });

  it("holds an actionable node the approved plan does not change, with the plan's reason; a node without a grant yet says it installs later", () => {
    const f = fixture(2);
    f.observed.access.set(shop, access.derived);
    const plan = planAgents(f.desired, { ...f.observed, gate: ready([], [[shop, "agent release or architecture is unverified"]]) });
    expect(plan.ops.every((op) => op.action === "report")).toBe(true);
    const [a, b] = agentOps(plan.ops);
    expect(held(a)).toEqual(["report", "create"]);
    expect(a!.reason).toBe("held: agent release or architecture is unverified: would install agent 1.2.3");
    expect(held(b)).toEqual(["report", "create"]);
    expect(b!.reason).toMatch(/^held: not a change in the approved agent plan; no installer grant on the node yet: the apply that attaches it installs nothing, the next one installs: would install agent 1\.2\.3$/);
    // No Worker cohort without a change in it.
    expect(plan.ops.filter((op) => op.kind === "monitoring-worker")).toEqual([]);
  });

  it("holds every actionable row with the gate's run-wide reason when the approved plan is held", () => {
    const f = fixture(1, undefined);
    f.observed.access.set(shop, access.derived);
    const plan = planAgents(f.desired, { ...f.observed, gate: { held: "held: reviewed base is unavailable" } });
    expect(agentOps(plan.ops).map(held)).toEqual([["report", "create"]]);
    expect(plan.ops[0]!.reason).toBe("held: reviewed base is unavailable: would install agent 1.2.3");
    expect(plan.ops.every((op) => op.action === "report")).toBe(true);
  });

  it("holds the service of an approved change this plan cannot act on, naming the node and op (they must match exactly)", () => {
    const f = fixture(2);
    for (const name of [shop, workerName(1)]) f.observed.access.set(name, access.derived);
    f.desired.droplets[1]!.frozen = true; // the plan holds a frozen node; an approved op for it must not slip through
    const plan = planAgents(f.desired, { ...f.observed, gate: ready([install(), install(workerName(1))]) });
    expect(plan.ops.every((op) => op.action === "report")).toBe(true);
    const [a, b] = agentOps(plan.ops);
    expect(a!.reason).toBe(`held: its service's cohort is held: the approved create (install 1.2.3) of ${workerName(1)} cannot be planned here: would install agent 1.2.3`);
    expect(b!.reason).toBe("frozen droplet, would install agent 1.2.3: held");
    // Also when this plan would make no change at all.
    const none = fixture(2);
    none.desired.droplets[1]!.frozen = true;
    const only = planAgents(none.desired, { ...none.observed, gate: ready([install(workerName(1))]) });
    expect(only.ops.every((op) => op.action === "report")).toBe(true);
    expect(agentOps(only.ops)[0]!.reason).toMatch(new RegExp(`^held: its service's cohort is held: the approved create \\(install 1\\.2\\.3\\) of ${workerName(1).replace(/\./g, "\\.")} cannot be planned here`));
  });

  it("an approved change this plan cannot act on holds only its own service: another service's change is still planned", () => {
    const f = fixture(2);
    const w1 = workerName(1);
    for (const name of [shop, w1]) f.observed.access.set(name, access.derived);
    // worker-1 is the root of a service of its own here, and frozen.
    f.desired.droplets[1]!.monitoring!.service = w1;
    f.desired.droplets[1]!.frozen = true;
    const theirs = change(w1, "create", null, { service: w1, version: "1.2.3", configHash: "e".repeat(64), step: "install" });
    const plan = planAgents(f.desired, { ...f.observed, gate: ready([install(), theirs]) });
    expect(plan.ops.filter((op) => op.action !== "report")).toEqual([install()]);
    expect(agentOps(plan.ops).find((op) => op.key === w1)!.reason).toBe("frozen droplet, would install agent 1.2.3: held");
  });

  it("never turns a blocked or held row into a change, whatever the gate says", () => {
    const f = fixture();
    f.observed.access.set(shop, access.revoked);
    expect(planAgents(f.desired, { ...f.observed, gate: ready([]) }).ops.every((op) => op.action === "report")).toBe(true);
    const h = fixture();
    h.observed.access.set(shop, access.derived);
    const plan = planAgents(h.desired, { ...h.observed, holds: new Map([[shop, "held: synthetic"]]), gate: ready([]) });
    expect(plan.ops.every((op) => op.action === "report")).toBe(true);
    expect(agentOps(plan.ops)[0]!.reason).toMatch(/^held: synthetic; would install/);
  });
});
