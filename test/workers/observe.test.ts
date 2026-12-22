import { describe, expect, it } from "vitest";
import type { RunContext } from "../../src/core/plan.js";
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
    f.addDns(
      { id: "dns-b", zone_id: Z_COM, name: "b.example.com", type: "CNAME", content: "x.example.net" },
      { id: "dns-c", zone_id: Z_COM, name: "c.example.com", type: "A", content: "192.0.2.1" },
    );
    f.addDns({ id: "dns-net", zone_id: Z_NET, name: "new.example.net", type: "A", content: "192.0.2.2" });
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

  const unattached = () => desiredWith({ workers: [worker({ hostnames: ["b.example.com"] })] });
  /** The fake's answers, except `body` for requests of `path` (and `page`, when given). */
  const answering = (f: FakeWorkers, path: string, body: string, page?: number): RunContext => ({
    ...ctxFor(f, "drift"),
    fetch: async (input, init) => {
      const u = new URL(input);
      if (u.pathname.endsWith(path) && (page === undefined || u.searchParams.get("page") === String(page))) return new Response(body, { status: 200 });
      return f.fetch(input, init);
    },
  });
  const BAD = { "an empty body": "", "an empty object": "{}", "result: null": '{"success":true,"result":null}' };
  const READS = ["/zones", "/workers/workers", "/workers/scripts", "/workers/domains", "/access/apps", "/dns_records"];

  it.each(READS.flatMap((path) => Object.entries(BAD).map(([what, body]) => ({ path, what, body }))))("rejects $what from $path", async ({ path, body }) => {
    await expect(observeWorkers(answering(new FakeWorkers(), path, body), unattached())).rejects.toThrow("refusing a partial read");
  });

  it.each(Object.entries(BAD))("keeps %s from Pages as an error, not an empty list", async (_, body) => {
    const o = await observeWorkers(answering(new FakeWorkers(), "/pages/projects", body), one);
    expect(o.pages).toEqual({ error: expect.stringContaining("refusing a partial read") });
  });

  it.each([
    ["no result", '{"success":true,"result":null}'],
    ["an empty result short of total_count", '{"success":true,"result":[],"result_info":{"total_count":101}}'],
  ])("rejects a second page of Workers with %s", async (_, body) => {
    const f = new FakeWorkers();
    for (let i = 0; i < 101; i++) f.addWorker(`w${i}`);
    await expect(observeWorkers(answering(f, "/workers/workers", body, 2), one)).rejects.toThrow("refusing a partial read");
  });

  it.each(["/workers/scripts", "/workers/domains", "/dns_records"])("rejects fewer items than total_count from %s", async (path) => {
    const body = '{"success":true,"result":[],"result_info":{"total_count":1}}';
    await expect(observeWorkers(answering(new FakeWorkers(), path, body), unattached())).rejects.toThrow("0 of 1 read");
  });

  it("rejects zero zones", async () => {
    const f = new FakeWorkers();
    f.zones = [];
    await expect(observeWorkers(ctxFor(f), one)).rejects.toThrow("zero zones");
  });

  it("rejects when a wanted hostname's zone isn't returned", async () => {
    const f = new FakeWorkers();
    f.zones = f.zones.filter((z) => z.name !== "example.com");
    await expect(observeWorkers(ctxFor(f), unattached())).rejects.toThrow("no zone example.com");
  });

  it("passes on a Worker with no workers.dev url without one", async () => {
    const body = '{"success":true,"result":[{"id":"worker-1","name":"no-url","subdomain":{"enabled":false,"previews_enabled":false}},{"id":"worker-2","name":"bare"}]}';
    const o = await observeWorkers(answering(new FakeWorkers(), "/workers/workers", body), one);
    expect(o.workers).toEqual(["no-url", "bare"].map((name, i) => ({ id: `worker-${i + 1}`, name, devOn: false, previewsOn: false, routes: [] })));
  });

  it("reads the records of unattached hostnames that have a login, and fails with that read", async () => {
    const f = new FakeWorkers();
    f.addWorker("site-web");
    f.attach("site-web", "a.example.com");
    for (const place of ["a.example.com", "old.example.com", "old.example.com/ops", "site-web.team.workers.dev", "x.elsewhere.test"]) f.ownLogin(place);
    f.apps.push({ id: "hand", name: "by hand", type: "self_hosted", domain: "hand.example.com" });
    f.addDns({ id: "dns-old", zone_id: Z_COM, name: "old.example.com", type: "A", content: "192.0.2.1" });
    const o = await observeWorkers(ctxFor(f), one);
    expect(o.records).toMatchObject({ "old.example.com": [{ id: "dns-old" }] });
    expect(Object.keys(o.records)).toEqual(["old.example.com"]);
    f.failWhen((c) => c.path.endsWith("/dns_records"));
    await expect(observeWorkers(ctxFor(f), one)).rejects.toThrow("HTTP 500");
  });

  it("looks up wildcards only for a hostname that loses its file, up to the first that exists", async () => {
    const f = new FakeWorkers();
    f.addWorker("site-web");
    for (const h of ["a.b.example.com", "listed.example.com", "stays.example.com"]) f.ownLogin(h);
    f.attach("site-web", "a.b.example.com");
    f.attach("site-web", "stays.example.com"); // no file of the base listed it, so nothing detaches it
    const names: string[] = [];
    const ctx: RunContext = {
      ...ctxFor(f),
      fetch: async (input, init) => {
        const name = new URL(input).searchParams.get("name.exact");
        if (name) names.push(name);
        return f.fetch(input, init);
      },
    };
    const desired = desiredWith({ workers: [worker({ hostnames: ["listed.example.com"] })], base: [worker({ hostnames: ["a.b.example.com", "listed.example.com"] })] });
    await observeWorkers(ctx, desired);
    expect(names.sort()).toEqual(["*.b.example.com", "*.example.com", "a.b.example.com", "listed.example.com"]);

    f.addDns({ id: "dns-wild", zone_id: Z_COM, name: "*.b.example.com", type: "A", content: "192.0.2.1" });
    names.length = 0;
    const o = await observeWorkers(ctx, desired);
    expect(names.sort()).toEqual(["*.b.example.com", "a.b.example.com", "listed.example.com"]);
    expect(o.records["*.b.example.com"]).toMatchObject([{ id: "dns-wild" }]);
    f.failWhen((c) => c.path.endsWith("/dns_records"));
    await expect(observeWorkers(ctx, desired)).rejects.toThrow("HTTP 500");
  });

  it("passes a preview-only domain through and looks up no record for it", async () => {
    const f = new FakeWorkers();
    const d = f.attach("site-web", "b.example.com", { enabled: false, previews_enabled: true });
    const o = await observeWorkers(ctxFor(f), unattached());
    expect(o.domains).toMatchObject([d]);
    expect(o.records).toEqual({});
    expect(paths(f).filter((p) => p.endsWith("/dns_records"))).toEqual([]);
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

describe("FakeWorkers domain PUT", () => {
  const good = { hostname: "www.example.com", service: "site-web", zone_id: Z_COM, enabled: true, previews_enabled: false };
  const cname = { id: "dns-1", zone_id: Z_COM, name: "www.example.com", type: "CNAME", content: "x.example.net" };

  it.each([
    ["no hostname", { hostname: undefined }, [], 400],
    ["no service", { service: undefined }, [], 400],
    ["no zone_id", { zone_id: undefined }, [], 400],
    ["another zone's id", { zone_id: Z_NET }, [], 400],
    ["a Worker that doesn't exist", { service: "nope" }, [], 404],
    ["a name a CNAME holds", {}, [cname], 409],
  ])("refuses %s", async (_, over, dns, status) => {
    const f = new FakeWorkers();
    f.addWorker("site-web");
    f.addDns(...dns);
    const res = await f.fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/domains`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${WORKERS_TOKEN}` },
      body: JSON.stringify({ ...good, ...over }),
    });
    expect(res.status).toBe(status);
    expect(f.domains).toEqual([]);
  });
});

