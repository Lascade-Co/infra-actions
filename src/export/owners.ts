// `infra owners <infra-dir>` (F1.2e): the one-off edit that readies a data repo for OneUptime
// monitors with owners (decisions 26 and 29), for the owners pull request before account.yaml gets
// its oneuptime section.
//
//   - owners: [admins] on every droplet file that gets a monitor (a site with a health path a
//     monitor can see, or health:) and has no owners yet;
//   - monitors: [] on every site whose monitors all need a login (the check's rule,
//     monitorPathProblem): those sites get no monitor until their owners open a health path;
//   - anything else the check would still reject is left as written and listed for a person: a site
//     where only some monitors need a login (e.g. a brand hostname of a staff site), or an explicit
//     monitors: list that needs a login.
//
// Lines are inserted into the text, never re-serialised, so comments and formatting stay as they
// are: owners: right after the ssh: list (in its style, flow or block), monitors: [] right after
// the web: section. Every edited file is checked to parse to the original data plus the one key.
//
//   infra owners <infra-dir> [--group <name>] [--out <notes.md>]
//
// stdout gets one line of counts; droplet names go only to the --out file.

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isMap, isScalar, isSeq, parse, parseDocument } from "yaml";
import { desiredMonitors, desiredWeb, hasMonitor, monitorPathProblem } from "../core/desired.js";
import { loadInfraDir, loadInfraFiles, readInfraDir, type InfraFiles } from "../core/loader.js";
import type { DropletEntry } from "../core/model.js";
import { ADMINS_GROUP, ExportError, type ExportNote } from "./index.js";

export const OWNERS_USAGE = "usage: infra owners <infra-dir> [--group <name>] [--out <notes.md>]";

export interface OwnersNotes {
  /** Droplets given owners: [<group>]. */
  owners: string[];
  /** Droplets given monitors: [], with why each monitor can't see the app. */
  monitorsOff: Array<{ name: string; reasons: string[] }>;
  /** Droplets that already had owners (left as written). */
  alreadyOwned: string[];
  /** Left as written: the check still rejects them once the oneuptime section is added. */
  left: ExportNote[];
}

/** Where a new top-level key goes: the start of the line after `key`'s value. */
function afterKey(text: string, key: string): { at: number; flow: boolean; indent: string } {
  const doc = parseDocument(text);
  const map = doc.contents;
  if (!isMap(map)) throw new ExportError("not a YAML mapping");
  const pair = map.items.find((p) => isScalar(p.key) && p.key.value === key);
  const range = (pair?.value as { range?: [number, number, number] } | null)?.range;
  if (!pair || !range) throw new ExportError(`no ${key}: key`);
  const end = range[1];
  const at = end > 0 && text[end - 1] === "\n" ? end : text.indexOf("\n", end) === -1 ? text.length : text.indexOf("\n", end) + 1;
  const value = pair.value;
  const flow = !isSeq(value) || value.flow === true;
  // The indentation of the list's items, so a block list reads like the ssh: list above it.
  let indent = "  ";
  if (!flow && isSeq(value)) {
    const first = (value.items[0] as { range?: [number, number, number] } | undefined)?.range;
    if (first) {
      const lineStart = text.lastIndexOf("\n", first[0]) + 1;
      indent = text.slice(lineStart, first[0]).replace(/-\s*$/, "");
    }
  }
  return { at, flow, indent };
}

function insertAt(text: string, at: number, lines: string): string {
  const head = text.slice(0, at);
  return `${head}${head.length && !head.endsWith("\n") ? "\n" : ""}${lines}${text.slice(at)}`;
}

/** The file with one more top-level key, checked to parse to the original data plus that key. */
function withKey(text: string, after: string, key: string, value: unknown, render: (flow: boolean, indent: string) => string): string {
  const pos = afterKey(text, after);
  const out = insertAt(text, pos.at, render(pos.flow, pos.indent));
  const want = { ...(parse(text) as Record<string, unknown>), [key]: value };
  if (!isDeepStrictEqual(parse(out), want)) throw new ExportError(`adding ${key}: would change more than that key`);
  return out;
}

/**
 * Pure: the droplet files to change (only those), and notes. Throws ExportError when the checkout
 * doesn't load or account.yaml has no such group.
 */
