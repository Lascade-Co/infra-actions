// Installer grant records through the production Cloudflare provider: the rollout switch, the record written
// right after a confirmed attachment, emergency revocation, unrecorded links and the removal path.
// Synthetic account and Monitoring state only; no real inventory, policy or remote service.
import { describe, expect, it } from "vitest";
import { ATTACH_UNCONFIRMED, ATTACH_UNRECORDED } from "../../src/cloudflare/apply.js";
import { cloudflareClient, createCloudflareProvider, REVOCATION_UNRECORDED, type CloudflareInstallerDeps } from "../../src/cloudflare/index.js";
import { INSTALLER_HOLDS, installerAccess, InstallerReadShare, installerView, RECORD_HOLDS } from "../../src/cloudflare/installer-inventory.js";
import type { AccessApp, AccessPolicy, CloudflareObserved } from "../../src/cloudflare/types.js";
import { optedOut, type DesiredState } from "../../src/core/desired.js";
import type { AccountConfig, InfraConfig } from "../../src/core/model.js";
import { isChange, type ModulePlan, type PlanOp, type RunContext } from "../../src/core/plan.js";
import { freezeOps } from "../../src/engine.js";
import { deleteInstallerRecord, installerFile, putDetachingRecord, readInstallerRecords, type InstallerRecord } from "../../src/monitoring/installer-records.js";
import type { ApplyEnrollment } from "../../src/monitoring/apply-agents.js";
import { AGENT_TRANSPORT_AVAILABLE, TRANSPORT_CLOSED_HOLD } from "../../src/monitoring/index.js";
import { AGENT_GUARD_REASON } from "../../src/monitoring/plan.js";
import { createProductionMonitoringDeps, freshInstallerAccess, removalCleanup, removalStorage } from "../../src/monitoring/production.js";
import { INSTALLER_TOKEN } from "../../src/monitoring/resolve.js";
import { StateBranchError, type StateBranch, type StateTx } from "../../src/monitoring/state-branch.js";
import { apiPolicyDefaults, CF_TOKEN, desiredFor, droplet, FakeCloudflare, testAccount, testContext } from "./fake.js";

const A = "a.example.com", SSH_A = "ssh-a.example.com", B = "b.example.com", SSH_B = "ssh-b.example.com";
const INSTALLER = "00000000-0000-4000-8000-0000000001aa";
const POLICY = "00000000-0000-4000-8000-0000000001bb";
const OTHER = "00000000-0000-4000-8000-0000000001cc";
const token = (id: string) => ({ service_token: { token_id: id } });
const reusable = (id = POLICY): AccessPolicy => ({ id, name: "shared agent access", decision: "non_identity", reusable: true, include: [token(INSTALLER)] });

/** In-memory Monitoring state: one commit per transaction that writes, as the real store. */
class MemState implements StateBranch {
  files = new Map<string, unknown>();
  writable = true;
  commits = 0;
  reads = 0;
  failPut?: (path: string) => boolean;
  failList = false;
  async read(path: string) {
    this.reads++;
    return structuredClone(this.files.get(path));
  }
  async list(prefix: string) {
    this.reads++;
    if (this.failList) throw new StateBranchError("unknown", "synthetic read failure");
    return [...this.files.keys()].filter((p) => p.startsWith(prefix) && p.endsWith(".json")).sort();
  }
  async transaction<T>(body: (tx: StateTx) => Promise<T>): Promise<T> {
    const staged = new Map<string, unknown>();
    const tx: StateTx = {
      get: async (p) => structuredClone(staged.has(p) ? (staged.get(p) ?? undefined) : this.files.get(p)),
      put: async (p, v) => {
        if (!this.writable) throw new StateBranchError("readonly", "read-only");
        if (this.failPut?.(p)) throw new StateBranchError("unknown", "synthetic write failure");
        staged.set(p, structuredClone(v));
      },
      delete: async (p) => {
        if (!this.writable) throw new StateBranchError("readonly", "read-only");
        staged.set(p, null);
      },
    };
    const result = await body(tx);
    if (staged.size) {
      this.commits++;
      for (const [p, v] of staged) v === null ? this.files.delete(p) : this.files.set(p, v);
    }
    return result;
  }
  record(node: string) {
    return this.files.get(installerFile(node)) as InstallerRecord | undefined;
  }
}

/** fleet: the account's monitoring section (the fleet pin), present whenever monitoring is in use. */
function account(fleet = true): AccountConfig {
  const base = testAccount();
  return { ...base, cloudflare: { ...base.cloudflare, service_tokens: { ...base.cloudflare.service_tokens, [INSTALLER_TOKEN]: INSTALLER } },
    oneuptime: { url: "https://status.example.com", project_id: "p", team_id: "t", probes: {}, mode: "apply" },
    ...(fleet ? { monitoring: { agent: { version: "1.2.3" } } } : {}) };
}
function fake(...extra: string[]) {
  const f = new FakeCloudflare();
  f.droplets = [droplet(1, A, "blr1", "10.0.1.2", ["env-staging", "ci-deploy"]), ...extra.map((n, i) => droplet(2 + i, n, "blr1", `10.0.1.${3 + i}`, ["env-staging", "ci-deploy"]))];
  f.reusablePolicies[POLICY] = reusable();
  return f;
}
const live = (f: FakeCloudflare, host = SSH_A) => f.apps.find((a) => a.domain === host)!;
const linked = (f: FakeCloudflare, host = SSH_A) => (live(f, host).policies ?? []).some((p) => p.id === POLICY);
const ssh = (ops: PlanOp[], host = SSH_A) => ops.filter((op) => op.kind === "access-app" && op.key.startsWith(host));
const notes = (p: ModulePlan) => p.diagnostics.filter((d) => d.code.startsWith("cloudflare-installer")).map((d) => d.message).join("\n");
const approvedRun = { approvedSha: "a".repeat(40), head: {} as InfraConfig, baseUnavailable: "none" as const };

interface Opts {
  /** The account has the fleet pin (default true). */
  fleet?: boolean;
  /** Opted-in nodes (monitoring intent and a derived grant). Default: A. */
  want?: string[];
  rollout?: boolean;
  /** Whether the agent transport is open (CloudflareInstallerDeps.transportAvailable). Default true: these tests
   * exercise the grant itself; this build ships it closed (AGENT_TRANSPORT_AVAILABLE). */
  transport?: boolean;
  run?: boolean;
  state?: StateBranch | undefined;
  /** Whether the provider is given installer deps at all. */
  deps?: boolean;
  fetch?: RunContext["fetch"];
  /** An input the state needs is absent (CloudflareInstallerDeps.missing). */
  missing?: string;
  /** A check run (read-only, no writes) instead of an apply. */
  check?: boolean;
  /** Edge-only nodes: monitoring on, no agent (so no derived grant). */
  edge?: string[];
  /** The run's installer read, shared with the monitoring inventory (CloudflareInstallerDeps.share). */
  share?: InstallerReadShare;
  /** Monitoring state opens for observe, then rejects from the given call on (a reader that fails at apply time). */
  stateRejectsFrom?: number;
}

/** Observe, plan (frozen as the engine does) and, on request, apply through the production provider. */
async function run(f: FakeCloudflare, state: MemState | undefined, o: Opts = {}) {
  const acct = account(o.fleet ?? true);
  const desired: DesiredState = desiredFor(f, acct);
  for (const d of desired.droplets) {
    if (o.edge?.includes(d.name)) {
      d.derivedInstaller = false;
      d.monitoring = { needsAgent: false } as NonNullable<typeof d.monitoring>;
      continue;
    }
    if (!(o.want ?? [A]).includes(d.name)) continue;
    d.derivedInstaller = true;
    d.monitoring = {} as NonNullable<typeof d.monitoring>;
  }
  const ctx: RunContext = { ...testContext(f, acct, !o.check), ...(o.fetch ? { fetch: o.fetch } : {}), ...(o.run ?? true ? { run: approvedRun } : {}) };
  let stateCalls = 0;
  const deps: CloudflareInstallerDeps = { rolloutEnabled: o.rollout ?? true, transportAvailable: o.transport ?? true, state: async () => {
    stateCalls++;
    if (o.stateRejectsFrom !== undefined && stateCalls >= o.stateRejectsFrom) throw new StateBranchError("unknown", "synthetic: the branch could not be read");
    return "state" in o ? o.state : state;
  },
    ...(o.missing ? { missing: o.missing } : {}), ...(o.share ? { share: o.share } : {}) };
  const provider = createCloudflareProvider(ctx, o.deps === false ? {} : { installer: deps });
  const observed: CloudflareObserved = await provider.observe(desired);
  const plan = freezeOps(provider.diff(desired, observed), new Set(desired.droplets.filter((d) => d.frozen).map((d) => d.name)));
  const ready = plan.ops.filter((op) => isChange(op) && !op.pending);
  return { desired, observed, plan, ready, stateCalls: () => stateCalls, apply: () => provider.apply(ready, observed) };
}

/** A node whose route exists (a legacy apply made it), then attached and recorded by a switched-on apply. */
async function attached(...extra: string[]) {
  const f = fake(...extra);
  const state = new MemState();
  expect((await (await run(f, state, { want: [] })).apply()).failed).toEqual([]);
  const r = await run(f, state, { want: [A, ...extra] });
  expect((await r.apply()).failed).toEqual([]);
  return { f, state };
}

