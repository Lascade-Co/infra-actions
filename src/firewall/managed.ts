// Phase 5 opt-in: one managed DigitalOcean firewall for the uniquely resolved droplet name.
import { isIPv4 } from "node:net";
import { KNOWN_AFTER_CREATE } from "../core/constants.js";
import type { DesiredDroplet, DesiredState } from "../core/desired.js";
import type { ModulePlan, PlanOp } from "../core/plan.js";
import { parseCidr, ValueError } from "../core/values.js";
import type { DesiredFirewallRule, DoFirewall } from "./index.js";

export type FirewallBody = Pick<DoFirewall, "name" | "droplet_ids" | "tags" | "inbound_rules" | "outbound_rules">;
type Sources = DoFirewall["inbound_rules"][number]["sources"];
type Protocol = DoFirewall["inbound_rules"][number]["protocol"];
const WORLD = ["0.0.0.0/0", "::/0"];
const MAX_RULES = 50; // Includes outbound rules.
const MAX_SOURCES = 1000;

export const managedName = (name: string): string => `infra-${name}`;

/** A matching reserved name is ours only with one exact ID attachment and no tags. */
export function inspectFirewalls(firewalls: readonly DoFirewall[], name: string, id: number | undefined, tags: readonly string[]): { owned?: DoFirewall; legacy: DoFirewall[] } {
  const named = firewalls.filter((fw) => fw.name.toLowerCase() === name);
  const [owned] = named;
  if (owned && id === undefined) throw new Error(`firewall name ${name} is already in use; refusing to provision a droplet that cannot claim it`);
  if (named.length > 1 || (owned && (owned.name !== name || owned.tags.length || owned.droplet_ids.length !== 1 || owned.droplet_ids[0] !== id))) {
    throw new Error(`firewall name ${name} is taken without the expected exclusive attachment to droplet ${id}`);
  }
  const legacy = firewalls.filter((fw) => fw !== owned && ((id !== undefined && fw.droplet_ids.includes(id)) || fw.tags.some((tag) => tags.includes(tag))));
  const competing = legacy.find((fw) => fw.name.toLowerCase().startsWith("infra-"));
  if (competing) throw new Error(`droplet ${id} is also covered by the reserved managed firewall ${competing.name}`);
  return { ...(owned ? { owned } : {}), legacy };
}

export const legacyAttachmentIds = (legacy: readonly DoFirewall[]): string => legacy.map((fw) => fw.id).sort().join(",");

export function firewallBody({ name, droplet_ids, tags, inbound_rules, outbound_rules }: FirewallBody): FirewallBody {
  return { name, droplet_ids, tags, inbound_rules, outbound_rules };
}

/** Compare what the API actually returned, not array order, host mask spelling or allow defaults. */
function canonical(body: FirewallBody): string {
  const targets = (s: Sources) => JSON.stringify({
    addresses: [...new Set((s.addresses ?? []).map((address) => {
      try { return parseCidr(address); } catch (e) { if (e instanceof ValueError) return address; throw e; }
    }))].sort(),
    droplet_ids: [...new Set(s.droplet_ids ?? [])].sort((a, b) => a - b),
    tags: [...new Set(s.tags ?? [])].sort(),
    load_balancer_uids: [...new Set(s.load_balancer_uids ?? [])].sort(),
    kubernetes_ids: [...new Set(s.kubernetes_ids ?? [])].sort(),
  });
  const rule = (p: Protocol, ports: string, action: string | undefined, end: Sources) =>
    JSON.stringify([p, ["0", "all", "1-65535"].includes(ports) ? "all" : ports, action ?? "allow", targets(end)]);
  return JSON.stringify([
    body.name, [...body.droplet_ids].sort((a, b) => a - b), [...body.tags].sort(),
    body.inbound_rules.map((r) => rule(r.protocol, r.ports, r.action, r.sources)).sort(),
    body.outbound_rules.map((r) => rule(r.protocol, r.ports, r.action, r.destinations)).sort(),
  ]);
}

export const sameFirewall = (left: FirewallBody, right: FirewallBody): boolean => canonical(left) === canonical(right);
export const settledFirewall = (fw: DoFirewall): boolean => fw.status === "succeeded" && !fw.pending_changes?.length;

