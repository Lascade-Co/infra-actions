// DigitalOcean firewall reconciliation. Every droplet with a file gets its own managed firewall,
// created or updated here; one is never deleted.

import { KNOWN_AFTER_CREATE } from "../core/constants.js";
import type { DesiredDroplet, DesiredState } from "../core/desired.js";
import type { Diagnostic } from "../core/diagnostics.js";
import { ApiClient } from "../core/http.js";
import type { ApplyResult, ModulePlan, PlanOp, Provider, RunContext } from "../core/plan.js";
import { parseCidr, ValueError } from "../core/values.js";
import { inspectFirewalls, legacyAttachmentIds, managedName, planManagedFirewalls, sameFirewall, settledFirewall, type FirewallBody } from "./managed.js";

type FirewallEndpoint = {
  addresses?: string[];
  droplet_ids?: number[];
  tags?: string[];
  load_balancer_uids?: string[];
  kubernetes_ids?: string[];
};

/** A DigitalOcean cloud firewall as read from GET /v2/firewalls. */
export interface DoFirewall {
  id: string;
  name: string;
  status?: string;
  pending_changes?: Array<{ droplet_id: number; removing: boolean; status: string }>;
  droplet_ids: number[];
  tags: string[];
  inbound_rules: Array<{
    protocol: "tcp" | "udp" | "icmp";
    /** "8443", "8000-8010", "all" or "0" (icmp). */
    ports: string;
    action?: "allow" | "deny";
    sources: FirewallEndpoint;
  }>;
  outbound_rules: Array<{
    protocol: "tcp" | "udp" | "icmp";
    ports: string;
    action?: "allow" | "deny";
    destinations: FirewallEndpoint;
  }>;
}

export interface FirewallObserved {
  firewalls: DoFirewall[];
}

/** Where a desired rule comes from in the droplet file. */
export type RuleOrigin = "allow.droplet" | "allow.ip" | "swarm";

/** One inbound rule a droplet file implies, before it is mapped onto DigitalOcean firewalls. */
export interface DesiredFirewallRule {
  /** The callee: the droplet whose file declares the rule. */
  droplet: string;
  protocol: "tcp" | "udp";
  /** "8443" or "8000-8010". */
  ports: string;
  /** The caller. */
  source:
    | { kind: "droplet"; name: string; address: string; addressKind: "private" | "public" }
    | { kind: "address"; cidr: string };
  origin: RuleOrigin;
  /** allow.droplet across regions (no VPC peering): public IP used; flagged in the PR comment. */
  crossRegion?: boolean;
  note?: string;
}

// ---------------------------------------------------------------------------------------------
// firewallRules
// ---------------------------------------------------------------------------------------------

/** Docker Swarm ports (decision 13): 2377/tcp to managers; 7946/tcp+udp and 4789/udp between all members. */
const SWARM_MANAGER_PORTS: ReadonlyArray<["tcp" | "udp", string]> = [["tcp", "2377"]];
const SWARM_MEMBER_PORTS: ReadonlyArray<["tcp" | "udp", string]> = [
  ["tcp", "7946"],
  ["udp", "7946"],
  ["udp", "4789"],
];

/** Droplets a rule can be attached to or come from: they exist, or apply creates them. */
const placed = (d: DesiredDroplet): boolean => d.status === "exists" || d.status === "create";

/** The address a caller reaches a callee from: private in the same region, public across regions. */
function callerAddress(callee: DesiredDroplet, caller: DesiredDroplet): { address: string; addressKind: "private" | "public"; crossRegion: boolean } {
  if (!callee.region || !caller.region) return { address: KNOWN_AFTER_CREATE, addressKind: "private", crossRegion: false };
  if (callee.region === caller.region) return { address: caller.privateIpv4 ?? KNOWN_AFTER_CREATE, addressKind: "private", crossRegion: false };
  return { address: caller.publicIpv4 ?? KNOWN_AFTER_CREATE, addressKind: "public", crossRegion: true };
}