export function addOwners(files: InfraFiles, group: string = ADMINS_GROUP): { files: InfraFiles; notes: OwnersNotes } {
  const loaded = loadInfraFiles(files);
  if (!loaded.config) {
    const errors = loaded.diagnostics.filter((d) => d.level === "error");
    throw new ExportError(`the checkout does not load: ${errors.map((d) => `${d.file}${d.path ? ` ${d.path}` : ""}: ${d.message}`).join("; ")}`);
  }
  const { config } = loaded;
  if (!Object.hasOwn(config.account.groups, group)) throw new ExportError(`account.yaml has no group "${group}"`);

  const out: InfraFiles = {};
  const notes: OwnersNotes = { owners: [], monitorsOff: [], alreadyOwned: [], left: [] };
  const edit = (e: DropletEntry, f: (text: string) => string) => {
    out[e.source] = f(out[e.source] ?? files[e.source]!);
  };

  for (const e of config.droplets) {
    const spec = e.file;
    const web = desiredWeb(spec);
    const monitors = desiredMonitors(spec, web);
    const problems = web ? monitors.map((m) => monitorPathProblem(spec.name, web, m)).filter((p): p is string => !!p) : [];

    if (monitors.length && problems.length === monitors.length && !spec.health) {
      if (spec.monitors) {
        notes.left.push({ name: spec.name, reason: `its monitors: lists only monitors that can't see the app (${problems.join("; ")}); fix the list or the paths by hand` });
        continue;
      }
      edit(e, (t) => withKey(t, "web", "monitors", [], () => "monitors: []\n"));
      notes.monitorsOff.push({ name: spec.name, reasons: problems });
      continue;
    }
    if (problems.length) {
      notes.left.push({ name: spec.name, reason: `some of its monitors can't see the app (${problems.join("; ")}); open the path, or list the monitors that can` });
    }
    if (!hasMonitor(spec)) continue;
    if (spec.owners?.length) {
      notes.alreadyOwned.push(spec.name);
      continue;
    }
    edit(e, (t) => withKey(t, "ssh", "owners", [group], (flow, indent) => (flow ? `owners: [${group}]\n` : `owners:\n${indent}- ${group}\n`)));
    notes.owners.push(spec.name);
  }

  // The edited checkout must still load.
  const after = loadInfraFiles({ ...files, ...out });
  if (!after.config) throw new ExportError("the edited checkout does not load (a bug: nothing was written)");
  return { files: out, notes };
}

export function renderOwnersNotes(n: OwnersNotes, group: string): string {
  const names = (title: string, items: string[]) => (items.length ? [`## ${title} (${items.length})`, "", ...items.map((x) => `- \`${x}\``), ""] : []);
  return [
    "# infra owners: notes",
    "",
    ...names(`owners: [${group}] added`, n.owners),
    ...(n.monitorsOff.length
      ? [`## monitors: [] added (${n.monitorsOff.length})`, "", ...n.monitorsOff.map((m) => `- \`${m.name}\`: ${m.reasons.join("; ")}`), ""]
      : []),
    ...names("Already had owners (unchanged)", n.alreadyOwned),
    ...(n.left.length ? [`## Left for a person (${n.left.length})`, "", ...n.left.map((x) => `- \`${x.name}\`: ${x.reason}`), ""] : []),
  ].join("\n");
}

export interface OwnersIO {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

/** Returns the exit code: 0 done, 1 failed (nothing written), 2 usage. */
export async function runOwners(argv: readonly string[], io: OwnersIO): Promise<number> {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--out" || a === "--group") {
      const v = argv[++i];
      if (v === undefined) {
        io.stderr(`${a} needs a value\n${OWNERS_USAGE}`);
        return 2;
      }
      flags[a.slice(2)] = v;
    } else if (a.startsWith("--")) {
      io.stderr(`unknown option ${a}\n${OWNERS_USAGE}`);
      return 2;
    } else positional.push(a);
  }
  if (positional.length !== 1) {
    io.stderr(OWNERS_USAGE);
    return 2;
  }
  const dir = positional[0]!;
  const group = flags["group"] ?? ADMINS_GROUP;
  try {
    const read = await readInfraDir(dir);
    if (read.diagnostics.some((d) => d.level === "error")) throw new ExportError("the checkout's layout has errors (run infra validate)");
    const { files, notes } = addOwners(read.files, group);
    for (const rel of Object.keys(files)) {
      // Unchanged on disk since it was read: nothing else is editing the checkout.
      if ((await readFile(join(dir, rel), "utf8")) !== read.files[rel]) throw new ExportError(`${rel} changed while running`);
    }
    for (const [rel, text] of Object.entries(files)) await writeFile(join(dir, rel), text);
    if ((await loadInfraDir(dir)).config === undefined) throw new ExportError("the written checkout does not load");
    if (flags["out"]) await writeFile(flags["out"], renderOwnersNotes(notes, group));
    io.stdout(
      `infra owners: owners added ${notes.owners.length} | monitors: [] added ${notes.monitorsOff.length} | already owned ${notes.alreadyOwned.length} | left for a person ${notes.left.length}`,
    );
    return 0;
  } catch (e) {
    // The message may name droplets: only into the --out file.
    const text = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    if (flags["out"]) {
      try {
        await writeFile(flags["out"], `# infra owners: failed\n\n${text}\n`);
        io.stderr("infra owners: failed; details in the --out file");
        return 1;
      } catch {
        // fall through
      }
    }
    io.stderr("infra owners: failed; pass --out <file> to see the details");
    return 1;
  }
}
