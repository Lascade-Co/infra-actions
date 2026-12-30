// Pure parsers for values inside droplet and Worker files: ports, CIDRs, paths, `who` entries,
// access rules and who-lists. A parser throws ValueError with a message that names what was wrong (never the file:
// the loader adds the file and path).

import type { DesiredAccess } from "./desired.js";
import type { AccessRule, AccountConfig, PortSpec, Who, WhoEntry } from "./model.js";
import { DOMAIN_RE } from "./naming.js";

export class ValueError extends Error {}

const PORT_RE = /^(\d{1,5})(?:-(\d{1,5}))?\/(tcp|udp)$/;

/** "8443/tcp", "5000/udp", "8000-8010/tcp". */
export function parsePort(v: string): PortSpec {
  const m = PORT_RE.exec(v);
  if (!m) throw new ValueError(`"${v}" is not a port such as "8443/tcp" or "8000-8010/udp"`);
  const from = Number(m[1]);
  const to = m[2] === undefined ? from : Number(m[2]);
  if (from < 1 || from > 65535 || to < 1 || to > 65535) throw new ValueError(`"${v}": ports are 1-65535`);
  if (to < from) throw new ValueError(`"${v}": range end is below its start`);
  return { from, to, protocol: m[3] as PortSpec["protocol"], raw: v };
}

export const formatPort = (p: PortSpec): string => (p.from === p.to ? `${p.from}/${p.protocol}` : `${p.from}-${p.to}/${p.protocol}`);

/** IPv4/IPv6 address or CIDR; a bare address becomes /32 or /128. Ported from infra-sync parseCidr. */
export function parseCidr(v: string): string {
  const bad = () => new ValueError(`must be an IP address or CIDR, got ${JSON.stringify(v)}`);
  const [ip = "", prefix, ...rest] = v.trim().split("/");
  if (rest.length) throw bad();
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (v4) {
    if (v4.slice(1).some((o) => Number(o) > 255)) throw bad();
    const n = prefix === undefined ? 32 : Number(prefix);
    if (!/^\d{1,2}$/.test(prefix ?? "32") || n > 32) throw bad();
    return `${ip}/${n}`;
  }
  if (ip.includes(":") && /^[0-9a-f:]+$/i.test(ip) && ip.length <= 39) {
    const n = prefix === undefined ? 128 : Number(prefix);
    if (!/^\d{1,3}$/.test(prefix ?? "128") || n > 128) throw bad();
    return `${ip.toLowerCase()}/${n}`;
  }
  throw bad();
}

/**
 * The one spelling of an address or CIDR, for comparing what DigitalOcean and Cloudflare report with
 * what the tool writes: a bare address gets /32 or /128, IPv6 is lowercased and compressed (RFC
 * 5952: the longest run of two or more zero groups becomes ::, leading zeros dropped). Throws
 * ValueError as parseCidr does.
 */
export function canonicalCidr(v: string): string {
  const cidr = parseCidr(v);
  const slash = cidr.lastIndexOf("/");
  const ip = cidr.slice(0, slash);
  if (!ip.includes(":")) return cidr;
  const bad = () => new ValueError(`must be an IP address or CIDR, got ${JSON.stringify(v)}`);
  const halves = ip.split("::");
  if (halves.length > 2) throw bad();
  const groups = (h: string) => (h === "" ? [] : h.split(":"));
  const head = groups(halves[0]!);
  const tail = halves.length === 2 ? groups(halves[1]!) : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) throw bad();
  const all = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill("0"), ...tail];
  if (all.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) throw bad();
  const words = all.map((g) => g.replace(/^0+(?=.)/, ""));
  let best = -1;
  let bestLen = 1;
  for (let i = 0; i < 8; ) {
    if (words[i] !== "0") {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && words[j] === "0") j++;
    if (j - i > bestLen) [best, bestLen] = [i, j - i];
    i = j;
  }
  const text = best < 0 ? words.join(":") : `${words.slice(0, best).join(":")}::${words.slice(best + bestLen).join(":")}`;
  return `${text}${cidr.slice(slash)}`;
}

/** Lowercase, no trailing slash: how Access destinations and paths are compared. */
export const normPath = (p: string): string => p.toLowerCase().replace(/\/+$/, "");

/**
 * One allow.tunnel who entry (decision 38): `service-token:<name>`, `staff`, a group name or an
 * email address. `everyone`, `ip:` and `token:` are refused with what to write instead. References
 * (the group or token exists, the email is in the domain, not an external person) are checked in
 * src/checks.
 */
export function parseWho(v: string): Who {
  if (v === "staff") return { kind: "staff" };
  const m = /^service-token:([a-z0-9][a-z0-9_-]*)$/.exec(v);
  if (m) return { kind: "service-token", name: m[1]! };
  if (v === "everyone") throw new ValueError('"everyone" can\'t reach a private port: list people (staff, a group, an email) or service-token:<name>');
  if (v.startsWith("ip:")) throw new ValueError(`"${v}": an address range is allow.ip (a firewall rule), not allow.tunnel`);
  if (v.startsWith("droplet:")) {
    throw new ValueError(`"${v}": a droplet caller is web only; a droplet reaches a private port with allow.droplet (same VPC) or service-token:<name> through the route`);
  }
  if (v.startsWith("worker:")) throw new ValueError(`"${v}": a staging Worker is web only; a machine reaches a private port with service-token:<name> through the route`);
  if (TOKEN_RE.test(v)) throw new ValueError(`"${v}": write service-token:${v.slice("token:".length)} in allow.tunnel`);
  if (v.includes("@")) {
    if (!EMAIL_RE.test(v)) throw new ValueError(`"${v}" is not an email address`);
    return { kind: "email", email: v.toLowerCase() };
  }
  if (GROUP_RE.test(v)) return { kind: "group", name: v };
  throw new ValueError(`"${v}" must be staff, a group name, an email or service-token:<name>`);
}

