// Synthetic account only. No real inventory, Access policy, remote service or authority.
import { describe, expect, it } from "vitest";
import { applyOps } from "../../src/cloudflare/apply.js";
import { applyCloudflare, cloudflareClient, observeCloudflare, planCloudflare } from "../../src/cloudflare/index.js";
import type { InstallerAuthority, ReadInstaller } from "../../src/cloudflare/installer-access.js";
import { toOps } from "../../src/cloudflare/ops.js";
import { adaptDroplets, buildPlan, cfgFrom, snapshotFrom, type Cfg } from "../../src/cloudflare/plan.js";
import type { AccessApp, AccessPolicy } from "../../src/cloudflare/types.js";
import type { AccountConfig } from "../../src/core/model.js";
import { isChange, type ModulePlan, type PlanOp } from "../../src/core/plan.js";
import { freezeOps } from "../../src/engine.js";
import { AGENT_GUARD_REASON } from "../../src/monitoring/plan.js";
import { INSTALLER_TOKEN } from "../../src/monitoring/resolve.js";
import { desiredFor, droplet, FakeCloudflare, testAccount, testContext, T_BLR1 } from "./fake.js";

const A = "a.example.com", SSH_A = "ssh-a.example.com", DEV = "dev@example.com";
const INSTALLER = "00000000-0000-4000-8000-0000000001aa";
const POLICY = "00000000-0000-4000-8000-0000000001bb";
const OTHER = "00000000-0000-4000-8000-0000000001cc";
const legacyName = "infra-sync: monitoring installer";
const token = (id: string) => ({ service_token: { token_id: id } });
const reusable = (): AccessPolicy => ({ id: POLICY, name: "shared agent access", decision: "non_identity", reusable: true, include: [token(INSTALLER)] });
const approved: Partial<Cfg> = { installerRollout: "approved" };
const withInstaller = (mode: "observe" | "apply" = "apply"): AccountConfig => {
  const base = testAccount();
  return { ...base, groups: { ...base.groups, devs: [DEV] },
    cloudflare: { ...base.cloudflare, service_tokens: { ...base.cloudflare.service_tokens, [INSTALLER_TOKEN]: INSTALLER } },
    oneuptime: { url: "https://status.example.com", project_id: "p", team_id: "t", probes: {}, mode } };
};
function fake() {
  const f = new FakeCloudflare();
  f.droplets = [droplet(1, A, "blr1", "10.0.1.2", ["env-staging", "ci-deploy"])];
  f.reusablePolicies[POLICY] = reusable();
  return f;
}
const live = (f: FakeCloudflare) => f.apps.find((app) => app.domain === SSH_A)!;
const ssh = (ops: PlanOp[]) => ops.filter((op) => op.kind === "access-app" && op.key.startsWith(SSH_A));
const notes = (p: ModulePlan) => p.diagnostics.filter((d) => d.code.startsWith("cloudflare-installer")).map((d) => d.message).join("\n");
const noAppWrite = (p: ModulePlan) => expect(ssh(p.ops.filter(isChange))).toEqual([]);
const inventory = (row: InstallerAuthority): Partial<Cfg> => ({ ...approved, installerInventory: new Map([[A, row]]) });

async function plan(f: FakeCloudflare, seams?: Partial<Cfg>, want = true, account = withInstaller(), intent = false) {
  const desired = desiredFor(f, account);
  for (const d of desired.droplets) if (want && d.name === A) d.derivedInstaller = true;
  // Opted into monitoring without an agent: intent is evidence even with no installer wanted.
  for (const d of desired.droplets) if (intent && d.name === A) d.monitoring = {} as NonNullable<typeof d.monitoring>;
  const ctx = testContext(f, account);
  const observed = await observeCloudflare(ctx);
  let module: ModulePlan;
  if (!seams) module = planCloudflare(desired, observed);
  else {
    const snap = snapshotFrom(observed);
    const p = buildPlan(snap, { ...cfgFrom(account), ...seams }, adaptDroplets(desired));
    module = { module: "cloudflare", ...toOps(p, snap, desired), diagnostics: p.diagnostics };
  }
  module = freezeOps(module, new Set(desired.droplets.filter((d) => d.frozen).map((d) => d.name)));
  const ready = module.ops.filter((op) => isChange(op) && !op.pending);
  return { ...module, apply: (read?: ReadInstaller) => read ? applyOps(cloudflareClient(ctx), ready, read) : applyCloudflare(ctx, ready, observed) };
}

// Pre-existing route, so both the reviewed app ID and ownership of its attachment can be pinned.
async function setup(attached = false) {
  const f = fake();
  const legacy = await plan(f, undefined, false);
  expect((await legacy.apply()).failed).toEqual([]);
  const app = live(f);
  if (attached) app.policies!.push({ ...reusable(), precedence: 3 });
  const row: InstallerAuthority = { node: A, host: SSH_A, appId: app.id, policyId: POLICY, principalId: INSTALLER,
    policy: reusable(), attached, approved: true, revoked: false, frozen: false };
  f.calls = [];
  return { f, app, row };
}