// Nothing writes yet: this pins the fake's domain writes to the live API's behaviour.
describe("FakeWorkers domain writes", () => {
  it("attaches with a DNS record, refuses a taken name without the override, and detaches", async () => {
    const f = new FakeWorkers();
    f.addWorker("site-web");
    f.addWorker("other");
    const url = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/domains`;
    const send = (method: string, path = "", body?: object, token = WORKERS_TOKEN) =>
      f.fetch(url + path, { method, headers: { Authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const put = (service: string, over: object = {}) => send("PUT", "", { hostname: "www.example.com", service, zone_id: Z_COM, enabled: true, previews_enabled: false, ...over });

    await put("site-web");
    await put("site-web");
    expect(f.domains).toHaveLength(1);
    expect(f.allDns()).toMatchObject([{ name: "www.example.com", type: "AAAA", content: "100::", meta: { origin_worker_id: f.domains[0]!.id } }]);
    const id = f.domains[0]!.id;

    const refused = await put("other");
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ errors: [{ code: 100116 }] });
    await put("other", { override_existing_origin: true });
    expect(f.domains).toMatchObject([{ id, service: "other" }]);
    expect(f.allDns()).toHaveLength(1);

    await send("DELETE", `/${id}`);
    expect([f.domains, f.allDns()]).toEqual([[], []]);

    expect((await send("GET", "", undefined, "nope")).status).toBe(403);
    await send("GET", "", undefined, CF_TOKEN);
    expect(f.calls.slice(-3).map((c) => c.token)).toEqual(["workers", undefined, "access"]);
  });
});
