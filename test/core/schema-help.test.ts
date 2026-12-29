// Every property in the four schemas carries its own help text (the staff UI shows it as-is),
// and every multi-value enum explains each value (x-enum-descriptions).

import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { readSchema, validate, type SchemaKind } from "../../src/core/schema.js";

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const hasText = (v: unknown): boolean => typeof v === "string" && v.trim() !== "";

/** JSON-pointer-style paths of properties that lack help. */
export function missingHelp(schema: object): string[] {
  const root = schema as Json;
  const definitions = isObj(root.definitions) ? root.definitions : {};
  const missing: string[] = [];

  const isObjectRef = (prop: Json): boolean => {
    const keys = Object.keys(prop);
    if (keys.length !== 1 || typeof prop.$ref !== "string") return false;
    const target = definitions[prop.$ref.replace("#/definitions/", "")];
    return isObj(target) && target.type === "object" && hasText(target.description);
  };

  const checkProperty = (prop: unknown, path: string): void => {
    if (!isObj(prop)) return;
    if (!hasText(prop.description) && !isObjectRef(prop)) missing.push(path);
    if (Array.isArray(prop.enum) && prop.enum.length > 1) {
      const expected = prop.enum.map(String).sort();
      const given = isObj(prop["x-enum-descriptions"]) ? Object.keys(prop["x-enum-descriptions"]).sort() : undefined;
      const texts = isObj(prop["x-enum-descriptions"]) ? Object.values(prop["x-enum-descriptions"]) : [];
      if (!given || JSON.stringify(given) !== JSON.stringify(expected) || !texts.every(hasText)) missing.push(`${path} (enum)`);
    }
    walk(prop, path);
  };

  const walk = (node: Json, path: string): void => {
    if (isObj(node.properties)) {
      for (const [key, prop] of Object.entries(node.properties)) checkProperty(prop, `${path}/properties/${key}`);
    }
    if (isObj(node.items)) walk(node.items, `${path}/items`);
    if (isObj(node.additionalProperties)) walk(node.additionalProperties, `${path}/additionalProperties`);
  };

  walk(root, "#");
  for (const [name, def] of Object.entries(definitions)) if (isObj(def)) walk(def, `#/definitions/${name}`);
  return missing;
}

/** Every description and x-enum-descriptions value in a schema. */
function helpTexts(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) node.forEach((n) => helpTexts(n, out));
  else if (isObj(node)) {
    for (const [k, v] of Object.entries(node)) {
      if (k === "description" && typeof v === "string") out.push(v);
      else if (k === "x-enum-descriptions" && isObj(v)) out.push(...Object.values(v).filter((x): x is string => typeof x === "string"));
      else helpTexts(v, out);
    }
  }
  return out;
}

describe("schema help", () => {
  it.each(["droplet", "profile", "account", "worker", "monitoring", "agent-release", "monitoring-event"] as const)("every %s property has help", (kind) => {
    expect(missingHelp(readSchema(kind))).toEqual([]);
  });

  it("missingHelp catches empty text, empty enum text and a bare ref to an undescribed object", () => {
    const schema = {
      definitions: { bare: { type: "object" }, ok: { type: "object", description: "d" } },
      properties: {
        blank: { description: "  ", type: "string" },
        ref: { $ref: "#/definitions/bare" },
        fine: { $ref: "#/definitions/ok" },
        mode: { description: "m", enum: ["a", "b"], "x-enum-descriptions": { a: "A", b: "" } },
      },
    };
    expect(missingHelp(schema)).toEqual(["#/properties/blank", "#/properties/ref", "#/properties/mode (enum)"]);
  });

  it("help text names no real domains", () => {
    const tokenRe = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\b/gi;
    const publicTld = new Set(["com", "net", "org", "io", "dev", "app", "co", "xyz", "ai"]);
    // example.com/.org/.net, the placeholder team name in a Cloudflare Access URL, and the host every repo: is on.
    const allowed = /(^|\.)example\.(com|org|net)$|^example\.cloudflareaccess\.com$|^github\.com$/i;
    const found: string[] = [];
    for (const kind of ["droplet", "profile", "account", "worker", "monitoring", "agent-release", "monitoring-event"] as SchemaKind[]) {
      for (const text of helpTexts(readSchema(kind))) {
        for (const token of text.match(tokenRe) ?? []) {
          const tld = token.split(".").pop()!.toLowerCase();
          if (publicTld.has(tld) && !allowed.test(token)) found.push(`${kind}: ${token}`);
        }
      }
    }
    expect(found).toEqual([]);
  });

  it("ajv accepts x-enum-descriptions and ignores it for validation", () => {
    expect(validate("droplet", { name: "a.example.com", repo: "https://github.com/example-org/app", env: "prod", ssh: ["staff"], swarm: { cluster: "c", role: "manager" } })).toEqual([]);
  });

  it("a bad account_id error says the expected format", () => {
    const validAccountFixture = parse(readFileSync(new URL("../../examples/infra/account.yaml", import.meta.url), "utf8")) as { cloudflare: Json };
    const issues = validate("account", { ...validAccountFixture, cloudflare: { ...validAccountFixture.cloudflare, account_id: "nope" } });
    const msg = issues.find((i) => i.path === "cloudflare.account_id")?.message;
    expect(msg).toContain("Cloudflare account id");
    expect(msg).toContain("32 lowercase hex");
  });
});
