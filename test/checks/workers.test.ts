import { describe, expect, it } from "vitest";
import { checkChange, checkConfig } from "../../src/checks/index.js";
import type { Diagnostic } from "../../src/core/diagnostics.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import { MONITORING_WORKER } from "../../src/monitoring/resolve.js";
import { zoneOf } from "../../src/core/naming.js";
import { bestPattern, patternMatches } from "../../src/workers/desired.js";
import { exampleWith } from "../helpers.js";

describe("patterns", () => {
  it.each([
    ["www.example.com", "*", true], ["www.example.com", "*.example.com", true], ["example.com", "*.example.com", false],
    ["a.b.example.com", "*.example.com", true], ["notexample.com", "*.example.com", false], ["www.example.com", "www.example.com", true],
  ])("%s against %s", (h, p, want) => expect(patternMatches(p, h)).toBe(want));
  it("the most specific pattern wins", () => {
    const all = ["*", "*.example.com", "*.b.example.com", "a.b.example.com"];
    expect(bestPattern(all, "a.b.example.com")).toBe("a.b.example.com");
    expect(bestPattern(all, "c.b.example.com")).toBe("*.b.example.com");
    expect(bestPattern(all, "example.com")).toBe("*");
    expect(bestPattern(["*.example.com"], "example.com")).toBeUndefined();
  });
  it("zoneOf takes the bare zone name and deep names", () => {
    expect(zoneOf("example.com", ["example.com"])).toBe("example.com");
    expect(zoneOf("a.b.example.com", ["example.com", "b.example.com"])).toBe("b.example.com");
    expect(zoneOf("notexample.com", ["example.com"])).toBeUndefined();
    expect(zoneOf("a.example.com", ["Example.COM"])).toBe("example.com");
  });
});

interface Worker {
  name?: string;
  owners?: string[];
  hostnames?: string[];
  /** The new form: in place of hostnames. */
  hostname?: string;
  proxies?: string[];
  staging?: object;
  /** pattern -> who may reach "/". */
  access?: Record<string, string[]>;
  previews?: string[];
}

/** One Worker file as [path, text]. JSON is YAML. */
function worker({ name = "api", owners = ["admins"], hostname, hostnames = hostname ? undefined : ["api.example.com"], access = { "*": ["staff"] }, ...rest }: Worker = {}): Record<string, string> {
  const blocks = Object.fromEntries(Object.entries(access).map(([p, who]) => [p, { "/": who }]));
  return { [`workers/${name}.yaml`]: JSON.stringify({ name, repo: "https://github.com/example-org/app", owners, hostname, hostnames, access: blocks, ...rest }) };
}

/** Every diagnostic of the example checkout, with only these Worker files. */
async function checkAll(changes: Record<string, string>): Promise<Diagnostic[]> {
  const r = loadInfraFiles(await exampleWith({ "workers/site-web.yaml": null, ...changes }));
  if (!r.config) throw new Error(`fixture does not load: ${JSON.stringify(r.diagnostics)}`);
  return checkConfig(r.config);
}

const onWorkers = (ds: Diagnostic[]) => ds.filter((d) => d.file?.startsWith("workers/"));
const check = async (changes: Record<string, string>) => onWorkers(await checkAll(changes));

const API = "workers/api.yaml";
const pick = (ds: Diagnostic[]) => ds.map(({ level, code, file, path, droplet }) => ({ level, code, file, path, droplet }));
const error = (code: string, path: string, file = API) => ({ level: "error", code, file, path, droplet: undefined });