/** Only derive a port for a local HTTP(S) origin; refuse to guess for other forms. */
function originPort(d: DesiredDroplet): string | undefined {
  if (!d.web) return undefined;
  // Create plans can validate a template before the real address is available. The same
  // check runs again after provisioning, with the droplet's actual private address.
  const ip = d.privateIpv4 ?? (d.status === "create" && d.web.origin.includes("{ip}") ? "192.0.2.1" : undefined);
  if (!ip) return undefined;
  try {
    const url = new URL(d.web.origin.replaceAll("{ip}", ip));
    if (url.hostname !== ip || (url.protocol !== "http:" && url.protocol !== "https:")) return undefined;
    return url.port || (url.protocol === "http:" ? "80" : "443");
  } catch {
    return undefined;
  }
}

function inboundRules(d: DesiredDroplet, connectors: readonly number[], declared: readonly DesiredFirewallRule[]): FirewallBody["inbound_rules"] {
  const ports = new Map<string, { protocol: Protocol; ports: string; addresses: Set<string>; ids: Set<number> }>();
  const entry = (protocol: Protocol, port: string) => {
    const key = `${protocol}/${port}`;
    let row = ports.get(key);
    if (!row) { row = { protocol, ports: port, addresses: new Set(), ids: new Set() }; ports.set(key, row); }
    return row;
  };
  for (const address of WORLD) entry("icmp", "0").addresses.add(address);
  const web = originPort(d);
  for (const id of connectors) {
    entry("tcp", "22").ids.add(id);
    if (web) entry("tcp", web).ids.add(id);
    for (const { port } of d.spec.allow.tunnel) entry(port.protocol, String(port.from)).ids.add(id);
  }
  for (const r of declared) {
    const address = r.source.kind === "address" ? r.source.cidr : r.source.address === KNOWN_AFTER_CREATE
      ? `${r.source.name} ${r.source.addressKind} IP ${KNOWN_AFTER_CREATE}`
      : parseCidr(r.source.address);
    entry(r.protocol, r.ports).addresses.add(address);
  }
  return [...ports.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, r]) => ({
    protocol: r.protocol,
    ports: r.ports,
    sources: {
      ...(r.addresses.size ? { addresses: [...r.addresses].sort() } : {}),
      ...(r.ids.size ? { droplet_ids: [...r.ids].sort((a, b) => a - b) } : {}),
    },
  }));
}

