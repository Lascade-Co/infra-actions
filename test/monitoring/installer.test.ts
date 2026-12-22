import { describe, expect, it } from "vitest";
import type { PlanOp, RunContext, RunMode } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import { BASE_UNKNOWN, createMonitoringProvider, NO_APPROVED_RUN, notConfigured } from "../../src/monitoring/index.js";
import { simulateAgents, type AgentSimulation } from "../../src/monitoring/installer.js";
import { planAgents, type AgentObserved } from "../../src/monitoring/plan.js";
import { access, config, desiredOf, enrolled, expected, fakeTransport, fixture, now, old, shop, workerName } from "./fake-transport.js";
import { previewMonitoring } from "../../src/monitoring/preview.js";

function run(f: { desired: Parameters<typeof planAgents>[0]; observed: AgentObserved }, tweak: (sim: AgentSimulation, ops: PlanOp[]) => void = () => {}, mode: RunMode = "apply") {
  const ops = planAgents(f.desired, f.observed).ops;
  const sim = fakeTransport(ops, f.observed, mode);
  tweak(sim, ops);
  const result = simulateAgents(ops, f.observed, sim);
  const calls = (target?: string) => result.steps.filter((s) => !target || s.target === target || s.target === shop).map((s) => s.step);
  return { ops, sim, result, calls };
}
const node = (sim: AgentSimulation, name = shop) => sim.nodes.get(name)!;