describe("installer grants: the rollout switch", () => {
  it("switch off: no new grant, the derived grant is held with the closed guard named, and nothing is recorded", async () => {
    const f = fake();
    const state = new MemState();
    expect((await (await run(f, state, { want: [] })).apply()).failed).toEqual([]);
    const r = await run(f, state, { rollout: false });
    expect(JSON.stringify(r.plan.ops)).not.toContain(POLICY);
    expect(notes(r.plan)).toContain(AGENT_GUARD_REASON);
    expect((await r.apply()).failed).toEqual([]);
    expect(linked(f)).toBe(false);
    expect(state.files.size).toBe(0);
  });

  it("switch on but the agent transport closed (a build without it): no attach, no record write, the grant held with the cause named", async () => {
    // This build has the transport (PR 2); the closed branch stays, reached through CloudflareInstallerDeps.transportAvailable.
    expect(AGENT_TRANSPORT_AVAILABLE).toBe(true);
    for (const check of [false, true]) {
      const f = fake();
      const state = new MemState();
      expect((await (await run(f, state, { want: [] })).apply()).failed).toEqual([]);
      const before = state.commits;
      const r = await run(f, state, { transport: false, check });
      expect(JSON.stringify(r.plan.ops)).not.toContain(POLICY);
      expect(r.ready.filter((op) => op.ids?.["installerAttach"])).toEqual([]);
      expect(notes(r.plan)).toContain(`SSH: add ${INSTALLER_TOKEN} (needed by monitoring): held: ${TRANSPORT_CLOSED_HOLD}`);
      expect(r.plan.diagnostics.filter((d) => d.level === "error")).toEqual([]);
      if (!check) expect((await r.apply()).failed).toEqual([]);
      expect(linked(f)).toBe(false);
      expect(state.commits).toBe(before);
      expect(state.files.size).toBe(0);
    }
  });

  it("shares the installer attaches it plans with the monitoring plan of the same round, in apply and check", async () => {
    const f = fake();
    const state = new MemState();
    expect((await (await run(f, state, { want: [] })).apply()).failed).toEqual([]);
    for (const check of [false, true]) {
      const share = new InstallerReadShare();
      const r = await run(f, state, { share, check });
      expect(r.plan.ops.filter((op) => op.ids?.["installerAttach"] !== undefined).map((op) => op.droplet)).toEqual([A]);
      expect([...share.attaching() ?? []]).toEqual([A]);
      // A new round starts empty: last round's plan is never used again.
      share.begin();
      expect(share.attaching()).toBeUndefined();
    }
    // Nothing attaches with the switch off, so nothing is shared as attaching.
    const off = new InstallerReadShare();
    await run(f, state, { share: off, rollout: false });
    expect([...off.attaching() ?? []]).toEqual([]);
  });

  it("the transport closed never blocks people changes or a recorded attachment: they proceed as with it open", async () => {
    const { f, state } = await attached();
    const files = structuredClone([...state.files]);
    f.ssh[A] = ["dev@example.com"]; // admins removed: a revocation of people's access
    const closed = await run(f, state, { transport: false });
    const open = await run(f, state);
    expect(ssh(closed.ready)).toHaveLength(1);
    expect(ssh(closed.ready)).toEqual(ssh(open.ready));
    expect((await closed.apply()).failed).toEqual([]);
    const policies = JSON.stringify(live(f).policies);
    expect(policies).toContain("dev@example.com");
    expect(policies).not.toContain("admin@example.com");
    expect(linked(f)).toBe(true);
    expect([...state.files]).toEqual(files);
  });

  it.each([
    ["no approved run", { run: false }, /no approved run/],
    ["no Monitoring state", { state: undefined }, /Monitoring state is unavailable/],
  ] as const)("holds a new grant with the switch on but %s, naming why", async (_, o, why) => {
    const f = fake();
    const state = new MemState();
    expect((await (await run(f, state, { want: [] })).apply()).failed).toEqual([]);
    const r = await run(f, state, o);
    expect(JSON.stringify(r.plan.ops)).not.toContain(POLICY);
    expect(notes(r.plan)).toMatch(why);
    expect((await r.apply()).failed).toEqual([]);
    expect(linked(f)).toBe(false);
  });

  it("holds a new grant when Monitoring state is read-only in apply, or its records cannot be read", async () => {
    const f = fake();
    const ro = new MemState();
    expect((await (await run(f, ro, { want: [] })).apply()).failed).toEqual([]);
    ro.writable = false;
    const p = await run(f, ro);
    expect(JSON.stringify(p.plan.ops)).not.toContain(POLICY);
    expect(notes(p.plan)).toMatch(/read-only/);
    const bad = new MemState();
    bad.files.set(installerFile(A), { v: 1, node: A, appId: "x", policyId: POLICY, principalId: INSTALLER, attached: true });
    const q = await run(f, bad);
    expect(JSON.stringify(q.plan.ops)).not.toContain(POLICY);
    expect(notes(q.plan)).toMatch(/installer grant records could not be read \(malformed\)/);
    expect(q.observed.installer?.view).toBeUndefined();
  });

  it("a legacy run (no monitoring on either side) opens no state and lists no Access policy: the same plan as without installer deps", async () => {
    const f = fake();
    const state = new MemState();
    const withDeps = await run(f, state, { want: [], fleet: false });
    const without = await run(f, state, { want: [], fleet: false, deps: false });
    expect(withDeps.stateCalls()).toBe(0);
    expect(withDeps.observed.installer).toBeUndefined();
    expect(withDeps.plan).toEqual(without.plan);
    expect(f.calls.some((c) => c.path.endsWith("/access/policies"))).toBe(false);
    expect((await withDeps.apply()).failed).toEqual([]);
    expect(withDeps.stateCalls()).toBe(0);
    expect(state.reads + state.commits).toBe(0);
  });
});

describe("installer grants: attach and record", () => {
  it("attaches only the verified account policy, records it in the same run, then converges", async () => {
    const f = fake();
    const state = new MemState();
    expect((await (await run(f, state, { want: [] })).apply()).failed).toEqual([]);
    const r = await run(f, state);
    const [op] = ssh(r.ready);
    expect((op!.after as { policies: unknown[] }).policies.at(-1)).toEqual({ id: POLICY, precedence: 3 });
    expect(op!.ids?.["installerAttach"]).toBe(POLICY);
    expect(JSON.stringify(r.plan.ops)).not.toContain(INSTALLER);
    expect((await r.apply()).failed).toEqual([]);
    expect(linked(f)).toBe(true);
    expect(state.record(A)).toEqual({ v: 1, node: A, appId: live(f).id, policyId: POLICY, principalId: INSTALLER, attached: true, revoked: false });
    expect(state.commits).toBe(1);
    const again = await run(f, state);
    expect(ssh(again.ready)).toEqual([]);
    expect(notes(again.plan)).toBe("");
    expect(again.observed.installer?.view?.inventory.get(A)).toMatchObject({ attached: true });
  });

  it("attaches two nodes in one apply although the account policy's read-only metadata changes after the first", async () => {
    const f = fake(B);
    const state = new MemState();
    expect((await (await run(f, state, { want: [] })).apply()).failed).toEqual([]);
    const r = await run(f, state, { want: [A, B] });
    expect(ssh(r.ready, SSH_A)).toHaveLength(1);
    expect(ssh(r.ready, SSH_B)).toHaveLength(1);
    expect((await r.apply()).failed).toEqual([]);
    expect([linked(f, SSH_A), linked(f, SSH_B)]).toEqual([true, true]);
    expect([state.record(A)?.attached, state.record(B)?.attached]).toEqual([true, true]);
  });

  it("never attaches what it cannot record: a record write that fails after the attach fails the op, and the next run holds the unrecorded link", async () => {
    const f = fake();
    const state = new MemState();
    expect((await (await run(f, state, { want: [] })).apply()).failed).toEqual([]);
    state.failPut = (p) => p === installerFile(A);
    const r = await run(f, state);
    const res = await r.apply();
    expect(res.failed.map((x) => x.error)).toEqual([ATTACH_UNRECORDED]);
    expect(linked(f)).toBe(true);
    expect(state.record(A)).toBeUndefined();
    state.failPut = undefined;

    // Never adopted, never revoked, never independent: held with a clear reason. The rest of the app is a provable
    // gate (the link is the installer policy alone), so this is a warning on the node, not a run-wide error.
    const next = await run(f, state);
    expect(notes(next.plan)).toMatch(/attached without its record in Monitoring state; remove it in Cloudflare Access/);
    expect(next.plan.diagnostics.filter((d) => d.level === "error")).toEqual([]);
    expect(next.plan.diagnostics.find((d) => d.message.includes("without its record"))?.level).toBe("warning");
    expect(ssh(next.ready)).toEqual([]);
    expect(next.observed.installer?.view?.revoked.has(A)).toBe(false);
    expect((await next.apply()).failed).toEqual([]);
    expect(state.record(A)).toBeUndefined();
    const view = next.observed.installer!.view!;
    expect(installerAccess(view, { apps: next.observed.apps, principalId: INSTALLER, zoneNames: ["example.com"] }, A)).toEqual({ hold: INSTALLER_HOLDS.unrecorded });

    // Reconciled by a person removing the link: the next apply attaches afresh and records it.
    live(f).policies = live(f).policies!.filter((p) => p.id !== POLICY);
    const fresh = await run(f, state);
    expect((await fresh.apply()).failed).toEqual([]);
    expect(linked(f)).toBe(true);
    expect(state.record(A)).toMatchObject({ attached: true, revoked: false });
  });

  it("records nothing when Cloudflare answers without the attachment", async () => {
    const f = fake();
    const state = new MemState();
    expect((await (await run(f, state, { want: [] })).apply()).failed).toEqual([]);
    const fetch: RunContext["fetch"] = async (input, init) => {
      const res = await f.fetch(input, init);
      if ((init?.method ?? "GET") !== "PUT" || !String(input).includes("/access/apps/")) return res;
      const body = await res.json() as { result: AccessApp };
      body.result.policies = body.result.policies?.filter((p) => p.id !== POLICY);
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    };
    const r = await run(f, state, { fetch });
    expect((await r.apply()).failed.map((x) => x.error)).toEqual([ATTACH_UNCONFIRMED]);
    expect(state.record(A)).toBeUndefined();
  });

  it("holds an independent grant that overlaps the attachment (an extra non-reusable policy listing the token)", async () => {
    const { f, state } = await attached();
    f.ciTokens = { staging: ["ci-staging", INSTALLER_TOKEN] };
    const r = await run(f, state);
    expect(notes(r.plan)).toMatch(/independent grant overlaps the attachment/);
    expect(ssh(r.ready)).toEqual([]);
    // The ci-deploy policy listing the token is applied by a person editing the app the same way; monitoring holds too.
    live(f).policies!.splice(0, 0, { id: "pol-ci", name: "infra-sync: ci-deploy (staging)", decision: "non_identity", include: [token(INSTALLER)], precedence: 1 });
    const view = installerView({ records: (await readInstallerRecords(state)).records, apps: f.apps, policies: [reusable()], principalId: INSTALLER, zoneNames: ["example.com"], droplets: r.desired.droplets });
    expect(installerAccess(view, { apps: f.apps, principalId: INSTALLER, zoneNames: ["example.com"] }, A)).toEqual({ hold: INSTALLER_HOLDS.overlap });
  });
});

