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