describe("monitoring installer: separate reusable attachment only", () => {
  it("leaves a legacy plan unchanged and names the closed rollout guard", async () => {
    const legacy = await plan(fake(), undefined, false), held = await plan(fake());
    expect(held.ops).toEqual(legacy.ops);
    expect(notes(legacy)).toBe("");
    expect(notes(held)).toContain(AGENT_GUARD_REASON);
    expect(notes(held)).toContain(INSTALLER_TOKEN);
    expect(JSON.stringify(held.ops)).not.toContain(INSTALLER);
  });

  it("approval alone never issues a grant, including on a new or missing app", async () => {
    const { f } = await setup();
    for (const account of [f, fake()]) {
      const p = await plan(account, approved);
      expect(JSON.stringify(p.ops)).not.toContain(INSTALLER);
      expect(notes(p)).toMatch(/held.*inventory/i);
    }
  });

  it("attaches only the verified account policy ID and precedence, then converges with trusted ownership", async () => {
    const { f, app, row } = await setup();
    const before = structuredClone(app.policies);
    const p = await plan(f, inventory(row));
    const [op] = ssh(p.ops);
    const ps = (op!.after as { policies: unknown[] }).policies;
    // The stored policies also carry read-only API metadata; the request body keeps only the rule.
    expect(ps.slice(0, 2)).toEqual(before!.map(({ id, name, decision, include, precedence }) => ({ id, name, decision, include, precedence })));
    expect(ps[2]).toEqual({ id: POLICY, precedence: 3 });
    expect(JSON.stringify(p.ops)).not.toContain(INSTALLER);
    expect(notes(p)).toContain("SSH: add infra-monitoring");
    const reads: string[] = [];
    expect((await p.apply(async (node) => { reads.push(node); return row; })).failed).toEqual([]);
    expect(reads).toEqual([A]);
    expect(live(f).policies![2]).toMatchObject({ ...reusable(), precedence: 3 });
    row.attached = true;
    noAppWrite(await plan(f, inventory(row)));
  });

  it("requires an exact expanded principal and an authoritative, unrevoked node binding", async () => {
    const { f, row } = await setup();
    const invalid: Partial<InstallerAuthority>[] = [
      { approved: false }, { revoked: true }, { revoked: undefined }, { appId: "other" }, { node: "b.example.com" },
      { host: "ssh-b.example.com" }, { policyId: OTHER }, { principalId: OTHER }, { attached: true }, { attached: undefined },
      { policy: { ...reusable(), reusable: false } }, { policy: { ...reusable(), decision: "allow" } },
      { policy: { ...reusable(), include: [token(OTHER)] } }, { policy: { ...reusable(), include: [token(INSTALLER), token(OTHER)] } },
      { policy: { ...reusable(), require: [{ ip: { ip: "192.0.2.0/24" } }] } },
      { policy: { ...reusable(), include: [{ ...token(INSTALLER), everyone: {} }] } },
    ];
    for (const bad of invalid) {
      const p = await plan(f, inventory({ ...row, ...bad }));
      noAppWrite(p);
      expect(notes(p)).toMatch(/held|manual/i);
    }
    const missing = withInstaller();
    delete missing.cloudflare.service_tokens[INSTALLER_TOKEN];
    const p = await plan(f, inventory(row), true, missing);
    noAppWrite(p);
    expect(notes(p)).toMatch(/infra-monitoring.*not in account/i);
    const observe = await plan(f, inventory(row), true, withInstaller("observe"));
    noAppWrite(observe);
    expect(notes(observe)).toMatch(/observe/);
  });

  it.each([false, true])("never adopts, collapses or widens a matching name (opt-in %s)", async (want) => {
    const policy: AccessPolicy = { ...reusable(), name: legacyName, reusable: false, precedence: 3 };
    for (const policies of [
      [policy], [{ ...policy, require: [{ ip: { ip: "192.0.2.0/24" } }] }],
      [{ ...policy, include: [token(INSTALLER), token(OTHER)] }], [policy, { ...policy, id: OTHER }],
      [{ ...policy, reusable: true }], [{ ...reusable(), id: OTHER }],
    ]) {
      const { f, app } = await setup();
      app.policies!.push(...policies);
      const before = structuredClone(app);
      f.ssh[A] = ["admins", "devs"];
      const p = await plan(f, undefined, want);
      if (!want && !policies.some((x) => x.name === legacyName)) {
        // An unnamed installer-shaped link without opt-in, inventory or tombstone is legacy data:
        // it is replaced exactly as the pre-branch reconciler did (no change without opt-in).
        expect(notes(p)).toBe("");
        expect(ssh(p.ops.filter(isChange))).toHaveLength(1);
        continue;
      }
      noAppWrite(p);
      expect(notes(p)).toMatch(/manual|ambiguous/i);
      await p.apply();
      expect(live(f)).toEqual(before);
    }
  });

  it("refuses restricted or duplicate policies even with a matching trusted ID; never flattens other rules", async () => {
    for (const change of [
      (app: AccessApp) => { app.session_duration = "15m"; },
      (app: AccessApp) => { Object.assign(app, { allowed_idps: ["restricted"] }); },
      (app: AccessApp) => { app.policies![2]!.exclude = [{ everyone: {} }]; },
      (app: AccessApp) => { app.policies![2]!.id = OTHER; },
      (app: AccessApp) => { app.policies![2]!.include = [token(OTHER)]; },
      (app: AccessApp) => { app.policies!.push(reusable()); },
      (app: AccessApp) => { app.policies![0]!.require = [{ ip: { ip: "192.0.2.0/24" } }]; },
      (app: AccessApp) => { app.policies!.push({ ...reusable(), id: OTHER, name: "foreign" }); },
    ]) {
      const { f, app, row } = await setup(true);
      change(app);
      f.ssh[A] = ["admins", "devs"];
      const p = await plan(f, inventory(row));
      noAppWrite(p);
      expect(notes(p)).toMatch(/manual|ambiguous/i);
    }
  });

  it("holds a restricted SSH policy on an opted-in node even if a familiar local name would otherwise mask it", async () => {
    const { f, app } = await setup();
    app.policies![0]!.include.push(token(INSTALLER));
    app.policies![0]!.require = [{ ip: { ip: "192.0.2.0/24" } }];
    f.ciTokens = { staging: ["ci-staging", INSTALLER_TOKEN] };
    const p = await plan(f);
    noAppWrite(p);
    expect(notes(p)).toMatch(/ambiguous/);
    // Without opt-in, inventory or tombstone the node keeps its pre-branch plan: the ssh list is authoritative.
    const legacy = await plan(f, undefined, false);
    expect(notes(legacy)).toBe("");
    expect(ssh(legacy.ops.filter(isChange))).toHaveLength(1);
  });

  it("does not assume ownership from a foreign app with the same service policy or from a lost route", async () => {
    const { f, app, row } = await setup(true);
    app.name = "manually managed";
    f.droplets = [];
    // The trusted inventory row is the positive installer evidence for this host.
    const p = await plan(f, inventory(row), false);
    expect(p.ops.filter(isChange).filter((op) => op.key.includes(SSH_A))).toEqual([]);
    expect(notes(p)).toMatch(/manual/);
  });

  it("does not use a previously observed authorization or an edited request to add an attachment", async () => {
    for (const scenario of ["reader missing", "revoked", "app drift", "tampered", "reader error"]) {
      const { f, app, row } = await setup();
      const p = await plan(f, inventory(row));
      const [op] = ssh(p.ops.filter(isChange));
      if (scenario === "app drift") app.policies![1]!.include.push({ email: { email: DEV } });
      if (scenario === "revoked") row.revoked = true;
      if (scenario === "tampered") (op!.after as { policies: { id: string }[] }).policies[2]!.id = OTHER;
      const result = await p.apply(scenario === "reader missing" ? undefined : async () => {
        if (scenario === "reader error") throw new Error("sensitive monitoring inventory data");
        return row;
      });
      expect(result.failed).toHaveLength(1);
      expect(JSON.stringify(result)).not.toContain("sensitive monitoring inventory data");
      expect(f.writes()).toEqual([]);
    }
  });

  it("does not mistake an independently granted alias for a derived grant", async () => {
    const { f, row } = await setup();
    const account = withInstaller();
    account.cloudflare.service_tokens.independent = INSTALLER;
    f.ciTokens = { staging: ["ci-staging", "independent"] };
    const p = await plan(f, inventory(row), true, account);
    const [op] = ssh(p.ops.filter(isChange));
    expect(JSON.stringify(op!.after)).not.toContain(POLICY);
    expect(JSON.stringify(op!.after).split(INSTALLER)).toHaveLength(2);
    const blocked = await plan(f, { ...inventory(row), installerRevoked: new Set([A]) }, true, account);
    noAppWrite(blocked);
    expect(notes(blocked)).toMatch(/emergency revocation/);
  });

  it("holds a newly derived grant while still allowing unrelated people edits", async () => {
    const { f } = await setup();
    f.ssh[A] = ["admins", "devs"];
    const p = await plan(f);
    expect(JSON.stringify(ssh(p.ops)[0]!.after)).toContain(DEV);
    expect(JSON.stringify(ssh(p.ops)[0]!.after)).not.toContain(INSTALLER);
  });

  it("holds rotation on every replan rather than retaining two token identities", async () => {
    const { f, row, app } = await setup(true);
    const account = withInstaller();
    account.cloudflare.service_tokens[INSTALLER_TOKEN] = OTHER;
    for (let i = 0; i < 2; i++) {
      const p = await plan(f, inventory(row), true, account);
      noAppWrite(p);
      expect(notes(p)).toMatch(/rotation.*manual/i);
      await p.apply(async () => row);
      expect(live(f)).toEqual(app);
    }
  });

  it("reports manual cleanup on opt-out and on transition to or from independent access, without detaching either", async () => {
    const { f, row, app } = await setup(true);
    const p = await plan(f, inventory(row), false);
    noAppWrite(p);
    expect(notes(p)).toMatch(/pending manual cleanup/i);
    f.ciTokens = { staging: ["ci-staging", INSTALLER_TOKEN] };
    const dual = await plan(f, inventory(row));
    noAppWrite(dual);
    expect(notes(dual)).toMatch(/independent.*manual/i);
    await dual.apply(async () => row);
    expect(live(f)).toEqual(app);
    // Out-of-band explicit grant added in parallel; never shadow its removal with the derived one.
    app.policies![0]!.include.push(token(INSTALLER));
    f.ciTokens = { staging: ["ci-staging"] };
    const removeExplicit = await plan(f, inventory(row), false);
    noAppWrite(removeExplicit);
    expect(notes(removeExplicit)).toMatch(/independent.*manual/i);
    await removeExplicit.apply(async () => row);
    expect(live(f).policies![0]!.include).toContainEqual(token(INSTALLER));
  });

  it("holds an unexpected missing attachment and never recreates it during repair", async () => {
    const { f, row, app } = await setup(true);
    app.policies!.pop();
    const p = await plan(f, inventory(row));
    noAppWrite(p);
    expect(notes(p)).toMatch(/manual/i);
    f.apps = f.apps.filter((a) => a.id !== app.id);
    const repair = await plan(f, inventory(row));
    expect(JSON.stringify(repair.ops)).not.toMatch(new RegExp(`${POLICY}|${INSTALLER}`));
    expect(notes(repair)).toMatch(/manual/i);
    expect(repair.diagnostics).toContainEqual(expect.objectContaining({ level: "error", message: expect.stringMatching(/unprotected.*immediate manual/i) }));
    expect(repair.ops.filter(isChange).filter((o) => o.key.includes(SSH_A))).toEqual([]);
  });

  it.each(["frozen", "foreign DNS", "unexpected ingress", "missing target", "revoked", "missing mapping", "foreign bypass"])("blocks unsafe repair of an unprotected route: %s", async (kind) => {
    const { f, row, app } = await setup(true);
    f.apps = f.apps.filter((a) => a.id !== app.id);
    const account = withInstaller();
    if (kind === "frozen") { row.frozen = true; f.frozen.add(A); }
    if (kind === "foreign DNS") Object.values(f.dns).flat().find((r) => r.name === SSH_A)!.comment = null;
    if (kind === "unexpected ingress") f.tunnels[T_BLR1]!.config!.ingress!.find((r) => r.hostname === SSH_A)!.service = "ssh://10.0.1.99:22";
    if (kind === "missing target") f.targets = [];
    if (kind === "revoked") row.revoked = true;
    if (kind === "missing mapping") delete account.cloudflare.tunnels.blr1;
    if (kind === "foreign bypass") f.apps.push({ id: "unrelated", type: "self_hosted", name: "other", domain: SSH_A,
      policies: [{ name: "everyone", decision: "bypass", include: [{ everyone: {} }] }] });
    const p = await plan(f, inventory(row), true, account);
    expect(p.diagnostics).toContainEqual(expect.objectContaining({ level: "error", message: expect.stringMatching(/unprotected.*immediate manual/i) }));
    expect(p.ops.filter(isChange).filter((o) => o.key.includes(SSH_A))).toEqual([]);
  });

  it.each(["unexpanded", "missing", "empty", "unknown", "no rules", "bypass", "path", "extra host", "shadowed"])("does not mistake an unverifiable root gate for protection: %s", async (kind) => {
    const { f, row, app } = await setup(true);
    if (kind === "unexpanded") app.policies![2] = { id: POLICY, precedence: 3 } as AccessPolicy;
    if (kind === "missing") delete app.policies;
    if (kind === "empty") app.policies = [];
    if (kind === "unknown") Object.assign(app.policies![2]!, { decision: "unknown" });
    if (kind === "no rules") app.policies![2]!.include = [];
    if (kind === "bypass") app.policies![2]!.decision = "bypass";
    if (kind === "path") app.domain = `${SSH_A}/admin`;
    if (kind === "extra host") app.self_hosted_domains = [SSH_A, "ssh-other.example.com"];
    if (kind === "shadowed") f.apps.push({ id: "shadow", type: "self_hosted", domain: `${SSH_A}/path`,
      policies: [{ name: "other", decision: "bypass", include: [{ everyone: {} }] }] });
    const p = await plan(f, inventory(row));
    expect(p.diagnostics).toContainEqual(expect.objectContaining({ level: "error", code: "cloudflare-installer-unprotected", message: expect.stringMatching(/immediate manual/i) }));
    expect(p.ops.filter(isChange).filter((op) => op.key.includes(SSH_A))).toEqual([]);
  });

  it("keeps a positively identified, expanded human gate distinct from missing authorization", async () => {
    const { f, row } = await setup();
    row.revoked = true;
    const p = await plan(f, inventory(row));
    expect(notes(p)).toContain("emergency revocation");
    expect(p.diagnostics.some((d) => d.code === "cloudflare-installer-unprotected")).toBe(false);
    noAppWrite(p);
  });

  it.each(["observe", "closed"])("binds local-only changes on a validated unattached node with %s rollout", async (kind) => {
    const { f, row, app } = await setup();
    const seams = inventory(row);
    if (kind === "closed") delete seams.installerRollout;
    f.ssh[A] = ["admins", "devs"];
    const p = await plan(f, seams, true, withInstaller(kind === "observe" ? "observe" : "apply"));
    const [op] = ssh(p.ops.filter(isChange));
    expect(JSON.stringify(op!.after)).not.toContain(POLICY);
    const reads: string[] = [];
    const result = await p.apply(async (node) => {
      reads.push(node);
      app.policies!.push({ ...reusable(), precedence: 3 });
      return row;
    });
    expect(reads).toEqual([A]);
    expect(result.failed.some((x) => x.op === op)).toBe(true);
    expect(f.writes().filter((w) => w.path.endsWith(`/access/apps/${app.id}`))).toEqual([]);
    expect(live(f).policies!.at(-1)!.id).toBe(POLICY);
  });

  it.each(["update", "delete"])("checks for late installer attachments before a legacy %s", async (action) => {
    const { f, app } = await setup();
    const account = withInstaller();
    account.cloudflare.guards.allow_emptying_tunnels = true;
    if (action === "delete") f.droplets = [];
    else f.ssh[A] = ["admins", "devs"];
    const p = await plan(f, undefined, false, account);
    const [op] = ssh(p.ops.filter(isChange));
    expect(op!.action).toBe(action);
    app.policies!.push({ ...reusable(), precedence: 3 });
    const result = await p.apply();
    expect(result.failed.some((x) => x.op === op)).toBe(true);
    expect(live(f).policies!.at(-1)!.id).toBe(POLICY);
    expect(f.tunnels[T_BLR1]!.config!.ingress!.some((r) => r.hostname === SSH_A)).toBe(true);
    expect(Object.values(f.dns).flat().some((d) => d.name === SSH_A)).toBe(true);
  });

  it.each(["update", "delete"])("rejects host swaps and path drift before a legacy %s, without damaging either gate", async (action) => {
    for (const change of ["swap", "path", "added destination"]) {
      const { f, app } = await setup();
      const account = withInstaller();
      account.cloudflare.guards.allow_emptying_tunnels = true;
      if (action === "delete") f.droplets = [];
      else f.ssh[A] = ["admins", "devs"];
      const p = await plan(f, undefined, false, account);
      const [op] = ssh(p.ops.filter(isChange));
      expect(op!.action).toBe(action);
      if (change === "swap") {
        const replacement = { ...structuredClone(app), id: "protected-replacement" };
        replacement.policies!.push({ ...reusable(), precedence: 3 });
        f.apps.push(replacement);
        app.domain = "ssh-b.example.com";
      } else if (change === "path") app.domain = `${SSH_A}/admin`;
      else app.destinations = [{ type: "public", uri: `${SSH_A}/admin` }];
      const before = structuredClone(app);
      const result = await p.apply();
      expect(result.failed.some((x) => x.op === op)).toBe(true);
      expect(f.apps.find((a) => a.id === app.id)).toEqual(before);
      if (action === "delete") expect(f.writes()).toEqual([]);
      expect(f.tunnels[T_BLR1]!.config!.ingress!.some((r) => r.hostname === SSH_A)).toBe(true);
      expect(Object.values(f.dns).flat().some((d) => d.name === SSH_A)).toBe(true);
    }
  });

  it("rechecks the full destination set immediately before DELETE even when teardown preflight passed", async () => {
    const { f, app } = await setup();
    const account = withInstaller();
    account.cloudflare.guards.allow_emptying_tunnels = true;
    f.droplets = [];
    const p = await plan(f, undefined, false, account);
    const [op] = ssh(p.ops.filter(isChange));
    let reads = 0;
    f.failWhen((call) => {
      if (call.method === "GET" && call.path.endsWith("/access/apps") && ++reads === 2) app.domain = "ssh-b.example.com";
      return undefined;
    });
    const result = await p.apply();
    expect(reads).toBe(2);
    expect(result.failed.some((failure) => failure.op === op)).toBe(true);
    expect(f.writes().some((w) => w.path.endsWith(`/access/apps/${app.id}`))).toBe(false);
    expect(f.apps.find((a) => a.id === app.id)?.domain).toBe("ssh-b.example.com");
  });

  it.each([false, true])("an unrelated reusable Allow must not suppress a legacy human revocation or target retag (frozen %s)", async (frozen) => {
    const { f, app } = await setup();
    if (frozen) f.frozen.add(A);
    const shared: AccessPolicy = { id: OTHER, name: "unrelated team", reusable: true, decision: "allow",
      include: [{ email: { email: "unrelated@example.com" } }], require: [{ ip: { ip: "192.0.2.0/24" } }], precedence: 3 };
    f.reusablePolicies[OTHER] = shared;
    app.policies!.push(structuredClone(shared));
    const previous = f.targets[0]!.tags!["ssh-access"];
    f.ssh[A] = ["devs"];
    const p = await plan(f, undefined, false);
    expect(notes(p)).toEqual("");
    expect(p.ops.filter(isChange).map((op) => op.kind)).toContain("infra-target");
    expect(ssh(p.ops.filter(isChange))).toHaveLength(1);
    expect((await p.apply()).failed).toEqual([]);
    expect(f.targets[0]!.tags!["ssh-access"]).not.toBe(previous);
    expect(live(f).policies!.find((x) => x.name === "infra-sync: ssh-admins")!.include).toEqual([{ email: { email: DEV } }]);
    // A shared rule must never be rewritten as an unrestricted app-local grant.
    const kept = live(f).policies!.find((x) => x.id === OTHER);
    if (kept || frozen) expect(kept).toMatchObject(shared);
  });

  it.each(["delete", "rename", "duplicate", "disabled region"])("keeps a pending teardown's entire SSH chain: %s", async (kind) => {
    const { f, row, app } = await setup(true);
    const account = withInstaller();
    account.cloudflare.guards.allow_emptying_tunnels = true;
    if (kind === "disabled region") delete account.cloudflare.tunnels.blr1;
    if (kind === "delete") f.droplets = [];
    if (kind === "rename") f.droplets[0]!.name = "renamed.example.com";
    if (kind === "duplicate") f.apps.unshift({ ...structuredClone(app), id: "duplicate", policies: app.policies!.slice(0, 2) });
    const p = await plan(f, inventory(row), false, account);
    expect(notes(p)).toMatch(/manual/i);
    expect(p.ops.filter(isChange).filter((op) => op.key.includes(SSH_A) || (op.kind === "infra-target" && (op.ids?.id === f.targets[0]!.id || op.key === A)))).toEqual([]);
    await p.apply(async () => row);
    expect(f.apps.some((a) => a.id === app.id)).toBe(true);
  });

  it("holds a frozen addition and applies only the people, never the attachment", async () => {
    const { f, row } = await setup();
    row.frozen = true;
    f.frozen.add(A);
    f.ssh[A] = ["admins", "devs"];
    const p = await plan(f, inventory(row));
    const allowed = ssh(p.ops.filter(isChange));
    expect(allowed).toHaveLength(1);
    expect(allowed[0]!.appliesWhenFrozen).toBe(true);
    expect(JSON.stringify(allowed[0]!.after)).not.toContain(POLICY);
    expect(notes(p)).toMatch(/frozen/i);
    // A newly attached link between plan and the frozen people-only replacement must not be lost.
    live(f).policies!.push({ ...reusable(), precedence: 3 });
    expect((await p.apply(async () => row)).failed.some(({ op }) => op === allowed[0])).toBe(true);
    expect(live(f).policies![2]!.id).toBe(POLICY);
  });

  it.each([false, true])("rechecks the current app and emergency state immediately before even a people PUT (frozen %s)", async (frozen) => {
    for (const scenario of ["unchanged", "revoked", "detached", "changed", "unknown", "missing reader", "principal changed"]) {
      const { f, row, app } = await setup(true);
      row.frozen = frozen;
      if (frozen) f.frozen.add(A);
      f.ssh[A] = ["admins", "devs"];
      const p = await plan(f, inventory(row));
      const [op] = ssh(p.ops.filter(isChange));
      expect((op!.after as { policies: unknown[] }).policies[2]).toEqual({ id: POLICY, precedence: 3 });
      if (scenario === "revoked") row.revoked = true;
      if (scenario === "detached") app.policies!.pop();
      if (scenario === "changed") app.policies![0]!.require = [{ everyone: {} }];
      if (scenario === "principal changed") row.policy.include = [token(OTHER)];
      const result = await p.apply(scenario === "missing reader" ? undefined : async () => scenario === "unknown" ? undefined : row);
      const puts = f.writes().filter((w) => w.path.endsWith(`/access/apps/${app.id}`));
      if (scenario === "unchanged") {
        expect(puts).toHaveLength(1);
        expect(puts[0]!.body.policies[2]).toEqual({ id: POLICY, precedence: 3 });
        expect(JSON.stringify(live(f))).toContain(DEV);
      } else {
        expect(puts).toEqual([]);
        expect(result.failed.some((failed) => failed.op === op)).toBe(true);
      }
    }
  });
});