/** How a rule's source is written in keys and messages: a CIDR, or the caller's name while its IP is unknown. */
export function sourceText(s: DesiredFirewallRule["source"]): string {
  if (s.kind === "address") return s.cidr;
  return s.address === KNOWN_AFTER_CREATE ? `${s.name} ${s.addressKind} IP ${KNOWN_AFTER_CREATE}` : toCidr(s.address);
}

const ruleKey = (r: DesiredFirewallRule): string => `${r.droplet} inbound ${r.protocol}/${r.ports} ${sourceText(r.source)}`;

/**
 * Pure: every inbound rule implied by allow.droplet, allow.ip and swarm (all-pairs: 2377/tcp to
 * managers, 7946/tcp+udp and 4789/udp between members). ESP (protocol 50, encrypted overlay) can't
 * be expressed in a DigitalOcean firewall: a warning diagnostic per cluster, no rule.
 * Same region -> caller's private IP; different region -> public IP and crossRegion: true.
 * Never throws: callers without a droplet file, and droplets that are missing or conflicting, are
 * skipped (the checks and the desired state report them). Duplicates (swarm and allow.droplet
 * implying the same rule) are kept once, the first one found.
 */
export function firewallRules(desired: DesiredState): { rules: DesiredFirewallRule[]; diagnostics: ModulePlan["diagnostics"] } {
  const rules: DesiredFirewallRule[] = [];
  const diagnostics: Diagnostic[] = [];
  const seen = new Set<string>();
  const add = (r: DesiredFirewallRule) => {
    const k = ruleKey(r);
    if (seen.has(k)) return;
    seen.add(k);
    rules.push(r);
  };
  const byName = new Map(desired.droplets.map((d) => [d.name, d]));

  for (const callee of desired.droplets.filter(placed)) {
    for (const a of callee.spec.allow.droplet) {
      const caller = byName.get(a.from);
      if (!caller || !placed(caller)) continue;
      const { address, addressKind, crossRegion } = callerAddress(callee, caller);
      for (const p of a.ports) {
        add({
          droplet: callee.name,
          protocol: p.protocol,
          ports: portsOf(p.from, p.to),
          source: { kind: "droplet", name: caller.name, address, addressKind },
          origin: "allow.droplet",
          ...(crossRegion ? { crossRegion: true } : {}),
          ...(a.note ? { note: a.note } : {}),
        });
      }
    }
    for (const x of callee.spec.allow.ip) {
      for (const p of x.ports) {
        add({
          droplet: callee.name,
          protocol: p.protocol,
          ports: portsOf(p.from, p.to),
          source: { kind: "address", cidr: x.from },
          origin: "allow.ip",
          ...(x.note ? { note: x.note } : {}),
        });
      }
    }
  }

  const clusters = new Map<string, DesiredDroplet[]>();
  for (const d of desired.droplets.filter(placed)) {
    if (d.spec.swarm) clusters.set(d.spec.swarm.cluster, [...(clusters.get(d.spec.swarm.cluster) ?? []), d]);
  }
  for (const [cluster, members] of [...clusters.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const encrypted = members.filter((m) => m.spec.swarm!.encrypted_overlay);
    if (encrypted.length) {
      const first = encrypted[0]!;
      diagnostics.push({
        level: "warning",
        code: "swarm-esp",
        file: first.source,
        path: "swarm.encrypted_overlay",
        droplet: first.name,
        message:
          `swarm cluster "${cluster}" uses an encrypted overlay, which needs ESP (IP protocol 50) between members. ` +
          "A DigitalOcean cloud firewall can only allow tcp, udp and icmp, so ESP can't be expressed and no rule is planned for it",
      });
    }
    for (const callee of members) {
      const ports = [...(callee.spec.swarm!.role === "manager" ? SWARM_MANAGER_PORTS : []), ...SWARM_MEMBER_PORTS];
      for (const peer of members) {
        if (peer === callee) continue;
        const { address, addressKind, crossRegion } = callerAddress(callee, peer);
        for (const [protocol, port] of ports) {
          add({
            droplet: callee.name,
            protocol,
            ports: port,
            source: { kind: "droplet", name: peer.name, address, addressKind },
            origin: "swarm",
            ...(crossRegion ? { crossRegion: true } : {}),
          });
        }
      }
    }
  }
  return { rules, diagnostics };
}

// ---------------------------------------------------------------------------------------------
// planFirewall
// ---------------------------------------------------------------------------------------------

const portsOf = (from: number, to: number): string => (from === to ? `${from}` : `${from}-${to}`);

function toCidr(a: string): string {
  try {
    return parseCidr(a);
  } catch (e) {
    if (e instanceof ValueError) return a.trim().toLowerCase();
    throw e;
  }
}

export function planFirewall(desired: DesiredState, observed: FirewallObserved): ModulePlan {
  const { rules, diagnostics } = firewallRules(desired);
  const managed = planManagedFirewalls(desired, observed.firewalls, rules);
  return { ...managed, diagnostics: [...diagnostics, ...managed.diagnostics] };
}

// ---------------------------------------------------------------------------------------------
// observe and apply
// ---------------------------------------------------------------------------------------------

export const DO_API = "https://api.digitalocean.com";
const PER_PAGE = 200;
const MAX_PAGES = 50;

interface FirewallsPage {
  firewalls?: unknown[];
  links?: { pages?: { next?: string } };
  meta?: { total?: number };
}

function toFirewall(raw: unknown): DoFirewall {
  const f = (raw ?? {}) as Partial<DoFirewall>;
  return {
    id: String(f.id ?? ""),
    name: String(f.name ?? ""),
    ...(f.status !== undefined ? { status: f.status } : {}),
    ...(Array.isArray(f.pending_changes) ? { pending_changes: f.pending_changes } : {}),
    droplet_ids: Array.isArray(f.droplet_ids) ? f.droplet_ids : [],
    tags: Array.isArray(f.tags) ? f.tags : [],
    inbound_rules: Array.isArray(f.inbound_rules) ? f.inbound_rules.map((r) => ({ ...r, sources: r.sources ?? {} })) : [],
    outbound_rules: Array.isArray(f.outbound_rules) ? f.outbound_rules.map((r) => ({ ...r, destinations: r.destinations ?? {} })) : [],
  };
}

const firewallClient = (ctx: RunContext, write: boolean) => new ApiClient({
  baseUrl: DO_API,
  headers: { Authorization: `Bearer ${ctx.secrets.require("DO_TOKEN")}` },
  fetch: ctx.fetch,
  allowWrites: write && ctx.mode === "apply" && ctx.allowWrites,
  name: "digitalocean",
});

/** GET all pages. Enforcement needs complete attachment data to detect overlapping firewalls. */
export async function observeFirewalls(ctx: RunContext, strict = false): Promise<FirewallObserved> {
  const client = firewallClient(ctx, false);
  const firewalls: DoFirewall[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const body = await client.get<FirewallsPage>("/v2/firewalls", { page, per_page: PER_PAGE });
    if (strict && !Array.isArray(body.firewalls)) throw new Error("DigitalOcean did not return the firewall list");
    for (const raw of body.firewalls ?? []) {
      const f = raw as Partial<DoFirewall> | null;
      if (strict && (!f?.id || !f.name || !(f.tags === null || Array.isArray(f.tags)) || !(f.droplet_ids === null || Array.isArray(f.droplet_ids)))) {
        throw new Error("DigitalOcean did not return complete firewall attachments; check droplet:read and tag:read scopes");
      }
      firewalls.push(toFirewall(raw));
    }
    if (!body.links?.pages?.next) {
      if (strict && (body.meta?.total !== firewalls.length || new Set(firewalls.map((f) => f.id)).size !== firewalls.length)) {
        throw new Error("DigitalOcean returned an incomplete firewall listing; refusing managed firewall changes");
      }
      return { firewalls };
    }
  }
  throw new Error(`digitalocean GET /v2/firewalls: more than ${MAX_PAGES} pages`);
}

const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const POLLS = 18;

async function reconcileFirewall(ctx: RunContext, op: PlanOp): Promise<void> {
  const targetId = Number(op.ids?.droplet);
  const desired = op.after as FirewallBody;
  if (!op.droplet || !op.ids?.region || !Number.isSafeInteger(targetId) || targetId <= 0 ||
      op.key !== managedName(op.droplet) || desired?.name !== op.key || desired.tags?.length !== 0 ||
      desired.droplet_ids?.length !== 1 || desired.droplet_ids[0] !== targetId) {
    throw new Error("managed firewall operation is missing its resolved target");
  }
  const client = firewallClient(ctx, true);
  const { droplet: live } = await client.get<{ droplet?: { id: number; name: string; region?: { slug: string }; tags?: string[] | null } }>(`/v2/droplets/${targetId}`);
  if (live?.id !== targetId || live.name !== op.droplet || live.region?.slug !== op.ids.region || !Array.isArray(live.tags)) {
    throw new Error("the resolved droplet's identity or attachment metadata no longer matches the plan");
  }
  const { firewalls } = await observeFirewalls(ctx, true);
  const { owned: current, legacy } = inspectFirewalls(firewalls, op.key, targetId, live.tags);
  if (legacyAttachmentIds(legacy) !== op.ids.legacy) throw new Error("legacy firewall coverage changed after planning; re-plan before applying");
  if (op.action === "create" ? current !== undefined :
    !current || !ID.test(current.id) || current.id !== op.ids.firewall || !op.before || !settledFirewall(current) || !sameFirewall(current, op.before as FirewallBody)) {
    throw new Error("the firewall changed after planning; re-plan before applying");
  }
  const method = current ? "PUT" : "POST";
  const path = current ? `/v2/firewalls/${current.id}` : "/v2/firewalls";
  const response = await client.request<{ firewall?: { id: string } }>(method, path, { body: desired });
  const id = response.firewall?.id;
  if (!id || !ID.test(id) || (current && id !== current.id)) {
    throw new Error("DigitalOcean did not return the expected firewall ID; inspect the live firewall before retrying");
  }
  for (let i = 0; i < POLLS; i++) {
    const read = await client.get<{ firewall?: unknown }>(`/v2/firewalls/${id}`);
    const fw = toFirewall(read.firewall);
    if (fw.status === "failed" || fw.pending_changes?.some((c) => c.status === "failed")) break;
    if (fw.id === id && settledFirewall(fw) && sameFirewall(fw, desired)) return;
    if (i + 1 < POLLS) await ctx.sleep(5_000);
  }
  throw new Error("DigitalOcean did not confirm the managed firewall policy and attachment; inspect it before publishing routes");
}

/** Apply creates/updates only. Do not proceed to other operations after a reconciliation failure. */
export async function applyFirewall(ops: PlanOp[], ctx?: RunContext): Promise<ApplyResult> {
  const writes = ops.filter((o) => o.action !== "report");
  const bad = writes.find((o) => !ctx || ctx.mode !== "apply" || !ctx.allowWrites || o.provider !== "digitalocean" || o.module !== "firewall" ||
    o.kind !== "firewall" || o.pending || (o.action !== "create" && o.action !== "update"));
  if (bad) throw new Error(`refusing ${bad.action} ${bad.key}: only managed firewall creates and updates are allowed in apply mode`);
  const result: ApplyResult = { module: "firewall", applied: [], failed: [], skipped: ops.filter((o) => o.action === "report").map((op) => ({ op, reason: "report-only" })) };
  for (const op of writes) {
    if (result.failed.length) { result.skipped.push({ op, reason: "an earlier firewall failed" }); continue; }
    try {
      await reconcileFirewall(ctx!, op);
      result.applied.push(op);
    } catch (e) {
      result.failed.push({ op, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return result;
}

export function createFirewallProvider(ctx: RunContext): Provider<FirewallObserved> {
  return {
    module: "firewall",
    observe: (desired) => observeFirewalls(ctx, desired.droplets.length > 0),
    diff: (desired, observed) => planFirewall(desired, observed),
    apply: (ops) => applyFirewall(ops, ctx),
  };
}
