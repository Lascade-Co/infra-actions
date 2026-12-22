// The registry's provider order, and what it means for an apply: the firewall goes before
// Cloudflare, so a firewall that fails to apply stops the run before any route is published.
import { describe, expect, it } from "vitest";
import { buildDesired } from "../src/core/desired.js";
import { loadInfraFiles } from "../src/core/loader.js";
import type { Provider, RunContext } from "../src/core/plan.js";
import { reportPassed } from "../src/core/report.js";
import { Secrets } from "../src/core/secrets.js";
import { runEngine, type EngineOptions } from "../src/engine.js";
import { createModules } from "../src/registry.js";
import { fakeModules } from "./fakes.js";
import { EXAMPLE_DIR, exampleFiles, observedDroplet } from "./helpers.js";

async function realOrder(): Promise<string[]> {
  const config = loadInfraFiles(await exampleFiles()).config!;
  const ctx: RunContext = {
    mode: "check",
    account: config.account,
    secrets: new Secrets({}),
    fetch: async () => {
      throw new Error("no network");
    },
    allowWrites: false,
    now: () => new Date(0),
    sleep: async () => {},
  };
  const m = createModules(ctx);
  expect(m.droplets.module).toBe("droplets");
  return m.providers.map((p) => p.module);
}

const noFetch: EngineOptions["fetch"] = async () => {
  throw new Error("tests make no network calls");
};

describe("registry order", () => {
  it("droplets first, then firewall before cloudflare, then oneuptime, sshconfig, monitoring, and workers last", async () => {
    expect(await realOrder()).toEqual(["firewall", "cloudflare", "oneuptime", "sshconfig", "monitoring", "workers"]);
  });

  it("the registered monitoring provider plans nothing for a legacy checkout and refuses every change", async () => {
    const config = loadInfraFiles(await exampleFiles()).config!;
    const ctx: RunContext = {
      mode: "apply", account: config.account, secrets: new Secrets({ MONITORING_SSH_KEY: "synthetic" }), allowWrites: true,
      fetch: async () => { throw new Error("no network"); }, now: () => new Date(0), sleep: async () => {},
    };
    const monitoring = createModules(ctx).providers.find((p) => p.module === "monitoring")!;
    const desired = buildDesired(config, config.droplets.map(({ file }, i) => observedDroplet(file.name, { id: i + 1 })));
    const observed = await monitoring.observe(desired);
    expect(monitoring.diff(desired, observed)).toEqual({ module: "monitoring", ops: [], unchanged: 0, diagnostics: [] });
    await expect(monitoring.apply([], observed)).resolves.toMatchObject({ applied: [], failed: [] });
    const op = { provider: "monitoring", module: "monitoring", kind: "agent-installation", key: "shop.example.com", action: "create", before: null, after: {}, reason: "forged" } as const;
    await expect(monitoring.apply([op], observed)).rejects.toThrow(/disabled/);
  });

  it.each(["failure", "pending"] as const)("stops before Cloudflare publishes anything when the firewall has a %s", async (caseType) => {
    const order = await realOrder();
    const f = fakeModules({
      droplets: [
        observedDroplet("shop.example.com", { id: 1, privateIpv4: "10.0.0.11" }),
        observedDroplet("db.example.com", { id: 2, privateIpv4: "10.0.0.12" }),
        observedDroplet("worker.example.com", { id: 3, privateIpv4: "10.0.0.13" }),
        observedDroplet("tools.example.net", { id: 4, region: "blr1", privateIpv4: "10.0.0.14" }),
      ],
    });
    // The fakes cover cloudflare, firewall and sshconfig; put them in the real registry's order.
    // Stub the provider failure here; managed.test.ts exercises the provider itself.
    const rank = (p: Provider<unknown>) => order.indexOf(p.module);
    const modules: EngineOptions["modules"] = (ctx) => {
      const m = f.modules(ctx);
      expect(m.providers.every((p) => rank(p) >= 0)).toBe(true);
      const providers = [...m.providers].sort((a, b) => rank(a) - rank(b)).map((p): Provider<unknown> => {
        if (p.module !== "firewall") return p;
        if (caseType === "failure") return {
          ...p,
          apply: async () => {
            f.calls.push("apply firewall (fails)");
            throw new Error("firewall apply failed");
          },
        };
        return {
          ...p,
          diff: () => ({
            module: "firewall", unchanged: 0, diagnostics: [],
            ops: [{ module: "firewall", provider: "digitalocean", kind: "firewall", action: "create",
              key: "infra-shop.example.com", before: null, after: {}, reason: "no ID yet", pending: true }],
          }),
        };
      });
      return { ...m, providers };
    };

    const report = await runEngine({
      mode: "apply",
      infraDir: EXAMPLE_DIR,
      env: {},
      fetch: noFetch,
      modules,
      now: () => new Date("2026-11-19T00:00:00Z"),
      sleep: async () => {},
    });

    const applies = f.calls.filter((c) => c.startsWith("apply "));
    // Droplets are created first (and the rest re-planned), then the firewall fails and nothing else runs.
    expect(applies).toEqual(caseType === "failure" ? ["apply droplets 2", "apply firewall (fails)"] : ["apply droplets 2"]);
    expect(f.calls.filter((c) => c === "plan cloudflare")).toHaveLength(2);
    expect(report.stages.find((s) => s.stage === "apply firewall")).toMatchObject({ status: "failed" });
    for (const m of ["cloudflare", "sshconfig"]) {
      expect(report.stages.find((s) => s.stage === `apply ${m}`)).toMatchObject({ status: "skipped", error: "applying firewall failed; nothing after it was applied" });
    }
    expect(report.applied.map((a) => a.module)).toEqual(["droplets"]);
    expect(reportPassed(report)).toBe(false);
  });
});
