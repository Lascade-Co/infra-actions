import { readdirSync, readFileSync } from "fs";
import { join, relative, sep } from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { loadInfraFiles, type InfraFiles } from "../../src/core/loader.js";
import type { Health } from "../src/live/health";
import { buildTopology, CLOUDFLARE, pathOf, thickness, tunnelId, VISITORS, type Measured } from "../src/map/topology";
import { buildMap } from "../src/model/graph";
import { serviceOf, servicesOf } from "../src/model/services";

const EXAMPLES = fileURLToPath(new URL("../../examples/infra", import.meta.url));
const files: InfraFiles = {};
for (const e of readdirSync(EXAMPLES, { recursive: true, withFileTypes: true })) {
  if (e.isFile()) files[relative(EXAMPLES, join(e.parentPath, e.name)).split(sep).join("/")] = readFileSync(join(e.parentPath, e.name), "utf8");
}
const site = (name: string, extra = "") => `name: ${name}\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\nweb:\n  access:\n    /: [everyone]\n${extra}`;
Object.assign(files, {
  "droplets/big.example.com.yaml": site("big.example.com"),
  "droplets/small.example.com.yaml": site("small.example.com"),
  "droplets/db.big.example.com.yaml": "name: db.big.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\nallow:\n  droplet:\n    - from: big.example.com\n      ports: [\"5432/tcp\"]\n",
});
const loaded = loadInfraFiles(files);
if (!loaded.config) throw new Error(JSON.stringify(loaded.diagnostics));
const config = loaded.config;
const ok: Health = { tone: "ok", text: "OK" }, bad: Health = { tone: "bad", text: "Incident" };
const RATES: Record<string, Measured> = { "big.example.com": { rate: 1000, health: ok }, "small.example.com": { rate: 5, health: bad } };
const build = (rates = RATES) =>
  buildTopology({ model: buildMap(config, null), account: config.account, workers: config.workers, measure: (n) => rates[n] ?? { rate: null, health: { tone: "off", text: "Not monitored" } } });

describe("the network map", () => {
  const t = build();
  const region = config.account.digitalocean.regions.prod;
  it("sends requests from visitors through Cloudflare and the region's tunnel to each site", () => {
    const { nodes, edges } = pathOf(t, "big.example.com", () => true);
    expect([...nodes]).toEqual(expect.arrayContaining([VISITORS, CLOUDFLARE, tunnelId(region), "big.example.com", "db.big.example.com"]));
    expect(nodes.has("small.example.com")).toBe(false);
    expect(edges.has(`${tunnelId(region)}>big.example.com`)).toBe(true);
  });
  it("adds up what a shared line carries", () => {
    expect(t.nodes.get(tunnelId(region))!.rate).toBe(1005);
    expect(t.nodes.get(VISITORS)!.rate).toBe(1005);
  });
  it("a small service in trouble marks its own line, not the way in for everyone", () => {
    expect(t.edges.find((e) => e.to === "small.example.com" && e.kind === "traffic")!.health.tone).toBe("bad");
    expect(t.nodes.get(CLOUDFLARE)!.health.tone).toBe("ok");
    expect(build({ ...RATES, "small.example.com": { rate: 500, health: bad } }).nodes.get(CLOUDFLARE)!.health.tone).toBe("bad");
  });
  it("puts a private droplet beside the site that uses it, on a private line with its port", () => {
    expect(t.nodes.get("db.big.example.com")!.y).toBe(t.nodes.get("big.example.com")!.y);
    expect(t.edges).toContainEqual(expect.objectContaining({ from: "big.example.com", to: "db.big.example.com", kind: "private", how: "5432/tcp" }));
  });
  it("draws every line between boxes that exist, and no two boxes over each other", () => {
    for (const e of t.edges) expect(t.nodes.has(e.from) && t.nodes.has(e.to), e.id).toBe(true);
    const boxes = [...t.nodes.values()];
    for (const [i, a] of boxes.entries()) {
      for (const b of boxes.slice(i + 1)) {
        expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h, `${a.id} over ${b.id}`).toBe(false);
      }
    }
  });
  it("draws more requests thicker, and unmeasured thin", () => {
    expect(thickness(null)).toBeLessThan(thickness(10));
    expect(thickness(10)).toBeLessThan(thickness(10_000));
  });
});

it("a linked droplet belongs to its service, and an unmonitored one to none", () => {
  const services = [{ name: "a", kind: "droplet" as const, linked: ["b"] }, { name: "w", kind: "worker" as const, linked: [] }];
  expect(serviceOf(services, "b")?.name).toBe("a");
  expect(serviceOf(services, "w")).toBeUndefined();
  expect(serviceOf(servicesOf(config), "db.big.example.com")).toBeUndefined();
});
