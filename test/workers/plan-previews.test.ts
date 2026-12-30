// A custom domain that serves production and previews: accepted only when its Worker's file lists the
// hostname under `previews`, and only while the staff login on all previews decides who reaches them.
// The real login planner runs here. Everything is fake.

import { beforeEach, describe, expect, it } from "vitest";
import type { AccessApp } from "../../src/cloudflare/types.js";
import type { WorkerFile } from "../../src/core/model.js";
import type { ModulePlan } from "../../src/core/plan.js";
import { applyWorkers } from "../../src/workers/apply.js";
import { observeWorkers } from "../../src/workers/observe.js";
import { planWorkers } from "../../src/workers/plan.js";
import { STAFF_POLICY, testAccount } from "../cloudflare/fake.js";
import { ctxFor, desiredWith, FakeWorkers, worker } from "./fake.js";

const WWW = "www.example.com";
const account = testAccount({ protect_worker_previews: true });
const PLAIN = worker({ hostnames: [WWW] });
const SITE = worker({ hostnames: [WWW], previews: [WWW] });

let f: FakeWorkers;
beforeEach(() => {
  f = new FakeWorkers();
  f.addWorker("site-web");
  f.addWorker("other");
});

async function plan(head: WorkerFile[], base?: WorkerFile[]): Promise<ModulePlan> {
  const desired = desiredWith({ workers: head, account, ...(base ? { base } : {}) });
  return planWorkers(desired, await observeWorkers(ctxFor(f, "check", account), desired), "check");
}
const problems = (p: ModulePlan) => p.diagnostics.map((d) => `${d.level} ${d.code}`);
const domainOps = (p: ModulePlan) => p.ops.filter((o) => o.kind === "worker-domain");
/** Builds the logins, so that what is left in a plan is about the previews. */
const settle = async (file: WorkerFile) => {
  await applyWorkers(ctxFor(f, "apply", account), (await plan([file])).ops);
};
const app = (over: Partial<AccessApp>): AccessApp => ({
  id: "hand-made", name: "by hand", type: "self_hosted", policies: [{ id: "p", name: "open", decision: "bypass", include: [{ everyone: {} }] }], ...over,
});

describe("a listed hostname with previews on", () => {
  it("is left alone when the file says so, behind the one staff login on all previews", async () => {
    f.attach("site-web", WWW, { previews_enabled: true });
    const first = await plan([SITE], [PLAIN]);
    expect(first.diagnostics).toEqual([]);
    expect(domainOps(first)).toEqual([]);
    expect(first.ops.find((o) => o.key === "all previews")).toMatchObject({
      action: "create",
      after: { destinations: [{ type: "all_preview_workers" }], policies: [{ id: STAFF_POLICY, precedence: 1 }] },
    });
    await settle(SITE);
    expect(await plan([SITE], [SITE])).toMatchObject({ ops: [], diagnostics: [] });
    expect(f.domains).toMatchObject([{ hostname: WWW, enabled: true, previews_enabled: true }]);
  });

  it("is refused without the field, and names it", async () => {
    f.attach("site-web", WWW, { previews_enabled: true });
    const p = await plan([PLAIN], [PLAIN]);
    expect(problems(p)).toEqual(["warning worker-preview-domain"]);
    expect(p.diagnostics[0]!.message).toContain("previews");
    expect(domainOps(p)).toEqual([]);
  });

  it("is an error on the pull request that takes it out of previews, which would hold the Worker", async () => {
    f.attach("site-web", WWW, { previews_enabled: true });
    expect(problems(await plan([PLAIN], [SITE]))).toEqual(["error worker-preview-domain"]);
  });

  it("is only a warning while the Worker is frozen, whatever the pull request does to previews", async () => {
    f.attach("site-web", WWW, { previews_enabled: true });
    expect(problems(await plan([{ ...PLAIN, frozen: true }], [SITE]))).toEqual(["warning worker-preview-domain"]);
    f.apps.push(app({ domain: "*.example.com" }));
    expect(problems(await plan([{ ...SITE, frozen: true }], [PLAIN]))).toContain("warning worker-previews-open");
  });

  it("is refused when it serves previews only, or is attached to another Worker", async () => {
    f.attach("site-web", WWW, { enabled: false, previews_enabled: true });
    expect(problems(await plan([SITE], []))).toEqual(["error worker-preview-domain"]);
    f.domains[0]!.enabled = true;
    f.domains[0]!.service = "other";
    const p = await plan([SITE], []);
    expect(problems(p)).toEqual(["error worker-preview-domain"]);
    expect(domainOps(p)).toEqual([]);
  });

  it("counts for that hostname only", async () => {
    f.attach("site-web", WWW, { previews_enabled: true });
    f.attach("site-web", "example.com", { previews_enabled: true });
    const both = worker({ hostnames: [WWW, "example.com"], previews: [WWW] });
    const p = await plan([both], []);
    expect(p.diagnostics).toMatchObject([{ level: "error", code: "worker-preview-domain", path: "hostnames[1]" }]);
  });
});

