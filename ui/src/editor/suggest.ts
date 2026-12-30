// Suggestions for the who-list chips and the droplet picker. Entries a context forbids (everyone in
// ssh, token: in owners) are left out; the checks still catch them if typed.
import type { AccountConfig, InfraConfig } from "../../../src/core/model.js";

export type WhoContext = "ssh" | "owners" | "web" | "tunnel";

export interface Suggestion {
  value: string;
  label: string;
  detail?: string;
}

const people = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;

/**
 * Suggestions for a who-list in `context`, filtered by `typed` (case-insensitive substring). In a
 * web.access list, once `typed` starts with `droplet:`, the suggestions are droplet callers: one per
 * name in `droplets` (the droplet files), others before `self`.
 */
export function suggestWho(context: WhoContext, account: AccountConfig, typed: string, droplets: readonly string[] = [], self = ""): Suggestion[] {
  const q = typed.trim().toLowerCase();
  if (context === "web" && q.startsWith("droplet:")) {
    const rest = q.slice("droplet:".length);
    const names = droplets.filter((n) => n.toLowerCase().includes(rest));
    const ordered = [...names.filter((n) => n !== self), ...names.filter((n) => n === self)];
    return ordered.map((n) => ({ value: `droplet:${n}`, label: `droplet:${n}`, detail: n === self ? "this droplet, by its public address" : "droplet file" }));
  }

  const tokens = Object.keys(account.cloudflare.service_tokens ?? {});
  const groups = Object.entries(account.groups ?? {});
  const emails = [...new Set(groups.flatMap(([, members]) => members))].sort();
  const out: Suggestion[] = [];
  const add = (value: string, detail?: string) => out.push(detail ? { value, label: value, detail } : { value, label: value });

  if (context === "tunnel") {
    // allow.tunnel[].who (decision 38): people over WARP (staff, groups, emails), service-token:<name> through route:.
    add("staff", "anyone with a staff login, over WARP");
    for (const [name, members] of groups) add(name, `${people(members.length)}, over WARP`);
    for (const t of tokens) add(`service-token:${t}`, "service token, through route:");
    for (const e of emails) add(e);
  } else {
    if (context !== "owners") add("staff", "anyone with a staff login");
    if (context === "web") add("everyone", "no login");
    for (const [name, members] of groups) add(name, people(members.length));
    if (context !== "owners") for (const t of tokens) add(`token:${t}`, "service token");
    if (context === "web") {
      for (const [name, ranges] of Object.entries(account.ip_groups ?? {})) add(`ip:${name}`, ranges.length === 1 ? "1 address range" : `${ranges.length} address ranges`);
      add("ip:", "an address or CIDR");
    }
    if (context === "web") add("droplet:", "another droplet, by its public address");
    if (context === "web") add("worker:", "a site's staging Worker, as <name>-staging");
    for (const e of emails) add(e);
    if (context === "web") for (const e of account.external_people ?? []) if (!emails.includes(e)) add(e, "outside address");
  }

  return q ? out.filter((s) => s.value.toLowerCase().includes(q)) : out;
}

/** Droplet file names for allow.droplet[].from, without `exclude` (the droplet being edited). */
export function suggestDroplets(config: InfraConfig, typed: string, exclude: string): string[] {
  const q = typed.trim().toLowerCase();
  return config.droplets.map((d) => d.file.name).filter((n) => n !== exclude && n.toLowerCase().includes(q));
}
