import { readdirSync, readFileSync } from "fs";
import { join, relative, sep } from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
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

  describe("lists keep each item's comments", () => {
    const LIST = [
      "name: a.example.com",
      "ssh:",
      "  # first",
      "  - admins     # ta",
      "  # second",
      "  - shop-team  # tb",
      "  # third",
      "  - ops        # tc",
      "",
    ].join("\n");
    const roundTrips = (doc: EditDoc) => expect(parse(doc.toString())).toEqual(doc.get([]));

    it("removing the first item takes its comments with it", () => {
      const doc = EditDoc.parse(LIST, "droplet");
      doc.set(["ssh"], ["shop-team", "ops"]);
      const out = doc.toString();
      expect(out).toBe(["name: a.example.com", "ssh:", "  # second", "  - shop-team  # tb", "  # third", "  - ops        # tc", ""].join("\n"));
      roundTrips(doc);
    });

    it("remove() of the first item takes its comments with it", () => {
      const doc = EditDoc.parse(LIST, "droplet");
      doc.remove(["ssh", 0]);
      expect(doc.toString()).toBe(["name: a.example.com", "ssh:", "  # second", "  - shop-team  # tb", "  # third", "  - ops        # tc", ""].join("\n"));
      roundTrips(doc);
    });

    it("removing a middle item keeps the others' comments", () => {
      const doc = EditDoc.parse(LIST, "droplet");
      doc.set(["ssh"], ["admins", "ops"]);
      expect(doc.toString()).toBe(["name: a.example.com", "ssh:", "  # first", "  - admins     # ta", "  # third", "  - ops        # tc", ""].join("\n"));
      roundTrips(doc);
    });

    it("appending keeps every comment", () => {
      const doc = EditDoc.parse(LIST, "droplet");
      doc.set(["ssh"], ["admins", "shop-team", "ops", "token:ci"]);
      const out = doc.toString();
      expect(out.startsWith(LIST.trimEnd())).toBe(true);
      expect(out.trimEnd().split("\n").pop()).toBe("  - token:ci");
      roundTrips(doc);
    });

    it("inserting at the front keeps the old first item's comment on it", () => {
      const doc = EditDoc.parse(LIST, "droplet");
      doc.set(["ssh"], ["token:ci", "admins", "shop-team", "ops"]);
      const lines = doc.toString().split("\n");
      expect(lines.indexOf("  # first")).toBe(lines.findIndex((l) => l.startsWith("  - admins")) - 1);
      expect(lines.indexOf("  - token:ci")).toBeLessThan(lines.indexOf("  # first"));
      roundTrips(doc);
    });

    it("changing one item's value keeps its comments", () => {
      const doc = EditDoc.parse(LIST, "droplet");
      doc.set(["ssh"], ["admins", "devs", "ops"]);
      const out = doc.toString();
      expect(out).toContain("  # second\n  - devs");
      expect(out).toContain("# tb");
      roundTrips(doc);
    });

    it("removing the first of a list of maps keeps the second's comment", () => {
      const text = [
        "name: a.example.com",
        "ssh: [admins]",
        "allow:",
        "  droplet:",
        "    # one",
        "    - from: b.example.com",
        "      ports: [1/tcp]",
        "    # two",
        "    - from: c.example.com",
        "      ports: [2/tcp]   # two's port",
        "",
      ].join("\n");
      const doc = EditDoc.parse(text, "droplet");
      const list = doc.get(["allow", "droplet"]) as unknown[];
      doc.set(["allow", "droplet"], list.slice(1));
      expect(doc.toString()).toBe(
        ["name: a.example.com", "ssh: [admins]", "allow:", "  droplet:", "    # two", "    - from: c.example.com", "      ports: [2/tcp]   # two's port", ""].join("\n"),
      );
      roundTrips(doc);
    });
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

  describe("files in another indentation style fall back to the printer", () => {
    it("unindented block list: an appended item stays in the list", () => {
      const doc = EditDoc.parse("name: a.example.com\nssh:\n- admins\n- ops\n", "droplet");
      doc.set(["ssh"], ["admins", "ops", "new"]);
      expect(parse(doc.toString())).toEqual({ name: "a.example.com", ssh: ["admins", "ops", "new"] });
    });

    const FOUR = "name: a.example.com\nweb:\n    access:\n        /: [staff]\n    origin: http://{ip}:80\n";

    it("4-space indent: a new access path stays under web.access", () => {
      const doc = EditDoc.parse(FOUR, "droplet");
      doc.addKey(["web", "access"], "/x", ["staff"]);
      expect(parse(doc.toString())).toEqual({
        name: "a.example.com",
        web: { access: { "/": ["staff"], "/x": ["staff"] }, origin: "http://{ip}:80" },
      });
    });

    it("4-space indent: a new web key gives valid YAML", () => {
      const doc = EditDoc.parse(FOUR, "droplet");
      doc.addKey(["web"], "hostnames", ["b.example.com"]);
      expect(parse(doc.toString())).toEqual({
        name: "a.example.com",
        web: { origin: "http://{ip}:80", hostnames: ["b.example.com"], access: { "/": ["staff"] } },
      });
    });

    it("block scalar with 4-space content keeps its value", () => {
      const doc = EditDoc.parse("name: a.example.com\ndescription: |\n    one\n    two\n", "droplet");
      doc.set(["description"], "zero\none\ntwo\n");
      expect(parse(doc.toString())).toEqual({ name: "a.example.com", description: "zero\none\ntwo\n" });
    });

    it("block scalar whose lines start with # keeps its value", () => {
      const doc = EditDoc.parse("name: a.example.com\ndescription: |\n    # heading\n", "droplet");
      doc.set(["description"], "# heading\nmore\n");
      expect(parse(doc.toString())).toEqual({ name: "a.example.com", description: "# heading\nmore\n" });
    });
  });

  describe("a spliced line never changes a value", () => {
    const TEXT = (item: string) => `name: a.example.com\nssh:\n  - ${item}\ndescription: x\n`;

    it("comment spacing that is content inside a block scalar", () => {
      const doc = EditDoc.parse(TEXT("foo   # c"), "droplet");
      doc.remove(["ssh"]);
      doc.set(["description"], "- foo # c\n");
      expect(parse(doc.toString())).toEqual(doc.get([]));
      expect(doc.get(["description"])).toBe("- foo # c\n");
    });

    it("trailing spaces that are content inside a block scalar", () => {
      const doc = EditDoc.parse(TEXT("foo   "), "droplet");
      doc.remove(["ssh"]);
      doc.set(["description"], "- foo\n");
      expect(parse(doc.toString())).toEqual(doc.get([]));
      expect(doc.get(["description"])).toBe("- foo\n");
    });
  });

  it("CRLF files keep CRLF and their comment alignment", () => {
    const crlf = SHOP.replace(/\n/g, "\r\n");
    expect(EditDoc.parse(crlf, "droplet").toString()).toBe(crlf);
    const doc = EditDoc.parse(crlf, "droplet");
    doc.set(["description"], "X");
    expect(doc.toString()).toBe(SHOP.replace(/^description: .*$/m, "description: X").replace(/\n/g, "\r\n"));
  });

  it("an unparseable file reports errors and prints back unchanged", () => {
    const doc = EditDoc.parse("name: [unclosed\n", "droplet");
    expect(doc.errors.length).toBeGreaterThan(0);
    expect(doc.toString()).toBe("name: [unclosed\n");
    expect(EditDoc.parse(SHOP).errors).toEqual([]);
  });
});
