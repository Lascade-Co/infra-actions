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

  it("the record goes, then the name is attached; no rule of the zone is touched, and other records stay", async () => {
    record();
    f.addDns({ id: "txt", zone_id: Z_COM, name: BARE, type: "TXT", content: "v=spf1" });
    expect((await apply()).failed).toEqual([]);
    expect(calls()).toEqual(["DELETE record access", "PUT domain workers"]);
    expect(domain()).toMatchObject({ service: "site-web", enabled: true });
    expect(f.allDns().map((r) => r.id)).toContain("txt");
    expect(f.calls.some((c) => c.path.includes("rulesets"))).toBe(false);
    expect((await setup("check", SITE, SITE)).plan.ops.filter((o) => o.key === BARE)).toEqual([]);
  });

  it("is put back as it was when the attach fails, and the next run tries again", async () => {
    const before = record();
    let failing = true;
    f.failWhen((c) => failing && c.method === "PUT" && c.path.endsWith("/workers/domains"));
    const result = await apply();
    expect(result.failed.map((x) => x.error)).toEqual([expect.stringContaining("was put back")]);
    const { id: _id, zone_id: _zone, ...same } = before;
    expect(bare()).toEqual([expect.objectContaining(same)]);
    failing = false;
    expect((await apply()).failed).toEqual([]);
    expect(domain()).toBeTruthy();
  });

  it("says what to do by hand when it can't be put back; the next run attaches the free name", async () => {
    record();
    let failing = true;
    f.failWhen((c) => failing && ((c.method === "PUT" && c.path.endsWith("/workers/domains")) || (c.method === "POST" && c.path.endsWith("/dns_records"))));
    expect((await apply()).failed.map((x) => x.error)).toEqual([expect.stringMatching(/could not be put back.*add a proxied A record example\.com -> 192\.0\.2\.1 by hand/)]);
    failing = false;
    expect((await apply()).failed).toEqual([]);
    expect(domain()).toBeTruthy();
  });

  it("counts as done when Cloudflare attached it but its answer was an error", async () => {
    record();
    f.failWhen((c) => {
      if (c.method !== "PUT" || !c.path.endsWith("/workers/domains") || domain()) return false;
      f.attach("site-web", BARE);
      return true;
    });
    expect((await apply()).failed).toEqual([]);
    expect(calls()).toEqual(["DELETE record access", "PUT domain workers"]);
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
    expect(calls()).toEqual(["DELETE record access"]);
    expect(bare()).toHaveLength(1);
  });
});
