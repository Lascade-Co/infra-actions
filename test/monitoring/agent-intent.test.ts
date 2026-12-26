import { describe, expect, it } from "vitest";
import { buildDesired } from "../../src/core/desired.js";
import { ACTIVATION_PENDING, SWITCH_UNJOURNALED, buildAgentAllowlist, reconstructAgentIntent, type TrustedAgentTarget } from "../../src/monitoring/agent-intent.js";
import { createAgentApplier, type AgentApplyDeps, type ApplyEnrollment } from "../../src/monitoring/apply-agents.js";
import type { Remote, RemoteStatus } from "../../src/monitoring/installer.js";
import { planAgents } from "../../src/monitoring/plan.js";
import { rolloutInputs, type ServiceRollout } from "../../src/monitoring/worker-deploy.js";
import { workerConfig } from "../../src/monitoring/worker-config.js";
import { access, config, desiredOf, enrolled, expected, now, old, sha, shop, workerName } from "./fake-transport.js";

const gone = "retired.example.com";
const digest = "c".repeat(64);
const alternate = "d".repeat(64);
const target = { instanceId: 1, arch: "linux-amd64", credentialGeneration: 0, access: access.derived } satisfies TrustedAgentTarget;
const goneInstanceId = 137;

function fixture(count = 1) {
  const head = config(count), base = config(count);
  const entries = new Map<string, ApplyEnrollment>();
  const scoped = new Map<string, TrustedAgentTarget>(head.droplets.map(({ file }, i) => [file.name, { ...target, instanceId: i + 1 }]));
  return {
    approvedSha: sha, base, head: { sha, config: head }, desired: desiredOf(head),
    inventory: { complete: true as const, entries, instanceIds: new Map<string, number>() },
    allowlist: new Map([[shop, scoped]]), frozen: new Set<string>(), pendingServices: new Set<string>(),
    // The single trusted source that also feeds workerConfig: rolloutInputs over the same inventory.
    credentialGenerations: new Map<string, number>(head.droplets.map(({ file }) => [file.name, 0])),
  };
}

type Input = ReturnType<typeof fixture>;
function record(f: Input, node: string, entry: ApplyEnrollment, id = node === shop ? target.instanceId : goneInstanceId) {
  f.inventory.entries.set(node, entry);
  f.inventory.instanceIds.set(node, id);
}
function optOut(f: Input, entry = enrolled()) {
  delete f.head.config.droplets[0]!.file.monitoring;
  f.desired = desiredOf(f.head.config);
  record(f, shop, entry);
}
function ready(input: Parameters<typeof reconstructAgentIntent>[0]) {
  const result = reconstructAgentIntent(input);
  if (result.status !== "ready") throw Error(`Intent unexpectedly held: ${result.reason}`);
  return result;
}

const replacementHold = (recorded: number, live: number) => `replacement detected: recorded instance ${recorded}, live instance ${live}; ` +
  'held until replacement support lands (see docs/monitoring-rollout.md "Replacement nodes")';
/** A built allowlist with the fields its caller merges in from their own trusted sources. */
const withTrustedFields = (built: ReturnType<typeof buildAgentAllowlist>) =>
  new Map([...built].map(([service, nodes]) => [service, new Map([...nodes].map(([node, scope]) => [node, { ...target, ...scope }]))]));

const expectNoOps = (f: Input) => expect(reconstructAgentIntent(f).ops).toEqual([]);

