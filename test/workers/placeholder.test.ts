// The other of www and bare when its only record is a placeholder: a proxied record to an address that
// never answers. The attach takes its place; any other record stays.
import { beforeEach, describe, expect, it } from "vitest";
import type { DnsRecord } from "../../src/cloudflare/types.js";
import type { WorkerFile } from "../../src/core/model.js";
import { type ApplyResult, isChange } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import { createWorkersProvider } from "../../src/workers/index.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import { freezeOps } from "../../src/engine.js";
import { CF_TOKEN, Z_COM, Z_NET } from "../cloudflare/fake.js";
import { exampleFiles } from "../helpers.js";
import { ctxFor, desiredWith, FakeWorkers, worker, WORKERS_TOKEN } from "./fake.js";

const WWW = "www.example.com", BARE = "example.com";
const SITE = worker({ hostname: WWW }), OLD = worker({ hostnames: [WWW] });

let f: FakeWorkers;
beforeEach(() => {
  f = new FakeWorkers();
  f.addWorker("site-web");
  f.attach("site-web", WWW);
});

const record = (over: Partial<DnsRecord> = {}): DnsRecord => {
  const r = { id: "hand", zone_id: Z_COM, name: BARE, type: "A", content: "192.0.2.1", proxied: true, ttl: 1, comment: "for the redirect", tags: ["team:web"], ...over };
  f.addDns(r);
  return r;
};
const setup = async (mode: "check" | "apply" | "drift", head: WorkerFile, base: WorkerFile) => {
  const desired = desiredWith({ workers: [head], base: [base] });
  const p = createWorkersProvider({ ...ctxFor(f, mode), secrets: new Secrets({ CF_API_TOKEN: CF_TOKEN, CF_WORKERS_TOKEN: WORKERS_TOKEN }) });
  const observed = await p.observe(desired);
  return { p, observed, plan: p.diff(desired, observed) };
};
/** Applies only what concerns the bare name. */
const apply = async (between: () => void = () => {}): Promise<ApplyResult> => {
  const { p, observed, plan } = await setup("apply", SITE, OLD);
  between();
  f.calls = [];
  return p.apply(plan.ops.filter((o) => isChange(o) && o.key === BARE), observed);
};
const bare = () => f.allDns().filter((r) => r.name === BARE && r.type !== "TXT");
const domain = () => f.domains.find((d) => d.hostname === BARE);
const calls = () => f.writes().map((c) => `${c.method} ${c.path.includes("dns_records") ? "record" : "domain"} ${c.token}`);

