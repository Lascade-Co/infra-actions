import { cp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { KNOWN_AFTER_CREATE } from "../src/core/constants.js";
import * as loader from "../src/core/loader.js";
import { DEFERRABLE_CODES, hasBlockingErrors } from "../src/core/diagnostics.js";
import { planOf, reportPassed } from "../src/core/report.js";
import type { DesiredState } from "../src/core/desired.js";
import { RunResults, type ModulePlan, type PlanOp, type Provider } from "../src/core/plan.js";
import { freezeOps, runEngine, type EngineOptions } from "../src/engine.js";
import { observeDrift, type MonitoringDrift } from "../src/monitoring/drift.js";
import { createMonitoringProvider } from "../src/monitoring/index.js";
import { renderLogLine, renderTelegram } from "../src/output/index.js";
import { renderApplySummary, renderDriftReport, renderPrComment } from "../src/output/markdown.js";
import { applyStopped } from "../src/output/common.js";
import { fakeModules, type FakeOptions } from "./fakes.js";
import { EXAMPLE_DIR, observedDroplet, tempDir } from "./helpers.js";
import { config as monitoringConfig, shop } from "./monitoring/fake-transport.js";

const EXISTING = [
  observedDroplet("shop.example.com", { id: 1, privateIpv4: "10.0.0.11" }),
  observedDroplet("db.example.com", { id: 2, privateIpv4: "10.0.0.12" }),
  observedDroplet("worker.example.com", { id: 3, privateIpv4: "10.0.0.13" }),
  observedDroplet("tools.example.net", { id: 4, region: "blr1", privateIpv4: "10.0.0.14" }),
  observedDroplet("build-box", { id: 5 }),
];

const SHA = "a".repeat(40);

const noFetch: EngineOptions["fetch"] = async () => {
  throw new Error("tests make no network calls");
};

async function run(mode: EngineOptions["mode"], fake: Partial<FakeOptions> = {}, env: Record<string, string> = {}, extra: Partial<EngineOptions> = {}) {
  const f = fakeModules({ droplets: EXISTING, ...fake });
  const report = await runEngine({
    mode,
    infraDir: EXAMPLE_DIR,
    env,
    fetch: noFetch,
    modules: f.modules,
    now: () => new Date("2026-11-19T00:00:00Z"),
    sleep: async () => {},
    ...extra,
  });
  return { report, ...f };
}

describe("engine: check", () => {
  it("plans every module read-only and records stages, unmanaged droplets and credentials", async () => {
    const { report, calls, contexts } = await run("check");
    expect(contexts[0]!.allowWrites).toBe(false);
    expect(calls).toEqual(["checks", "observe droplets", "plan droplets", "observe cloudflare", "plan cloudflare"]);
    expect(report.stages.filter((s) => s.stage !== "write snapshot").every((s) => s.status === "ok")).toBe(true);
    expect(report.dropletFiles).toBe(6);
    expect(report.unmanaged).toEqual([{ id: 5, name: "build-box", region: "nyc1" }]);
    expect(report.credentials).toEqual([{ name: "INFRA_GH_TOKEN", expiresAt: "2027-01-01" }]);
    expect(report.plans.map((p) => [p.module, p.ops.length])).toEqual([
      ["droplets", 2],
      ["cloudflare", 6],
      ["firewall", 1],
      ["sshconfig", 0],
    ]);
    expect(reportPassed(report)).toBe(true);
  });

  it("shows values of droplets still to be created as known after create", async () => {
    const { report } = await run("check");
    const cf = report.plans.find((p) => p.module === "cloudflare")!;
    const pending = cf.ops.filter((o) => o.pending).map((o) => o.droplet);
    expect(pending).toEqual(["staging-shop.example.com", "worker-2.example.com"]);
    expect(cf.ops.find((o) => o.pending)!.after).toEqual({ content: KNOWN_AFTER_CREATE });
  });

  it("turns a frozen droplet's changes into report ops", async () => {
    const { report } = await run("check");
    const db = report.plans.flatMap((p) => p.ops).filter((o) => o.droplet === "db.example.com");
    expect(db.map((o) => o.action)).toEqual(["report", "report"]);
    expect(db[0]!.reason).toMatch(/^frozen droplet, would create: /);
  });

  it("fails when a module isn't implemented or a read fails, and keeps going", async () => {
    const e = Object.assign(new Error("cloudflare GET /zones: HTTP 403"), { name: "ApiError" });
    const { report } = await run("check", { failObserve: { cloudflare: e } });
    expect(report.stages.find((s) => s.stage === "observe cloudflare")).toMatchObject({ status: "failed", error: "ApiError: cloudflare GET /zones: HTTP 403" });
    expect(report.stages.find((s) => s.stage === "plan cloudflare")).toMatchObject({ status: "skipped" });
    expect(report.plans.map((p) => p.module)).toEqual(["droplets", "firewall", "sshconfig"]);
    expect(reportPassed(report)).toBe(false);
  });

  it("redacts secret values from stage errors", async () => {
    const token = "super-secret-token-value";
    const e = new Error(`echoed ${token}`);
    const { report } = await run("check", { failObserve: { cloudflare: e } }, { CF_API_TOKEN: token });
    expect(JSON.stringify(report)).not.toContain(token);
  });

  it("stops after load when the checkout is invalid (validate mode never reaches modules)", async () => {
    const { report, calls } = await run("validate");
    expect(calls).toEqual([]);
    expect(report.stages).toEqual([{ stage: "load", status: "ok" }]);
  });
});

describe("engine: apply", () => {
  it("applies droplets first, re-plans with the new IPs, then applies the rest in order", async () => {
    const { report, calls, contexts, telegram } = await run("apply", {}, { TELEGRAM_BOT_TOKEN: "x-telegram-token" });
    expect(contexts[0]!.allowWrites).toBe(true);
    expect(calls).toEqual([
      "checks",
      "observe droplets",
      "plan droplets",
      "observe cloudflare",
      "plan cloudflare",
      "apply droplets 2",
      "observe droplets",
      "plan droplets",
      "observe cloudflare",
      "plan cloudflare",
      // db.example.com is frozen: its op is a report op, so 5 of 6
      "apply cloudflare 5",
      "apply firewall 0",
      "apply sshconfig 0",
      "write snapshot",
    ]);
    const cf = report.applied.find((a) => a.module === "cloudflare")!;
    expect(cf.applied.every((o) => !o.pending)).toBe(true);
    expect(report.applied.find((a) => a.module === "droplets")!.applied.map((o) => o.key)).toEqual([
      "staging-shop.example.com",
      "worker-2.example.com",
    ]);
    expect(telegram).toEqual([["summary"]]);
    expect(reportPassed(report)).toBe(true);
  });

  it("applies nothing when a check fails", async () => {
    const { report, calls } = await run("apply", { checkErrors: [{ level: "error", code: "x", message: "bad reference" }] });
    expect(calls.filter((c) => c.startsWith("apply"))).toEqual([]);
    expect(report.stages.find((s) => s.stage === "apply")).toMatchObject({ status: "skipped" });
    expect(report.applied).toEqual([]);
  });

  it("still sends the Telegram summary when apply is blocked", async () => {
    const { report, telegram } = await run(
      "apply",
      { checkErrors: [{ level: "error", code: "x", message: "bad reference" }] },
      { TELEGRAM_BOT_TOKEN: "x-telegram-token" },
    );
    expect(report.applied).toEqual([]);
    expect(telegram).toEqual([["summary"]]);
    expect(report.stages.at(-1)).toEqual({ stage: "notify telegram", status: "ok" });
  });

  it("still sends the Telegram summary when the droplets can't be read", async () => {
    const { telegram } = await run("apply", { failObserve: { droplets: new Error("timeout") } }, { TELEGRAM_BOT_TOKEN: "x-telegram-token" });
    expect(telegram).toEqual([["summary"]]);
  });

  it("applies nothing when any stage failed", async () => {
    const { calls } = await run("apply", { failObserve: { cloudflare: new Error("timeout") } });
    expect(calls.filter((c) => c.startsWith("apply"))).toEqual([]);
  });

  it("applies nothing when checkDesired finds an error", async () => {
    const { report, calls } = await run("apply", { desiredDiagnostics: () => [{ level: "error", code: "swarm-region", message: "members in two regions" }] });
    expect(calls.filter((c) => c.startsWith("apply"))).toEqual([]);
    expect(report.stages.find((s) => s.stage === "apply")).toMatchObject({ status: "skipped", error: "the plan has errors or failed stages; nothing applied" });
  });

  it("applies nothing when a module's plan has an error diagnostic", async () => {
    const { report, calls } = await run("apply", { cloudflareDiagnostics: [{ level: "error", code: "cloudflare-dependent", message: "a DNS-only record depends on it" }] });
    expect(calls.filter((c) => c.startsWith("apply"))).toEqual([]);
    expect(report.applied).toEqual([]);
    expect(reportPassed(report)).toBe(false);
  });

  const applyStages = (r: Awaited<ReturnType<typeof run>>["report"]) =>
    r.stages.filter((s) => s.stage.startsWith("apply")).map((s) => [s.stage, s.status]);

  it("stops after a droplets apply failure: later modules are skipped and reported as skipped", async () => {
    const { report, calls } = await run("apply", { failApply: { droplets: "op" } }, { TELEGRAM_BOT_TOKEN: "x-telegram-token" });
    expect(calls.filter((c) => c.startsWith("apply"))).toEqual(["apply droplets 2"]);
    // No re-plan either.
    expect(calls.filter((c) => c === "observe droplets")).toHaveLength(1);
    expect(applyStages(report)).toEqual([
      ["apply droplets", "ok"],
      ["apply", "skipped"],
      ["apply cloudflare", "skipped"],
      ["apply firewall", "skipped"],
      ["apply sshconfig", "skipped"],
    ]);
    expect(report.stages.find((s) => s.stage === "apply")!.error).toBe("applying droplets failed; nothing after it was applied");
    expect(report.applied.map((a) => a.module)).toEqual(["droplets"]);
    expect(reportPassed(report)).toBe(false);
    expect(report.stages.at(-1)).toEqual({ stage: "notify telegram", status: "ok" });
  });

  it("stops when the droplets apply throws", async () => {
    const { report, calls } = await run("apply", { failApply: { droplets: new Error("HTTP 503") } });
    expect(calls.filter((c) => c.startsWith("apply"))).toEqual(["apply droplets 2"]);
    expect(applyStages(report)).toEqual([
      ["apply droplets", "failed"],
      ["apply", "skipped"],
      ["apply cloudflare", "skipped"],
      ["apply firewall", "skipped"],
      ["apply sshconfig", "skipped"],
    ]);
    expect(report.applied).toEqual([]);
  });

  it("stops at the first failing module after droplets, skipping the ones after it", async () => {
    const { report, calls } = await run("apply", { failApply: { cloudflare: "op" } });
    expect(calls.filter((c) => c.startsWith("apply"))).toEqual(["apply droplets 2", "apply cloudflare 5"]);
    expect(applyStages(report)).toEqual([
      ["apply droplets", "ok"],
      ["apply cloudflare", "ok"],
      ["apply", "skipped"],
      ["apply firewall", "skipped"],
      ["apply sshconfig", "skipped"],
    ]);
    expect(report.stages.find((s) => s.stage === "apply")!.error).toBe("applying cloudflare failed; nothing after it was applied");
    expect(reportPassed(report)).toBe(false);
  });

  describe("a failed monitoring apply", () => {
    const op = (module: "monitoring" | "workers" | "sshconfig", key: string): PlanOp => ({
      module, provider: "cloudflare", kind: "access-app", key, action: "create", before: null, after: {}, reason: "test",
    });
    /** The fakes, then the given modules in order, each with one change. */
    const withModules = async (order: Array<"monitoring" | "workers">, fails: Partial<Record<string, Error | "op">>) => {
      const f = fakeModules({ droplets: EXISTING });
      const applied: string[] = [];
      const report = await runEngine({
        mode: "apply", infraDir: EXAMPLE_DIR, env: {}, fetch: noFetch,
        modules: (ctx) => {
          const m = f.modules(ctx);
          const extra = order.map((module): Provider<unknown> => ({
            module,
            observe: async () => ({}),
            diff: () => ({ module, ops: [op(module, `${module}-change`)], unchanged: 0, diagnostics: [] }),
            apply: async (ops) => {
              applied.push(module);
              const fail = fails[module];
              if (fail instanceof Error) throw fail;
              return fail ? { module, applied: [], failed: [{ op: ops[0]!, error: "HTTP 500" }], skipped: [] } : { module, applied: ops, failed: [], skipped: [] };
            },
          }));
          return { ...m, providers: [...m.providers, ...extra] };
        },
        now: () => new Date("2026-11-19T00:00:00Z"),
        sleep: async () => {},
      });
      return { report, applied };
    };
    const REASON = "applying monitoring failed; after it, only workers (which doesn't depend on it) was tried";

    it.each([["an op fails", "op" as const], ["the module throws", new Error("HTTP 503")]])("still applies workers when %s, and the run fails", async (_n, fail) => {
      const { report, applied } = await withModules(["monitoring", "workers"], { monitoring: fail });
      expect(applied).toEqual(["monitoring", "workers"]);
      expect(report.applied.find((a) => a.module === "workers")!.applied).toHaveLength(1);
      expect(report.stages.filter((s) => s.stage === "apply")).toEqual([{ stage: "apply", status: "skipped", error: REASON }]);
      expect(report.stages.find((s) => s.stage === "apply workers")).toMatchObject({ status: "ok" });
      expect(reportPassed(report)).toBe(false);
      const md = renderApplySummary(report);
      expect(md).toContain("workers-change");
      expect(md.split("\n")[0]).toBe("## infra apply: ❌ stopped part-way");
      // A module that threw keeps its planned changes on the "not applied" list; an applied Worker change is never on it.
      const notApplied = md.split("### Planned, not applied")[1] ?? "";
      expect(notApplied).not.toContain("workers-change");
      if (fail instanceof Error) expect(notApplied).toContain("monitoring-change");
    });

    it("reports one stop when workers fails too", async () => {
      const { report, applied } = await withModules(["monitoring", "workers"], { monitoring: "op", workers: "op" });
      expect(applied).toEqual(["monitoring", "workers"]);
      expect(report.stages.filter((s) => s.stage === "apply").map((s) => s.error)).toEqual([REASON]);
      expect(report.applied.flatMap((a) => a.failed.map((x) => x.op.key))).toEqual(["monitoring-change", "workers-change"]);
    });

    it("a failed workers apply lets nothing after it through", async () => {
      const { applied } = await withModules(["workers", "monitoring"], { workers: "op" });
      expect(applied).toEqual(["workers"]);
    });
  });

  describe("after a new key", () => {
    type Mod = "cloudflare" | "oneuptime" | "sshconfig" | "monitoring" | "workers";
    const login = (key: string, token: string | null, over: Partial<PlanOp> = {}): PlanOp => ({
      module: "cloudflare", provider: "cloudflare", kind: "access-app", key, action: "update", reason: "test", ids: {},
      before: { name: key, policies: [] }, after: { name: key, policies: token ? [{ name: "tokens", decision: "non_identity", include: [{ service_token: { token_id: token } }] }] : [] }, ...over,
    });
    const waits = (key: string) => login(key, "(known once a-staging has its key)", { pending: true, ids: { newKeys: '["a-staging"]' } });
    const surprise = [login("old", null, { action: "delete" }), login("new", "t1", { action: "create" }), login("unannounced", "t1"), login("other", "t2")];
    const FIRST: Partial<Record<Mod, PlanOp[]>> = { cloudflare: [waits("api"), waits("other")], monitoring: [login("agent", null)], workers: [{ ...login("a-staging", null), kind: "worker-key", action: "create" }] };
    const SECOND: Partial<Record<Mod, PlanOp[]>> = { cloudflare: [login("api", "t1"), ...surprise], sshconfig: [login("ssh", "t1")], workers: surprise };

    /** `fails`: what goes wrong per module, in its first apply or (again) in the second look. */
    const passes = async (fails: Partial<Record<Mod, "op" | "op, key made" | "throws" | "again: read" | "again: error" | "again: no token">> = {}) => {
      const f = fakeModules({ droplets: EXISTING });
      const applied: string[] = [];
      let made = false;
      const provider = (module: Mod): Provider<unknown> => ({
        module,
        ...(module === "workers" ? { settle: async (d) => ({ ...d, workerKeys: new Map([["a-staging", { worker: "a-staging", hosts: [], ...(made ? (fails.workers === "again: no token" ? { unread: "HTTP 403" } : { tokenId: "t1" }) : { coming: true as const }) }]]) }) } : {}),
        observe: async () => {
          if (made && fails[module] === "again: read") throw new Error("HTTP 503");
          return {};
        },
        diff: () => ({
          module, ops: ((made ? SECOND : FIRST)[module] ?? []).map((op) => ({ ...op, module })), unchanged: 0,
          diagnostics: !made ? [{ level: "warning", code: `first-${module}`, message: "seen by the reviewer" }] : fails[module] === "again: error" ? [{ level: "error", code: "broken", message: "broken" }] : [],
        }),
        apply: async (ops) => {
          applied.push(`${module}: ${ops.map((op) => `${op.action} ${op.key}`).join()}`);
          if (fails[module] === "throws") throw new Error("HTTP 503");
          if (fails[module] === "op") return { module, applied: [], failed: [{ op: ops[0] ?? login("x", null), error: "HTTP 500" }], skipped: [] };
          if (ops.some((op) => op.kind === "worker-key")) made = true;
          if (fails[module] === "op, key made") return { module, applied: [], failed: [{ op: login("hostname", null), error: "HTTP 500" }], skipped: [], newKeys: ["a-staging"] };
          return { module, applied: ops, failed: [], skipped: [], ...(module === "workers" ? { newKeys: ["a-staging"] } : {}) };
        },
      });
      const report = await runEngine({
        mode: "apply", infraDir: EXAMPLE_DIR, env: {}, fetch: noFetch, now: () => new Date("2026-11-19T00:00:00Z"), sleep: async () => {},
        modules: (ctx) => ({ ...f.modules(ctx), providers: (["cloudflare", "oneuptime", "sshconfig", "monitoring", "workers"] as const).map(provider) }),
      });
      return { report, applied, waiting: report.applied.flatMap((x) => x.skipped.map((s) => `${s.op.key}: ${s.reason}`)) };
    };
    const PASS = "cloudflare: update api", KEY = "workers: create a-staging";
    const OTHER = "other: waiting for the key of a-staging; the next apply adds it (it is not what the plan showed any more)";

    it("applies only the announced logins that gain its token, and keeps the first plan's report", async () => {
      const { report, applied, waiting } = await passes();
      expect(applied.slice(-2)).toEqual([KEY, PASS]);
      expect(waiting).toEqual([OTHER]);
      expect(report.plans.flatMap((x) => x.diagnostics.map((d) => d.code))).toEqual(expect.arrayContaining(["first-cloudflare", "first-sshconfig", "first-workers"]));
      expect(reportPassed(report)).toBe(true);
    });

    it.each((["oneuptime", "sshconfig", "monitoring"] as const).flatMap((m) => (["op", "throws"] as const).map((how) => [m, how] as const)))("a failed %s (%s) stops neither the key nor its logins, and the run still fails", async (module, how) => {
      const { report, applied, waiting } = await passes({ [module]: how });
      expect(applied.slice(-2)).toEqual([KEY, PASS]);
      expect(waiting).toEqual([OTHER]);
      expect(reportPassed(report)).toBe(false);
      expect(report.stages.filter((s) => s.stage === "apply")).toEqual([{ stage: "apply", status: "skipped", error: `applying ${module} failed; after it, only workers (which doesn't depend on it) was tried` }]);
      expect(renderApplySummary(report).split("### Planned, not applied")[1] ?? "").not.toContain("api");
    });

    it.each(["again: read", "again: error"] as const)("a monitoring that can't be planned a second time (%s) doesn't matter: it isn't read again", async (how) => {
      const { report, applied } = await passes({ monitoring: how });
      expect(applied.at(-1)).toBe(PASS);
      expect(reportPassed(report)).toBe(true);
    });

    it.each(["cloudflare", "workers"] as const)("a failed %s still stops it, and every login says why it waits", async (module) => {
      const { report, applied, waiting } = await passes({ [module]: "op" });
      expect(applied).not.toContain(PASS);
      expect(waiting).toEqual(["api", "other"].map((k) => `${k}: waiting for the key of a-staging; the next apply adds it (the key was not made in this run)`));
      expect(reportPassed(report)).toBe(false);
    });

    it("another failed write in workers stops it too, though the key is there", async () => {
      const { applied, waiting } = await passes({ workers: "op, key made" });
      expect(applied.at(-1)).toBe(KEY);
      expect(waiting).toEqual(["api", "other"].map((k) => `${k}: waiting for the key of a-staging; the next apply adds it (applying workers failed)`));
    });

    it("after an unrelated failure, a failed workers that had made the key stops it as well", async () => {
      const { report, applied, waiting } = await passes({ monitoring: "op", workers: "op, key made" });
      expect(applied.at(-1)).toBe(KEY);
      expect(waiting).toEqual(["api", "other"].map((k) => `${k}: waiting for the key of a-staging; the next apply adds it (applying workers failed)`));
      expect(reportPassed(report)).toBe(false);
    });

    it("a second look that fails after another failure: the headline names both", async () => {
      const { report } = await passes({ monitoring: "op", cloudflare: "again: read" });
      const { reason } = applyStopped(report)!;
      expect(reason).toContain("applying monitoring failed");
      expect(reason).toContain("the plan made again after a new key has errors or failed stages");
      const md = renderApplySummary(report);
      expect(md).toContain("applying monitoring failed");
      expect(md).toContain("the plan made again after a new key has errors or failed stages");
    });

    it.each([["cloudflare", "again: read"], ["workers", "again: error"], ["workers", "again: no token"]] as const)("a second look at %s that fails (%s) stops it, and every login says why it waits", async (module, how) => {
      const { report, applied, waiting } = await passes({ [module]: how });
      expect(applied).not.toContain(PASS);
      expect(waiting).toEqual(["api", "other"].map((k) => `${k}: waiting for the key of a-staging; the next apply adds it (the second look at the logins failed)`));
      expect(reportPassed(report)).toBe(false);
    });
  });

  it("stops after creating droplets when the plan made again has an error", async () => {
    const { report, calls } = await run("apply", {
      desiredDiagnostics: (n) => (n === 1 ? [] : [{ level: "error", code: "swarm-region", message: "new member landed in another region" }]),
    });
    expect(calls.filter((c) => c.startsWith("apply"))).toEqual(["apply droplets 2"]);
    expect(calls.filter((c) => c === "observe droplets")).toHaveLength(2);
    expect(report.stages.find((s) => s.stage === "apply")).toMatchObject({
      status: "skipped",
      error: "the plan made again after the droplet changes has errors or failed stages; nothing else applied",
    });
    expect(report.diagnostics.map((d) => d.code)).toContain("swarm-region");
    expect(reportPassed(report)).toBe(false);
  });

  it("stops after creating droplets when a read fails in the plan made again", async () => {
    let cfObserves = 0;
    const f = fakeModules({ droplets: EXISTING });
    const report = await runEngine({
      mode: "apply",
      infraDir: EXAMPLE_DIR,
      env: {},
      fetch: noFetch,
      modules: (ctx) => {
        const m = f.modules(ctx);
        const cf = m.providers[0]!;
        m.providers[0] = {
          ...cf,
          module: cf.module,
          observe: async (d) => {
            if (++cfObserves === 2) throw new Error("timeout");
            return cf.observe(d);
          },
          diff: cf.diff,
          apply: cf.apply,
        };
        return m;
      },
      now: () => new Date("2026-11-19T00:00:00Z"),
      sleep: async () => {},
    });
    expect(f.calls.filter((c) => c.startsWith("apply"))).toEqual(["apply droplets 2"]);
    expect(report.stages.find((s) => s.stage === "apply")!.error).toMatch(/^the plan made again/);
  });

  it("a deferred plan error blocks no write: every module applies, and the run fails", async () => {
    const deferred = { level: "error" as const, deferred: true as const, code: "cloudflare-installer-readded", message: "a contained finding" };
    const { report, calls, telegram } = await run("apply", { cloudflareDiagnostics: [deferred] }, { TELEGRAM_BOT_TOKEN: "x-telegram-token" });
    expect(calls.filter((c) => c.startsWith("apply"))).toEqual(["apply droplets 2", "apply cloudflare 5", "apply firewall 0", "apply sshconfig 0"]);
    expect(report.stages.some((s) => s.stage === "apply")).toBe(false);
    expect(report.plans.find((p) => p.module === "cloudflare")!.diagnostics).toContainEqual(deferred);
    expect(reportPassed(report)).toBe(false);
    expect(telegram).toEqual([["summary"]]);
  });

  it("a deferred error next to a blocking one still applies nothing", async () => {
    const deferred = { level: "error" as const, deferred: true as const, code: "cloudflare-installer-readded", message: "a contained finding" };
    const { report, calls } = await run("apply", {
      cloudflareDiagnostics: [deferred, { level: "error", code: "cloudflare-dependent", message: "a DNS-only record depends on it" }],
    });
    expect(calls.filter((c) => c.startsWith("apply"))).toEqual([]);
    expect(report.applied).toEqual([]);
    expect(reportPassed(report)).toBe(false);
  });

  it("a deferred error in the plan made again after the droplet changes blocks nothing (a blocking one still stops: see above)", async () => {
    const deferred = { level: "error" as const, deferred: true as const, code: "cloudflare-revocation-unrecorded", message: "contained" };
    const soft = await run("apply", { desiredDiagnostics: (n) => (n === 1 ? [] : [deferred]) });
    expect(soft.calls.filter((c) => c.startsWith("apply"))).toEqual(["apply droplets 2", "apply cloudflare 5", "apply firewall 0", "apply sshconfig 0"]);
    expect(reportPassed(soft.report)).toBe(false);
  });

  it("a deferred error raised during apply: the modules after it still apply, the error is in the report and the run fails", async () => {
    const deferred = { level: "error" as const, deferred: true as const, code: "cloudflare-revocation-unrecorded", droplet: "shop.example.com", message: "shop.example.com: not yet recorded" };
    const { report, calls } = await run("apply", { applyDiagnostics: { cloudflare: [deferred] } }, { TELEGRAM_BOT_TOKEN: "x-telegram-token" });
    expect(calls.filter((c) => c.startsWith("apply"))).toEqual(["apply droplets 2", "apply cloudflare 5", "apply firewall 0", "apply sshconfig 0"]);
    expect(applyStages(report)).toEqual([["apply droplets", "ok"], ["apply cloudflare", "ok"], ["apply firewall", "ok"], ["apply sshconfig", "ok"]]);
    expect(report.diagnostics).toContainEqual(deferred);
    expect(report.applied.find((a) => a.module === "cloudflare")!.failed).toEqual([]);
    expect(reportPassed(report)).toBe(false);
  });

  it("only the two contained codes may be deferred: a deferred error with any other code blocks like any error", async () => {
    const stray = { level: "error" as const, deferred: true as const, code: "cloudflare-dependent", message: "not a contained failure" };
    const planned = await run("apply", { cloudflareDiagnostics: [stray] });
    expect(planned.calls.filter((c) => c.startsWith("apply"))).toEqual([]);
    expect(planned.report.stages.find((s) => s.stage === "apply")!.error).toMatch(/^the plan has errors/);
    const raised = await run("apply", { applyDiagnostics: { cloudflare: [stray] } });
    expect(raised.calls.filter((c) => c.startsWith("apply"))).toEqual(["apply droplets 2", "apply cloudflare 5"]);
    expect(hasBlockingErrors([stray])).toBe(true);
    expect(hasBlockingErrors([{ ...stray, code: DEFERRABLE_CODES.revocationUnrecorded }])).toBe(false);
    expect(hasBlockingErrors([{ ...stray, code: DEFERRABLE_CODES.installerReadded }])).toBe(false);
    // A warning is never an error, deferred or not.
    expect(hasBlockingErrors([{ ...stray, level: "warning" }])).toBe(false);
  });

  it("a blocking error a module raises during apply (with nothing failed) still stops the modules after it", async () => {
    const blocking = { level: "error" as const, code: "cloudflare-synthetic", message: "shop.example.com: synthetic blocking error" };
    const { report, calls } = await run("apply", { applyDiagnostics: { cloudflare: [blocking] } });
    expect(calls.filter((c) => c.startsWith("apply"))).toEqual(["apply droplets 2", "apply cloudflare 5"]);
    expect(report.diagnostics).toContainEqual(blocking);
    expect(reportPassed(report)).toBe(false);
  });

  it("never applies in drift mode, and sends the drift summary to Telegram", async () => {
    const { report, calls, contexts, telegram } = await run("drift", {}, { TELEGRAM_BOT_TOKEN: "x-telegram-token" });
    expect(contexts[0]!.allowWrites).toBe(false);
    expect(calls.filter((c) => c.startsWith("apply"))).toEqual([]);
    expect(report.unmanaged).toHaveLength(1);
    expect(telegram).toEqual([["summary"]]);
  });

  it("never sends Telegram for check (its output is the PR comment)", async () => {
    const { telegram, report } = await run("check", {}, { TELEGRAM_BOT_TOKEN: "x-telegram-token" });
    expect(telegram).toEqual([]);
    expect(report.stages.some((s) => s.stage === "notify telegram")).toBe(false);
  });
});

describe("engine: droplet snapshot", () => {
  const snapshotStage = (r: { stages: { stage: string }[] }) => r.stages.filter((s) => s.stage === "write snapshot");

  it("drift writes the snapshot with every observed droplet and the managed flag", async () => {
    const { report, calls, snapshots } = await run("drift", {}, {}, { infraCommit: "abc1234" });
    expect(calls.filter((c) => c === "write snapshot")).toHaveLength(1);
    const s = snapshots[0]!;
    expect(s.droplets.map((d) => d.id).sort()).toEqual([1, 2, 3, 4, 5]);
    expect(s.droplets.find((d) => d.name === "build-box")!.managed).toBe(false);
    expect(s.droplets.filter((d) => d.managed)).toHaveLength(4);
    expect(s.infra_commit).toBe("abc1234");
    expect(s.taken_at).toBe("2026-11-19T00:00:00.000Z");
    expect(snapshotStage(report)).toEqual([{ stage: "write snapshot", status: "ok" }]);
  });

  it("check never writes the snapshot", async () => {
    const { report, calls } = await run("check");
    expect(calls).not.toContain("write snapshot");
    expect(snapshotStage(report)).toEqual([{ stage: "write snapshot", status: "skipped", error: "check runs never write the snapshot" }]);
  });

  it("apply writes the snapshot after a passing apply, using the re-observed droplets", async () => {
    const { report, calls, snapshots } = await run("apply");
    expect(reportPassed(report)).toBe(true);
    expect(calls.filter((c) => c === "write snapshot")).toHaveLength(1);
    expect(calls.at(-1)).toBe("write snapshot");
    const names = snapshots[0]!.droplets.map((d) => d.name);
    expect(names).toHaveLength(7);
    expect(names).toEqual(expect.arrayContaining(["staging-shop.example.com", "worker-2.example.com"]));
    expect(snapshots[0]!.droplets.find((d) => d.name === "worker-2.example.com")!.managed).toBe(true);
  });

  it("apply with errors writes no snapshot", async () => {
    const { report, calls } = await run("apply", { checkErrors: [{ level: "error", code: "x", message: "bad reference" }] });
    expect(calls).not.toContain("write snapshot");
    expect(snapshotStage(report)).toEqual([{ stage: "write snapshot", status: "skipped", error: "the apply did not pass: snapshot not written" }]);
  });

  it("a deferred error blocks no snapshot: an apply that failed only on one still writes it, and the run fails", async () => {
    const deferred = { level: "error" as const, deferred: true as const, code: "cloudflare-installer-readded", message: "a contained finding" };
    for (const opts of [{ cloudflareDiagnostics: [deferred] }, { applyDiagnostics: { cloudflare: [deferred] } }]) {
      const { report, calls } = await run("apply", opts);
      expect(calls).toContain("apply sshconfig 0");
      expect(calls).toContain("write snapshot");
      expect(snapshotStage(report)).toEqual([{ stage: "write snapshot", status: "ok" }]);
      expect(reportPassed(report)).toBe(false);
    }
  });

  it("a failed snapshot write is a warning and the run still passes", async () => {
    const token = "x-infra-gh-token-value";
    const failSnapshot = new Error(`HTTP 404 (${token}); the snapshot branch may not exist: create the snapshot branch once`);
    const { report, calls } = await run("apply", { failSnapshot }, { INFRA_GH_TOKEN: token });
    expect(calls).toContain("write snapshot");
    const warning = report.diagnostics.find((d) => d.code === "snapshot-not-written")!;
    expect(warning.level).toBe("warning");
    expect(warning.message).toMatch(/^the droplet snapshot was not written: .*create the snapshot branch once/);
    expect(JSON.stringify(report)).not.toContain(token);
    expect(snapshotStage(report)).toEqual([{ stage: "write snapshot", status: "skipped", error: expect.stringContaining("HTTP 404") }]);
    expect(reportPassed(report)).toBe(true);
  });

  it("no observed droplets: no snapshot call, so an empty answer never blanks the snapshot", async () => {
    const { report, calls } = await run("drift", { droplets: [] });
    expect(calls).toContain("observe droplets");
    expect(calls).not.toContain("write snapshot");
    expect(snapshotStage(report)).toEqual([{ stage: "write snapshot", status: "skipped", error: "no droplets were observed: snapshot not written" }]);
  });

  it("observe droplets failed: no snapshot call", async () => {
    const { report, calls } = await run("drift", { failObserve: { droplets: new Error("timeout") } });
    expect(calls).not.toContain("write snapshot");
    expect(snapshotStage(report)).toEqual([]);
  });
});

it.each([true, false, "uninstalled", undefined])("engine includes monitoring runtime status in drift output (available: %s)", async (available) => {
  const load = vi.spyOn(loader, "loadInfraDir").mockResolvedValue({ config: monitoringConfig(), diagnostics: [] });
  try {
    const f = fakeModules({ droplets: [observedDroplet(shop)] });
    const fetch = vi.fn<EngineOptions["fetch"]>(async (url, init) => {
      expect(url).toBe(`https://operator.example.test/v1/status?service=${shop}`);
      expect(init?.method).toBe("GET");
      expect(init?.redirect).toBe("manual");
      return available ? Response.json({ generation: 7, highWater: 7, installed: available === true, activeHash: "a".repeat(64),
        revision: 1, mode: "live", heartbeats: {}, candidate: null,
        queued: 2, suspended: false, skippedReopens: 3, pipeline: null, lastProcessedMinute: null }, {
        headers: { "cache-control": "no-store" },
      }) : new Response(null, { status: 503 });
    });
    const report = await runEngine({ mode: "drift", infraDir: "head", fetch,
      env: { MONITORING_DRIFT_ORIGIN: "https://operator.example.test", MONITORING_DRIFT_READ_TOKEN: "synthetic-operator-read-token-0000" },
      modules: (ctx) => {
        const m = f.modules(ctx);
        if (available === undefined) return { ...m, snapshot: undefined, providers: [...m.providers, createMonitoringProvider(ctx) as Provider<unknown>] };
        // The production registry remains unwired. Use a synthetic-only adapter to exercise
        // the engine/report boundary, keeping the real read and projection logic under test.
        const provider: Provider<MonitoringDrift | undefined> = {
          module: "monitoring",
          observe: (desired) => observeDrift(ctx, desired, { at: ctx.now().getTime(), access: new Map() }, "https://operator.example.test"),
          diff: (_, measured) => ({ module: "monitoring", ops: [], unchanged: 0, diagnostics: [], ...(measured ? { monitoringDrift: measured } : {}) }),
          apply: async () => { throw new Error("drift must not reach apply"); },
        };
        return { ...m, snapshot: undefined, providers: [...m.providers, provider as Provider<unknown>] };
      }, now: () => new Date("2026-11-19T00:00:00Z"), sleep: async () => {},
    });
    expect(fetch).toHaveBeenCalledTimes(available === undefined ? 0 : 1);
    expect(report.applied).toEqual([]);
    if (available === undefined) {
      expect(renderTelegram(report)[0]).toMatch(/^⚠️/);
      for (const output of [renderDriftReport(report), renderTelegram(report).join("\n")]) {
        expect(output).toContain("Monitoring runtime: unavailable (no status read)");
      }
      return;
    }
    expect(report.monitoring).toBeUndefined();
    const plan = report.plans.find((p) => p.module === "monitoring")!;
    expect(plan.ops).toEqual([]);
    expect(JSON.stringify(plan)).not.toMatch(/example\.|synthetic-operator/);
    for (const output of [renderDriftReport(report), renderTelegram(report).join("\n")]) {
      expect(output).toContain("Monitoring runtime");
      expect(output).toContain(available === true ? "Mode mismatches: 1" : "Monitoring runtime: unavailable");
      if (available === "uninstalled") expect(output).toContain("Uninstalled deployments: 1");
      expect(output).toContain("Shadow comparison: unavailable");
    }
  } finally {
    load.mockRestore();
  }
});

describe("engine: monitoring agents (offline, report-only)", () => {
  const withMonitoring = (f: ReturnType<typeof fakeModules>, reads: string[]): EngineOptions["modules"] => (ctx) => {
    const m = f.modules(ctx);
    const provider = createMonitoringProvider(ctx, {
      // One entry per inventory call, so a legacy run proves that no call happened at all.
      inventory: async (nodes) => { reads.push(nodes.join(" ")); return { inventory: new Map(), access: new Map(nodes.map((n) => [n, { derived: false, independent: false }])) }; },
    });
    return { ...m, providers: [...m.providers, provider as Provider<unknown>] };
  };

  it("keeps a legacy apply unchanged: no monitoring op, nothing read for opted-out nodes, no apply stage or result", async () => {
    const { dir, cleanup } = await tempDir();
    try {
      // The example's one monitored file is a Worker's.
      await cp(EXAMPLE_DIR, dir, { recursive: true });
      await rm(join(dir, "workers", "mail-engine.yaml"));
      const legacy = async (extra: Partial<EngineOptions>) => {
        const f = fakeModules({ droplets: EXISTING });
        const reads: string[] = [];
        const report = await runEngine({ mode: "apply", infraDir: dir, env: {}, fetch: noFetch, modules: withMonitoring(f, reads), now: () => new Date("2026-11-19T00:00:00Z"), sleep: async () => {}, ...extra });
        expect(reportPassed(report)).toBe(true);
        expect(reads).toEqual([]);
        expect(report.plans.find((p) => p.module === "monitoring")).toEqual({ module: "monitoring", ops: [], unchanged: 0, diagnostics: [] });
        expect(report.stages.some((s) => s.stage === "apply monitoring")).toBe(false);
        expect(report.applied.map((a) => a.module)).toEqual(["droplets", "cloudflare", "firewall", "sshconfig"]);
        return { report, ctx: f.contexts[0]! };
      };
      const without = await legacy({});
      expect(without.ctx.run).toBeUndefined();
      // With the dispatched commit and a base, the monitoring module also has run and results: still nothing changes.
      const withRun = await legacy({ infraCommit: SHA, baseDir: dir });
      expect(withRun.ctx.run?.approvedSha).toBe(SHA);
      expect(withRun.ctx.results).toBeInstanceOf(RunResults);
      const { infraCommit, startedAt: _a, finishedAt: _b, ...rest } = withRun.report;
      const { startedAt: _c, finishedAt: _d, ...before } = without.report;
      expect(infraCommit).toBe(SHA);
      // The base adds its load and comparison stages only; the plans, results and diagnostics are the same.
      expect(rest.stages.filter((st) => st.stage !== "load base" && st.stage !== "checks against base")).toEqual(before.stages);
      expect({ ...rest, stages: [] }).toEqual({ ...before, stages: [] });
    } finally {
      await cleanup();
    }
  });

  it("a monitored Worker alone makes the run read the inventory, which is asked for no node", async () => {
    const f = fakeModules({ droplets: EXISTING });
    const reads: string[] = [];
    const report = await runEngine({ mode: "check", infraDir: EXAMPLE_DIR, baseDir: EXAMPLE_DIR, env: {}, fetch: noFetch, modules: withMonitoring(f, reads) });
    expect(reads).toEqual([""]);
    expect(report.plans.find((p) => p.module === "monitoring")!.ops).toEqual([]);
    expect(report.monitoring).toEqual([]);
  });

  it("stops at a forged monitoring change: the module's apply refuses it", async () => {
    const f = fakeModules({ droplets: EXISTING });
    const forged: PlanOp = { provider: "monitoring", module: "monitoring", kind: "agent-installation", key: shop, action: "create", before: null, after: {}, reason: "forged" };
    const report = await runEngine({
      mode: "apply", infraDir: EXAMPLE_DIR, env: {}, fetch: noFetch, now: () => new Date("2026-11-19T00:00:00Z"), sleep: async () => {},
      modules: (ctx) => {
        const m = withMonitoring(f, [])!(ctx);
        const monitoring = m.providers.at(-1)!;
        m.providers[m.providers.length - 1] = { ...monitoring, module: "monitoring", diff: () => ({ module: "monitoring", ops: [forged], unchanged: 0, diagnostics: [] }) };
        return m;
      },
    });
    expect(report.stages.find((s) => s.stage === "apply monitoring")).toMatchObject({ status: "failed", error: expect.stringMatching(/disabled/) });
    expect(reportPassed(report)).toBe(false);
  });

  it("applies a monitoring plan whose only change ops are trigger ops (U3), including a record op for a droplet no longer desired, and renders them", async () => {
    const f = fakeModules({ droplets: EXISTING });
    const base = { provider: "monitoring", module: "monitoring", before: null } as const;
    const worker: PlanOp = { ...base, kind: "monitoring-worker", key: "service-a.example.net", action: "update", after: null,
      reason: "deploy the reviewed Worker change: no agent change in this service" };
    const record: PlanOp = { ...base, kind: "agent-record", key: "gone.example.net", droplet: "gone.example.net", action: "delete",
      after: { record: "forget" }, reason: "forget the retained-data marker: the instance it was kept on is gone" };
    const got: PlanOp[][] = [];
    const report = await runEngine({
      mode: "apply", infraDir: EXAMPLE_DIR, env: {}, fetch: noFetch, now: () => new Date("2026-11-19T00:00:00Z"), sleep: async () => {},
      modules: (ctx) => {
        const m = withMonitoring(f, [])!(ctx);
        const monitoring = m.providers.at(-1)!;
        m.providers[m.providers.length - 1] = { ...monitoring, module: "monitoring",
          diff: () => ({ module: "monitoring", ops: [worker, record], unchanged: 0, diagnostics: [] }),
          apply: async (ops: PlanOp[]) => { got.push(ops); return { module: "monitoring", applied: ops, failed: [], skipped: [] }; } };
        return m;
      },
    });
    // The engine's monitoring skip is kind-agnostic: a trigger op is a change op, so the module's apply runs with both.
    expect(got).toEqual([[worker, record]]);
    expect(report.stages.find((s) => s.stage === "apply monitoring")?.status).toBe("ok");
    expect(reportPassed(report)).toBe(true);
    for (const text of [renderApplySummary(report), renderTelegram(report).join("\n"), renderPrComment({ ...report, mode: "check", applied: [] })]) {
      expect(text).toContain("service-a.example.net");
      expect(text).toContain("gone.example.net");
    }
    expect(renderApplySummary(report)).toContain("**update** Monitoring monitoring-worker `service-a.example.net`: deploy the reviewed Worker change");
  });

  it.each([
    ["apply", "base", "create"],
    ["check", "base", "create"],
    ["drift", undefined, undefined],
  ] as const)("plans agents from the reviewed base in %s and never applies them", async (mode, baseDir, heldAction) => {
    const load = vi.spyOn(loader, "loadInfraDir").mockImplementation(async (path) => {
      const c = monitoringConfig();
      if (path === "base") for (const { file } of c.droplets) delete file.monitoring;
      return { config: c, diagnostics: [] };
    });
    try {
      const f = fakeModules({ droplets: [observedDroplet(shop)] });
      const reads: string[] = [];
      // An apply is dispatched for a commit: without it every row is held for the missing approved run.
      const report = await runEngine({ mode, infraDir: "head", ...(baseDir ? { baseDir } : {}), ...(mode === "apply" ? { infraCommit: "a".repeat(40) } : {}),
        env: {}, fetch: noFetch, modules: withMonitoring(f, reads), now: () => new Date("2026-11-19T00:00:00Z"), sleep: async () => {} });
      const plan = report.plans.find((p) => p.module === "monitoring")!;
      expect([plan.ops[0]!.key, plan.ops[0]!.action, plan.ops[0]!.heldAction]).toEqual([shop, "report", heldAction]);
      if (!heldAction) expect(plan.ops[0]!.reason).toMatch(/base unknown/);
      expect(reads).toEqual([shop]);
      expect(report.applied.flatMap((a) => a.applied)).not.toContainEqual(expect.objectContaining({ provider: "monitoring" }));
      if (mode === "apply") {
        expect(reportPassed(report)).toBe(true);
        expect(report.stages.find((s) => s.stage === "apply monitoring")).toEqual({ stage: "apply monitoring", status: "skipped", error: "no monitoring agent change to apply: every agent row is held or a report" });
      } else expect(report.stages.some((s) => s.stage === "apply monitoring")).toBe(false);
      expect(report.applied.some((a) => a.module === "monitoring")).toBe(false);
    } finally {
      load.mockRestore();
    }
  });
});

describe("engine: settle", () => {
  const run = async (settle: Provider<unknown>["settle"]) => {
    const f = fakeModules({ droplets: EXISTING });
    const seen: DesiredState[] = [], applied: string[] = [];
    const stub = (module: "monitoring" | "workers", extra: Partial<Provider<unknown>> = {}): Provider<unknown> => ({
      module, observe: async (d) => { seen.push(d); return {}; }, diff: () => ({ module, ops: [], unchanged: 0, diagnostics: [] }),
      apply: async () => { applied.push(module); return { module, applied: [], failed: [], skipped: [] }; }, ...extra });
    const report = await runEngine({ mode: "apply", infraDir: EXAMPLE_DIR, env: {}, fetch: noFetch, now: () => new Date("2026-11-19T00:00:00Z"), sleep: async () => {},
      modules: (ctx) => ({ ...f.modules(ctx), providers: [stub("monitoring"), stub("workers", { settle: settle! })] }) });
    return { report, seen };
  };

  it("what the last module settles, the first one sees", async () => {
    const { report, seen } = await run(async (d) => ({ ...d, workers: [] }));
    expect(reportPassed(report)).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    for (const d of seen) expect(d.workers).toEqual([]);
    expect(report.stages.some((s) => s.stage.startsWith("settle"))).toBe(false);
  });

  it("a failure is a failed stage, so nothing is applied", async () => {
    const { report } = await run(async () => { throw new Error("no answer"); });
    expect(report.stages).toContainEqual(expect.objectContaining({ stage: "settle workers", status: "failed", error: expect.stringContaining("no answer") }));
    expect(report.applied).toEqual([]);
    expect(reportPassed(report)).toBe(false);
  });
});

describe("engine: run inputs for the monitoring module", () => {
  /** Records ctx.run and ctx.results as a provider last in the registry sees them when it observes (or applies). */
  const spying = (f: ReturnType<typeof fakeModules>, seen: Array<{ at: string; run: unknown; results: unknown }>): EngineOptions["modules"] => (ctx) => {
    const m = f.modules(ctx);
    const spy: Provider<unknown> = {
      module: "monitoring",
      observe: async () => { seen.push({ at: "observe", run: ctx.run, results: ctx.results }); return {}; },
      diff: () => ({ module: "monitoring", ops: [], unchanged: 0, diagnostics: [] }),
      apply: async () => { seen.push({ at: "apply", run: ctx.run, results: ctx.results }); return { module: "monitoring", applied: [], failed: [], skipped: [] }; },
    };
    return { ...m, providers: [...m.providers, spy] };
  };
  const runWith = async (mode: EngineOptions["mode"], extra: Partial<EngineOptions> = {}) => {
    const f = fakeModules({ droplets: EXISTING });
    const seen: Array<{ at: string; run: unknown; results: unknown }> = [];
    const report = await runEngine({ mode, infraDir: EXAMPLE_DIR, env: {}, fetch: noFetch, modules: spying(f, seen), now: () => new Date("2026-11-19T00:00:00Z"), sleep: async () => {}, ...extra });
    return { report, seen, ctx: f.contexts[0]! };
  };

  it("apply gives the module the dispatched commit, the head and the base checkouts, from observe onwards", async () => {
    let atCreation: unknown = "not called";
    const f = fakeModules({ droplets: EXISTING });
    const seen: Array<{ at: string; run: unknown; results: unknown }> = [];
    const report = await runEngine({ mode: "apply", infraDir: EXAMPLE_DIR, baseDir: EXAMPLE_DIR, infraCommit: SHA, env: {}, fetch: noFetch,
      modules: (ctx) => { atCreation = ctx.run; return spying(f, seen)!(ctx); }, now: () => new Date("2026-11-19T00:00:00Z"), sleep: async () => {} });
    expect(reportPassed(report)).toBe(true);
    expect(atCreation).toBeUndefined();
    const run = f.contexts[0]!.run!;
    expect(run.approvedSha).toBe(SHA);
    expect(run.head.droplets).toHaveLength(report.dropletFiles!);
    expect(run.base?.droplets).toHaveLength(report.dropletFiles!);
    expect(run.base).not.toBe(run.head);
    expect(Object.isFrozen(run)).toBe(true);
    // Observed twice (the re-plan after the droplet creates); never applied, as it has no op.
    expect(seen.map((x) => x.at)).toEqual(["observe", "observe"]);
    for (const x of seen) {
      expect(x.run).toBe(run);
      expect(x.results).toBe(f.contexts[0]!.results);
    }
    // The fakes publish nothing: every result stays unavailable.
    expect(f.contexts[0]!.results!.oneuptimeRefs()).toBeUndefined();
    expect(f.contexts[0]!.results!.cloudflareZones()).toBeUndefined();
  });

  it("apply without a base has run without base; without a full commit SHA it has no run", async () => {
    const noBase = await runWith("apply", { infraCommit: SHA });
    expect(noBase.ctx.run?.approvedSha).toBe(SHA);
    expect(noBase.ctx.run && "base" in noBase.ctx.run).toBe(false);
    for (const infraCommit of [undefined, "", "abc1234", "A".repeat(40), `${SHA}0`]) {
      const r = await runWith("apply", infraCommit === undefined ? {} : { infraCommit });
      expect(r.ctx.run).toBeUndefined();
      expect(r.seen.every((x) => x.run === undefined)).toBe(true);
      expect(r.ctx.results).toBeInstanceOf(RunResults);
    }
  });

  it.each(["check", "drift"] as const)("%s never gets run or results, even with the commit and a base", async (mode) => {
    const r = await runWith(mode, { infraCommit: SHA, ...(mode === "check" ? { baseDir: EXAMPLE_DIR } : {}) });
    expect(r.ctx.run).toBeUndefined();
    expect(r.ctx.results).toBeUndefined();
    expect(r.seen.map((x) => x.at)).toEqual(["observe"]);
    expect(r.seen[0]).toEqual({ at: "observe", run: undefined, results: undefined });
  });

  it.each(["check", "drift"] as const)("%s gets the proposed commit and its checkouts (read-only planning) only with a full commit SHA", async (mode) => {
    const r = await runWith(mode, { infraCommit: SHA, ...(mode === "check" ? { baseDir: EXAMPLE_DIR } : {}) });
    const proposed = r.ctx.proposed!;
    expect(proposed.sha).toBe(SHA);
    expect(proposed.head.droplets).toHaveLength(r.report.dropletFiles!);
    expect(proposed.base === undefined).toBe(mode === "drift");
    expect(Object.isFrozen(proposed)).toBe(true);
    for (const infraCommit of [undefined, "abc1234", "A".repeat(40)]) {
      expect((await runWith(mode, infraCommit === undefined ? {} : { infraCommit })).ctx.proposed).toBeUndefined();
    }
    // apply never gets it: its commit is the approval (ctx.run).
    expect((await runWith("apply", { infraCommit: SHA })).ctx.proposed).toBeUndefined();
  });
});

describe("engine: real registry without credentials", () => {
  it("fails the read-only run safely instead of crashing, and the log line has counts only", async () => {
    const report = await runEngine({ mode: "check", infraDir: EXAMPLE_DIR, env: {}, fetch: noFetch });
    expect(report.stages.find((s) => s.stage === "observe droplets")?.status).toBe("failed");
    expect(reportPassed(report)).toBe(false);
    expect(renderLogLine(report)).toMatch(/^infra check: FAIL \| droplet files 6 \| /);
  });
});

describe("engine: what the plan page needs", () => {
  it("takes the page's address from main's Worker file only, and names the servers it plans", async () => {
    const t = await tempDir();
    try {
      const withUi = async (name: string, host: string) => {
        const dir = join(t.dir, name);
        await cp(EXAMPLE_DIR, dir, { recursive: true });
        await writeFile(join(dir, "workers", "infra-ui.yaml"), `name: infra-ui\nrepo: https://github.com/example-org/app\nowners: [admins]\nhostnames: [${host}]\naccess: { "*": { "/": [staff] } }\n`);
        return dir;
      };
      const head = await withUi("head", "elsewhere.example.com"), base = await withUi("base", "infra.example.com");
      const f = fakeModules({ droplets: EXISTING });
      const run = (over: object) => runEngine({ mode: "check", infraDir: head, env: {}, fetch: noFetch, modules: f.modules, ...over });
      const report = await run({ baseDir: base });
      expect(report.infraUi).toBe("https://infra.example.com/");
      expect(report.names!.droplets.length).toBeGreaterThan(0);
      expect((await run({})).infraUi).toBeUndefined();
      expect((await run({ baseDir: EXAMPLE_DIR })).infraUi).toBeUndefined();
    } finally {
      await t.cleanup();
    }
  });
});

describe("freezeOps: the SSH access exception (option b)", () => {
  const op = (over: Partial<PlanOp> & Pick<PlanOp, "kind" | "key">): PlanOp => ({
    provider: "cloudflare",
    module: "cloudflare",
    action: "update",
    before: {},
    after: {},
    reason: "r",
    droplet: "db.example.com",
    ...over,
  });
  const frozen = new Set(["db.example.com"]);
  const plan = (ops: PlanOp[]): ModulePlan => ({ module: "cloudflare", ops, unchanged: 0, diagnostics: [] });

  it("applies a frozen droplet's SSH access updates and freezes everything else", () => {
    const out = freezeOps(
      plan([
        op({ kind: "infra-target", key: "db.example.com", appliesWhenFrozen: true }),
        op({ kind: "access-app", key: "ssh-db.example.com", appliesWhenFrozen: true }),
        op({ kind: "access-app", key: "db.example.com/healthcheck" }),
        op({ kind: "dns-record", key: "A vpc-db.example.com", appliesWhenFrozen: true }),
        op({ kind: "infra-target", key: "db.example.com (new)", action: "create", appliesWhenFrozen: true }),
        op({ provider: "digitalocean", module: "droplets", kind: "droplet-tags", key: "db.example.com", appliesWhenFrozen: true }),
        op({ kind: "infra-target", key: "other.example.com", droplet: "other.example.com" }),
      ]),
      frozen,
    ).ops;
    expect(out.map((o) => [o.key, o.action])).toEqual([
      ["db.example.com", "update"],
      ["ssh-db.example.com", "update"],
      ["db.example.com/healthcheck", "report"],
      ["A vpc-db.example.com", "report"],
      ["db.example.com (new)", "report"],
      ["db.example.com", "report"],
      ["other.example.com", "update"],
    ]);
    expect(out[0]!.reason).toBe("frozen: only SSH access changes are applied: r");
    expect(out[2]!.reason).toBe("frozen droplet, would update: r");
  });
});

describe("engine: Workers", () => {
  /** Runs with two copies of the example checkout whose only Worker file is site-web, as given (null: removed). */
  async function runWorkers(baseFile: string | null, headFile: string | null, withBase = true) {
    const t = await tempDir();
    try {
      const write = async (dir: string, text: string | null) => {
        await cp(EXAMPLE_DIR, dir, { recursive: true });
        await rm(join(dir, "workers", "mail-engine.yaml"));
        const file = join(dir, "workers", "site-web.yaml");
        if (text === null) await rm(file);
        else await writeFile(file, text);
        return dir;
      };
      const head = await write(join(t.dir, "head"), headFile);
      const base = await write(join(t.dir, "base"), baseFile);
      const f = fakeModules({ droplets: EXISTING });
      const seen: DesiredState[] = [];
      const report = await runEngine({
        mode: "check",
        infraDir: head,
        ...(withBase ? { baseDir: base } : {}),
        env: {},
        fetch: noFetch,
        modules: (ctx) => {
          const stub: Provider<unknown> = {
            module: "workers",
            observe: async () => ({}),
            diff: (desired) => {
              seen.push(desired);
              const op: PlanOp = { provider: "cloudflare", module: "workers", kind: "worker-domain", key: "www.example.com", action: "delete", before: {}, after: null, reason: "r", worker: "site-web" };
              return { module: "workers", ops: [op], unchanged: 0, diagnostics: [] };
            },
            apply: async (ops) => ({ module: "workers", applied: ops, failed: [], skipped: [] }),
          };
          return { ...f.modules(ctx), providers: [stub] };
        },
        now: () => new Date("2026-11-19T00:00:00Z"),
        sleep: async () => {},
      });
      return { desired: seen[0]!, op: planOf(report, "workers")!.ops[0]! };
    } finally {
      await t.cleanup();
    }
  }
  const FILE = 'name: site-web\nrepo: https://github.com/example-org/app\nowners: [admins]\nhostnames: [www.example.com]\naccess:\n  "*":\n    /: [everyone]\n';
  const FROZEN = `${FILE}frozen: true\n`;

  it("gives providers the base's Workers, a removed one included", async () => {
    const { desired, op } = await runWorkers(FILE, null);
    expect(desired.workers).toEqual([]);
    expect(desired.baseWorkers?.map((w) => w.file.name)).toEqual(["site-web"]);
    expect(op.action).toBe("delete");
  });

  it("has no base Workers without a base checkout", async () => {
    const { desired } = await runWorkers(FILE, FILE, false);
    expect(desired.baseWorkers).toBeUndefined();
  });

  it.each([
    ["frozen in the head", FILE, FROZEN, "report"],
    ["removed, frozen in the base", FROZEN, null, "report"],
    ["unfrozen by the head", FROZEN, FILE, "delete"],
  ])("freezes a Worker %s by what its file says now", async (_name, baseFile, headFile, action) => {
    const { op } = await runWorkers(baseFile, headFile);
    expect(op.action).toBe(action);
  });
});

describe("engine: monitoring review seam", () => {
  it("a module may ask for the reviewed monitoring intent while it is created, before the base loads", async () => {
    let seen: unknown = "not called";
    const f = fakeModules({ droplets: EXISTING });
    const report = await runEngine({ mode: "check", infraDir: EXAMPLE_DIR, env: {}, fetch: noFetch,
      modules: (ctx) => {
        seen = ctx.monitoringReview?.();
        return f.modules(ctx);
      }, now: () => new Date("2026-11-19T00:00:00Z"), sleep: async () => {} });
    expect(seen).toBeUndefined();
    expect(report.stages.some((s) => s.status === "failed")).toBe(false);
  });
});
