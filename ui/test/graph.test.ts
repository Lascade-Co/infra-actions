import { readdirSync, readFileSync } from "fs";
import { join, relative, sep } from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { loadInfraFiles, type InfraFiles } from "../../src/core/loader.js";
import type { InfraConfig } from "../../src/core/model.js";
import type { Snapshot } from "../../src/snapshot/index.js";
import { buildMap, connectorsFor, dropletCallers, inboundByPort, nothingReachesIt, outbound, portVerdict, servedBy, webInbound, webOutbound } from "../src/model/graph";

const EXAMPLES = fileURLToPath(new URL("../../examples/infra", import.meta.url));
const base: InfraFiles = {};
for (const e of readdirSync(EXAMPLES, { recursive: true, withFileTypes: true })) {
  if (e.isFile()) base[relative(EXAMPLES, join(e.parentPath, e.name)).split(sep).join("/")] = readFileSync(join(e.parentPath, e.name), "utf8");
}
function load(extra: Record<string, string | null> = {}): InfraConfig {
  const files = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    if (v === null) delete files[k];
    else files[k] = v;
  }
  const r = loadInfraFiles(files);
  if (!r.config) throw new Error(JSON.stringify(r.diagnostics));
  return r.config;
}
const ports = (c: InfraConfig, name: string) => inboundByPort(buildMap(c, null), name);
const SHOP = "droplets/shop.example.com.yaml";

describe("buildMap", () => {
  it("site port follows origin", () => {
    // examples' shop origin is http://{ip}:80
    const p = ports(load(), "shop.example.com");
    expect(p.find(([port]) => port === "80/tcp")![1].some((c) => c.kind === "site")).toBe(true);
    expect(p.some(([port]) => port === "443/tcp")).toBe(false);
  });

  it("site port defaults to 443 without an origin", () => {
    const text = base[SHOP]!.replace(/^ {2}origin:.*\n/m, "");
    const p = ports(load({ [SHOP]: text }), "shop.example.com");
    expect(p.find(([port]) => port === "443/tcp")![1].some((c) => c.kind === "site")).toBe(true);
  });

  it("ssh always on 22", () => {
    const m = buildMap(load(), null);
    for (const n of m.nodes) expect(inboundByPort(m, n.name).find(([p]) => p === "22/tcp")![1].some((c) => c.kind === "ssh")).toBe(true);
  });

  it("swarm ports by role", () => {
    const m = buildMap(load(), null);
    expect(m.clusters.get("jobs")).toEqual(["worker.example.com", "worker-2.example.com"]);
    const mgr = inboundByPort(m, "worker.example.com").map(([p]) => p);
    const wrk = inboundByPort(m, "worker-2.example.com").map(([p]) => p);
    expect(mgr).toContain("2377/tcp");
    expect(wrk).not.toContain("2377/tcp");
    for (const p of ["7946/tcp", "7946/udp", "4789/udp"]) expect([mgr, wrk].every((l) => l.includes(p))).toBe(true);
    const peers = inboundByPort(m, "worker.example.com").find(([p]) => p === "2377/tcp")![1][0]!.peers;
    expect(peers).toEqual(["worker-2.example.com"]);
  });

  it("ports sort numerically, udp after tcp", () => {
    const order = ports(load(), "worker-2.example.com").map(([p]) => p);
    expect(order.indexOf("7946/tcp")).toBeLessThan(order.indexOf("7946/udp"));
    expect(order.indexOf("22/tcp")).toBeLessThan(order.indexOf("4789/udp"));
    expect(order.indexOf("4789/udp")).toBeLessThan(order.indexOf("7946/tcp"));
  });

  it("nothing reaches a droplet with only ssh", () => {
    const c = load({ "droplets/lonely.example.com.yaml": "name: lonely.example.com\nenv: prod\nssh: [admins]\n" });
    expect(nothingReachesIt(buildMap(c, null), "lonely.example.com")).toBe(true);
  });

  it("outbound caller is reached", () => {
    const m = buildMap(load(), null);
    expect(nothingReachesIt(m, "shop.example.com")).toBe(false);
    expect(nothingReachesIt(m, "worker.example.com")).toBe(false);
    expect(outbound(m, "worker.example.com").map((e) => e.to)).toContain("shop.example.com");
    // a droplet that only calls another is not "nothing reaches it" either
    const c = load({
      "droplets/caller.example.com.yaml": "name: caller.example.com\nenv: prod\nssh: [admins]\n",
      [SHOP]: base[SHOP]!.replace("from: worker.example.com", "from: caller.example.com"),
    });
    expect(nothingReachesIt(buildMap(c, null), "caller.example.com")).toBe(false);
  });

  it("unknown caller is listed not drawn", () => {
    const c = load({ [SHOP]: base[SHOP]!.replace("from: worker.example.com", "from: ghost.example.com") });
    const m = buildMap(c, null);
    const callers = inboundByPort(m, "shop.example.com").find(([p]) => p === "8080/tcp")![1];
    expect(callers[0]).toMatchObject({ kind: "droplet", name: "ghost.example.com", known: false });
    expect(m.edges.find((e) => e.from === "ghost.example.com")!.known).toBe(false);
    expect(m.nodes.some((n) => n.name === "ghost.example.com")).toBe(false);
  });

  it("snapshot adds unmanaged droplets", () => {
    const snapshot: Snapshot = {
      version: 1,
      taken_at: "2026-01-01T00:00:00Z",
      infra_commit: null,
      droplets: [
        { id: 1, name: "stray.example.com", region: "sfo3", private_ipv4: "10.0.0.9", public_ipv4: null, size: null, tags: [], managed: false },
        { id: 2, name: "shop.example.com", region: "nyc1", private_ipv4: null, public_ipv4: null, size: null, tags: [], managed: true },
      ],
    };
    const m = buildMap(load(), snapshot);
    expect(m.nodes.find((n) => n.name === "stray.example.com")).toMatchObject({ managed: false, region: "sfo3" });
    expect(m.nodes.find((n) => n.name === "shop.example.com")!.snap!.id).toBe(2);
    expect(nothingReachesIt(m, "stray.example.com")).toBe(false);
  });

  it("region comes from env without a snapshot", () => {
    const c = load({ "droplets/worker-2.example.com.yaml": "name: worker-2.example.com\nenv: prod\nssh: [admins]\nswarm:\n  cluster: jobs\n  role: worker\n" });
    const m = buildMap(c, null);
    expect(m.nodes.find((n) => n.name === "worker-2.example.com")!.region).toBe(c.account.digitalocean.regions.prod);
  });
});