describe("installer grants: emergency revocation", () => {
  it("a recorded attachment gone from Cloudflare becomes a revoked record; the grant is never re-added, also after a re-opt-in without removal", async () => {
    const { f, state } = await attached();
    live(f).policies = live(f).policies!.filter((p) => p.id !== POLICY); // removed in the dashboard
    const r = await run(f, state);
    expect([...r.observed.installer!.view!.newlyRevoked.keys()]).toEqual([A]);
    expect(notes(r.plan)).toMatch(/emergency revocation; access is not recreated/);
    expect(JSON.stringify(r.ready)).not.toContain(POLICY);
    expect(installerAccess(r.observed.installer!.view!, { apps: r.observed.apps, principalId: INSTALLER, zoneNames: ["example.com"] }, A))
      .toEqual({ access: { derived: false, independent: false, block: "revoked" }, hold: INSTALLER_HOLDS.revoked });
    const commits = state.commits;
    expect((await r.apply()).failed).toEqual([]);
    expect(state.commits).toBe(commits + 1);
    expect(state.record(A)).toMatchObject({ attached: true, revoked: true });
    expect(linked(f)).toBe(false);

    // Every later run: still revoked, never re-added. An opt-out then an opt-in without a completed removal changes nothing.
    for (const want of [[A], [], [A]]) {
      const next = await run(f, state, { want });
      expect(next.observed.installer?.view?.revoked.has(A)).toBe(true);
      expect(JSON.stringify(next.ready)).not.toContain(POLICY);
      expect((await next.apply()).failed).toEqual([]);
      expect(linked(f)).toBe(false);
      expect(state.record(A)).toMatchObject({ revoked: true });
    }
  });

  it("a failed, partial or ambiguous read is never a revocation", async () => {
    const { f, state } = await attached();
    const ambiguous: Array<[string, (a: AccessApp) => void]> = [
      ["app gone", (a) => { f.apps = f.apps.filter((x) => x !== a); }],
      ["unexpanded link", (a) => { a.policies = [...a.policies!.filter((p) => p.id !== POLICY), { id: OTHER } as AccessPolicy]; }],
      ["policy without an id", (a) => { a.policies = [...a.policies!.filter((p) => p.id !== POLICY), { ...reusable(), id: undefined } as AccessPolicy]; }],
      ["duplicate app id", (a) => { a.policies = a.policies!.filter((p) => p.id !== POLICY); f.apps.push({ ...structuredClone(a), domain: "ssh-z.example.com" }); }],
      ["no policies array", (a) => { delete a.policies; }],
    ];
    for (const [label, change] of ambiguous) {
      const saved = structuredClone(f.apps);
      change(live(f));
      const r = await run(f, state);
      expect([label, r.observed.installer?.view?.revoked.has(A), r.observed.installer?.view?.newlyRevoked.size]).toEqual([label, false, 0]);
      expect(JSON.stringify(r.ready)).not.toContain(POLICY);
      // (The duplicate app's own deletion is refused by the existing teardown check; only the record matters here.)
      await r.apply();
      expect([label, state.record(A)?.revoked]).toEqual([label, false]);
      f.apps = saved;
    }
    // A failed Access policies read leaves the inventory unread: observe still plans, never revoking or dropping.
    f.failWhen((c) => (c.method === "GET" && c.path.endsWith("/access/policies") ? { status: 500 } : undefined));
    const failed = await run(f, state);
    expect(failed.observed.installer?.view).toBeUndefined();
    expect(notes(failed.plan)).toMatch(/Access policies could not be read/);
    expect(state.record(A)).toMatchObject({ revoked: false });
  });

  it("an unread inventory never drops a recorded link (which a later readable run would take for a revocation)", async () => {
    const cases: Array<[string, (f: FakeCloudflare, s: MemState) => Opts]> = [
      ["records unreadable", (_, s) => { s.failList = true; return {}; }],
      ["token missing", () => ({ missing: "INFRA_GH_TOKEN" })],
      ["policies unreadable", (f) => {
        f.failWhen((c) => (c.method === "GET" && c.path.endsWith("/access/policies") ? { status: 500 } : undefined));
        return {};
      }],
    ];
    for (const [label, unread] of cases) {
      const { f, state } = await attached();
      // A opts out (the account keeps monitoring on) and its people change: the legacy SSH replacement would drop the link.
      f.ssh[A] = ["admins", "dev@example.com"];
      const r = await run(f, state, { want: [], ...unread(f, state) });
      expect([label, r.observed.installer?.view]).toEqual([label, undefined]);
      await r.apply();
      expect([label, linked(f)]).toEqual([label, true]);
      state.failList = false;
      f.failers.length = 0;
      const next = await run(f, state, { want: [] });
      expect([label, next.observed.installer?.view?.newlyRevoked.size, next.observed.installer?.view?.revoked.size]).toEqual([label, 0, 0]);
      expect(state.record(A)).toMatchObject({ attached: true, revoked: false });
    }
  });

  it("names a hold for unknown installer access, so a node is never retired around", async () => {
    const view = installerView({ records: new Map(), apps: [], policies: [reusable()], principalId: INSTALLER, zoneNames: ["example.com"], droplets: [] });
    expect(installerAccess(view, { apps: [], principalId: INSTALLER, zoneNames: ["example.com"] }, A)).toEqual({ hold: INSTALLER_HOLDS.noApp });
    expect(installerAccess(view, { apps: [], principalId: undefined, zoneNames: ["example.com"] }, A)).toEqual({ hold: INSTALLER_HOLDS.noPrincipal });
  });

  it("marks only what a fresh, complete read right before the write still shows gone", async () => {
    const { f, state } = await attached();
    const app = live(f);
    const link = app.policies!.find((p) => p.id === POLICY)!;
    app.policies = app.policies!.filter((p) => p.id !== POLICY);
    const r = await run(f, state);
    app.policies.push(link); // back before the apply: not marked
    const res = await r.apply();
    expect(res.failed).toEqual([]);
    expect(res.diagnostics).toBeUndefined();
    expect(state.record(A)).toMatchObject({ revoked: false });
  });

  it.each([
    ["the state write fails", (s: MemState) => { s.failPut = () => true; }],
    ["the state is read-only", (s: MemState) => { s.writable = false; }],
  ] as const)("a revocation that cannot be recorded (%s) holds only that node: the rest applies, nothing attaches, a deferred error names it; the next run records it", async (_, breakState) => {
    const { f, state } = await attached(B);
    // A and B are attached and recorded; only A's link is removed in the dashboard (an emergency revocation).
    live(f).policies = live(f).policies!.filter((p) => p.id !== POLICY).map((p, i) => ({ ...p, precedence: i + 1 }));
    f.ssh[A] = ["dev@example.com"]; // a people revocation on A's own app
    f.ssh[B] = ["dev@example.com"]; // and on another node's app
    const r = await run(f, state);
    expect([...r.observed.installer!.view!.newlyRevoked.keys()]).toEqual([A]);
    expect(r.plan.diagnostics.filter((d) => d.level === "error")).toEqual([]);
    expect(ssh(r.ready)).toHaveLength(1);
    expect(ssh(r.ready, SSH_B)).toHaveLength(1);
    // The plan never attaches a revoked node; a forged attach for it is held, never sent.
    const [people] = ssh(r.ready);
    const forged = { ...structuredClone(people!), ids: { ...people!.ids, installerAttach: POLICY } };
    r.ready.push(forged);
    breakState(state);
    const writes = f.writes().length;
    const res = await r.apply();
    expect(res.failed).toEqual([]);
    expect(res.applied).toEqual(expect.arrayContaining([people, ssh(r.ready, SSH_B)[0]]));
    expect(res.skipped).toContainEqual({ op: forged, reason: `held: ${REVOCATION_UNRECORDED}` });
    expect(res.diagnostics).toEqual([expect.objectContaining({ level: "error", deferred: true, code: "cloudflare-revocation-unrecorded", droplet: A,
      message: `${A}: ${REVOCATION_UNRECORDED}` })]);
    expect(f.writes().length).toBeGreaterThan(writes);
    for (const host of [SSH_A, SSH_B]) {
      const policies = JSON.stringify(live(f, host).policies);
      expect(policies).toContain("dev@example.com");
      expect(policies).not.toContain("admin@example.com");
    }
    expect(linked(f)).toBe(false);
    expect(linked(f, SSH_B)).toBe(true);
    expect(state.record(A)).toMatchObject({ attached: true, revoked: false });

    // The next run, with writable state, re-detects the revocation before any attach and records it.
    state.failPut = undefined;
    state.writable = true;
    const next = await run(f, state);
    expect([...next.observed.installer!.view!.newlyRevoked.keys()]).toEqual([A]);
    const done = await next.apply();
    expect(done.failed).toEqual([]);
    expect(done.diagnostics).toBeUndefined();
    expect(state.record(A)).toMatchObject({ attached: true, revoked: true });
    expect(linked(f)).toBe(false);
  });

  it("Monitoring state that opens for the plan but not at apply time: nothing attaches, the revocation is a deferred error, and protected writes are refused (blocking)", async () => {
    // Not contained like a failed record write, by design: with no fresh record read there is no trusted row for any
    // node, and the plan-time rows are never trusted for a protected write. The production opener caches the branch
    // observe opened (stateOpener), so apply's state() returns that same branch: this path needs a reader that fails
    // only after succeeding, which production does not have.
    const { f, state } = await attached(B);
    live(f).policies = live(f).policies!.filter((p) => p.id !== POLICY).map((p, i) => ({ ...p, precedence: i + 1 }));
    f.ssh[A] = ["dev@example.com"];
    f.ssh[B] = ["dev@example.com"];
    const r = await run(f, state, { want: [A, B], stateRejectsFrom: 2 });
    expect([...r.observed.installer!.view!.newlyRevoked.keys()]).toEqual([A]);
    const files = structuredClone([...state.files]);
    const before = { a: structuredClone(live(f)), b: structuredClone(live(f, SSH_B)) };
    const res = await r.apply();
    expect(r.stateCalls()).toBe(2);
    // The revocation is contained as Q1 says (a deferred error naming A).
    expect(res.diagnostics).toEqual([expect.objectContaining({ deferred: true, code: "cloudflare-revocation-unrecorded", droplet: A })]);
    // Both protected people writes are refused: no trusted row without the records. A failed op stops the modules after it.
    expect(res.failed.map((x) => x.error)).toEqual([expect.stringMatching(/^monitoring installer write held/), expect.stringMatching(/^monitoring installer write held/)]);
    expect(live(f)).toEqual(before.a);
    expect(live(f, SSH_B)).toEqual(before.b);
    expect(linked(f, SSH_B)).toBe(true);
    expect([...state.files]).toEqual(files);
  });

  it("apply's own detach (a detaching record) is never an emergency revocation; removal completes by deleting the record, and a re-opt-in attaches afresh", async () => {
    const { f, state } = await attached();
    // 5d's removal: the write-ahead mark, then the detach. A crash here must not read as a revocation.
    await state.transaction((tx) => putDetachingRecord(tx, A));
    live(f).policies = live(f).policies!.filter((p) => p.id !== POLICY);
    const gap = await run(f, state, { want: [] });
    expect(gap.observed.installer?.view?.revoked.has(A)).toBe(false);
    expect(gap.observed.installer?.view?.newlyRevoked.size).toBe(0);
    expect(notes(gap.plan)).not.toMatch(/emergency/);

    // An emergency revocation is cleared only by a completed removal: the removal deletes the record.
    const revoked = await attached();
    live(revoked.f).policies = live(revoked.f).policies!.filter((p) => p.id !== POLICY);
    expect((await (await run(revoked.f, revoked.state)).apply()).failed).toEqual([]);
    expect(revoked.state.record(A)).toMatchObject({ revoked: true });
    await expect(revoked.state.transaction((tx) => putDetachingRecord(tx, A))).rejects.toThrow(StateBranchError);
    await revoked.state.transaction((tx) => deleteInstallerRecord(tx, A));
    const out = await run(revoked.f, revoked.state, { want: [] });
    expect((await out.apply()).failed).toEqual([]);
    const back = await run(revoked.f, revoked.state);
    expect(ssh(back.ready)).toHaveLength(1);
    expect((await back.apply()).failed).toEqual([]);
    expect(linked(revoked.f)).toBe(true);
    expect(revoked.state.record(A)).toMatchObject({ attached: true, revoked: false });
  });
});

