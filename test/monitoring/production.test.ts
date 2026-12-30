import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { MONITORING_STATE_BRANCH as CORE_BRANCH } from "../../src/core/constants.js";
import type { DesiredState } from "../../src/core/desired.js";
import type { InfraConfig } from "../../src/core/model.js";
import { RunResults, type PlanOp, type RunContext, type RunMode } from "../../src/core/plan.js";
import { SECRET_NAMES, Secrets } from "../../src/core/secrets.js";
import { CleanupError, type ApplyEnrollment } from "../../src/monitoring/apply-agents.js";
import { BOOTSTRAP_FILE } from "../../src/monitoring/bootstrap.js";
import { AGENT_TRANSPORT_AVAILABLE, AgentTransportDisabledError, BASE_UNKNOWN, createMonitoringProvider, NO_APPROVED_RUN, stateUnreadable } from "../../src/monitoring/index.js";
import { planAgents, RETIRE_DUE, RETIRED_NOTE, WITHDRAW_DUE } from "../../src/monitoring/plan.js";
import { StateBranchError } from "../../src/monitoring/state-branch.js";
import type { ActivationJournal, DeployResult, PendingActivation } from "../../src/monitoring/worker-deploy.js";
import type { ServiceConfig } from "../../src/monitoring/worker-contract.js";
import {
  activationFence, APPLIER_HELD, approvedHead, createProductionInstallerDeps, createProductionMonitoringDeps, removalCleanup, recordRetirement, decodeCredentialKey, DUE, dueWork, HEARTBEAT_POLL_MS,
  MALFORMED_CREDENTIALS, mainProposal, releaseArch, MONITORING_ENV, PAGING_ENV, operatorHeartbeat, pagingInputs, productionRecheck, retiringServices, rolloutServices, sameChanges,
  NOT_NEEDED, NOT_WANTED, reconcileChanges, resumeActivations, TRACES_HELD, transportEnrollment, trustedAllowlist, workerBundle, workerPreflight,
} from "../../src/monitoring/production.js";
import { canonicalJson } from "../../src/monitoring/canonical.js";
import { resolveMonitoring } from "../../src/monitoring/resolve.js";
import { desiredEdgeContent, serviceContent } from "../../src/monitoring/worker-config.js";
import { workerService } from "../../src/monitoring/worker-contract.js";
import { MONITORING_STATE_BRANCH } from "../../src/monitoring/state-branch.js";
import { access, config, desiredOf, enrolled, expected, fixture, now, sha, shop, tokenId, workerName } from "./fake-transport.js";
import { INSTALLER_HOLDS } from "../../src/cloudflare/installer-inventory.js";

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const REPO = "example-org/infra";
const API = `https://api.github.com/repos/${REPO}`;
const COMMIT = "1".repeat(40), TREE = "2".repeat(40);

/** A fresh synthetic value per name; the credential key is 32 bytes as unpadded base64url. */
const allEnv = (): Record<string, string> => ({
  INFRA_GH_TOKEN: "synthetic-infra-gh-token-value",
  ...Object.fromEntries(MONITORING_ENV.map((n) => [n, n === "MONITORING_CREDENTIAL_KEY"
    ? Buffer.alloc(32, 7).toString("base64url") : `synthetic-${n.toLowerCase().replace(/_/g, "-")}-value`])),
});

const bootstrap = { v: 1, scriptName: "monitoring-worker", namespaceId: "a".repeat(32),
  operatorDigests: { read: "b".repeat(64), write: "c".repeat(64) }, versionId: "00000000-0000-4000-8000-000000000001" };
const rollout = (agents: Record<string, ApplyEnrollment>, service = shop) => ({
  v: 1, service, revision: 1, agents, instanceIds: Object.fromEntries(Object.keys(agents).map((n, i) => [n, i + 1])),
});
const KEPT_AS_IS = /held nodes keep their existing Worker entry as is until their holds clear: never added to a new cohort, dropped or retired, and no credential is issued for them/;
const NOT_RETIRED = "held: the service is not retired while a node of it is held (see each node's row)";
const credentials = (node: string) => ({ v: 1, node, issue: 0 });

/** One people-only SSH app per pilot node (shop and the workers): installer access known, no grant. */
const peopleApps = () => [shop, ...Array.from({ length: 21 }, (_, i) => workerName(i))].map((node, i) => ({
  id: `app-${i}`, name: `infra-sync: ssh-${node}`, type: "self_hosted", domain: `ssh-${node}`,
  policies: [{ id: "pol-people", name: "infra-sync: ssh-admins", decision: "allow", include: [{ email: { email: "admin@example.com" } }], precedence: 1 }],
}));

/** Read-only in-memory git-data API for the state branch. undefined files: no branch. fail: every call answers 500.
 * Cloudflare reads (the installer access read) answer from `access` (default: a people-only SSH app per pilot node,
 * no account policy), logged in cfCalls. */
function fakeGitHub(files: Record<string, unknown> | undefined, { fail = false, access = { apps: peopleApps() as unknown[], policies: [] as unknown[] } } = {}) {
  const calls: string[] = [];
  const cfCalls: string[] = [];
  const blobs = new Map<string, string>();
  const tree = Object.entries(files ?? {}).map(([path, value]) => {
    const text = typeof value === "string" ? value : `${JSON.stringify(value)}\n`;
    const sha = createHash("sha1").update(path).digest("hex");
    blobs.set(sha, text);
    return { path, mode: "100644", type: "blob", sha };
  });
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const method = (init.method ?? "GET").toUpperCase();
    if (url.startsWith("https://api.cloudflare.com/")) {
      const p = new URL(url).pathname;
      cfCalls.push(`${method} ${p}`);
      if (method !== "GET") throw new Error("the fake refuses writes");
      const list = p.endsWith("/access/apps") ? access.apps : p.endsWith("/access/policies") ? access.policies : undefined;
      return list ? json(200, { success: true, result: list, result_info: { total_pages: 1 } }) : json(404, {});
    }
    const path = url.startsWith(API) ? new URL(url).pathname.slice(`/repos/${REPO}`.length) : url;
    calls.push(`${method} ${path}`);
    if (method !== "GET") throw new Error("the fake refuses writes");
    if (fail) return json(500, {});
    let m: RegExpMatchArray | null;
    if (path === `/git/ref/heads/${MONITORING_STATE_BRANCH}`) return files ? json(200, { object: { sha: COMMIT } }) : json(404, {});
    if (path === `/git/commits/${COMMIT}`) return json(200, { tree: { sha: TREE } });
    if (path === `/git/trees/${TREE}`) return json(200, { tree, truncated: false });
    if ((m = path.match(/^\/git\/blobs\/([0-9a-f]{40})$/)) && blobs.has(m[1]!)) {
      return json(200, { content: Buffer.from(blobs.get(m[1]!)!).toString("base64"), encoding: "base64" });
    }
    return json(404, {});
  };
  return { calls, cfCalls, fetch };
}

function ctxOf(mode: RunMode, head: InfraConfig, fetch: RunContext["fetch"], review?: ReturnType<typeof fixture>["observed"]["review"], worker = true): RunContext {
  const account = structuredClone(head.account);
  if (worker) account.monitoring = { ...account.monitoring!, worker: { hostname: "monitor.example.net" } };
  // An apply has its approved run (the engine sets it from the dispatched commit); the Cloudflare token reads installer access.
  return { mode, account, secrets: new Secrets({ CF_API_TOKEN: "synthetic-cf-token-value" }), fetch, allowWrites: mode === "apply", now: () => new Date(now), sleep: async () => {},
    ...(review ? { monitoringReview: () => review } : {}),
    ...(mode === "apply" ? { run: { approvedSha: "a".repeat(40), head, base: head } } : {}) };
}

/** The fixture with traces off (the pilot's setting), so nothing but the case under test holds a row. */
function pilot() {
  const f = fixture();
  for (const d of f.desired.droplets) if (d.monitoring) d.monitoring.settings.diagnostics.traces = { enabled: false, slow_request_seconds: 5 };
  return f;
}

async function plan(mode: RunMode, files: Record<string, unknown> | undefined, env: Record<string, string>, f = pilot(),
  opts: { fail?: boolean; worker?: boolean; access?: { apps: unknown[]; policies: unknown[] } } = {}) {
  const gh = fakeGitHub(files, opts);
  const ctx = ctxOf(mode, f.head, gh.fetch, f.observed.review, opts.worker ?? true);
  const deps = createProductionMonitoringDeps(ctx, env);
  const provider = createMonitoringProvider(ctx, deps);
  const observed = await provider.observe(f.desired as DesiredState);
  return { gh, deps, provider, observed, plan: provider.diff(f.desired, observed) };
}

const agentRows = (ops: readonly PlanOp[]) => ops.filter((op) => op.module === "monitoring");

describe("production monitoring deps: check with the switch on, over the real read-only state branch", () => {
  it("plans the approved agent plan from a read-only StateBranch: the journal opens, nothing is written", async () => {
    // The fixture as loaded (pilot() edits only the desired state, which the intent would refuse as not the head's).
    const f = fixture();
    const files = { "README.md": "state\n", [BOOTSTRAP_FILE]: bootstrap,
      [`rollout/${shop}.json`]: rollout({ [shop]: enrolled() as ApplyEnrollment }), [`credentials/${shop}.json`]: credentials(shop) };
    const gh = fakeGitHub(files);
    // Exactly what check.yml gives the plan: the state token and the switch, no monitoring secret.
    const env = { INFRA_GH_TOKEN: "synthetic-infra-gh-token-value", MONITORING_AGENTS_ENABLED: "true" };
    const ctx: RunContext = { ...ctxOf("check", f.head, gh.fetch, f.observed.review),
      proposed: { sha: "a".repeat(40), head: f.head, base: f.head } };
    const deps = createProductionMonitoringDeps(ctx, env);
    expect(deps.applier).toBeUndefined();
    expect(deps.changes).toBeTypeOf("function");
    const provider = createMonitoringProvider(ctx, deps);
    const observed = await provider.observe(f.desired as DesiredState);
    expect(observed.held).toBeUndefined();
    // The gate is the approved plan itself, never a hold from a refused write (StateBranchError "readonly").
    expect(observed.gate).toBeDefined();
    expect(JSON.stringify(observed.gate)).not.toMatch(/readonly|could not be built/);
    expect("held" in observed.gate!).toBe(false);
    expect(gh.calls.length).toBeGreaterThan(0);
    expect(gh.calls.every((c) => c.startsWith("GET "))).toBe(true);
    expect(gh.cfCalls.every((c) => c.startsWith("GET "))).toBe(true);
  });
});