describe("previews in the file, off in Cloudflare", () => {
  it("is a warning that holds nothing, and the live domain is never written", async () => {
    f.attach("site-web", WWW);
    const p = await plan([SITE], [PLAIN]);
    expect(p.diagnostics).toEqual([{ level: "warning", code: "worker-previews-off", file: "workers/site-web.yaml", path: "previews", message: expect.stringContaining(WWW) }]);
    expect(domainOps(p)).toEqual([]);
    expect(p.ops.length).toBeGreaterThan(0);
  });

  it("isn't named as what holds a change that something else holds", async () => {
    f.attach("site-web", WWW);
    f.workers[1]!.routes = [`${WWW}/*`]; // holds the Worker, as a warning: it was on main already
    const both = worker({ hostnames: [WWW, "new.example.com"], previews: [WWW] });
    const p = await plan([both], [SITE]);
    expect(problems(p)).toEqual(expect.arrayContaining(["warning worker-previews-off", "warning worker-hostname-route"]));
    const held = p.diagnostics.find((d) => d.code === "worker-change-held");
    expect(held?.message).toContain("worker-hostname-route");
    expect(held?.message).not.toContain("worker-previews-off");
  });

  it("a new hostname is attached with previews off", async () => {
    const [op] = domainOps(await plan([SITE], []));
    expect(op).toMatchObject({ action: "create", after: { enabled: true, previews_enabled: false } });
  });
});

describe("an Access app that would decide instead of the previews login", () => {
  it.each<[string, () => Partial<AccessApp>]>([
    ["a wildcard under the hostname", () => ({ destinations: [{ type: "public", uri: `*.${WWW}` }] })],
    ["a wildcard over the zone", () => ({ domain: "*.example.com" })],
    ["a partial wildcard", () => ({ domain: `pr-*.${WWW}/x` })],
    ["one preview's name", () => ({ domain: `staging.${WWW}` })],
    ["this Worker's previews", () => ({ destinations: [{ type: "preview_worker", worker_id: f.workers[0]!.id }] })],
    ["all previews", () => ({ destinations: [{ type: "all_preview_workers" }] })],
    ["all Workers", () => ({ destinations: [{ type: "all_workers" }] })],
  ])("refuses previews: %s", async (_what, over) => {
    f.attach("site-web", WWW, { previews_enabled: true });
    f.apps.push(app(over()));
    const open = (p: ModulePlan) => p.diagnostics.filter((d) => d.code === "worker-previews-open");
    const introducing = await plan([SITE], [PLAIN]);
    expect(open(introducing)).toMatchObject([{ level: "error", file: "workers/site-web.yaml", path: "previews" }]);
    expect(open(introducing)[0]!.message).toContain("by hand");
    expect(introducing.ops.filter((o) => o.worker === "site-web")).toEqual([]);
    expect(open(await plan([SITE], [SITE]))).toMatchObject([{ level: "warning" }]);
  });

  it.each<[string, () => Partial<AccessApp>]>([
    ["another site", () => ({ domain: "shop.example.com" })],
    ["a wildcard under another name", () => ({ domain: "*.shop.example.com" })],
    ["another Worker's previews", () => ({ destinations: [{ type: "preview_worker", worker_id: f.workers[1]!.id }] })],
  ])("allows %s", async (_what, over) => {
    f.attach("site-web", WWW, { previews_enabled: true });
    f.apps.push(app(over()));
    expect((await plan([SITE], [PLAIN])).diagnostics).toEqual([]);
  });

  it("the tool's own path logins on the hostname don't count", async () => {
    f.attach("site-web", WWW, { previews_enabled: true });
    const file = { ...SITE, access: [{ pattern: "*", rules: [{ path: "/", who: ["everyone"] }, { path: "/ops", who: ["staff"] }, { path: "/ops/hook", who: ["everyone"] }] }] };
    await settle(file);
    expect(await plan([file], [file])).toMatchObject({ ops: [], diagnostics: [] });
  });
});
