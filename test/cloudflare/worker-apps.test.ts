import { describe, expect, it } from "vitest";
import { isOwnedApp, isOwnedWorkerApp } from "../../src/cloudflare/bodies.js";
import { droplet, exampleFixture, planOnly, testAccount } from "./fake.js";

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
});
