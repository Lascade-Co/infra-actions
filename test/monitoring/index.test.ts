// The monitoring provider's agent gate and apply wiring, over fake deps (production deps: production.test.ts and
// rollout-e2e.test.ts). The plan's change ops are the approved plan's own; apply builds the applier only for them.
import { describe, expect, it } from "vitest";
import type { DesiredState } from "../../src/core/desired.js";
import type { PlanOp, RunContext } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import type { AgentApplyDeps } from "../../src/monitoring/apply-agents.js";
import { AgentTransportDisabledError, createMonitoringProvider, planUnavailable, type ApplierRun, type BuiltApplier, type MonitoringDeps,
  type MonitoringInventory } from "../../src/monitoring/index.js";
import { AGENT_GUARD_REASON, PENDING_DUE, TRANSPORT_CLOSED_HOLD, type AgentGate } from "../../src/monitoring/plan.js";
import { StateBranchError } from "../../src/monitoring/state-branch.js";
import { access, config, desiredOf, expected, fixture, now, shop } from "./fake-transport.js";

const install: PlanOp = { module: "monitoring", provider: "monitoring", kind: "agent-installation", key: shop, droplet: shop, action: "create",
  before: null, after: { service: shop, version: "1.2.3", configHash: expected.configHash, step: "install" }, reason: "approved agent change" };
const open = (ops: PlanOp[] = [install]): AgentGate => ({ ops: new Map(ops.map((op) => [op.key, op])), holds: new Map(), heldServices: new Set() });

/** A provider over the fixture (one node, first install, derived access), with every dep call logged. */
function provider(o: { gate?: AgentGate | Error; applier?: boolean; held?: string; transport?: boolean; missing?: string[]; legacy?: boolean;
  built?: Pick<BuiltApplier, "due" | "pass"> } = {}) {
  const f = fixture();
  if (o.legacy) {
    const head = config();
    for (const { file } of head.droplets) delete file.monitoring;
    delete head.account.monitoring;
    f.desired = desiredOf(head) as typeof f.desired;
  }
  const calls: string[] = [];
  const runs: ApplierRun[] = [];
  const ctx: RunContext = { mode: "apply", account: f.head.account, secrets: new Secrets({}), fetch: async () => { throw new Error("no network"); },
    allowWrites: true, now: () => new Date(now), sleep: async () => {}, monitoringReview: () => f.observed.review,
    run: { approvedSha: "a".repeat(40), head: f.head, base: f.head } };
  const refuse = async (): Promise<never> => { throw new Error("refused"); };
  const deps: MonitoringDeps = {
    ...(o.missing ? { missing: o.missing } : {}),
    inventory: async (): Promise<MonitoringInventory> => {
      calls.push("inventory");
      return { inventory: new Map(), access: new Map([[shop, access.derived]]) };
    },
    ...(o.gate ? { changes: async () => {
      calls.push("changes");
      if (o.gate instanceof Error) throw o.gate;
      return o.gate!;
    } } : {}),
    ...(o.applier === false ? {} : { applier: async (run: ApplierRun): Promise<BuiltApplier> => {
      calls.push("applier");
      runs.push(run);
      // Held: no approved plan, an inert Worker result, a remote that refuses everything.
      const deps: AgentApplyDeps = { mode: "apply", now: () => now, approvedPlan: async () => undefined, recheck: refuse, heartbeat: async () => undefined,
        worker: { services: new Map(), prepared: () => false, activate: refuse, restore: refuse },
        inventory: { save: refuse, commitCohort: refuse, clear: refuse }, cleanup: { quiesce: refuse, revokeNode: refuse, reconcileDerived: refuse } };
      return { deps, remote: { run: async () => { calls.push("remote"); return { ok: false, code: "failed" }; } }, ...(o.held === undefined ? {} : { held: o.held }),
        ...o.built };
    } }),
    transportAvailable: o.transport ?? true,
  };
  const p = createMonitoringProvider(ctx, deps);
  const plan = async (desired: DesiredState = f.desired) => {
    const observed = await p.observe(desired);
    return { observed, plan: p.diff(desired, observed) };
  };
  return { f, p, calls, runs, plan };
}
const changes = (ops: readonly PlanOp[]) => ops.filter((op) => op.action !== "report");

