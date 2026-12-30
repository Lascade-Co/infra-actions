// People reach the logins of cloudflare.warp_zones over WARP: the addresses on the include list, and
// CORS preflights past their logins. Everything here is fake.

import { describe, expect, it } from "vitest";
import { checkConfig } from "../../src/checks/index.js";
import { planLoginWarp } from "../../src/cloudflare/login-warp.js";
import type { CloudflareObserved } from "../../src/cloudflare/types.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import { exampleWith } from "../helpers.js";
import { desiredWith, worker } from "../workers/fake.js";
import { changes, droplet, FakeCloudflare, opKeys, planOnly, run, testAccount, Z_COM } from "./fake.js";

const SITE = "staging-shop.example.com", BRAND = "staging-shop.example.net", OTHER = "staging-shop.example.org";
const LOGIN = "infra-sync: login";
const zones = (...warp_zones: string[]) => testAccount({ warp_zones });

function site(access: Record<string, string[]>, hostnames = [BRAND]): FakeCloudflare {
  const f = new FakeCloudflare();
  f.droplets = [droplet(41, SITE, "blr1", "10.0.0.41", ["env-staging"])];
  f.web[SITE] = { hostnames, access };
  return f;
}
const STAFF = { "/": ["staff", "token:etl"] };
const app = (f: FakeCloudflare, domain: string) => f.apps.find((a) => a.domain === domain)!;
const ours = (f: FakeCloudflare) => f.include.filter((e) => e.description === LOGIN).map((e) => e.host);
const warpOps = (p: Awaited<ReturnType<typeof planOnly>>) => opKeys(p).filter((k) => k.includes("warp-include"));
const reads = (f: FakeCloudflare) => f.calls.filter((c) => c.path.includes("/devices/"));

describe("without cloudflare.warp_zones", () => {
  it("nothing changes: no request, no entry, no setting on a login, also not on one set by hand", async () => {
    const f = site(STAFF);
    await run(f);
    expect(app(f, BRAND)).not.toHaveProperty("options_preflight_bypass");
    app(f, BRAND).options_preflight_bypass = true;
    expect(changes(await planOnly(f))).toEqual([]);
    expect(reads(f)).toEqual([]);
  });
});

describe("cloudflare.warp_zones", () => {
  it("puts an address with a login on the list, lets preflights through its login, and leaves other zones alone", async () => {
    const f = site(STAFF, [BRAND, OTHER]);
    const before = structuredClone(f.include);
    const r = await run(f, { account: zones("example.net") });
    expect(r.result.failed).toEqual([]);
    expect(f.include).toEqual([...before, { host: BRAND, description: LOGIN }]);
    expect(app(f, BRAND).options_preflight_bypass).toBe(true);
    expect(app(f, SITE).options_preflight_bypass).toBe(false);
    expect(changes(await planOnly(f, zones("example.net")))).toEqual([]);
  });

  it("adds no entry for a name that one covers, whoever wrote it", async () => {
    const f = site(STAFF, [OTHER]);
    await run(f, { account: zones("example.org") });
    expect(ours(f)).toEqual([]);
    expect(app(f, OTHER).options_preflight_bypass).toBe(true);
    f.include = [{ host: BRAND, description: "by hand" }];
    f.web[SITE]!.hostnames = [BRAND];
    expect(warpOps(await planOnly(f, zones("example.net")))).toEqual([]);
  });

  it("only a person's login gets the preflight; an open address gets neither", async () => {
    const f = site({ "/": ["staff"], "/hooks": ["token:etl"], "/open": ["everyone"], "/admin": ["admins"] });
    await run(f, { account: zones("example.net") });
    expect(["", "/hooks", "/open", "/admin"].map((p) => app(f, BRAND + p).options_preflight_bypass)).toEqual([true, false, false, true]);
    const open = site({ "/": ["everyone"], "/admin": ["staff"] });
    const r = await run(open, { account: zones("example.com", "example.net") });
    expect(warpOps(r.plan)).toEqual([]);
    expect(app(open, `${SITE}/admin`).options_preflight_bypass).toBe(false);
  });

  it("takes both back when the zone leaves the list, and when the address goes", async () => {
    const f = site(STAFF);
    const before = structuredClone(f.include);
    await run(f, { account: zones("example.net") });
    const undone = await run(f, { account: zones() });
    expect(undone.result.failed).toEqual([]);
    expect(f.include).toEqual(before);
    expect(app(f, BRAND).options_preflight_bypass).toBe(false);

    await run(f, { account: zones("example.net") });
    f.web[SITE]!.hostnames = [];
    await run(f, { account: zones("example.net") });
    expect(f.include).toEqual(before);
  });

  it("keeps every entry it didn't make, one added after the plan and those of staging too, in place", async () => {
    const f = site(STAFF);
    await run(f, { account: zones("example.net") });
    const staging = { host: "staging.example.net", description: "infra-sync: staging" }, hand = { host: "x.example.net", description: "mine" };
    f.include.splice(1, 0, staging);
    f.web[SITE]!.hostnames = [];
    let first = true;
    f.failWhen((c) => {
      // Between the plan's read and the write's own.
      if (first && c.method === "DELETE") { first = false; f.include.unshift(hand); }
      return undefined;
    });
    await run(f, { account: zones("example.net") });
    expect(f.include).toEqual([hand, { address: "10.0.0.0/8", description: "private" }, staging, { host: "*.example.org" }]);
    const writes = f.calls.map((c, i) => [c, i] as const).filter(([c]) => c.method === "PUT" && c.path.endsWith("/include"));
    for (const [, i] of writes) expect(f.calls[i - 1]).toMatchObject({ method: "GET", path: f.calls[i]!.path });
  });

  it("the entry is there before the login changes", async () => {
    const f = site(STAFF);
    await run(f);
    f.calls.length = 0;
    await run(f, { account: zones("example.net") });
    const writes = f.writes().map((c) => c.path.split("/").slice(-2)[0]);
    expect(writes).toEqual(["policy", "apps"]);
  });

  it("a frozen droplet's entry is only shown", async () => {
    const f = site(STAFF);
    f.frozen.add(SITE);
    const r = await run(f, { account: zones("example.net") });
    expect(warpOps(r.plan)).toEqual([`report warp-include ${BRAND}`]);
    expect(ours(f)).toEqual([]);
  });

  it("never empties the list: that is reported", async () => {
    const f = site(STAFF);
    await run(f, { account: zones("example.net") });
    f.include = f.include.filter((e) => e.description === LOGIN);
    const r = await run(f, { account: zones() });
    expect(warpOps(r.plan)).toEqual([`report warp-include ${BRAND}`]);
    expect(r.plan.diagnostics.map((d) => d.code)).toContain("web-login-warp-last");
    expect(ours(f)).toEqual([BRAND]);
  });

  it("a list that can't be read holds only the entries", async () => {
    const f = site(STAFF);
    f.failWhen((c) => (c.path.endsWith("/include") ? { status: 403 } : undefined));
    const r = await run(f, { account: zones("example.net") });
    expect(r.errors).toEqual([]);
    expect(r.plan.diagnostics.map((d) => d.code)).toContain("web-login-warp-unread");
    expect(warpOps(r.plan)).toEqual([]);
    expect(app(f, SITE)).toBeTruthy();
  });

  it("keeps the entry of a site that can't be managed right now", async () => {
    const f = site(STAFF);
    await run(f, { account: zones("example.net") });
    f.apps.push({ id: "hand", name: "by hand", type: "self_hosted", domain: BRAND, policies: [] });
    expect(warpOps(await planOnly(f, zones("example.net")))).toEqual([]);
  });
});