describe("checkConfig on Worker files", () => {
  it.each(["mcp.app.example.com", "example.com"])("accepts %s", async (h) => {
    expect(await check(worker({ hostnames: [h] }))).toEqual([]);
  });

  it("reports a hostname outside every zone", async () => {
    const ds = await check(worker({ hostnames: ["api.example.org"] }));
    expect(pick(ds)).toEqual([error("not-in-zone", "hostnames[0]")]);
  });

  it("reports a hostname in two Worker files on the second by name", async () => {
    const ds = await check({ ...worker({ name: "web" }), ...worker() });
    expect(pick(ds)).toEqual([error("hostname-claimed", "hostnames[0]", "workers/web.yaml")]);
    expect(ds[0]!.message).toContain(API);
  });

  it.each([
    ["a droplet's name", "db.example.com", "droplets/db.example.com.yaml (name)"],
    ["a site hostname", "brand.example.net", "web.hostnames[0]"],
    ["a tunnel route", "pg.example.com", "allow.tunnel[0].route"],
  ])("reports a hostname that is %s", async (_what, host, where) => {
    const droplet = [
      "name: claim.example.com",
      "repo: https://github.com/example-org/app",
      "env: prod",
      "ssh: [admins]",
      "web:",
      "  hostnames: [brand.example.net]",
      "  access:",
      '    "/": [staff]',
      "allow:",
      "  tunnel:",
      "    - route: pg.example.com",
      "      port: 5432/tcp",
      "      who: [service-token:etl]",
    ].join("\n");
    const all = await checkAll({ "droplets/claim.example.com.yaml": droplet, ...worker({ hostnames: [host] }) });
    // The droplet keeps its name: only the Worker file is told.
    expect(all.filter((d) => d.code === "hostname-claimed" || d.code === "not-one-level").map((d) => d.file)).toEqual([API]);
    const ds = onWorkers(all);
    expect(pick(ds)).toEqual([error("hostname-claimed", "hostnames[0]")]);
    expect(ds[0]!.message).toContain(where);
  });

  it.each(["ssh-api.example.com", "vpc-api.example.com"])("reports the reserved name %s", async (h) => {
    const ds = await check(worker({ hostnames: [h] }));
    expect(pick(ds)).toEqual([error("reserved-name", "hostnames[0]")]);
  });

  it("reports a hostname no pattern matches", async () => {
    const ds = await check(worker({ hostnames: ["www.example.com", "example.com"], access: { "*.example.com": ["staff"] } }));
    expect(pick(ds)).toEqual([error("worker-hostname-no-access", "hostnames[1]")]);
  });

  it("reports a pattern that is the best match for no hostname", async () => {
    const ds = await check(worker({ access: { "api.example.com": ["staff"], "*": ["staff"] } }));
    expect(pick(ds)).toEqual([error("worker-pattern-unused", 'access["*"]')]);
  });

  it("reports every pattern of a Worker with access and no hostnames", async () => {
    const ds = await check(worker({ hostnames: [], access: { "*": ["staff"], "*.example.com": ["staff"] } }));
    expect(pick(ds)).toEqual([error("worker-pattern-unused", 'access["*"]'), error("worker-pattern-unused", 'access["*.example.com"]')]);
  });

  it.each([
    ["an unknown group in access", { access: { "*": ["nobody"] } }, "unknown-group", 'access["*"]["/"][0]'],
    ["everyone with others", { access: { "*": ["everyone", "staff"] } }, "everyone-mixed", 'access["*"]["/"]'],
    ["staff as an owner", { owners: ["staff"] }, "owners-not-person", "owners[0]"],
  ])("checks who-lists: %s", async (_what, spec, code, path) => {
    const ds = await check(worker(spec));
    expect(pick(ds)).toEqual([error(code, path)]);
  });

  it("words who-list messages for a Worker, not a droplet", async () => {
    const [owner] = await check(worker({ owners: ["staff"] }));
    expect(owner!.message).toContain("can't own a Worker");
    const [email] = await check(worker({ access: { "*": ["a@example.net"] } }));
    expect(email!.message).toContain("in access must also be in account.yaml external_people");
    expect(email!.message).not.toContain("web.access");
  });
});