describe("the applier-only work: trigger ops (U3)", () => {
  const worker = "resume the activation (synthetic)";
  const due = { worker: new Map([[shop, worker]]), records: new Map() };
  const gate = (): AgentGate => ({ ...open([]), due });
  const pass = (outcome: string, services: [string, { state: string; reason?: string }][] = [], reason?: string) =>
    ({ outcome, services: new Map(services), ...(reason ? { reason } : {}) });

  it("the plan turns due Worker work into its service's update op (in place of its report row), and apply builds the applier for it", async () => {
    const r = provider({ gate: gate(), built: { due: new Set([`monitoring-worker:${shop}`]), pass: pass("unchanged") } });
    const { observed, plan } = await r.plan();
    const op = changes(plan.ops);
    expect(op.map((x) => [x.kind, x.key, x.action, x.reason])).toEqual([["monitoring-worker", shop, "update", worker]]);
    expect(plan.ops.filter((x) => x.kind === "monitoring-worker" && x.key === shop)).toHaveLength(1);
    const result = await r.p.apply(op, observed);
    expect(r.calls).toContain("applier");
    expect(result.applied).toEqual(op);
    expect(r.calls).not.toContain("remote");
  });

  it.each([
    ["the Worker pass failed", pass("failed", [], "journal"), "failed", "the Worker pass failed (journal)"],
    ["the Worker pass refused", pass("refused", [], "preflight"), "skipped", "held: the Worker pass refused the deployment (preflight)"],
    ["the Worker refused the service", pass("deployed", [[shop, { state: "refused", reason: "held" }]]), "skipped", "held: the Worker refused this service (held)"],
    ["its activation is still pending", pass("deployed", [[shop, { state: "activation-pending" }]]), "failed", "activation pending: the Worker activation is still unresolved"],
    ["the pass did not run", undefined, "skipped", "held: the Worker pass did not run"],
  ] as const)("reports a Worker trigger op from the run's Worker pass: %s", async (_name, result, outcome, why) => {
    const r = provider({ gate: gate(), built: { due: new Set([`monitoring-worker:${shop}`]), ...(result ? { pass: result } : {}) } });
    const { observed, plan } = await r.plan();
    const got = await r.p.apply(changes(plan.ops), observed);
    const row = outcome === "failed" ? got.failed.find((f) => f.op.kind === "monitoring-worker")?.error
      : got.skipped.find((x) => x.op.kind === "monitoring-worker")?.reason;
    expect(row).toBe(why);
    expect(got.applied).toEqual([]);
  });

  it("a resumed activation this run cannot commit is never reported done: its commit is a separately authorized recovery", async () => {
    const resume = { worker: new Map([[shop, `${PENDING_DUE} (generation 2): synthetic`]]), records: new Map() };
    for (const [state, applied] of [["activated", false], ["unchanged", true]] as const) {
      const r = provider({ gate: { ...open([]), due: resume }, built: { due: new Set([`monitoring-worker:${shop}`]), pass: pass("unchanged", [[shop, { state }]]) } });
      const { observed, plan } = await r.plan();
      const got = await r.p.apply(changes(plan.ops), observed);
      expect(got.applied.length > 0).toBe(applied);
      if (!applied) expect(got.failed.map((f) => f.error)).toEqual(["activation pending: the Worker activated it, but this run cannot commit it; its commit is a separately authorized recovery"]);
    }
  });

  it("a trigger op no longer due over the applier's fresh reads is skipped as done, naming that", async () => {
    const r = provider({ gate: gate(), built: { due: new Set(), pass: pass("unchanged") } });
    const { observed, plan } = await r.plan();
    const got = await r.p.apply(changes(plan.ops), observed);
    expect(got.skipped.filter((x) => x.op.kind === "monitoring-worker").map((x) => x.reason)).toEqual(["no longer due at apply time: nothing left to do"]);
  });

  it("the switch off or the transport closed plans no trigger op, so the applier never runs", async () => {
    for (const r of [provider({ built: { due: new Set() } }), provider({ gate: gate(), transport: false })]) {
      const { plan } = await r.plan();
      expect(changes(plan.ops)).toEqual([]);
    }
  });
});

