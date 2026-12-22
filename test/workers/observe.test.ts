import { describe, expect, it } from "vitest";
import { observeWorkers, workersInUse } from "../../src/workers/observe.js";
import { ACCOUNT, CF_TOKEN, testAccount, Z_COM, Z_NET } from "../cloudflare/fake.js";
import { ctxFor, desiredWith, FakeWorkers, worker, WORKERS_TOKEN } from "./fake.js";

const one = desiredWith({ workers: [worker()] });
const paths = (f: FakeWorkers) => f.calls.map((c) => c.path.replace(`/client/v4/accounts/${ACCOUNT}`, ""));
const protect = testAccount({ protect_worker_previews: true });

describe("workersInUse", () => {
  it("is true for a Worker file in the head or the base, or with the previews login on", () => {
    expect(workersInUse(desiredWith({ workers: [], base: [] }))).toBe(false);
    expect(workersInUse(one)).toBe(true);
    expect(workersInUse(desiredWith({ workers: [], base: [worker()] }))).toBe(true);
    expect(workersInUse(desiredWith({ workers: [], account: protect }))).toBe(true);
  });
});

describe("observeWorkers", () => {
  it("asks for nothing until a Worker file or the previews login exists", async () => {
    const f = new FakeWorkers();
    const o = await observeWorkers(ctxFor(f), desiredWith({ workers: [] }));
    expect(f.calls).toEqual([]);
    expect(o).toEqual({ zones: [], workers: [], domains: [], apps: [], records: {} });
  });

  it("joins Workers with their routes and reads records only for unattached names", async () => {
    const f = new FakeWorkers();
    f.addWorker("site-web", { routes: ["www.example.com/*"] });
    f.addWorker("other", { devOn: false, previewsOn: true });
    f.attach("site-web", "a.example.com");
    f.dns.push(
      { id: "dns-b", zone_id: Z_COM, name: "b.example.com", type: "CNAME", content: "x.example.net" },
      { id: "dns-c", zone_id: Z_COM, name: "c.example.com", type: "A", content: "192.0.2.1" },
    );
    f.dns.push({ id: "dns-net", zone_id: Z_NET, name: "new.example.net", type: "A", content: "192.0.2.2" });
    f.ownLogin("a.example.com");
    const desired = desiredWith({
      workers: [
        worker({ hostnames: ["a.example.com", "b.example.com"] }),
        worker({ name: "other", hostnames: ["b.example.com", "new.example.net"], frozen: true }),
      ],
    });
    const o = await observeWorkers(ctxFor(f), desired);
    expect(o.workers[0]).toMatchObject({ name: "site-web", devHost: "site-web.team.workers.dev", devOn: true, previewsOn: false, routes: ["www.example.com/*"] });
    expect(o.workers[1]).toMatchObject({ name: "other", devOn: false, previewsOn: true, routes: [] });
    expect(o.zones.map((z) => z.name)).toContain("example.com");
    expect(o.domains).toMatchObject([{ hostname: "a.example.com", service: "site-web", zone_id: Z_COM }]);
    expect(o.apps.map((a) => a.name)).toEqual(["infra-sync: worker a.example.com"]);
    expect(Object.keys(o.records).sort()).toEqual(["b.example.com", "new.example.net"]);
    expect(o.records["b.example.com"]).toMatchObject([{ id: "dns-b" }]);
    expect(o.records["new.example.net"]).toMatchObject([{ id: "dns-net" }]);
    expect(paths(f).filter((p) => p.endsWith("/dns_records"))).toHaveLength(2);
  });

  it("reads every page of Workers", async () => {
    const f = new FakeWorkers();
    for (let i = 0; i < 101; i++) f.addWorker(`w${i}`);
    expect((await observeWorkers(ctxFor(f), one)).workers).toHaveLength(101);
  });

  it.each(["/zones", "/workers/workers", "/workers/scripts", "/workers/domains", "/access/apps", "/dns_records"])("rejects when %s fails", async (path) => {
    const f = new FakeWorkers();
    f.failWhen((c) => c.path.endsWith(path));
    const desired = desiredWith({ workers: [worker({ hostnames: ["b.example.com"] })] });
    await expect(observeWorkers(ctxFor(f), desired)).rejects.toThrow("HTTP 500");
  });

  it("reads Pages projects only in drift, and keeps their failure", async () => {
    const f = new FakeWorkers();
    f.addWorker("site-web");
    for (let i = 0; i < 11; i++) f.pages.push(`pages-${i}`);
    expect((await observeWorkers(ctxFor(f, "check"), one)).pages).toBeUndefined();
    expect(paths(f)).not.toContain("/pages/projects");
    expect((await observeWorkers(ctxFor(f, "drift"), one)).pages).toEqual(f.pages);

    f.failWhen((c) => (c.path.endsWith("/pages/projects") ? { status: 403 } : undefined));
    const o = await observeWorkers(ctxFor(f, "drift"), one);
    expect(o.pages).toEqual({ error: expect.stringContaining("HTTP 403") });
    expect(o.workers).toHaveLength(1);
  });
});

// Nothing writes yet: this pins the fake's domain writes to the live API's behaviour.
describe("FakeWorkers domain writes", () => {
  it("attaches with a DNS record, refuses a taken name without the override, and detaches", async () => {
    const f = new FakeWorkers();
    const url = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/domains`;
    const send = (method: string, path = "", body?: object, token = WORKERS_TOKEN) =>
      f.fetch(url + path, { method, headers: { Authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const put = (service: string, over: object = {}) => send("PUT", "", { hostname: "www.example.com", service, zone_id: Z_COM, enabled: true, previews_enabled: false, ...over });

    await put("site-web");
    await put("site-web");
    expect(f.domains).toHaveLength(1);
    expect(f.dns).toMatchObject([{ name: "www.example.com", type: "AAAA", content: "100::", meta: { origin_worker_id: f.domains[0]!.id } }]);
    const id = f.domains[0]!.id;

    const refused = await put("other");
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ errors: [{ code: 100116 }] });
    await put("other", { override_existing_origin: true });
    expect(f.domains).toMatchObject([{ id, service: "other" }]);
    expect(f.dns).toHaveLength(1);

    await send("DELETE", `/${id}`);
    expect([f.domains, f.dns]).toEqual([[], []]);

    expect((await send("GET", "", undefined, "nope")).status).toBe(403);
    await send("GET", "", undefined, CF_TOKEN);
    expect(f.calls.slice(-3).map((c) => c.token)).toEqual(["workers", undefined, "access"]);
  });
});