describe("tunnel connectors", () => {
  const files = {
    "droplets/tunnel-1.example.com.yaml": "name: tunnel-1.example.com\nenv: prod\nssh: [admins]\ntunnel: nyc1\n",
    "droplets/tunnel-2.example.com.yaml": "name: tunnel-2.example.com\nenv: prod\nssh: [admins]\ntunnel: nyc1\n",
  };
  const BOTH = ["tunnel-1.example.com", "tunnel-2.example.com"];

  it("are the droplets whose file names the region, and are never Nothing reaches it", () => {
    const m = buildMap(load(files), null);
    expect(connectorsFor(m, "nyc1")).toEqual(BOTH);
    expect(connectorsFor(m, "blr1")).toEqual([]);
    for (const n of BOTH) expect(nothingReachesIt(m, n)).toBe(false);
  });

  it("serve the other droplets with a file in their region, by real region when there is a snapshot", () => {
    const names = (m: ReturnType<typeof buildMap>) => servedBy(m, BOTH[0]!).map((n) => n.name);
    const m = buildMap(load(files), null);
    expect(names(m)).toContain("shop.example.com");
    expect(names(m)).toContain(BOTH[1]);
    expect(names(m)).not.toContain(BOTH[0]);
    expect(names(m)).not.toContain("tools.example.net"); // internal: blr1
    expect(servedBy(m, "shop.example.com")).toEqual([]);
    const moved = { id: 1, name: "tools.example.net", region: "nyc1", private_ipv4: null, public_ipv4: null, size: null, tags: [], managed: true };
    const stray = { ...moved, id: 2, name: "stray.example.com", managed: false };
    const real = names(buildMap(load(files), { version: 1, taken_at: "2026-11-30T08:00:00Z", infra_commit: null, droplets: [moved, stray] }));
    expect(real).toContain("tools.example.net");
    expect(real).not.toContain("stray.example.com");
  });

  it("are what a droplet's site and SSH come in through; nothing is claimed when no file declares one", () => {
    const via = (m: ReturnType<typeof buildMap>, name: string) => inboundByPort(m, name).flatMap(([, c]) => c.filter((x) => x.via).map((x) => [x.kind, x.via]));
    const m = buildMap(load(files), null);
    expect(via(m, "shop.example.com")).toEqual(expect.arrayContaining([["ssh", BOTH], ["site", BOTH]]));
    expect(via(m, "tools.example.net")).toEqual([]);
    expect(via(buildMap(load(), null), "shop.example.com")).toEqual([]);
  });
});

