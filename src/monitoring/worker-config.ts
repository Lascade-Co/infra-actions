// The monitoring Worker's public deployment data (MONITORING_CONFIG), built from reviewed desired
// state. Pure and deterministic. It holds no credentials, origins, URLs or addresses: routing
// and owners' user ids come only from the verified OneUptime getter and zone tags only from observed account zones.
// Both packages use the same data-only contracts; the Worker keeps its Cloudflare globals separate.
import type { Zone } from "../cloudflare/types.js";
import { monitoredMembers, type DesiredState, type MonitoredMember } from "../core/desired.js";
import type { Diagnostic } from "../core/diagnostics.js";
import type { OneUptimeRefs, RoutingIds } from "../oneuptime/refs.js";
import monitoringSchema from "../../schema/monitoring.schema.json" with { type: "json" };
import { createHash } from "node:crypto";
import { canonicalJson, configHash } from "./canonical.js";
import type { EffectiveNode } from "./resolve.js";
import type { Settings } from "./types.js";
import { validOwners, validRouting, workerOf, type ApprovedHost, type ServiceConfig, type Tombstone, type WorkerConfigV1, type WorkerNode } from "./worker-contract.js";
export type { ApprovedHost, ServiceConfig, Tombstone, VerifierMaterial, WorkerConfigV1, WorkerNode } from "./worker-contract.js";

/** Pass the OneUptime provider after a successful apply (its verified getter), not refs built from a raw snapshot. */
export type RoutingSource = Pick<OneUptimeRefs, "monitoringIds" | "ownerUserIds">;

export interface WorkerConfigInputs {
  /**
   * Read-only observed Cloudflare zones of the account (CloudflareObserved.zones). Desired state names
   * zones but has no ids. A host's closest zone must also be listed in account.yaml.
   */
  zones: readonly Pick<Zone, "id" | "name">[];
  /**
   * The generation to publish for each service, chosen by the trusted deploy step from the deployed
   * Worker state: positive, and above every generation already prepared or tombstoned for that service.
   */
  generations: ReadonlyMap<string, number>;
  /**
   * The credential generation installed with each agent node's config (the agent inventory's
   * Enrollment.credentialGeneration). Required for every node that runs the agent; never invented here.
   * Nodes without an agent hash with 0. This is the single source: pass the same map (rolloutInputs) to
   * reconstructAgentIntent, or the Worker candidate expects hashes no node reports.
   */
  credentialGenerations: ReadonlyMap<string, number>;
  /** Removed services to revoke, from the trusted deployed Worker state. */
  tombstones?: readonly Tombstone[];
}

/** Matches the Worker's coordinator: prepare is refused above this estimated edge history. */
export const HISTORY_BUDGET = 640 * 1024;
const CONFIG_LIMIT = 512 * 1024;
const MAX_NAMES = 64;
const MAX_NODES = 64;

/** The same conservative estimate as monitoring-worker/src/storage.ts historyBytes (kept equal by test). */
export function historyBytes(d: ServiceConfig): number {
  if (!d.hosts.length) return 0;
  const checks = d.nodes.find((n) => n.node === d.service)?.settings.checks ?? {};
  const minutes = Math.max(5, checks.http_unavailable?.duration_minutes ?? 0, checks.http_5xx?.window_minutes ?? 0);
  const window = 160 + 2 * d.service.length + d.hosts.reduce((n, h) => n + h.name.length + 290 +
    Math.min(5, h.failurePaths?.length ?? 0) * (Math.max(0, ...(h.failurePaths ?? []).map((p) => p.length)) + 40), 0);
  return (minutes + 10) * window;
}

/** Diagnostics carry names; the message has counts only, so it is safe in public logs. */
export class WorkerConfigError extends Error {
  constructor(readonly diagnostics: Diagnostic[]) {
    super(`Monitoring Worker configuration not built: ${diagnostics.length} problem(s)`);
    this.name = "WorkerConfigError";
  }
}

