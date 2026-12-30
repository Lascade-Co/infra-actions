import { describe, expect, it } from "vitest";
import { flattenName, isOneLevel } from "../../src/core/naming.js";
import { canonicalCidr, formatPort, formatWho, formatWhoEntry, isPersonEntry, normPath, parseCidr, parsePort, parseWho, parseWhoEntry, ValueError } from "../../src/core/values.js";

const ZONES = ["example.com", "example.net", "sub.example.net"];

describe("flattenName (ported from infra-sync)", () => {
  it("flattens multi-level names and builds ssh-/vpc- names", () => {
    expect(flattenName("staging.app.example.com", ZONES)).toEqual({
      ok: true,
      zone: "example.com",
      label: "staging-app",
      sshHostname: "ssh-staging-app.example.com",
      vpcHostname: "vpc-staging-app.example.com",
    });
  });
  it("uses the longest zone suffix on a dot boundary", () => {
    expect(flattenName("a.sub.example.net", ZONES)).toMatchObject({ ok: true, zone: "sub.example.net", label: "a" });
    expect(flattenName("app.notexample.com", ZONES)).toMatchObject({ ok: false });
  });
  it("reports names it can't manage, never guesses", () => {
    expect(flattenName("Build-Box", ZONES)).toMatchObject({ ok: false, reason: expect.stringContaining("uppercase") });
    expect(flattenName("build-box", ZONES)).toMatchObject({ ok: false, reason: expect.stringContaining("not a domain in any account zone") });
    expect(flattenName("example.com", ZONES)).toMatchObject({ ok: false, reason: expect.stringContaining("apex") });
    expect(flattenName("x.example.com.new", ZONES)).toMatchObject({ ok: false });
    expect(flattenName(`${"a".repeat(60)}.example.com`, ZONES)).toMatchObject({ ok: false, reason: expect.stringContaining("63") });
  });
  it("knows one-level names", () => {
    expect(isOneLevel("shop.example.com", ZONES)).toBe(true);
    expect(isOneLevel("staging.shop.example.com", ZONES)).toBe(false);
  });
});

describe("parsePort", () => {
  it("parses single ports and ranges with protocol", () => {
    expect(parsePort("8443/tcp")).toEqual({ from: 8443, to: 8443, protocol: "tcp", raw: "8443/tcp" });
    expect(parsePort("9000-9001/udp")).toMatchObject({ from: 9000, to: 9001, protocol: "udp" });
    expect(formatPort(parsePort("9000-9001/udp"))).toBe("9000-9001/udp");
  });
  it.each(["8443", "8443/TCP", "0/tcp", "70000/tcp", "9001-9000/tcp", "22/icmp", "a/tcp"])("rejects %s", (p) => {
    expect(() => parsePort(p)).toThrow(ValueError);
  });
});

describe("parseCidr", () => {
  it("normalises bare addresses and keeps prefixes", () => {
    expect(parseCidr("203.0.113.9")).toBe("203.0.113.9/32");
    expect(parseCidr("198.51.100.0/24")).toBe("198.51.100.0/24");
    expect(parseCidr("2001:DB8::1")).toBe("2001:db8::1/128");
  });
  it.each(["300.1.1.1", "192.0.2.1/33", "192.0.2.1/24/1", "example.com", ""])("rejects %s", (v) => {
    expect(() => parseCidr(v)).toThrow(ValueError);
  });
});

describe("parseWho", () => {
  it("parses staff, service tokens, groups and emails (decision 38)", () => {
    expect(parseWho("staff")).toEqual({ kind: "staff" });
    expect(parseWho("service-token:etl")).toEqual({ kind: "service-token", name: "etl" });
    expect(parseWho("db-team")).toEqual({ kind: "group", name: "db-team" });
    expect(parseWho("Dev@Example.com")).toEqual({ kind: "email", email: "dev@example.com" });
    expect(formatWho({ kind: "service-token", name: "etl" })).toBe("service-token:etl");
    expect(formatWho({ kind: "group", name: "admins" })).toBe("admins");
    expect(formatWho({ kind: "email", email: "a@example.com" })).toBe("a@example.com");
  });
  it.each(["service-token:", "service-token:ETL", "Admins", "a@b"])("rejects %s", (v) => {
    expect(() => parseWho(v)).toThrow(ValueError);
  });
  it("says what to write instead of everyone, ip: and token:", () => {
    expect(() => parseWho("everyone")).toThrow(/can't reach a private port/);
    expect(() => parseWho("ip:192.0.2.1")).toThrow(/allow\.ip/);
    expect(() => parseWho("token:etl")).toThrow(/service-token:etl/);
  });
  it("refuses a droplet caller, which is web only (decision 39)", () => {
    expect(() => parseWho("droplet:worker-1.example.com")).toThrow(/web only/);
  });
});

describe("parseWhoEntry: a staging Worker", () => {
  it("parses worker:<name>, formats it back, and needs no person", () => {
    const w = parseWhoEntry("worker:shop-staging");
    expect(w).toEqual({ kind: "worker", name: "shop-staging" });
    expect(formatWhoEntry(w)).toBe("worker:shop-staging");
    expect(isPersonEntry(w)).toBe(false);
  });
  it.each(["worker:", "worker:Shop", "worker:shop.example.com", "worker:-x"])("rejects %s", (v) => expect(() => parseWhoEntry(v)).toThrow(/worker: takes the name of a staging Worker/));
  it("is refused in allow.tunnel, with what to write instead", () => expect(() => parseWho("worker:shop-staging")).toThrow(/web only.*service-token:<name>/));
});

describe("parseWhoEntry: droplet callers (decision 39)", () => {
  it("parses droplet:<name> and formats it back", () => {
    const w = parseWhoEntry("droplet:worker-1.example.com");
    expect(w).toEqual({ kind: "droplet", name: "worker-1.example.com" });
    expect(formatWhoEntry(w)).toBe("droplet:worker-1.example.com");
  });
  it.each(["droplet:", "droplet:Worker.example.com", "droplet:worker", "droplet:192.0.2.1/32x"])("rejects %s", (v) => {
    expect(() => parseWhoEntry(v)).toThrow(/droplet: takes the name of a droplet file/);
  });
  it("lists droplet:<name> among the entries it takes", () => {
    expect(() => parseWhoEntry("Not A Name")).toThrow(/droplet:<name>/);
  });
});

describe("canonicalCidr", () => {
  it.each([
    ["192.0.2.10", "192.0.2.10/32"],
    ["198.51.100.0/24", "198.51.100.0/24"],
    ["2001:DB8:0:0:0:0:0:1", "2001:db8::1/128"],
    ["2001:0db8:0000:0000:0001:0000:0000:0001", "2001:db8::1:0:0:1/128"],
    ["2001:db8:0:1:1:1:1:1", "2001:db8:0:1:1:1:1:1/128"],
    ["2001:db8::/32", "2001:db8::/32"],
    ["::1", "::1/128"],
    ["::", "::/128"],
    ["fe80::", "fe80::/128"],
  ])("%s -> %s", (v, want) => {
    expect(canonicalCidr(v)).toBe(want);
  });
  it.each(["2001:db8::1::2", "1:2:3:4:5:6:7:8:9", "1:2:3", "12345::1"])("rejects %s", (v) => {
    expect(() => canonicalCidr(v)).toThrow(ValueError);
  });
});

describe("normPath", () => {
  it("lowercases and drops trailing slashes", () => {
    expect(normPath("/Admin/")).toBe("/admin");
    expect(normPath("/")).toBe("");
  });
});