describe("approved agent intent", () => {
  it("emits only explicit public operations from approved configuration, never from preview reports", () => {
    const f = fixture();
    delete f.base.droplets[0]!.file.monitoring;
    // An attacker-supplied report purporting to delete the node cannot affect the reconstruction.
    const report = { action: "report", heldAction: "delete", key: shop, after: { grant: true } };
    const input = { ...f, report: [report, ...planAgents(f.desired, { at: now, access: new Map() }).ops] };
    const { approvedPlan, ops } = ready(input);
    expect(approvedPlan.sha).toBe(sha);
    expect(approvedPlan.wanted).toEqual(new Set([shop]));
    expect(approvedPlan.changes.get(shop)).toMatchObject({ kind: "deploy", arch: "linux-amd64",
      pin: { version: "1.2.3", sha256: { "linux-amd64": digest } }, config: { credentialGeneration: 0, service: shop, node: shop } });
    expect(ops).toEqual([{ module: "monitoring", provider: "monitoring", kind: "agent-installation", key: shop, droplet: shop,
      action: "create", before: null, after: { ...expected, service: shop, step: "install" }, reason: "approved agent change" }]);
    expect(JSON.stringify(ops)).not.toContain(digest);
  });

  it.each([[old, "upgrade"], [{ ...old, version: expected.version }, "config"]] as const)("uses the deployed pair to select %s / %s", (pair, step) => {
    const f = fixture();
    record(f, shop, { ...enrolled(pair), heartbeat: undefined });
    const result = ready(f);
    expect(result.ops).toMatchObject([{ action: "update", before: pair, after: { ...expected, service: shop, step } }]);
  });

  it("keeps an unchanged agent wanted, including when it hasn't heartbeaten", () => {
    const f = fixture();
    const entry = enrolled();
    delete entry.heartbeat;
    record(f, shop, entry);
    const result = ready(f);
    expect(result.ops).toEqual([]);
    expect(result.approvedPlan.wanted).toEqual(new Set([shop]));
    expect(result.approvedPlan.inventory.get(shop)).toEqual(entry);
  });

  it("uses an explicit trusted generation and architecture even when the checkout supports both architectures", () => {
    const f = fixture();
    for (const c of [f.base, f.head.config]) c.agentReleases[expected.version]!.sha256["linux-arm64"] = alternate;
    f.allowlist.get(shop)!.set(shop, { ...target, arch: "linux-arm64", credentialGeneration: 7, access: access.independent });
    f.credentialGenerations.set(shop, 7);
    const result = ready(f);
    expect(result.approvedPlan.changes.get(shop)).toMatchObject({ arch: "linux-arm64", config: { credentialGeneration: 7 } });
    expect(result.ops[0]!.after).not.toMatchObject({ configHash: expected.configHash });
  });

  it("does not alias claims to mutable source objects", () => {
    const f = fixture();
    const entry = enrolled(old);
    record(f, shop, entry);
    const result = ready(f);
    f.head.config.agentReleases[expected.version]!.sha256["linux-amd64"] = alternate;
    entry.deployed!.version = "9.0.0";
    f.desired.droplets[0]!.monitoring!.workloads.push("changed/later");
    expect(result.approvedPlan.inventory.get(shop)?.deployed).toEqual(old);
    expect(result.approvedPlan.changes.get(shop)).toMatchObject({ pin: { sha256: { "linux-amd64": digest } }, config: { workloads: ["shop/web", "shop/tasks"] } });
  });

  it.each(["no base", "no inventory", "unapproved head", "short approval", "zero SHA", "observe", "unknown mode", "invalid base", "invalid head", "changed manifest", "removed manifest", "changed effective desired", "missing desired node", "duplicate desired node", "altered desired spec", "mismatched mode", "swapped desired env"])(
    "fails closed on %s", (condition) => {
      const f: Parameters<typeof reconstructAgentIntent>[0] = fixture();
      switch (condition) {
        case "no base": delete f.base; break;
        case "no inventory": delete f.inventory; break;
        case "unapproved head": f.head.sha = "b".repeat(40); break;
        case "short approval": f.approvedSha = f.head.sha = "aaaa"; break;
        case "zero SHA": f.approvedSha = f.head.sha = "0".repeat(40); break;
        case "observe": f.head.config = config(1, { observe: true }); f.desired = desiredOf(f.head.config); break;
        case "unknown mode": delete f.head.config.account.oneuptime; break;
        case "invalid base": f.base!.droplets[0]!.file.monitoring = "missing"; break;
        case "invalid head": f.head.config.droplets[0]!.file.monitoring = "missing"; f.desired = desiredOf(f.head.config); break;
        case "changed manifest": f.head.config.agentReleases[expected.version]!.sha256["linux-amd64"] = alternate; break;
        case "removed manifest": delete f.head.config.agentReleases[expected.version]; delete f.head.config.droplets[0]!.file.monitoring; f.desired = desiredOf(f.head.config); break;
        case "changed effective desired": f.desired.droplets[0]!.monitoring!.workloads = ["changed/tasks"]; break;
        case "missing desired node": f.desired.droplets = []; break;
        case "duplicate desired node": f.desired.droplets.push(f.desired.droplets[0]!); break;
        case "altered desired spec": f.desired.droplets[0]!.spec = { ...f.desired.droplets[0]!.spec, ssh: ["someone@example.com"] }; break;
        case "mismatched mode": f.desired.account = config(1, { observe: true }).account; break;
        case "swapped desired env": delete f.desired.droplets[0]!.env;
      }
      const result = reconstructAgentIntent(f);
      expect(result).toMatchObject({ status: "held", ops: [] });
      expect(result).not.toHaveProperty("approvedPlan");
    },
  );

  it.each(["checkout freeze", "trusted freeze", "pending provision", "unverified host observation", "missing node in scope", "wrong service in scope", "unknown access", "no grant", "denied", "revoked", "missing architecture", "unreviewed architecture", "missing generation", "bad generation", "generation regression", "unowned", "unknown deployment", "pending agent transition", "pending service transition", "inventory service move", "owner change", "environment change"])(
    "does not emit a deploy op for %s", (condition) => {
      const f = fixture();
      const change = f.allowlist.get(shop)!;
      const entry: ApplyEnrollment = enrolled(old);
      record(f, shop, entry);
      switch (condition) {
        case "checkout freeze": f.head.config.droplets[0]!.file.frozen = true; f.desired = desiredOf(f.head.config); break;
        case "trusted freeze": f.frozen.add(shop); break;
        case "pending provision": f.head.config.droplets[0]!.file.profile = "default"; f.desired = buildDesired(f.head.config, []); break;
        case "unverified host observation": delete f.desired.droplets[0]!.observed; break;
        case "missing node in scope": change.delete(shop); break;
        case "wrong service in scope": f.allowlist.delete(shop); f.allowlist.set(gone, change); break;
        case "unknown access": change.set(shop, { ...target, access: undefined }); break;
        case "no grant": change.set(shop, { ...target, access: access.none }); break;
        case "denied": change.set(shop, { ...target, access: access.denied }); break;
        case "revoked": change.set(shop, { ...target, access: { ...access.both, block: "revoked" } }); break;
        case "missing architecture": change.set(shop, { ...target, arch: undefined }); break;
        case "unreviewed architecture":
          for (const c of [f.base, f.head.config]) c!.agentReleases["1.2.3"] = { version: "1.2.3", sha256: { "linux-amd64": digest } };
          change.set(shop, { ...target, arch: "linux-arm64" });
          break;
        case "missing generation": change.set(shop, { ...target, credentialGeneration: undefined }); break;
        case "bad generation": change.set(shop, { ...target, credentialGeneration: -1 }); break;
        case "generation regression": entry.credentialGeneration = 1; break;
        case "unowned": entry.managed = false; break;
        case "unknown deployment": entry.unknown = true; break;
        case "pending agent transition": entry.transition = { generation: 2, startedAt: now, candidate: expected }; break;
        case "pending service transition": f.pendingServices.add(shop); break;
        case "inventory service move": entry.service = gone; break;
        case "owner change": f.head.config.droplets[0]!.file.owners = ["different@example.com"]; f.desired = desiredOf(f.head.config); break;
        case "environment change": f.head.config.droplets[0]!.file.env = "staging"; f.desired = desiredOf(f.head.config);
      }
      expectNoOps(f);
    },
  );

  describe("one credential generation source", () => {
    // The Worker candidate expects exactly the hash built from this map; any other value strands the node.
    const workerHash = (f: Input, node: string) => workerConfig(f.desired, { monitoringIds: () => undefined }, {
      zones: [{ id: "a".repeat(32), name: "example.com" }], generations: new Map([[shop, 1]]), credentialGenerations: f.credentialGenerations,
    }).services[0]!.nodes.find((n) => n.node === node)!.configHash;

    it("hashes a first install with the same supplied generation as the Worker configuration", () => {
      const f = fixture(2);
      for (const node of [shop, workerName(1)]) {
        f.credentialGenerations.set(node, 3);
        f.allowlist.get(shop)!.set(node, { ...f.allowlist.get(shop)!.get(node)!, credentialGeneration: 3 });
      }
      const result = ready(f);
      expect(result.ops.map((op) => [op.key, (op.after as { configHash: string }).configHash]))
        .toEqual([shop, workerName(1)].map((node) => [node, workerHash(f, node)]));
      expect(result.approvedPlan.changes.get(shop)).toMatchObject({ config: { credentialGeneration: 3 } });
    });

    it("takes the default first-install map from the same inventory as rolloutInputs", () => {
      const f = fixture();
      f.credentialGenerations = new Map(rolloutInputs(f.desired, { inventory: f.inventory.entries }).credentialGenerations);
      expect(ready(f).ops.map((op) => (op.after as { configHash: string }).configHash)).toEqual([workerHash(f, shop)]);
    });

    it.each([
      ["allowlist above the Worker map on a first install", (f: Input) => { f.allowlist.get(shop)!.set(shop, { ...target, credentialGeneration: 1 }); }],
      ["Worker map above the allowlist on a first install", (f: Input) => { f.credentialGenerations.set(shop, 1); }],
      ["node missing from the Worker map", (f: Input) => { f.credentialGenerations.delete(shop); }],
      ["invalid Worker map value", (f: Input) => { f.credentialGenerations.set(shop, -1); }],
      ["rotation raised on both sides above the enrolled generation", (f: Input) => {
        record(f, shop, enrolled(old));
        f.credentialGenerations.set(shop, 1);
        f.allowlist.get(shop)!.set(shop, { ...target, credentialGeneration: 1 });
      }],
      ["rotation raised only on the allowlist", (f: Input) => {
        record(f, shop, enrolled(old));
        f.allowlist.get(shop)!.set(shop, { ...target, credentialGeneration: 1 });
      }],
      ["Worker map differing from the enrolled generation", (f: Input) => {
        record(f, shop, { ...enrolled(old), credentialGeneration: 2 });
        f.allowlist.get(shop)!.set(shop, { ...target, credentialGeneration: 2 });
      }],
    ] as const)("holds the node and its service for %s", (_, mutate) => {
      const f = fixture(2);
      mutate(f);
      const result = ready(f);
      expect(result.ops).toEqual([]);
      expect(result.holds.get(shop)).toMatch(/credential generation|rotation/);
      expect(result.heldServices.has(shop)).toBe(true);
      expect(result.approvedPlan.changes.size).toBe(0);
    });

    it("fails closed without the trusted generation map", () => {
      const f: Partial<Input> = fixture();
      delete f.credentialGenerations;
      expect(reconstructAgentIntent(f as Input)).toMatchObject({ status: "held", ops: [] });
    });

    it("keeps an unchanged enrolled agent whose generation matches all sources", () => {
      const f = fixture();
      record(f, shop, { ...enrolled(), credentialGeneration: 0 });
      expect(ready(f)).toMatchObject({ ops: [], holds: new Map() });
    });
  });

  it("holds other changed members when a linked cohort member is held", () => {
    const f = fixture(2);
    f.allowlist.get(shop)!.delete(workerName(1));
    const result = ready(f);
    expect(result.ops).toEqual([]);
    expect(result.approvedPlan.wanted).toEqual(new Set([shop, workerName(1)]));
    expect(result.heldServices).toContain(shop);
  });

  it.each(["frozen", "pending", "new instance not active"])("fences a changed sibling when a non-agent linked member is %s", (state) => {
    const f = fixture(2);
    for (const c of [f.base, f.head.config]) {
      c.monitoringProfiles["edge"] = { name: "edge", checks: {}, diagnostics: {}, incident: { recovery_minutes: 30 } };
      const worker = c.droplets[1]!.file;
      worker.monitoring = { profile: "edge", mode: "shadow", service: shop, workloads: ["shop/tasks"] };
    }
    const worker = f.head.config.droplets[1]!.file;
    if (state === "frozen") worker.frozen = true;
    if (state === "pending") worker.profile = "default";
    const observed = desiredOf(f.head.config).droplets.map((d) => d.observed!);
    if (state === "new instance not active") observed[1]!.status = "new";
    f.desired = buildDesired(f.head.config, state === "pending" ? observed.slice(0, 1) : observed);
    const result = ready(f);
    expect(result.approvedPlan.wanted).toEqual(new Set([shop]));
    expect(result.ops).toEqual([]);
    expect(result.heldServices.has(shop)).toBe(true);
  });

  it("retains the service hold when a frozen edge-only root opts out without an enrollment", () => {
    const f = fixture();
    f.base.monitoringProfiles["edge"] = { name: "edge", checks: {}, diagnostics: {}, incident: { recovery_minutes: 30 } };
    f.base.droplets[0]!.file.monitoring = "edge";
    f.head.config.droplets[0]!.file.frozen = true;
    delete f.head.config.droplets[0]!.file.monitoring;
    f.desired = desiredOf(f.head.config);
    expect(ready(f).heldServices.has(shop)).toBe(true);
  });

  it.each([0, -1, 1.25, 9213, NaN])("holds deploy for a same-name observation with nonmatching or invalid instance ID %s", (id) => {
    const f = fixture();
    f.desired.droplets[0]!.observed!.id = id;
    expectNoOps(f);
  });

  it("holds a deploy if the trusted instance ID was not supplied", () => {
    const f = fixture();
    const { instanceId: _id, ...withoutId } = target;
    f.allowlist.get(shop)!.set(shop, withoutId as TrustedAgentTarget);
    expectNoOps(f);
  });

  it("does not install a linked node that moved service in the reviewed change", () => {
    const f = fixture(2);
    const worker = f.head.config.droplets[1]!.file;
    delete (worker.monitoring as { service?: string }).service;
    worker.owners = ["shop-team"];
    f.desired = desiredOf(f.head.config);
    f.allowlist.set(worker.name, new Map([[worker.name, target]]));
    expectNoOps(f);
  });

  it("authorizes an exact delete from a reviewed opt-out and a verified managed entry", () => {
    const f = fixture();
    optOut(f);
    const { approvedPlan, ops } = ready(f);
    expect(approvedPlan.changes.get(shop)).toEqual({ kind: "remove" });
    expect(approvedPlan.wanted.has(shop)).toBe(false);
    expect(ops).toEqual([{ module: "monitoring", provider: "monitoring", kind: "agent-installation", key: shop, droplet: shop,
      action: "delete", before: { ...expected, service: shop }, after: null, reason: "approved agent change" }]);
    expect(f.inventory.entries.get(shop)?.tombstone).toBeUndefined();
  });

  it.each(["environment", "owner", "replacement"])("holds an opt-out combined with a retained node's %s change", (what) => {
    const f = fixture();
    optOut(f);
    const file = f.head.config.droplets[0]!.file;
    if (what === "environment") file.env = "staging";
    if (what === "owner") file.owners = ["different@example.com"];
    f.desired = desiredOf(f.head.config);
    if (what === "replacement") f.desired.droplets[0]!.observed!.id++;
    const result = ready(f);
    expect(result.ops).toEqual([]);
    expect(result.heldServices.has(shop)).toBe(true);
  });

  it("cuts off a dropped file's former instance that is affirmatively gone, with no SSH remove (its agent went with it)", () => {
    const f = fixture();
    optOut(f);
    f.head.config.droplets = [];
    f.desired = buildDesired(f.head.config, []);
    const result = ready(f);
    expect(result.approvedPlan.changes.get(shop)).toEqual({ kind: "remove", gone: true });
    expect(result.ops).toMatchObject([{ key: shop, action: "delete" }]);
  });

  it.each(["replacement", "ambiguous"])("does not remotely remove a dropped file's former instance when the unmanaged observation is %s", (what) => {
    const f = fixture();
    optOut(f);
    const instance = f.desired.droplets[0]!.observed!;
    f.head.config.droplets = [];
    const observed = what === "replacement" ? [{ ...instance, id: instance.id + 1 }] : what === "ambiguous" ? [instance, { ...instance, id: instance.id + 1 }] : [];
    f.desired = buildDesired(f.head.config, observed);
    const result = ready(f);
    expect(result.approvedPlan.changes.get(shop)).toEqual({ kind: "remove", held: true });
    expect(result.ops).toEqual([]);
  });

  it("binds a reviewed removed target to the exact unmanaged instance without leaking its ID", () => {
    const f = fixture();
    optOut(f);
    const instance = { ...f.desired.droplets[0]!.observed!, id: goneInstanceId };
    f.inventory.instanceIds.set(shop, goneInstanceId);
    f.allowlist.get(shop)!.set(shop, { ...target, instanceId: goneInstanceId });
    f.head.config.droplets = [];
    f.desired = buildDesired(f.head.config, [instance]);
    const result = ready(f);
    expect(result.ops).toMatchObject([{ key: shop, action: "delete" }]);
    expect(JSON.stringify(result.ops)).not.toContain("instanceId");
    expect(JSON.stringify(result.approvedPlan.changes.get(shop))).not.toContain("instanceId");
  });

  it("does not infer cleanup from absence in both checkouts, even with a scoped managed inventory entry", () => {
    const f = fixture();
    f.allowlist.get(shop)!.set(gone, target);
    record(f, gone, enrolled());
    const result = ready(f);
    expect(result.approvedPlan.changes.has(gone)).toBe(false);
    expect(result.ops.some((op) => op.key === gone)).toBe(false);
  });

  it("uses the trusted tombstone of an absent node and resumes past removal without a route", () => {
    const f = fixture();
    optOut(f);
    f.inventory.entries.delete(shop);
    f.inventory.instanceIds.delete(shop);
    f.allowlist.get(shop)!.set(gone, { instanceId: goneInstanceId, access: access.none });
    record(f, gone, { managed: true, service: shop, credentialGeneration: 0, tombstone: true, cleanup: "removed" });
    const { approvedPlan, ops } = ready(f);
    expect(approvedPlan.changes.get(gone)).toEqual({ kind: "remove", gone: true });
    expect(ops).toMatchObject([{ key: gone, action: "delete", before: { service: shop }, after: null }]);
  });

  it("holds completion of remote-removed cleanup on discovery of a same-name replacement", () => {
    const f = fixture();
    optOut(f);
    const instance = { ...f.desired.droplets[0]!.observed!, id: goneInstanceId + 1 };
    f.head.config.droplets = [];
    f.desired = buildDesired(f.head.config, [instance]);
    f.allowlist.get(shop)!.set(shop, { instanceId: goneInstanceId, access: access.none });
    record(f, shop, { managed: true, service: shop, credentialGeneration: 0, tombstone: true, cleanup: "removed" }, goneInstanceId);
    const { approvedPlan, ops } = ready(f);
    expect(approvedPlan.changes.get(shop)).toEqual({ kind: "remove", held: true });
    expect(ops).toEqual([]);
  });

  it.each(["base-frozen", "frozen", "denied", "revoked after the cut-off", "transition"])("retains verified cleanup intent held by %s", (why) => {
    const f = fixture();
    optOut(f);
    if (why === "base-frozen") {
      f.base.droplets[0]!.file.frozen = true;
      f.head.config.droplets = [];
      f.desired = desiredOf(f.head.config);
    }
    if (why === "frozen") f.frozen.add(shop);
    if (why === "denied") f.allowlist.get(shop)!.set(shop, { ...target, access: access.denied });
    if (why === "revoked after the cut-off") {
      f.allowlist.get(shop)!.set(shop, { ...target, access: access.revoked });
      f.inventory.entries.get(shop)!.tombstone = true;
      f.inventory.entries.get(shop)!.cleanup = "quiesced";
    }
    if (why === "transition") f.inventory.entries.get(shop)!.transition = { generation: 2, candidate: expected, startedAt: now };
    const { approvedPlan, ops } = ready(f);
    expect(approvedPlan.changes.get(shop)).toEqual({ kind: "remove", held: true });
    expect(ops).toEqual([]);
  });

  it.each([undefined, "quiescing"] as const)("admits the cut-off of a removal (stage %s) with no SSH route or after an emergency revocation", (stage) => {
    for (const a of [access.revoked, access.none]) {
      const f = fixture();
      optOut(f);
      f.allowlist.get(shop)!.set(shop, { ...target, access: a });
      if (stage) Object.assign(f.inventory.entries.get(shop)!, { tombstone: true, cleanup: stage });
      const { approvedPlan, ops } = ready(f);
      expect(approvedPlan.changes.get(shop)).toEqual({ kind: "remove" });
      expect(ops.map((op) => [op.key, op.action])).toEqual([[shop, "delete"]]);
    }
  });

  it.each(["out of scope", "unowned", "wrong service"])("does not seed a new tombstone for %s", (why) => {
    const f = fixture();
    optOut(f);
    if (why === "out of scope") f.allowlist.clear();
    if (why === "unowned") f.inventory.entries.get(shop)!.managed = false;
    if (why === "wrong service") f.inventory.entries.get(shop)!.service = gone;
    const { approvedPlan, ops } = ready(f);
    expect(approvedPlan.changes.has(shop)).toBe(false);
    expect(ops).toEqual([]);
  });

  describe("retained data after a proven removal", () => {
    const marker = { managed: true, service: shop, credentialGeneration: 0, tombstone: true, cleanup: "retained", retained: true } as const;

    it("never schedules more cleanup or SSH for a finished retained-data removal, and reports it", () => {
      const f = fixture();
      optOut(f, { ...marker });
      f.allowlist.clear(); // A finished removal no longer needs installer scope.
      const result = ready(f);
      expect(result.ops).toEqual([]);
      expect(result.approvedPlan.changes.size).toBe(0);
      expect(result.holds).toEqual(new Map());
      expect(result.heldServices).toEqual(new Set());
      expect(result.retainedData).toEqual(new Set([shop]));
    });

    it("installs over retained data when monitoring is re-enabled", () => {
      const f = fixture();
      delete f.base.droplets[0]!.file.monitoring;
      record(f, shop, { ...marker });
      const result = ready(f);
      expect(result.approvedPlan.wanted).toEqual(new Set([shop]));
      expect(result.ops).toMatchObject([{ key: shop, action: "create", before: null, after: { ...expected, service: shop, step: "install" } }]);
      expect(result.heldServices).toEqual(new Set());
    });

    it("leaves a held service's retained node alone instead of holding the whole fleet", () => {
      const f = fixture(2);
      for (const c of [f.base, f.head.config]) {
        const worker = c.droplets[1]!.file;
        delete (worker.monitoring as { service?: string }).service;
        worker.owners = ["shop-team"];
      }
      delete f.base.droplets[0]!.file.monitoring;
      const other = workerName(1);
      f.desired = desiredOf(f.head.config);
      f.allowlist.set(other, new Map([[other, { ...target, instanceId: 2 }]]));
      record(f, shop, { ...marker });
      f.pendingServices.add(shop);
      const result = ready(f);
      expect(result.ops.map((op) => op.key)).toEqual([other]);
      expect(result.approvedPlan.wanted.has(shop)).toBe(false); // No tombstone cancellation for a held service.
      expect(result.approvedPlan.inventory.get(shop)).toEqual(marker);
      expect(result.heldServices).toEqual(new Set([shop]));
    });

    // The instance is gone (a snapshot may still hold recordings): a gone or replaced instance clears the marker with no SSH.
    function lapsed(f: Input, what: "gone" | "replaced") {
      const instance = f.desired.droplets[0]!.observed!;
      if (what === "gone") {
        f.head.config.droplets = [];
        f.desired = buildDesired(f.head.config, []);
      } else {
        f.desired = buildDesired(f.head.config, [{ ...instance, id: 9 }]);
        f.allowlist.get(shop)!.set(shop, { ...target, instanceId: 9 });
      }
    }

    it.each(["gone", "replaced"] as const)("clears the marker of a %s droplet without SSH, revocation or a hold", (what) => {
      const f = fixture();
      optOut(f, { ...marker });
      lapsed(f, what);
      if (what === "gone") f.allowlist.clear();
      const result = ready(f);
      expect(result.approvedPlan.forget).toEqual(new Set([shop]));
      expect(result.approvedPlan.changes.size).toBe(0);
      expect(result.ops).toEqual([]);
      expect(result.holds).toEqual(new Map());
      expect(result.retainedData).toEqual(new Set());
    });

    it("clears a replaced droplet's marker and installs the replacement fresh, bound to its own instance", () => {
      const f = fixture();
      delete f.base.droplets[0]!.file.monitoring;
      record(f, shop, { ...marker });
      lapsed(f, "replaced");
      const result = ready(f);
      expect(result.approvedPlan.forget).toEqual(new Set([shop]));
      expect(result.ops).toMatchObject([{ key: shop, action: "create", before: null, after: { ...expected, service: shop, step: "install" } }]);
      expect(result.heldServices).toEqual(new Set());
    });

    it("clears a replaced droplet's marker from another service and installs the replacement standalone", () => {
      const f = fixture();
      delete f.base.droplets[0]!.file.monitoring;
      record(f, shop, { ...marker, service: "old-root.example.com" }); // Was a linked worker of a former root.
      lapsed(f, "replaced");
      const result = ready(f);
      expect(result.approvedPlan.forget).toEqual(new Set([shop]));
      expect(result.ops).toMatchObject([{ key: shop, action: "create", before: null, after: { ...expected, service: shop, step: "install" } }]);
      expect(result.heldServices).toEqual(new Set());
    });

    it.each(["ambiguous", "renamed", "unbound", "pending", "frozen", "same instance"])(
      "keeps the marker when the inventory does not prove the instance is gone (%s)", (why) => {
        const f = fixture();
        optOut(f, { ...marker });
        const instance = f.desired.droplets[0]!.observed!;
        f.head.config.droplets = [];
        const observed = why === "ambiguous" ? [{ ...instance, id: 9 }, { ...instance, id: 10 }]
          : why === "renamed" ? [{ ...instance, name: "renamed.example.com" }] : why === "same instance" ? [instance] : [];
        f.desired = buildDesired(f.head.config, observed);
        if (why === "unbound") f.inventory.instanceIds.delete(shop);
        if (why === "pending") f.pendingServices.add(shop);
        if (why === "frozen") f.frozen.add(shop);
        const result = ready(f);
        expect(result.approvedPlan.forget).toEqual(new Set());
        expect(result.retainedData).toEqual(new Set([shop]));
        expect(result.ops).toEqual([]);
      });

    it("keeps the marker while duplicate names hide instance IDs", () => {
      const f = fixture();
      optOut(f, { ...marker });
      const instance = f.desired.droplets[0]!.observed!;
      f.desired = buildDesired(f.head.config, [{ ...instance, id: 9 }, { ...instance, id: 10 }]);
      const result = reconstructAgentIntent(f);
      expect(result.status === "ready" ? result.approvedPlan.forget : new Set()).toEqual(new Set());
    });

    it.each([
      ["a deployed pair", { ...marker, deployed: expected }],
      ["an unfinished quiesce", { ...marker, cleanup: "quiesced" }],
      ["a retained stage without the marker", { ...marker, retained: undefined }],
      ["a nonboolean marker", { ...marker, retained: "yes" }],
    ])("refuses a retained-data record with %s", (_, entry) => {
      const f = fixture();
      optOut(f, entry as ApplyEnrollment);
      expect(reconstructAgentIntent(f)).toMatchObject({ status: "held", ops: [] });
    });
  });

  it("holds the service of a managed orphan without guessing an opt-out", () => {
    const f = fixture();
    record(f, gone, enrolled());
    const result = ready(f);
    expect(result.approvedPlan.changes.has(gone)).toBe(false);
    expect(result.ops).toEqual([]);
    expect(result.heldServices).toContain(shop);
  });

  it.each([
    { managed: true, service: shop, credentialGeneration: 0, tombstone: "false" },
    { ...enrolled(), tombstone: true, cleanup: "removed" },
    { ...enrolled(), deployed: undefined },
  ])("refuses contradictory or nonboolean inventory evidence before constructing ops", (entry) => {
    const f = fixture();
    record(f, gone, entry as ApplyEnrollment);
    f.allowlist.get(shop)!.set(gone, target);
    expect(reconstructAgentIntent(f)).toMatchObject({ status: "held", ops: [] });
  });

  it("keeps unrelated services eligible independently of a denied service", () => {
    const f = fixture(2);
    for (const c of [f.base, f.head.config]) {
      const worker = c.droplets[1]!.file;
      delete (worker.monitoring as { service?: string }).service;
      worker.owners = ["shop-team"];
    }
    const other = workerName(1);
    f.desired = desiredOf(f.head.config);
    f.allowlist.set(other, new Map([[other, { ...target, instanceId: 2 }]]));
    f.allowlist.get(shop)!.set(shop, { ...target, access: access.denied });
    const result = ready(f);
    expect(result.ops.map((op) => op.key)).toEqual([other]);
    expect(result.heldServices).toEqual(new Set([shop]));
  });

  it.each(["unchanged pair", "upgrade", "reviewed opt-out", "already removed"])("holds an independently allowed replacement with an old enrollment: %s", (caseName) => {
    const f = fixture();
    const replacement = goneInstanceId + 10;
    if (caseName === "reviewed opt-out" || caseName === "already removed") optOut(f);
    if (caseName === "already removed") {
      record(f, shop, { managed: true, service: shop, credentialGeneration: 0, tombstone: true, cleanup: "removed" });
      f.head.config.droplets = [];
      f.desired = buildDesired(f.head.config, []);
    } else {
      record(f, shop, enrolled(caseName === "upgrade" ? old : expected));
      f.desired.droplets[0]!.observed!.id = replacement;
    }
    f.allowlist.get(shop)!.set(shop, { ...target, instanceId: replacement });
    const result = ready(f);
    expect(result.ops).toEqual([]);
    expect(result.approvedPlan.changes.has(shop)).toBe(false);
    expect(result.heldServices.has(shop)).toBe(true);
    expect(result.holds.get(shop)).toBe(replacementHold(target.instanceId, replacement));
  });

  it.each([undefined, 0, 1.25])("does not cancel a wanted tombstone without a valid enrolled instance ID (%s)", (id) => {
    const f = fixture();
    record(f, shop, { ...enrolled(), tombstone: true });
    if (id === undefined) f.inventory.instanceIds.delete(shop);
    else f.inventory.instanceIds.set(shop, id);
    // Held per service: the node waits with its service, out of wanted and with no change, so nothing cancels it.
    const { approvedPlan, ops, heldServices, holds } = ready(f);
    expect(approvedPlan.wanted.has(shop)).toBe(false);
    expect(approvedPlan.changes.has(shop)).toBe(false);
    expect(heldServices.has(shop)).toBe(true);
    expect(holds.get(shop)).toBeDefined();
    expect(ops).toEqual([]);
  });

  it("does not admit apply from a snapshot lacking an enrollment ID journal", () => {
    const f = fixture();
    const { instanceIds: _missing, ...incomplete } = f.inventory;
    expect(reconstructAgentIntent({ ...f, inventory: incomplete as Input["inventory"] })).toMatchObject({ status: "held", ops: [] });
  });

  it("does not admit a new enrollment when the ID journal already has a row without ownership state", () => {
    const f = fixture();
    f.inventory.instanceIds.set(shop, target.instanceId);
    const result = ready(f);
    expect(result.heldServices.has(shop)).toBe(true);
    expect(result.ops).toEqual([]);
  });

  it("allows an unenrolled node to change its environment for its first monitoring link", () => {
    const f = fixture(2);
    const worker = f.base.droplets[1]!.file;
    delete worker.monitoring;
    worker.env = "staging";
    const result = ready(f);
    expect(result.ops.map((op) => op.key)).toEqual([shop, workerName(1)]);
    expect(result.heldServices.size).toBe(0);
  });

  it("cancels a re-opted-in node's tombstone only when its removal has not started", () => {
    const f = fixture();
    record(f, shop, { ...enrolled(), tombstone: true });
    const { approvedPlan, ops } = ready(f);
    expect(approvedPlan.wanted.has(shop)).toBe(true);
    expect(approvedPlan.changes.has(shop)).toBe(false);
    expect(ops).toEqual([]);
  });

  const bare = { managed: true, service: shop, credentialGeneration: 0, tombstone: true };
  const underWay: [string, ApplyEnrollment][] = [
    ["quiescing", { ...enrolled(), tombstone: true, cleanup: "quiescing" }], ["quiesced", { ...enrolled(), tombstone: true, cleanup: "quiesced" }],
    ["removed", { ...bare, cleanup: "removed" }], ["node-revoked", { ...bare, cleanup: "node-revoked" }]];
  it.each(underWay)("finishes a re-opted-in node's removal that is under way (%s): the removal's own op, never wanted, never cancelled", (_stage, entry) => {
    const f = fixture();
    record(f, shop, entry);
    const { approvedPlan, ops, heldServices } = ready(f);
    expect(ops).toMatchObject([{ key: shop, action: "delete", reason: "finishing the removal before reinstalling" }]);
    expect(approvedPlan.changes.get(shop)).toEqual({ kind: "remove" });
    expect(approvedPlan.wanted.has(shop)).toBe(false);
    expect(heldServices.size).toBe(0);
  });

  it("finishes a re-opted-in sibling's recorded opt-out with its service root's removal, never cancelling it", () => {
    const f = fixture(2), sibling = workerName(1);
    record(f, shop, { ...enrolled(), tombstone: true, cleanup: "quiescing" });
    record(f, sibling, { ...enrolled(), tombstone: true }, 2);
    const { approvedPlan, ops, heldServices } = ready(f);
    expect(ops.map((op) => [op.key, op.action, op.reason])).toEqual([shop, sibling].map((n) => [n, "delete", "finishing the removal before reinstalling"]));
    expect([...approvedPlan.wanted].filter((n) => n === shop || n === sibling)).toEqual([]);
    expect(heldServices.size).toBe(0);
  });

  it.each(["frozen", "denied", "revoked", "unknown"])("holds a removal under way on a re-opted-in node: %s", (why) => {
    const f = fixture();
    record(f, shop, { ...enrolled(), tombstone: true, cleanup: "quiesced", ...(why === "unknown" ? { unknown: true } : {}) });
    if (why === "frozen") f.frozen.add(shop);
    if (why === "denied" || why === "revoked") f.allowlist.get(shop)!.set(shop, { ...target, access: access[why] });
    const { approvedPlan, ops, heldServices, holds } = ready(f);
    expect(ops).toEqual([]);
    expect(holds.get(shop)).toBeDefined();
    expect(heldServices.has(shop)).toBe(true);
    expect(approvedPlan.changes.get(shop) ?? { held: true }).toMatchObject({ held: true });
  });
});

