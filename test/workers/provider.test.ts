// The workers provider as the real registry builds it.
import { describe, expect, it } from "vitest";
import type { Provider, RunMode } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import { createModules } from "../../src/registry.js";
import type { WorkersObserved } from "../../src/workers/observe.js";
import { CF_TOKEN } from "../cloudflare/fake.js";
import { ctxFor, desiredWith, FakeWorkers, site, worker, WORKERS_TOKEN } from "./fake.js";

const MODES: RunMode[] = ["check", "apply", "drift"];

function provider(f: FakeWorkers, mode: RunMode, ctx = ctxFor(f, mode)): Provider<WorkersObserved> {
  const found = createModules(ctx).providers.find((p) => p.module === "workers");
  return found as Provider<WorkersObserved>;
}

describe("the registry's workers provider", () => {
  it.each(MODES)("%s: makes no request with no Worker file and the previews login off", async (mode) => {
    const f = new FakeWorkers();
    f.addWorker("site-web");
    f.pages = ["docs"];
    const p = provider(f, mode);
    const desired = desiredWith({ workers: [], base: [] });
    const observed = await p.observe(desired);
    const plan = p.diff(desired, observed);
    expect(plan).toEqual({ module: "workers", ops: [], unchanged: 0, diagnostics: [] });
    expect(await p.apply(plan.ops, observed)).toEqual({ module: "workers", applied: [], failed: [], skipped: [] });
    expect(f.calls).toEqual([]);
  });

  it.each(MODES)("%s: warns about a Worker with no file in drift only", async (mode) => {
    const f = new FakeWorkers();
    f.addWorker("site-web");
    f.addWorker("legacy", { devOn: false });
    const p = provider(f, mode);
    const desired = desiredWith({ workers: [worker()] });
    const codes = p.diff(desired, await p.observe(desired)).diagnostics.map((d) => d.code);
    expect(codes.includes("worker-no-file")).toBe(mode === "drift");
  });

  it.each(MODES)("%s: plans in the run's mode, so an unlisted hostname shows in drift only", async (mode) => {
    const f = new FakeWorkers();
    f.addWorker("site-web");
    f.attach("site-web", "www.example.com");
    const p = provider(f, mode);
    const desired = desiredWith({ workers: [worker()] });
    const codes = p.diff(desired, await p.observe(desired)).diagnostics.map((d) => d.code);
    expect(codes.includes("worker-hostname-unlisted")).toBe(mode === "drift");
  });

  it("applies the ops it planned", async () => {
    const f = new FakeWorkers();
    f.addWorker("site-web");
    const ctx = { ...ctxFor(f, "apply"), secrets: new Secrets({ CF_API_TOKEN: CF_TOKEN, CF_WORKERS_TOKEN: WORKERS_TOKEN }) };
    const p = provider(f, "apply", ctx);
    const desired = desiredWith({ workers: [site({ "/": ["staff"] })] });
    const observed = await p.observe(desired);
    const plan = p.diff(desired, observed);
    const result = await p.apply(plan.ops, observed);
    expect(result.failed).toEqual([]);
    expect(result.applied).toHaveLength(plan.ops.length);
    expect(f.domains).toMatchObject([{ hostname: "www.example.com", service: "site-web" }]);
    expect(f.apps.map((a) => a.name)).toContain("infra-sync: worker www.example.com");
  });
});

// The monitoring Worker is made by monitoring-bootstrap and deployed by the monitoring module.
describe("the monitoring Worker, which has no Worker file", () => {
  const HOST = "monitoring.example.com";
  const account = () => {
    const f = new FakeWorkers();
    f.addWorker("site-web");
    f.addWorker("monitoring-worker", { devOn: false });
    f.attach("monitoring-worker", HOST);
    return f;
  };

  it.each(MODES)("%s: plans nothing for it or its Custom Domain, and mentions neither", async (mode) => {
    const f = account();
    const p = provider(f, mode);
    const desired = desiredWith({ workers: [worker()], base: [worker()] });
    const plan = p.diff(desired, await p.observe(desired));
    expect(plan.ops.length).toBeGreaterThan(0); // site-web's own
    expect(JSON.stringify(plan.ops)).not.toContain("monitoring");
    const about = plan.diagnostics.filter((d) => d.message.includes("monitoring"));
    expect(about).toEqual([]);
  });

  it("drift still reports it when its workers.dev name is open", async () => {
    const f = account();
    f.workers.find((w) => w.name === "monitoring-worker")!.devOn = true;
    const p = provider(f, "drift");
    const desired = desiredWith({ workers: [worker()], base: [worker()] });
    const about = p.diff(desired, await p.observe(desired)).diagnostics.filter((d) => d.message.includes("monitoring-worker"));
    expect(about.map((d) => d.code)).toEqual(["worker-dev-open"]);
  });

  it("never gives its hostname to another Worker's file", async () => {
    const f = account();
    const p = provider(f, "check");
    const desired = desiredWith({ workers: [site({ "/": ["everyone"] }, { hostnames: [HOST] })], base: [] });
    const plan = p.diff(desired, await p.observe(desired));
    expect(plan.ops).toEqual([]);
    expect(plan.diagnostics.map((d) => `${d.level} ${d.code}`)).toContain("error worker-hostname-elsewhere");
  });
});
