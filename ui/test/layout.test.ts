import { readdirSync, readFileSync } from "fs";
import { join, relative, sep } from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { loadInfraFiles, type InfraFiles } from "../../src/core/loader.js";
import type { InfraConfig } from "../../src/core/model.js";
import type { Snapshot, SnapshotDroplet } from "../../src/snapshot/index.js";
import { buildMap, type MapModel } from "../src/model/graph";
import { layoutZones, lit, NODE_H, type Layout, type Zone } from "../src/map/layout";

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
let nextId = 1;
const snap = (name: string, region: string, managed: boolean): SnapshotDroplet => ({
  id: nextId++,
  name,
  region,
  private_ipv4: "10.0.0.2",
  public_ipv4: "203.0.113.2",
  size: "s-1vcpu-1gb",
  tags: [],
  managed,
});
const snapshotOf = (droplets: SnapshotDroplet[]): Snapshot => ({ version: 1, taken_at: "2026-11-30T08:00:00Z", infra_commit: null, droplets });

const contains = (z: Zone, p: { x: number; y: number; w: number }): boolean =>
  p.x - p.w / 2 >= z.x && p.x + p.w / 2 <= z.x + z.w && p.y - NODE_H / 2 >= z.y && p.y + NODE_H / 2 <= z.y + z.h;
const zoneOf = (l: Layout, name: string): Zone => {
  const p = l.pos.get(name)!;
  const hits = l.zones.filter((z) => contains(z, p));
  expect(hits.length, name).toBe(1);
  return hits[0]!;
};
const DROPLET = (name: string, rest = ""): [string, string] => [`droplets/${name}.yaml`, `name: ${name}\n${/^env:/m.test(rest) ? "" : "env: prod\n"}ssh: [admins]\n${rest}`];

describe("layoutZones", () => {
  it("zones follow snapshot regions", () => {
    const account = base["account.yaml"]!
      .replace("internal: blr1", "internal: sfo3")
      .replace(/^( +)blr1: .*\n/m, (line, indent: string) => `${line}${indent}sfo3: 00000000-0000-4000-8000-000000000003\n`);
    const c = load({ "account.yaml": account });
    const s = snapshotOf([
      snap("db.example.com", "nyc1", true),
      snap("shop.example.com", "nyc1", true),
      snap("worker.example.com", "nyc1", true),
      snap("worker-2.example.com", "nyc1", true),
      snap("staging-shop.example.com", "sfo3", true),
      snap("tools.example.net", "sfo3", true),
      snap("old.example.com", "blr1", false),
    ]);
    const m = buildMap(c, s);
    const l = layoutZones(m, c.account, false);
    expect(l.zones.map((z) => [z.key, z.kind])).toEqual([
      ["nyc1", "region"],
      ["sfo3", "region"],
      ["nofile", "nofile"],
    ]);
    const [nyc, sfo] = l.zones;
    expect(nyc!.subtitle).toContain("prod");
    expect(nyc!.subtitle).not.toContain("internal");
    expect(sfo!.subtitle).toContain("internal");
    expect(sfo!.subtitle).not.toContain("prod");
    // staging-shop's env maps to blr1, but it goes by its real region.
    expect(zoneOf(l, "staging-shop.example.com").key).toBe("sfo3");
    expect(zoneOf(l, "old.example.com").key).toBe("nofile");
    expect(zoneOf(l, "worker-2.example.com").key).toBe("nyc1");
  });

  it("layout without snapshot uses env zones", () => {
    // Each member goes by its own env, so a cluster can be split across zones.
    const c = load({
      ...Object.fromEntries([DROPLET("a-worker.example.com", "env: staging\nswarm:\n  cluster: jobs\n")]),
    });
    const m = buildMap(c, null);
    const l = layoutZones(m, c.account, false);
    expect(l.zones.map((z) => [z.key, z.kind])).toEqual([
      ["nyc1", "region"],
      ["blr1", "region"],
    ]);
    expect(l.zones[1]!.subtitle).toContain("staging");
    expect(l.zones[1]!.subtitle).toContain("internal");
    expect(zoneOf(l, "worker-2.example.com").key).toBe(zoneOf(l, "worker.example.com").key);
    expect(zoneOf(l, "worker.example.com").key).toBe("nyc1");
    expect(zoneOf(l, "a-worker.example.com").key).toBe("blr1");
    expect(zoneOf(l, "tools.example.net").key).toBe("blr1");
    // The swarm is drawn as one cluster box per zone its members are in.
    expect(l.clusters.map((b) => b.cluster)).toEqual(["jobs", "jobs"]);
  });

  it("tunnel connectors get a row of their own above the other loose droplets", () => {
    const c = load(Object.fromEntries([DROPLET("tunnel-1.example.com", "tunnel: nyc1\n"), DROPLET("tunnel-2.example.com", "tunnel: nyc1\n")]));
    const m = buildMap(c, null);
    const l = layoutZones(m, c.account, false);
    const y = (n: string): number => l.pos.get(n)!.y;
    expect(y("tunnel-1.example.com")).toBe(y("tunnel-2.example.com"));
    for (const n of ["shop.example.com", "db.example.com"]) expect(y(n)).toBeGreaterThan(y("tunnel-1.example.com"));
  });

  it("every node gets a position", () => {
    const c = load();
    const m = buildMap(c, snapshotOf([snap("old.example.com", "nyc1", false), snap("older.example.com", "sfo3", false)]));
    const l = layoutZones(m, c.account, true);
    expect(l.pos.size).toBe(m.nodes.length);
    for (const n of m.nodes) zoneOf(l, n.name);
  });

  it("zone width is 620 in portrait and 760 otherwise", () => {
    const c = load();
    const m = buildMap(c, null);
    expect(layoutZones(m, c.account, true).zones.every((z) => z.w === 620)).toBe(true);
    expect(layoutZones(m, c.account, false).zones.every((z) => z.w === 760)).toBe(true);
  });

  it("no overlaps within a zone", () => {
    const extra: Record<string, string> = {};
    for (let i = 0; i < 40; i++) {
      const name = `n${String(i).padStart(2, "0")}${"x".repeat(i % 7)}.example.com`;
      const env = ["prod", "staging", "internal"][i % 3];
      const swarm = i < 6 ? `swarm:\n  cluster: big\n${i === 0 ? "  role: manager\n" : ""}` : "";
      const [path, text] = DROPLET(name, `env: ${env}\n${swarm}`);
      extra[path] = text;
    }
    const c = load(extra);
    // The swarm's members span envs, so its box is split across zones.
    expect(buildMap(c, null).clusters.get("big")).toHaveLength(6);
    const unmanaged = Array.from({ length: 25 }, (_, i) => snap(`legacy-${i}${"y".repeat(i % 9)}.example.com`, "nyc1", false));
    const check = (m: MapModel, portrait: boolean): void => {
      const l = layoutZones(m, c.account, portrait);
      expect(l.pos.size).toBe(m.nodes.length);
      const boxes = [...l.pos].map(([name, p]) => ({ name, zone: zoneOf(l, name).key, x0: p.x - p.w / 2, x1: p.x + p.w / 2, y0: p.y - NODE_H / 2, y1: p.y + NODE_H / 2 }));
      for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          const a = boxes[i]!, b = boxes[j]!;
          if (a.zone !== b.zone) continue;
          const overlap = a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
          expect(overlap, `${a.name} / ${b.name}`).toBe(false);
        }
      }
      // Loose droplets stay out of cluster boxes.
      for (const box of l.clusters) {
        const members = new Set(m.clusters.get(box.cluster));
        for (const b of boxes) {
          if (members.has(b.name)) continue;
          const inside = b.x0 < box.x + box.w && box.x < b.x1 && b.y0 < box.y + box.h && box.y < b.y1;
          expect(inside, `${b.name} in swarm ${box.cluster}`).toBe(false);
        }
      }
    };
    for (const portrait of [true, false]) {
      check(buildMap(c, null), portrait);
      check(buildMap(c, snapshotOf(unmanaged)), portrait);
    }
  });
});

