// Decision 38: people reach private ports over WARP.
//
// For each allow.tunnel entry with people (staff, groups, emails), the tool owns one Gateway
// network (L4) allow rule, "infra-sync: warp <droplet> <port>/<protocol>": those identities, to
// the droplet's private IP and port. Service tokens keep the hostname route (plan.ts planRoutes).
//
// Placement: Gateway evaluates rules from the lowest precedence up. The account has a hand-made
// default-deny rule (block, L4, destination ranges covering the droplets' private IPs, no identity);
// the tool's rules get precedence values below it, never equal to any existing rule's. That block
// rule is found by what it does, not by its name: missing or ambiguous, the plan fails and changes
// nothing in Gateway.
//
// Ownership: only rules whose name starts with WARP_RULE_PREFIX are created, updated or deleted.
//
// Also here, report-only: hand-made self-hosted Access apps that let people in (an allow policy) with
// the WARP session (allow_authenticate_via_warp) not on. Never changed.
//
// Pure: planWarp turns the desired state and the observed rules into "gateway-rule" ops (key: the
// rule name); `after` is the request body apply sends (create: POST, update: PUT).

import { KNOWN_AFTER_CREATE, NAME_PREFIX } from "../core/constants.js";
import { resolvePeople, type DesiredDroplet, type DesiredState } from "../core/desired.js";
import type { Diagnostic } from "../core/diagnostics.js";
import type { PortSpec, Who, WhoEntry } from "../core/model.js";
import type { Json, PlanOp } from "../core/plan.js";
import { formatPort } from "../core/values.js";
import { isOwnedStagingApp, isOwnedWorkerApp, lc } from "./bodies.js";
import { isToolApp } from "./taken.js";
import type { AccessApp, CloudflareObserved, GatewayRule, ReadError } from "./types.js";

/** Name prefix of the tool's Gateway rules. Rules with any other name are never touched. */
export const WARP_RULE_PREFIX = `${NAME_PREFIX} warp `;

export const warpRuleName = (droplet: string, port: PortSpec): string => `${WARP_RULE_PREFIX}${droplet} ${formatPort(port)}`;
export const isOwnedGatewayRule = (r: GatewayRule): boolean => (r.name ?? "").startsWith(WARP_RULE_PREFIX);

/**
 * Traffic: the droplet's private IPv4 and the port, with its protocol. `net.dst.ip` as in the API's
 * examples (the dashboard shows the same selector as `ip.dst`; the block rule is read in both forms).
 * The address is written bare, because Cloudflare stores `{10.0.0.5/32}` as `{10.0.0.5}`: writing
 * `/32` made every plan show the rule as changed.
 */
export function warpTraffic(ip: string, port: PortSpec): string {
  return `net.dst.ip in {${ip}} and net.dst.port == ${port.from} and net.protocol == "${port.protocol}"`;
}

/**
 * Identity. `staff` (anyone with an address in the account's email domain) is a regex on the user's
 * email, anchored, with each dot as [.] so no escaping is involved: Gateway has no email-domain
 * selector, and its documented way to allow an organisation is `identity.email matches` (Cloudflare
 * One docs, network policies, "Allow company employees"). Otherwise the people's emails, listed.
 * When the entry has staff, staff wins (its groups and emails are in the domain anyway).
 */
export function warpIdentity(people: { staffDomain?: string; emails: readonly string[] }): string {
  if (people.staffDomain) return `identity.email matches "^[^@]+@${lc(people.staffDomain).replace(/\./g, "[.]")}$"`;
  return `identity.email in {${[...people.emails].sort().map((e) => `"${e}"`).join(" ")}}`;
}

export const warpDescription = (source: string): string => `managed by infra-sync: allow.tunnel in ${source} (WARP access to a private port)`;

/** The request body of one rule. */
export function warpRuleBody(name: string, source: string, traffic: string, identity: string, precedence: number): Omit<GatewayRule, "id"> {
  return { name, description: warpDescription(source), action: "allow", enabled: true, filters: ["l4"], traffic, identity, device_posture: "", precedence };
}