describe("ranges", () => {
  const withAllow = (allow: string, origin?: string) => {
    let text = base[SHOP]!.replace(/^allow:[\s\S]*$/m, allow);
    if (origin) text = text.replace(/^ {2}origin:.*$/m, `  origin: ${origin}`);
    return buildMap(load({ [SHOP]: text }), null);
  };
  const rows = (m: ReturnType<typeof buildMap>) => new Map(inboundByPort(m, "shop.example.com"));

  it("ip range over 22 and the origin port shows in those rows and keeps its own", () => {
    const r = rows(withAllow("allow:\n  ip:\n    - from: 203.0.113.0/24\n      ports: [20-90/tcp]\n"));
    for (const p of ["22/tcp", "80/tcp", "20-90/tcp"]) expect(r.get(p)!.some((c) => c.kind === "ip")).toBe(true);
    const v = portVerdict(r.get("22/tcp")!);
    expect(v.keep).toBe(true);
    expect(v.text).toContain("plus 1 declared caller");
  });

  it("droplet range is listed under covered ports of the same protocol only", () => {
    const r = rows(withAllow("allow:\n  droplet:\n    - from: worker.example.com\n      ports: [70-90/udp]\n"));
    expect(r.get("80/tcp")!.some((c) => c.kind === "droplet")).toBe(false);
    expect(r.get("70-90/udp")!.some((c) => c.kind === "droplet")).toBe(true);
  });

  it("a range row keeps open when it covers ssh and the site port", () => {
    const r = rows(withAllow("allow:\n  ip:\n    - from: 203.0.113.0/24\n      ports: [20-90/tcp]\n"));
    const range = r.get("20-90/tcp")!;
    expect(range.some((c) => c.kind === "ssh")).toBe(true);
    expect(range.some((c) => c.kind === "site")).toBe(true);
    expect(portVerdict(range).keep).toBe(true);
  });

  it("overlapping ranges merge their callers, and only what each range contains", () => {
    const r = rows(
      withAllow(
        "allow:\n  ip:\n    - from: 203.0.113.0/24\n      ports: [20-30/tcp]\n  droplet:\n    - from: worker.example.com\n      ports: [25-40/tcp]\n",
      ),
    );
    const a = r.get("20-30/tcp")!;
    const b = r.get("25-40/tcp")!;
    expect(a.some((c) => c.kind === "droplet" && c.name === "worker.example.com")).toBe(true);
    expect(b.some((c) => c.kind === "ip" && c.name === "203.0.113.0/24")).toBe(true);
    expect(a.some((c) => c.kind === "ssh")).toBe(true);
    expect(b.some((c) => c.kind === "ssh")).toBe(false);
    // the site's port 80 is in neither range
    for (const l of [a, b]) expect(l.some((c) => c.kind === "site")).toBe(false);
    // each caller once
    expect(a.filter((c) => c.kind === "ip").length).toBe(1);
  });

  it("a range row covering swarm ports keeps open", () => {
    const m = buildMap(
      load({ "droplets/worker-2.example.com.yaml": base["droplets/worker-2.example.com.yaml"]!.replace("allow:\n", "allow:\n  ip:\n    - from: 203.0.113.0/24\n      ports: [7000-8000/udp]\n") }),
      null,
    );
    const r = new Map(inboundByPort(m, "worker-2.example.com"));
    expect(r.get("7000-8000/udp")!.some((c) => c.kind === "swarm")).toBe(true);
    expect(portVerdict(r.get("7000-8000/udp")!).keep).toBe(true);
  });

  it("non-default https origin port", () => {
    const r = rows(withAllow("allow: {}\n", "https://{ip}:8443"));
    expect(r.get("8443/tcp")!.some((c) => c.kind === "site")).toBe(true);
    expect(r.has("443/tcp")).toBe(false);
  });
});

describe("portVerdict", () => {
  it("verdict keeps system ports", () => {
    expect(portVerdict([{ kind: "site", name: "Cloudflare tunnel → site" }]).keep).toBe(true);
  });
  it("keeps for ssh, swarm and mixed system plus declared", () => {
    expect(portVerdict([{ kind: "ssh", name: "Cloudflare SSH" }]).keep).toBe(true);
    expect(portVerdict([{ kind: "swarm", name: "swarm jobs peers" }]).keep).toBe(true);
    const v = portVerdict([{ kind: "site", name: "s" }, { kind: "ip", name: "203.0.113.1/32" }]);
    expect(v.keep).toBe(true);
    expect(v.text).toContain("plus 1 declared caller");
  });
  it("verdict lists declared callers", () => {
    const v = portVerdict([
      { kind: "droplet", name: "a.example.com" },
      { kind: "droplet", name: "b.example.com" },
    ]);
    expect(v.keep).toBe(false);
    expect(v.text).toContain("allow:");
    expect(v.text).toContain("Check live traffic");
    expect(v.text).toContain("2 declared callers");
  });
});

