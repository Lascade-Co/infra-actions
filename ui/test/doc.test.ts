import { readdirSync, readFileSync } from "fs";
import { join, relative, sep } from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { EditDoc } from "../src/editor/doc";

const EXAMPLES = fileURLToPath(new URL("../../examples/infra", import.meta.url));
const README = fileURLToPath(new URL("../../README.md", import.meta.url));
const read = (p: string) => readFileSync(join(EXAMPLES, p), "utf8");
const SHOP = read("droplets/shop.example.com.yaml");

describe("EditDoc", () => {
  it("unedited example files print back byte for byte", () => {
    for (const e of readdirSync(EXAMPLES, { recursive: true, withFileTypes: true })) {
      if (!e.isFile() || !e.name.endsWith(".yaml")) continue;
      const text = readFileSync(join(e.parentPath, e.name), "utf8");
      expect(EditDoc.parse(text).toString(), relative(EXAMPLES, join(e.parentPath, e.name)).split(sep).join("/")).toBe(text);
    }
  });

  it("doc round-trip keeps comments and order", () => {
    const doc = EditDoc.parse(SHOP, "droplet");
    doc.set(["description"], "X");
    const out = doc.toString();
    expect(out).toBe(SHOP.replace(/^description: .*$/m, "description: X"));
    for (const line of SHOP.split("\n").filter((l) => l.includes("#"))) expect(out).toContain(line);
  });

  it("set on a flow list keeps its style and trailing comment", () => {
    const doc = EditDoc.parse(SHOP, "droplet");
    doc.set(["ssh"], ["admins", "shop-team"]);
    expect(doc.toString()).toContain("ssh: [admins, shop-team] # groups from account.yaml groups, CI's service token\n");
    expect(doc.get(["ssh"])).toEqual(["admins", "shop-team"]);
  });

  it("set creates missing parents in schema order", () => {
    const doc = EditDoc.parse("name: a.example.com\nssh: [admins]\nallow: {}\n", "droplet");
    doc.set(["web", "access", "/"], ["staff"]);
    expect(doc.toString()).toBe("name: a.example.com\nssh: [admins]\nweb:\n  access:\n    /:\n      - staff\nallow: {}\n");
    doc.set(["allow", "droplet", 0, "from"], "b.example.com");
    expect(doc.get(["allow", "droplet", 0, "from"])).toBe("b.example.com");
  });

  it("addKey uses schema order", () => {
    const doc = EditDoc.parse("name: a.example.com\nweb:\n  access:\n    /: [staff]\n", "droplet");
    doc.addKey([], "owners", ["admins"]);
    doc.addKey([], "ssh", ["admins"]);
    expect(doc.toString()).toBe("name: a.example.com\nssh:\n  - admins\nowners:\n  - admins\nweb:\n  access:\n    /: [staff]\n");
  });

  it("addKey infers the kind when parse is not told it", () => {
    const doc = EditDoc.parse("name: a.example.com\nweb:\n  access:\n    /: [staff]\n");
    doc.addKey([], "owners", ["admins"]);
    expect(Object.keys(doc.get([]) as object)).toEqual(["name", "owners", "web"]);
  });

  it("addKey on a map appends", () => {
    const doc = EditDoc.parse(SHOP, "droplet");
    doc.addKey(["web", "access"], "/x", ["staff"]);
    const keys = Object.keys(doc.get(["web", "access"]) as object);
    expect(keys.at(-1)).toBe("/x");
  });

  it("remove drops the key and its comment-free lines", () => {
    const doc = EditDoc.parse(SHOP, "droplet");
    doc.remove(["web", "hostnames"]);
    doc.remove(["allow"]);
    const expected = SHOP.replace("  hostnames: [shop.example.net]\n", "").replace(/^allow:\n(  .*\n)+/m, "");
    expect(doc.toString()).toBe(expected);
    expect(doc.get(["allow"])).toBeUndefined();
  });

  it("remove of a list item", () => {
    const doc = EditDoc.parse(SHOP, "droplet");
    doc.remove(["ssh", 1]);
    expect(doc.get(["ssh"])).toEqual(["admins", "token:ci-prod"]);
  });

  it("fresh droplet has the schema line", () => {
    const schemaLine = readFileSync(README, "utf8").split("\n").find((l) => l.startsWith("# yaml-language-server:"))!;
    const text = EditDoc.fresh("droplet", "new.example.com").toString();
    expect(text.split("\n")[0]).toBe(schemaLine);
    expect(text).toBe(`${schemaLine}\nname: new.example.com\n`);
  });

  it("fresh profile and account", () => {
    expect(EditDoc.fresh("profile", "ubuntu-8").toString()).toBe("name: ubuntu-8\n");
    const acct = EditDoc.fresh("account", "ignored");
    acct.addKey([], "email_domain", "example.com");
    expect(acct.toString()).toBe("email_domain: example.com\n");
  });
});