describe("the monitoring provider's agent gate", () => {
  it("open: the plan's change op is the approved plan's own, and apply builds the applier for exactly that op, after its plan", async () => {
    const r = provider({ gate: open(), held: "held: synthetic applier hold" });
    const { observed, plan } = await r.plan();
    expect(r.calls).toEqual(["inventory", "changes"]);
    expect(changes(plan.ops)).toEqual([install]);
    const result = await r.p.apply(changes(plan.ops), observed);
    expect(r.calls).toEqual(["inventory", "changes", "applier"]);
    expect(r.runs).toEqual([{ desired: r.f.desired, ops: [install] }]);
    // A held applier: every op skipped with its reason, the applier's transport never used.
    expect(result).toEqual({ module: "monitoring", applied: [], failed: [], skipped: [{ op: install, reason: "held: synthetic applier hold" }] });
  });

  it("builds the applier for the last plan's desired state (a droplet re-plan wins)", async () => {
    const r = provider({ gate: open(), held: "held: x" });
    await r.plan();
    const again = structuredClone(r.f.desired);
    const { observed } = await r.plan(again);
    await r.p.apply([install], observed);
    expect(r.runs[0]!.desired).toBe(again);
  });

  it("a built applier runs applyAgents on the planned ops: with no approved plan it skips each, connecting nowhere", async () => {
    const r = provider({ gate: open() });
    const { observed, plan } = await r.plan();
    const result = await r.p.apply(changes(plan.ops), observed);
    expect(result.failed).toEqual([]);
    expect(result.applied).toEqual([]);
    expect(result.skipped.map((s) => s.reason)).toEqual(["approved agent plan unavailable"]);
    expect(r.calls).not.toContain("remote");
  });

  it("never builds the applier without a change op", async () => {
    const r = provider({ gate: open([]) });
    const { observed, plan } = await r.plan();
    expect(changes(plan.ops)).toEqual([]);
    expect(await r.p.apply([], observed)).toEqual({ module: "monitoring", applied: [], failed: [], skipped: [] });
    expect(r.calls).toEqual(["inventory", "changes"]);
  });

  it("switch off (no changes offered): every change is held behind the guard and nothing is asked", async () => {
    const r = provider();
    const { plan } = await r.plan();
    expect(changes(plan.ops)).toEqual([]);
    expect(plan.ops[0]!.reason.startsWith(AGENT_GUARD_REASON)).toBe(true);
    expect(r.calls).toEqual(["inventory"]);
  });

  it("transport closed: changes is never asked, and apply refuses any op even with an applier", async () => {
    const r = provider({ gate: open(), transport: false });
    const { observed, plan } = await r.plan();
    expect(changes(plan.ops)).toEqual([]);
    // A build without the transport says so, never that the switch is off.
    expect(plan.ops[0]!.reason.startsWith(`held: ${TRANSPORT_CLOSED_HOLD}`)).toBe(true);
    expect(plan.ops.some((op) => op.reason.includes("MONITORING_AGENTS_ENABLED is not"))).toBe(false);
    await expect(r.p.apply([install], observed)).rejects.toBeInstanceOf(AgentTransportDisabledError);
    expect(r.calls).toEqual(["inventory"]);
  });

  it("without an applier (a check, a drift, or an apply missing an input), apply still throws on any op", async () => {
    const r = provider({ gate: open(), applier: false });
    const { observed } = await r.plan();
    await expect(r.p.apply([install], observed)).rejects.toBeInstanceOf(AgentTransportDisabledError);
    await expect(r.p.apply([], observed)).resolves.toEqual({ module: "monitoring", applied: [], failed: [], skipped: [] });
  });

  it("a row held as a whole (an input missing) never asks for the approved plan", async () => {
    const r = provider({ gate: open(), missing: ["MONITORING_SSH_KEY"] });
    const { plan } = await r.plan();
    expect(changes(plan.ops)).toEqual([]);
    expect(plan.ops.every((op) => op.reason === "monitoring is not configured: MONITORING_SSH_KEY")).toBe(true);
    expect(r.calls).toEqual(["inventory"]);
  });

  it("an approved plan that cannot be built holds every row with a value-free class, never failing observe", async () => {
    for (const [error, reason] of [[new StateBranchError("conflict", "synthetic-detail"), "held: the approved agent plan could not be built (Monitoring state conflict)"],
      [new TypeError("synthetic-detail"), "held: the approved agent plan could not be built (unexpected error)"]] as const) {
      const r = provider({ gate: error });
      const { plan } = await r.plan();
      expect(changes(plan.ops)).toEqual([]);
      expect(plan.ops[0]!.reason).toBe(`${reason}: would install agent 1.2.3`);
      expect(planUnavailable(error)).toBe(reason);
      expect(JSON.stringify(plan)).not.toContain("synthetic-detail");
    }
  });

  it("a legacy run (no monitoring on either side) reads, asks and builds nothing", async () => {
    const r = provider({ gate: open(), legacy: true });
    const { observed, plan } = await r.plan();
    expect(plan).toEqual({ module: "monitoring", ops: [], unchanged: 0, diagnostics: [] });
    expect(await r.p.apply([], observed)).toEqual({ module: "monitoring", applied: [], failed: [], skipped: [] });
    expect(r.calls).toEqual([]);
  });
});