describe("buildAgentAllowlist", () => {
  const live = (...droplets: [string, number][]) => droplets.map(([name, id]) => ({ id, name, region: "nyc1", tags: [], status: "active" }));
  const seen = (...droplets: [string, number][]) => new Map(droplets.map(([name, id]) => [name, { id, status: "active" }]));
  const worker = workerName(1);

  it("binds an opted-in node to its single live instance", () => {
    const head = config(2);
    const allowlist = buildAgentAllowlist(buildDesired(head, live([shop, 101], [worker, 102])), seen([shop, 101], [worker, 102]));
    expect(allowlist).toEqual(new Map([[shop, new Map([[shop, { instanceId: 101 }], [worker, { instanceId: 102 }]])]]));
  });

  it("omits a name that two live droplets share", () => {
    const head = config(2);
    // A name-keyed observation can carry only one of them; the desired state still knows there are two.
    const desired = buildDesired(head, live([shop, 101], [shop, 103], [worker, 102]));
    expect(buildAgentAllowlist(desired, seen([shop, 103], [worker, 102]))).toEqual(new Map([[shop, new Map([[worker, { instanceId: 102 }]])]]));
  });

  it("omits a node absent from inventory", () => {
    const head = config(2);
    const desired = buildDesired(head, live([worker, 102]));
    expect(buildAgentAllowlist(desired, seen([worker, 102]))).toEqual(new Map([[shop, new Map([[worker, { instanceId: 102 }]])]]));
    // Present in the desired state but not in the live observation: nothing to bind either.
    expect(buildAgentAllowlist(buildDesired(head, live([shop, 101], [worker, 102])), seen([worker, 102])).get(shop)?.has(shop)).toBe(false);
  });

  it("omits a node whose live ID disagrees with the desired state or is not a positive ID", () => {
    const head = config(1), desired = buildDesired(head, live([shop, 101]));
    for (const id of [202, 0, -1, 1.5]) expect(buildAgentAllowlist(desired, seen([shop, id]))).toEqual(new Map());
  });

  it("omits a droplet with no monitoring opt-in", () => {
    const head = config(1);
    delete head.droplets[0]!.file.monitoring;
    expect(buildAgentAllowlist(buildDesired(head, live([shop, 101])), seen([shop, 101]))).toEqual(new Map());
  });

  describe("replacement nodes", () => {
    const enrolledOn = (desired: ReturnType<typeof buildDesired>, observed: ReturnType<typeof seen>) => {
      const f = fixture();
      record(f, shop, enrolled(), 101);
      f.desired = desired;
      f.allowlist = withTrustedFields(buildAgentAllowlist(desired, observed));
      return f;
    };

    it("holds enrolled on instance 101, live is 202, with the replacement reason and no ops", () => {
      const result = ready(enrolledOn(buildDesired(config(1), live([shop, 202])), seen([shop, 202])));
      expect(result.holds.get(shop)).toBe(
        'replacement detected: recorded instance 101, live instance 202; held until replacement support lands (see docs/monitoring-rollout.md "Replacement nodes")');
      expect(result.ops).toEqual([]);
      expect(result.approvedPlan.changes.has(shop)).toBe(false);
      expect(result.heldServices.has(shop)).toBe(true);
    });

    it("unchanged: same instance -> no ops and no hold", () => {
      const result = ready(enrolledOn(buildDesired(config(1), live([shop, 101])), seen([shop, 101])));
      expect(result.ops).toEqual([]);
      expect(result.holds).toEqual(new Map());
    });

    it.each([
      // The frozen fence is recorded first, then the installer-scope hold reports it for the node.
      ["frozen", (f: Input) => { f.frozen.add(shop); }, "agent is outside the ready, allowed installer scope"],
      // A service with an unresolved Worker activation names that cause, not a scope problem.
      ["pending", (f: Input) => { f.pendingServices.add(shop); }, ACTIVATION_PENDING],
      // Frozen and pending: held for its scope (the pending reason never hides it).
      ["frozen and pending", (f: Input) => { f.frozen.add(shop); f.pendingServices.add(shop); }, "agent is outside the ready, allowed installer scope"],
    ] as const)("keeps its own reason for a %s node on its recorded instance", (_name, mutate, reason) => {
      const f = enrolledOn(buildDesired(config(1), live([shop, 101])), seen([shop, 101]));
      mutate(f);
      const result = ready(f);
      expect(result.holds.get(shop)).toBe(reason);
      expect(result.ops).toEqual([]);
    });

    it("names the pending activation for a member its pending activation switched, so the Worker pass may resend and settle it", () => {
      const f = enrolledOn(buildDesired(config(1), live([shop, 101])), seen([shop, 101]));
      f.inventory.entries.get(shop)!.transition = { generation: 2, startedAt: now, candidate: expected };
      f.pendingServices.add(shop);
      expect(ready(f).holds.get(shop)).toBe(ACTIVATION_PENDING);
      // Without a pending activation, the switch an earlier run never journaled names that (the Worker pass adopts it).
      f.pendingServices.delete(shop);
      expect(ready(f).holds.get(shop)).toBe(SWITCH_UNJOURNALED);
      // An unknown entry (an unverified rollback) stays an unresolved recovery.
      f.inventory.entries.get(shop)!.unknown = true;
      expect(ready(f).holds.get(shop)).toBe("agent ownership, service or recovery is unresolved");
    });

    const SCOPE = "agent is outside the ready, allowed installer scope";
    const scopes = [
      ["frozen", (f: Input) => { f.frozen.add(shop); }],
      ["revoked", (f: Input) => { f.allowlist.get(shop)!.set(shop, { ...f.allowlist.get(shop)!.get(shop)!, access: { ...access.both, block: "revoked" } }); }],
      ["denied", (f: Input) => { f.allowlist.get(shop)!.set(shop, { ...f.allowlist.get(shop)!.get(shop)!, access: access.denied }); }],
      ["no grant", (f: Input) => { f.allowlist.get(shop)!.set(shop, { ...f.allowlist.get(shop)!.get(shop)!, access: access.none }); }],
      ["unknown access", (f: Input) => { f.allowlist.get(shop)!.set(shop, { ...f.allowlist.get(shop)!.get(shop)!, access: undefined }); }],
      ["missing from scope", (f: Input) => { f.allowlist.get(shop)!.delete(shop); }],
    ] as const;
    describe.each([["switched", true], ["unswitched", false]] as const)("a %s member of a pending service", (_kind, switched) => {
      it.each(scopes)("is held for its scope, never for the pending activation alone, when %s", (_name, mutate) => {
        const f = enrolledOn(buildDesired(config(1), live([shop, 101])), seen([shop, 101]));
        if (switched) f.inventory.entries.get(shop)!.transition = { generation: 2, startedAt: now, candidate: expected };
        f.pendingServices.add(shop);
        mutate(f);
        const reason = ready(f).holds.get(shop);
        expect(reason).toBe(_name === "missing from scope" ? "durable agent enrollment does not match the trusted instance scope" : SCOPE);
        expect(reason).not.toBe(ACTIVATION_PENDING);
      });
    });
    it("keeps an unowned switched member's own reason", () => {
      const f = enrolledOn(buildDesired(config(1), live([shop, 101])), seen([shop, 101]));
      f.inventory.entries.get(shop)!.transition = { generation: 2, startedAt: now, candidate: expected };
      f.inventory.entries.get(shop)!.managed = false;
      f.pendingServices.add(shop);
      expect(ready(f).holds.get(shop)).toBe("agent ownership, service or recovery is unresolved");
    });

    describe("a retained-data marker re-opted in behind a new instance", () => {
      const marker = { managed: true, service: shop, credentialGeneration: 0, tombstone: true, cleanup: "retained", retained: true } as const;
      const reopted = () => {
        const f = enrolledOn(buildDesired(config(1), live([shop, 202])), seen([shop, 202]));
        delete f.base.droplets[0]!.file.monitoring;
        record(f, shop, { ...marker }, 101);
        return f;
      };

      it.each([
        ["frozen", (f: Input) => { f.frozen.add(shop); }],
        ["pending", (f: Input) => { f.pendingServices.add(shop); }],
      ] as const)("is held with the retained-marker reason, not the replacement reason, while %s", (_name, mutate) => {
        const f = reopted();
        mutate(f);
        const result = ready(f);
        expect(result.holds.get(shop)).toBe("retained marker cannot be cleared yet: frozen, pending, unbound or ambiguous observation");
        expect(result.holds.get(shop)).not.toMatch(/replacement detected/);
        expect(result.ops).toEqual([]);
        expect(result.approvedPlan.forget).toEqual(new Set());
      });

      it("installs fresh on the new instance once nothing blocks the marker", () => {
        const result = ready(reopted());
        expect(result.approvedPlan.forget).toEqual(new Set([shop]));
        expect(result.ops).toMatchObject([{ key: shop, action: "create", before: null, after: { step: "install" } }]);
        expect(result.holds).toEqual(new Map());
      });
    });

    it("keeps its own reason for a duplicated name", () => {
      // Two live droplets of one name are a desired-state error: the whole intent holds, not a replacement.
      expect(reconstructAgentIntent(enrolledOn(buildDesired(config(1), live([shop, 101], [shop, 202])), seen([shop, 202]))))
        .toEqual({ status: "held", reason: "post-provision desired state has errors", ops: [] });
    });
  });

  it("scopes a first install once the other trusted inputs are added", () => {
    const f = fixture();
    f.desired = buildDesired(f.head.config, live([shop, 101]));
    f.allowlist = withTrustedFields(buildAgentAllowlist(f.desired, seen([shop, 101])));
    const result = ready(f);
    expect(result.ops).toMatchObject([{ key: shop, action: "create" }]);
    expect(result.holds).toEqual(new Map());
  });
});