describe("lit", () => {
  const m = buildMap(load(), null);
  it("a port lights only the callers declared on it", () => {
    const l = lit(m, "shop.example.com", "8080/tcp");
    expect([...l.nodes].sort()).toEqual(["shop.example.com", "worker.example.com"]);
    expect(l.edges.map((e) => e.from)).toEqual(["worker.example.com"]);
    expect([...lit(m, "shop.example.com", "80/tcp").nodes]).toEqual(["shop.example.com"]);
  });

  it("a range caller is lit on every port it covers, and a range lights the ports inside it", () => {
    const DB = "droplets/db.example.com.yaml";
    const db = base[DB]!.replace("ports: [5432/tcp]\n    - from: worker", "ports: [5432/tcp, 9000/tcp]\n    - from: worker");
    expect(db).toContain("9000/tcp]");
    const m2 = buildMap(load({ [DB]: db }), null);
    // worker.example.com declares 9000-9001/tcp, shop.example.com declares 9000/tcp.
    const l = lit(m2, "db.example.com", "9000/tcp");
    expect([...l.nodes].sort()).toEqual(["db.example.com", "shop.example.com", "worker.example.com"]);
    expect(l.edges.map((e) => e.from).sort()).toEqual(["shop.example.com", "worker.example.com"]);
    // The range row lists the single port inside it too: closing the range would cut shop's 9000.
    expect([...lit(m2, "db.example.com", "9000-9001/tcp").nodes].sort()).toEqual(["db.example.com", "shop.example.com", "worker.example.com"]);
  });

  it("no port lights callers, callees and swarm peers", () => {
    const w = lit(m, "worker.example.com", null);
    expect([...w.nodes].sort()).toEqual(["db.example.com", "shop.example.com", "worker-2.example.com", "worker.example.com"]);
    expect([...w.out].sort()).toEqual(["db.example.com", "shop.example.com"]);
    expect(lit(m, "worker.example.com", "5432/tcp").nodes.has("worker-2.example.com")).toBe(false);
    expect(lit(m, "worker.example.com", "7946/udp").nodes.has("worker-2.example.com")).toBe(true);
  });
  it("droplet callers light up with no port picked, never on a port", () => {
    const SHOP = "droplets/shop.example.com.yaml";
    const shop = base[SHOP]!.replace(/^ {4}\/api\/jobs:.*\n/m, "").replace("/internal: [staff]", "/internal: [staff, droplet:caller.example.com]");
    const m2 = buildMap(load({ [SHOP]: shop, "droplets/caller.example.com.yaml": "name: caller.example.com\nenv: prod\nssh: [admins]\n" }), null);
    const web = m2.webEdges.find((e) => e.from === "caller.example.com")!;
    const c = lit(m2, "caller.example.com", null);
    expect(c.web).toEqual([web]);
    expect(c.out.has("shop.example.com")).toBe(true);
    expect(c.edges).toEqual([]);
    const s = lit(m2, "shop.example.com", null);
    expect(s.web).toEqual([web]);
    expect(s.nodes.has("caller.example.com")).toBe(true);
    // The site's origin port lists the tunnel, not the droplet caller.
    const p = lit(m2, "shop.example.com", "80/tcp");
    expect(p.web).toEqual([]);
    expect(p.nodes.has("caller.example.com")).toBe(false);
  });
});