export function planManagedFirewalls(desired: DesiredState, firewalls: readonly DoFirewall[], rules: readonly DesiredFirewallRule[]): ModulePlan {
  const plan: ModulePlan = { module: "firewall", ops: [], diagnostics: [], unchanged: 0 };
  const byName = new Map(desired.droplets.map((d) => [d.name, d]));
  for (const d of desired.droplets) {
    if (d.spec.firewall !== "enforce") continue;
    const fail = (code: string, message: string) => {
      plan.diagnostics.push({ level: "error", code, message, droplet: d.name, file: d.source, path: "firewall" });
    };
    const creating = d.status === "create" && !d.frozen;
    const id = d.status === "exists" ? d.observed?.id : undefined;
    if (!creating && (id === undefined || !Number.isSafeInteger(id) || id <= 0)) {
      fail("firewall-identity", `enforcement requires one existing or provisionable droplet named ${d.name}; observed ${d.status}${d.frozen ? " (frozen)" : ""}`);
      continue;
    }
    const name = managedName(d.name);
    let attachments: ReturnType<typeof inspectFirewalls>;
    try { attachments = inspectFirewalls(firewalls, name, id, d.observed?.tags ?? d.tags); } catch (e) {
      fail("firewall-conflict", (e as Error).message);
      continue;
    }
    const { owned: current, legacy } = attachments;
    if (legacy.length) plan.diagnostics.push({
      level: "warning", code: "firewall-overlap", droplet: d.name, file: d.source, path: "firewall",
      message: `legacy firewall(s) ${legacy.map((fw) => fw.name).sort().join(", ")} still cover this droplet. They are left in place. DigitalOcean combines allow rules; the managed firewall is not the only policy until the legacy attachments are removed.`,
    });
    const region = d.region;
    const connectors = region ? desired.droplets.filter((c) => c.spec.tunnel === region) : [];
    // A connector may opt in for its own region only. Its SSH arrives from whichever of the region's
    // connectors carries the WARP flow (itself or a peer), so it gets the same 22-from-connectors rule.
    // A connector of another region, or one that is not created yet, would be locked out of SSH.
    const ownRegion = !d.spec.tunnel || (d.spec.tunnel === region && !creating);
    if (!region || !d.tunnelId || (!creating && !d.privateIpv4) || !connectors.length || !ownRegion || connectors.some((c) =>
      c.region !== region || c.status !== "exists" || c.observed?.status !== "active" || !c.privateIpv4)) {
      fail("firewall-connectors", `enforcement needs a private target and existing active tunnel connector(s) declared for ${region ?? "the target region"}; a connector may opt in only as an existing connector of its own region`);
      continue;
    }
    const encrypted = d.spec.swarm && desired.droplets.some((peer) => peer.spec.swarm?.cluster === d.spec.swarm?.cluster && peer.spec.swarm?.encrypted_overlay);
    if (d.spec.health || encrypted || (d.web && !originPort(d))) {
      fail("firewall-unsupported", "enforcement does not yet support a private health probe, encrypted Swarm overlay, or non-local HTTP(S) origin");
      continue;
    }
    const willCreate = (caller: string) => { const c = byName.get(caller); return c?.status === "create" && !c.frozen; };
    const missing = d.spec.allow.droplet.find((r) => byName.get(r.from)?.status !== "exists" && !willCreate(r.from));
    if (missing) {
      fail("firewall-source", `caller ${missing.from} neither exists nor can be provisioned; refusing to omit it from the firewall`);
      continue;
    }
    const declared = rules.filter((r) => r.droplet === d.name);
    if (declared.some(({ source }) => source.kind === "droplet" && !isIPv4(source.address) &&
      !(source.address === KNOWN_AFTER_CREATE && willCreate(source.name)))) {
      fail("firewall-source", "a required existing caller does not have the IPv4 address needed by this firewall");
      continue;
    }
    const pending = creating || declared.some(({ source }) => source.kind === "droplet" && source.address === KNOWN_AFTER_CREATE);
    for (const r of declared) {
      if (r.crossRegion && r.source.kind === "droplet") plan.diagnostics.push({
        level: "warning", code: "firewall-cross-region", droplet: d.name,
        message: `${r.source.name} is in a different region: ${r.protocol}/${r.ports} will allow its public IPv4 address`,
      });
    }
    const policy = {
      name, tags: [],
      inbound_rules: inboundRules(d, connectors.map((c) => c.observed!.id), declared),
      outbound_rules: [
        { protocol: "icmp", ports: "0", destinations: { addresses: WORLD } },
        { protocol: "tcp", ports: "0", destinations: { addresses: WORLD } },
        { protocol: "udp", ports: "0", destinations: { addresses: WORLD } },
      ],
    } satisfies Omit<FirewallBody, "droplet_ids">;
    if (policy.inbound_rules.length + policy.outbound_rules.length > MAX_RULES || policy.inbound_rules.some(({ sources: s }) =>
      (s.addresses?.length ?? 0) + (s.droplet_ids?.length ?? 0) > MAX_SOURCES)) {
      fail("firewall-limits", "enforcement would exceed DigitalOcean's firewall rule or source limit");
      continue;
    }
    if (current && !settledFirewall(current)) {
      fail("firewall-unsettled", `firewall ${name} has not successfully applied its last changes; check DigitalOcean before proceeding`);
      continue;
    }
    if (current && !pending && id !== undefined && sameFirewall(current, { ...policy, droplet_ids: [id] })) { plan.unchanged++; continue; }
    const op: PlanOp = {
      module: "firewall", provider: "digitalocean", kind: "firewall", key: name, droplet: d.name,
      action: current ? "update" : "create",
      before: current ? firewallBody(current) : null,
      after: { ...policy, droplet_ids: [id ?? KNOWN_AFTER_CREATE] },
      ids: { region, legacy: legacyAttachmentIds(legacy), ...(id !== undefined ? { droplet: String(id) } : {}), ...(current ? { firewall: current.id } : {}) },
      ...(pending ? { pending: true } : {}),
      reason: current ? "reconcile the exclusive managed firewall" : "attach the exclusive firewall to the droplet resolved by name",
    };
    plan.ops.push(op);
  }
  return plan;
}
