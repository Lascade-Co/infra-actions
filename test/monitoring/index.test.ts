// The monitoring provider's agent gate and apply wiring, over fake deps (production deps: production.test.ts and
// rollout-e2e.test.ts). The plan's change ops are the approved plan's own; apply builds the applier only for them.
import { describe, expect, it } from "vitest";
import type { DesiredState } from "../../src/core/desired.js";
import type { PlanOp, RunContext } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import type { AgentApplyDeps } from "../../src/monitoring/apply-agents.js";
import { AgentTransportDisabledError, createMonitoringProvider, NO_OP, NOT_DUE, OPEN_INCIDENT, RESTORED, RETIRE_FAILED, planUnavailable, type ApplierRun, type BuiltApplier, type MonitoringDeps,
  type MonitoringInventory } from "../../src/monitoring/index.js";
import { AGENT_GUARD_REASON, PENDING_DUE, RETIRE_CLOSING_OUT, SWITCHED_DUE, TRANSPORT_CLOSED_HOLD, type AgentDue, type AgentGate, type AgentRecordWork } from "../../src/monitoring/plan.js";
import { StateBranchError } from "../../src/monitoring/state-branch.js";
import { access, config, desiredOf, expected, fixture, now, shop } from "./fake-transport.js";

const install: PlanOp = { module: "monitoring", provider: "monitoring", kind: "agent-installation", key: shop, droplet: shop, action: "create",
  before: null, after: { service: shop, version: "1.2.3", configHash: expected.configHash, step: "install" }, reason: "approved agent change" };
const open = (ops: PlanOp[] = [install]): AgentGate => ({ ops: new Map(ops.map((op) => [op.key, op])), holds: new Map(), heldServices: new Set() });

