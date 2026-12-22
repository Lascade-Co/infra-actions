// The editor's document: a `yaml` Document edited node by node, so comments, key order and
// untouched formatting survive. New keys go in at the schema's property order.
import { diffArrays } from "diff";
import { Document, isAlias, isMap, isNode, isPair, isScalar, isSeq, Pair, parseDocument, visit, YAMLMap, YAMLSeq, type Node } from "yaml";
import type { SchemaKind } from "../../../src/core/schema.js";
import { propertyOrder, type Path } from "./schemaWalk";

// lineWidth 0: never fold long strings. No padding inside [ ]: the infra files write [a, b].
const PRINT = { lineWidth: 0, flowCollectionPadding: false } as const;

// README: "Editors that support yaml-language-server can use it with:"
const DROPLET_SCHEMA_LINE =
  "# yaml-language-server: $schema=https://raw.githubusercontent.com/Lascade-Co/infra-actions/main/schema/droplet.schema.json";

const KINDS: SchemaKind[] = ["droplet", "profile", "account", "monitoring"];

type Collection = YAMLMap | YAMLSeq;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && !isNode(v);

const keyOf = (pair: Pair): string => String(isScalar(pair.key) ? pair.key.value : pair.key);

// The kind a document's top-level keys fit, when the caller didn't say: the schema line names it,
// else the only schema whose properties hold every key. Ambiguous (a name-only file): unknown.
function inferKind(text: string, keys: string[]): SchemaKind | undefined {
  const named = KINDS.find((k) => text.includes(`/schema/${k}.schema.json`));
  if (named) return named;
  const fits = KINDS.filter((k) => {
    const order = propertyOrder(k, []);
    return keys.every((key) => order.includes(key));
  });
  return fits.length === 1 ? fits[0] : undefined;
}

