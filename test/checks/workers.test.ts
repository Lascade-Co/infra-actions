import { describe, expect, it } from "vitest";
import { checkConfig } from "../../src/checks/index.js";
import type { Diagnostic } from "../../src/core/diagnostics.js";
import { loadInfraFiles } from "../../src/core/loader.js";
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
  /** pattern -> who may reach "/". */
  access?: Record<string, string[]>;
}

/** One Worker file as [path, text]. JSON is YAML. */
function worker({ name = "api", owners = ["admins"], hostnames = ["api.example.com"], access = { "*": ["staff"] } }: Worker = {}): Record<string, string> {
  const blocks = Object.fromEntries(Object.entries(access).map(([p, who]) => [p, { "/": who }]));
  return { [`workers/${name}.yaml`]: JSON.stringify({ name, owners, hostnames, access: blocks }) };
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