describe("simulated agent lifecycle (in memory, never a real installation)", () => {
  it("grants, prepares, installs, waits for a fresh matching heartbeat, then activates the cohort", () => {
    const f = fixture();
    const { result, calls } = run(f);
    expect(result.simulated).toBe(true);
    expect(calls()).toEqual(["grant", "prepare", "install", "fresh-heartbeat", "activate"]);
    expect(result.outcomes.get(shop)).toBe("installed");
    expect(result.inventory.get(shop)).toMatchObject({ managed: true, service: shop, deployed: expected });
    expect(result.access.get(shop)).toEqual(access.derived);
    expect(f.observed.inventory.size).toBe(0); // the observed snapshot is never mutated
  });

  it("quiesces, removes, then revokes derived access only after a successful removal", () => {
    const disable = run(fixture(1, expected, { remove: true }));
    expect(disable.calls()).toEqual(["quiesce", "remove", "revoke"]);
    expect(disable.result.inventory.has(shop)).toBe(false);
    expect(disable.result.access.get(shop)).toEqual(access.none);
    const explicit = fixture(1, expected, { remove: true });
    explicit.observed.access.set(shop, access.independent);
    const kept = run(explicit);
    expect(kept.calls()).toEqual(["quiesce", "remove"]);
    expect(kept.result.access.get(shop)).toEqual(access.independent);
  });

  it("re-reads access right before revoking: an independent grant added since planning wins and is never revoked", () => {
    const f = fixture(1, expected, { remove: true });
    const { result, calls } = run(f, (sim) => { sim.batches[0]!.access = new Map([[shop, access.both]]); });
    expect(calls()).toEqual(["quiesce", "remove"]);
    expect(result.access.get(shop)).toEqual(access.independent);
    expect(result.outcomes.get(shop)).toBe("removed");
  });

  it("keeps the grant and a cleanup tombstone through a failed removal, and the next plan retries it", () => {
    const f = fixture(1, expected, { remove: true });
    const failedRemoval = run(f, (sim) => { node(sim).removed = false; });
    expect(failedRemoval.calls()).toEqual(["quiesce"]);
    expect(failedRemoval.calls()).not.toContain("revoke");
    expect(failedRemoval.result.outcomes.get(shop)).toBe("cleanup-pending");
    expect(failedRemoval.result.inventory.get(shop)).toMatchObject({ tombstone: true, managed: true });
    expect(failedRemoval.result.access.get(shop)).toEqual(access.derived);
    // The retry runs on a later commit: nothing in its review mentions the node any more.
    const retry: AgentObserved = { at: now, review: [], inventory: failedRemoval.result.inventory, access: failedRemoval.result.access };
    expect(planAgents(f.desired, retry).ops.map((op) => [op.kind, op.key, op.heldAction])).toEqual([
      ["agent-installation", shop, "delete"], ["monitoring-worker", shop, "update"],
    ]);
  });

  it("rolls back the previous binary and config identity when the new agent reports an old hash", () => {
    for (const [prior, step] of [[old, "upgrade"], [{ version: "1.2.3", configHash: old.configHash }, "reload"]] as const) {
      const { result, calls } = run(fixture(1, prior), (sim) => { node(sim).heartbeat!.configHash = prior.configHash; });
      expect(calls()).toEqual(["prepare", step, "rollback", "verify-recovery", "restore"]);
      expect(result.outcomes.get(shop)).toBe("rolled-back");
      expect(result.inventory.get(shop)!.deployed).toEqual(prior);
      expect(result.stopped).toMatch(/stopped/);
    }
    const f = fixture(1, old);
    const unrecovered = run(f, (sim) => { delete node(sim).heartbeat; node(sim).recovery!.active = false; });
    expect(unrecovered.result.outcomes.get(shop)).toBe("failed");
    expect(unrecovered.result.inventory.get(shop)).toMatchObject({ unknown: true });
    expect(unrecovered.result.inventory.get(shop)!.deployed).toBeUndefined();
    const next = planAgents(f.desired, { ...f.observed, inventory: unrecovered.result.inventory, access: unrecovered.result.access }).ops;
    expect(next.map((op) => [op.action, op.heldAction])).toEqual([["report", undefined]]);
  });

  it("tombstones every reviewed removal before the first batch, so a stopped run can retry it later", () => {
    const head = config(2), base = config(2);
    delete head.droplets[1]!.file.monitoring;
    const desired = desiredOf(head);
    const observed: AgentObserved = {
      at: now, review: previewMonitoring(base, head),
      inventory: new Map([[shop, enrolled(old)], [workerName(1), enrolled()]]), access: new Map([[shop, access.derived], [workerName(1), access.derived]]),
    };
    for (const frozen of [false, true]) {
      desired.droplets[1]!.frozen = frozen;
      // The canary upgrade fails, so the run stops before the removal's batch.
      const { result, calls } = run({ desired, observed }, (sim) => { delete node(sim).heartbeat; });
      expect(calls(workerName(1))).not.toContain("quiesce");
      expect(result.inventory.get(workerName(1))).toMatchObject({ tombstone: true });
      // The next apply reviews a later commit that no longer names the node.
      desired.droplets[1]!.frozen = false;
      const retry = planAgents(desired, { ...observed, review: [], inventory: result.inventory, access: result.access }).ops;
      expect(retry.find((op) => op.key === workerName(1) && op.kind === "agent-installation")?.heldAction).toBe("delete");
    }
    const stale = run({ desired, observed }, (sim) => { sim.approvedSha = "c".repeat(40); });
    expect(stale.result.steps).toEqual([]);
    expect(stale.result.inventory.get(workerName(1))).toMatchObject({ tombstone: true });
    expect(observed.inventory!.get(workerName(1))!.tombstone).toBeUndefined();
  });

  it("disables a broken first installation, which has no previous version", () => {
    const { result, calls } = run(fixture(), (sim) => { delete node(sim).heartbeat; });
    expect(calls()).toEqual(["grant", "prepare", "install", "disable", "restore"]);
    expect(result.outcomes.get(shop)).toBe("disabled");
    expect(result.inventory.get(shop)?.deployed).toBeUndefined();
  });

  it.each([
    ["a heartbeat from before the switch", (s: AgentSimulation) => { node(s).heartbeat!.at = now; }],
    ["a heartbeat after the 150 s deadline", (s: AgentSimulation) => { node(s).heartbeat!.at = now + 150_001; }],
    ["a different boot", (s: AgentSimulation) => { node(s).heartbeat!.bootId = "prior-boot"; }],
    ["an unauthenticated heartbeat", (s: AgentSimulation) => { node(s).heartbeat!.authenticated = false; }],
    ["an inactive local service", (s: AgentSimulation) => { node(s).ready!.active = false; }],
    ["an old version", (s: AgentSimulation) => { node(s).heartbeat!.version = old.version; }],
  ])("never counts %s as success", (_name, tweak) => {
    const { result, calls } = run(fixture(1, old), tweak);
    expect(calls()).not.toContain("fresh-heartbeat");
    expect(calls()).not.toContain("activate");
    expect(result.outcomes.get(shop)).toBe("rolled-back");
  });

  it("refuses an unverified binary or config and a slow SSH route before touching the current agent", () => {
    const unverified = run(fixture(1, old), (sim) => { node(sim).verified = false; });
    expect(unverified.calls()).toEqual(["prepare", "restore"]);
    expect(unverified.result.outcomes.get(shop)).toBe("failed");
    expect(unverified.result.inventory.get(shop)!.deployed).toEqual(old);
    const slow = run(fixture(1, old), (sim) => { node(sim).readyAfterMs = 180_001; });
    expect(slow.calls()).toEqual(["prepare", "restore"]);
    expect(slow.result.outcomes.get(shop)).toBe("pending");
  });

  it("starts with one canary host, then batches of at most five, rechecking the approved head before each", () => {
    const f = fixture(8, old);
    const ok = run(f);
    expect(ok.result.batches.map((b) => b.length)).toEqual([1, 5, 2]);
    expect(ok.result.batches[0]).toEqual([shop]);
    expect([...ok.result.outcomes.values()].every((o) => o === "upgraded")).toBe(true);
    expect(ok.calls(shop).filter((s) => s === "activate")).toHaveLength(1);
    expect(ok.calls().indexOf("activate")).toBe(ok.calls().length - 1);

    const stale = run(f, (sim) => { sim.batches[1]!.head = "b".repeat(40); });
    expect(stale.result.outcomes.get(shop)).toBe("upgraded");
    expect([1, 2, 3, 4, 5, 6, 7].map((i) => stale.result.outcomes.get(workerName(i)))).toEqual(Array(7).fill("pending"));
    expect(stale.result.stopped).toMatch(/approved head changed/);
    expect(stale.calls()).not.toContain("activate");

    const canaryFails = run(f, (sim) => { delete node(sim).heartbeat; });
    expect(canaryFails.result.batches).toEqual([[shop]]);
    expect(canaryFails.result.steps.filter((s) => s.target !== shop)).toEqual([]);
  });

  it("stops the first batch on a stale approval and holds nodes frozen or revoked since planning", () => {
    const first = run(fixture(), (sim) => { sim.approvedSha = "c".repeat(40); });
    expect(first.result.steps).toEqual([]);
    expect(first.result.outcomes.get(shop)).toBe("pending");
    const missing = run(fixture(), (sim) => { sim.batches.length = 0; });
    expect(missing.result.steps).toEqual([]);

    const frozen = run(fixture(2, old), (sim) => { sim.batches[1]!.frozen = new Set([workerName(1)]); });
    expect(frozen.result.outcomes.get(workerName(1))).toBe("pending");
    expect(frozen.calls(workerName(1))).toEqual(["prepare", "upgrade", "fresh-heartbeat", "restore"]);
    expect(frozen.calls()).not.toContain("activate");

    const revoked = run(fixture(), (sim) => { sim.batches[0]!.access = new Map([[shop, access.revoked]]); });
    expect(revoked.result.steps).toEqual([]);
    expect(revoked.result.outcomes.get(shop)).toBe("cleanup-manual");
    expect(revoked.result.access.get(shop)).toEqual(access.revoked);
  });

  it.each(["check", "drift"] as const)("performs no operation in %s", (mode) => {
    const { result } = run(fixture(), () => {}, mode);
    expect(result.steps).toEqual([]);
    expect(result.stopped).toMatch(/never/);
  });

  it("ignores blocked report ops and anything that is not a held agent change", () => {
    const f = fixture(1, old);
    f.desired.droplets[0]!.frozen = true;
    const ops = planAgents(f.desired, f.observed).ops;
    const forged: PlanOp = { ...ops[0]!, action: "update", heldAction: undefined, reason: "forged" };
    const result = simulateAgents([...ops, forged], f.observed, fakeTransport([forged], f.observed));
    expect(result.steps).toEqual([]);
  });
});