// Lines that differ only in the spaces before an inline comment (after other text), or in trailing
// spaces, are the same line. Indentation is meaning in YAML, so it must match exactly, comment-only
// lines included (inside a block scalar a "#" line is content).
const sameLine = (a: string, b: string) => {
  const norm = (l: string) => l.replace(/(\S)[ \t]+#/g, "$1 #").trimEnd();
  return norm(a) === norm(b);
};

// A comment line above a block list's first item is parsed onto the list itself (and printed above
// that item either way): moved onto the item, it goes wherever the item goes.
function liftListComment(seq: YAMLSeq): void {
  const first = seq.items[0];
  if (seq.flow || !seq.commentBefore || !isNode(first)) return;
  first.commentBefore = first.commentBefore ? `${seq.commentBefore}\n${first.commentBefore}` : seq.commentBefore;
  seq.commentBefore = undefined;
}

/**
 * A YAML file being edited. If the text doesn't parse (`errors` is not empty), edits are not
 * applied to the output: toString() returns the text as it was, so callers should block editing.
 */
export class EditDoc {
  // The text as parsed and the stringifier's rendering of it, line for line. toString() keeps the
  // original line wherever the rendering didn't change (the stringifier drops comment alignment).
  // Only kept when the file is in the printer's own style (2-space indent, same line breaks);
  // otherwise toString() is the printer's output.
  private readonly base?: { original: string[]; printed: string[] };
  private readonly eol: string;
  private readonly shared = new Set<string>();
  readonly readOnlyReason?: string;

  private constructor(
    private readonly doc: Document,
    private readonly kind: SchemaKind | undefined,
    private readonly text?: string,
  ) {
    // Line endings: the file's own (CRLF if its first line break is), "\n" inside.
    this.eol = text?.match(/\r?\n/)?.[0] ?? "\n";
    if (text === undefined || doc.errors.length > 0) return;
    // Lock only the top-level fields on either end of a reference. A control can
    // replace its entire group, and the anchor need not be in the alias's group.
    const anchors = new Map<string, { node: Node; field?: string }>();
    let unsafe = false;
    visit(doc, {
      Node: (_, node, path) => {
        if (!isAlias(node) && !node.anchor) return;
        const pair = path.find(isPair);
        const field = pair && isScalar(pair.key) ? keyOf(pair) : undefined;
        if (!isAlias(node)) {
          anchors.set(node.anchor!, { node, field });
          return;
        }
        const target = anchors.get(node.source);
        if (!field || !target?.field || path.includes(target.node)) {
          unsafe = true; // unresolved, recursive or not inside a named field
          return visit.BREAK;
        }
        this.shared.add(field);
        this.shared.add(target.field);
      },
    });
    if (this.shared.size && !unsafe) {
      try { doc.toJS({ maxAliasCount: 50 }); } catch { unsafe = true; }
    }
    if (unsafe) {
      this.readOnlyReason = "The form can’t safely resolve this file’s YAML aliases. Edit the YAML on GitHub instead.";
      return;
    }
    const original = text.replace(/\r\n/g, "\n").split("\n");
    const printed = doc.toString(PRINT).split("\n");
    if (original.length === printed.length && original.every((l, i) => sameLine(l, printed[i]!))) {
      this.base = { original, printed };
    }
  }

  /** `kind` gives new keys their schema order; without it, it is inferred from the file. */
  static parse(text: string, kind?: SchemaKind): EditDoc {
    const doc = parseDocument(text);
    const keys = isMap(doc.contents) ? doc.contents.items.map(keyOf) : [];
    return new EditDoc(doc, kind ?? inferKind(text, keys), text);
  }

  /** Parse errors; when there are any, edits don't reach toString(). */
  get errors(): string[] {
    return this.doc.errors.map((e) => e.message);
  }

  /** A new file: droplets start with the yaml-language-server schema line; account has no name. */
  static fresh(kind: SchemaKind, name: string): EditDoc {
    const doc = new Document(kind === "account" ? {} : { name });
    if (kind === "droplet") (doc.contents as YAMLMap).commentBefore = DROPLET_SCHEMA_LINE.slice(1);
    return new EditDoc(doc, kind);
  }

  readOnlyAt(path: Path): string | undefined {
    if (this.readOnlyReason) return this.readOnlyReason;
    if (this.shared.size && (typeof path[0] !== "string" || this.shared.has(path[0]))) {
      return "This field shares values through YAML aliases. See Output for the YAML; edit it on GitHub to preserve the references.";
    }
    return undefined;
  }

  get(path: Path): unknown {
    if (this.readOnlyReason) return undefined;
    if (this.readOnlyAt(path)) {
      // The same bound as the loader. A context-free node.toJSON() would return
      // {source: ...} instead of the actual entries for Called by and hints.
      let value: unknown = this.doc.toJS({ maxAliasCount: 50 });
      for (const key of path) {
        if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
        value = (value as Record<string, unknown>)[key];
      }
      return value;
    }
    const v = this.doc.getIn(path);
    return isNode(v) ? v.toJSON() : v;
  }

  /** Sets the value at `path`, creating missing parents (new keys in schema order). */
  set(path: Path, value: unknown): void {
    if (this.readOnlyAt(path)) return;
    if (path.length === 0) {
      if (!this.update(this.doc.contents, [], value)) this.doc.contents = this.doc.createNode(value);
      return;
    }
    const key = path[path.length - 1]!;
    const parentPath = path.slice(0, -1);
    this.put(this.ensure(parentPath, typeof key === "number" ? "seq" : "map"), parentPath, key, value);
  }

  /** Adds `key` to the map at `path` (created if missing), at its schema position among the siblings. */
  addKey(path: Path, key: string, value: unknown): void {
    if (this.readOnlyAt([...path, key])) return;
    this.put(this.ensure(path, "map"), path, key, value);
  }

  remove(path: Path): void {
    if (this.readOnlyAt(path) || path.length === 0 || !this.doc.hasIn(path)) return;
    const parent = this.doc.getIn(path.slice(0, -1), true);
    if (isSeq(parent)) liftListComment(parent);
    this.doc.deleteIn(path);
  }

  toString(): string {
    // Never stringify a read-only file: an alias can be unresolved or cyclic.
    if (this.readOnlyReason || this.doc.errors.length > 0) return this.text ?? "";
    const out = this.doc.toString(PRINT);
    const plain = out.split("\n").join(this.eol);
    if (!this.base) return plain;
    const { original, printed } = this.base;
    const lines: string[] = [];
    let i = 0;
    for (const part of diffArrays(printed, out.split("\n"))) {
      if (part.added) lines.push(...part.value);
      else {
        if (!part.removed) lines.push(...original.slice(i, i + part.value.length));
        i += part.value.length;
      }
    }
    // An original line can pair with a same-looking line of another node, where its spacing is
    // content (a block scalar). The splice is used only if it reads back as the document's values.
    const spliced = parseDocument(lines.join("\n"));
    // Compare references as syntax here, never recursively stringify expanded aliases.
    const comparable = (d: Document) => JSON.stringify(this.shared.size ? d.contents?.toJSON() : d.toJS());
    const same = spliced.errors.length === 0 && comparable(spliced) === comparable(this.doc);
    return same ? lines.join(this.eol) : plain;
  }

  // The collection at `path`, created (or replacing a scalar such as an empty `allow:`) as needed.
  private ensure(path: Path, want: "map" | "seq"): Collection {
    const wanted = (n: unknown, w: "map" | "seq"): n is Collection => (w === "map" ? isMap(n) : isSeq(n));
    const fresh = (w: "map" | "seq"): Collection => (w === "map" ? new YAMLMap(this.doc.schema) : new YAMLSeq(this.doc.schema));
    const rootWant = path.length === 0 ? want : typeof path[0] === "number" ? "seq" : "map";
    if (!wanted(this.doc.contents, rootWant)) this.doc.contents = fresh(rootWant);
    let node = this.doc.contents as Collection;
    for (let i = 0; i < path.length; i++) {
      const next = path[i + 1];
      const w = i + 1 < path.length ? (typeof next === "number" ? "seq" : "map") : want;
      let child: unknown = node.get(path[i], true);
      if (!wanted(child, w)) {
        const nextNode = fresh(w);
        // Adding the first override deliberately turns shorthand into a map. Move the
        // original scalar (including its comments), never copy the profile's defaults.
        if (this.kind === "droplet" && i === 0 && path[0] === "monitoring" && isMap(nextNode) && isScalar(child) && typeof child.value === "string") {
          nextNode.add(new Pair(this.doc.createNode("profile"), child));
        }
        this.place(node, path.slice(0, i), path[i]!, nextNode);
        child = nextNode;
      }
      node = child as Collection;
    }
    return node;
  }

  // Writes `value` under `key` of `parent`, reusing the existing node where the shape allows.
  private put(parent: Collection, parentPath: Path, key: string | number, value: unknown): void {
    const existing = parent.get(key, true);
    if (this.update(existing, [...parentPath, key], value)) return;
    this.place(parent, parentPath, key, this.doc.createNode(value));
  }

  // Updates `node` in place to hold `value`, keeping its style and comments. False if the shapes differ.
  private update(node: unknown, path: Path, value: unknown): boolean {
    if (isScalar(node) && !isNode(value) && (value === null || typeof value !== "object")) {
      node.value = value;
      return true;
    }
    if (isSeq(node) && Array.isArray(value)) {
      this.updateSeq(node, path, value);
      return true;
    }
    if (isMap(node) && isPlainObject(value)) {
      node.items = node.items.filter((p) => keyOf(p) in value);
      for (const [k, v] of Object.entries(value)) this.put(node, path, k, v);
      return true;
    }
    return false;
  }

  // A list is matched item by item (longest common subsequence of the values), so a kept item keeps
  // its node and comments wherever it moves; a removed item takes its comments with it. A removed run
  // followed by an added run is an edit: those items are updated in place, keeping their comments.
  private updateSeq(seq: YAMLSeq, path: Path, value: unknown[]): void {
    liftListComment(seq);
    const old = seq.items;
    const json = (v: unknown) => JSON.stringify(isNode(v) ? v.toJSON() : v);
    const parts = diffArrays(old.map(json), value.map(json));
    const items: unknown[] = [];
    let i = 0;
    let j = 0;
    for (let k = 0; k < parts.length; k++) {
      const part = parts[k]!;
      const n = part.value.length;
      if (!part.added && !part.removed) {
        items.push(...old.slice(i, i + n));
        i += n;
        j += n;
        continue;
      }
      const added = part.removed ? (parts[k + 1]?.added ? parts[++k]!.value.length : 0) : n;
      const removed = part.removed ? n : 0;
      for (let x = 0; x < added; x++) {
        const reuse = x < removed ? old[i + x] : undefined;
        const v = value[j + x];
        items.push(reuse !== undefined && this.update(reuse, [...path, items.length], v) ? reuse : this.doc.createNode(v));
      }
      i += removed;
      j += added;
    }
    seq.items = items;
  }

  private place(parent: Collection, parentPath: Path, key: string | number, node: Node): void {
    if (isSeq(parent)) {
      const i = Number(key);
      if (i < parent.items.length) parent.items[i] = node;
      else parent.items.push(node);
      return;
    }
    const k = String(key);
    const at = parent.items.findIndex((p) => keyOf(p) === k);
    if (at >= 0) {
      parent.items[at]!.value = node;
      return;
    }
    const pair = new Pair(this.doc.createNode(k), node);
    const order = this.kind ? propertyOrder(this.kind, parentPath) : [];
    const rank = order.indexOf(k);
    let pos = parent.items.length;
    if (rank >= 0) {
      const after = parent.items.findIndex((p) => order.indexOf(keyOf(p)) > rank);
      if (after >= 0) pos = after;
    }
    parent.items.splice(pos, 0, pair);
  }
}
