// Hints about things that belong in another file. The editor never batches files (one file per PR),
// so each is a sentence and a link.
import type { InfraConfig } from "../../../src/core/model.js";
import { parseWhoEntry } from "../../../src/core/values.js";
import { dropletCallers } from "../model/graph";
import type { EditDoc } from "./doc";

export interface Hint {
  text: string;
  /** The other file's editor; absent when that is the page the hint is shown on. */
  href?: string;
}

/** A link to the page already open would do nothing: keep the sentence, drop the link. */
export function dropSelfLinks(hints: Hint[], here: string): Hint[] {
  return hints.map((h) => (h.href === here ? { text: h.text } : h));
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** web.access as written in the doc, as path -> who strings; {} when it isn't a map. */
function accessRules(doc: EditDoc): Array<{ path: string; who: string[] }> {
  const access = doc.get(["web", "access"]);
  if (typeof access !== "object" || access === null || Array.isArray(access)) return [];
  return Object.entries(access).map(([path, who]) => ({ path, who: strings(who) }));
}

// Groups named by ssh, owners and every web.access who-list, in file order, once each.
function namedGroups(doc: EditDoc): string[] {
  const lists = [strings(doc.get(["ssh"])), strings(doc.get(["owners"])), ...accessRules(doc).map((r) => r.who)];
  const out: string[] = [];
  for (const entry of lists.flat()) {
    try {
      const w = parseWhoEntry(entry);
      if (w.kind === "group" && !out.includes(w.name)) out.push(w.name);
    } catch {
      // not a who-entry; the form shows that error
    }
  }
  return out;
}

export function crossFileHints(config: InfraConfig, path: string, doc: EditDoc): Hint[] {
  if (!path.startsWith("droplets/")) return [];
  const hints: Hint[] = [];

  for (const g of namedGroups(doc)) {
    if (!Object.hasOwn(config.account.groups, g)) {
      hints.push({ text: `Group "${g}" is not in account.yaml yet. Add it there first, in its own PR.`, href: "#account" });
    }
  }

  // allow.droplet lives in the called droplet's file, so a caller that is not a droplet needs its own file.
  const known = new Set(config.droplets.map((d) => d.file.name));
  const allowed = doc.get(["allow", "droplet"]);
  for (const rule of Array.isArray(allowed) ? allowed : []) {
    const from = typeof rule === "object" && rule !== null ? (rule as Record<string, unknown>).from : undefined;
    if (typeof from === "string" && from !== "" && !known.has(from)) {
      hints.push({ text: `"${from}" is not a droplet yet. Add its file in its own PR.`, href: "#droplets/new" });
    }
  }

  // A droplet caller (droplet: in web.access) names a droplet file too.
  const self = doc.get(["name"]);
  for (const c of dropletCallers(accessRules(doc))) {
    if (c.name !== self && !known.has(c.name)) {
      hints.push({ text: `"${c.name}" is not a droplet yet. A droplet caller needs its file: add it in its own PR, or use ip:<address>.`, href: "#droplets/new" });
    }
  }

  // "This droplet calls X": the rule that lets it in is X's allow.droplet, so it is X's file to change.
  // A droplet caller entry in X's web.access is also in X's file, but it is not a firewall rule.
  if (typeof self === "string") {
    for (const d of config.droplets) {
      if (d.file.name === self) continue;
      if (d.file.allow.droplet.some((a) => a.from === self)) {
        hints.push({ text: `This droplet calls ${d.file.name}. The rule that lets it in is in ${d.file.name}'s file.`, href: `#droplets/${d.file.name}` });
      }
      const web = dropletCallers(d.file.web?.access ?? []).find((c) => c.name === self);
      if (web) {
        hints.push({
          text: `This droplet calls ${d.file.name}'s site via Cloudflare (${web.paths.join(", ")}). It is a droplet caller in ${d.file.name}'s web.access.`,
          href: `#droplets/${d.file.name}`,
        });
      }
    }
  }
  return hints;
}
