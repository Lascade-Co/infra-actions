// Taken hostnames: a droplet name or web.hostnames entry the PR introduces that something the tool
// didn't create already holds in Cloudflare (an Access app or a DNS record) is a `hostname-taken`
// error. A rule in a managed tunnel never takes a name: those tunnels are the tool's (decision 37). Names the PR doesn't introduce keep today's warnings. The name of an existing
// droplet without a site isn't checked: the tool writes nothing there. Everything here is fake.

import { describe, expect, it } from "vitest";
import type { ModulePlan } from "../../src/core/plan.js";
import { pointsAtDroplet } from "../../src/cloudflare/taken.js";
import type { DnsRecord } from "../../src/cloudflare/types.js";
import { droplet, exampleFixture, type FakeCloudflare, opKeys, planOnly, run, T_NYC1, testAccount, Z_COM, Z_NET } from "./fake.js";

const NEW = "new.example.com";
const SHOP = "shop.example.com";
const BRAND = "brand.example.net";

const rec = (id: string, name: string, type: string, content: string, comment: string | null = null): DnsRecord => ({ id, name, type, content, proxied: false, ttl: 1, comment });
const taken = (p: ModulePlan) => p.diagnostics.filter((d) => d.code === "hostname-taken");
const codes = (p: ModulePlan, code: string) => p.diagnostics.filter((d) => d.code === code).map((d) => d.message);
const plan = (f: FakeCloudflare, introduced?: string[]) => planOnly(f, testAccount(), introduced ? { introduced } : {});

/** The example fixture plus a staff site `name` (public IP 203.0.113.<id>). */
function withSite(name: string, id = 10, hostnames?: string[]): FakeCloudflare {
  const f = exampleFixture();
  f.droplets.push(droplet(id, name, "nyc1", `10.0.0.${id + 10}`, ["env-prod", "web-staff"]));
  if (hostnames) f.sites[name] = { hostnames };
  return f;
}