// Field list: Cloudflare's public OpenAPI schema for an app's policies[] and the account policy
// endpoints (also cloudflare SDK 5.2.0 types). Synthetic values only.
describe("monitoring installer: positive evidence only", () => {
  it("holds a retired node's chain on a cleanup tombstone alone, and retires it as before without one", async () => {
    for (const tombstone of [true, false]) {
      const { f, app } = await setup(true);
      const account = withInstaller();
      account.cloudflare.guards.allow_emptying_tunnels = true;
      f.droplets = [];
      const p = await plan(f, tombstone ? { installerRevoked: new Set([A]) } : undefined, false, account);
      const chain = p.ops.filter(isChange).filter((op) => op.key.includes(SSH_A));
      if (tombstone) {
        expect(chain).toEqual([]);
        expect(notes(p)).toMatch(/manual/);
        await p.apply();
        expect(f.apps.some((a) => a.id === app.id)).toBe(true);
      } else {
        expect(notes(p)).toBe("");
        expect(chain.map((op) => `${op.action} ${op.kind}`)).toContain("delete access-app");
      }
    }
  });

  it("treats monitoring intent without an agent as evidence for an installer-shaped link", async () => {
    const { f, app } = await setup();
    app.policies!.push({ ...reusable(), id: OTHER, precedence: 3 });
    f.ssh[A] = ["admins", "devs"];
    const held = await plan(f, undefined, false, withInstaller(), true);
    noAppWrite(held);
    expect(notes(held)).toMatch(/ambiguous/);
    const legacy = await plan(f, undefined, false);
    expect(notes(legacy)).toBe("");
    expect(ssh(legacy.ops.filter(isChange))).toHaveLength(1);
  });
});

