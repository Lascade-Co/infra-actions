// The workers provider as the real registry builds it.
import { describe, expect, it } from "vitest";
import type { Provider, RunMode } from "../../src/core/plan.js";
import { createModules } from "../../src/registry.js";
import type { WorkersObserved } from "../../src/workers/observe.js";
import { ctxFor, desiredWith, FakeWorkers, worker } from "./fake.js";

const MODES: RunMode[] = ["check", "apply", "drift"];

function provider(f: FakeWorkers, mode: RunMode): Provider<WorkersObserved> {
  const found = createModules(ctxFor(f, mode)).providers.find((p) => p.module === "workers");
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
    expect(codes).toEqual(mode === "drift" ? ["worker-no-file"] : []);
  });
});