function applierFakes(plan: ReturnType<typeof ready>) {
  const calls: string[] = [], stored = new Map(plan.approvedPlan.inventory);
  let clock = now;
  const services = new Map<string, ServiceRollout>();
  for (const [node, change] of plan.approvedPlan.changes) {
    if (change.kind === "deploy") services.set(change.config.service, { service: change.config.service, generation: 4, state: "prepared", heldOut: [], cohort: [node] });
  }
  const deps: AgentApplyDeps = {
    mode: "apply", approvedPlan: async () => plan.approvedPlan,
    recheck: async (nodes) => ({ head: sha, rolloutAllowed: true, frozen: new Set(),
      access: new Map(nodes.map((n) => [n, { ...access.derived, revision: "fixture" }])) }),
    now: () => clock,
    transportEvidence: (reply) => (reply as RemoteStatus & { proof?: { switchedAt: number } }).proof,
    heartbeat: async ({ node, service, ready: state }) => {
      calls.push("heartbeat");
      return { node, service, ...state, authenticated: true, at: ++clock };
    },
    worker: {
      services, prepared: (node) => services.get(shop)?.state === "prepared" && services.get(shop)!.cohort.includes(node),
      activate: async (node, proof) => { expect(node).toBe(shop); expect(proof).toEqual({ bootId: "ready-boot", switchedAt: now }); calls.push("activate"); services.get(shop)!.state = "activated"; },
      restore: async () => { throw Error("unexpected restore"); },
    },
    inventory: {
      save: async (node, entry) => { calls.push(entry.tombstone ? "save-tombstone" : "journal"); stored.set(node, entry); },
      commitCohort: async ({ service, generation, approvedSha, members }) => {
        expect([service, generation, approvedSha]).toEqual([shop, 4, sha]);
        for (const { node, expected: journal, entry } of members) {
          expect(stored.get(node)?.transition).toEqual(journal);
          stored.set(node, entry);
        }
        calls.push("commit");
        return "committed";
      },
      clear: async (node) => { calls.push("clear"); stored.delete(node); },
    },
    cleanup: {
      quiesce: async () => { calls.push("quiesce"); },
      revokeNode: async () => { calls.push("revoke-node"); },
      reconcileDerived: async (_node, seen, operation) => { expect(seen.revision).toBe("fixture"); calls.push(operation); },
    },
  };
  const remote: Remote = { run: async (node, operation, payload) => {
    expect(node).toBe(shop);
    calls.push(operation);
    if (operation === "status" || operation === "remove") return { ok: true };
    if (operation !== "install") throw Error("unexpected operation");
    expect(payload).toMatchObject({ ...expected, arch: "linux-amd64", sha256: digest });
    return { ok: true, current: { ...expected, active: true, bootId: "ready-boot" }, proof: { switchedAt: clock } };
  } };
  return { stored, calls, apply: (ops = plan.ops) => createAgentApplier(deps).applyAgents(ops, remote) };
}