describe("hostname-taken", () => {
  it("errors when a new droplet's name has a DNS record the tool didn't create", async () => {
    const f = withSite(NEW);
    f.dns[Z_COM]!.push(rec("r1", NEW, "CNAME", "pages.example.net"));
    const p = await plan(f, [NEW]);
    expect(taken(p)).toEqual([
      {
        level: "error",
        code: "hostname-taken",
        file: `droplets/${NEW}.yaml`,
        path: "name",
        droplet: NEW,
        message: expect.stringContaining(`CNAME ${NEW} -> pages.example.net`),
      },
    ]);
    expect(taken(p)[0]!.message).toMatch(
      new RegExp(`^${NEW} is already used in Cloudflare by something the tool didn't create \\(.*\\)\\. Pick another name, or remove or rename that object first\\. If this pull request didn't add the name, update its branch from main\\.$`),
    );
    // The warning still shows beside the error.
    expect(codes(p, "cloudflare-awaiting-cutover")).toEqual([expect.stringMatching(new RegExp(`^${NEW}: awaiting cutover`))]);
  });

  it("errors when a new web.hostnames entry is covered by an Access app the tool didn't create", async () => {
    const f = withSite(SHOP, 10, [BRAND]);
    f.apps.push({ id: "manual-ui", name: "Infra UI", type: "self_hosted", domain: BRAND });
    const p = await plan(f, [BRAND]);
    expect(taken(p)).toEqual([expect.objectContaining({ level: "error", path: "web.hostnames[0]", droplet: SHOP, file: `droplets/${SHOP}.yaml` })]);
    expect(taken(p)[0]!.message).toContain(`"Infra UI"`);
    // The warning still shows beside the error.
    expect(codes(p, "cloudflare-conflict")).toEqual([expect.stringContaining(`site ${BRAND}: Access app "Infra UI" already covers ${BRAND}`)]);
  });

  it("never cites a rule in a managed tunnel: the rule becomes the site's route", async () => {
    const f = withSite(NEW);
    f.tunnels[T_NYC1]!.config!.ingress!.unshift({ hostname: NEW, service: "http://10.0.0.99:80" });
    const p = await plan(f, [NEW]);
    expect(taken(p)).toEqual([]);
    expect(codes(p, "cloudflare-conflict")).toEqual([]);
    expect(opKeys(p, "update")).toContain(`update tunnel-ingress ${T_NYC1} ${NEW}`);
  });

  it("only warns, as today, for the same taken name when it isn't introduced", async () => {
    const a = withSite(NEW);
    a.dns[Z_COM]!.push(rec("r1", NEW, "CNAME", "pages.example.net"));
    const pa = await plan(a);
    expect(taken(pa)).toEqual([]);
    expect(codes(pa, "cloudflare-awaiting-cutover")).toEqual([expect.stringMatching(new RegExp(`^${NEW}: awaiting cutover`))]);

    const b = withSite(SHOP, 10, [BRAND]);
    b.apps.push({ id: "manual-ui", name: "Infra UI", type: "self_hosted", domain: BRAND });
    const pb = await plan(b);
    expect(taken(pb)).toEqual([]);
    expect(codes(pb, "cloudflare-conflict")).toEqual([expect.stringContaining(`site ${BRAND}: Access app "Infra UI" already covers ${BRAND}`)]);

    // Introducing another name leaves these two alone too: only introduced names are errors.
    expect(taken(await plan(b, ["other.example.com"]))).toEqual([]);
  });

  it("allows a DNS-only A record to the droplet's own public IP (awaiting cutover)", async () => {
    const f = withSite(SHOP, 10);
    f.dns[Z_COM]!.push(rec("old-a", SHOP, "A", "203.0.113.10"));
    const p = await plan(f, [SHOP]);
    expect(taken(p)).toEqual([]);
    expect(codes(p, "cloudflare-awaiting-cutover")).toEqual([expect.stringMatching(new RegExp(`^${SHOP}: awaiting cutover`))]);
  });

  it("allows a CNAME to the droplet's own name, with a trailing dot", async () => {
    const f = withSite(SHOP, 10, ["www.example.com"]);
    f.dns[Z_COM]!.push(rec("www", "www.example.com", "CNAME", "Shop.Example.com."));
    expect(taken(await plan(f, ["www.example.com"]))).toEqual([]);
  });

  it("counts every foreign record for a droplet about to be created", async () => {
    const f = exampleFixture();
    f.toCreate[NEW] = { env: "prod", tags: ["web-staff"] };
    f.sites[NEW] = { hostnames: ["www.example.com"] };
    f.dns[Z_COM]!.push(rec("a", NEW, "A", "203.0.113.10"));
    // Even a CNAME to its own name: a droplet that doesn't exist yet has no "itself".
    f.dns[Z_COM]!.push(rec("www", "www.example.com", "CNAME", NEW));
    const p = await plan(f, [NEW, "www.example.com"]);
    expect(taken(p).map((d) => [d.path, d.droplet])).toEqual([
      ["name", NEW],
      ["web.hostnames[0]", NEW],
    ]);
    expect(taken(p)[0]!.message).toContain(`A ${NEW} -> 203.0.113.10`);
  });

  it("ignores wildcard records", async () => {
    const f = withSite(NEW);
    f.dns[Z_COM]!.push(rec("wild", "*.example.com", "A", "203.0.113.9"));
    expect(taken(await plan(f, [NEW]))).toEqual([]);
  });

  it("checks the name of a new droplet without web", async () => {
    const f = exampleFixture();
    f.toCreate["db.example.com"] = { env: "prod" };
    f.apps.push({ id: "legacy-db", name: "Legacy DB", type: "self_hosted", domain: "db.example.com/admin" });
    f.dns[Z_COM]!.push(rec("txt", "db.example.com", "TXT", "v=spf1 -all"));
    f.dns[Z_COM]!.push(rec("a", "db.example.com", "A", "203.0.113.11"));
    f.tunnels[T_NYC1]!.config!.ingress!.unshift({ hostname: "db.example.com", service: "http://10.0.0.99:80" });
    const p = await plan(f, ["db.example.com"]);
    expect(taken(p)).toEqual([expect.objectContaining({ level: "error", path: "name", droplet: "db.example.com", file: "droplets/db.example.com.yaml" })]);
    const m = taken(p)[0]!.message;
    expect(m).toContain(`"Legacy DB"`);
    expect(m).not.toContain("tunnel");
    expect(m).toContain("TXT db.example.com -> v=spf1 -all");
    expect(m).toContain("A db.example.com -> 203.0.113.11");
  });

  it("doesn't check the name of an existing droplet without web: adopting it writes nothing there", async () => {
    const f = exampleFixture();
    f.droplets.push(droplet(11, "db.example.com", "nyc1", "10.0.0.21", ["env-prod"]));
    f.apps.push({ id: "legacy-db", name: "Legacy DB", type: "self_hosted", domain: "db.example.com/admin" });
    f.dns[Z_COM]!.push(rec("txt", "db.example.com", "TXT", "v=spf1 -all"));
    f.dns[Z_COM]!.push(rec("other", "db.example.com", "A", "203.0.113.99")); // not its own public IP
    f.tunnels[T_NYC1]!.config!.ingress!.unshift({ hostname: "db.example.com", service: "http://10.0.0.99:80" });
    expect(taken(await plan(f, ["db.example.com"]))).toEqual([]);
  });

  it("never counts the tool's own objects (site apps, healthcheck app, marked CNAME, route)", async () => {
    const f = withSite(SHOP, 10, [BRAND]);
    f.web[SHOP] = { hostnames: [BRAND], access: { "/": ["staff"], "/healthcheck/": ["everyone"] } };
    const first = await run(f);
    expect(first.errors).toEqual([]);
    expect(f.apps.some((a) => a.name === `infra-sync: healthcheck ${SHOP}`)).toBe(true);
    expect(f.dns[Z_NET]!.some((r) => r.name === BRAND && r.comment)).toBe(true);
    const all = first.desired.droplets.flatMap((d) => [d.name, ...(d.web?.extraHostnames ?? [])]);
    expect(taken(await plan(f, all))).toEqual([]);
  });
});

