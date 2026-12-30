import { describe, expect, it } from "vitest";
import { isOwnedApp, isOwnedStagingApp, isOwnedWorkerApp } from "../../src/cloudflare/bodies.js";
import type { ModulePlan } from "../../src/core/plan.js";
import { droplet, exampleFixture, FakeCloudflare, planOnly, testAccount, Z_COM } from "./fake.js";

const app = (name: string) => ({ id: `id-${name}`, name, type: "self_hosted", domain: "site.example.com" });

describe("Worker apps", () => {
  it("belong to the workers module, not to the ssh- apps", () => {
    const a = app("infra-sync: worker site.example.com");
    expect(isOwnedWorkerApp(a)).toBe(true);
    expect(isOwnedApp(a)).toBe(false);
    expect(isOwnedApp(app("infra-sync: ssh-app.example.com"))).toBe(true);
  });

  it("never appear in the droplet planner's changes", async () => {
    const f = exampleFixture();
    const before = await planOnly(f);
    // An allow policy and no WARP session: what warpSessionReport notes about hand-made apps.
    const policies = [{ name: "staff", decision: "allow" as const, include: [{ everyone: {} }] }];
    f.apps.push({ ...app("infra-sync: worker site.example.com"), policies }, {
      id: "previews", name: "infra-sync: worker previews", type: "self_hosted", destinations: [{ type: "all_preview_workers" }], policies,
    });
    expect(await planOnly(f)).toEqual(before); // ops, unchanged and diagnostics
  });

  it("of staging addresses are not the droplet planner's either: it would delete them as ssh- apps no droplet has", async () => {
    const a = { ...app("infra-sync: staging staging.example.com"), destinations: [{ type: "public", uri: "staging.example.com" }, { type: "public", uri: "*.staging.example.com" }] };
    expect(isOwnedStagingApp(a)).toBe(true);
    expect(isOwnedWorkerApp(a)).toBe(false);
    expect(isOwnedApp(a)).toBe(false);
    const f = exampleFixture();
    const before = await planOnly(f);
    f.apps.push({ ...a, domain: "staging.example.com", policies: [{ name: "edited", decision: "allow" as const, include: [{ everyone: {} }] }] });
    expect(await planOnly(f)).toEqual(before);
  });

  it("keep their hostname: a droplet with a site can't introduce it", async () => {
    const host = "click.example.com";
    const f = exampleFixture();
    f.droplets[1] = droplet(2, host, "nyc1", "10.0.0.3", ["env-prod", "web-staff"]);
    f.apps.push({ ...app(`infra-sync: worker ${host}`), domain: host });
    const p = await planOnly(f, testAccount(), { introduced: [host] });
    expect(p.diagnostics.filter((d) => d.code === "hostname-taken")).toEqual([
      expect.objectContaining({ level: "error", droplet: host, message: expect.stringContaining(`"infra-sync: worker ${host}"`) }),
    ]);
  });

  const host = "shop.example.com";
  const login = (domain: string) => ({ ...app(`infra-sync: worker ${domain}`), domain });
  const record = { id: "dns-worker", name: host, type: "AAAA", content: "100::", proxied: true, comment: null, meta: { origin_worker_id: "domain-1" } };

  it.each<[string, (f: FakeCloudflare) => void]>([
    ["a custom domain's record holds", (f) => f.dns[Z_COM]!.push(record)],
    ["a login covers", (f) => f.apps.push(login(host))],
    ["a login covers a path of", (f) => f.apps.push(login(`${host}/ops`))],
  ])("%s a hostname: the droplet opens nothing on it, introduced or not, until that is gone", async (_what, hold) => {
    const f = new FakeCloudflare();
    f.droplets.push(droplet(41, host, "nyc1", "10.0.0.41", ["env-prod"]));
    f.web[host] = { hostnames: ["brand.example.net"], access: { "/": ["everyone"], "/hooks": ["everyone"], "/admin": ["staff"], "/healthcheck/": ["everyone"] } };
    const ofHost = (p: ModulePlan) => p.ops.filter((o) => ["access-app", "tunnel-ingress", "dns-record"].includes(o.kind) && o.key.includes(host) && !o.key.includes("-shop"));
    hold(f);
    const p = await planOnly(f);
    expect(ofHost(p)).toEqual([]);
    expect(p.diagnostics.filter((d) => d.code === "cloudflare-conflict")).toEqual([expect.objectContaining({ level: "warning", droplet: host, message: expect.stringContaining("Worker") })]);
    // Its other hostname carries on.
    expect(p.ops.some((o) => o.kind === "dns-record" && o.key.includes("brand.example.net"))).toBe(true);

    f.dns[Z_COM] = [];
    f.apps = [];
    expect(ofHost(await planOnly(f)).map((o) => o.kind)).toEqual(expect.arrayContaining(["access-app", "tunnel-ingress", "dns-record"]));
  });
});