describe("previews", () => {
  /** The example with the previews login on (or as `flag` says), and these files. */
  const checkWith = async (files: Record<string, string>, flag = "true") => {
    const account = (await exampleWith({}))["account.yaml"]!;
    const text = account.replace(/^cloudflare:\n/m, `cloudflare:\n  protect_worker_previews: ${flag}\n`);
    expect(text).not.toBe(account);
    return onWorkers(await checkAll({ "account.yaml": text, ...files }));
  };
  const API_PREVIEWS = { previews: ["api.example.com"] };

  it("may name a hostname of the file while the previews login is on", async () => {
    expect(await checkWith(worker(API_PREVIEWS))).toEqual([]);
  });

  it("is refused while the previews login is off", async () => {
    expect(pick(await checkWith(worker(API_PREVIEWS), "false"))).toEqual([error("worker-previews-no-login", "previews")]);
    expect(pick(await check(worker(API_PREVIEWS)))).toEqual([error("worker-previews-no-login", "previews")]);
  });

  it("is refused for a name the file doesn't list", async () => {
    expect(pick(await checkWith(worker({ previews: ["other.example.com"] })))).toEqual([error("worker-previews-unlisted", "previews[0]")]);
  });

  it("is refused while a file claims a name the previews would be served on", async () => {
    const qa = worker({ name: "qa", hostnames: ["qa.api.example.com"] });
    const ds = await checkWith({ ...worker(API_PREVIEWS), ...qa });
    expect(pick(ds)).toEqual([error("worker-previews-clash", "previews[0]")]);
    expect(ds[0]!.message).toContain("qa.api.example.com");
    // Two labels down is no preview's name, and neither is a name that only ends the same.
    expect(await checkWith({ ...worker(API_PREVIEWS), ...worker({ name: "qa", hostnames: ["a.b.api.example.com", "my-api.example.com"] }) })).toEqual([]);
  });
});