export function formatWho(w: Who): string {
  switch (w.kind) {
    case "service-token":
      return `service-token:${w.name}`;
    case "group":
      return w.name;
    case "email":
      return w.email;
    default:
      return "staff";
  }
}

/** A person in an allow.tunnel who-list (staff, a group, an email): reaches the port over WARP. */
export const isTunnelPerson = (w: Who): boolean => w.kind !== "service-token";

// ---------- who-lists (ssh:, web.access) ----------

const GROUP_RE = /^[a-z][a-z0-9-]*$/;
const EMAIL_RE = /^[^@\s]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
const TOKEN_RE = /^token:([a-z0-9][a-z0-9_-]*)$/;

/**
 * One who-list entry: `staff`, `everyone`, `token:<name>`, `ip:<address or CIDR>`, `ip:<name>` (account.yaml ip_groups),
 * `droplet:<droplet file name>` (decision 39), `worker:<staging Worker>`, an email address or a group name. Throws ValueError for anything else. References (does the group or
 * token exist, is the email in the domain) are checked in src/checks.
 */
export function parseWhoEntry(v: string): WhoEntry {
  if (v === "staff") return { kind: "staff" };
  if (v === "everyone") return { kind: "everyone" };
  const t = TOKEN_RE.exec(v);
  if (t) return { kind: "token", name: t[1]! };
  if (v.startsWith("ip:")) {
    // A name has no dot or colon and every address has one, so the two can't be confused.
    const rest = v.slice("ip:".length);
    return GROUP_RE.test(rest) ? { kind: "ip-group", name: rest } : { kind: "ip", cidr: parseCidr(rest) };
  }
  if (v.startsWith("droplet:")) {
    const name = v.slice("droplet:".length);
    if (!DOMAIN_RE.test(name)) throw new ValueError(`"${v}": droplet: takes the name of a droplet file, a lowercase domain`);
    return { kind: "droplet", name };
  }
  if (v.startsWith("worker:")) {
    const name = v.slice("worker:".length);
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) throw new ValueError(`"${v}": worker: takes the name of a staging Worker, such as worker:shop-staging`);
    return { kind: "worker", name };
  }
  if (v.includes("@")) {
    if (!EMAIL_RE.test(v)) throw new ValueError(`"${v}" is not an email address`);
    return { kind: "email", email: v.toLowerCase() };
  }
  if (GROUP_RE.test(v)) return { kind: "group", name: v };
  throw new ValueError(`"${v}" must be a group name, an email, staff, everyone, token:<name>, ip:<address or ip_groups name>, droplet:<name> or worker:<name>-staging`);
}

/** The entry as written in a file (an ip: entry with its normalised CIDR). */
export function formatWhoEntry(w: WhoEntry): string {
  switch (w.kind) {
    case "group":
      return w.name;
    case "email":
      return w.email;
    case "token":
      return `token:${w.name}`;
    case "ip":
      return `ip:${w.cidr}`;
    case "ip-group":
      return `ip:${w.name}`;
    case "droplet":
      return `droplet:${w.name}`;
    case "worker":
      return `worker:${w.name}`;
    default:
      return w.kind;
  }
}

/** Entries that need a person to log in (staff, a group, an email). */
export const isPersonEntry = (w: WhoEntry): boolean => w.kind === "staff" || w.kind === "group" || w.kind === "email";

/** Parses a list, skipping entries that don't parse (the loader reports them). */
export function parseWhoList(list: readonly string[]): WhoEntry[] {
  const out: WhoEntry[] = [];
  for (const v of list) {
    try {
      out.push(parseWhoEntry(v));
    } catch (e) {
      if (!(e instanceof ValueError)) throw e;
    }
  }
  return out;
}

/**
 * Why `branch` may not hold the droplet snapshot, or undefined when it may. Refused: an empty
 * name, a name starting with refs/ or heads/ (any case: GitHub would resolve it to another
 * branch), and main, master or the ssh config branch in any case. The loader and
 * SnapshotOnlyClient both use it.
 */
export function snapshotBranchProblem(branch: string, sshConfigBranch: string): string | undefined {
  const b = branch.toLowerCase();
  if (!b) return "the snapshot branch is empty";
  if (b.startsWith("refs/") || b.startsWith("heads/")) return `the snapshot branch "${branch}" must be a plain branch name, not a ref (refs/... or heads/...)`;
  if (b === "main" || b === "master" || b === sshConfigBranch.toLowerCase()) {
    return `the snapshot branch "${branch}" must not be main, master or the ssh config branch (in any case)`;
  }
  return undefined;
}

/** Access rules (web.access, a Worker file's) with their who-lists parsed, in file order. */
export function desiredAccess(rules: readonly AccessRule[]): DesiredAccess[] {
  return rules.map((r) => {
    const who = parseWhoList(r.who);
    return {
      path: r.path,
      norm: normPath(r.path),
      who,
      everyone: who.length === 1 && who[0]!.kind === "everyone",
      needsLogin: who.some(isPersonEntry),
    };
  });
}

/** People in a who-list: groups expanded, emails lowercased, deduplicated, sorted. */
export function resolvePeople(account: AccountConfig, who: readonly WhoEntry[]): string[] {
  const out = new Set<string>();
  for (const w of who) {
    if (w.kind === "email") out.add(w.email.toLowerCase());
    else if (w.kind === "group" && Object.hasOwn(account.groups, w.name)) for (const e of account.groups[w.name]!) out.add(e.toLowerCase());
  }
  return [...out].sort();
}