describe("monitoring provider: fail-closed production guard", () => {
  const ctx = (mode: RunMode, review = fixture().observed.review): RunContext => ({
    mode, account: fixture().desired.account, allowWrites: mode === "apply", now: () => new Date(now), sleep: async () => {},
    // Rollout-looking settings cannot enable anything: the provider reads none of them.
    secrets: new Secrets({ MONITORING_SSH_KEY: "synthetic-key", MONITORING_ACCESS_ID: "id", MONITORING_ACCESS_SECRET: "synthetic-secret", MONITORING_ROLLOUT: "approved" }),
    fetch: async () => { throw new Error("no network"); },
    monitoringReview: () => review,
    // An apply has its approved run (the engine sets it from the dispatched commit).
    ...(mode === "apply" ? { run: { approvedSha: "a".repeat(40), head: config(), base: config() } } : {}),
  });

  it.each(["check", "drift", "apply"] as const)("only reads synthetic inventory and holds every change in %s", async (mode) => {
    const reads: string[][] = [];
    const f = fixture();
    const provider = createMonitoringProvider(ctx(mode), {
      inventory: async (nodes) => { reads.push([...nodes]); return { inventory: f.observed.inventory, access: f.observed.access }; },
    });
    expect(provider.module).toBe("monitoring");
    const observed = await provider.observe(f.desired);
    expect(reads).toEqual([[shop]]);
    expect(observed).toMatchObject({ at: now, review: f.observed.review });
    const plan = provider.diff(f.desired, observed);
    expect(plan.ops.length).toBeGreaterThan(0);
    expect(plan.ops.every((op) => op.action === "report")).toBe(true);
    expect(JSON.stringify(plan)).not.toMatch(/synthetic-(key|secret)/);
    await expect(provider.apply([], observed)).resolves.toEqual({ module: "monitoring", applied: [], failed: [], skipped: [] });
    await expect(provider.apply([{ ...plan.ops[0]!, action: "create" }], observed)).rejects.toThrow(/disabled/);
  });

  it("asks the inventory for base-side nodes too, so a plain opt-out plans a removal", async () => {
    const f = fixture(1, expected, { remove: true });
    const reads: string[][] = [];
    const provider = createMonitoringProvider(ctx("apply", f.observed.review), {
      inventory: async (nodes) => {
        reads.push([...nodes]);
        return { inventory: new Map(nodes.flatMap((n) => (f.observed.inventory.has(n) ? [[n, f.observed.inventory.get(n)!] as const] : []))), access: f.observed.access };
      },
    });
    const plan = provider.diff(f.desired, await provider.observe(f.desired));
    expect(reads).toEqual([[shop]]);
    expect(plan.ops.map((op) => [op.kind, op.key, op.heldAction])).toEqual([["agent-installation", shop, "delete"], ["monitoring-worker", shop, "update"]]);
  });

  it("skips the inventory on a legacy run, but still looks for tombstones once a fleet pin exists", async () => {
    const legacy = config();
    for (const { file } of legacy.droplets) delete file.monitoring;
    delete legacy.account.monitoring;
    const reads: string[][] = [];
    const deps = { inventory: async (nodes: readonly string[]) => { reads.push([...nodes]); return { inventory: new Map(), access: new Map() }; } };
    const desired = desiredOf(legacy);
    const observed = await createMonitoringProvider({ ...ctx("apply"), monitoringReview: () => undefined }, deps).observe(desired);
    expect(reads).toEqual([]);
    expect(observed.inventory).toBeUndefined();
    desired.account.monitoring = { agent: { version: "1.2.3" } };
    await createMonitoringProvider({ ...ctx("apply"), monitoringReview: () => undefined }, deps).observe(desired);
    expect(reads).toEqual([[]]);
  });

  it("in apply, names a missing approved run on every row, next to any missing input, and says why the base is unknown", async () => {
    const f = fixture();
    const { run: _run, ...noRun } = ctx("apply");
    const inventory = async () => ({ inventory: f.observed.inventory, access: f.observed.access });
    const held = createMonitoringProvider(noRun, { inventory, missing: ["MONITORING_SSH_KEY"] });
    const observed = await held.observe(f.desired);
    expect(observed.held).toBe(`${notConfigured(["MONITORING_SSH_KEY"])}; ${NO_APPROVED_RUN}`);
    const rows = held.diff(f.desired, observed).ops;
    expect(rows.length).toBeGreaterThan(0);
    for (const op of rows) expect(op).toMatchObject({ action: "report", reason: observed.held });
    expect(rows.some((op) => op.heldAction)).toBe(false);
    // Check never has a run: nothing is held for it there.
    expect((await createMonitoringProvider(ctx("check"), { inventory }).observe(f.desired)).held).toBeUndefined();
    // A run without a base: the install row says whether none was given or it failed to load.
    for (const why of ["none", "unloadable"] as const) {
      const c = { ...ctx("apply", undefined), monitoringReview: () => undefined, run: { approvedSha: "a".repeat(40), head: config(), baseUnavailable: why } };
      const p = createMonitoringProvider(c, { inventory: async () => ({ inventory: new Map(), access: f.observed.access }) });
      const o = await p.observe(f.desired);
      expect(o.held).toBeUndefined();
      const install = p.diff(f.desired, o).ops.find((op) => op.kind === "agent-installation")!;
      expect(install.reason).toMatch(/^base unknown: /);
      expect(install.reason).toContain(BASE_UNKNOWN[why]);
    }
    expect(BASE_UNKNOWN.none).not.toBe(BASE_UNKNOWN.unloadable);
  });

  it("reports an unconfigured inventory instead of reading anything", async () => {
    const f = fixture();
    const provider = createMonitoringProvider(ctx("apply"));
    const observed = await provider.observe(f.desired);
    expect(observed.inventory).toBeUndefined();
    expect(provider.diff(f.desired, observed).ops.map((op) => op.reason)).toEqual([expect.stringMatching(/inventory is not configured/)]);
  });
});