describe("installer grants: an unrecorded link never blocks people changes", () => {
  /** A people revocation on A's SSH app with an unrecorded installer link: it applies, the link stays exactly as it is,
   * nothing is recorded, the node's monitoring stays held and no run-wide error is raised. */
  async function revokePeople(f: FakeCloudflare, state: MemState, o: Opts) {
    const link = structuredClone(live(f).policies!.find((p) => p.id === POLICY));
    expect(link).toBeDefined();
    const files = structuredClone([...state.files]);
    expect(JSON.stringify(live(f).policies)).toContain("admin@example.com");
    f.ssh[A] = ["dev@example.com"]; // admins removed: a revocation of people's access
    const r = await run(f, state, o);
    expect(r.plan.diagnostics.filter((d) => d.level === "error")).toEqual([]);
    expect(notes(r.plan)).toMatch(/attached without its record in Monitoring state; remove it in Cloudflare Access so apply can attach and record it; its link is kept as it is .*people and group changes proceed/);
    expect(r.observed.installer?.view?.unrecorded.has(A)).toBe(true);
    const [op] = ssh(r.ready);
    expect(ssh(r.ready)).toHaveLength(1);
    expect(op!.ids?.["installerAttach"]).toBeUndefined();
    // The keep row never authorizes an attach (which would record the link): the same write turned into one is refused.
    const forged = await run(f, state, o);
    const [attach] = ssh(forged.ready);
    attach!.ids = { ...attach!.ids, installerAttach: POLICY };
    forged.ready.splice(0, forged.ready.length, attach!);
    expect((await forged.apply()).failed.map((x) => x.op)).toEqual([attach]);
    expect(JSON.stringify(live(f).policies)).toContain("admin@example.com");
    expect((await r.apply()).failed).toEqual([]);
    const policies = JSON.stringify(live(f).policies);
    expect(policies).toContain("dev@example.com");
    expect(policies).not.toContain("admin@example.com");
    // The link itself is untouched: never adopted (no record), never removed, never treated as independent.
    expect(live(f).policies!.filter((p) => p.id === POLICY)).toEqual([link]);
    expect([...state.files]).toEqual(files);
    const view = r.observed.installer!.view!;
    expect(view.revoked.has(A)).toBe(false);
    expect(installerAccess(view, { apps: r.observed.apps, principalId: INSTALLER, zoneNames: ["example.com"] }, A)).toEqual({ hold: INSTALLER_HOLDS.unrecorded });
    // And the next run converges: nothing left to change, still held, still no error.
    const again = await run(f, state, o);
    expect(ssh(again.ready)).toEqual([]);
    expect(again.plan.diagnostics.filter((d) => d.level === "error")).toEqual([]);
  }

  it("after a record write that failed right after the attach", async () => {
    const f = fake();
    const state = new MemState();
    expect((await (await run(f, state, { want: [] })).apply()).failed).toEqual([]);
    state.failPut = (p) => p === installerFile(A);
    expect((await (await run(f, state)).apply()).failed.map((x) => x.error)).toEqual([ATTACH_UNRECORDED]);
    state.failPut = undefined;
    expect([linked(f), state.record(A)]).toEqual([true, undefined]);
    await revokePeople(f, state, {});
  });

  it.each([
    ["the switch off", { rollout: false }],
    ["the agent transport closed (this build)", { transport: false }],
  ] as const)("after a link added by hand before the opt-in, with %s", async (_, o) => {
    const f = fake();
    const state = new MemState();
    expect((await (await run(f, state, { want: [] })).apply()).failed).toEqual([]);
    const app = live(f);
    app.policies = [...app.policies!, { ...apiPolicyDefaults(), ...structuredClone(f.reusablePolicies[POLICY]), precedence: app.policies!.length + 1 }];
    await revokePeople(f, state, o);
  });

  it("an unrecorded link that is not provably the installer policy alone still quarantines the app", async () => {
    const f = fake();
    const state = new MemState();
    expect((await (await run(f, state, { want: [] })).apply()).failed).toEqual([]);
    const app = live(f);
    // Not last: the app is not in the shape a recorded attachment leaves, so the rest of it proves nothing.
    app.policies = [{ ...apiPolicyDefaults(), ...structuredClone(f.reusablePolicies[POLICY]), precedence: 1 },
      ...app.policies!.map((p, i) => ({ ...p, precedence: i + 2 }))];
    f.ssh[A] = ["dev@example.com"];
    const r = await run(f, state);
    expect(ssh(r.ready)).toEqual([]);
    expect(notes(r.plan)).toMatch(/attached without its record in Monitoring state; remove it in Cloudflare Access so apply can attach and record it; pending manual cleanup/);
    expect((await r.apply()).failed).toEqual([]);
    expect(JSON.stringify(live(f).policies)).toContain("admin@example.com");
    expect(state.files.size).toBe(0);
  });
});

