import { describe, expect, it } from "vitest";
import { loadInfraFiles } from "../../src/core/loader.js";
import type { AccountConfig } from "../../src/core/model.js";
import { desiredAccess, formatWhoEntry, parseWhoEntry } from "../../src/core/values.js";
import { resolvedWho, whoProblem } from "../../src/core/who.js";
import { exampleWith } from "../helpers.js";

const load = async (extra: string) => {
  const files = await exampleWith({});
  return loadInfraFiles({ ...files, "account.yaml": `${files["account.yaml"]!.trimEnd()}\n${extra}` });
};
const accountWith = async (extra: string): Promise<AccountConfig> => {
  const { config, diagnostics } = await load(extra);
  expect(diagnostics).toEqual([]);
  return config!.account;
};
const rule = (...who: string[]) => desiredAccess([{ path: "/hook", who }])[0]!;

describe("ip:<name>, an account.yaml ip_groups entry", () => {
  it("parses as a name, never as an address", () => {
    expect(parseWhoEntry("ip:office")).toEqual({ kind: "ip-group", name: "office" });
    // Only hex letters, but no address has neither a dot nor a colon.
    expect(parseWhoEntry("ip:cafe")).toEqual({ kind: "ip-group", name: "cafe" });
    expect(parseWhoEntry("ip:192.0.2.1")).toEqual({ kind: "ip", cidr: "192.0.2.1/32" });
    expect(() => parseWhoEntry("ip:Office")).toThrow();
    expect(formatWhoEntry(parseWhoEntry("ip:office"))).toBe("ip:office");
  });

  it("needs no login, and becomes the group's ranges next to the plain ones, each once", async () => {
    const account = await accountWith("ip_groups:\n  office: [198.51.100.0/24, 192.0.2.1]\n");
    const a = rule("ip:office", "ip:192.0.2.1", "ip:203.0.113.9");
    expect(a.needsLogin).toBe(false);
    expect(whoProblem(account, {}, a)).toBeUndefined();
    expect(resolvedWho(account, {}, a, []).ips).toEqual(["192.0.2.1/32", "198.51.100.0/24", "203.0.113.9/32"]);
  });

  it("is a problem when account.yaml has no such name, so no login is built without it", async () => {
    const account = await accountWith("");
    expect(account.ip_groups).toEqual({});
    expect(whoProblem(account, {}, rule("staff", "ip:office", "token:nope"))).toBe(
      "service token nope is not in account.cloudflare.service_tokens; IP group office is not in account.ip_groups",
    );
    // A name every object has.
    expect(whoProblem(account, {}, rule("ip:constructor"))).toContain("constructor");
  });

  it("refuses an empty group, a bad address and a bad name in account.yaml", async () => {
    for (const bad of ["  office: []", "  office: [192.0.2.300]", "  office: [example.com]", "  Office: [192.0.2.1]"]) {
      const { diagnostics } = await load(`ip_groups:\n${bad}\n`);
      expect(diagnostics.length, bad).toBeGreaterThan(0);
      for (const d of diagnostics) {
        expect([d.level, d.file], bad).toEqual(["error", "account.yaml"]);
        expect(d.message).not.toContain("unknown key");
      }
    }
  });
});