describe("a second name with only a placeholder record", () => {
  it.each<[string, Partial<DnsRecord>]>([["192.0.2.1", {}], ["192.0.2.0", { content: "192.0.2.0" }], ["100::", { type: "AAAA", content: "100::" }]])("%s: the plan attaches it, and says what to make sure of", async (_, over) => {
    record(over);
    const { plan } = await setup("check", SITE, OLD);
    const op = plan.ops.find((o) => o.key === BARE)!;
    expect(op).toMatchObject({ action: "create", kind: "worker-domain", after: { hostname: BARE, service: "site-web" } });
    expect(op.reason).toContain("Make sure the site redirects this name");
    expect(op.reason).toContain("placeholder record");
    expect(op.reason).toContain("Check the zone's rules for this name");
    expect(op.reason).not.toMatch(/redirect rule/);
    expect(plan.diagnostics).toEqual([]);
    expect((await setup("drift", SITE, OLD)).plan.diagnostics.map((d) => d.code)).not.toContain("worker-sibling-elsewhere");
  });

  it.each<[string, Array<Partial<DnsRecord>>]>([
    ["a placeholder that isn't proxied", [{ proxied: false }]],
    ["a real address", [{ content: "198.51.100.1" }]],
    ["a near miss", [{ content: "192.0.20.1" }]],
    ["a CNAME", [{ type: "CNAME", content: "x.example.net" }]],
    ["a placeholder and another record", [{}, { id: "two", content: "198.51.100.1" }]],
    ["two placeholders", [{}, { id: "two", type: "AAAA", content: "100::" }]],
  ])("%s stays untouched", async (_, records) => {
    records.forEach(record);
    const { plan } = await setup("drift", SITE, OLD);
    expect(plan.ops.filter((o) => o.key === BARE)).toEqual([]);
    expect(plan.diagnostics.map((d) => d.code)).toContain("worker-sibling-elsewhere");
  });

  it("a wildcard's placeholder is not this name's own", async () => {
    f.domains = [];
    f.dns[Z_COM] = [];
    record({ name: "*.example.com" });
    const { plan } = await setup("check", worker({ hostname: BARE }), worker({ hostnames: [BARE] }));
    expect(plan.ops.filter((o) => o.key === WWW)).toEqual([]);
  });

  it("a name the file lists itself is still taken by one", async () => {
    record();
    const { plan } = await setup("check", worker({ hostnames: [WWW, BARE] }), OLD);
    expect(plan.diagnostics.map((d) => `${d.level} ${d.code}`)).toEqual(["error hostname-taken"]);
  });

  const puts = () => f.writes().filter((c) => c.method === "PUT").map((c) => c.body);
  const PUT = "PUT domain workers", DELETE = "DELETE record access", POST = "POST record access";
  const noted = (r: ApplyResult) => (r.diagnostics ?? []).map((d) => `${d.level} ${d.code}`);

  it("one request when Cloudflare replaces the record itself: the name is never without one", async () => {
    record();
    f.addDns({ id: "txt", zone_id: Z_COM, name: BARE, type: "TXT", content: "v=spf1" });
    f.overrideRecord = "replaces";
    const result = await apply();
    expect(result.failed).toEqual([]);
    expect(noted(result)).toEqual([]);
    expect(calls()).toEqual([PUT]);
    expect(puts()[0]).toMatchObject({ hostname: BARE, service: "site-web", override_existing_dns_record: true });
    expect(puts()[0]).not.toHaveProperty("override_existing_origin");
    expect(domain()).toMatchObject({ service: "site-web", enabled: true });
    expect(f.allDns().map((r) => r.id)).toContain("txt");
    expect((await setup("check", SITE, SITE)).plan.ops.filter((o) => o.key === BARE)).toEqual([]);
  });

  it.each([["409", 409, 100117], ["another status", 400, 100117]])("Cloudflare's code for an existing record (%s): the record goes, then the name is attached without the field", async (_, status, code) => {
    record();
    f.failWhen((c) => (c.method === "PUT" && c.body?.override_existing_dns_record ? { status, body: { success: false, errors: [{ code, message: "exists" }] } } : false));
    expect((await apply()).failed).toEqual([]);
    expect(calls()).toEqual([PUT, DELETE, PUT]);
    expect(puts()[1]).not.toHaveProperty("override_existing_dns_record");
    expect(domain()).toMatchObject({ service: "site-web", enabled: true });
    expect(f.calls.some((c) => c.path.includes("rulesets") || c.path.includes("/scripts/"))).toBe(false);
  });

  it.each([["a server error", 500, 10000], ["a refused token", 403, 10000], ["another Worker that has the name by now", 409, 100116], ["a 409 that says something else", 409, 10001]])("%s changes nothing further", async (_, status, code) => {
    record();
    f.failWhen((c) => (c.method === "PUT" ? { status, body: { success: false, errors: [{ code, message: "no" }] } } : false));
    expect((await apply()).failed).toHaveLength(1);
    expect(calls()).toEqual([PUT]);
    expect(bare()).toHaveLength(1);
  });

  it("reports a placeholder left beside Cloudflare's record", async () => {
    record();
    f.overrideRecord = "leaves beside";
    const result = await apply();
    expect(result.failed).toEqual([]);
    expect(noted(result)).toEqual(["warning worker-placeholder-left"]);
    expect(result.diagnostics![0]!.message).toContain("A example.com -> 192.0.2.1");
    expect(calls()).toEqual([PUT]);
  });

  it("fails when the name isn't attached to this Worker after a success", async () => {
    record();
    f.failWhen((c) => (c.method === "PUT" ? { status: 200, body: { success: true, result: {} } } : false));
    expect((await apply()).failed.map((x) => x.error)).toEqual([expect.stringContaining("isn't attached to Worker site-web")]);
    expect(calls()).toEqual([PUT]);
  });

  it("says so when it can't read back", async () => {
    record();
    f.overrideRecord = "replaces";
    f.failWhen((c) => c.method === "GET" && c.path.endsWith("/workers/domains") && !!domain());
    const result = await apply();
    expect(result.failed).toEqual([]);
    expect(noted(result)).toEqual(["warning worker-placeholder-unchecked"]);
  });

  it("sends the field for no other name: not the address, a proxy or staging", async () => {
    f.domains = [];
    f.dns[Z_COM] = [];
    record();
    const { plan } = await setup("check", worker({ hostname: WWW, proxies: ["config.example.net"] }), worker());
    const attaches = plan.ops.filter((o) => o.kind === "worker-domain");
    expect(attaches.map((o) => o.key).sort()).toEqual(["config.example.net", BARE, "staging.example.com", WWW]);
    expect(attaches.filter((o) => JSON.stringify(o.after).includes("override_existing_dns_record")).map((o) => o.key)).toEqual([BARE]);
    // Nor for this name when nothing holds it.
    f.dns[Z_COM] = [];
    expect(JSON.stringify((await setup("check", SITE, OLD)).plan.ops)).not.toContain("override_existing_dns_record");
  });

  it("a record that is gone by then needs no field", async () => {
    record();
    expect((await apply(() => (f.dns[Z_COM] = f.dns[Z_COM]!.filter((r) => r.id !== "hand")))).failed).toEqual([]);
    expect(calls()).toEqual([PUT]);
    expect(puts()[0]).not.toHaveProperty("override_existing_dns_record");
  });

  /** The second PUT, once the record is deleted. */
  const second = (c: { method: string; path: string; body?: any }) => c.method === "PUT" && c.path.endsWith("/workers/domains") && !c.body.override_existing_dns_record;

  it("a record edited between the refused request and the delete is not deleted", async () => {
    record();
    f.failWhen((c) => {
      if (c.method === "PUT" && c.body?.override_existing_dns_record) f.dns[Z_COM]!.find((r) => r.id === "hand")!.content = "198.51.100.1";
      return false;
    });
    expect((await apply()).failed.map((x) => x.error)).toEqual([expect.stringContaining("has changed since the plan")]);
    expect(calls()).toEqual([PUT]);
    expect(bare()).toMatchObject([{ content: "198.51.100.1" }]);
  });

  it.each([["a server error is tried again until it works", 503, 3, 4], ["a server error is given up after four tries", 503, 9, 4], ["a refusal is never repeated", 400, 9, 1], ["nor is being asked to slow down", 429, 9, 1]])("putting it back: %s", async (_, status, failures, tries) => {
    record();
    let left = failures;
    f.failWhen((c) => (second(c) ? true : c.method === "POST" && c.path.endsWith("/dns_records") && left-- > 0 ? { status } : false));
    const result = await apply();
    expect(calls().filter((c) => c === POST)).toHaveLength(tries);
    expect(result.failed[0]!.error).toContain(failures < tries ? "was put back" : "could not be put back");
  });

  it("doesn't add it twice when the answer was lost", async () => {
    record();
    f.failWhen((c) => {
      if (second(c)) return true;
      if (c.method !== "POST" || !c.path.endsWith("/dns_records") || bare().length) return false;
      f.addDns({ ...c.body, id: "landed", zone_id: Z_COM });
      return true;
    });
    expect((await apply()).failed[0]!.error).toContain("was put back");
    expect(bare()).toHaveLength(1);
  });

  it.each<[string, (posted: () => boolean) => void]>([
    ["the name can't be read after a server error", (posted) => f.failWhen((c) => posted() && c.method === "GET" && c.path.endsWith("/dns_records"))],
    ["someone else's record is there by then", (posted) => f.failWhen((c) => {
      if (posted() && c.method === "GET" && !bare().length) record({ id: "theirs", content: "198.51.100.9" });
      return false;
    })],
  ])("putting it back stops when %s: look first, then add it", async (_, arrange) => {
    record();
    f.failWhen((c) => second(c) || (c.method === "POST" && c.path.endsWith("/dns_records")));
    const { p, observed, plan } = await setup("apply", SITE, OLD);
    f.calls = [];
    arrange(() => f.calls.some((c) => c.method === "POST"));
    const result = await p.apply(plan.ops.filter((o) => isChange(o) && o.key === BARE), observed);
    expect(calls().filter((c) => c === POST)).toHaveLength(1);
    expect(result.failed[0]!.error).toMatch(/look .* first.*add a proxied A record/);
    expect(bare().filter((x) => x.content === "192.0.2.1")).toEqual([]);
  });

  it("is put back as it was when the attach after the delete fails, and the next run tries again", async () => {
    const before = record();
    let failing = true;
    f.failWhen((c) => failing && second(c));
    const result = await apply();
    expect(result.failed.map((x) => x.error)).toEqual([expect.stringContaining("was put back")]);
    expect(calls()).toEqual([PUT, DELETE, PUT, POST]);
    const { id: _id, zone_id: _zone, ...same } = before;
    expect(bare()).toEqual([expect.objectContaining(same)]);
    failing = false;
    expect((await apply()).failed).toEqual([]);
    expect(domain()).toBeTruthy();
  });

  it("says what to do by hand when it can't be put back; the next run attaches the free name", async () => {
    record();
    let failing = true;
    f.failWhen((c) => failing && (second(c) || (c.method === "POST" && c.path.endsWith("/dns_records"))));
    expect((await apply()).failed.map((x) => x.error)).toEqual([expect.stringMatching(/could not be put back.*add a proxied A record example\.com -> 192\.0\.2\.1 by hand/)]);
    failing = false;
    expect((await apply()).failed).toEqual([]);
    expect(domain()).toBeTruthy();
  });

  it("counts as done when Cloudflare attached it after the delete but its answer was an error", async () => {
    record();
    f.failWhen((c) => {
      if (!second(c) || domain()) return false;
      f.attach("site-web", BARE);
      return true;
    });
    expect((await apply()).failed).toEqual([]);
    expect(calls()).toEqual([PUT, DELETE, PUT]);
  });

  it.each<[string, () => void]>([
    ["changed", () => { f.dns[Z_COM]!.find((r) => r.id === "hand")!.content = "198.51.100.1"; }],
    ["joined by another", () => record({ id: "two", content: "198.51.100.2" })],
    ["replaced by a new one", () => { f.dns[Z_COM]!.find((r) => r.id === "hand")!.id = "new"; }],
  ])("touches nothing when the record was %s since the plan", async (_, change) => {
    record();
    const result = await apply(change);
    expect(result.failed.map((x) => x.error)).toEqual([expect.stringContaining("changed since the plan")]);
    expect(f.writes()).toEqual([]);
  });

  it("a record that can't be deleted stops it there", async () => {
    record();
    f.failWhen((c) => c.method === "DELETE");
    expect((await apply()).failed).toHaveLength(1);
    expect(calls()).toEqual([PUT, DELETE]);
    expect(bare()).toHaveLength(1);
  });
});