describe("installer grants: one opted-out definition (an agent node switched to edge-only)", () => {
  /** A's installer access as the monitoring module reads it, for A opted out entirely and for A switched to edge-only. */
  async function both(f: FakeCloudflare, state: MemState) {
    const out: unknown[] = [];
    for (const o of [{ want: [] }, { want: [], edge: [A] }] as Opts[]) {
      const r = await run(f, state, o);
      const view = r.observed.installer!.view!;
      expect(optedOut(r.desired.droplets.find((d) => d.name === A))).toBe(true);
      out.push({ held: view.heldRecords.has(A), access: installerAccess(view, { apps: r.observed.apps, principalId: INSTALLER, zoneNames: ["example.com"], droplets: r.desired.droplets }, A) });
    }
    expect(out[1]).toEqual(out[0]);
    return out[0];
  }

  it("an edge-only node no longer wants an agent: its removal can detach, complete and release its record like any opt-out", async () => {
    const { f, state } = await attached();
    // The removal's write-ahead mark, link still there: derived access, so the removal detaches it again.
    await state.transaction((tx) => putDetachingRecord(tx, A));
    expect(await both(f, state)).toEqual({ held: true, access: { access: { derived: true, independent: false } } });
    // The detach landed: no derived access, so the removal completes.
    live(f).policies = live(f).policies!.filter((p) => p.id !== POLICY).map((p, i) => ({ ...p, precedence: i + 1 }));
    expect(await both(f, state)).toEqual({ held: true, access: { access: { derived: false, independent: false } } });
    // The app is gone altogether: the detaching record is released, nothing is held.
    f.apps = f.apps.filter((a) => a.domain !== SSH_A);
    expect(await both(f, state)).toEqual({ held: false, access: { access: { derived: false, independent: false } } });
  });

  it("the definition: a node opts out when it has no monitoring or monitoring without an agent", () => {
    expect(optedOut(undefined)).toBe(true);
    expect(optedOut({ name: A } as DesiredState["droplets"][number])).toBe(true);
    expect(optedOut({ name: A, monitoring: { needsAgent: false }, derivedInstaller: false } as unknown as DesiredState["droplets"][number])).toBe(true);
    expect(optedOut({ name: A, monitoring: { needsAgent: true }, derivedInstaller: true } as unknown as DesiredState["droplets"][number])).toBe(false);
  });
});

describe("installer grants: monitoring and the Cloudflare plan agree on a node's installer access", () => {
  type Says = "trusted" | "revoked" | "held" | "unknown" | "none";
  /** What the Cloudflare plan itself decided for A (installerDecision, written apart from installerAccess): its installer
   * notes and quarantine for A, or the run-wide unread warning. */
  const planSays = (p: ModulePlan): Says => {
    const n = p.diagnostics.filter((d) => d.code.startsWith("cloudflare-installer") && (d.droplet === A || d.message.startsWith(`${SSH_A}:`) || !d.droplet))
      .map((d) => d.message).join("\n");
    return /installer inventory unavailable/.test(n) ? "unknown" : /emergency revocation/.test(n) ? "revoked" : /held/.test(n) ? "held" : "trusted";
  };
  /** The monitoring inventory's view of A: its access entry and hold. */
  const monSays = (access: { derived: boolean; block?: string } | undefined, hold: string | undefined): Says =>
    hold === INSTALLER_HOLDS.unreadable ? "unknown" : access?.block === "revoked" ? "revoked" : hold ? "held" : access?.derived ? "trusted" : "none";

  /** One plan round as the engine runs it: Cloudflare observes (and shares its read), then the monitoring inventory reads. */
  async function round(f: FakeCloudflare, state: MemState, between?: () => void) {
    const share = new InstallerReadShare();
    const r = await run(f, state, { share });
    between?.();
    const ctx = testContext(f, account(), false);
    const deps = createProductionMonitoringDeps(ctx, { INFRA_GH_TOKEN: "synthetic-infra-gh-token" }, { state: async () => state, cf: cloudflareClient(ctx), installerReads: share });
    // A rejected inventory read holds every monitoring row (the provider's stateUnreadable): unknown access.
    const inv = await deps.inventory!([A], r.desired).catch(() => undefined);
    return [planSays(r.plan), inv ? monSays(inv.access.get(A), inv.holds?.get(A)) : "unknown"];
  }

  const removeLink = (f: FakeCloudflare) => { live(f).policies = live(f).policies!.filter((p) => p.id !== POLICY).map((p, i) => ({ ...p, precedence: i + 1 })); };
  const putLink = (f: FakeCloudflare) => {
    const app = live(f);
    app.policies = [...app.policies!, { ...apiPolicyDefaults(), ...structuredClone(f.reusablePolicies[POLICY]), precedence: app.policies!.length + 1 }];
  };
  const cases: Array<[string, Says, (w: { f: FakeCloudflare; state: MemState }) => Promise<void> | void, ((w: { f: FakeCloudflare; state: MemState }) => void)?]> = [
    ["a recorded attachment", "trusted", () => {}],
    ["a newly revoked attachment", "revoked", ({ f }) => removeLink(f)],
    ["a recorded revocation", "revoked", async ({ f, state }) => { removeLink(f); expect((await (await run(f, state)).apply()).failed).toEqual([]); }],
    ["a revoked grant re-added by hand", "revoked", async ({ f, state }) => { removeLink(f); await (await run(f, state)).apply(); putLink(f); }],
    ["an unrecorded link", "held", async ({ state }) => { await state.transaction((tx) => deleteInstallerRecord(tx, A)); }],
    ["a record that does not match", "held", ({ state }) => { state.files.set(installerFile(A), { ...state.record(A)!, policyId: OTHER }); }],
    ["a detaching record", "held", async ({ state }) => { await state.transaction((tx) => putDetachingRecord(tx, A)); }],
    ["unreadable records", "unknown", ({ state }) => { state.failList = true; }],
    ["unreadable policies", "unknown", ({ f }) => { f.failWhen((c) => (c.method === "GET" && c.path.endsWith("/access/policies") ? { status: 500 } : undefined)); }],
    // Two separate reads could disagree here; the shared one cannot.
    ["a policies read that fails for Cloudflare only", "unknown", ({ f }) => {
      f.failWhen((c) => (c.method === "GET" && c.path.endsWith("/access/policies") ? { status: 500 } : undefined));
    }, ({ f }) => { f.failers.length = 0; }],
    ["a link removed between the two modules' reads", "trusted", () => {}, ({ f }) => removeLink(f)],
    // The plan decides overlap from the checkout's ssh list; the live app does not list the token yet.
    ["an independent grant added in the checkout next to the attachment", "held", ({ f }) => { f.ssh[A] = ["admins", `token:${INSTALLER_TOKEN}`]; }],
    // The plan verifies the whole app before it may write it; the link alone is still the installer policy.
    ["an app edited by hand out of the recorded shape", "held", ({ f }) => { live(f).session_duration = "12h"; }],
  ];
  it.each(cases)("%s: both say %s", async (_, says, setup, between) => {
    const w = await attached();
    await setup(w);
    expect(await round(w.f, w.state, between && (() => between(w)))).toEqual([says, says]);
  });
});

describe("installer grant records", () => {
  it("refuses an invalid record, an unsafe file name and a revocation without an attachment", async () => {
    const good: InstallerRecord = { v: 1, node: A, appId: "app-1", policyId: POLICY, principalId: INSTALLER, attached: true, revoked: false };
    const bad: Array<[string, unknown]> = [
      [installerFile(A), { ...good, extra: 1 }],
      [installerFile(A), { ...good, node: B }],
      [installerFile(A), { ...good, attached: false, revoked: true }],
      [installerFile(A), { ...good, policyId: INSTALLER }],
      [installerFile(A), { ...good, appId: "../x" }],
      ["installer/nested/a.example.com.json", good],
      ["installer/A.example.com.json", { ...good, node: "A.example.com" }],
    ];
    for (const [path, value] of bad) {
      const s = new MemState();
      s.files.set(path, value);
      await expect(readInstallerRecords(s)).rejects.toMatchObject({ code: "malformed" });
    }
    const s = new MemState();
    s.files.set(installerFile(A), good);
    s.files.set(installerFile(B), { ...good, node: B, revoked: true });
    const read = await readInstallerRecords(s);
    expect([...read.records.keys()]).toEqual([A, B]);
    expect([...read.revoked]).toEqual([B]);
  });
});