describe("production monitoring deps: the switch and missing inputs", () => {
  it("check mode builds no applier and opens state read-only", async () => {
    const files = { "README.md": "state\n", [`rollout/${shop}.json`]: rollout({ [shop]: enrolled() as ApplyEnrollment }), [`credentials/${shop}.json`]: credentials(shop) };
    for (const mode of ["check", "drift"] as const) {
      const r = await plan(mode, files, allEnv());
      expect(r.deps.applier).toBeUndefined();
      expect(r.deps.missing).toEqual([]);
      expect(r.gh.calls.length).toBeGreaterThan(0);
      expect(r.gh.calls.every((c) => c.startsWith("GET "))).toBe(true);
      expect(r.observed.inventory?.get(shop)).toEqual(enrolled());
      expect(r.observed.held).toBeUndefined();
    }
  });

  it("does no I/O when built, and reads nothing on a legacy run, also with the apply's run and results present", async () => {
    const legacy = config();
    for (const { file } of legacy.droplets) delete file.monitoring;
    delete legacy.account.monitoring;
    const results = new RunResults();
    results.publishOneUptime(new Map());
    results.publishCloudflare([{ id: "0".repeat(32), name: "example.com" }]);
    for (const extra of [{}, { run: { approvedSha: "a".repeat(40), head: legacy, base: legacy }, results }]) {
      const gh = fakeGitHub({});
      const ctx: RunContext = { ...ctxOf("apply", legacy, gh.fetch, undefined, false), ...extra };
      const provider = createMonitoringProvider(ctx, createProductionMonitoringDeps(ctx, allEnv()));
      expect(gh.calls).toEqual([]);
      const desired = desiredOf(legacy);
      const observed = await provider.observe(desired);
      expect(provider.diff(desired, observed)).toEqual({ module: "monitoring", ops: [], unchanged: 0, diagnostics: [] });
      expect(observed.held).toBeUndefined();
      expect(gh.calls).toEqual([]);
      expect(gh.cfCalls).toEqual([]);
    }
  });

  it("check and drift read no monitoring secret: the same plan without any", async () => {
    const files = { [`rollout/${shop}.json`]: rollout({}) };
    const withSecrets = await plan("check", files, allEnv());
    const without = await plan("check", files, { INFRA_GH_TOKEN: "synthetic-infra-gh-token-value" });
    expect(without.plan).toEqual(withSecrets.plan);
  });

  it("apply with one missing secret holds every agent row and names only the missing variable", async () => {
    const env = allEnv();
    delete env["MONITORING_OPERATOR_TOKEN"];
    const r = await plan("apply", { [BOOTSTRAP_FILE]: bootstrap }, env);
    expect(r.deps.missing).toEqual(["MONITORING_OPERATOR_TOKEN"]);
    expect(r.deps.applier).toBeUndefined();
    const rows = agentRows(r.plan.ops);
    // Installer access is known (a people-only SSH app), so the would-be Worker step shows too, held the same way.
    expect(rows.map((op) => [op.kind, op.key])).toEqual([["agent-installation", shop], ["monitoring-worker", shop]]);
    for (const op of rows) {
      expect(op).toMatchObject({ action: "report", reason: "monitoring is not configured: MONITORING_OPERATOR_TOKEN" });
      expect(op.heldAction).toBeUndefined();
    }
    const text = JSON.stringify(r.plan);
    for (const value of Object.values(env)) expect(text).not.toContain(value);
    expect(r.gh.calls.every((c) => c.startsWith("GET "))).toBe(true);
  });

  it("apply names a blank or undecodable credential key, the Worker entry and the bootstrap record as missing", async () => {
    const env = { ...allEnv(), MONITORING_CREDENTIAL_KEY: "too-short", MONITORING_SSH_KEY: "  \n" };
    const r = await plan("apply", { "README.md": "state\n" }, env, pilot(), { worker: false });
    expect(r.deps.missing).toEqual(["MONITORING_CREDENTIAL_KEY", "MONITORING_SSH_KEY", "account.monitoring.worker"]);
    for (const op of agentRows(r.plan.ops)) {
      expect(op.reason).toBe(`monitoring is not configured: MONITORING_CREDENTIAL_KEY, MONITORING_SSH_KEY, account.monitoring.worker, ${BOOTSTRAP_FILE}`);
    }
    expect(JSON.stringify(r.plan)).not.toContain("too-short");
  });

  it("before bootstrap (no state branch): check sees an empty inventory, apply holds on the missing bootstrap record", async () => {
    const check = await plan("check", undefined, allEnv());
    expect(check.observed.inventory).toEqual(new Map());
    expect(check.observed.held).toBeUndefined();
    const apply = await plan("apply", undefined, allEnv());
    expect(apply.deps.missing).toEqual([]);
    for (const op of agentRows(apply.plan.ops)) expect(op.reason).toBe(`monitoring is not configured: ${BOOTSTRAP_FILE}`);
  });

  it("apply with all inputs and the switch off: no change op, and a forged op is held by the applier before any read or write", async () => {
    const r = await plan("apply", { [BOOTSTRAP_FILE]: bootstrap }, allEnv());
    expect(r.deps.missing).toEqual([]);
    expect(r.deps.changes).toBeUndefined();
    expect(r.observed.held).toBeUndefined();
    const rows = agentRows(r.plan.ops);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((op) => op.action === "report")).toBe(true);
    await expect(r.provider.apply([], r.observed)).resolves.toEqual({ module: "monitoring", applied: [], failed: [], skipped: [] });
    const calls = [...r.gh.calls], cfCalls = [...r.gh.cfCalls];
    const forged = { ...rows[0]!, action: "create" as const };
    await expect(r.provider.apply([forged], r.observed)).resolves.toEqual({ module: "monitoring", applied: [], failed: [],
      skipped: [{ op: forged, reason: APPLIER_HELD.switchOff }] });
    expect(r.gh.calls).toEqual(calls);
    expect(r.gh.cfCalls).toEqual(cfCalls);
  });

  it("apply with an input missing offers no applier: any op still throws AgentTransportDisabledError", async () => {
    const env: Record<string, string> = { ...allEnv(), MONITORING_AGENTS_ENABLED: "true" };
    delete env["MONITORING_SSH_KEY"];
    const r = await plan("apply", { [BOOTSTRAP_FILE]: bootstrap }, env);
    expect(r.deps.applier).toBeUndefined();
    expect(agentRows(r.plan.ops).every((op) => op.action === "report")).toBe(true);
    await expect(r.provider.apply([{ ...agentRows(r.plan.ops)[0]!, action: "create" }], r.observed)).rejects.toBeInstanceOf(AgentTransportDisabledError);
  });

  it("holds every row, without failing observe, when state cannot be read or a file is malformed, naming only the error class", async () => {
    const cases = [
      ["unknown", await plan("check", {}, allEnv(), pilot(), { fail: true })],
      ["malformed", await plan("apply", { [BOOTSTRAP_FILE]: bootstrap, [`rollout/${shop}.json`]: { v: 1, service: shop, revision: 1, agents: { [shop]: { managed: "yes" } } } }, allEnv())],
      ["malformed", await plan("apply", { [BOOTSTRAP_FILE]: { ...bootstrap, extra: 1 } }, allEnv())],
      ["malformed", await plan("apply", { [BOOTSTRAP_FILE]: bootstrap, [`rollout/${shop}.json`]: { v: 2 } }, allEnv())],
    ] as const;
    for (const [code, r] of cases) {
      const reason = `held: Monitoring state could not be read (${code})`;
      expect(r.observed.held).toBe(reason);
      expect(agentRows(r.plan.ops).length).toBeGreaterThan(0);
      for (const op of agentRows(r.plan.ops)) expect(op).toMatchObject({ action: "report", reason });
    }
  });

  it("names each error class, never its message, and keeps a missing input next to a failed read", async () => {
    const f = pilot();
    const observe = async (error: unknown, missing: string[] = []) => {
      const ctx = ctxOf("apply", f.head, fakeGitHub({}).fetch, f.observed.review);
      const provider = createMonitoringProvider(ctx, { missing, inventory: async () => { throw error; } });
      return provider.diff(f.desired, await provider.observe(f.desired));
    };
    for (const code of ["missing", "malformed", "conflict", "readonly", "unknown"] as const) {
      const p = await observe(new StateBranchError(code, "synthetic-detail-text"));
      for (const op of agentRows(p.ops)) expect(op.reason).toBe(`held: Monitoring state could not be read (${code})`);
      expect(JSON.stringify(p)).not.toContain("synthetic-detail-text");
    }
    const bug = await observe(new TypeError("synthetic-detail-text"));
    for (const op of agentRows(bug.ops)) expect(op.reason).toBe("held: Monitoring state could not be read (unexpected error)");
    expect(JSON.stringify(bug)).not.toContain("synthetic-detail-text");
    expect(stateUnreadable("a thrown string")).toBe("held: Monitoring state could not be read (unexpected error)");
    const both = await observe(new StateBranchError("unknown", "x"), ["MONITORING_SSH_KEY"]);
    for (const op of agentRows(both.ops)) {
      expect(op.reason).toBe("monitoring is not configured: MONITORING_SSH_KEY; held: Monitoring state could not be read (unknown)");
    }
  });

  it("holds an enrolled node whose credential record is missing: never issue 0", async () => {
    const f = pilot();
    const enrollment = { managed: true, service: shop, credentialGeneration: 0, tombstone: true } satisfies ApplyEnrollment;
    const files = { [BOOTSTRAP_FILE]: bootstrap, [`rollout/${shop}.json`]: rollout({ [shop]: enrollment }) };
    const record = `credentials/${shop}.json`;
    for (const bad of [{}, { [record]: { ...credentials(shop), v: 2 } }, { [record]: { ...credentials(shop), extra: 1 } },
      { [record]: credentials("other.example.com") }, { [record]: { ...credentials(shop), issue: -1 } }]) {
      const held = await plan("apply", { ...files, ...bad }, allEnv(), pilot());
      expect(held.observed.holds?.get(shop)).toBe(MALFORMED_CREDENTIALS);
      expect(held.observed.held).toBeUndefined();
      const row = agentRows(held.plan.ops).find((op) => op.key === shop && op.kind === "agent-installation")!;
      expect(row.action).toBe("report");
      expect(row.heldAction).toBeUndefined();
      expect(row.reason.startsWith(MALFORMED_CREDENTIALS)).toBe(true);
    }
    const ok = await plan("apply", { ...files, [record]: credentials(shop) }, allEnv(), f);
    expect(ok.observed.holds).toBeUndefined();
  });

  it("holds traces only on an agent too old to accept them from containers", async () => {
    const row = async (version: string, enabled = true) => {
      const f = fixture();
      const m = f.desired.droplets.find((d) => d.name === shop)!.monitoring!;
      m.version = version;
      m.settings.diagnostics.traces = { ...m.settings.diagnostics.traces!, enabled };
      return agentRows((await plan("apply", { [BOOTSTRAP_FILE]: bootstrap }, allEnv(), f)).plan.ops).find((op) => op.kind === "agent-installation")!;
    };
    for (const version of ["0.1.0", "0.1.1", "0.1.99"]) {
      expect(await row(version), version).toMatchObject({ key: shop, action: "report", reason: expect.stringContaining(TRACES_HELD) as string });
      expect((await row(version, false)).reason, version).not.toContain(TRACES_HELD);
    }
    for (const version of ["0.2.0", "0.10.0", "1.0.0"]) expect((await row(version)).reason, version).not.toContain(TRACES_HELD);
  });

  it("keeps a held node out of its service's Worker cohort and retirement, even with access, and says why", () => {
    // Two nodes of one service, both installable (no access needed to install).
    const f = fixture(2);
    const free = planAgents(f.desired, f.observed);
    const worker = (p: ReturnType<typeof planAgents>) => p.ops.find((op) => op.kind === "monitoring-worker")!;
    expect(worker(free).after).toEqual({ nodes: [shop, workerName(1)], steps: ["prepare", "activate"] });

    const held = planAgents(f.desired, { ...f.observed, holds: new Map([[workerName(1), MALFORMED_CREDENTIALS]]) });
    expect(worker(held).after).toEqual({ nodes: [shop], held: [workerName(1)], steps: ["prepare", "activate"] });
    expect(worker(held).reason).toMatch(KEPT_AS_IS);
    const row = held.ops.find((op) => op.key === workerName(1) && op.kind === "agent-installation")!;
    expect(row.heldAction).toBeUndefined();
    expect(row.reason.startsWith(MALFORMED_CREDENTIALS)).toBe(true);

    // Every node held: no Worker change at all, only the reason.
    const all = planAgents(f.desired, { ...f.observed, holds: new Map([[shop, TRACES_HELD], [workerName(1), MALFORMED_CREDENTIALS]]) });
    expect(worker(all)).toMatchObject({ action: "report", after: { nodes: [], held: [shop, workerName(1)], steps: [] } });
    expect(worker(all).heldAction).toBeUndefined();
    expect(worker(all).reason).toMatch(/^held: /);
    expect(worker(all).reason).toMatch(KEPT_AS_IS);

    // A reviewed removal with access: retired, unless one of its nodes is held.
    const r = fixture(2, expected, { remove: true });
    const removing = planAgents(r.desired, r.observed);
    expect(worker(removing).after).toEqual({ nodes: [], removed: [shop, workerName(1)], steps: ["retire"] });
    const heldRemoval = planAgents(r.desired, { ...r.observed, holds: new Map([[workerName(1), MALFORMED_CREDENTIALS]]) });
    expect(worker(heldRemoval)).toMatchObject({ action: "report", after: { nodes: [], held: [workerName(1)], steps: [] } });
    expect(worker(heldRemoval).heldAction).toBeUndefined();
    expect(worker(heldRemoval).reason).toBe(NOT_RETIRED);
  });

  it("a node held in its new service B while still enrolled in A keeps A from retiring", () => {
    const b = "b.example.com";
    const f = fixture(2, expected, { remove: true });
    const wantedIn = fixture(2, expected).desired.droplets.find((d) => d.name === workerName(1))!.monitoring!;
    f.desired.droplets.find((d) => d.name === workerName(1))!.monitoring = { ...wantedIn, service: b };
    const rows = (p: ReturnType<typeof planAgents>) => new Map(p.ops.filter((op) => op.kind === "monitoring-worker").map((op) => [op.key, op]));

    // Without a hold, shop's reviewed removal retires shop (the mover's old service).
    expect(rows(planAgents(f.desired, f.observed)).get(shop)).toMatchObject({ heldAction: "update", after: { steps: ["retire"] } });

    const held = rows(planAgents(f.desired, { ...f.observed, holds: new Map([[workerName(1), MALFORMED_CREDENTIALS]]) }));
    expect(held.get(shop)).toMatchObject({ action: "report", after: { nodes: [], held: [workerName(1)], steps: [] }, reason: NOT_RETIRED });
    expect(held.get(shop)!.heldAction).toBeUndefined();
    expect(held.get(b)).toMatchObject({ action: "report", after: { nodes: [], held: [workerName(1)], steps: [] } });
    expect(held.get(b)!.reason).toMatch(KEPT_AS_IS);
    expect(held.get(b)!.heldAction).toBeUndefined();
  });

  it("a held node enrolled in two services: neither retires it nor drops it", () => {
    const other = "a.example.com", gone = "gone.example.com";
    const f = fixture(2, expected);
    // Another service, being retired by a reviewed removal (its tombstone), where worker-1 is also enrolled.
    f.observed.inventory.set(gone, { managed: true, service: other, credentialGeneration: 0, tombstone: true });
    f.observed.access.set(gone, access.derived);
    const rows = (p: ReturnType<typeof planAgents>) => new Map(p.ops.filter((op) => op.kind === "monitoring-worker").map((op) => [op.key, op]));
    expect(rows(planAgents(f.desired, f.observed)).get(other)).toMatchObject({ heldAction: "update", after: { removed: [gone], steps: ["retire"] } });

    const held = rows(planAgents(f.desired, { ...f.observed, holds: new Map([[workerName(1), MALFORMED_CREDENTIALS]]),
      enrolledIn: new Map([[workerName(1), [shop, other]]]) }));
    expect(held.get(other)).toMatchObject({ action: "report", after: { nodes: [], held: [workerName(1)], steps: [] }, reason: NOT_RETIRED });
    expect(held.get(other)!.heldAction).toBeUndefined();
    // Its own service keeps expecting it: kept as is, not dropped.
    expect(held.get(shop)).toMatchObject({ action: "report", after: { nodes: [], held: [workerName(1)], steps: [] } });
    expect(held.get(shop)!.reason).toMatch(KEPT_AS_IS);
  });

  it("the inventory reports every service of a node enrolled in two, and holds it in both", async () => {
    const b = "b.example.com";
    // Every journal in state is read (the roster), whichever checkout names its service.
    const f = fixture(2);
    for (const d of f.desired.droplets) if (d.monitoring) d.monitoring.settings.diagnostics.traces = { enabled: false, slow_request_seconds: 5 };
    f.desired.droplets.find((d) => d.name === workerName(1))!.monitoring!.service = b;
    const files = {
      [BOOTSTRAP_FILE]: bootstrap,
      [`rollout/${shop}.json`]: rollout({ [shop]: enrolled() as ApplyEnrollment }),
      [`rollout/${b}.json`]: rollout({ [shop]: { ...enrolled(), service: b } as ApplyEnrollment }, b),
      [`credentials/${shop}.json`]: credentials(shop),
    };
    const gh = fakeGitHub(files);
    const ctx = ctxOf("apply", f.head, gh.fetch, f.observed.review);
    const provider = createMonitoringProvider(ctx, createProductionMonitoringDeps(ctx, allEnv()));
    const observed = await provider.observe(f.desired);
    expect(observed.holds?.get(shop)).toBe("held: Monitoring state is malformed: the node is enrolled in more than one service");
    expect(observed.enrolledIn).toEqual(new Map([[shop, [b, shop]]]));
    const p = provider.diff(f.desired, observed);
    // Held in both services: kept as is in each (never added to a cohort, dropped or retired), while the other
    // node of b (installer access known) still progresses.
    for (const service of [shop, b]) {
      const row = p.ops.find((op) => op.kind === "monitoring-worker" && op.key === service);
      expect(row).toMatchObject({ after: { held: [shop] } });
      expect((row!.after as { nodes: string[] }).nodes).not.toContain(shop);
    }
    expect(p.ops.find((op) => op.kind === "monitoring-worker" && op.key === shop)).toMatchObject({ after: { nodes: [], steps: [] } });
    expect(p.ops.find((op) => op.kind === "monitoring-worker" && op.key === b)).toMatchObject({ after: { nodes: [workerName(1)], steps: ["prepare", "activate"] } });
  });

  describe("installer access (installer grant records plus a fresh Access read)", () => {
    const SSH = `ssh-${shop}`, POLICY = "00000000-0000-4000-8000-0000000001bb";
    const link = { id: POLICY, name: "shared agent access", decision: "non_identity", reusable: true, include: [{ service_token: { token_id: tokenId } }] };
    const people = { id: "pol-people", name: "infra-sync: ssh-admins", decision: "allow", include: [{ email: { email: "admin@example.com" } }], precedence: 1 };
    // The shape the Cloudflare plan builds and verifies (installer-access.ts verified): an app in any other shape is held.
    const app = (...policies: unknown[]) => ({ id: "app-shop", name: `infra-sync: ${SSH}`, type: "self_hosted", domain: SSH,
      app_launcher_visible: false, session_duration: "24h", allow_authenticate_via_warp: true, policies });
    const record = (over: Record<string, unknown> = {}) => ({ v: 1, node: shop, appId: "app-shop", policyId: POLICY, principalId: tokenId, attached: true, revoked: false, ...over });
    const base = { "README.md": "state\n", [BOOTSTRAP_FILE]: bootstrap, [`rollout/${shop}.json`]: rollout({ [shop]: enrolled() as ApplyEnrollment }), [`credentials/${shop}.json`]: credentials(shop) };
    const row = (r: Awaited<ReturnType<typeof plan>>) => agentRows(r.plan.ops).find((op) => op.key === shop)!;

    it("a recorded attachment present on the node's app is the derived grant; no record and no link is no grant", async () => {
      const r = await plan("apply", { ...base, [`installer/${shop}.json`]: record() }, allEnv(), pilot(), { access: { apps: [app(people, { ...link, precedence: 2 })], policies: [link] } });
      expect(r.observed.access.get(shop)).toEqual({ derived: true, independent: false });
      expect(r.observed.holds).toBeUndefined();
      expect(r.gh.cfCalls.every((c) => c.startsWith("GET "))).toBe(true);
      const none = await plan("apply", base, allEnv(), pilot(), { access: { apps: [app(people)], policies: [link] } });
      expect(none.observed.access.get(shop)).toEqual({ derived: false, independent: false });
      expect(none.observed.holds).toBeUndefined();
    });

    it("a recorded attachment gone from the app is an emergency revocation: block revoked, and the node is held", async () => {
      for (const files of [{ ...base, [`installer/${shop}.json`]: record() }, { ...base, [`installer/${shop}.json`]: record({ revoked: true }) }]) {
        const r = await plan("apply", files, allEnv(), pilot(), { access: { apps: [app(people)], policies: [link] } });
        expect(r.observed.access.get(shop)).toEqual({ derived: false, independent: false, block: "revoked" });
        expect(r.observed.holds?.get(shop)).toBe(INSTALLER_HOLDS.revoked);
        expect(row(r)).toMatchObject({ action: "report", reason: expect.stringMatching(/^emergency revocation/) });
        expect(row(r).heldAction).toBeUndefined();
      }
    });

    it("holds an unrecorded link, an overlapping independent grant and an unreadable Access read, naming only the class", async () => {
      const ci = { id: "pol-ci", name: "infra-sync: ci-deploy (prod)", decision: "non_identity", include: [{ service_token: { token_id: tokenId } }], precedence: 1 };
      const cases: Array<[Record<string, unknown>, { apps: unknown[]; policies: unknown[] }, string]> = [
        [base, { apps: [app(people, { ...link, precedence: 2 })], policies: [link] }, INSTALLER_HOLDS.unrecorded],
        [{ ...base, [`installer/${shop}.json`]: record() }, { apps: [app(ci, { ...people, precedence: 2 }, { ...link, precedence: 3 })], policies: [link] }, INSTALLER_HOLDS.overlap],
        [{ ...base, [`installer/${shop}.json`]: record() }, { apps: undefined as unknown as unknown[], policies: [link] }, INSTALLER_HOLDS.unreadable],
        [{ ...base, [`installer/${shop}.json`]: record({ principalId: "00000000-0000-4000-8000-0000000001cc" }) }, { apps: [app(people, { ...link, precedence: 2 })], policies: [link] }, INSTALLER_HOLDS.unverified],
      ];
      for (const [files, access, why] of cases) {
        const r = await plan("apply", files, allEnv(), pilot(), { access });
        expect(r.observed.access.has(shop)).toBe(false);
        expect(r.observed.holds?.get(shop)).toBe(why);
        expect(row(r)).toMatchObject({ action: "report", reason: expect.stringContaining(why) });
        expect(JSON.stringify(r.plan)).not.toContain(tokenId);
        expect(JSON.stringify(r.plan)).not.toContain(POLICY);
      }
      // An independent grant alone (no record) is known access, not a hold.
      const independent = await plan("apply", base, allEnv(), pilot(), { access: { apps: [app(ci, { ...people, precedence: 2 })], policies: [link] } });
      expect(independent.observed.access.get(shop)).toEqual({ derived: false, independent: true });
      expect(independent.observed.holds).toBeUndefined();
    });

    it("a malformed installer record holds every row with the class only", async () => {
      const r = await plan("apply", { ...base, [`installer/${shop}.json`]: record({ extra: 1 }) }, allEnv(), pilot(), { access: { apps: [app(people)], policies: [link] } });
      expect(r.observed.holds?.get(shop)).toBe(INSTALLER_HOLDS.unreadable);
    });
  });

  it("reads the journal of a service present only in state: its tombstone is in the inventory", async () => {
    const gone = "gone.example.org", node = "old.example.org";
    const tombstone = { managed: true, service: gone, credentialGeneration: 1, tombstone: true } satisfies ApplyEnrollment;
    const files = {
      "README.md": "state\n",
      [BOOTSTRAP_FILE]: bootstrap,
      [`rollout/${shop}.json`]: rollout({ [shop]: enrolled() as ApplyEnrollment }),
      [`credentials/${shop}.json`]: credentials(shop),
      [`rollout/${gone}.json`]: rollout({ [node]: tombstone }, gone),
      [`credentials/${node}.json`]: credentials(node),
    };
    for (const mode of ["check", "apply"] as const) {
      const r = await plan(mode, files, allEnv());
      // Neither checkout names gone.example.org or its node.
      expect(r.observed.review?.some((d) => d.service === gone || d.oldService === gone || d.node === node)).toBe(false);
      expect(pilot().desired.droplets.some((d) => d.name === node || d.monitoring?.service === gone)).toBe(false);
      expect(r.observed.held).toBeUndefined();
      // Its installer access is unknown (no SSH app for it): a named hold, so its service is never retired around it.
      expect(r.observed.holds).toEqual(new Map([[node, INSTALLER_HOLDS.noApp]]));
      expect(r.observed.inventory?.get(node)).toEqual(tombstone);
      expect([...r.observed.inventory!.keys()].sort()).toEqual([node, shop]);
      expect(r.gh.calls.every((c) => c.startsWith("GET "))).toBe(true);
      // The extra journal never turns into an error (which would stop every apply) or a change.
      expect(r.plan.diagnostics.filter((d) => d.level === "error")).toEqual([]);
      expect(agentRows(r.plan.ops).every((op) => op.action === "report")).toBe(true);
      // Its cleanup is now visible: a held removal row (installer access is still unknown).
      expect(agentRows(r.plan.ops).find((op) => op.key === node)).toMatchObject({ kind: "agent-installation", action: "report",
        reason: `${INSTALLER_HOLDS.noApp}; would remove agent` });
      expect(agentRows(r.plan.ops).find((op) => op.kind === "monitoring-worker" && op.key === gone)).toMatchObject({ after: { nodes: [], held: [node], steps: [] } });
    }
  });

  it("an orphan tombstone in the account's zones whose SSH app is affirmatively gone is no longer held for unknown access", async () => {
    const gone = "gone.example.com", node = "old.example.com";
    const tombstone = { managed: true, service: gone, credentialGeneration: 1, tombstone: true } satisfies ApplyEnrollment;
    const files = {
      "README.md": "state\n",
      [BOOTSTRAP_FILE]: bootstrap,
      [`rollout/${shop}.json`]: rollout({ [shop]: enrolled() as ApplyEnrollment }),
      [`credentials/${shop}.json`]: credentials(shop),
      [`rollout/${gone}.json`]: rollout({ [node]: tombstone }, gone),
      [`credentials/${node}.json`]: credentials(node),
    };
    const r = await plan("check", files, allEnv());
    // No app of any kind names its SSH hostname in a complete read, and it is not opted in: nothing to revoke.
    expect(r.observed.holds?.has(node) ?? false).toBe(false);
    const row = agentRows(r.plan.ops).find((op) => op.key === node);
    // Known access (none), not the unknown-access hold. Its droplet is gone (no fixture droplet of that name), so the
    // removal is admitted: cut off at the Worker, no SSH remove (the agent went with the droplet).
    expect(row).toMatchObject({ action: "report", heldAction: "delete", before: { access: "none", tombstone: true },
      reason: expect.stringContaining("would remove agent; removal pending: cutting the node off at the Worker; then no SSH remove: the droplet is gone, and its agent with it") });
    expect(r.plan.diagnostics.filter((d) => d.level === "error")).toEqual([]);
  });

  it("holds every row, naming only the class, when a file under rollout/ has no service's name or the listing fails", async () => {
    for (const bad of ["rollout/nested/x.example.com.json", "rollout/UPPER.json", "rollout/-x.json"]) {
      const r = await plan("apply", { [BOOTSTRAP_FILE]: bootstrap, [bad]: rollout({}) }, allEnv());
      expect(r.observed.held).toBe("held: Monitoring state could not be read (malformed)");
      expect(JSON.stringify(r.plan)).not.toContain(bad);
    }
    const gh = fakeGitHub({ [BOOTSTRAP_FILE]: bootstrap, [`rollout/${shop}.json`]: rollout({}) });
    const f = pilot();
    const failingTree: RunContext["fetch"] = async (url, init) =>
      String(url).includes("/git/trees/") ? new Response(JSON.stringify({ message: "synthetic-detail-text" }), { status: 500 }) : gh.fetch(String(url), init);
    const ctx = ctxOf("check", f.head, failingTree, f.observed.review);
    const provider = createMonitoringProvider(ctx, createProductionMonitoringDeps(ctx, allEnv()));
    const observed = await provider.observe(f.desired);
    expect(observed.held).toBe("held: Monitoring state could not be read (unknown)");
    const p = provider.diff(f.desired, observed);
    expect(agentRows(p.ops).length).toBeGreaterThan(0);
    for (const op of agentRows(p.ops)) expect(op).toMatchObject({ action: "report", reason: "held: Monitoring state could not be read (unknown)" });
    expect(JSON.stringify(p)).not.toContain("synthetic-detail-text");
  });

  it("rolloutServices lists every journal's service, sorted, and refuses any other file under rollout/", async () => {
    const list = (paths: string[]) => rolloutServices({ list: async (prefix) => { expect(prefix).toBe("rollout/"); return paths; } });
    expect(await list(["rollout/a.example.com.json", "rollout/b.example.org.json"])).toEqual(["a.example.com", "b.example.org"]);
    expect(await list([])).toEqual([]);
    for (const bad of ["rollout/x/y.json", "rollout/..json", "rollout/a..b.json", "rollout/A.json"]) {
      const e = await list([bad]).catch((err: unknown) => err);
      expect(e).toBeInstanceOf(StateBranchError);
      expect((e as StateBranchError).code).toBe("malformed");
    }
  });

  it("shows a hold on a healthy, unchanged node instead of counting it unchanged", () => {
    const f = fixture(1, expected);
    f.observed.access.set(shop, access.derived);
    expect(planAgents(f.desired, f.observed)).toMatchObject({ ops: [], unchanged: 1 });
    const held = planAgents(f.desired, { ...f.observed, holds: new Map([[shop, MALFORMED_CREDENTIALS]]) });
    expect(held.unchanged).toBe(0);
    expect(held.ops.find((op) => op.kind === "agent-installation")).toMatchObject({ key: shop, action: "report", before: expected, after: expected });
    expect(held.ops.find((op) => op.kind === "monitoring-worker")).toMatchObject({ after: { nodes: [], held: [shop], steps: [] } });
  });
});

