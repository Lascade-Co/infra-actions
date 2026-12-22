// Walks the tool's JSON Schemas (draft-07) along a document path, for the editor's form: what a
// field is, what it means, whether it is required, and which keys may still be added.
// Resolves $ref to #/definitions, properties, additionalProperties, items and allOf (required only).
// The schemas are the same files the node:fs shim bundles.
import account from "../../../schema/account.schema.json";
import droplet from "../../../schema/droplet.schema.json";
import profile from "../../../schema/profile.schema.json";
import worker from "../../../schema/worker.schema.json";
import type { SchemaKind } from "../../../src/core/schema.js";

export type Path = Array<string | number>;

export interface FieldSchema {
  schema: Record<string, unknown>;
  description?: string;
  enumMeanings?: Record<string, string>;
  required: boolean;
  kind: "object" | "array" | "map" | "string" | "boolean" | "enum" | "who" | "port" | "path" | "domain";
}

type Schema = Record<string, unknown>;

const ROOTS: Record<SchemaKind, Schema> = {
  account: account as Schema,
  droplet: droplet as Schema,
  profile: profile as Schema,
  worker: worker as Schema,
};

// A schema node with its $ref chain followed. The node's own keywords (e.g. a property's
// description next to its $ref) win over the definition's.
interface Resolved {
  schema: Schema;
  refs: string[];
}

function resolve(root: Schema, node: Schema): Resolved {
  const refs: string[] = [];
  let schema = node;
  while (typeof schema.$ref === "string") {
    const name = schema.$ref.replace(/^#\/definitions\//, "");
    refs.push(name);
    const { $ref: _, ...own } = schema;
    const target = (root.definitions as Record<string, Schema> | undefined)?.[name] ?? {};
    schema = { ...target, ...own };
  }
  return { schema, refs };
}

const isSchema = (v: unknown): v is Schema => typeof v === "object" && v !== null && !Array.isArray(v);

// Keys that are always required: `required`, and `required` in allOf entries without an `if`.
// A conditional requirement (if/then, e.g. env when profile is set) depends on the document,
// so it is left to the checks.
function requiredKeys(schema: Schema): Set<string> {
  const keys = new Set<string>(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  for (const part of Array.isArray(schema.allOf) ? schema.allOf : []) {
    if (isSchema(part) && !("if" in part) && Array.isArray(part.required)) {
      for (const k of part.required as string[]) keys.add(k);
    }
  }
  return keys;
}

interface Step extends Resolved {
  required: boolean;
  who: boolean; // allow.tunnel[].who: the whoEntry forms plus service-token:<name>, not the whoEntry $ref
}

function walk(kind: SchemaKind, path: Path): Step | undefined {
  const root = ROOTS[kind];
  let step: Step = { schema: root, refs: [], required: true, who: false };
  for (const seg of path) {
    const s = step.schema;
    let child: unknown;
    let required = false;
    let who = false;
    if (typeof seg === "number") {
      if (s.type !== "array" && !isSchema(s.items)) return undefined;
      child = s.items;
      who = step.who;
    } else if (isSchema(s.properties) && seg in s.properties) {
      child = s.properties[seg];
      required = requiredKeys(s).has(seg);
      who = seg === "who";
    } else {
      child = s.additionalProperties;
    }
    if (!isSchema(child)) return undefined;
    step = { ...resolve(root, child), required, who };
  }
  return step;
}

type Kind = FieldSchema["kind"];

function leafKind(root: Schema, step: Resolved & { who?: boolean }): Kind | undefined {
  const refs = [...step.refs];
  for (const alt of Array.isArray(step.schema.anyOf) ? step.schema.anyOf : []) {
    if (isSchema(alt)) refs.push(...resolve(root, alt).refs);
  }
  if (step.who || refs.includes("whoEntry") || refs.includes("whoList")) return "who";
  if (refs.includes("port") || refs.includes("ports")) return "port";
  if (refs.includes("path")) return "path";
  if (refs.includes("domain")) return "domain";
  return undefined;
}

function kindOf(root: Schema, step: Step): Kind {
  const special = leafKind(root, step);
  if (special) return special;
  const s = step.schema;
  if (Array.isArray(s.enum)) return "enum";
  if (s.type === "boolean") return "boolean";
  if (s.type === "array" || isSchema(s.items)) {
    // A list of who entries, ports, paths or domains is edited as that kind (chips).
    if (isSchema(s.items)) return leafKind(root, { ...resolve(root, s.items), who: step.who }) ?? "array";
    return "array";
  }
  if (isSchema(s.additionalProperties)) return "map";
  if (s.type === "object" || isSchema(s.properties)) return "object";
  // Strings, and the few numbers (health.tcp, cloudflare.guards.*): a text field; schema.type says which.
  return "string";
}

export function fieldAt(kind: SchemaKind, path: Path): FieldSchema | undefined {
  const step = walk(kind, path);
  if (!step) return undefined;
  const { schema } = step;
  const field: FieldSchema = { schema, required: step.required, kind: kindOf(ROOTS[kind], step) };
  if (typeof schema.description === "string") field.description = schema.description;
  if (isSchema(schema["x-enum-descriptions"])) field.enumMeanings = schema["x-enum-descriptions"] as Record<string, string>;
  return field;
}

/** The fixed keys of the object at `path`, in the schema's `properties` order (empty for maps and leaves). */
export function propertyOrder(kind: SchemaKind, path: Path): string[] {
  const props = walk(kind, path)?.schema.properties;
  return isSchema(props) ? Object.keys(props) : [];
}

export function optionalKeys(kind: SchemaKind, path: Path, present: string[]): Array<{ key: string; description?: string }> {
  const props = walk(kind, path)?.schema.properties;
  if (!isSchema(props)) return [];
  const root = ROOTS[kind];
  return Object.entries(props)
    .filter(([key]) => !present.includes(key))
    .map(([key, node]) => {
      const description = isSchema(node) ? resolve(root, node).schema.description : undefined;
      return typeof description === "string" ? { key, description } : { key };
    });
}