// ---------- IPv4 ranges (the block rule's traffic) ----------

const ipv4 = (s: string): number | undefined => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m || m.slice(1).some((o) => Number(o) > 255)) return undefined;
  return m.slice(1).reduce((n, o) => n * 256 + Number(o), 0);
};

/** "10.0.0.0/8" or "10.0.0.5" -> [first, last], else undefined (IPv6 and anything else). */
function ipv4Range(cidr: string): [number, number] | undefined {
  const [ip = "", bits = "32", ...rest] = cidr.trim().split("/");
  const n = ipv4(ip);
  const b = Number(bits);
  if (rest.length || n === undefined || !/^\d{1,2}$/.test(bits) || b > 32) return undefined;
  const size = 2 ** (32 - b);
  const first = n - (n % size);
  return [first, first + size - 1];
}

/**
 * The destination ranges of a traffic expression: every `net.dst.ip` / `ip.dst` with `in {...}` or
 * `==`. Undefined when the expression has none, or one that isn't an IPv4 address or range.
 */
export function dstRanges(traffic: string | undefined): Array<[number, number]> | undefined {
  const out: Array<[number, number]> = [];
  const re = /\b(?:net\.dst\.ip|ip\.dst)\s*(?:in\s*\{([^}]*)\}|==\s*([0-9.\/]+))/g;
  for (const m of (traffic ?? "").matchAll(re)) {
    for (const v of (m[1] ?? m[2] ?? "").trim().split(/\s+/).filter(Boolean)) {
      const r = ipv4Range(v);
      if (!r) return undefined;
      out.push(r);
    }
  }
  return out.length ? out : undefined;
}

const covers = (ranges: ReadonlyArray<[number, number]>, ip: string): boolean => {
  const n = ipv4(ip);
  return n !== undefined && ranges.some(([a, b]) => n >= a && n <= b);
};

/**
 * A default-deny candidate: not the tool's, enabled, action block, network (l4) only, no identity or
 * device posture (it applies to everyone), traffic on IPv4 destination ranges.
 */
function isDefaultDeny(r: GatewayRule): boolean {
  return (
    !isOwnedGatewayRule(r) &&
    r.enabled !== false &&
    r.action === "block" &&
    JSON.stringify(r.filters ?? []) === JSON.stringify(["l4"]) &&
    !(r.identity ?? "").trim() &&
    !(r.device_posture ?? "").trim() &&
    dstRanges(r.traffic) !== undefined
  );
}

// ---------- hand-made Access apps with the WARP session off (report only) ----------

/**
 * Hand-made self-hosted Access apps (not the tool's, Cloudflare Workers' included) with an allow
 * policy (people log in) whose allow_authenticate_via_warp is not on: a device enrolled in WARP still
 * gets the login page there. One note per app; nothing is changed.
 */
export function warpSessionReport(apps: readonly AccessApp[]): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const a of apps) {
    if (isToolApp(a) || isOwnedWorkerApp(a) || isOwnedStagingApp(a) || a.type !== "self_hosted" || a.allow_authenticate_via_warp === true) continue;
    if (!(a.policies ?? []).some((p) => p.decision === "allow")) continue;
    const where = a.domain ?? a.self_hosted_domains?.[0] ?? a.destinations?.[0]?.uri ?? a.id;
    out.push({
      level: "info",
      code: "cloudflare-warp-session-off",
      message: `hand-made Access app "${a.name ?? a.id}" (${where}) lets people in but its WARP session is ${a.allow_authenticate_via_warp === false ? "off" : "not set (the account default applies)"}; turn it on by hand if WARP users should skip the login (decision 38)`,
    });
  }
  return out;
}

// ---------- plan ----------

interface WantedRule {
  name: string;
  droplet: string;
  source: string;
  traffic: string;
  identity: string;
  pending: boolean;
  /** The private IP, when known (status exists). */
  ip?: string;
}

export interface WarpPlan {
  ops: PlanOp[];
  unchanged: number;
  diagnostics: Diagnostic[];
}