describe("approvedHead: whether the commit this apply runs for is still approved", () => {
  const [own, newer, newest] = ["a", "b", "c"].map((x) => x.repeat(40)) as [string, string, string];
  function setup(status: string) {
    const asked: string[] = [], state = { main: own, status };
    const head = approvedHead({ repo: "example/infra", token: "synthetic-token", sha: own, fetch: async (url) => {
      const path = new URL(url).pathname.replace("/repos/example/infra", "");
      asked.push(path);
      const body = path === "/git/ref/heads/main" ? { object: { sha: state.main } } : { status: state.status };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    } });
    return { head, asked, state };
  }

  it("goes on when something else is merged during the run: that merge has its own apply, after this one", async () => {
    const { head, asked, state } = setup("ahead");
    expect(await head()).toBe(own);
    state.main = newer;
    expect(await head()).toBe(own);
    expect(await head()).toBe(own);
    // GitHub is asked once for each new head.
    expect(asked.filter((p) => p.startsWith("/compare/"))).toEqual([`/compare/${own}...${newer}`]);
    state.main = newest;
    expect(await head()).toBe(own);
  });

  it.each(["diverged", "behind", "unknown"])("stops when main was rewritten without it (%s)", async (status) => {
    const { head, state } = setup(status);
    state.main = newer;
    expect(await head()).toBe(newer);
  });
});

