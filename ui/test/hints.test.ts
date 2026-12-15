import { readdirSync, readFileSync } from "fs";
import { join, relative, sep } from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { loadInfraFiles, type InfraFiles } from "../../src/core/loader.js";
import { EditDoc } from "../src/editor/doc";
import { crossFileHints, dropSelfLinks } from "../src/editor/hints";

const EXAMPLES = fileURLToPath(new URL("../../examples/infra", import.meta.url));
const files: InfraFiles = {};
for (const e of readdirSync(EXAMPLES, { recursive: true, withFileTypes: true })) {
  if (e.isFile()) files[relative(EXAMPLES, join(e.parentPath, e.name)).split(sep).join("/")] = readFileSync(join(e.parentPath, e.name), "utf8");
}
const config = loadInfraFiles(files).config!;
const SHOP = "droplets/shop.example.com.yaml";

describe("crossFileHints", () => {
  it("unknown group hint links to account", () => {
    const doc = EditDoc.parse(files[SHOP]!.replace(/^ssh:.*$/m, "ssh: [nosuch, admins]"), "droplet");
    const hints = crossFileHints(config, SHOP, doc);
    const h = hints.filter((x) => x.text.includes("nosuch"));
    expect(h).toHaveLength(1);
    expect(h[0]!.href).toBe("#account");
    expect(hints.some((x) => x.text.includes("admins"))).toBe(false);
  });

  it("finds unknown groups in owners and web.access", () => {
    const text = files[SHOP]!.replace(/^owners:.*$/m, "owners: [ghosts]").replace("/internal: [staff]", "/internal: [phantoms]");
    const hints = crossFileHints(config, SHOP, EditDoc.parse(text, "droplet"));
    expect(hints.filter((x) => x.href === "#account").map((x) => x.text).join("|")).toMatch(/ghosts[\s\S]*phantoms|phantoms[\s\S]*ghosts/);
  });

  it("this droplet calls X links to X's file", () => {
    const hints = crossFileHints(config, "droplets/worker.example.com.yaml", EditDoc.parse(files["droplets/worker.example.com.yaml"]!, "droplet"));
    expect(hints).toContainEqual({ text: expect.stringContaining("shop.example.com"), href: "#droplets/shop.example.com" });
  });

  it("a droplet caller of another site links to that site's file, not as an allow.droplet rule", () => {
    const WORKER = "droplets/worker-2.example.com.yaml";
    const shop = files[SHOP]!.replace(/^ {4}\/api\/jobs:.*\n/m, "").replace("/internal: [staff]", "/internal: [staff, droplet:worker-2.example.com]");
    const c = loadInfraFiles({ ...files, [SHOP]: shop }).config!;
    const hints = crossFileHints(c, WORKER, EditDoc.parse(files[WORKER]!, "droplet"));
    const web = hints.filter((h) => h.href === "#droplets/shop.example.com");
    expect(web).toEqual([
      { text: "This droplet calls shop.example.com's site via Cloudflare (/internal). It is a droplet caller in shop.example.com's web.access.", href: "#droplets/shop.example.com" },
    ]);
  });

  it("a droplet caller with no droplet file links to a new droplet; naming itself does not", () => {
    const text = files[SHOP]!.replace("/internal: [staff]", "/internal: [staff, droplet:ghost.example.com, droplet:shop.example.com]");
    const hints = crossFileHints(config, SHOP, EditDoc.parse(text, "droplet"));
    expect(hints.filter((x) => x.href === "#droplets/new").map((x) => x.text)).toEqual([
      '"ghost.example.com" is not a droplet yet. A droplet caller needs its file: add it in its own PR, or use ip:<address>.',
    ]);
  });

  it("a caller that is not a known droplet links to a new droplet", () => {
    const text = files[SHOP]!.replace("from: worker.example.com", "from: ghost.example.com");
    const hints = crossFileHints(config, SHOP, EditDoc.parse(text, "droplet"));
    expect(hints.some((x) => x.text.includes("ghost.example.com") && x.href === "#droplets/new")).toBe(true);
  });

  it("profile files get no hints", () => {
    expect(crossFileHints(config, "profiles/x.yaml", EditDoc.parse("name: x\n", "profile"))).toEqual([]);
  });
});

describe("dropSelfLinks", () => {
  it("keeps the text but drops a link to the page it is on", () => {
    const hints = [
      { text: '"new.example.com" is not a droplet yet. Add its file in its own PR.', href: "#droplets/new" },
      { text: 'Group "ops" is not in account.yaml yet. Add it there first, in its own PR.', href: "#account" },
    ];
    expect(dropSelfLinks(hints, "#droplets/new")).toEqual([{ text: hints[0]!.text }, hints[1]]);
    expect(dropSelfLinks(hints, "#droplets/shop.example.com")).toEqual(hints);
  });
});