describe("droplet callers (web edges)", () => {
  const CALLER = "droplets/caller.example.com.yaml";
  const caller = "name: caller.example.com\nenv: prod\nssh: [admins]\n";
  // The examples' shop without its own droplet caller (/api/jobs), so these fixtures stand alone.
  const shop = base[SHOP]!.replace(/^ {4}\/api\/jobs:.*\n/m, "");
  // shop names caller.example.com on two paths and a droplet with no file.
  const shopWithCallers = shop.replace("/internal: [staff]", "/internal: [staff, droplet:caller.example.com]").replace(
    "/api/partner: [ip:198.51.100.0/24",
    "/api/partner: [droplet:ghost.example.com, droplet:caller.example.com, ip:198.51.100.0/24",
  );

  it("one web edge per caller and site, paths in file order and once each, known when the caller has a file", () => {
    const m = buildMap(load({ [CALLER]: caller, [SHOP]: shopWithCallers }), null);
    expect(m.webEdges).toEqual([
      { from: "caller.example.com", to: "shop.example.com", paths: ["/internal", "/api/partner"], known: true },
      { from: "ghost.example.com", to: "shop.example.com", paths: ["/api/partner"], known: false },
    ]);
    expect(webOutbound(m, "caller.example.com").map((e) => e.to)).toEqual(["shop.example.com"]);
    expect(webInbound(m, "shop.example.com").map((e) => e.from)).toEqual(["caller.example.com", "ghost.example.com"]);
  });

  it("web edges stay out of edges, inboundByPort and the port verdicts", () => {
    const plain = buildMap(load({ [CALLER]: caller, [SHOP]: shop }), null);
    const withWeb = buildMap(load({ [CALLER]: caller, [SHOP]: shopWithCallers }), null);
    expect(withWeb.edges).toEqual(plain.edges);
    expect(outbound(withWeb, "caller.example.com")).toEqual([]);
    // The site caller's note quotes the who-lists, so compare everything but notes.
    const view = (m: ReturnType<typeof buildMap>, name: string) =>
      inboundByPort(m, name).map(([port, callers]) => [port, callers.map((c) => `${c.kind}:${c.name}`), portVerdict(callers)]);
    for (const n of ["shop.example.com", "caller.example.com"]) expect(view(withWeb, n)).toEqual(view(plain, n));
    expect(inboundByPort(withWeb, "caller.example.com").flatMap(([, c]) => c).some((c) => c.kind === "droplet")).toBe(false);
  });

  it("a droplet that only calls a site through droplet: is not Nothing reaches it", () => {
    expect(nothingReachesIt(buildMap(load({ [CALLER]: caller, [SHOP]: shop }), null), "caller.example.com")).toBe(true);
    expect(nothingReachesIt(buildMap(load({ [CALLER]: caller, [SHOP]: shopWithCallers }), null), "caller.example.com")).toBe(false);
  });

  it("a site may name itself: kept as an edge, but not its own caller or callee", () => {
    const text = shop.replace("/internal: [staff]", "/internal: [staff, droplet:shop.example.com]");
    const m = buildMap(load({ [SHOP]: text }), null);
    expect(m.webEdges).toEqual([{ from: "shop.example.com", to: "shop.example.com", paths: ["/internal"], known: true }]);
    expect(webInbound(m, "shop.example.com")).toEqual([]);
    expect(webOutbound(m, "shop.example.com")).toEqual([]);
  });

  it("the examples: the worker calls the shop's /api/jobs through Cloudflare, with no firewall rule for it", () => {
    const m = buildMap(load(), null);
    expect(m.webEdges).toContainEqual({ from: "worker.example.com", to: "shop.example.com", paths: ["/api/jobs"], known: true });
    expect(inboundByPort(m, "shop.example.com").flatMap(([, c]) => c).filter((c) => c.kind === "droplet").map((c) => c.name)).toEqual(
      m.edges.filter((e) => e.to === "shop.example.com").map((e) => e.from),
    );
  });

  it("dropletCallers skips entries that don't parse and other kinds", () => {
    expect(
      dropletCallers([
        { path: "/", who: ["everyone", "droplet:Bad", "ip:203.0.113.9"] },
        { path: "/api", who: ["droplet:a.example.com", "droplet:b.example.com"] },
        { path: "/x", who: ["droplet:a.example.com", "droplet:a.example.com"] },
      ]),
    ).toEqual([
      { name: "a.example.com", paths: ["/api", "/x"] },
      { name: "b.example.com", paths: ["/api"] },
    ]);
  });
});
