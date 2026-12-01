import { describe, expect, it } from "vitest";
import { buildSnapshot, parseSnapshot, renderSnapshot, sameDroplets } from "../../src/snapshot/index.js";
import { observedDroplet } from "../helpers.js";

const at = { takenAt: "2026-12-01T00:00:00.000Z", infraCommit: "abc1234" };

describe("snapshot", () => {
  it("maps observed droplets to snake_case fields, null for missing IPs and size", () => {
    const s = buildSnapshot(
      [
        observedDroplet("full.example.com", { id: 1, privateIpv4: "10.0.0.11", publicIpv4: "203.0.113.11", sizeSlug: "s-1vcpu-1gb" }),
        observedDroplet("bare.example.com", { id: 2, privateIpv4: undefined, publicIpv4: undefined }),
      ],
      new Set(),
      at,
    );
    expect(s.version).toBe(1);
    expect(s.taken_at).toBe(at.takenAt);
    expect(s.infra_commit).toBe("abc1234");
    const bare = s.droplets[0]!;
    const full = s.droplets[1]!;
    expect(full).toMatchObject({ id: 1, region: "nyc1", private_ipv4: "10.0.0.11", public_ipv4: "203.0.113.11", size: "s-1vcpu-1gb" });
    expect(bare).toMatchObject({ id: 2, private_ipv4: null, public_ipv4: null, size: null });
  });

  it("sorts droplets by name then id, and tags alphabetically", () => {
    const s = buildSnapshot(
      [
        observedDroplet("b", { id: 2, tags: ["z", "a"] }),
        observedDroplet("a", { id: 9, tags: ["z", "a"] }),
        observedDroplet("a", { id: 3, tags: ["z", "a"] }),
      ],
      new Set(),
      at,
    );
    expect(s.droplets.map((d) => d.name)).toEqual(["a", "a", "b"]);
    expect(s.droplets.map((d) => d.id)).toEqual([3, 9, 2]);
    expect(s.droplets[0]!.tags).toEqual(["a", "z"]);
  });

  it("marks managed from the file names, duplicates included", () => {
    const s = buildSnapshot(
      [
        observedDroplet("shop.example.com", { id: 1 }),
        observedDroplet("shop.example.com", { id: 2 }),
        observedDroplet("build-box", { id: 3 }),
      ],
      new Set(["shop.example.com"]),
      at,
    );
    expect(s.droplets.map((d) => [d.name, d.managed])).toEqual([
      ["build-box", false],
      ["shop.example.com", true],
      ["shop.example.com", true],
    ]);
  });

  it("sets infra_commit to null when not given", () => {
    expect(buildSnapshot([], new Set(), { takenAt: at.takenAt }).infra_commit).toBeNull();
  });

  it("renderSnapshot then parseSnapshot round-trips", () => {
    const s = buildSnapshot([observedDroplet("a", { id: 1, tags: ["x"] })], new Set(["a"]), at);
    const text = renderSnapshot(s);
    expect(text.endsWith("\n")).toBe(true);
    expect(parseSnapshot(text)).toEqual(s);
  });

  it("parseSnapshot rejects non-JSON, other versions and a missing or non-array droplets", () => {
    expect(parseSnapshot("not json")).toBeUndefined();
    expect(parseSnapshot('{"version":2,"droplets":[]}')).toBeUndefined();
    expect(parseSnapshot('{"version":1}')).toBeUndefined();
    expect(parseSnapshot('{"version":1,"droplets":{}}')).toBeUndefined();
    expect(parseSnapshot('{"version":1,"droplets":null}')).toBeUndefined();
  });

  it("sameDroplets ignores taken_at and infra_commit", () => {
    const d = [observedDroplet("a", { id: 1 })];
    const a = buildSnapshot(d, new Set(), at);
    const b = buildSnapshot(d, new Set(), { takenAt: "2027-01-01T00:00:00.000Z" });
    expect(sameDroplets(a, b)).toBe(true);
    const c = buildSnapshot([observedDroplet("a", { id: 1, publicIpv4: "203.0.113.99" })], new Set(), at);
    expect(sameDroplets(a, c)).toBe(false);
  });
});
