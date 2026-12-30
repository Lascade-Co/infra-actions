import { readdirSync, readFileSync } from "fs";
import { join, relative, sep } from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { loadInfraFiles, type InfraFiles } from "../../src/core/loader.js";
import { suggestDroplets, suggestWho } from "../src/editor/suggest";

const EXAMPLES = fileURLToPath(new URL("../../examples/infra", import.meta.url));
const files: InfraFiles = {};
for (const e of readdirSync(EXAMPLES, { recursive: true, withFileTypes: true })) {
  if (e.isFile()) files[relative(EXAMPLES, join(e.parentPath, e.name)).split(sep).join("/")] = readFileSync(join(e.parentPath, e.name), "utf8");
}
const loaded = loadInfraFiles(files);
if (!loaded.config) throw new Error(JSON.stringify(loaded.diagnostics));
const config = loaded.config;
const account = config.account;
const values = (ctx: Parameters<typeof suggestWho>[0], typed = "") => suggestWho(ctx, account, typed).map((s) => s.value);

describe("suggestWho", () => {
  it("ssh suggestions exclude everyone and ip", () => {
    const v = values("ssh");
    expect(v).toContain("staff");
    expect(v).toContain("admins");
    expect(v).toContain("token:ci-prod");
    expect(v).not.toContain("everyone");
    expect(v.some((x) => x.startsWith("ip:"))).toBe(false);
  });

  it("owners suggestions are groups and emails only", () => {
    const v = values("owners");
    expect(v).toEqual(expect.arrayContaining(["admins", "shop-team", "admin@example.com", "dev@example.com"]));
    expect(v).not.toContain("staff");
    expect(v).not.toContain("everyone");
    expect(v.some((x) => x.startsWith("token:") || x.startsWith("ip:"))).toBe(false);
  });

  it("web suggestions include everyone, staff, groups with member count, tokens", () => {
    const s = suggestWho("web", account, "");
    const v = s.map((x) => x.value);
    expect(v).toEqual(expect.arrayContaining(["everyone", "staff", "admins", "shop-team", "token:etl"]));
    expect(s.find((x) => x.value === "admins")!.detail).toBe("2 people");
    expect(s.find((x) => x.value === "shop-team")!.detail).toBe("1 person");
  });

  it("offers each named address range in web only", () => {
    const named = { ...account, ip_groups: { office: ["192.0.2.0/24", "198.51.100.7/32"] } };
    const s = suggestWho("web", named, "");
    expect(s.find((x) => x.value === "ip:office")!.detail).toBe("2 address ranges");
    for (const ctx of ["ssh", "owners", "tunnel"] as const) expect(suggestWho(ctx, named, "").some((x) => x.value.startsWith("ip:"))).toBe(false);
  });

  it("token suggestions come from service_tokens", () => {
    const tokens = values("web").filter((x) => x.startsWith("token:"));
    expect(tokens).toEqual(Object.keys(account.cloudflare.service_tokens).map((n) => `token:${n}`));
  });

  it("tunnel suggestions: people (over WARP) and service-token:<name>, never everyone, ip: or token: (decision 38)", () => {
    const v = values("tunnel");
    expect(v).toEqual([
      "staff",
      ...Object.keys(account.groups),
      ...Object.keys(account.cloudflare.service_tokens).map((n) => `service-token:${n}`),
      ...[...new Set(Object.values(account.groups).flat())].sort(),
    ]);
    expect(v.some((x) => x === "everyone" || x.startsWith("ip:") || x.startsWith("token:"))).toBe(false);
  });

  it("droplet: is offered in web only, as a prefix to complete", () => {
    const s = suggestWho("web", account, "");
    expect(s.find((x) => x.value === "droplet:")!.detail).toBe("another droplet, by its public address");
    for (const ctx of ["ssh", "owners", "tunnel"] as const) expect(values(ctx).some((x) => x.startsWith("droplet:"))).toBe(false);
    expect(values("web", "drop")).toEqual(["droplet:"]);
    expect(values("web", "worker:")).toEqual(["worker:"]);
  });

  it("after droplet: the droplet file names complete, this droplet last", () => {
    const names = config.droplets.map((d) => d.file.name);
    const s = suggestWho("web", account, "droplet:", names, "shop.example.com");
    const others = names.filter((n) => n !== "shop.example.com");
    expect(s.map((x) => x.value)).toEqual([...others, "shop.example.com"].map((n) => `droplet:${n}`));
    expect(s.at(-1)!.detail).toBe("this droplet, by its public address");
    expect(suggestWho("web", account, "droplet:WORKER", names, "shop.example.com").map((x) => x.value)).toEqual([
      "droplet:worker-2.example.com",
      "droplet:worker.example.com",
    ]);
    // Not a web list: no droplet callers, whatever is typed.
    expect(suggestWho("ssh", account, "droplet:", names, "shop.example.com")).toEqual([]);
  });

  it("typed text filters, case-insensitively", () => {
    expect(values("ssh", "CI-PR")).toEqual(["token:ci-prod"]);
    expect(values("tunnel", "etl")).toEqual(["service-token:etl"]);
  });
});

describe("suggestDroplets", () => {
  it("droplet suggestions exclude self", () => {
    const all = suggestDroplets(config, "", "shop.example.com");
    expect(all).not.toContain("shop.example.com");
    expect(all).toContain("worker.example.com");
    expect(all).toContain("staging-shop.example.com");
    expect(suggestDroplets(config, "worker", "shop.example.com")).toEqual(["worker-2.example.com", "worker.example.com"]);
  });
});
