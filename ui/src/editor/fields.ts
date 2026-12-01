// Pure helpers for the form: which row shows a diagnostic, which who-list rules apply where,
// port text, the starting value of a field the person adds, and whether the file loads.
import type { Diagnostic } from "../../../src/core/diagnostics.js";
import { ACCOUNT_FILE, loadInfraFiles, type InfraFiles } from "../../../src/core/loader.js";
import { dottedPath, type SchemaKind } from "../../../src/core/schema.js";
import { normPath } from "../../../src/core/values.js";
import droplet from "../../../schema/droplet.schema.json";
import { fieldAt, propertyOrder, type Path } from "./schemaWalk";
import type { WhoContext } from "./suggest";

// `at` is `under` or inside it ("ssh" holds "ssh[0]", not "sshx"). The root ("") holds everything.
const within = (at: string, under: string) => under === "" || at === under || at.startsWith(`${under}.`) || at.startsWith(`${under}[`);

/**
 * The diagnostics a row at `path` shows: its own, and any under it that none of its `children`
 * (the child keys or indexes it renders as rows of their own) shows. A diagnostic without a path
 * belongs to the root. Rendering every present node this way shows each diagnostic exactly once.
 */
export function diagnosticsAt(diagnostics: readonly Diagnostic[], path: Path, children: ReadonlyArray<string | number> = []): Diagnostic[] {
  const own = dottedPath(path);
  const kids = children.map((c) => dottedPath([...path, c]));
  return diagnostics.filter((d) => {
    const at = d.path ?? "";
    return within(at, own) && !kids.some((k) => within(at, k));
  });
}

/** Which who-list a path is: ssh, owners, a web.access value or allow.tunnel[].who. */
export function whoContext(path: Path): WhoContext {
  if (path[0] === "owners") return "owners";
  if (path[0] === "web") return "web";
  if (path[0] === "allow") return "tunnel";
  return "ssh";
}

export type Protocol = "tcp" | "udp";

/** "443/tcp" -> { number: "443", protocol: "tcp" }; text without a protocol keeps it all as the number. */
export function splitPort(value: string): { number: string; protocol: Protocol } {
  const m = /^(.*)\/(tcp|udp)$/.exec(value);
  return m ? { number: m[1]!, protocol: m[2] as Protocol } : { number: value, protocol: "tcp" };
}

export const joinPort = (number: string, protocol: Protocol): string => `${number.trim()}/${protocol}`;

// The schema's own path rule (definitions.path), not a copy of it.
const PATH_RE = new RegExp(droplet.definitions.path.pattern);

/**
 * Why `path` can't be added as a web.access key next to `existing`, or undefined if it can.
 * The rest of the path rules (wildcards, //, %) are the loader's; they show on the row once added.
 */
export function accessPathProblem(path: string, existing: readonly string[]): string | undefined {
  const t = path.trim();
  if (!PATH_RE.test(t)) return t === "/" ? "/ is always listed" : `"${t}" isn't a path such as /admin`;
  const same = [...existing, "/"].find((e) => normPath(e) === normPath(t));
  if (same) return `"${t}" is the same path as "${same}" (paths are compared without case and without a trailing slash)`;
  return undefined;
}

const isWebAccess = (path: Path) => path.length === 2 && path[0] === "web" && path[1] === "access";

/** The file a form edits: droplets/<name>.yaml, profiles/<name>.yaml or account.yaml. */
export const fileOf = (kind: SchemaKind, name: string): string =>
  kind === "account" ? ACCOUNT_FILE : `${kind === "droplet" ? "droplets" : "profiles"}/${name}.yaml`;

/**
 * Whether `text` at `path` has load errors among `files`. While it does, the tool's other checks
 * don't run (the CLI behaves the same), so the form says they wait.
 */
export function hasLoadErrors(files: InfraFiles, path: string, text: string): boolean {
  try {
    return loadInfraFiles({ ...files, [path]: text }).diagnostics.some((d) => d.level === "error" && d.file === path);
  } catch {
    return false;
  }
}

/**
 * The value a newly added field starts with: the schema default, else an empty value of the right
 * shape (objects get their required keys). Nothing meaningful is picked for the person: the
 * checks point out what is still missing.
 */
export function seed(kind: SchemaKind, path: Path): unknown {
  const f = fieldAt(kind, path);
  if (!f) return "";
  const s = f.schema;
  // A new web.access path starts behind the staff login (the safest who), so the file still loads.
  if (path.length === 3 && isWebAccess(path.slice(0, 2))) return ["staff"];
  if ("default" in s) return s.default;
  if (s.type === "integer" || s.type === "number") return null;
  if (f.kind === "boolean") return false;
  if (s.type === "array" || f.kind === "array") return [];
  if (f.kind === "map") return isWebAccess(path) ? { "/": seed(kind, [...path, "/"]) } : {};
  if (f.kind === "object") {
    const out: Record<string, unknown> = {};
    for (const k of propertyOrder(kind, path)) if (fieldAt(kind, [...path, k])?.required) out[k] = seed(kind, [...path, k]);
    return out;
  }
  return "";
}