describe("the monitoring Worker", () => {
  const HOST = "monitoring.example.com";
  const claims = (ds: Diagnostic[]) => ds.filter((d) => d.level === "error").map((d) => `${d.code} ${d.file} ${d.path}`);
  /** The example with that endpoint in account.yaml, these files, and one droplet file edited. */
  const withEndpoint = async (files: Record<string, string>, edit: (shop: string) => string = (s) => s) => {
    const all = await exampleWith({});
    return checkAll({ "account.yaml": `${all["account.yaml"]}\nmonitoring: { agent: { version: 1.2.3 }, worker: { hostname: ${HOST} } }\n`,
      "droplets/shop.example.com.yaml": edit(all["droplets/shop.example.com.yaml"]!), ...files });
  };

  it("may have no Worker file: monitoring manages it", async () => {
    const ds = onWorkers(await checkAll(worker({ name: MONITORING_WORKER })));
    expect(ds).toEqual([expect.objectContaining({ level: "error", code: "worker-reserved", file: `workers/${MONITORING_WORKER}.yaml`, path: "name", message: expect.stringContaining("monitoring") })]);
  });

  it("nothing claims its hostname: no error", async () => {
    expect(claims(await withEndpoint(worker()))).toEqual([]);
  });

  it("a Worker file that claims its hostname is an error", async () => {
    expect(claims(await withEndpoint(worker({ hostnames: [HOST] })))).toEqual(["hostname-claimed workers/api.yaml hostnames[0]"]);
  });

  it.each<[string, Record<string, string>, (s: string) => string, string]>([
    ["name", { [`droplets/${HOST}.yaml`]: `name: ${HOST}\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\n` }, (s) => s, `hostname-claimed droplets/${HOST}.yaml name`],
    ["site hostname", {}, (s) => s.replace("hostnames: [shop.example.net]", `hostnames: [shop.example.net, ${HOST}]`), "hostname-claimed droplets/shop.example.com.yaml web.hostnames[1]"],
  ])("a droplet's %s that claims it is one error", async (_what, files, edit, want) => {
    expect(claims(await withEndpoint(files, edit))).toEqual([want]);
  });

  it("a droplet's tunnel route that claims it is one error", async () => {
    const all = await exampleWith({});
    const token = /service_tokens:\n\s+(?:#.*\n\s+)*([a-z0-9-]+):/.exec(all["account.yaml"]!)![1]!;
    const file = JSON.stringify({ name: "routes.example.com", repo: "https://github.com/example-org/app", env: "prod", ssh: ["admins"], allow: { tunnel: [{ route: HOST, port: "8080/tcp", who: [`service-token:${token}`] }] } });
    expect(claims(await withEndpoint({ "droplets/routes.example.com.yaml": file }))).toEqual(["hostname-claimed droplets/routes.example.com.yaml allow.tunnel[0].route"]);
  });
});

describe("hostname, proxies and staging", () => {
  const all = { "*": ["everyone"] };
  const www = { name: "site", hostname: "www.example.com", access: all };
  const SITE = "workers/site.yaml", TOYS = "workers/toys.yaml";
  const droplet = (name: string, extra = "") => ({ [`droplets/${name}.yaml`]: `name: ${name}\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\n${extra}` });

  it("accepts a site with a proxy, tokens and public paths", async () => {
    expect(await check(worker({ ...www, proxies: ["config.example.net"], staging: { tokens: ["etl"], public_paths: ["/.well-known/x"] } }))).toEqual([]);
  });

  it("checks hostname and proxies as it does the old hostnames", async () => {
    const ds = await check(worker({ name: "site", hostname: "www.example.org", proxies: ["ssh-x.example.com", "db.example.com"], access: { "www.example.org": ["everyone"], "ssh-x.example.com": ["everyone"], "x.example.com": ["staff"] } }));
    expect(pick(ds)).toEqual([
      error("not-in-zone", "hostname", SITE),
      error("reserved-name", "proxies[0]", SITE),
      error("hostname-claimed", "proxies[1]", SITE),
      error("worker-hostname-no-access", "proxies[1]", SITE),
      error("worker-pattern-unused", 'access["x.example.com"]', SITE),
    ]);
  });

  it("takes a pattern for the bare name as used, and no claim from it", async () => {
    expect(await check(worker({ ...www, access: { "www.example.com": ["staff"], "example.com": ["everyone"] } }))).toEqual([]);
    expect(await check({ ...worker(www), ...worker({ name: "toys", hostname: "toys.example.net", proxies: ["example.net"], access: all }) })).toEqual([]);
    // Another file may list the bare name of a site: the site then does without it.
    expect(await check({ ...worker(www), ...worker({ name: "bare", hostnames: ["example.com"], access: all }) })).toEqual([]);
  });

  it.each([["staff"], ["token:etl"], ["ip:192.0.2.1"]])("refuses a proxy with a rule for %s", async (who) => {
    const ds = await check(worker({ ...www, proxies: ["config.example.net"], access: { "*": ["everyone"], "config.example.net": [who] } }));
    expect(pick(ds)).toEqual([error("worker-proxy-login", "proxies[0]", SITE)]);
    // The address itself may have a login.
    expect(await check(worker({ ...www, proxies: ["config.example.net"], access: { "*": ["everyone"], "www.example.com": [who] } }))).toEqual([]);
  });

  const THEIRS: Array<[string, Worker]> = [["hostname", { hostname: "www.example.com" }], ["the old hostnames", { hostnames: ["www.example.com"] }]];
  const toys = (proxy: string) => worker({ name: "toys", hostname: "toys.example.net", proxies: [proxy], access: all });

  it.each(THEIRS)("a proxy may be on the domain of another file with %s: that is what proxies are for", async (_, theirs) => {
    expect(await check({ ...toys("config.example.com"), ...worker({ name: "site", access: all, ...theirs }) })).toEqual([]);
  });

  it.each(THEIRS)("but not on or under the staging address of a file with %s", async (_, theirs) => {
    for (const proxy of ["staging.example.com", "pr-1.staging.example.com"]) {
      expect(pick(await check({ ...toys(proxy), ...worker({ name: "site", access: all, ...theirs }) }))).toEqual([error("worker-proxy-staging", "proxies[0]", TOYS)]);
    }
    expect(pick(await check(toys("a.staging.toys.example.net")))).toEqual([error("worker-proxy-staging", "proxies[0]", TOYS)]);
  });

  it.each([
    ["its hostname", "www.example.com", { hostname: "www.example.com" }, TOYS, "proxies[0]"],
    ["the other of www and bare, which its hostname implies", "example.com", { hostname: "www.example.com" }, TOYS, "proxies[0]"],
    ["a proxy", "config.example.com", { hostname: "app.example.com", proxies: ["config.example.com"] }, TOYS, "proxies[0]"],
    ["an old hostname", "www.example.com", { hostnames: ["www.example.com"] }, TOYS, "proxies[0]"],
  ])("nor a name another file has as %s", async (_, proxy, theirs, file, path) => {
    expect(pick(await check({ ...toys(proxy), ...worker({ name: "site", access: all, ...theirs }) }))).toEqual([error("hostname-claimed", path, file)]);
  });

  it.each([
    ["a droplet on the staging address", droplet("staging.example.com"), "staging.example.com"],
    ["a droplet's site under it", droplet("x.example.com", "web:\n  hostnames: [pr-1.staging.example.com]\n  access:\n    /: [staff]\n"), "pr-1.staging.example.com"],
    ["another Worker's old hostname", worker({ name: "toys", hostnames: ["staging.example.com"], access: all }), TOYS],
  ])("keeps the staging names for the site: %s", async (_, other, named) => {
    const ds = await check({ ...worker(www), ...other });
    expect(pick(ds)).toEqual([error("worker-staging-claimed", "hostname", SITE)]);
    expect(ds[0]!.message).toContain(named);
    // An old file reserves nothing: it has no staging.
    expect(await check({ ...worker({ name: "site", hostnames: ["www.example.com"], access: all }), ...other })).toEqual([]);
  });

  it("refuses two sites on one domain, whose staging would be the same", async () => {
    const ds = await check({ ...worker(www), ...worker({ name: "toys", hostname: "example.com", access: all }) });
    expect(pick(ds)).toEqual([error("worker-staging-claimed", "hostname", TOYS)]);
  });

  it("refuses a file for a staging Worker, unless its site has no staging", async () => {
    const file = { "workers/site-staging.yaml": JSON.stringify({ name: "site-staging", repo: "https://github.com/example-org/app", owners: ["admins"] }) };
    expect(pick(await check({ ...worker(www), ...file }))).toEqual([error("worker-staging-reserved", "name", "workers/site-staging.yaml")]);
    expect(await check({ ...worker({ name: "site", hostnames: ["www.example.com"], access: all }), ...file })).toEqual([]);
  });

  it("refuses a name too long for its staging Worker", async () => {
    const long = "a".repeat(56);
    expect(pick(await check(worker({ ...www, name: long })))).toEqual([error("worker-staging-name", "name", `workers/${long}.yaml`)]);
    expect(await check(worker({ ...www, name: "a".repeat(55) }))).toEqual([]);
  });

  it("refuses a staging token account.yaml doesn't have", async () => {
    const ds = await check(worker({ ...www, staging: { tokens: ["etl", "nobody", "constructor"] } }));
    expect(pick(ds)).toEqual([error("unknown-service-token", "staging.tokens[1]", SITE), error("unknown-service-token", "staging.tokens[2]", SITE)]);
  });
});

describe("worker-hostnames-many", () => {
  const load = async (w: Worker) => loadInfraFiles(await exampleWith({ "workers/site-web.yaml": null, ...worker({ access: { "*": ["everyone"] }, ...w }) })).config!;
  const many = { hostnames: ["www.example.com", "example.com", "qa.example.com"] };
  const change = async (base: Worker, head: Worker) => pick(checkChange(await load(base), await load(head)).filter((d) => d.code.startsWith("worker-")));

  it("is reported once a file with other names changes, or is new", async () => {
    expect(await change(many, many)).toEqual([]);
    expect(await change(many, { ...many, owners: ["shop-team"] })).toEqual([error("worker-hostnames-many", "hostnames")]);
    expect(await change({ name: "other" }, many)).toEqual([error("worker-hostnames-many", "hostnames")]);
  });

  it("never on an address with its www or bare form, nor on the new form", async () => {
    expect(await change(many, { hostnames: ["www.example.com", "example.com"] })).toEqual([]);
    expect(await change(many, { hostname: "www.example.com", proxies: ["qa.example.net"] })).toEqual([]);
  });
});

describe("paths that share a login", () => {
  const file = (n: number) => ({ [API]: JSON.stringify({ name: "api", repo: "https://github.com/example-org/app", owners: ["admins"], hostname: "tools.example.com", access: { "*": { "/": ["everyone"], ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`/p${i}`, ["staff"]])), "/x": ["admins"] } } }) });
  it("are at most as many as one Access app takes", async () => {
    expect((await check(file(50))).filter((d) => d.code === "worker-login-paths")).toEqual([]);
    expect((await check(file(51))).filter((d) => d.code === "worker-login-paths")).toMatchObject([{ level: "error", path: "access", message: expect.stringMatching(/51 paths.*at most 50.*a path covers everything under it/) }]);
  });
});

