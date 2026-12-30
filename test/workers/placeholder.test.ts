// The other of www and bare when its only record is a placeholder: a proxied record to an address that
// never answers, there for a redirect rule. The attach takes its place; any other record stays.
import { beforeEach, describe, expect, it } from "vitest";
import type { DnsRecord } from "../../src/cloudflare/types.js";
import type { WorkerFile } from "../../src/core/model.js";
import { type ApplyResult, isChange } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import { createWorkersProvider } from "../../src/workers/index.js";
import { CF_TOKEN, Z_COM } from "../cloudflare/fake.js";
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

  it.each([["409", 409, 1], ["Cloudflare's code for an existing record, whatever the status", 400, 100117]])("%s: the record goes, then the name is attached without the field", async (_, status, code) => {
    record();
    f.failWhen((c) => (c.method === "PUT" && c.body?.override_existing_dns_record ? { status, body: { success: false, errors: [{ code, message: "exists" }] } } : false));
    expect((await apply()).failed).toEqual([]);
    expect(calls()).toEqual([PUT, DELETE, PUT]);
    expect(puts()[1]).not.toHaveProperty("override_existing_dns_record");
    expect(domain()).toMatchObject({ service: "site-web", enabled: true });
    expect(f.calls.some((c) => c.path.includes("rulesets") || c.path.includes("/scripts/"))).toBe(false);
  });

  it.each([["a server error", 500, 10000], ["a refused token", 403, 10000], ["another Worker that has the name by now", 409, 100116]])("%s changes nothing further", async (_, status, code) => {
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