describe("monitoring installer: realistic Access policy shapes", () => {
  const metadata = { created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", account_id: "0123456789abcdef0123456789abcdef", app_count: 2 };
  const noop = { approval_required: false, isolation_required: false, purpose_justification_required: false, approval_groups: [],
    purpose_justification_prompt: "", session_duration: null, mfa_config: {}, connection_rules: {}, policy_resolution_account_id: "", exclude: [], require: [] };
  const conditions: Array<[string, Record<string, unknown>]> = [
    ["approval_required", { approval_required: true }],
    ["approval_groups", { approval_groups: [{ approvals_needed: 1, email_addresses: ["approver@example.com"] }] }],
    ["isolation_required", { isolation_required: true }],
    ["purpose_justification_required", { purpose_justification_required: true }],
    ["purpose_justification_prompt", { purpose_justification_prompt: "Why?" }],
    ["session_duration", { session_duration: "720h" }],
    ["mfa_config", { mfa_config: { mfa_disabled: true } }],
    ["connection_rules", { connection_rules: { rdp: { allowed_clipboard_local_to_remote_formats: ["text"] } } }],
    ["policy_resolution_account_id", { policy_resolution_account_id: "fedcba9876543210fedcba9876543210" }],
    ["undocumented uid", { uid: "00000000-0000-4000-8000-0000000003aa" }],
    ["unknown key", { future_condition: { anything: true } }],
  ];

  it("treats read-only metadata and no-op flags on the CI and people policies as plain local policies", async () => {
    const { f, app } = await setup();
    for (const p of app.policies!) Object.assign(p, metadata, noop);
    f.ssh[A] = ["admins", "devs"];
    const p = await plan(f);
    expect(notes(p)).toContain(AGENT_GUARD_REASON);
    expect(notes(p)).not.toMatch(/manual|ambiguous/i);
    expect(p.diagnostics.filter((d) => d.level === "error")).toEqual([]);
    expect(JSON.stringify(ssh(p.ops.filter(isChange))[0]!.after)).toContain(DEV);
  });

  it("verifies a trusted account policy that carries metadata and no-op flags", async () => {
    const { f, app, row } = await setup();
    for (const p of app.policies!) Object.assign(p, metadata);
    row.policy = { ...reusable(), ...metadata, ...noop } as AccessPolicy;
    const p = await plan(f, inventory(row));
    expect((ssh(p.ops)[0]!.after as { policies: unknown[] }).policies[2]).toEqual({ id: POLICY, precedence: 3 });
    expect(notes(p)).not.toMatch(/manual|ambiguous/i);
  });

  it.each(conditions)("keeps a CI policy with %s suspect on an opted-in node", async (_, extra) => {
    const { f, app } = await setup();
    Object.assign(app.policies![0]!, metadata, extra);
    const p = await plan(f);
    noAppWrite(p);
    expect(notes(p)).toMatch(/ambiguous/);
  });

  it.each(conditions)("refuses a trusted account policy with %s", async (_, extra) => {
    const { f, row } = await setup();
    row.policy = { ...reusable(), ...metadata, ...extra } as AccessPolicy;
    const p = await plan(f, inventory(row));
    noAppWrite(p);
    expect(notes(p)).toMatch(/manual/);
  });
});

describe("monitoring installer: realistic Access application shapes", () => {
  // Fields of a self-hosted app in Cloudflare's public API schema, each at a value with no effect.
  const safe = { created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", aud: "synthetic-audience-tag",
    allow_iframe: false, allowed_idps: [], auto_redirect_to_identity: false, cors_headers: {}, custom_deny_message: "",
    custom_deny_url: "", custom_non_identity_deny_url: "", custom_pages: [], enable_binding_cookie: false,
    http_only_cookie_attribute: false, logo_url: "", options_preflight_bypass: false, path_cookie_attribute: false,
    read_service_tokens_from_header: "", same_site_cookie_attribute: "", scim_config: {}, service_auth_401_redirect: false,
    skip_interstitial: false, tags: [] };
  // The same fields at a value that adds a condition, a bypass, an alternate credential path or a redirect.
  const widening: Array<[string, Record<string, unknown>]> = [
    ["allow_iframe", { allow_iframe: true }],
    ["allowed_idps", { allowed_idps: ["00000000-0000-4000-8000-0000000002aa"] }],
    ["auto_redirect_to_identity", { auto_redirect_to_identity: true }],
    ["cors_headers", { cors_headers: { allow_all_origins: true } }],
    ["custom_deny_message", { custom_deny_message: "contact someone" }],
    ["custom_deny_url", { custom_deny_url: "https://example.com/denied" }],
    ["custom_non_identity_deny_url", { custom_non_identity_deny_url: "https://example.com/denied" }],
    ["custom_pages", { custom_pages: ["00000000-0000-4000-8000-0000000002bb"] }],
    ["enable_binding_cookie", { enable_binding_cookie: true }],
    ["logo_url", { logo_url: "https://example.com/logo.png" }],
    ["options_preflight_bypass", { options_preflight_bypass: true }],
    ["path_cookie_attribute", { path_cookie_attribute: true }],
    ["read_service_tokens_from_header", { read_service_tokens_from_header: "x-token" }],
    ["same_site_cookie_attribute", { same_site_cookie_attribute: "strict" }],
    ["scim_config", { scim_config: { enabled: true } }],
    ["service_auth_401_redirect", { service_auth_401_redirect: true }],
    ["skip_interstitial", { skip_interstitial: true }],
    ["tags", { tags: ["team-a"] }],
    ["undocumented key", { future_setting: { anything: true } }],
  ];

  it("verifies and attaches to an app that carries the documented read-only and no-op fields", async () => {
    const { f, app, row } = await setup();
    Object.assign(app, safe);
    const p = await plan(f, inventory(row));
    expect(notes(p)).not.toMatch(/manual|ambiguous/i);
    expect((ssh(p.ops)[0]!.after as { policies: unknown[] }).policies[2]).toEqual({ id: POLICY, precedence: 3 });
  });

  it("accepts http_only_cookie_attribute at true, the safer setting", async () => {
    const { f, app, row } = await setup();
    Object.assign(app, safe, { http_only_cookie_attribute: true });
    const p = await plan(f, inventory(row));
    expect(notes(p)).not.toMatch(/manual|ambiguous/i);
    expect((ssh(p.ops)[0]!.after as { policies: unknown[] }).policies[2]).toEqual({ id: POLICY, precedence: 3 });
  });

  it("also verifies an app that is already attached", async () => {
    const { f, app, row } = await setup(true);
    Object.assign(app, safe);
    f.ssh[A] = ["admins", "devs"];
    const p = await plan(f, inventory(row));
    expect(notes(p)).not.toMatch(/manual|ambiguous/i);
  });

  // Cloudflare repeats every id as `uid`, on apps and policies, and returns eager_redirect_cookie_setting: true by default.
  const mirrored = (app: AccessApp) => Object.assign(app, safe, { uid: app.id, eager_redirect_cookie_setting: true,
    policies: app.policies!.map((x) => ({ ...x, uid: x.id })) });

  it.each([["not attached yet", false], ["already attached", true]] as const)("verifies an app with Cloudflare's uid and eager cookie fields, %s", async (_, attached) => {
    const { f, app, row } = await setup(attached);
    f.reusablePolicies[POLICY] = { ...f.reusablePolicies[POLICY]!, uid: POLICY } as AccessPolicy;
    if (row.policy) row.policy = { ...row.policy, uid: POLICY } as AccessPolicy;
    mirrored(app);
    const p = await plan(f, inventory(row));
    expect(notes(p)).not.toMatch(/manual|ambiguous|unprotected/i);
  });

  it("raises no security error for such an app on a node that has just opted in, before any inventory", async () => {
    const { f, app } = await setup();
    mirrored(app);
    const p = await plan(f, undefined, true);
    expect(p.diagnostics.filter((d) => d.code === "cloudflare-installer-unprotected")).toEqual([]);
    expect(notes(p)).not.toMatch(/manual|ambiguous/i);
  });

  it.each([
    ["an app uid that is not its id", (app: AccessApp) => Object.assign(app, { uid: OTHER })],
    ["a policy uid that is not its id", (app: AccessApp) => Object.assign(app.policies![0]!, { uid: OTHER })],
    ["eager_redirect_cookie_setting off", (app: AccessApp) => Object.assign(app, { eager_redirect_cookie_setting: false })],
  ])("refuses %s", async (_, change) => {
    const { f, app, row } = await setup();
    change(mirrored(app));
    const p = await plan(f, inventory(row));
    noAppWrite(p);
    expect(notes(p)).toMatch(/manual|ambiguous/i);
  });

  it.each(widening)("refuses an app with %s", async (_, extra) => {
    const { f, app, row } = await setup();
    Object.assign(app, safe, extra);
    const p = await plan(f, inventory(row));
    noAppWrite(p);
    expect(notes(p)).toMatch(/manual|ambiguous/i);
  });
});