/** A provider over the fixture (one node, first install, derived access), with every dep call logged. */
function provider(o: { gate?: AgentGate | Error; applier?: boolean; held?: string; transport?: boolean; missing?: string[]; legacy?: boolean;
  built?: Pick<BuiltApplier, "triggers" | "pass"> } = {}) {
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
  const W = "worker-1.example.com";
  const due = { worker: new Map([[shop, worker]]), records: new Map() };
  const gate = (d: AgentDue = due): AgentGate => ({ ...open([]), due: d });
  type Row = { state: string; reason?: string; failure?: string; waiting?: "open-incident" | { nodes: string[] } };
  const pass = (outcome: string, services: [string, Row][] = [], reason?: string) =>
    ({ outcome, services: new Map(services), ...(reason ? { reason } : {}) });
  /** The applier's trigger state: what is due, what is held, and the journal as the run left it. */
  const triggers = (keys: string[], o: { held?: [string, string][]; pending?: string[]; agents?: [string, { tombstone?: boolean }][]; unreadable?: true } = {}) => ({
    due: new Set(keys), held: new Map(o.held ?? []),
    after: async () => {
      if (o.unreadable) throw new Error("unreadable");
      return { pending: new Set(o.pending ?? []), agents: new Map(o.agents ?? []) };
    },
  });
  const run = async (o: Parameters<typeof provider>[0]) => {
    const r = provider(o);
    const { observed, plan } = await r.plan();
    return { r, plan, result: await r.p.apply(changes(plan.ops), observed) };
  };
  const rowOf = (result: Awaited<ReturnType<typeof run>>["result"], kind: string) => {
    const failed = result.failed.find((f) => f.op.kind === kind);
    if (failed) return ["failed", failed.error];
    const skipped = result.skipped.find((x) => x.op.kind === kind);
    if (skipped) return ["skipped", skipped.reason];
    return result.applied.some((op) => op.kind === kind) ? ["applied"] : ["none"];
  };

  it("the plan turns due Worker work into its service's update op (in place of its report row), and apply builds the applier for it", async () => {
    const { r, plan, result } = await run({ gate: gate(), built: { triggers: triggers([`monitoring-worker:${shop}`]),
      pass: pass("deployed", [[shop, { state: "activated" }]]) } });
    const op = changes(plan.ops);
    expect(op.map((x) => [x.kind, x.key, x.action, x.reason])).toEqual([["monitoring-worker", shop, "update", worker]]);
    expect(plan.ops.filter((x) => x.kind === "monitoring-worker" && x.key === shop)).toHaveLength(1);
    expect(r.calls).toContain("applier");
    expect(result.applied).toEqual(op);
    expect(r.calls).not.toContain("remote");
  });

  it.each([
    ["the Worker pass failed", pass("failed", [], "journal"), [], ["failed", "the Worker pass failed (journal)"]],
    ["the pass refused the deployment for a reason other than a hold", pass("refused", [["other.example.com", { state: "refused", reason: "uncommitted" }]]), [],
      ["failed", "the Worker pass refused the deployment (uncommitted)"]],
    ["the pass held the deployment", pass("refused", [["other.example.com", { state: "refused", reason: "held" }]]), [], ["skipped", "held: the Worker pass held the deployment"]],
    ["the Worker refused the service", pass("deployed", [[shop, { state: "refused", reason: "routing" }]]), [], ["failed", "the Worker refused this service (routing)"]],
    ["the Worker held the service", pass("deployed", [[shop, { state: "refused", reason: "held" }]]), [], ["skipped", "held: the Worker pass held this service"]],
    ["the generation was prepared, not activated", pass("deployed", [[shop, { state: "prepared" }]]), [],
      ["failed", "not live yet: the Worker prepared the new settings but did not switch to them. Run apply again"]],
    ["another merge overtook the run", pass("refused", [[shop, { state: "activation-pending" }]], "stale-approval"), [shop],
      ["failed", "stopped: another pull request was merged while this apply ran, so its plan is out of date. " +
        "The apply of that merge does the rest: nothing to do unless that one fails too"]],
    ["an agent did not check in", pass("deployed", [[shop, { state: "prepared", waiting: { nodes: ["a.example.com", "b.example.com"] } }]]), [],
      ["failed", "not live yet: no fresh heartbeat from a.example.com, b.example.com, and the new settings need one. Check the agent there " +
        "(systemctl status infra-agent), then run apply again. The previous settings stay active until then"]],
    ["an open incident refused a first activation", pass("failed", [[shop, { state: "prepared", waiting: "open-incident" }]], "activation-refused"), [],
      ["failed", OPEN_INCIDENT]],
    ["an open incident keeps an earlier activation pending", pass("deployed", [[shop, { state: "activation-pending", waiting: "open-incident" }]]), [shop],
      ["failed", OPEN_INCIDENT]],
    ["the journal still has its activation pending", pass("unchanged", [[shop, { state: "activated" }]]), [shop],
      ["failed", `activation pending: still unresolved after this run (activated); see the runbook's "If an agent rollout stops midway"`]],
    ["the pass stopped on a pending activation", pass("failed", [], "activation-pending"), [shop],
      ["failed", `activation pending: still unresolved after this run (activation-pending); see the runbook's "If an agent rollout stops midway"`]],
    ["no pass", undefined, [], ["failed", "the Worker pass did not run"]],
    ["its pending row did not match the serving Worker", pass("deployed", [[shop, { state: "activation-pending", failure: "verification" }]]), [shop],
      ["failed", `activation pending: still unresolved after this run (verification); see the runbook's "If an agent rollout stops midway"`]],
    ["the earlier activation never landed and was cleared", pass("deployed", [[shop, { state: "restored" }]]), [], ["failed", RESTORED]],
    ["a resent activation was definitely refused", pass("deployed", [[shop, { state: "failed", failure: "activation-refused" }]]), [],
      ["failed", "the Worker refused this service's resent activation (activation-refused): the row is cleared and the next apply plans the change again or resumes its switch"]],
    ["a retirement's live writer was still closing out", pass("deployed", [[shop, { state: "failed", failure: "closing-out" }]]), [],
      ["failed", RETIRE_FAILED(RETIRE_CLOSING_OUT)]],
    ["settled, with nothing pending", pass("unchanged", [[shop, { state: "activated" }]]), [], ["applied"]],
    ["the pass did nothing for the service", pass("unchanged"), [], ["skipped", NO_OP]],
    ["the pass left the service unchanged", pass("deployed", [[shop, { state: "unchanged" }]]), [], ["skipped", NO_OP]],
  ] as const)("reports a Worker trigger op from what the run left: %s", async (_name, result, pending, row) => {
    const got = await run({ gate: gate(), built: { triggers: triggers([`monitoring-worker:${shop}`], { pending: [...pending] }), ...(result ? { pass: result } : {}) } });
    expect(rowOf(got.result, "monitoring-worker")).toEqual(row);
  });

  it("a resume trigger is done when the journal no longer has its row or switch, even if the pass itself deployed nothing", async () => {
    const resume = { worker: new Map([[shop, `${PENDING_DUE} (generation 2): synthetic`]]), records: new Map() };
    const settled = await run({ gate: gate(resume), built: { triggers: triggers([`monitoring-worker:${shop}`]), pass: pass("unchanged") } });
    expect(rowOf(settled.result, "monitoring-worker")).toEqual(["applied"]);
    const switching = { worker: new Map([[shop, `${SWITCHED_DUE} (generation 2): synthetic`]]), records: new Map() };
    const left = await run({ gate: gate(switching), built: { triggers: { ...triggers([`monitoring-worker:${shop}`]),
      after: async () => ({ pending: new Set<string>(), switched: new Set([shop]), agents: new Map() }) }, pass: pass("unchanged") } });
    expect(rowOf(left.result, "monitoring-worker")).toEqual(["failed",
      `switch unresolved: an earlier run's cohort switch is still unjournaled after this run (unchanged); see the runbook's "If an agent rollout stops midway"`]);
  });

  it("a record op is done only if the journal read back after the run shows it, never because nothing failed", async () => {
    const record = (record: AgentRecordWork, action: "update" | "delete"): AgentDue => ({ worker: new Map(), records: new Map([[W, { action, record, reason: `synthetic ${record}` }]]) });
    const cases = [
      // applyAgents with no approved plan does nothing and reports nothing for zero ops: the journal decides.
      ["forget", "delete", [[W, { tombstone: true }]], ["failed", "not done in this run: the agent run made no record change for it"]],
      ["forget", "delete", [], ["applied"]],
      ["cancel", "update", [[W, { tombstone: true }]], ["failed", "not done in this run: the agent run made no record change for it"]],
      ["cancel", "update", [[W, {}]], ["applied"]],
      ["opt-out", "update", [[W, {}]], ["failed", "not done in this run: the agent run made no record change for it"]],
      ["opt-out", "update", [[W, { tombstone: true }]], ["applied"]],
    ] as const;
    for (const [work, action, agents, row] of cases) {
      const got = await run({ gate: gate(record(work, action)), built: { triggers: triggers([`agent-record:${W}`], { agents: agents.map(([n, e]) => [n, { ...e }]) }) } });
      expect([work, rowOf(got.result, "agent-record")]).toEqual([work, row]);
    }
  });

  it("a trigger op held or no longer due at apply time says which; an unreadable journal is an unknown outcome, a failure", async () => {
    const key = `monitoring-worker:${shop}`;
    const held = await run({ gate: gate(), built: { triggers: triggers([], { held: [[key, "held: its service is held at apply time"]] }), pass: pass("unchanged") } });
    expect(rowOf(held.result, "monitoring-worker")).toEqual(["skipped", "held: its service is held at apply time"]);
    const done = await run({ gate: gate(), built: { triggers: triggers([]), pass: pass("unchanged") } });
    expect(rowOf(done.result, "monitoring-worker")).toEqual(["skipped", NOT_DUE]);
    const unknown = await run({ gate: gate(), built: { triggers: triggers([key], { unreadable: true }), pass: pass("unchanged") } });
    expect(rowOf(unknown.result, "monitoring-worker")).toEqual(["failed", "Monitoring state could not be read back after the run: the outcome is unknown"]);
  });

  it("the switch off or the transport closed plans no trigger op, so the applier never runs", async () => {
    for (const r of [provider({}), provider({ gate: gate(), transport: false })]) {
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