/** The exact MONITORING_CONFIG text: sorted keys at every depth, arrays in builder order. */
export function workerConfigJson(config: WorkerConfigV1): string {
  return canonicalJson(config);
}

const domain = new RegExp(monitoringSchema.definitions.domain.pattern);
const zoneTag = /^[a-f0-9]{32}$/;
const generation = (n: number | undefined): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 1;
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** A configuration with the account it needs: present only while it has a slot of a Worker service (trust() requires it then). */
export function withAccount({ services, tombstones }: WorkerConfigV1, account: string | undefined): WorkerConfigV1 {
  return { v: 1, ...(account !== undefined && services.some((s) => workerOf(s.service) !== undefined) ? { account } : {}), services, tombstones };
}

/** A node's configHash as its Worker entry carries it (and its agent checks it). A Worker's covers its owners too: nothing
 * else compares them with what was last deployed, so an owner change that was held or refused would never be retried. */
function nodeConfigHash(node: EffectiveNode, mode: string, service: string, credentialGeneration: number): string {
  const hash = configHash({ v: 1, ...(node.version ? { version: node.version } : {}), mode, service, node: node.node, credentialGeneration,
    workloads: [...node.workloads], settings: JSON.parse(canonicalJson(node.settings)) as Settings } as Parameters<typeof configHash>[0]);
  return workerOf(service) === undefined ? hash : createHash("sha256").update(canonicalJson([hash, node.ownerSetId])).digest("hex");
}

/**
 * A service slot's reviewed content, independent of zone tags, live routing ids and generations: each node's configHash
 * (which covers its mode, version, settings, workloads and credential generation) and the approved host names. Recorded
 * with each journaled activation from the slot the Worker reads back, so a plan can tell, read-only, whether the last
 * committed config is what desired state now asks for.
 */
export function serviceContent(slot: { nodes: readonly { node: string; configHash: string }[]; hosts: readonly { name: string }[] }): string {
  const nodes = slot.nodes.map((n) => [n.node, n.configHash]).sort((a, b) => byText(a[0]!, b[0]!));
  return createHash("sha256").update(canonicalJson({ nodes, hosts: slot.hosts.map((h) => h.name).sort(byText) })).digest("hex");
}

/** serviceContent of an edge-only service (no agent node) from its resolved nodes, as workerConfig would publish it;
 * undefined for a service with an agent, or one not published (no root in shadow or live, or mixed modes). */
export function desiredEdgeContent(service: string, nodes: readonly EffectiveNode[]): string | undefined {
  const published = nodes.filter((n) => n.service === service && (n.mode === "shadow" || n.mode === "live"));
  const root = published.find((n) => n.node === service);
  if (!root || published.some((n) => n.needsAgent || n.version || n.mode !== root.mode)) return undefined;
  try {
    return serviceContent({ nodes: published.map((n) => ({ node: n.node, configHash: nodeConfigHash(n, root.mode, service, 0) })),
      hosts: [...new Set(root.hosts)].map((name) => ({ name })) });
  } catch {
    return undefined;
  }
}

/**
 * serviceContent of a service with agents while every agent already runs what is desired, so that only its hostnames can
 * differ from the slot last committed; undefined for any other (its agents' own changes carry the Worker's then).
 */
export function desiredAgentContent(service: string, nodes: readonly EffectiveNode[],
  running: (node: EffectiveNode) => { credentialGeneration: number; configHash: string } | undefined): string | undefined {
  const root = nodes.find((n) => n.node === service);
  if (!root || nodes.some((n) => n.mode !== root.mode || (n.mode !== "shadow" && n.mode !== "live"))) return undefined;
  const hashes: { node: string; configHash: string }[] = [];
  for (const n of nodes) {
    const agent = n.version ? running(n) : undefined;
    if (n.version && !agent) return undefined;
    const configHash = nodeConfigHash(n, root.mode, service, agent?.credentialGeneration ?? 0);
    if (agent && agent.configHash !== configHash) return undefined;
    hashes.push({ node: n.node, configHash });
  }
  return serviceContent({ nodes: hashes, hosts: [...new Set(root.hosts)].map((name) => ({ name })) });
}