describe("installer grants: review fixes", () => {
  const P2 = "00000000-0000-4000-8000-0000000001dd";
  const OTHER_TOKEN = "00000000-0000-4000-8000-000000000104";
  const errors = (p: ModulePlan) => p.diagnostics.filter((d) => d.level === "error");
  const routed = async (...extra: string[]) => {
    const f = fake(...extra);
    const state = new MemState();
    expect((await (await run(f, state, { want: [] })).apply()).failed).toEqual([]);
    return { f, state };
  };

  it("never attaches from a detaching record, nor from one naming another policy than the single discovered one", async () => {
    // Two installer-shaped account policies: no new grant (ambiguous), with or without a forged detaching record.
    const { f, state } = await routed();
    f.reusablePolicies[P2] = reusable(P2);
    const none = await run(f, state);
    expect(JSON.stringify(none.ready)).not.toMatch(new RegExp(`${POLICY}|${P2}`));
    const forged = { v: 1, node: A, appId: live(f).id, policyId: P2, principalId: INSTALLER, attached: false, revoked: false };
    state.files.set(installerFile(A), forged);
    const r = await run(f, state);
    expect(JSON.stringify(r.ready)).not.toMatch(new RegExp(`${POLICY}|${P2}`));
    expect(notes(r.plan)).toContain(RECORD_HOLDS.detaching);
    expect(errors(r.plan)).toEqual([]);
    expect((await r.apply()).failed).toEqual([]);
    expect([linked(f), (live(f).policies ?? []).some((p) => p.id === P2)]).toEqual([false, false]);
    expect(state.record(A)).toEqual(forged);
    expect(installerAccess(r.observed.installer!.view!, { apps: r.observed.apps, principalId: INSTALLER, zoneNames: ["example.com"] }, A))
      .toEqual({ hold: INSTALLER_HOLDS.detaching });

    // One installer policy: a detaching record naming it still never attaches (that state only moves toward removal).
    delete f.reusablePolicies[P2];
    state.files.set(installerFile(A), { ...forged, policyId: POLICY });
    const one = await run(f, state);
    expect(JSON.stringify(one.ready)).not.toContain(POLICY);
    expect(notes(one.plan)).toContain(RECORD_HOLDS.detaching);
    // Without the record, the same account attaches the one policy (the positive case).
    state.files.delete(installerFile(A));
    const fresh = await run(f, state);
    expect(ssh(fresh.ready)[0]?.ids?.["installerAttach"]).toBe(POLICY);
  });

  it("holds an attached record that does not name the one account policy and the node's one SSH app", async () => {
    const { f, state } = await attached();
    const good = state.record(A)!;
    for (const [label, change] of [
      ["another app id", () => state.files.set(installerFile(A), { ...good, appId: "app-other" })],
      ["a second installer policy", () => { f.reusablePolicies[P2] = reusable(P2); }],
    ] as const) {
      change();
      const r = await run(f, state);
      expect([label, notes(r.plan)]).toEqual([label, expect.stringContaining(RECORD_HOLDS.mismatch)]);
      expect([label, r.observed.installer?.view?.inventory.has(A), r.observed.installer?.view?.revoked.has(A)]).toEqual([label, false, false]);
      // The live link is exactly the installer policy alone on the one app: the gate stays provable, a warning only.
      if (label === "a second installer policy") expect(errors(r.plan)).toEqual([]);
      expect(installerAccess(r.observed.installer!.view!, { apps: r.observed.apps, principalId: INSTALLER, zoneNames: ["example.com"] }, A))
        .toEqual({ hold: INSTALLER_HOLDS.mismatch });
      state.files.set(installerFile(A), good);
      delete f.reusablePolicies[P2];
    }
  });

  it("an unread inventory raises no run-wide error where no link could be the installer grant, in apply and in check", async () => {
    const { f, state } = await routed(B);
    // B never opted in; its SSH app links a reusable policy for another service token.
    live(f, SSH_B).policies!.push({ id: "pol-other", name: "other service access", decision: "non_identity", reusable: true, include: [token(OTHER_TOKEN)], precedence: 9 });
    for (const check of [false, true]) {
      const r = await run(f, state, { want: [A], missing: "INFRA_GH_TOKEN", check });
      expect([check, r.observed.installer?.view]).toEqual([check, undefined]);
      expect([check, errors(r.plan)]).toEqual([check, []]);
    }
  });

  it("the unread-inventory error names its cause and fix (no values) where a link could be the installer grant", async () => {
    const { f, state } = await attached();
    f.ssh[A] = ["admins", "dev@example.com"];
    const r = await run(f, state, { want: [], missing: "INFRA_GH_TOKEN" });
    const [err] = errors(r.plan);
    expect(err?.message).toMatch(/Cause: the installer inventory could not be read \(Monitoring state could not be read \(INFRA_GH_TOKEN is not set\)\); its links are kept, not dropped\. Fix: restore the read/);
    expect(err?.message).not.toContain(POLICY);
    expect(err?.message).not.toContain(INSTALLER);
  });

  it.each([true, false])("the unread-inventory error names its cause and fix for an opted-in node with a recorded grant (transport open: %s)", async (transport) => {
    const { f, state } = await attached();
    const r = await run(f, state, { missing: "INFRA_GH_TOKEN", transport });
    const [err, ...more] = errors(r.plan);
    expect(more).toEqual([]);
    expect(err?.message).toMatch(/^ssh-a\.example\.com: missing or unverifiable Access gate;.* Cause: the installer inventory could not be read \(Monitoring state could not be read \(INFRA_GH_TOKEN is not set\)\); its links are kept, not dropped\. Fix: restore the read/);
    expect(err?.message).not.toContain("agent transport");
    expect(err?.message).not.toContain(POLICY);
    expect(err?.message).not.toContain(INSTALLER);
    // A readable run has no error at all.
    expect(errors((await run(f, state, { transport })).plan)).toEqual([]);
  });

  it("checks the record against the discovered policy and app before revocation: a mismatched record is held, never marked revoked", async () => {
    const { f, state } = await routed(B);
    expect((await (await run(f, state, { want: [A] })).apply()).failed).toEqual([]);
    const good = state.record(A)!;
    expect(good.attached).toBe(true);
    expect(linked(f, SSH_B)).toBe(false);
    // A forged attached record naming another existing app (B's, which has no installer link).
    const forged = { ...good, appId: live(f, SSH_B).id };
    state.files.set(installerFile(A), forged);
    const r = await run(f, state, { want: [A] });
    expect(r.observed.installer?.view?.revoked.has(A)).toBe(false);
    expect(r.observed.installer?.view?.newlyRevoked.size).toBe(0);
    expect(notes(r.plan)).toContain(RECORD_HOLDS.mismatch);
    expect(errors(r.plan)).toEqual([]);
    expect(installerAccess(r.observed.installer!.view!, { apps: r.observed.apps, principalId: INSTALLER, zoneNames: ["example.com"] }, A))
      .toEqual({ hold: INSTALLER_HOLDS.mismatch });
    expect((await r.apply()).failed).toEqual([]);
    expect(state.record(A)).toEqual(forged);
    expect(linked(f)).toBe(true);
  });

  it.each([
    ["the switch off", { rollout: false }],
    ["no approved run", { run: false }],
  ] as const)("keeps a verified attachment as it is with %s, and people changes on its app proceed as with the switch on", async (_, o) => {
    const { f, state } = await attached();
    f.ssh[A] = ["dev@example.com"]; // admins removed: a revocation of people's access
    const on = await run(f, state);
    const off = await run(f, state, o);
    expect(ssh(on.ready)).toHaveLength(1);
    expect(ssh(off.ready)).toEqual(ssh(on.ready));
    expect(notes(off.plan)).not.toMatch(/held/);
    expect((await off.apply()).failed).toEqual([]);
    expect(linked(f)).toBe(true);
    expect(JSON.stringify(live(f).policies)).toContain("dev@example.com");
    expect(state.record(A)).toMatchObject({ attached: true, revoked: false });
  });
});

