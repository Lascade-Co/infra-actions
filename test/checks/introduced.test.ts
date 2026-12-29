import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { introducedHostnames } from "../../src/checks/index.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import type { InfraConfig } from "../../src/core/model.js";
import { exampleWith } from "../helpers.js";

async function config(changes: Record<string, string | null> = {}): Promise<InfraConfig> {
  const r = loadInfraFiles(await exampleWith(changes));
  if (!r.config) throw new Error(`fixture does not load: ${JSON.stringify(r.diagnostics)}`);
  return r.config;
}

const f = (name: string) => `droplets/${name}.yaml`;

const shopFile = () => readFile(new URL("../../examples/infra/droplets/shop.example.com.yaml", import.meta.url), "utf8");

const newSite = (name: string, hostnames: string[]) =>
  `name: ${name}\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\nowners: [admins]\nweb:\n  origin: http://{ip}:80\n  hostnames: [${hostnames.join(", ")}]\n  access:\n    /: [everyone]\n`;

describe("introducedHostnames", () => {
  it("returns a new droplet's name and its web.hostnames", async () => {
    const base = await config();
    const head = await config({ [f("new.example.com")]: newSite("new.example.com", ["brand.example.net"]) });
    expect(introducedHostnames(base, head)).toEqual(new Set(["new.example.com", "brand.example.net"]));
  });

  it("returns a hostname added to an existing droplet", async () => {
    const base = await config();
    const text = await shopFile();
    const head = await config({ [f("shop.example.com")]: text.replace("hostnames: [shop.example.net]", "hostnames: [shop.example.net, extra.example.net]") });
    expect(introducedHostnames(base, head)).toEqual(new Set(["extra.example.net"]));
  });

  it("ignores a hostname moved from one droplet to another", async () => {
    const base = await config();
    const text = await shopFile();
    const head = await config({
      [f("shop.example.com")]: text.replace("hostnames: [shop.example.net]", "hostnames: []"),
      [f("staging-shop.example.com")]: (await readFile(new URL("../../examples/infra/droplets/staging-shop.example.com.yaml", import.meta.url), "utf8")).replace(
        "  origin: http://{ip}:80\n",
        "  origin: http://{ip}:80\n  hostnames: [shop.example.net]\n",
      ),
    });
    expect(introducedHostnames(base, head)).toEqual(new Set());
  });

  it("compares lowercased", async () => {
    // The schema only accepts lowercase names, so the mixed-case head is built in memory.
    const base = await config();
    const head = await config();
    const shop = head.droplets.find((d) => d.file.name === "shop.example.com")!;
    shop.file.web!.hostnames = shop.file.web!.hostnames!.map((h) => h.replace("shop", "Shop").replace("example", "Example"));
    expect(shop.file.web!.hostnames).toEqual(["Shop.Example.net"]);
    expect(introducedHostnames(base, head)).toEqual(new Set());
  });

  it("is empty for identical checkouts", async () => {
    expect(introducedHostnames(await config(), await config())).toEqual(new Set());
  });
});