const isErr = (x: unknown): x is ReadError => !!x && typeof x === "object" && "error" in x;
const SAFE_EMAIL = /^[a-z0-9._%+'-]+@[a-z0-9.-]+$/;

/** The people of an allow.tunnel who-list: staff, and the groups and emails resolved (sorted). */
function peopleOf(d: DesiredState, who: readonly Who[]): { staff: boolean; emails: string[] } {
  const staff = who.some((w) => w.kind === "staff");
  const entries = who.filter((w): w is Extract<Who, { kind: "group" | "email" }> => w.kind === "group" || w.kind === "email") as WhoEntry[];
  return { staff, emails: resolvePeople(d.account, entries) };
}

/** The rules the droplet files want, and the names held (kept as they are: droplet not managed this run). */
function wantedRules(desired: DesiredState, diag: (level: Diagnostic["level"], message: string, d?: DesiredDroplet) => void) {
  const wanted: WantedRule[] = [];
  const held = new Set<string>();
  const heldPrefixes: string[] = [];
  const domain = lc(desired.account.email_domain);
  for (const d of desired.droplets) {
    const people = d.spec.allow.tunnel.filter((t) => t.who.some((w) => w.kind !== "service-token"));
    if (!people.length) continue;
    // A droplet that can't be managed (missing, several with its name) or has no private IP yet keeps its rules.
    const placed = d.status === "exists" || d.status === "create";
    const ip = d.status === "create" ? KNOWN_AFTER_CREATE : d.privateIpv4;
    if (!placed || !ip) {
      heldPrefixes.push(`${WARP_RULE_PREFIX}${d.name} `);
      continue;
    }
    if (!d.tunnelId) continue; // no tunnel in its region: no private network route (checks warn)
    const byPort = new Map<string, { port: PortSpec; staff: boolean; emails: Set<string> }>();
    for (const t of people) {
      const k = formatPort(t.port);
      const p = peopleOf(desired, t.who);
      const row = byPort.get(k) ?? { port: t.port, staff: false, emails: new Set<string>() };
      row.staff ||= p.staff;
      for (const e of p.emails) row.emails.add(e);
      byPort.set(k, row);
    }
    for (const row of byPort.values()) {
      const name = warpRuleName(d.name, row.port);
      if (row.port.from !== row.port.to) {
        // The loader refuses ranges; never build a rule on part of one.
        held.add(name);
        continue;
      }
      const emails = [...row.emails].sort();
      // Fail closed: never an allow rule without an identity (that would be everyone on WARP).
      if (!row.staff && !emails.length) {
        diag("warning", `${name}: the who-list names no one (an unknown group?); the Gateway rule is left as it is`, d);
        held.add(name);
        continue;
      }
      if ((row.staff && !/^[a-z0-9.-]+$/.test(domain)) || (!row.staff && emails.some((e) => !SAFE_EMAIL.test(e)))) {
        diag("warning", `${name}: an email or the email domain has characters a Gateway expression can't carry safely; the rule is left as it is`, d);
        held.add(name);
        continue;
      }
      wanted.push({
        name,
        droplet: d.name,
        source: d.source,
        traffic: warpTraffic(ip, row.port),
        identity: warpIdentity(row.staff ? { staffDomain: domain, emails: [] } : { emails }),
        pending: d.status === "create",
        ...(d.status === "exists" ? { ip } : {}),
      });
    }
  }
  wanted.sort((a, b) => a.name.localeCompare(b.name));
  const isHeld = (name: string) => held.has(name) || heldPrefixes.some((p) => name.startsWith(p));
  return { wanted, isHeld };
}

/** What the PR comment shows of a rule. */
const ruleView = (r: Partial<GatewayRule>): Json =>
  JSON.parse(
    JSON.stringify({
      name: r.name ?? null,
      action: r.action ?? null,
      enabled: r.enabled ?? null,
      filters: r.filters ?? [],
      traffic: r.traffic ?? "",
      identity: r.identity ?? "",
      ...((r.device_posture ?? "").trim() ? { device_posture: r.device_posture } : {}),
      precedence: r.precedence ?? null,
    }),
  ) as Json;

/** Cloudflare drops a "/32" on a single address when it stores a rule; compare without it. */
const sameTraffic = (a: string | undefined, b: string): boolean => (a ?? "").replace(/\/32\b/g, "") === b.replace(/\/32\b/g, "");

const sameRule = (r: GatewayRule, w: WantedRule): boolean =>
  r.action === "allow" &&
  r.enabled === true &&
  JSON.stringify(r.filters ?? []) === JSON.stringify(["l4"]) &&
  sameTraffic(r.traffic, w.traffic) &&
  r.identity === w.identity &&
  !(r.device_posture ?? "").trim();

export function planWarp(
  desired: DesiredState,
  observed: CloudflareObserved,
  opts: { phase: number; deletionsAllowed: boolean; deletionBlockReason?: string },
): WarpPlan {
  const ops: PlanOp[] = [];
  const diagnostics: Diagnostic[] = [];
  let unchanged = 0;
  const diag = (level: Diagnostic["level"], message: string, d?: DesiredDroplet) =>
    diagnostics.push({ level, code: "cloudflare-warp", message, ...(d ? { droplet: d.name, file: d.source } : {}) });

  const rules = observed.gateway;
  if (rules === undefined || isErr(rules)) {
    diagnostics.push({
      level: "error",
      code: "cloudflare-gateway-read-error",
      message:
        'The Gateway rules could not be read: the Cloudflare token needs the account permission "Zero Trust: Edit" (API name "Zero Trust Write"). ' +
        `Until they can be read, the WARP rules for allow.tunnel people (decision 38) are not planned and nothing is applied. Error: ${rules ? rules.error : "not read"}`,
    });
    return { ops, unchanged, diagnostics };
  }

  const { wanted, isHeld } = wantedRules(desired, diag);
  const owned = rules.filter(isOwnedGatewayRule);
  const fileNames = new Set(desired.droplets.map((d) => d.name));
  const dropletOf = (name: string): string | undefined => {
    const rest = name.slice(WARP_RULE_PREFIX.length);
    const d = rest.slice(0, rest.lastIndexOf(" "));
    return fileNames.has(d) ? d : undefined;
  };

  // The default-deny rule the tool's rules go above.
  let block: GatewayRule | undefined;
  if (wanted.length) {
    const known = wanted.flatMap((w) => (w.ip ? [w.ip] : []));
    const candidates = rules.filter(isDefaultDeny);
    const covering = candidates.filter((r) => known.every((ip) => covers(dstRanges(r.traffic)!, ip)));
    const list = (rs: GatewayRule[]) => rs.map((r) => `"${r.name ?? r.id}" (precedence ${r.precedence ?? "none"})`).join(", ");
    const fail = (message: string) => {
      diagnostics.push({ level: "error", code: "cloudflare-gateway-block-rule", message: `${message}. No Gateway rule is changed until this is fixed (decision 38)` });
      return { ops: [], unchanged: 0, diagnostics };
    };
    if (covering.length !== 1) {
      return fail(
        covering.length
          ? `${covering.length} hand-made Gateway network rules could be the default deny on the droplets' private ranges (${list(covering)}); the tool can't tell which one its WARP rules must go above. Keep one (enabled block, network filter, no identity, on the private ranges)`
          : `no hand-made Gateway network rule blocks the droplets' private addresses (${known.join(", ") || "none known yet"}) for everyone: the tool's WARP allow rules go just above that default deny (an enabled block rule, network filter, no identity, destination IP ranges covering them)${candidates.length ? `; block rules seen that don't cover them: ${list(candidates)}` : ""}`,
      );
    }
    block = covering[0]!;
    if (typeof block.precedence !== "number") return fail(`the default-deny Gateway rule "${block.name ?? block.id}" has no precedence`);
  }

  // Precedence: a kept owned rule keeps its value when it is below the block rule and no other rule
  // has it; any other rule gets the highest free value below the block rule (just above the deny,
  // after every hand-made rule placed before it). Free means no existing rule has it, owned ones
  // included, so no create or update ever collides with a rule still there.
  const firstOwned = new Map<string, GatewayRule>();
  const dups: GatewayRule[] = [];
  for (const r of owned) {
    if (firstOwned.has(r.name!)) dups.push(r);
    else firstOwned.set(r.name!, r);
  }
  const allTaken = new Map<number, number>();
  for (const r of rules) if (typeof r.precedence === "number") allTaken.set(r.precedence, (allTaken.get(r.precedence) ?? 0) + 1);
  const wantedNames = new Set(wanted.map((w) => w.name));
  const used = new Set<number>();
  const keep = new Map<string, number>();
  for (const w of wanted) {
    const p = firstOwned.get(w.name)?.precedence;
    if (block && typeof p === "number" && p < block.precedence! && allTaken.get(p) === 1 && !used.has(p)) {
      keep.set(w.name, p);
      used.add(p);
    }
  }
  let next = block ? block.precedence! - 1 : 0;
  const allocate = (): number | undefined => {
    while (next > 0 && (allTaken.has(next) || used.has(next))) next--;
    if (next <= 0) return undefined;
    used.add(next);
    return next--;
  };
  const precedence = new Map<string, number>();
  for (const w of wanted) {
    const p = keep.get(w.name) ?? allocate();
    if (p === undefined) {
      diagnostics.push({
        level: "error",
        code: "cloudflare-gateway-block-rule",
        message: `no free Gateway precedence is left below the default-deny rule "${block!.name ?? block!.id}" (precedence ${block!.precedence}) for the tool's WARP rules. No Gateway rule is changed until there is room (decision 38)`,
      });
      return { ops: [], unchanged: 0, diagnostics };
    }
    precedence.set(w.name, p);
  }

  const del = opts.deletionsAllowed ? ("delete" as const) : ("report" as const);
  const delReason = (why: string) => (opts.deletionsAllowed ? why : `${why}; not deleted this run: ${opts.deletionBlockReason}`);
  const add = (op: Omit<PlanOp, "provider" | "module" | "kind">) =>
    ops.push({ provider: "cloudflare", module: "cloudflare", kind: "gateway-rule", ...op, ids: { ...(op.ids ?? {}), phase: String(opts.phase) } });

  for (const w of wanted) {
    const existing = firstOwned.get(w.name);
    const p = precedence.get(w.name)!;
    const body = warpRuleBody(w.name, w.source, w.traffic, w.identity, p);
    // `after` is the request body apply sends.
    const base = { key: w.name, droplet: w.droplet, after: JSON.parse(JSON.stringify(body)) as Json, ...(w.pending ? { pending: true } : {}) };
    if (!existing) {
      add({ ...base, action: "create", before: null, reason: "people in allow.tunnel reach this port over WARP: a Gateway network allow rule above the default deny (decision 38)" });
    } else if (sameRule(existing, w) && existing.precedence === p) {
      unchanged++;
    } else {
      const moved = existing.precedence !== p;
      add({
        ...base,
        action: "update",
        before: ruleView(existing),
        reason: sameRule(existing, w)
          ? `the rule's precedence ${existing.precedence ?? "(none)"} is not just above the default deny (or another rule has it); moved to ${p}`
          : `who may reach the port over WARP, or the droplet's address, changed${moved ? `; precedence ${existing.precedence ?? "(none)"} -> ${p}` : ""}`,
        ids: { id: existing.id },
      });
    }
  }
  for (const r of owned) {
    const dup = dups.includes(r);
    if (!dup && (wantedNames.has(r.name!) || isHeld(r.name!))) continue;
    const droplet = dropletOf(r.name!);
    add({
      key: dup ? `${r.name} (duplicate ${r.id})` : r.name!,
      action: del,
      before: ruleView(r),
      after: null,
      reason: delReason(dup ? "a duplicate of the tool's WARP rule" : "no allow.tunnel entry with people wants this WARP rule any more"),
      ...(droplet ? { droplet } : {}),
      ids: { id: r.id },
    });
  }
  return { ops, unchanged, diagnostics };
}