describe("an entry stays while a login on its address still asks for a WARP device", () => {
  const PAGELESS = testAccount({ login_zones: ["example.com", "example.org"] }), BACK = testAccount({ warp_zones: [], login_zones: ["example.com", "example.net", "example.org"] });
  const pageless = async (more: string[] = []) => {
    const f = site({ "/": ["staff"] }, [BRAND, ...more]);
    f.apps.push({ id: "enrol", name: "Warp Login App", type: "warp", policies: [{ name: "who", decision: "allow", include: [{ email_domain: { domain: "example.com" } }] }] });
    await run(f, { account: PAGELESS });
    expect(ours(f)).toContain(BRAND);
    return f;
  };

  it("when the login's update fails; the next run finishes both", async () => {
    const f = await pageless();
    let broken = true;
    f.failWhen((c) => (broken && c.method === "PUT" && c.path.includes("/access/apps/") && c.body.domain === BRAND ? { status: 500 } : undefined));
    const r = await run(f, { account: BACK });
    expect(app(f, BRAND).service_auth_401_redirect).toBe(true);
    expect(ours(f)).toEqual([BRAND]);
    expect(r.result.skipped).toMatchObject([{ op: { kind: "warp-include", key: BRAND }, reason: expect.stringContaining("still asks for a device on WARP") }]);
    broken = false;
    await run(f, { account: BACK });
    expect(app(f, BRAND).service_auth_401_redirect).toBe(false);
    expect(ours(f)).toEqual([]);
  });

  it("when its site is held: the plan doesn't take it, and does once the site is free", async () => {
    const f = await pageless();
    f.apps.push({ id: "hand", name: "by hand", type: "self_hosted", domain: BRAND, policies: [] });
    const r = await run(f, { account: BACK });
    expect(warpOps(r.plan)).toEqual([]);
    expect(ours(f)).toEqual([BRAND]);
    f.apps.splice(f.apps.findIndex((a) => a.id === "hand"), 1);
    await run(f, { account: BACK });
    expect(ours(f)).toEqual([]);
  });

  it("the login changes before the entry goes, and the logins are read again right before", async () => {
    const f = await pageless();
    f.calls.length = 0;
    const r = await run(f, { account: BACK });
    expect(r.result.failed).toEqual([]);
    const at = (method: string, end: string) => f.calls.findLastIndex((c) => c.method === method && c.path.includes(end));
    const taken = at("PUT", "/policy/include"), login = at("PUT", "/access/apps/"), read = at("GET", "/access/apps");
    expect(login).toBeGreaterThan(-1);
    expect(login < read && read < taken).toBe(true);
  });

  it("a run's entries come and go in one write each", async () => {
    const f = site(STAFF, [BRAND, "staging-two.example.net"]);
    const puts = () => f.calls.filter((c) => c.method === "PUT" && c.path.endsWith("/include")).length;
    await run(f, { account: zones("example.net") });
    expect([puts(), ours(f)]).toEqual([1, ["staging-shop.example.net", "staging-two.example.net"]]);
    const r = await run(f, { account: zones() });
    expect([puts(), ours(f), r.result.failed]).toEqual([2, [], []]);
  });

  it("an entry that covers the address by the time of the write is enough", async () => {
    const f = site(STAFF);
    let reads = 0;
    f.failWhen((c) => {
      if (c.method === "GET" && c.path.endsWith("/include") && ++reads === 2) f.include.push({ host: "*.example.net", description: "by hand" });
      return undefined;
    });
    await run(f, { account: zones("example.net") });
    expect(ours(f)).toEqual([]);
  });
});