export function workerConfig(desired: DesiredState, refs: RoutingSource, inputs: WorkerConfigInputs): WorkerConfigV1 {
  const diagnostics: Diagnostic[] = [];
  const fail = (code: string, message: string, at?: MonitoredMember) =>
    diagnostics.push({ level: "error", code, message, ...(at ? { file: at.source, ...(at.kind === "droplet" ? { droplet: at.name } : {}) } : {}) });

  // Only opted-in nodes in an effective shadow or live mode; anything else is never published.
  const groups = new Map<string, MonitoredMember[]>();
  const monitored = monitoredMembers(desired);
  for (const member of monitored) {
    const { mode, service } = member.monitoring;
    if (mode !== "shadow" && mode !== "live") continue;
    groups.set(service, [...(groups.get(service) ?? []), member]);
  }

  const zoneOf = zoneLookup(desired, inputs.zones);
  const services: ServiceConfig[] = [];
  for (const name of [...groups.keys()].sort(byText)) {
    const members = groups.get(name)!;
    const root = members.find((m) => m.name === name);
    const at = root ?? members[0]!;
    if (!root) { fail("monitoring-worker-service", "The service root is not an opted-in node", at); continue; }
    const { mode, ownerSetId, hosts: approved, settings: { incident } } = root.monitoring;
    if (members.some(({ monitoring: m }) => m.mode !== mode || m.ownerSetId !== ownerSetId ||
        m.settings.incident.recovery_minutes !== incident.recovery_minutes)) {
      fail("monitoring-worker-service", "Linked nodes must share the root's mode, owners and recovery policy", at);
      continue;
    }
    if (members.length > MAX_NODES) fail("monitoring-worker-limit", `A service may have at most ${MAX_NODES} nodes`, at);

    const serviceGeneration = inputs.generations.get(name);
    if (!generation(serviceGeneration)) fail("monitoring-worker-generation", "The service needs a positive deployment generation", at);

    // The root owns the edge: its approved hostnames, root first, then the rest in a stable order.
    const hosts: ApprovedHost[] = [];
    for (const host of [name, ...[...new Set(approved)].filter((h) => h !== name).sort(byText)]) {
      if (!approved.includes(host)) continue;
      const tag = zoneOf(host);
      if (tag) hosts.push({ name: host, zoneTag: tag });
      else fail("monitoring-worker-zone", "An approved hostname has no unique observed zone listed in account.yaml", at);
    }

    // Every node carries its own host settings and hash; root first, then linked nodes by name.
    const ordered = [root, ...members.filter((m) => m !== root).sort((a, b) => byText(a.name, b.name))];
    const nodes: WorkerNode[] = [];
    for (const member of ordered) {
      const node = member.monitoring;
      const credentialGeneration = node.version ? inputs.credentialGenerations.get(node.node) : 0;
      if (credentialGeneration === undefined || !Number.isSafeInteger(credentialGeneration) || credentialGeneration < 0) {
        fail("monitoring-worker-credential", "An agent node needs its installed credential generation", member);
        continue;
      }
      const workloads = [...node.workloads];
      let settings: Settings, hash: string;
      try {
        settings = JSON.parse(canonicalJson(node.settings)) as Settings;
        hash = nodeConfigHash(node, mode, name, credentialGeneration);
      } catch {
        fail("monitoring-worker-settings", "A node's settings are not valid v1 monitoring configuration", member);
        continue;
      }
      nodes.push({ node: node.node, ...(node.version ? { version: node.version } : {}), configHash: hash, workloads, settings });
    }

    // Live routing only from the verified getter; shadow neither asks for nor carries routes.
    let routing: RoutingIds | undefined, owners: string[] | undefined;
    if (mode === "live") {
      const ids = refs.monitoringIds(ownerSetId);
      if (validRouting(ids)) routing = ids;
      else fail("monitoring-worker-routing", "Live monitoring needs distinct verified incident severity, alert severity and policy ids for each level", at);
      // Who hears of an incident never decides whether it is monitored: without usable ids OneUptime tells its project owners.
      const people = [...refs.ownerUserIds?.(ownerSetId) ?? []].sort(byText);
      if (validOwners(people)) owners = people;
    }

    if (!generation(serviceGeneration) || nodes.length !== members.length || hosts.length !== new Set(approved).size) continue;
    if (mode === "live" && !routing) continue;
    const { env } = root;
    const service: ServiceConfig = { service: name, ...(env === undefined ? {} : { environment: env }),
      generation: serviceGeneration, mode, nodes, hosts, ...(routing ? { routing } : {}), ...(owners ? { owners } : {}) };
    if (historyBytes(service) > HISTORY_BUDGET) {
      fail("monitoring-worker-history", "The edge lookback for these hostnames and check windows exceeds the Worker's history budget", at);
      continue;
    }
    services.push(service);
  }

  // A name in two services makes the Worker reject the entire deployment, not just one service.
  const owner = new Map<string, string>();
  for (const s of services) {
    for (const n of [...s.nodes.map((x) => x.node), ...s.hosts.map((h) => h.name)]) {
      if ((owner.get(n) ?? s.service) !== s.service) {
        const at = monitored.find((m) => m.name === s.service);
        fail("monitoring-worker-ownership", "A node or hostname belongs to more than one monitored service", at);
      }
      owner.set(n, s.service);
    }
  }

  const tombstones = checkTombstones(inputs.tombstones ?? [], services, fail);
  if (new Set([...services.map((s) => s.service), ...tombstones.map((t) => t.service)]).size > MAX_NAMES) {
    fail("monitoring-worker-limit", `The Worker serves at most ${MAX_NAMES} services and tombstones`);
  }

  if (diagnostics.length) throw new WorkerConfigError(diagnostics);
  const json = workerConfigJson(withAccount({ v: 1, services, tombstones }, desired.account.cloudflare.account_id));
  if (json.length > CONFIG_LIMIT) throw new WorkerConfigError([{ level: "error", code: "monitoring-worker-limit", message: "The Worker configuration exceeds 512 KiB" }]);
  // A fresh, canonically ordered copy that shares nothing with desired state.
  return JSON.parse(json) as WorkerConfigV1;
}