describe("installer grants: single-node removal (the applier's grant step)", () => {
  const errors = (p: ModulePlan) => p.diagnostics.filter((d) => d.level === "error");
  const never = async (): Promise<never> => { throw new Error("not this step"); };
  /** The production grant step, over the fake account through the real Cloudflare client. */
  function grantStep(f: FakeCloudflare, state: MemState, rolloutEnabled = true, transportAvailable = true) {
    const cf = cloudflareClient(testContext(f, account()));
    const cleanup = removalCleanup({ credentials: { revokeFirst: never }, deploy: never, committed: never, serving: never, held: new Set(),
      operator: { origin: "https://operator.example.test", readToken: "r", fetch: never }, rolloutEnabled, transportAvailable,
      installer: { state, cf, principalId: INSTALLER, zoneNames: ["example.com"] }, now: () => 0, sleep: async () => {} });
    const access = async (want: string[] = []) => {
      const desired = (await run(f, state, { want })).desired;
      return (await freshInstallerAccess({ state, cf, principalId: INSTALLER, zoneNames: ["example.com"], droplets: desired.droplets })([A])).get(A);
    };
    return { cleanup, access };
  }
  /** The rollout journal's completion commit (the node leaves node-revoked), through removalStorage. */
  async function complete(state: MemState, to: Partial<ApplyEnrollment> | undefined) {
    const storage = removalStorage(state, A);
    await storage.transaction(async (tx) => tx.put("rollout-v1", { agents: { [A]: { managed: true, service: A, cleanup: "node-revoked" } } }));
    await storage.transaction(async (tx) => tx.put("rollout-v1", { agents: to ? { [A]: { managed: true, service: A, ...to } } : {} }));
  }

  it("detaches with the write-ahead mark in the same call, raises no run-wide error before or after, and the completion commit deletes the record", async () => {
    const { f, state } = await attached();
    const out = await run(f, state, { want: [] });
    expect(errors(out.plan)).toEqual([]);
    const { cleanup, access } = grantStep(f, state);
    const seen = await access();
    expect(seen).toMatchObject({ derived: true, independent: false, revision: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const writes = f.writes().length;
    const local = live(f).policies!.filter((p) => p.id !== POLICY).map(({ id, name, decision, include }) => ({ id, name, decision, include }));
    await cleanup.reconcileDerived(A, seen!, "revoke");
    expect(f.writes().length).toBe(writes + 1);
    expect(linked(f)).toBe(false);
    // Only the installer link leaves: the app's own people and CI policies stay as they were.
    expect(live(f).policies!.map(({ id, name, decision, include }) => ({ id, name, decision, include }))).toEqual(local);
    expect(state.record(A)).toMatchObject({ attached: false, revoked: false });
    // The detached state is the removal's own: no emergency revocation, no run-wide error, nothing planned on the app.
    const after = await run(f, state, { want: [] });
    expect(errors(after.plan)).toEqual([]);
    expect(after.observed.installer?.view?.revoked.has(A)).toBe(false);
    expect(notes(after.plan)).not.toMatch(/emergency/);
    expect(await access()).toEqual({ derived: false, independent: false, revision: expect.any(String) });
    // A retry after a lost reply is a no-op.
    await cleanup.reconcileDerived(A, (await access())!, "revoke");
    expect(f.writes().length).toBe(writes + 1);
    // Completion (cleared or retained) deletes the record in the same commit; a later opt-in starts fresh.
    const commits = state.commits;
    await complete(state, { cleanup: "retained", retained: true } as Partial<ApplyEnrollment>);
    expect(state.commits).toBe(commits + 2);
    expect(state.record(A)).toBeUndefined();
    const back = await run(f, state);
    expect((await back.apply()).failed).toEqual([]);
    expect(linked(f)).toBe(true);
    expect(state.record(A)).toMatchObject({ attached: true, revoked: false });
  });

  it("a crash between the mark and the detach resumes: the marked record with its link still present is derived access, never a run-wide error", async () => {
    const { f, state } = await attached();
    await state.transaction((tx) => putDetachingRecord(tx, A));
    const out = await run(f, state, { want: [] });
    expect(errors(out.plan)).toEqual([]);
    const { cleanup, access } = grantStep(f, state);
    const seen = await access();
    expect(seen).toMatchObject({ derived: true, independent: false });
    await cleanup.reconcileDerived(A, seen!, "revoke");
    expect(linked(f)).toBe(false);
    // A re-opt-in while detaching stays held until the removal completes.
    expect(await access([A])).toBeUndefined();
  });

  it("refuses the grant write when the switch is off, the agent transport is closed, access changed since the recheck, or an independent grant overlaps", async () => {
    const { f, state } = await attached();
    const { access } = grantStep(f, state);
    const seen = (await access())!;
    await expect(grantStep(f, state, false).cleanup.reconcileDerived(A, seen, "revoke")).rejects.toThrow(/switch/);
    // The agent transport closed (this build): never a detaching mark or a detach.
    const commits = state.commits;
    await expect(grantStep(f, state, true, false).cleanup.reconcileDerived(A, seen, "revoke")).rejects.toThrow(/agent transport/);
    expect(state.commits).toBe(commits);
    await expect(grantStep(f, state).cleanup.reconcileDerived(A, seen, "detach")).rejects.toThrow(/independent/);
    await expect(grantStep(f, state).cleanup.reconcileDerived(A, { ...seen, revision: "0".repeat(64) }, "revoke")).rejects.toThrow(/changed/);
    expect(linked(f)).toBe(true);
    expect(state.record(A)).toMatchObject({ attached: true, revoked: false });
  });

  it("never completes over a record that still shows the grant; a revoked one (link already gone) is cleared by the completion", async () => {
    const { state } = await attached();
    const before = state.commits;
    await expect(complete(state, undefined)).rejects.toThrow(StateBranchError);
    expect(state.commits).toBe(before + 1); // the node-revoked write only
    expect(state.record(A)).toMatchObject({ attached: true });
    state.files.set(installerFile(A), { ...state.record(A)!, revoked: true });
    await complete(state, undefined);
    expect(state.record(A)).toBeUndefined();
  });

  it.each([
    ["the removal failing at SSH (record attached, node opted out)", "attached"],
    ["a removal detaching (mark written, link still present)", "marked"],
    ["a removal detaching (mark written, link already gone)", "detached"],
  ] as const)("people changes on the SSH app proceed during %s; the installer link is left exactly as it is", async (_, phase) => {
    const { f, state } = await attached();
    if (phase !== "attached") await state.transaction((tx) => putDetachingRecord(tx, A));
    if (phase === "detached") live(f).policies = live(f).policies!.filter((p) => p.id !== POLICY).map((p, i) => ({ ...p, precedence: i + 1 }));
    const record = structuredClone(state.record(A));
    const before = linked(f);
    expect(JSON.stringify(live(f).policies)).toContain("admin@example.com");
    f.ssh[A] = ["dev@example.com"]; // admins removed: a revocation of people's access
    const r = await run(f, state, { want: [] });
    expect(errors(r.plan)).toEqual([]);
    expect(ssh(r.ready)).toHaveLength(1);
    expect((await r.apply()).failed).toEqual([]);
    const policies = JSON.stringify(live(f).policies);
    expect(policies).toContain("dev@example.com");
    expect(policies).not.toContain("admin@example.com");
    expect(linked(f)).toBe(before);
    expect(state.record(A)).toEqual(record);
  });

  it("an emergency revocation never blocks people changes on its SSH app: they proceed with the installer link kept absent", async () => {
    const { f, state } = await attached();
    live(f).policies = live(f).policies!.filter((p) => p.id !== POLICY).map((p, i) => ({ ...p, precedence: i + 1 }));
    expect((await (await run(f, state, { want: [] })).apply()).failed).toEqual([]);
    expect(state.record(A)).toMatchObject({ attached: true, revoked: true });
    expect(JSON.stringify(live(f).policies)).toContain("admin@example.com");
    f.ssh[A] = ["dev@example.com"];
    for (const want of [[], [A]]) {
      const r = await run(f, state, { want });
      expect(errors(r.plan)).toEqual([]);
      expect(ssh(r.ready)).toHaveLength(1);
    }
    const r = await run(f, state, { want: [] });
    expect((await r.apply()).failed).toEqual([]);
    const policies = JSON.stringify(live(f).policies);
    expect(policies).toContain("dev@example.com");
    expect(policies).not.toContain("admin@example.com");
    expect(linked(f)).toBe(false);
    expect(state.record(A)).toMatchObject({ attached: true, revoked: true });
    // Never re-added, also for a re-opt-in.
    const back = await run(f, state);
    expect((await back.apply()).failed).toEqual([]);
    expect(linked(f)).toBe(false);
  });

  /** A revoked record for A whose installer link a person then put back by hand (the link last, as apply attaches it). */
  async function readded() {
    const { f, state } = await attached(B);
    live(f).policies = live(f).policies!.filter((p) => p.id !== POLICY).map((p, i) => ({ ...p, precedence: i + 1 }));
    expect((await (await run(f, state, { want: [A, B] })).apply()).failed).toEqual([]);
    expect(state.record(A)).toMatchObject({ attached: true, revoked: true });
    const app = live(f);
    app.policies = [...app.policies!, { ...apiPolicyDefaults(), ...structuredClone(f.reusablePolicies[POLICY]), precedence: app.policies!.length + 1 }];
    expect(linked(f)).toBe(true);
    return { f, state };
  }

  it("a revoked grant re-added by hand is contained to its node: people changes on its app apply, the link is left alone and never used, a deferred security finding names it", async () => {
    const { f, state } = await readded();
    const link = structuredClone(live(f).policies!.find((p) => p.id === POLICY));
    const files = structuredClone([...state.files]);
    f.ssh[A] = ["dev@example.com"]; // admins removed on the re-added node's app
    f.ssh[B] = ["dev@example.com"]; // and on another node's app
    for (const check of [true, false]) {
      const r = await run(f, state, { check });
      const errs = errors(r.plan);
      expect(errs).toEqual([expect.objectContaining({ level: "error", deferred: true, code: "cloudflare-installer-readded", droplet: A, message: expect.stringContaining(A) })]);
      expect(errs[0]!.message).toMatch(/re-added by hand/);
      expect(r.plan.diagnostics.some((d) => d.code === "cloudflare-installer-unprotected")).toBe(false);
      expect(r.observed.installer?.view?.revoked.has(A)).toBe(true);
      expect(installerAccess(r.observed.installer!.view!, { apps: r.observed.apps, principalId: INSTALLER, zoneNames: ["example.com"] }, A))
        .toEqual({ access: { derived: false, independent: false, block: "revoked" }, hold: INSTALLER_HOLDS.revoked });
      expect(ssh(r.ready)).toHaveLength(1);
      expect(ssh(r.ready, SSH_B)).toHaveLength(1);
      expect(r.ready.filter((op) => op.ids?.["installerAttach"])).toEqual([]);
      if (check) continue;
      // The keep row never authorizes an attach (which would record the link): the same write turned into one is refused.
      const forged = await run(f, state);
      const [attach] = ssh(forged.ready);
      attach!.ids = { ...attach!.ids, installerAttach: POLICY };
      forged.ready.splice(0, forged.ready.length, attach!);
      expect((await forged.apply()).failed.map((x) => x.op)).toEqual([attach]);
      const res = await r.apply();
      expect(res.failed).toEqual([]);
    }
    for (const host of [SSH_A, SSH_B]) {
      const policies = JSON.stringify(live(f, host).policies);
      expect(policies).toContain("dev@example.com");
      expect(policies).not.toContain("admin@example.com");
    }
    // The link itself is left exactly as the person put it: never adopted, used, recorded or removed.
    expect(live(f).policies!.filter((p) => p.id === POLICY)).toEqual([link]);
    expect([...state.files]).toEqual(files);
    // The next run converges: nothing left to change on the app, the finding stays until a person removes the link.
    const again = await run(f, state);
    expect(ssh(again.ready)).toEqual([]);
    expect(errors(again.plan).map((d) => [d.code, d.deferred])).toEqual([["cloudflare-installer-readded", true]]);
    // Once the link is removed, the node is an ordinary emergency revocation again: no error.
    live(f).policies = live(f).policies!.filter((p) => p.id !== POLICY);
    expect(errors((await run(f, state)).plan)).toEqual([]);
  });

  it("a re-added link that is not verifiably the installer policy alone keeps the blocking unprotected error", async () => {
    const { f, state } = await readded();
    // The account policy the link points at now also admits another token: not the installer policy alone.
    f.reusablePolicies[POLICY] = { ...reusable(), include: [token(INSTALLER), token(OTHER)] };
    const app = live(f);
    app.policies = app.policies!.map((p) => (p.id === POLICY ? { ...p, include: [token(INSTALLER), token(OTHER)] } : p));
    const r = await run(f, state);
    expect(errors(r.plan).map((d) => [d.code, d.deferred])).toEqual([["cloudflare-installer-unprotected", undefined]]);
  });

  /** The planned people write on A's SSH app, applied; then the same write turned into an attach, which is refused. */
  async function peopleWriteThenRefusedAttach(f: FakeCloudflare, state: MemState) {
    f.ssh[A] = ["dev@example.com"];
    const r = await run(f, state, { want: [] });
    expect(errors(r.plan)).toEqual([]);
    const [op] = ssh(r.ready);
    expect(op).toBeDefined();
    const forged = await run(f, state, { want: [] });
    const [attach] = ssh(forged.ready);
    attach!.ids = { ...attach!.ids, installerAttach: POLICY };
    forged.ready.splice(0, forged.ready.length, attach!);
    const refused = await forged.apply();
    expect(refused.failed.map((x) => x.op)).toContain(attach);
    expect(linked(f)).toBe(false);
    expect((await r.apply()).failed).toEqual([]);
    const policies = JSON.stringify(live(f).policies);
    expect(policies).toContain("dev@example.com");
    expect(policies).not.toContain("admin@example.com");
    expect(linked(f)).toBe(false);
  }

  it("a revoked record whose account policy was then deleted still lets people changes proceed, with the link kept absent", async () => {
    const { f, state } = await attached();
    live(f).policies = live(f).policies!.filter((p) => p.id !== POLICY).map((p, i) => ({ ...p, precedence: i + 1 }));
    expect((await (await run(f, state, { want: [] })).apply()).failed).toEqual([]);
    expect(state.record(A)).toMatchObject({ revoked: true });
    delete f.reusablePolicies[POLICY];
    expect(JSON.stringify(live(f).policies)).toContain("admin@example.com");
    await peopleWriteThenRefusedAttach(f, state);
    expect(state.record(A)).toMatchObject({ attached: true, revoked: true });
  });

  it("a mismatched record whose account policy is gone still lets people changes proceed, with the link kept absent", async () => {
    const f = fake();
    const state = new MemState();
    expect((await (await run(f, state, { want: [] })).apply()).failed).toEqual([]);
    const forged: InstallerRecord = { v: 1, node: A, appId: live(f).id, policyId: OTHER, principalId: INSTALLER, attached: true, revoked: false };
    state.files.set(installerFile(A), forged);
    delete f.reusablePolicies[POLICY];
    expect((await run(f, state, { want: [] })).observed.installer?.view?.heldRecords.get(A)?.why).toBe("mismatch");
    expect(JSON.stringify(live(f).policies)).toContain("admin@example.com");
    await peopleWriteThenRefusedAttach(f, state);
    expect(state.record(A)).toEqual(forged);
  });

  it("a detaching record (link gone) refuses an attach smuggled into its people write", async () => {
    const { f, state } = await attached();
    await state.transaction((tx) => putDetachingRecord(tx, A));
    live(f).policies = live(f).policies!.filter((p) => p.id !== POLICY).map((p, i) => ({ ...p, precedence: i + 1 }));
    await peopleWriteThenRefusedAttach(f, state);
    expect(state.record(A)).toMatchObject({ attached: false, revoked: false });
  });

  it("an app that names the SSH hostname only as a destination hostname is never read as gone", async () => {
    const f = fake();
    const state = new MemState();
    expect((await (await run(f, state, { want: [] })).apply()).failed).toEqual([]);
    const app = live(f);
    f.apps = f.apps.filter((a) => a !== app);
    f.apps.push({ id: "app-by-hostname", name: "other", type: "self_hosted", domain: "elsewhere.example.com",
      destinations: [{ type: "private", hostname: SSH_A }], policies: [] } as AccessApp);
    const r = await run(f, state, { want: [] });
    expect(installerAccess(r.observed.installer!.view!, { apps: r.observed.apps, principalId: INSTALLER, zoneNames: ["example.com"],
      droplets: r.desired.droplets }, A)).not.toEqual({ access: { derived: false, independent: false } });
  });

  it("an opted-out node whose SSH app is affirmatively gone: no derived access to keep, so its removal can complete; unknown stays held", async () => {
    const f = fake();
    const state = new MemState();
    expect((await (await run(f, state, { want: [] })).apply()).failed).toEqual([]);
    f.apps = f.apps.filter((a) => a.domain !== SSH_A);
    const r = await run(f, state, { want: [] });
    const view = r.observed.installer!.view!;
    const inputs = { apps: r.observed.apps, principalId: INSTALLER, zoneNames: ["example.com"] };
    expect(installerAccess(view, { ...inputs, droplets: r.desired.droplets }, A)).toEqual({ access: { derived: false, independent: false } });
    // Wanted (or no droplet list): an app-less node is still the unknown-access hold.
    expect(installerAccess(view, inputs, A)).toEqual({ hold: INSTALLER_HOLDS.noApp });
    // A held record whose app is gone: derived access exactly as recorded, which the grant step then marks.
    const forged: InstallerRecord = { v: 1, node: A, appId: "app-gone", policyId: POLICY, principalId: INSTALLER, attached: true, revoked: false };
    state.files.set(installerFile(A), forged);
    const held = await run(f, state, { want: [] });
    expect(installerAccess(held.observed.installer!.view!, { apps: held.observed.apps, principalId: INSTALLER, zoneNames: ["example.com"],
      droplets: held.desired.droplets }, A)).toEqual({ access: { derived: true, independent: false } });
    const { cleanup, access } = grantStep(f, state);
    await cleanup.reconcileDerived(A, (await access())!, "revoke");
    expect(state.record(A)).toMatchObject({ attached: false, revoked: false });
    // Marked, app gone: no run-wide error while the completion is pending, and no access left to revoke. A re-opt-in
    // in the meantime is still held.
    expect(errors((await run(f, state, { want: [] })).plan)).toEqual([]);
    expect(await access()).toEqual({ derived: false, independent: false, revision: expect.any(String) });
    expect(await access([A])).toBeUndefined();
    await complete(state, undefined);
    expect(state.record(A)).toBeUndefined();
  });
});

describe("installer grants beside the workers module's logins", () => {
  /** A staff login, a service token's and a WARP-less previews login, as the workers module makes them. */
  function withWorkerLogins(f: FakeCloudflare) {
    const staff: AccessPolicy = { id: "staff", name: "staff", decision: "allow", reusable: true, include: [{ email_domain: { domain: "example.com" } }] };
    const machine: AccessPolicy = { id: "machine", name: "tokens", decision: "non_identity", include: [token(OTHER)] };
    const app = (id: string, place: string, policies: AccessPolicy[], destinations: AccessApp["destinations"]): AccessApp =>
      ({ id, name: `infra-sync: worker ${place}`, type: "self_hosted", ...(destinations?.[0]?.uri ? { domain: destinations[0].uri } : {}), destinations, policies });
    f.apps.push(
      app("w1", "www.example.com", [machine, staff], [{ type: "public", uri: "www.example.com" }]),
      app("w2", "monitoring-worker.team.workers.dev", [staff], [{ type: "public", uri: "monitoring-worker.team.workers.dev" }]),
      app("w3", "previews", [staff], [{ type: "all_preview_workers" }]),
    );
    return structuredClone(f.apps.filter((a) => a.name!.startsWith("infra-sync: worker ")));
  }

  it("attaches, records and later changes people exactly as without them, and leaves them alone", async () => {
    const f = fake(), plain = fake();
    const state = new MemState(), plainState = new MemState();
    const logins = withWorkerLogins(f);
    const shape = (p: ModulePlan) => [p.ops.map((o) => [o.kind, o.key, o.action]), p.diagnostics.map((d) => [d.level, d.code])];
    for (const o of [{ want: [] }, {}, { people: true }] as Array<Opts & { people?: boolean }>) {
      if (o.people) f.ssh[A] = plain.ssh[A] = ["dev@example.com"];
      const r = await run(f, state, o), q = await run(plain, plainState, o);
      expect(r.ready.length).toBeGreaterThan(0);
      expect(shape(r.plan)).toEqual(shape(q.plan));
      expect((await r.apply()).failed).toEqual([]);
      expect((await q.apply()).failed).toEqual([]);
    }
    expect(linked(f)).toBe(true);
    expect(state.record(A)).toMatchObject({ attached: true, revoked: false });
    expect(f.apps.filter((a) => a.name!.startsWith("infra-sync: worker "))).toEqual(logins);
  });

  it("redacts a failed write's error on the installer path too", async () => {
    const { f, state } = await attached();
    f.droplets.push(droplet(9, B, "blr1", "10.0.1.9", ["env-staging", "ci-deploy"]));
    const echo: RunContext["fetch"] = async (input, init) => init?.method === "POST" && input.endsWith("/access/apps")
      ? new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: `bad request with ${CF_TOKEN}` }] }), { status: 400 })
      : f.fetch(input, init);
    const r = await run(f, state, { fetch: echo });
    expect(r.observed.installer?.view).toBeDefined();
    const result = await r.apply();
    expect(result.failed.map((x) => x.error).join()).toContain("bad request with ***");
    expect(JSON.stringify(result)).not.toContain(CF_TOKEN);
  });
});