describe("claude_connector", () => {
  const file = (rules: Record<string, string[]>, hostname = "tools.example.com") => ({ [API]: JSON.stringify({ name: "api", repo: "https://github.com/example-org/app", owners: ["admins"], hostname, access: { "*": rules }, claude_connector: true }) });
  const problems = async (files: Record<string, string>) => (await check(files)).filter((d) => d.code === "claude-connector");
  it.each([[{ "/": ["staff"] }], [{ "/": ["admins", "token:etl"] }], [{ "/": ["staff"], "/hooks": ["token:etl"], "/health": ["everyone"] }]])("accepts %j", async (rules) => {
    expect(await problems(file(rules as unknown as Record<string, string[]>))).toEqual([]);
  });
  it.each([
    ["an open root", { "/": ["everyone"] }, /staff, groups or people on "\/"/],
    ["machines only", { "/": ["token:etl"] }, /staff, groups or people on "\/"/],
    ["a second login on a path", { "/": ["staff"], "/admin": ["admins"] }, /\/admin.*a login of its own.*Claude's sign-in is for the one on "\/"/],
    ["a rule where the sign-in is found", { "/": ["staff"], "/.well-known/x": ["everyone"] }, /\/\.well-known\/x.*where a client looks up the sign-in/],
  ])("refuses %s, and says why", async (_, rules, message) => {
    expect(await problems(file(rules as unknown as Record<string, string[]>))).toMatchObject([{ level: "error", message: expect.stringMatching(message) }]);
  });
  it("needs a zone that keeps the login page", async () => {
    const account = (await exampleWith({}))["account.yaml"]!.replace("cloudflare:\n", "cloudflare:\n  login_zones: [example.net]\n");
    expect(await problems({ ...file({ "/": ["staff"] }), "account.yaml": account })).toMatchObject([{ level: "error", message: expect.stringContaining("cloudflare.login_zones") }]);
  });
});

describe("worker:<name> in a who-list", () => {
  const SHOP = "droplets/shop.example.com.yaml";
  const shop = (who: string, ssh = "admins") => ({ [SHOP]: `name: shop.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [${ssh}]\nweb:\n  access:\n    /: [staff]\n    /api: [${who}]\n` });
  const about = async (files: Record<string, string>) => (await checkAll(files)).filter((d) => d.code.includes("caller") || d.code === "ssh-web-only" || d.code === "owners-not-person");
  const site = worker({ hostname: "app.example.com", access: { "*": ["everyone"] } });

  it("takes a site's staging Worker, in a droplet's lists and a Worker file's, its own too", async () => {
    expect(await about({ ...site, ...shop("worker:api-staging") })).toEqual([]);
    expect(await about(worker({ hostname: "app.example.com", access: { "*": ["staff", "worker:api-staging"] } }))).toEqual([]);
  });

  it.each([
    ["a name no file stands for", "worker:other", site, /no Worker file.*worker:<name>-staging/],
    ["a staging name no file stands for", "worker:other-staging", site, /no Worker file workers\/other\.yaml/],
    ["the live Worker", "worker:api", site, /live Worker.*write worker:api-staging/],
    ["a live Worker without staging", "worker:api", worker(), /live Worker.*has no staging Worker.*token:<name>/],
    ["the staging Worker of a file that has none", "worker:api-staging", worker(), /has no staging Worker.*hostname.*token:<name>/],
  ])("refuses %s", async (_, who, files, message) => {
    expect(await about({ ...files, ...shop(who) })).toMatchObject([{ level: "error", code: "worker-caller", file: SHOP, path: 'web.access["/api"][0]', message: expect.stringMatching(message) }]);
  });

  it("is web only: not in ssh, not an owner", async () => {
    expect(await about({ ...site, ...shop("staff", "admins, worker:api-staging") })).toMatchObject([{ code: "ssh-web-only", message: expect.stringContaining("token:<name>") }]);
    expect(await about(worker({ owners: ["admins", "worker:api-staging"], hostname: "app.example.com" }))).toMatchObject([{ code: "owners-not-person" }]);
  });
});