/** Longest observed zone suffix on a label boundary; ambiguous, unreviewed or malformed zones never match. */
function zoneLookup(desired: DesiredState, observed: WorkerConfigInputs["zones"]): (host: string) => string | undefined {
  const reviewed = new Set(desired.account.cloudflare.zones.map((z) => z.toLowerCase()));
  const ids = new Map<string, string[]>();
  for (const z of observed) {
    const name = z.name.toLowerCase();
    ids.set(name, [...(ids.get(name) ?? []), z.id]);
  }
  return (host) => {
    let best: string | undefined;
    for (const name of ids.keys()) {
      if ((host === name || host.endsWith(`.${name}`)) && (!best || name.length > best.length)) best = name;
    }
    const tags = best === undefined ? [] : ids.get(best)!;
    return best !== undefined && reviewed.has(best) && tags.length === 1 && zoneTag.test(tags[0]!) ? tags[0] : undefined;
  };
}

function checkTombstones(input: readonly Tombstone[], services: readonly ServiceConfig[], fail: (code: string, message: string) => void): Tombstone[] {
  const seen = new Set<string>();
  const out: Tombstone[] = [];
  for (const t of input) {
    const key = `${t.service} ${t.generation}`;
    if (typeof t.service !== "string" || t.service.length > 253 || !domain.test(t.service) || !generation(t.generation)) {
      fail("monitoring-worker-tombstone", "A tombstone needs a canonical service name and a positive generation");
    } else if (seen.has(key) || services.some((s) => s.service === t.service && s.generation === t.generation)) {
      fail("monitoring-worker-tombstone", "A tombstone repeats or matches a published service generation");
    } else {
      seen.add(key);
      out.push({ service: t.service, generation: t.generation });
    }
  }
  return out.sort((a, b) => byText(a.service, b.service) || a.generation - b.generation);
}