describe("production monitoring deps: applier pieces", () => {
  it("apply with MONITORING_AGENTS_ENABLED unset reports rolloutAllowed false", async () => {
    const recheck = (env: NodeJS.ProcessEnv) => productionRecheck({
      env, head: async () => "d".repeat(40), roster: new Map([[shop, [shop, "worker-1.example.com"]]]),
      pending: async () => [{ service: shop, generation: 2, hash: "e".repeat(64), previous: 1, previousHash: "f".repeat(64), approvedSha: "d".repeat(40) }],
      access: async () => new Map(),
    })([shop]);
    for (const value of [undefined, "", "TRUE", "1", "yes"]) {
      expect((await recheck(value === undefined ? {} : { MONITORING_AGENTS_ENABLED: value })).rolloutAllowed).toBe(false);
    }
    const open = await recheck({ MONITORING_AGENTS_ENABLED: "true" });
    expect(open.rolloutAllowed).toBe(true);
    expect(open.head).toBe("d".repeat(40));
    expect([...open.frozen].sort()).toEqual([shop, "worker-1.example.com"]);
  });

  it("heartbeat returns the first authenticated beat after the boundary and undefined at the deadline", async () => {
    let clock = 10_000;
    const sleeps: number[] = [];
    const requests: Array<{ url: string; auth: string | null }> = [];
    const ready = { version: expected.version, configHash: expected.configHash, bootId: "boot-2", active: true };
    const beat = (at: number, bootId = "boot-2") => ({ version: expected.version, configHash: expected.configHash, bootId, at, features: [] });
    const replies = [
      { heartbeats: { [shop]: beat(9_000) }, candidate: null }, // before the boundary
      { heartbeats: { [shop]: beat(16_000, "boot-1") }, candidate: null }, // another boot
      { heartbeats: {}, candidate: { generation: 2, heartbeats: { [shop]: beat(20_500) } } },
    ];
    const fetch = async (url: string, init: RequestInit = {}) => {
      requests.push({ url, auth: new Headers(init.headers).get("authorization") });
      return Response.json(replies.shift() ?? { heartbeats: {}, candidate: null });
    };
    const heartbeat = operatorHeartbeat({ origin: "https://monitor.example.net", readToken: "synthetic-read-token", fetch,
      now: () => clock, sleep: async (ms) => { sleeps.push(ms); clock += ms; } });
    const query = { node: shop, service: shop, ready, after: 10_000, deadline: 160_000 };
    expect(await heartbeat(query)).toEqual({ version: expected.version, configHash: expected.configHash, bootId: "boot-2", at: 20_500,
      authenticated: true, node: shop, service: shop });
    expect(sleeps).toEqual([HEARTBEAT_POLL_MS, HEARTBEAT_POLL_MS]);
    expect(requests[0]).toEqual({ url: `https://monitor.example.net/v1/status?service=${encodeURIComponent(shop)}`, auth: "Bearer synthetic-read-token" });

    // Nothing ever arrives: polls every 5 s, once more at the deadline, then undefined.
    sleeps.length = 0;
    clock = 0;
    expect(await heartbeat({ ...query, after: 0, deadline: 12_000 })).toBeUndefined();
    expect(sleeps).toEqual([5_000, 5_000, 2_000]);
    expect(clock).toBe(12_000);
  });

  it("heartbeat treats an unreadable or refused status as no beat", async () => {
    let clock = 0;
    const answers = [new Response("{", { status: 200 }), new Response("no", { status: 403 })];
    const heartbeat = operatorHeartbeat({ origin: "https://monitor.example.net", readToken: "synthetic-read-token",
      fetch: async () => { const a = answers.shift(); if (!a) throw new TypeError("fetch failed"); return a; },
      now: () => clock, sleep: async (ms) => { clock += ms; } });
    const ready = { ...expected, bootId: "boot", active: true };
    expect(await heartbeat({ node: shop, service: shop, ready, after: 0, deadline: 15_000 })).toBeUndefined();
  });

  it("removal cleanup refuses before any counter bump or Worker call for a held node or service, and never bumps or proves on an unread Worker", async () => {
    const calls: string[] = [];
    const record = (what: string) => async (): Promise<never> => { calls.push(what); throw new Error(what); };
    const cleanup = (held: string[]) => removalCleanup({ credentials: { revokeFirst: record("bump") }, deploy: record("deploy"), committed: record("committed"),
      serving: record("serving"), held: new Set(held), operator: { origin: "https://operator.example.test", readToken: "r", fetch: record("fetch") },
      rolloutEnabled: true, installer: { state: {} as never, cf: {} as never, principalId: tokenId, zoneNames: ["example.com"] }, now: () => 0, sleep: async () => {} });
    const entry = { managed: true, service: shop, credentialGeneration: 0 } as ApplyEnrollment;
    await expect(cleanup([workerName(1)]).quiesce(workerName(1), entry)).rejects.toThrow(/held/);
    await expect(cleanup([shop]).quiesce(workerName(1), entry)).rejects.toThrow(/held/);
    expect(calls).toEqual([]);
    // An unreadable Worker is never proof that no verifier remains, nor a reason to bump and change it blind.
    await expect(cleanup([]).revokeNode(workerName(1), entry)).rejects.toThrow(/could not be read/);
    await expect(cleanup([]).quiesce(workerName(1), entry)).rejects.toThrow(/could not be read/);
    await expect(cleanup([]).quiesce(shop, entry)).rejects.toThrow(/could not be read/);
    expect(calls).toEqual(["serving", "fetch", "serving", "fetch", "serving", "fetch"]);
  });

  it("removal cleanup cuts no node off a service whose published retirement has not landed (its live writer still closing out)", async () => {
    const calls: string[] = [];
    const W = workerName(1);
    const node = (name: string) => ({ node: name, settings: {} }) as unknown as ServiceConfig["nodes"][number];
    const slot = { service: shop, generation: 1, mode: "shadow", nodes: [node(shop), node(W)], hosts: [] } as unknown as ServiceConfig;
    const activeHash = createHash("sha256").update(canonicalJson({ ...slot, verifiers: {} })).digest("hex");
    const served = (tombstone: number) => ({ config: { v: 1, services: [slot], tombstones: [{ service: shop, generation: tombstone }] }, verifiers: [] }) as never;
    const cleanup = (tombstone: number, withdrawing = new Set<string>()) => removalCleanup({ withdrawing, credentials: { revokeFirst: async () => { calls.push("bump"); } },
      deploy: async () => { calls.push("deploy"); throw new Error("deploy"); }, committed: async () => new Map(), serving: async () => served(tombstone),
      held: new Set(), operator: { origin: "https://operator.example.test", readToken: "r",
        fetch: async () => Response.json({ installed: true, generation: 1, activeHash, candidate: null }) },
      rolloutEnabled: true, installer: { state: {} as never, cf: {} as never, principalId: tokenId, zoneNames: ["example.com"] }, now: () => 0, sleep: async () => {} });
    const entry = { managed: true, service: shop, credentialGeneration: 0 } as ApplyEnrollment;
    await expect(cleanup(5).quiesce(W, entry)).rejects.toThrow("cleanup pending: the service's retirement has not landed: the Worker still serves it");
    // Head publishes it again: the hold names the pending withdrawal instead.
    await expect(cleanup(5, new Set([shop])).quiesce(W, entry)).rejects.toThrow("cleanup pending: the service's stalled retirement is being " +
      "withdrawn (head publishes it again): its tombstone is still published above the serving slot");
    expect(calls).toEqual([]);
    // An earlier retirement's tombstone, below the active generation of a re-added service, holds nothing up.
    await expect(cleanup(0).quiesce(W, entry)).rejects.toThrow("deploy");
    expect(calls).toEqual(["bump", "deploy"]);
  });

  it("records a retirement on the Worker's readback; with no provable tombstone, once nothing of the service is served", async () => {
    const slot = { service: shop, generation: 3, mode: "shadow", nodes: [], hosts: [] } as unknown as ServiceConfig;
    const worker = (services: ServiceConfig[], tombstones: { service: string; generation: number }[]) =>
      ({ config: { v: 1, services, tombstones }, verifiers: [] }) as never;
    const status = (generation: number | null, highWater: number) => async () =>
      ({ installed: true, generation, highWater, revision: 1, activeHash: generation === null ? null : "a".repeat(64), candidate: null });
    const recorded: unknown[] = [];
    const record = async (input: unknown) => { recorded.push(input); return "retired"; };
    const run = (serving: never, st: ReturnType<typeof status>) => recordRetirement({ service: shop, serving, status: st, record });
    // The tombstone's own readback.
    expect(await run(worker([], [{ service: shop, generation: 5 }]), status(null, 5))).toBe(RETIRED_NOTE);
    // No tombstone (a re-bootstrapped Worker, or a version made by hand), or a high-water mark past it: nothing serves it.
    expect(await run(worker([], []), status(null, 0))).toBe(RETIRED_NOTE);
    expect(await run(worker([], [{ service: shop, generation: 5 }]), status(null, 8))).toBe(RETIRED_NOTE);
    expect(recorded).toEqual([
      { service: shop, tombstone: 5, worker: { generation: null, highWater: 5, candidate: null } },
      { service: shop, tombstone: null, worker: { generation: null, highWater: 0, candidate: null } },
      { service: shop, tombstone: null, worker: { generation: null, highWater: 8, candidate: null } }]);
    // Still served, or a status naming a slot no version serves: never recorded.
    expect(await run(worker([slot], []), status(3, 3))).toBe("the Worker still serves it");
    expect(await run(worker([], []), status(3, 3))).toBe("the Worker's status names a slot the serving version does not serve");
    expect(recorded).toHaveLength(3);
  });

  it("removal cleanup errors keep their class: the step's own cause, or the Monitoring state error's code", async () => {
    const failing = (e: Error) => removalCleanup({ credentials: { revokeFirst: async () => { throw e; } }, deploy: async () => { throw e; },
      committed: async () => new Map(), serving: async () => undefined, held: new Set([workerName(1)]),
      operator: { origin: "https://operator.example.test", readToken: "r", fetch: async () => { throw e; } }, rolloutEnabled: true, transportAvailable: true,
      installer: { state: { read: async () => { throw e; } } as never, cf: {} as never, principalId: tokenId, zoneNames: ["example.com"] }, now: () => 0, sleep: async () => {} });
    const entry = { managed: true, service: shop, credentialGeneration: 0 } as ApplyEnrollment;
    const held = failing(new Error("unused")).quiesce(workerName(1), entry);
    await expect(held).rejects.toBeInstanceOf(CleanupError);
    await expect(held).rejects.toThrow("cleanup pending: the node or its service is held");
    const grant = failing(new StateBranchError("conflict", "synthetic conflict")).reconcileDerived(workerName(2), { derived: true, independent: false, revision: "r" }, "revoke");
    await expect(grant).rejects.toBeInstanceOf(CleanupError);
    await expect(grant).rejects.toThrow(/^cleanup pending: Monitoring state conflict$/);
    // Anything else is thrown as it is: the applier reports its generic cleanup cause, never upstream text.
    const other = new TypeError("synthetic upstream text");
    await expect(failing(other).reconcileDerived(workerName(2), { derived: true, independent: false, revision: "r" }, "revoke")).rejects.toBe(other);
  });

  it("adapts the credential store's 4-argument enrollment to the transport's 3-argument form", async () => {
    const seen: unknown[][] = [];
    const enrollment = transportEnrollment({ enrollment: async (...args) => { seen.push(args); return undefined; } }, new Map([[shop, "svc.example.com"]]));
    await enrollment(shop, 0, "a".repeat(64));
    expect(await enrollment("other.example.com", 0, "a".repeat(64))).toBeUndefined();
    expect(seen).toEqual([[shop, 0, "a".repeat(64), "svc.example.com"]]);
  });

  it("decodes the credential key only from 32 bytes of unpadded base64url", () => {
    const bytes = Buffer.alloc(32, 9);
    expect(decodeCredentialKey(bytes.toString("base64url"))).toEqual(new Uint8Array(bytes));
    for (const bad of [undefined, "", bytes.toString("base64"), `${bytes.toString("base64url")}=`, Buffer.alloc(31).toString("base64url"),
      Buffer.alloc(33).toString("base64url")]) {
      expect(decodeCredentialKey(bad)).toBeUndefined();
    }
  });

  it("builds the uploader bundle from GITHUB_SHA and the bundled module", async () => {
    const dir = await mkdtemp(join(tmpdir(), "infra-t5-bundle-"));
    try {
      const path = join(dir, "worker.js");
      await writeFile(path, "export default {};\n");
      expect(await workerBundle({ GITHUB_SHA: "e".repeat(40) }, path)).toEqual({ source: "e".repeat(40), module: "export default {};\n",
        sha256: createHash("sha256").update("export default {};\n").digest("hex"), bindingFormat: "chunks-v1" });
      expect(await workerBundle({}, path)).toBeUndefined();
      expect(await workerBundle({ GITHUB_SHA: "e".repeat(40) }, join(dir, "absent.js"))).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("production monitoring deps: the applier", () => {
  const op = (key: string): PlanOp => ({ provider: "monitoring", module: "monitoring", kind: "agent-installation", key, droplet: key,
    action: "create", before: null, after: { version: "1.2.3", configHash: "d".repeat(64), service: shop, step: "install" }, reason: "approved agent change" });
  const withResults = (ctx: RunContext) => {
    const results = new RunResults();
    results.publishOneUptime(new Map());
    results.publishCloudflare([{ id: "0".repeat(32), name: "example.com" }]);
    return { ...ctx, results };
  };
  /** The applier of an apply with every input, over the read-only GitHub fake; `edit` changes the run context. */
  async function built(env: Record<string, string>, edit: (ctx: RunContext) => RunContext = withResults, ops: readonly PlanOp[] = [op(shop)]) {
    const f = pilot();
    const gh = fakeGitHub({ [BOOTSTRAP_FILE]: bootstrap, [`rollout/${shop}.json`]: rollout({}) });
    const ctx = edit(ctxOf("apply", f.head, gh.fetch, f.observed.review));
    const deps = createProductionMonitoringDeps(ctx, env);
    expect(gh.calls).toEqual([]);
    const result = await deps.applier!({ desired: f.desired, ops });
    return { gh, result };
  }
  const on = (): Record<string, string> => ({ ...allEnv(), MONITORING_AGENTS_ENABLED: "true", GITHUB_SHA: "f".repeat(40) });

  it("holds every change, reading and writing nothing, while the rollout switch is off", async () => {
    for (const value of [undefined, "false", "TRUE", "1"]) {
      const env = on();
      if (value === undefined) delete env["MONITORING_AGENTS_ENABLED"];
      else env["MONITORING_AGENTS_ENABLED"] = value;
      const { gh, result } = await built(env);
      expect(result.held).toBe(APPLIER_HELD.switchOff);
      expect(gh.calls).toEqual([]);
      expect(gh.cfCalls).toEqual([]);
      // Inert: no approved plan (applyAgents skips every op), and nothing it could call does anything.
      expect(await result.deps.approvedPlan()).toBeUndefined();
      expect(result.deps.worker.services.size).toBe(0);
      expect(await result.remote.run(shop, "status", {} as never)).toMatchObject({ ok: false });
      await expect(result.deps.recheck([shop])).rejects.toThrow(APPLIER_HELD.switchOff);
    }
  });

  it("names a missing approved run and tells no base from a base that failed to load, reading nothing", async () => {
    const cases: [(ctx: RunContext) => RunContext, string][] = [
      [(ctx) => ({ ...withResults(ctx), run: undefined }), NO_APPROVED_RUN],
      [(ctx) => ({ ...withResults(ctx), run: { approvedSha: ctx.run!.approvedSha, head: ctx.run!.head, baseUnavailable: "none" } }), `held: ${BASE_UNKNOWN.none}`],
      [(ctx) => ({ ...withResults(ctx), run: { approvedSha: ctx.run!.approvedSha, head: ctx.run!.head, baseUnavailable: "unloadable" } }), `held: ${BASE_UNKNOWN.unloadable}`],
      [(ctx) => ctx, APPLIER_HELD.results],
      [(ctx) => { const r = withResults(ctx); r.results.publishCloudflare(undefined); return r; }, APPLIER_HELD.results],
    ];
    for (const [edit, reason] of cases) {
      const { gh, result } = await built(on(), edit);
      expect(result.held).toBe(reason);
      expect(gh.calls).toEqual([]);
    }
  });

  it("names only the missing inputs: the OneUptime URL, the bundle commit, the Cloudflare token", async () => {
    const env = on();
    delete env["GITHUB_SHA"];
    const { gh, result } = await built(env, (ctx) => {
      const r = withResults(ctx);
      return { ...r, account: { ...r.account, oneuptime: undefined }, secrets: new Secrets({}) };
    });
    expect(result.held).toBe("monitoring is not configured: account.oneuptime.url, GITHUB_SHA, CF_API_TOKEN");
    expect(gh.calls).toEqual([]);
  });

  it("holds, after reading only, when the operator tokens are not the bootstrap's; a planned change the approved plan lacks holds only its node", async () => {
    // The bootstrap fixture's digests are not those of allEnv's synthetic tokens.
    const tokens = await built(on());
    expect(tokens.result.held).toBe(APPLIER_HELD.tokens);
    expect(tokens.gh.calls.every((c) => c.startsWith("GET "))).toBe(true);
    const env = on();
    const digests = { read: createHash("sha256").update(env["MONITORING_OPERATOR_READ_TOKEN"]!).digest("hex"),
      write: createHash("sha256").update(env["MONITORING_OPERATOR_TOKEN"]!).digest("hex") };
    const f = fixture();
    f.head.monitoringProfiles["web"]!.diagnostics.traces = { enabled: false, slow_request_seconds: 5 };
    f.desired = desiredOf(f.head);
    const gh = fakeGitHub({ [BOOTSTRAP_FILE]: { ...bootstrap, operatorDigests: digests }, [`rollout/${shop}.json`]: rollout({}) });
    const deps = createProductionMonitoringDeps(withResults(ctxOf("apply", f.head, gh.fetch, f.observed.review)), env);
    // The planned install is not the approved plan's (the fixture's installer access is people-only: no install is
    // approved). That holds only that node, not the run: the applier goes on (here to the Worker bundle, absent).
    const result = await deps.applier!({ desired: f.desired, ops: [op(shop)] });
    expect(result.held).toBe("monitoring is not configured: monitoring-worker/dist/worker.js");
    expect(gh.calls.every((c) => c.startsWith("GET "))).toBe(true);
    expect(gh.cfCalls.every((c) => c.startsWith("GET "))).toBe(true);
    expect(JSON.stringify(result.held)).not.toContain(env["MONITORING_OPERATOR_TOKEN"]!);
  });

  it("accepts a manifest with one or two slots per service, in any number of services, and nothing trust() refuses", async () => {
    const { encodeWorkerBindings } = await import("../../src/monitoring/worker-bindings.js");
    const { workerConfigJson } = await import("../../src/monitoring/worker-config.js");
    const slot = (service: string, generation: number) => ({ service, generation, mode: "shadow" as const, hosts: [],
      nodes: [{ node: service, version: "1.2.3", configHash: "e".repeat(64), workloads: ["app/web"], settings: pilot().desired.droplets[0]!.monitoring!.settings }] });
    const digest = (text: string) => createHash("sha256").update(text).digest("hex");
    const encode = (services: ReturnType<typeof slot>[]) => ({ ...encodeWorkerBindings(workerConfigJson({ v: 1, services, tombstones: [] }),
      JSON.stringify(services.map((s) => ({ service: s.service, generation: s.generation, node: s.service, sha256: digest(`${s.service}:${s.generation}`) }))), 7),
      OPERATOR_READ_SHA256: digest("read"), OPERATOR_WRITE_SHA256: digest("write") });
    expect(workerPreflight(encode([slot(shop, 1)]))).toBe(true);
    expect(workerPreflight(encode([slot(shop, 1), slot(shop, 2)]))).toBe(true);
    expect(workerPreflight(encode([slot(shop, 1), slot(shop, 2), slot("other.example.com", 1)]))).toBe(true);
    expect(workerPreflight(encode([]))).toBe(true);
    expect(workerPreflight(encode([slot(shop, 1), slot(shop, 2), slot(shop, 3)]))).toBe(false);
    expect(workerPreflight({})).toBe(false);
  });

  it("compares the planned agent changes with the approved ops as applyAgents matches them", () => {
    const a = op(shop), b = op(workerName(1));
    const report = { ...op(workerName(2)), action: "report" as const };
    const worker: PlanOp = { ...op(shop), kind: "monitoring-worker" };
    expect(sameChanges([b, a, report, worker], [a, b])).toBe(true);
    expect(sameChanges([a], [a, b])).toBe(false);
    expect(sameChanges([a, b], [a])).toBe(false);
    expect(sameChanges([{ ...a, after: { ...(a.after as object), version: "1.2.4" } }], [a])).toBe(false);
    expect(sameChanges([{ ...a, heldAction: "create" }], [a])).toBe(false);
    expect(sameChanges([], [])).toBe(true);
  });
});

describe("production monitoring deps: the applier's activation fence", () => {
  const row = (service: string, approvedSha = "a".repeat(40), generation = 2): PendingActivation =>
    ({ service, generation, hash: createHash("sha256").update(`${service}:${generation}`).digest("hex"), previous: 1, previousHash: "1".repeat(64), approvedSha });
  /** An in-memory journal (begin refuses a second outstanding record per service) and a deploy result whose activate()
   * begins `begins` through the deployer's journal. */
  function world(before: PendingActivation[]) {
    const rows = [...before];
    const inner: ActivationJournal = {
      pending: async () => structuredClone(rows),
      begin: async (r) => { if (rows.some((x) => x.service === r.service)) throw new Error("outstanding"); rows.push(structuredClone(r)); },
      clear: async (r) => { rows.splice(rows.findIndex((x) => x.service === r.service && x.hash === r.hash), 1); },
      commitEdge: async () => "committed", markClosingOut: async () => {},
    };
    const fence = activationFence(inner);
    let begins: PendingActivation[] = [];
    const result = { outcome: "deployed", version: "b".repeat(40), services: new Map(), prepared: () => true, restore: async () => {},
      activate: async () => { for (const r of begins) await fence.journal.begin(r); } } as DeployResult;
    return { inner, fence, worker: fence.worker(result), result, rows, setBegins: (r: PendingActivation[]) => { begins = r; } };
  }

  it("ignores exactly the cohort activation this run's worker.activate began, and freezes every other outstanding one", async () => {
    const sha = "a".repeat(40), other = "e".repeat(40);
    const atBuildSame = row("built.example.com", sha), previousRun = row("previous.example.com", other, 5);
    const w = world([atBuildSame, previousRun]);
    const own = row(shop, sha);
    w.setBegins([own]);
    await w.worker.activate(shop, { bootId: "boot-1", switchedAt: 1 });
    expect(w.rows).toContainEqual(own);
    // Mid-run: another approval begins one, a removal pass of this run leaves one stuck (through the journal itself),
    // and the main pass's deployer begins one outside activate() (as an edge-only activation in its own run()).
    const anotherApproval = row("another.example.com", other);
    const stuckRemoval = row(workerName(1), sha, 3);
    const edge = row("edge.example.com", sha);
    await w.inner.begin(anotherApproval);
    await w.inner.begin(stuckRemoval);
    await w.fence.journal.begin(edge);
    expect(await w.fence.pending()).toEqual([atBuildSame, previousRun, anotherApproval, stuckRemoval, edge]);
    // The same service at another generation or hash, or under another approval, is not the record activate() began.
    await w.inner.clear(own);
    for (const lookalike of [{ ...own, generation: 3 }, { ...own, hash: "f".repeat(64) }, { ...own, approvedSha: other }]) {
      await w.inner.begin(lookalike);
      expect(await w.fence.pending()).toContainEqual(lookalike);
      await w.inner.clear(lookalike);
    }
    // The recheck freezes every kept service's roster and nothing of the ignored one.
    await w.inner.begin(own);
    const recheck = productionRecheck({ env: { MONITORING_AGENTS_ENABLED: "true" }, head: async () => sha, pending: w.fence.pending,
      roster: new Map([[shop, [shop, workerName(2)]], [workerName(1), [workerName(1)]]]), access: async () => new Map() });
    const { frozen } = await recheck([shop]);
    expect(frozen.has(shop)).toBe(false);
    expect(frozen.has(workerName(2))).toBe(false);
    expect(frozen.has(workerName(1))).toBe(true);
    expect([...frozen]).toEqual(expect.arrayContaining(["built.example.com", "previous.example.com", "another.example.com", "edge.example.com"]));
  });

  it("does not count a begin that fails, and passes the rest of the deploy result through unchanged", async () => {
    const sha = "a".repeat(40);
    const w = world([row(shop, "e".repeat(40))]);
    w.setBegins([row(shop, sha)]);
    await expect(w.worker.activate(shop)).rejects.toThrow("outstanding");
    expect(await w.fence.pending()).toEqual([row(shop, "e".repeat(40))]);
    expect(w.worker.services).toBe(w.result.services);
    expect(w.worker.outcome).toBe("deployed");
    (w.result as { outcome: DeployResult["outcome"] }).outcome = "failed";
    expect(w.worker.outcome).toBe("failed");
  });
});

describe("production monitoring deps: the applier's trusted inputs", () => {
  const W1 = workerName(1), W2 = workerName(2);
  const derived = new Map([[shop, access.derived], [W1, access.derived], [W2, access.derived]]);

  it("gives opted-in nodes their live ID, arch, generation and access, and an enrolled opted-out node its RECORDED ID", () => {
    const f = fixture(3);
    // W2 opted out; its droplet is now a new instance (id 99) under the same name.
    delete f.head.droplets.find((d) => d.file.name === W2)!.file.monitoring;
    const desired = desiredOf(f.head);
    desired.droplets.find((d) => d.name === W2)!.observed!.id = 99;
    const entries = new Map([[W2, enrolled() as ApplyEnrollment]]);
    const allow = trustedAllowlist({ desired, entries, instanceIds: new Map([[W2, 3]]), credentialGenerations: new Map([[shop, 0], [W1, 4]]),
      access: derived, arch: () => "linux-amd64" });
    expect(allow).toEqual(new Map([[shop, new Map([
      [shop, { instanceId: 1, arch: "linux-amd64", credentialGeneration: 0, access: access.derived }],
      [W1, { instanceId: 2, arch: "linux-amd64", credentialGeneration: 4, access: access.derived }],
      [W2, { instanceId: 3, access: access.derived }],
    ])]]));
  });

  it("takes each node's architecture from its pinned release manifest only when that lists exactly one", () => {
    const f = fixture();
    const d = desiredOf(f.head).droplets[0]!;
    const manifest = (sha256: Record<string, string>) => ({ "1.2.3": { version: "1.2.3", sha256 } as never });
    expect(releaseArch(manifest({ "linux-amd64": "c".repeat(64) }))(d)).toBe("linux-amd64");
    expect(releaseArch(manifest({ "linux-arm64": "c".repeat(64) }))(d)).toBe("linux-arm64");
    expect(releaseArch(manifest({ "linux-amd64": "c".repeat(64), "linux-arm64": "d".repeat(64) }))(d)).toBe("linux-amd64");
    expect(releaseArch(manifest({}))(d)).toBeUndefined();
    expect(releaseArch({})(d)).toBeUndefined();
    expect(releaseArch({ "1.2.4": { version: "1.2.4", sha256: { "linux-amd64": "c".repeat(64) } } })(d)).toBeUndefined();
    expect(releaseArch(manifest({ "linux-amd64": "c".repeat(64) }))({ ...d, monitoring: undefined } as never)).toBeUndefined();
  });

  it("never overrides a live ID with a recorded one: an opted-in replacement stays unproven and held", () => {
    const f = fixture(2);
    const desired = desiredOf(f.head);
    desired.droplets.find((d) => d.name === W1)!.observed!.id = 77;
    const allow = trustedAllowlist({ desired, entries: new Map([[W1, enrolled() as ApplyEnrollment]]), instanceIds: new Map([[W1, 2]]),
      credentialGenerations: new Map(), access: derived, arch: () => undefined });
    expect(allow.get(shop)?.get(W1)).toEqual({ instanceId: 77, access: access.derived });
  });

  it("carries a held node's active entry byte for byte, adds nothing unapproved and keeps an unquiesced removal", () => {
    const settings = pilot().desired.droplets[0]!.monitoring!.settings;
    const entry = (node: string, hash: string) => ({ node, version: "1.2.3", configHash: hash.repeat(64), workloads: ["app/web"], settings: structuredClone(settings) });
    const active = { service: shop, generation: 3, mode: "shadow" as const, hosts: [], nodes: [entry(shop, "1"), entry(W1, "2"), entry(W2, "3")] };
    const serving = { versionId: "v", source: "b".repeat(40), config: { v: 1 as const, services: [active], tombstones: [] }, verifiers: [] };
    // Desired: shop changed (approved), W1 changed (held: no approved change), W2 removed (not quiesced), W3 new (not approved).
    const W3 = workerName(3);
    const desired = { v: 1 as const, tombstones: [], services: [{ ...active, generation: 1, nodes: [entry(shop, "4"), entry(W1, "5"), entry(W3, "6")] }] };
    const config = { ...desired.services[0]!.nodes[0]!, service: shop } as unknown;
    const changes = new Map<string, unknown>([[shop, { kind: "deploy", config }], [W2, { kind: "remove" }]]);
    const proposal = mainProposal({ desired, serving, active: new Map([[shop, 3]]), approved: { changes } as never, heldServices: new Set() });
    // shop's approved entry is taken only when its configHash is the approved config's (the install e2e takes one): here
    // the approved config is not a valid one, so shop is carried as well.
    expect(proposal.services[0]!.nodes).toEqual([entry(shop, "1"), entry(W1, "2"), entry(W2, "3")]);
    expect(proposal.services[0]!.generation).toBe(3);
    // A held service is left out entirely; an unknown active slot is left out too.
    expect(mainProposal({ desired, serving, active: new Map([[shop, 3]]), approved: { changes } as never, heldServices: new Set([shop]) }).services).toEqual([]);
    expect(mainProposal({ desired, serving, active: new Map(), approved: { changes } as never, heldServices: new Set() }).services).toEqual([]);
  });

  it("retires a service only when every node of it is an admitted, unheld removal, above the high-water mark and any tombstone", () => {
    const node = (n: string) => ({ node: n, version: "1.2.3", configHash: "1".repeat(64), workloads: [], settings: {} as never });
    const slot = { service: shop, generation: 2, mode: "shadow" as const, hosts: [], nodes: [node(shop), node(W1)] };
    const serving = { versionId: "v", source: "b".repeat(40), config: { v: 1 as const, services: [slot], tombstones: [{ service: shop, generation: 7 }] }, verifiers: [] };
    const desired = { v: 1 as const, services: [], tombstones: [] };
    const both = new Map([[shop, { kind: "remove" }], [W1, { kind: "remove" }]]) as never;
    const base = { serving, desired, highWater: new Map([[shop, 4]]), heldServices: new Set<string>(), holdOut: new Set<string>(), enrolled: new Map() };
    expect(retiringServices({ ...base, approved: { changes: both } })).toEqual(new Map([[shop, { nodes: [shop, W1], generation: 8 }]]));
    expect(retiringServices({ ...base, approved: { changes: new Map([[shop, { kind: "remove" }]]) as never } })).toEqual(new Map());
    expect(retiringServices({ ...base, approved: { changes: both }, holdOut: new Set([W1]) })).toEqual(new Map());
    expect(retiringServices({ ...base, approved: { changes: both }, heldServices: new Set([shop]) })).toEqual(new Map());
    expect(retiringServices({ ...base, approved: { changes: new Map([[shop, { kind: "remove" }], [W1, { kind: "remove", held: true }]]) as never } })).toEqual(new Map());
    // A node enrolled in it but in no slot must be an admitted removal too.
    expect(retiringServices({ ...base, approved: { changes: both }, enrolled: new Map([[W2, enrolled() as ApplyEnrollment]]) })).toEqual(new Map());
    expect(retiringServices({ ...base, approved: { changes: both }, highWater: new Map() })).toEqual(new Map());
  });

  it("retires an edge-only service (no agent node in any slot or enrollment) with no node to bump, above every slot too", () => {
    const edge = (n: string) => ({ node: n, configHash: "1".repeat(64), workloads: [], settings: {} as never });
    // Its active slot, and a later slot an earlier run uploaded but never prepared (above the high-water mark).
    const slots = [2, 9].map((generation) => ({ service: shop, generation, mode: "live" as const, hosts: [], nodes: [edge(shop)] }));
    const serving = { versionId: "v", source: "b".repeat(40), config: { v: 1 as const, services: slots, tombstones: [{ service: shop, generation: 7 }] }, verifiers: [] };
    const base = { serving, desired: { v: 1 as const, services: [], tombstones: [] }, highWater: new Map([[shop, 4]]), approved: { changes: new Map() } as never,
      heldServices: new Set<string>(), holdOut: new Set<string>(), enrolled: new Map() };
    expect(retiringServices(base)).toEqual(new Map([[shop, { nodes: [], generation: 10 }]]));
    // Held, its root held out, its status unreadable, or still published: left as it is.
    expect(retiringServices({ ...base, heldServices: new Set([shop]) })).toEqual(new Map());
    expect(retiringServices({ ...base, holdOut: new Set([shop]) })).toEqual(new Map());
    expect(retiringServices({ ...base, highWater: new Map() })).toEqual(new Map());
    expect(retiringServices({ ...base, desired: { v: 1, services: [slots[0]!], tombstones: [] } })).toEqual(new Map());
    // An agent enrolled in it that is not an admitted removal keeps today's rule: not retired.
    expect(retiringServices({ ...base, enrolled: new Map([[W1, enrolled() as ApplyEnrollment]]) })).toEqual(new Map());
  });
});

describe("production monitoring deps: wiring", () => {
  it("masks every MONITORING_ENV value in all output", () => {
    for (const name of MONITORING_ENV) expect(SECRET_NAMES).toContain(name);
    const env = allEnv();
    const secrets = new Secrets(env);
    for (const name of MONITORING_ENV) expect(secrets.redact(`error near ${env[name]}!`)).toBe("error near ***!");
  });

  it("the Apply step env of apply.yml contains every MONITORING_ENV name", async () => {
    const wf = parse(await readFile(join(ROOT, ".github/workflows/apply.yml"), "utf8")) as {
      jobs: Record<string, { steps: Array<{ name?: string; id?: string; env?: Record<string, string> }> }>;
    };
    const apply = wf.jobs["apply"]!.steps.find((s) => s.name === "Apply" && s.id === "apply")!;
    for (const name of MONITORING_ENV) expect(apply.env?.[name]).toBe(`\${{ secrets.${name} }}`);
  });

  it("passes the Worker's paging login only when all six values are set, and names the rest when some are", async () => {
    const names = Object.values(PAGING_ENV), full = Object.fromEntries(names.map((n) => [n, `synthetic-${n}`]));
    expect(pagingInputs(new Secrets({}))).toEqual({ missing: [] });
    expect(pagingInputs(new Secrets(Object.fromEntries(names.map((n) => [n, ""]))))).toEqual({ missing: [] }); // An unset GitHub secret is an empty string.
    expect(pagingInputs(new Secrets(full))).toEqual({ missing: [], paging: Object.fromEntries(Object.entries(PAGING_ENV).map(([k, n]) => [k, full[n]])) });
    expect(pagingInputs(new Secrets({ ...full, MONITORING_PAGING_API_KEY: "" }))).toEqual({ missing: ["MONITORING_PAGING_API_KEY"] });
    // CI's own OneUptime key is never taken for the Worker's.
    expect(pagingInputs(new Secrets({ ONEUPTIME_API_KEY: "synthetic-ci-key" }))).toEqual({ missing: [] });
    const secrets = new Secrets(full);
    for (const n of names) expect(secrets.redact(`near ${full[n]}!`)).toBe("near ***!");
  });

  it("the state branch name has one home", () => {
    expect(MONITORING_STATE_BRANCH).toBe(CORE_BRANCH);
  });

  it("the bundle script produces one ESM file", async () => {
    const pkg = JSON.parse(await readFile(join(ROOT, "monitoring-worker/package.json"), "utf8")) as { scripts: Record<string, string> };
    // The script runs through sh: unquote single-quoted words the way it does.
    const [bin, ...args] = pkg.scripts["bundle"]!.split(" ").map((w) => w.replace(/^'(.*)'$/, "$1"));
    expect(args).toContain("--external:cloudflare:*");
    expect(bin).toBe("esbuild");
    expect(args).toContain("--outfile=dist/worker.js");
    const dir = await mkdtemp(join(tmpdir(), "infra-t5-esbuild-"));
    try {
      const out = join(dir, "worker.js");
      await run(join(ROOT, "monitoring-worker/node_modules/.bin/esbuild"),
        args.map((a) => (a === "--outfile=dist/worker.js" ? `--outfile=${out}` : a)), { cwd: join(ROOT, "monitoring-worker") });
      expect(await readdir(dir)).toEqual(["worker.js"]);
      const text = await readFile(out, "utf8");
      const imports = [...text.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
      expect(imports.every((i) => i!.startsWith("cloudflare:"))).toBe(true);
      expect(text).toMatch(/^export \{/m);
      expect(text).not.toMatch(/\brequire\(/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("production installer deps (the Cloudflare provider's grant inputs)", () => {
  const head = config();
  const ctx = (mode: RunMode, fetch: RunContext["fetch"]) => ctxOf(mode, head, fetch);

  it("approves the rollout only for exactly MONITORING_AGENTS_ENABLED=true", () => {
    const gh = fakeGitHub({});
    for (const [value, on] of [["true", true], ["TRUE", false], ["1", false], ["true ", false], ["", false], [undefined, false]] as const) {
      const env: Record<string, string> = { INFRA_GH_TOKEN: "synthetic-infra-gh-token-value", ...(value === undefined ? {} : { MONITORING_AGENTS_ENABLED: value }) };
      expect([value, createProductionInstallerDeps(ctx("apply", gh.fetch), env).rolloutEnabled]).toEqual([value, on]);
    }
  });

  it("carries this build's open agent transport (AGENT_TRANSPORT_AVAILABLE), whatever the switch says", () => {
    const gh = fakeGitHub({});
    expect(AGENT_TRANSPORT_AVAILABLE).toBe(true);
    for (const env of [{}, { MONITORING_AGENTS_ENABLED: "true" }, { INFRA_GH_TOKEN: "synthetic-infra-gh-token-value", MONITORING_AGENTS_ENABLED: "true" }]) {
      expect(createProductionInstallerDeps(ctx("apply", gh.fetch), env).transportAvailable).toBe(AGENT_TRANSPORT_AVAILABLE);
    }
  });

  it("opens Monitoring state writable in apply only; without its token the inventory is unread, never empty", async () => {
    for (const [mode, writable] of [["apply", true], ["check", false], ["drift", false]] as const) {
      const gh = fakeGitHub({ "README.md": "state\n" });
      const deps = createProductionInstallerDeps(ctx(mode, gh.fetch), { INFRA_GH_TOKEN: "synthetic-infra-gh-token-value" });
      expect(deps.missing).toBeUndefined();
      expect([mode, (await deps.state())?.writable]).toEqual([mode, writable]);
    }
    const gh = fakeGitHub({ "README.md": "state\n" });
    const none = createProductionInstallerDeps(ctx("apply", gh.fetch), {});
    expect(none.missing).toBe("INFRA_GH_TOKEN");
    expect(gh.calls).toEqual([]);
  });
});

describe("dueWork: the applier-only work no agent change op triggers (U3)", () => {
  type Intent = Parameters<typeof dueWork>[0]["intent"];
  const intent = (o: { ops?: PlanOp[]; held?: string[]; forget?: string[]; wanted?: string[]; inventory?: [string, ApplyEnrollment][];
    changes?: [string, unknown][]; holds?: [string, string][] } = {}) => ({
    ops: o.ops ?? [], heldServices: new Set(o.held ?? []), holds: new Map(o.holds ?? []),
    approvedPlan: { sha, oneUptimeObserve: false, forget: new Set(o.forget ?? []), wanted: new Set(o.wanted ?? []), inventory: new Map(o.inventory ?? []),
      changes: new Map(o.changes ?? []) },
  }) as unknown as Intent;
  const head = config(1), off = config(1);
  delete off.droplets[0]!.file.monitoring;
  const W = workerName(1);
  const tomb = { managed: true, service: shop, credentialGeneration: 0, tombstone: true } as const;
  const op = { module: "monitoring", provider: "monitoring", kind: "agent-installation", key: shop, droplet: shop, action: "create",
    before: null, after: { service: shop }, reason: "approved agent change" } as PlanOp;

  it("names each kind of due work, and nothing else", () => {
    const pending = [{ service: "other.example.com", generation: 3, hash: "a".repeat(64), previous: 2, previousHash: "b".repeat(64), approvedSha: sha }];
    const due = dueWork({ intent: intent({ forget: [W], wanted: [shop], inventory: [[shop, { ...enrolled(), ...tomb }], ["c.example.com", { ...tomb, service: "c.example.com" }]],
      changes: [["c.example.com", { kind: "remove", held: true }]] }), base: off, head, pending, committed: new Map() });
    expect(due.worker).toEqual(new Map([["other.example.com", DUE.pending(3)], [shop, DUE.worker]]));
    expect(due.records).toEqual(new Map([[W, { action: "delete", record: "forget", reason: DUE.forget }], [shop, { action: "update", record: "cancel", reason: DUE.cancel }]]));
    // A held removal already recording its tombstone is not due again; one with no tombstone yet is.
    const fresh = dueWork({ intent: intent({ inventory: [["c.example.com", { managed: true, service: "c.example.com", credentialGeneration: 0 }]],
      changes: [["c.example.com", { kind: "remove", held: true }]] }), head, committed: new Map([[shop, "a".repeat(64)]]), pending: [] });
    expect(fresh.records).toEqual(new Map([["c.example.com", { action: "update", record: "opt-out", reason: DUE.optOut }]]));
    // No reviewed base: no base-to-head change is inferred, so no Worker trigger but a pending row or a first deploy.
    expect(fresh.worker).toEqual(new Map());
    expect(dueWork({ intent: intent(), head, pending: [], committed: new Map() }).worker).toEqual(new Map());
  });

  it("a service with an agent change op, or a held service, has no Worker trigger: the change carries it, or the hold names it", () => {
    for (const i of [intent({ ops: [op] }), intent({ held: [shop] })]) {
      expect(dueWork({ intent: i, base: off, head, pending: [], committed: new Map() }).worker).toEqual(new Map());
    }
    // An unchanged agent service with a committed receipt has nothing due. A service gone from head that the Worker
    // never served (no committed receipt) has nothing to retire.
    expect(dueWork({ intent: intent(), base: head, head, pending: [], committed: new Map([[shop, "a".repeat(64)]]) }).worker).toEqual(new Map());
    expect(dueWork({ intent: intent(), base: head, head: off, pending: [], committed: new Map() }).worker).toEqual(new Map());
  });

  it("compares an edge-only service's committed content with what head publishes", () => {
    const edge = config(1);
    const file = edge.droplets[0]!.file;
    file.monitoring = { profile: "web", mode: "shadow", diagnostics: { host_metrics: false, local_recording: { enabled: false, max_mb: 500 } },
      checks: { agent_silent: { enabled: false } } } as typeof file.monitoring;
    const content = new Map([[shop, "0".repeat(64)]]);
    // Published, its content differs: due.
    expect(dueWork({ intent: intent(), base: edge, head: edge, pending: [], committed: new Map([[shop, "a".repeat(64)]]), content }).worker)
      .toEqual(new Map([[shop, DUE.differs]]));
    // An unpublished service has no desired content (desiredEdgeContent, worker-config.test.ts), so it is never compared.
  });

  it("a site's second name is due only when it really starts or stops being counted", () => {
    const service = workerService("site-web");
    const site = (over: object) => {
      const c = config(1);
      c.workers = [{ source: "workers/site-web.yaml", file: { name: "site-web", repo: "https://github.com/example-org/app", owners: c.droplets[0]!.file.owners!, proxies: [], hostnames: [], frozen: false,
        access: [{ pattern: "*", rules: [{ path: "/", who: ["everyone"] }] }], monitoring: { profile: "site", mode: "shadow" }, ...over } }];
      delete c.droplets[0]!.file.monitoring;
      c.monitoringProfiles["site"] = { name: "site", checks: { http_unavailable: { enabled: true, severity: "critical", duration_minutes: 2 } }, diagnostics: {}, incident: { recovery_minutes: 30 } };
      return c;
    };
    const both = site({ hostnames: ["www.example.com", "example.com"] }), www = site({ hostnames: ["www.example.com"] }), next = site({ hostname: "www.example.com" });
    expect(resolveMonitoring(www).diagnostics).toEqual([]);
    const node = resolveMonitoring(www).workers.get(service)!;
    const counting = (...hosts: string[]) => ({ ...node, hosts });
    const contentOf = (...hosts: string[]) => desiredEdgeContent(service, [counting(...hosts)])!;
    const due = (base: InfraConfig, now: string[], live: string[]) => dueWork({ intent: intent(), base, head: next, pending: [], committed: new Map([[service, "a".repeat(64)]]),
      content: new Map([[service, contentOf(...now)]]), workers: new Map([[service, counting(...live)]]) }).worker;
    // Both counted before and after: no work, on the pull request that moves the file and on every run after it.
    for (const base of [both, next]) expect(due(base, ["www.example.com", "example.com"], ["www.example.com", "example.com"])).toEqual(new Map());
    // Only www before; the bare name is someone else's: none either.
    for (const base of [www, next]) expect(due(base, ["www.example.com"], ["www.example.com"])).toEqual(new Map());
    // The bare name gets attached, or is lost.
    for (const base of [www, next]) expect(due(base, ["www.example.com"], ["www.example.com", "example.com"])).toEqual(new Map([[service, DUE.differs]]));
    expect(due(next, ["www.example.com", "example.com"], ["www.example.com"])).toEqual(new Map([[service, DUE.differs]]));
  });

  it("never compares the committed content of a service with an agent (its agent changes carry it), nor without a base", () => {
    const content = new Map([[shop, "0".repeat(64)]]);
    expect(dueWork({ intent: intent(), base: head, head, pending: [], committed: new Map([[shop, "a".repeat(64)]]), content }).worker).toEqual(new Map());
    expect(dueWork({ intent: intent(), head, pending: [], committed: new Map([[shop, "a".repeat(64)]]), content }).worker).toEqual(new Map());
  });

  it("retires a service the journal says the Worker serves once head no longer publishes it and no agent of it is enrolled", () => {
    const edge = config(1);
    const file = edge.droplets[0]!.file;
    file.monitoring = { profile: "web", mode: "shadow", diagnostics: { host_metrics: false, local_recording: { enabled: false, max_mb: 500 } },
      checks: { agent_silent: { enabled: false } } } as typeof file.monitoring;
    const committed = new Map([[shop, "a".repeat(64)]]);
    // Gone from head (opted out, its droplet deleted, or monitoring off): the edge-only service retires, with or
    // without a reviewed base (the journal and the checkout are all it reads).
    for (const base of [edge, undefined]) {
      expect(dueWork({ intent: intent(), ...(base ? { base } : {}), head: off, pending: [], committed }).worker).toEqual(new Map([[shop, DUE.retire]]));
    }
    // A finished retained-data marker carries no work: it does not keep the service.
    const retained = { managed: true, service: shop, credentialGeneration: 0, tombstone: true, cleanup: "retained", retained: true } as const;
    expect(dueWork({ intent: intent({ inventory: [[W, retained]] }), base: edge, head: off, pending: [], committed }).worker)
      .toEqual(new Map([[shop, DUE.retire]]));
    // Still published: nothing to retire. Never in the Worker (no receipt): nothing to retire either.
    expect(dueWork({ intent: intent(), base: edge, head: edge, pending: [], committed }).worker).toEqual(new Map());
    expect(dueWork({ intent: intent(), base: edge, head: off, pending: [], committed: new Map() }).worker).toEqual(new Map());
    // An agent still enrolled in it (its removal in progress): today's rule, its removal carries the retirement.
    expect(dueWork({ intent: intent({ inventory: [[shop, { ...enrolled(), ...tomb }]] }), base: head, head: off, pending: [], committed }).worker)
      .toEqual(new Map());
    // One whose agent change carries its Worker step: no row.
    expect(dueWork({ intent: intent({ ops: [op] }), base: edge, head: off, pending: [], committed }).worker).toEqual(new Map());
    // A held service: no change row, but a held one naming the hold, so the plan never leaves the retirement out silently.
    const frozen = dueWork({ intent: intent({ held: [shop], holds: [[shop, "monitoring cohort member is frozen or not provisioned"]] }),
      base: edge, head: off, pending: [], committed });
    expect(frozen.worker).toEqual(new Map());
    expect(frozen.held).toEqual(new Map([[shop, DUE.retireHeld(`${shop} is held (monitoring cohort member is frozen or not provisioned)`)]]));
    expect(dueWork({ intent: intent({ held: [shop] }), base: edge, head: off, pending: [], committed }).held)
      .toEqual(new Map([[shop, DUE.retireHeld("its cohort is held")]]));
    expect(DUE.retireHeld("x is held (why)")).toBe(`held: x is held (why): would ${RETIRE_DUE} (head no longer publishes it) once the hold clears`);
    // A pending activation is resumed first; the retirement is planned once it is settled.
    const pending = [{ service: shop, generation: 2, hash: "a".repeat(64), previous: 1, previousHash: "b".repeat(64), approvedSha: sha }];
    expect(dueWork({ intent: intent({ held: [shop] }), base: edge, head: off, pending, committed }).worker).toEqual(new Map([[shop, DUE.pending(2)]]));
  });

  it("withdraws a stalled retirement of a service head publishes again, from the journal's mark; held, it says why", () => {
    const edge = config(1);
    const file = edge.droplets[0]!.file;
    file.monitoring = { profile: "web", mode: "shadow", diagnostics: { host_metrics: false, local_recording: { enabled: false, max_mb: 500 } },
      checks: { agent_silent: { enabled: false } } } as typeof file.monitoring;
    const committed = new Map([[shop, "a".repeat(64)]]), retiring = new Map([[shop, 7]]);
    // Unchanged from base to head (the revert's own apply never ran): the mark alone plans it.
    expect(dueWork({ intent: intent(), base: edge, head: edge, pending: [], committed, retiring }).worker).toEqual(new Map([[shop, DUE.withdraw]]));
    // A config change in the same commit shows with it, never hidden behind the withdrawal.
    expect(dueWork({ intent: intent(), base: off, head: edge, pending: [], committed, retiring }).worker)
      .toEqual(new Map([[shop, DUE.withdrawWith(DUE.worker)]]));
    expect(DUE.withdrawWith(DUE.worker)).toBe(`${DUE.withdraw}; with it, ${DUE.worker}`);
    // No mark: nothing; gone from head: it retires (the mark is a resumed retirement's).
    expect(dueWork({ intent: intent(), base: edge, head: edge, pending: [], committed }).worker).toEqual(new Map());
    expect(dueWork({ intent: intent(), base: edge, head: off, pending: [], committed, retiring }).worker).toEqual(new Map([[shop, DUE.retire]]));
    // Its agent change carries the main pass: no row of its own.
    expect(dueWork({ intent: intent({ ops: [op] }), base: edge, head: edge, pending: [], committed, retiring }).worker).toEqual(new Map());
    const held = dueWork({ intent: intent({ held: [shop], holds: [[shop, "monitoring cohort member is frozen or not provisioned"]] }),
      base: edge, head: edge, pending: [], committed, retiring });
    expect(held.worker).toEqual(new Map());
    expect(held.held).toEqual(new Map([[shop, DUE.withdrawHeld(`${shop} is held (monitoring cohort member is frozen or not provisioned)`)]]));
    expect(DUE.withdrawHeld("x is held (why)")).toBe(`held: x is held (why): would ${WITHDRAW_DUE} (head publishes it again) once the hold clears`);
  });

  it("names a switch an earlier run left unjournaled (transitions, no pending row), even for its held service", () => {
    const switching = { ...enrolled(), transition: { generation: 2, startedAt: now, candidate: expected } };
    const due = dueWork({ intent: intent({ held: [shop], inventory: [[shop, switching]] }), base: head, head, pending: [],
      committed: new Map([[shop, "a".repeat(64)]]) });
    expect(due.worker).toEqual(new Map([[shop, DUE.switched(2)]]));
    // A pending row names itself instead.
    const pending = [{ service: shop, generation: 2, hash: "a".repeat(64), previous: 1, previousHash: "b".repeat(64), approvedSha: sha }];
    expect(dueWork({ intent: intent({ held: [shop], inventory: [[shop, switching]] }), base: head, head, pending, committed: new Map() }).worker)
      .toEqual(new Map([[shop, DUE.pending(2)]]));
  });
});

describe("resumeActivations: a landed activation settled on affirmative evidence only", () => {
  const node = workerName(1);
  const service = shop;
  const pair = { version: "1.2.3", configHash: "c".repeat(64) };
  const slot = { service, generation: 4, mode: "shadow", nodes: [{ node, ...pair }], hosts: [] };
  const verifiers = [{ service, generation: 4, node, sha256: "d".repeat(64) }];
  const hash = createHash("sha256").update(canonicalJson({ ...slot, verifiers: { [node]: "d".repeat(64) } })).digest("hex");
  const serving = { versionId: "v", config: { v: 1, services: [slot], tombstones: [] }, verifiers } as never;
  const row: PendingActivation = { service, generation: 4, hash, previous: null, previousHash: null, approvedSha: sha };
  const startedAt = 1_000;
  const agent = (): ApplyEnrollment => ({ managed: true, service, credentialGeneration: 1,
    transition: { generation: 4, startedAt, candidate: pair } } as ApplyEnrollment);
  const status = (over: Record<string, unknown> = {}) => ({ installed: true, generation: 4, highWater: 4, activeHash: hash, candidate: null,
    heartbeats: { [node]: { ...pair, bootId: "boot-1", at: 2_000, features: [] } }, ...over });
  const beat = (over: Record<string, unknown> = {}) => ({ node, service, ...pair, bootId: "boot-1", at: 5_001, authenticated: true as const, ...over });

  async function settle(o: { status?: Record<string, unknown> | undefined; beat?: ReturnType<typeof beat> | undefined; held?: string;
    agents?: Record<string, ApplyEnrollment>; serving?: unknown; result?: string; row?: PendingActivation } = {}) {
    const settled: unknown[] = [];
    const { notes: out } = await resumeActivations({
      pending: [o.row ?? row], serving: ("serving" in o ? o.serving : serving) as never,
      status: async () => ("status" in o ? o.status : status()),
      heartbeat: async () => ("beat" in o ? o.beat : beat()) as never,
      agents: async () => o.agents ?? { [node]: agent() },
      held: () => o.held, now: () => 5_000, approval: { sha, resendable: () => false },
      settle: async (input: unknown) => { settled.push(input); return o.result ?? "committed"; },
    });
    return { note: out.get(service), settled };
  }

  it("settles a landed host cohort with each switched member's candidate pair and fresh authenticated heartbeat", async () => {
    const { note, settled } = await settle();
    expect(note).toBe("settled");
    expect(settled).toEqual([{ row, worker: { generation: 4, activeHash: hash, candidate: null }, members: [{ node, expected: agent().transition,
      entry: { managed: true, service, credentialGeneration: 1, deployed: pair, ready: { ...pair, bootId: "boot-1", active: true },
        heartbeat: { ...pair, bootId: "boot-1", at: 5_001, authenticated: true } } }] }]);
  });

  it("hands the journal the Worker's status read again after the evidence, never a readback built from the row", async () => {
    // The Worker moved on while the members were checked (a later candidate prepared): the journal gets that readback.
    const reads = [status(), status({ highWater: 5, candidate: { generation: 5, hash: "f".repeat(64), preparedAt: 4_000, heartbeats: {} } })];
    const settled: { worker: unknown }[] = [];
    const out = await resumeActivations({ pending: [row], serving, status: async () => reads.shift(), heartbeat: async () => beat() as never,
      agents: async () => ({ [node]: agent() }), held: () => undefined, now: () => 5_000, approval: { sha, resendable: () => false },
      settle: async (input) => { settled.push(input); return "not-committed"; } });
    expect(settled.map((x) => x.worker)).toEqual([{ generation: 4, activeHash: hash, candidate: { generation: 5, hash: "f".repeat(64), preparedAt: 4_000, heartbeats: {} } }]);
    expect(out.notes.get(service)).toBe("the journal did not settle it (not-committed)");
    // No second read: nothing is settled.
    const none = await resumeActivations({ pending: [row], serving, status: (() => { let n = 0; return async () => (n++ ? undefined : status()); })(),
      heartbeat: async () => beat() as never, agents: async () => ({ [node]: agent() }), held: () => undefined, now: () => 5_000,
      approval: { sha, resendable: () => false }, settle: async () => { throw new Error("must not settle"); } });
    expect(none.notes.get(service)).toBe("the Worker status could not be read");
  });

  it("settles a landed upgrade over a predecessor slot, its cohort the nodes new since that slot", async () => {
    const oldPair = { version: "1.2.2", configHash: "b".repeat(64) };
    const before = { ...slot, generation: 3, nodes: [{ node, ...oldPair }] };
    const keys = [{ service, generation: 3, node, sha256: "d".repeat(64) }, ...verifiers];
    const both = { versionId: "v", config: { v: 1, services: [before, slot], tombstones: [] }, verifiers: keys } as never;
    const upgrade = { ...row, previous: 3, previousHash: "e".repeat(64) };
    const settled: unknown[] = [];
    const out = await resumeActivations({ pending: [upgrade], serving: both, status: async () => status(), heartbeat: async () => beat() as never,
      agents: async () => ({ [node]: { ...agent(), deployed: oldPair } as ApplyEnrollment }), held: () => undefined, now: () => 5_000,
      settle: async (input) => { settled.push(input); return "committed"; }, approval: { sha, resendable: () => false } });
    expect(out.notes.get(service)).toBe("settled");
    expect(settled).toMatchObject([{ row: upgrade, members: [{ node, entry: { deployed: pair, credentialGeneration: 1 } }] }]);
  });

  it("settles a landed edge row (no versioned node new in the slot) on the Worker's readback alone", async () => {
    const edge = { ...slot, nodes: [{ node, configHash: pair.configHash }] };
    const edgeHash = createHash("sha256").update(canonicalJson({ ...edge, verifiers: {} })).digest("hex");
    const { note, settled } = await settle({ agents: {}, serving: { versionId: "v", config: { v: 1, services: [edge], tombstones: [] }, verifiers: [] },
      row: { ...row, hash: edgeHash }, status: status({ activeHash: edgeHash }) });
    expect(note).toBe("settled");
    expect(settled).toMatchObject([{ members: [] }]);
  });

  const preparedStatus = (over: Record<string, unknown> = {}) => status({ generation: null, activeHash: null, candidate: { generation: 4, hash, preparedAt: 900,
    heartbeats: { [node]: { ...pair, bootId: "boot-1", at: 2_000, features: [] } } }, heartbeats: {}, ...over });
  const running = { ...pair, bootId: "boot-1", active: true };
  async function resume(o: { status?: Record<string, unknown>; agents?: Record<string, ApplyEnrollment>; pending?: PendingActivation[];
    resendable?: boolean; begin?: string; held?: string; local?: typeof running | undefined } = {}) {
    const begun: unknown[] = [];
    const out = await resumeActivations({
      local: async () => ("local" in o ? o.local : running),
      pending: o.pending ?? [], serving, status: async () => o.status ?? preparedStatus(), heartbeat: async () => beat() as never,
      agents: async () => o.agents ?? { [node]: agent() }, held: () => o.held, now: () => 5_000, settle: async () => "committed",
      approval: { sha: "f".repeat(40), resendable: () => o.resendable ?? true },
      adopt: { services: [service], begin: async (r, nodes) => { begun.push([r, nodes]); return o.begin ?? "begun"; } },
    });
    return { note: out.notes.get(service), proofs: out.proofs.get(service), begun };
  }

  it("builds activation proofs from fresh evidence for a pending row not landed that journaled none", async () => {
    const r = await resume({ pending: [row] });
    expect(r.note).toBe("the activation has not landed: the Worker pass activates it on its members' fresh evidence");
    expect(r.proofs).toEqual([{ node, bootId: "boot-1", switchedAt: startedAt }]);
    // Journaled close-out proofs are the Worker pass's own resend.
    const marked = await resume({ pending: [{ ...row, closeOutProofs: [{ node, bootId: "boot-1", switchedAt: startedAt }] }] });
    expect(marked).toMatchObject({ note: "the activation has not landed: the Worker pass resends its journaled activation", proofs: undefined });
    // Another approval's row this commit no longer wants is never sent.
    expect(await resume({ pending: [{ ...row, approvedSha: "e".repeat(40) }], resendable: false }))
      .toMatchObject({ note: NOT_WANTED, proofs: undefined });
    // A switch that predates the candidate's preparation is no proof of running it.
    expect((await resume({ pending: [row], status: preparedStatus({ candidate: { generation: 4, hash, preparedAt: 1_500,
      heartbeats: { [node]: { ...pair, bootId: "boot-1", at: 2_000, features: [] } } } }) })).proofs).toBeUndefined();
  });

  it.each([
    ["no local status", undefined],
    ["another boot", { ...running, bootId: "boot-2" }],
    ["another pair", { ...running, configHash: "0".repeat(64) }],
    ["an inactive agent", { ...running, active: false }],
  ] as const)("never sends an activation when the member's own transport status shows %s", async (_name, local) => {
    const why = `${node}'s own status does not show its candidate running on the heartbeat's boot`;
    const pending = await resume({ pending: [row], local });
    expect(pending).toMatchObject({ note: why, proofs: undefined });
    const adopted = await resume({ local });
    expect(adopted).toMatchObject({ note: `an earlier run's switch is unresolved: ${why}`, proofs: undefined, begun: [] });
  });

  it("settles a landed row on the heartbeat alone (the journaled transition and a fresh authenticated beat), with no transport read", async () => {
    let read = 0;
    const out = await resumeActivations({ pending: [row], serving, status: async () => status(), heartbeat: async () => beat() as never,
      agents: async () => ({ [node]: agent() }), held: () => undefined, now: () => 5_000, settle: async () => "committed",
      approval: { sha, resendable: () => false }, local: async () => { read++; return undefined; } });
    expect(out.notes.get(service)).toBe("settled");
    expect(read).toBe(0);
  });

  it("adopts an unjournaled switch this approval desires exactly, as its own pending row, with fresh proofs", async () => {
    const r = await resume();
    expect(r.begun).toEqual([[{ service, generation: 4, hash, previous: null, previousHash: null, approvedSha: "f".repeat(40),
      content: serviceContent(slot) }, [node]]]);
    expect(r.proofs).toEqual([{ node, bootId: "boot-1", switchedAt: startedAt }]);
    expect(r.note).toBe("adopted an earlier run's switch: the Worker pass activates it on its members' fresh evidence");
  });

  it.each([
    ["this commit does not want the candidate", { resendable: false }, "an earlier run's switch is unresolved: this commit does not want its candidate"],
    ["the Worker holds no candidate", { status: status({ generation: null, activeHash: null }) }, "an earlier run's switch is unresolved: the Worker does not hold its candidate prepared"],
    ["the candidate is another slot", { status: preparedStatus({ candidate: { generation: 4, hash: "f".repeat(64), preparedAt: 900, heartbeats: {} } }) },
      "an earlier run's switch is unresolved: the Worker does not hold its candidate prepared"],
    ["the Worker status cannot be read", { status: { installed: false } }, "an earlier run's switch is unresolved: the Worker status could not be read"],
    ["a member is held", { held: "frozen" }, `an earlier run's switch is unresolved: ${node} is held (frozen)`],
    ["the journal refuses", { begin: "not-begun" }, "an earlier run's switch is unresolved: the journal did not adopt it (not-begun)"],
  ] as const)("never adopts when %s", async (_name, o, why) => {
    const r = await resume(o as never);
    expect(r.note).toBe(why);
    expect(r.proofs).toBeUndefined();
  });

  it.each([
    ["a cohort row whose transitions are missing (never settled on the readback alone)", { agents: {} }],
    ["a switched node outside the slot's cohort", { agents: { [node]: agent(), [workerName(2)]: agent() } }],
    ["a previous slot missing from the serving bindings", { row: { ...row, previous: 3, previousHash: "e".repeat(64) } }],
  ] as const)("never settles %s", async (_name, o) => {
    const { note, settled } = await settle(o as never);
    expect(note).toBe("the switched members do not match the activation's cohort");
    expect(settled).toEqual([]);
  });

  it.each([
    ["the status is unreadable", { status: undefined }, "the Worker status could not be read"],
    ["a candidate is still prepared", { status: status({ highWater: 5, candidate: { generation: 5, hash: "f".repeat(64), preparedAt: 1, heartbeats: {} } }) }, "the activation has not landed"],
    ["another generation is active", { status: status({ generation: 3, activeHash: "e".repeat(64) }) }, "the activation has not landed"],
    ["the active hash differs", { status: status({ activeHash: "f".repeat(64) }) }, "the activation has not landed"],
    ["the candidate was withdrawn, the previous slot serving", { status: status({ generation: null, activeHash: null }) },
      "the activation did not land: the Worker withdrew its candidate and serves the previous config, so the Worker pass clears the row"],
    ["the serving bindings are unknown", { serving: undefined }, "the serving Worker could not be read"],
    ["the serving slot hashes otherwise", { serving: { ...(serving as object), verifiers: [] } }, "the activation has not landed"],
    ["a member is held", { held: "frozen" }, `${node} is held (frozen)`],
    ["a member's last beat is of another pair", { status: status({ heartbeats: { [node]: { ...pair, configHash: "0".repeat(64), bootId: "boot-1", at: 2_000, features: [] } } }) }, `${node} has no heartbeat of its candidate`],
    ["a member has no fresh heartbeat", { beat: undefined }, `${node} has no fresh authenticated heartbeat of its candidate`],
    ["the heartbeat is unauthenticated", { beat: beat({ authenticated: false }) }, `${node} has no fresh authenticated heartbeat of its candidate`],
    ["the heartbeat is stale", { beat: beat({ at: 5_000 }) }, `${node} has no fresh authenticated heartbeat of its candidate`],
    ["the heartbeat is of another boot", { beat: beat({ bootId: "boot-2" }) }, `${node} has no fresh authenticated heartbeat of its candidate`],
    ["the heartbeat is of another pair", { beat: beat({ configHash: "0".repeat(64) }) }, `${node} has no fresh authenticated heartbeat of its candidate`],
    ["the journal refuses", { result: "not-committed" }, "the journal did not settle it (not-committed)"],
  ] as const)("never settles when %s", async (_name, o, why) => {
    const { note, settled } = await settle(o as never);
    expect(note).toBe(why);
    if (why.startsWith("the journal")) expect(settled).toHaveLength(1);
    else expect(settled).toEqual([]);
  });
});

describe("reconcileChanges: each planned op not run says why, naming the cause", () => {
  type Intent = Parameters<typeof reconcileChanges>[1];
  const W = workerName(1), W2 = workerName(2);
  const opOf = (key: string) => ({ module: "monitoring", provider: "monitoring", kind: "agent-installation", key, droplet: key, action: "create",
    before: null, after: { service: shop, step: "install", version: "1.2.3", configHash: "c".repeat(64) }, reason: "approved agent change" }) as PlanOp;
  const intentOf = (o: { ops?: PlanOp[]; holds?: [string, string][]; held?: string[] }) =>
    ({ ops: o.ops ?? [], holds: new Map(o.holds ?? []), heldServices: new Set(o.held ?? []), approvedPlan: {} }) as unknown as Intent;
  const serviceOf = (n: string) => ([shop, W, W2].includes(n) ? shop : undefined);

  it("names a held node of the service that had no planned op as its siblings' cause", () => {
    const r = reconcileChanges([opOf(shop)], intentOf({ holds: [[W2, "agent is outside the ready, allowed installer scope"]], held: [shop] }), new Map(),
      () => { throw new Error("no rederive"); }, serviceOf)!;
    expect(r.skip.get(shop)).toBe(`held: its service's cohort is held at apply time: ${W2} is held (agent is outside the ready, allowed installer scope)`);
  });

  it("says a planned op the fresh plan no longer needs is not needed, not held", () => {
    const r = reconcileChanges([opOf(shop), opOf(W)], intentOf({ ops: [opOf(W)] }), new Map(), () => { throw new Error("no rederive"); }, serviceOf)!;
    expect(r.skip.get(shop)).toBe(NOT_NEEDED);
    expect(r.skip.has(W)).toBe(false);
  });
});