describe("pointsAtDroplet", () => {
  const self = { publicIps: ["203.0.113.10", "2001:db8::10"], ownHostnames: [SHOP, "www.example.com"] };

  it("matches A and AAAA records by the droplet's public IPs", () => {
    expect(pointsAtDroplet(rec("1", SHOP, "A", "203.0.113.10"), self)).toBe(true);
    expect(pointsAtDroplet(rec("2", SHOP, "AAAA", "2001:db8::10"), self)).toBe(true);
    expect(pointsAtDroplet(rec("3", SHOP, "A", "203.0.113.9"), self)).toBe(false);
    expect(pointsAtDroplet(rec("4", SHOP, "A", "203.0.113.10"), { publicIps: [], ownHostnames: [SHOP] })).toBe(false);
  });

  it("matches a CNAME to the droplet's own names, ignoring case and a trailing dot", () => {
    expect(pointsAtDroplet(rec("1", "www.example.com", "CNAME", "SHOP.example.com."), self)).toBe(true);
    expect(pointsAtDroplet(rec("2", SHOP, "CNAME", "www.example.com"), self)).toBe(true);
    expect(pointsAtDroplet(rec("3", "www.example.com", "CNAME", "pages.example.net"), self)).toBe(false);
  });

  it("never matches TXT or MX records (they still mean the name is in use)", () => {
    expect(pointsAtDroplet(rec("1", SHOP, "TXT", "203.0.113.10"), self)).toBe(false);
    expect(pointsAtDroplet(rec("2", SHOP, "MX", SHOP), self)).toBe(false);
  });
});