describe("a second name that is given up while its site stays", () => {
  const OLD_BOTH = worker({ hostnames: [WWW, BARE] });
  const PLACED = { type: "AAAA", name: BARE, content: "100::", proxied: true };
  /** Plans and applies all of it, as the engine does. */
  const run = async (head: WorkerFile[], base: WorkerFile[], droplets?: Parameters<typeof desiredWith>[0]["droplets"]) => {
    const desired = desiredWith({ workers: head, base, ...(droplets ? { droplets } : {}) });
    const p = createWorkersProvider({ ...ctxFor(f, "apply"), secrets: new Secrets({ CF_API_TOKEN: CF_TOKEN, CF_WORKERS_TOKEN: WORKERS_TOKEN }) });
    const observed = await p.observe(desired);
    const plan = p.diff(desired, observed);
    f.calls = [];
    return { plan, result: await p.apply(plan.ops.filter((o) => isChange(o)), observed) };
  };
  const about = (plan: Awaited<ReturnType<typeof run>>["plan"]) => plan.ops.filter((o) => o.key.split(" ").at(-1) === BARE).map((o) => `${o.action} ${o.kind}`);
  beforeEach(async () => {
    record();
    expect((await run([SITE], [OLD])).result.failed).toEqual([]);
    expect(domain()).toBeTruthy();
    expect(bare().every((r) => r.meta?.origin_worker_id)).toBe(true);
  });

  it("gets a proxied placeholder after its detach, and the plan says so", async () => {
    const { plan, result } = await run([OLD], [SITE]);
    expect(about(plan)).toEqual(["delete worker-domain", "create dns-record"]);
    expect(plan.ops.find((o) => o.key === BARE)!.reason).toContain("placeholder record");
    expect(plan.ops.find((o) => o.kind === "dns-record")).toMatchObject({ key: `AAAA ${BARE}`, worker: "site-web", after: PLACED });
    expect(result.failed).toEqual([]);
    expect(domain()).toBeUndefined();
    expect(bare()).toMatchObject([PLACED]);
    // Settled, and the next move to hostname takes it over again.
    expect(about((await run([OLD], [OLD])).plan)).toEqual([]);
    expect((await run([SITE], [OLD])).result.failed).toEqual([]);
    expect(domain()).toBeTruthy();
  });

  it("also when the site's main address changes", async () => {
    const { plan, result } = await run([worker({ hostname: "www.example.net" })], [SITE]);
    expect(about(plan)).toEqual(["delete worker-domain", "create dns-record"]);
    expect(result.failed).toEqual([]);
    expect(bare()).toMatchObject([PLACED]);
    expect(plan.ops.find((o) => o.key === WWW && o.action === "delete")!.reason).toContain("no record of its own then");
  });

  it("none when the file lists both names, or another Worker's file takes it", async () => {
    expect(about((await run([OLD_BOTH], [SITE])).plan)).toEqual([]);
    f.addWorker("other");
    expect(about((await run([OLD, worker({ name: "other", hostnames: [BARE] })], [SITE])).plan)).toEqual(["update worker-domain"]);
  });

  it("none when a droplet takes it", async () => {
    const { config } = loadInfraFiles(await exampleFiles());
    const [droplet] = config!.droplets;
    const { plan } = await run([OLD], [SITE], [{ ...droplet!, file: { ...droplet!.file, name: BARE } }]);
    expect(about(plan)).toEqual(["delete worker-domain"]);
  });

  it("none when the whole site is retired", async () => {
    f.workers = f.workers.filter((w) => w.name !== "site-web");
    const { plan } = await run([], [SITE]);
    expect(about(plan)).toEqual(["delete worker-domain"]);
  });

  it("none when a wildcard record answers on it then", async () => {
    record({ id: "wild", name: "*.example.net", zone_id: Z_NET });
    f.domains = [];
    f.dns[Z_NET] = f.dns[Z_NET]!.filter((r) => r.id === "wild");
    f.attach("site-web", "example.net");
    f.attach("site-web", "www.example.net");
    const { plan } = await run([worker({ hostnames: ["example.net"] })], [worker({ hostname: "example.net" })]);
    expect(plan.ops.filter((o) => o.kind === "dns-record")).toEqual([]);
  });

  it("isn't written when the detach fails", async () => {
    f.failWhen((c) => c.method === "DELETE" && c.path.includes("/workers/domains/") && c.path.endsWith(domain()!.id));
    const { result } = await run([OLD], [SITE]);
    expect(result.skipped.map((x) => x.op.kind)).toContain("dns-record");
    expect(domain()).toBeTruthy();
  });

  /** The record isn't written; returns what stops failing. */
  const failWrite = async () => {
    let failing = true;
    f.failWhen((c) => failing && c.method === "POST" && c.path.endsWith("/dns_records"));
    const { result } = await run([OLD], [SITE]);
    expect(result.failed.map((x) => x.error)).toEqual([expect.stringMatching(/look .* first.*add a proxied AAAA record example\.com -> 100:: by hand/)]);
    expect(bare()).toEqual([]);
    failing = false;
  };

  it("a failed write is an error that names the record, and the same commits run again repair it", async () => {
    await failWrite();
    const again = await run([OLD], [SITE]);
    expect(about(again.plan)).toEqual(["create dns-record"]);
    expect(again.result.failed).toEqual([]);
    expect(bare()).toMatchObject([PLACED]);
  });

  it("a later run writes nothing, but warns as long as the name answers nowhere and the staging Worker is there", async () => {
    await failWrite();
    const left = async () => {
      const { plan } = await run([OLD], [OLD]);
      expect(about(plan)).toEqual([]);
      return plan.diagnostics.filter((d) => d.code === "worker-second-name-lost");
    };
    expect(await left()).toEqual([{ level: "warning", code: "worker-second-name-lost", file: "workers/site-web.yaml", message: expect.stringMatching(/add a proxied AAAA record example\.com -> 100:: by hand.*delete Worker site-web-staging/) }]);
    record({ content: "198.51.100.1" });
    expect(await left()).toEqual([]);
    f.dns[Z_COM] = f.dns[Z_COM]!.filter((r) => r.name !== BARE);
    expect(await left()).toHaveLength(1);
    f.workers = f.workers.filter((w) => w.name !== "site-web-staging");
    expect(await left()).toEqual([]);
  });

  it("is only shown for a frozen Worker", async () => {
    const { plan } = await run([{ ...OLD, frozen: true }], [SITE]);
    const shown = freezeOps(plan, new Set(), new Set(["site-web"]));
    expect(shown.ops.filter((o) => o.action !== "report")).toEqual([]);
  });

  it("a site that never moved gets no record, whatever Workers there are", async () => {
    f = new FakeWorkers();
    f.addWorker("site-web");
    f.addWorker("site-web-staging");
    f.attach("site-web", WWW);
    const { plan } = await run([OLD], [OLD]);
    expect(plan.ops.filter((o) => o.kind === "dns-record")).toEqual([]);
  });
});
