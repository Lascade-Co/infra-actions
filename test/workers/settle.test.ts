// Which of www and bare monitoring counts for a site: never one that something else serves.
import { beforeEach, describe, expect, it } from "vitest";
import type { WorkerFile } from "../../src/core/model.js";
import type { RunMode } from "../../src/core/plan.js";
import { createWorkersProvider } from "../../src/workers/index.js";
import type { MonitoringProfile } from "../../src/monitoring/types.js";
import { Z_COM } from "../cloudflare/fake.js";
import { ctxFor, desiredWith, FakeWorkers, worker } from "./fake.js";

const WWW = "www.example.com", BARE = "example.com";
const profile = { name: "site", checks: { http_unavailable: { enabled: true, severity: "critical", duration_minutes: 2 } }, diagnostics: {}, incident: { recovery_minutes: 30 } } as MonitoringProfile;
const site = (over: Partial<WorkerFile> = {}) => worker({ hostname: WWW, monitoring: "site", ...over });

let f: FakeWorkers;
beforeEach(() => {
  f = new FakeWorkers();
  f.addWorker("site-web");
  f.addWorker("other");
});

const settle = async (file: WorkerFile, base?: WorkerFile, mode: RunMode = "check") => {
  const desired = desiredWith({ workers: [file], ...(base ? { base: [base] } : {}), monitoringProfiles: { site: profile } });
  const p = createWorkersProvider(ctxFor(f, mode));
  const settled = await p.settle!(desired);
  return { desired, settled, p, hosts: settled.workers[0]!.monitoring!.hosts };
};
const record = (type: string, proxied = true) => f.addDns({ id: "r", zone_id: Z_COM, name: BARE, type, content: "x.example.net", proxied });

describe("the second name of a monitored site", () => {
  it.each(["check", "apply", "drift"] as const)("counts while it is attached to this Worker (%s)", async (mode) => {
    f.attach("site-web", WWW);
    f.attach("site-web", BARE);
    expect((await settle(site({ proxies: ["config.example.net"] }), undefined, mode)).hosts).toEqual([WWW, BARE, "config.example.net"]);
  });

  it("counts as soon as this plan attaches it, and keeps counting for a file that listed both", async () => {
    expect((await settle(site(), site())).hosts).toEqual([WWW, BARE]);
    f.attach("site-web", WWW);
    f.attach("site-web", BARE);
    expect((await settle(site(), site({ hostname: undefined, hostnames: [WWW, BARE] }))).hosts).toEqual([WWW, BARE]);
  });

  it.each<[string, () => void]>([
    ["a record, such as a redirect's", () => record("A")],
    ["another Worker", () => f.attach("other", BARE)],
    ["a route", () => (f.workers[1]!.routes = [`${BARE}/*`])],
    ["a hand-made app", () => f.apps.push({ id: "hand", name: "by hand", type: "self_hosted", domain: BARE, policies: [] })],
    ["a domain switched off by hand", () => f.attach("site-web", BARE, { enabled: false })],
  ])("never counts while it is held by %s", async (_, arrange) => {
    f.attach("site-web", WWW);
    arrange();
    const { settled, hosts } = await settle(site(), site());
    expect(hosts).toEqual([WWW]);
    expect(settled.workers[0]!.monitoring).not.toHaveProperty("impliedHost");
  });

  it("doesn't count when it would be attached but for a held or a frozen Worker", async () => {
    f.addDns({ id: "r", zone_id: Z_COM, name: WWW, type: "A", content: "192.0.2.1" });
    expect((await settle(site(), site())).hosts).toEqual([WWW]);
    f.dns[Z_COM] = [];
    expect((await settle(site({ frozen: true }), site({ frozen: true }))).hosts).toEqual([WWW]);
  });

  it("is read once: the plan right after uses the same picture", async () => {
    const { settled, p } = await settle(site());
    const reads = f.calls.length;
    await p.observe(settled);
    expect(f.calls).toHaveLength(reads);
    await p.observe(settled);
    expect(f.calls.length).toBeGreaterThan(reads);
  });

  it.each([
    ["the old hostnames", site({ hostname: undefined, hostnames: [WWW] })],
    ["a name with no second one", site({ hostname: "app.example.com" })],
    ["no monitoring", site({ monitoring: undefined })],
  ])("asks nothing for a file with %s", async (_, file) => {
    const desired = desiredWith({ workers: [file], monitoringProfiles: { site: profile } });
    expect(await createWorkersProvider(ctxFor(f)).settle!(desired)).toBe(desired);
    expect(f.calls).toEqual([]);
  });
});