describe("compatibility with createAgentApplier", () => {
  it("admits a pinned install and commits it only after fake heartbeat and activation", async () => {
    const plan = ready(fixture());
    const f = applierFakes(plan);
    const result = await f.apply();
    expect(result.failed).toEqual([]);
    expect(result.applied).toEqual(plan.ops);
    expect(f.calls).toEqual(["status", "journal", "install", "heartbeat", "activate", "commit"]);
    expect(f.stored.get(shop)?.deployed).toEqual(expected);
  });

  it("admits an exact reviewed removal with a durable tombstone before quiesce and revocation after removal", async () => {
    const f = fixture();
    optOut(f);
    const plan = ready(f), app = applierFakes(plan);
    expect((await app.apply()).applied).toEqual(plan.ops);
    expect(app.calls).toEqual(["save-tombstone", "save-tombstone", "quiesce", "save-tombstone", "remove", "save-tombstone", "revoke-node", "save-tombstone", "revoke", "clear"]);
    expect(app.stored.has(shop)).toBe(false);
  });

  it("persists held opt-out without remote contact or revocation", async () => {
    const f = fixture();
    optOut(f);
    f.frozen.add(shop);
    const app = applierFakes(ready(f));
    expect((await app.apply()).applied).toEqual([]);
    expect(app.calls).toEqual(["save-tombstone"]);
    expect(app.stored.get(shop)?.tombstone).toBe(true);
  });

  it("refuses report translation, tampering and duplicate ops before any fake writes", async () => {
    const plan = ready(fixture());
    const [op] = plan.ops;
    for (const ops of [[], [{ ...op!, action: "report" as const, heldAction: "create" as const }], [{ ...op!, after: null }], [op!, op!]]) {
      const f = applierFakes(plan);
      expect((await f.apply(ops)).failed).toHaveLength(1);
      expect(f.calls).toEqual([]);
    }
  });
});