describe("a Worker's address", () => {
  const account = zones("example.com", "example.net");
  const observed = (over: Partial<CloudflareObserved> = {}): CloudflareObserved => ({ zones: [], targets: [], apps: [], tunnels: {}, dns: {}, waf: {}, gateway: [], devices: { include: [{ host: "*.example.org" }] }, ...over });
  const staff = [{ pattern: "*", rules: [{ path: "/", who: ["staff"] }] }];
  const plan = (o: CloudflareObserved, workers = [worker({ hostname: "www.example.com", access: staff })], base = workers) =>
    planLoginWarp(desiredWith({ workers, base, account }), o, [], { add: 1, remove: 2 }).ops.map((x) => `${x.action} ${x.key} ${x.worker}`);

  it("gets an entry too; the name its hostname only implies once the Worker has it", () => {
    expect(plan(observed())).toEqual(["create www.example.com site-web"]);
    const record = { id: "r", name: "example.com", type: "AAAA", content: "100::", meta: { origin_worker_id: "d" } };
    expect(plan(observed({ dns: { [Z_COM]: [record] } }))).toEqual(["create example.com site-web", "create www.example.com site-web"]);
    // Free, or with nothing but a placeholder: this run attaches it. Not when something else answers there, by itself or by a wildcard.
    const both = ["create example.com site-web", "create www.example.com site-web"], main = ["create www.example.com site-web"];
    const second = (...records: Array<Record<string, unknown>>) => plan(observed({ zones: [{ id: Z_COM, name: "example.com" }], dns: { [Z_COM]: records.map((r, i) => ({ id: `${i}`, name: "example.com", type: "A", content: "192.0.2.9", proxied: true, ...r })) } }));
    expect(second()).toEqual(both);
    expect(second({})).toEqual(both);
    expect(second({ content: "198.51.100.4" })).toEqual(main);
    expect(plan(observed(), [worker({ hostname: "www.example.com" })])).toEqual([]);
  });

  it("keeps its entry until its own login, changed later in the run, has its page back", () => {
    const include = [{ host: "*.example.org" }, { host: "www.example.com", description: LOGIN }];
    const login = { id: "a", name: "infra-sync: worker www.example.com", type: "self_hosted", domain: "www.example.com", policies: [{ name: "d", decision: "non_identity" as const, include: [{ device_posture: { integration_uid: "x" } }] }] };
    expect(plan(observed({ devices: { include }, apps: [login] }), [])).toEqual([]);
    expect(plan(observed({ devices: { include }, apps: [{ ...login, policies: [] }] }), [])).toEqual(["delete www.example.com undefined"]);
  });

  it("goes with it, under the Worker's name, so that a frozen one stays", () => {
    const mine = observed({ devices: { include: [{ host: "*.example.org" }, { host: "www.example.com", description: LOGIN }] } });
    expect(plan(mine, [], [worker({ hostname: "www.example.com", access: staff, frozen: true })])).toEqual(["delete www.example.com site-web"]);
  });
});

describe("the setting", () => {
  it("names zones of the account", async () => {
    const files = await exampleWith({});
    const load = (line: string) => loadInfraFiles({ ...files, "account.yaml": files["account.yaml"]!.replace("  zones:", `  ${line}\n  zones:`) });
    const { config } = load("warp_zones: [example.net, brand.example.org]");
    expect(checkConfig(config!).filter((d) => d.level === "error")).toMatchObject([{ code: "login-zone-unknown", path: "cloudflare.warp_zones[1]", message: expect.stringContaining("brand.example.org") }]);
    expect(load("warp_zones: []").config!.account.cloudflare.warp_zones).toEqual([]);
    expect(loadInfraFiles(files).config!.account.cloudflare).not.toHaveProperty("warp_zones");
  });
});
