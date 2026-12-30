// Offline resolution only. Neither a valid pin nor installer intent grants access.
import { fileHosts, hostsIn, stagingHostOf } from "../workers/names.js";
import monitoringSchema from "../../schema/monitoring.schema.json" with { type: "json" };
import eventSchema from "../../schema/monitoring-event.schema.json" with { type: "json" };
import type { Diagnostic, Level } from "../core/diagnostics.js";
import type { DesiredState } from "../core/desired.js";
import type { AccountConfig, DropletEntry, DropletFile, InfraConfig, WorkerEntry } from "../core/model.js";
import { peopleSetId } from "../core/naming.js";
import { validate, validateMonitoringSettings } from "../core/schema.js";
import { parseWhoList } from "../core/values.js";
import type { MonitoringInput, MonitoringMode, MonitoringOverrides, MonitoringProfile, Settings } from "./types.js";
import { MONITORING_WORKER, workerService } from "./worker-contract.js";

export const INSTALLER_TOKEN = "infra-monitoring";

/** `https://<hostname>` of the monitoring Worker's Custom Domain, or undefined while the account file records none. */
export function monitoringWorkerOrigin(account: AccountConfig): string | undefined {
  const hostname = account.monitoring?.worker?.hostname;
  return hostname === undefined ? undefined : `https://${hostname}`;
}

// Declared in the wire contract, which the monitoring Worker imports too.
export { MONITORING_WORKER };

/**
 * The hostnames the Worker files claim: the operator tokens must never be sent to a name that another
 * Worker serves. The base's files count too, frozen or not: `workers` applies after monitoring, so a
 * hostname this change removes is still attached while monitoring runs.
 */
export const workerHostnames = (desired: DesiredState): string[] =>
  [
    ...desired.workers.flatMap((w) => [...w.hosts.map((h) => h.hostname), ...(w.staging ? [w.staging.host] : [])]),
    ...(desired.baseWorkers ?? []).flatMap((w) => fileHosts(w.file, desired.account.cloudflare.zones).map((h) => h.hostname)),
    ...(desired.baseWorkers ?? []).flatMap((w) => stagingHostOf(w.file) ?? []),
  ];

const monitoringDomain = new RegExp(monitoringSchema.definitions.domain.pattern);
const maxHosts = eventSchema.definitions.edge.properties.hosts.maxItems;

export interface EffectiveNode {
  node: string;
  service: string;
  mode: MonitoringMode;
  settings: Settings;
  needsAgent: boolean;
  version?: string;
  workloads: string[];
  /** The expanded service owner's peopleSetId, not a grant to the node. */
  ownerSetId: string;
  /** The web root's own name and configured web.hostnames; empty on a linked node. For a Cloudflare Worker, the names its file lists. */
  hosts: string[];
  /**
   * A Worker's name that its hostname only implies (the other of www and bare). Whether this Worker serves it is not in the
   * files, so it is not in `hosts`: its traffic may be someone else's. workers/settle.ts adds it once the account says so.
   */
  impliedHost?: string;
}

type Report = (code: string, path: string, message: string, level?: Level) => void;

const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Both input trees have passed their closed schemas. Rebuild every map from
 * own entries, including untouched branches (YAML aliases can share objects). */
function merge(base: unknown, override: unknown): unknown {
  const value = override === undefined ? base : override;
  if (Array.isArray(value)) return [...value];
  if (!isMap(value)) return value;
  const defaults = isMap(base) ? base : {};
  const keys = new Set([...Object.keys(defaults), ...Object.keys(value)]);
  return Object.fromEntries([...keys].map((key) => [key, merge(
    Object.hasOwn(defaults, key) ? defaults[key] : undefined,
    Object.hasOwn(value, key) ? value[key] : undefined,
  )]));
}

const edgeChecks = ["http_unavailable", "http_5xx", "brand_unreachable", "http_4xx_spike"] as const;
const restartChecks = ["container_restart", "restart_loop"] as const;
const hostChecks = [...restartChecks, "memory_high", "agent_silent"] as const;
const workerChecks = ["scheduled_job", "worker_crash", "schedule_removed"] as const;

// A threshold or severity override also requests an inherited, enabled check.
const overridden = (input: MonitoringOverrides, name: keyof Settings["checks"]) => Object.keys(input.checks?.[name] ?? {}).length > 0;

type Merged = { checks: Partial<Record<string, { enabled?: boolean }>>; diagnostics: Record<string, boolean | { enabled?: boolean }> };

/**
 * Drop what only the other kind of service can run, so that one profile's extra checks do nothing on a droplet. Asking
 * for such a check in the file itself is an error. It is looked at before the settings are validated: a half-written
 * override would otherwise be told which keys it lacks. A Worker's profile may not bring what needs an agent either.
 */
function fitToKind(kind: "droplet" | "worker", { checks, diagnostics }: Merged, input: MonitoringOverrides, report: Report): boolean {
  let fits = true;
  const inherited: string[] = [];
  for (const name of kind === "worker" ? hostChecks : workerChecks) {
    const check = checks[name];
    delete checks[name];
    if (!check || check.enabled === false) continue;
    if (overridden(input, name)) {
      report("monitoring-worker-check", `monitoring.checks.${name}`, `${name} ${kind === "worker" ? "needs an agent on a droplet, and a Worker has none" : "is for Cloudflare Workers only"}: remove it from this file`);
      fits = false;
    } else inherited.push(name);
  }
  if (kind === "droplet") return fits;
  for (const [name, source] of Object.entries(diagnostics)) {
    if (typeof source === "object" ? source.enabled : source) inherited.push(name);
    delete diagnostics[name];
  }
  if (!inherited.length) return fits;
  report("monitoring-worker-profile", "monitoring.profile", `This profile needs an agent (${inherited.join(", ")}), which a Worker can't run. Use a profile made for Workers, or switch an agent check off in this file with { enabled: false }`);
  return false;
}

function settingsFor(config: InfraConfig, kind: "droplet" | "worker", input: MonitoringOverrides, report: Report): Settings | undefined {
  let profile: MonitoringProfile | undefined;
  if (input.profile !== undefined) {
    const profiles = config.monitoringProfiles ?? {};
    profile = Object.hasOwn(profiles, input.profile) ? profiles[input.profile] : undefined;
    if (!profile || profile.name !== input.profile || validate("monitoring", profile).length) {
      report("monitoring-profile", "monitoring.profile", `Expected a complete profile in monitoring/${input.profile}.yaml; profiles cannot extend other profiles`);
      return undefined;
    }
  }
  const settings = {
    checks: merge(profile?.checks ?? {}, input.checks),
    diagnostics: merge(profile?.diagnostics ?? {}, input.diagnostics),
    incident: merge(profile?.incident ?? {}, input.incident),
  };
  if (!fitToKind(kind, settings as Merged, input, report)) return undefined;
  const issues = validateMonitoringSettings(settings);
  for (const issue of issues) report("monitoring-settings", `monitoring.${issue.path}`, issue.message);
  return issues.length ? undefined : settings as Settings;
}

/** Traffic checks need hostnames. `needs` says where this kind of file lists them. */
function dropEdgeChecks({ checks }: Settings, input: MonitoringOverrides, needs: string, report: Report) {
  for (const name of edgeChecks) {
    if (overridden(input, name) && checks[name]?.enabled) report("monitoring-edge", `monitoring.checks.${name}`, `${name} needs ${needs}`);
    delete checks[name];
  }
}

/** An inherited input can become inactive on a particular node. Explicitly
 * requesting it without its prerequisite is an error, never broader discovery. */
function applyDependencies(settings: Settings, input: MonitoringOverrides, web: boolean, report: Report): boolean {
  const { checks, diagnostics } = settings;
  const selected = !!input.workloads?.length;
  if (!web) dropEdgeChecks(settings, input, "web on the service root", report);

  if (!selected) {
    const inactive: string[] = [];
    let explicit = false;
    for (const name of ["docker_events", "container_logs", "gunicorn_logs"] as const) {
      if (!diagnostics[name]) continue;
      explicit ||= !!input.diagnostics?.[name];
      diagnostics[name] = false;
      inactive.push(name);
    }
    if (diagnostics.traces?.enabled) {
      explicit ||= !!input.diagnostics?.traces?.enabled;
      diagnostics.traces.enabled = false;
      inactive.push("traces");
    }
    if (inactive.length) {
      report("monitoring-workloads", "monitoring.workloads", `Inactive without exact stack/service selectors: ${inactive.join(", ")}`, explicit ? "error" : "warning");
    }
  }

  if (!diagnostics.docker_events) {
    for (const name of restartChecks) {
      const check = checks[name];
      if (!check?.enabled) continue;
      const explicit = overridden(input, name) || (selected && input.diagnostics?.docker_events !== false);
      report("monitoring-dependency", `monitoring.checks.${name}`, `${name} is inactive: it requires docker_events and exact workloads`, explicit ? "error" : "warning");
      check.enabled = false;
    }
  }
  if (!diagnostics.host_metrics && checks.memory_high?.enabled) {
    if (!selected) {
      report("monitoring-dependency", "monitoring.checks.memory_high", "memory_high is inactive: it requires host_metrics or exact workloads",
        overridden(input, "memory_high") ? "error" : "warning");
      checks.memory_high.enabled = false;
    } else {
      report("monitoring-host-memory", "monitoring.diagnostics.host_metrics", "Host memory evaluation is inactive; selected workload memory remains enabled", "info");
    }
  }
  return hostChecks.some((name) => checks[name]?.enabled) || Object.values(diagnostics).some((source) => source === true || source?.enabled === true);
}

/** Match the actual audience, not group spellings. Never resolve a partial list
 * when a declared group is missing or a non-owner entry would be dropped. */
function audience(account: AccountConfig, owners: readonly string[]): string[] | undefined {
  const parsed = parseWhoList(owners);
  if (!parsed.length || parsed.length !== owners.length) return undefined;
  const emails = new Set<string>();
  for (const entry of parsed) {
    if (entry.kind === "email") emails.add(entry.email);
    else if (entry.kind === "group" && Object.hasOwn(account.groups, entry.name) && account.groups[entry.name]?.length) {
      for (const email of account.groups[entry.name]!) emails.add(email.toLowerCase());
    } else return undefined;
  }
  if ([...emails].some((email) => !email.endsWith(`@${account.email_domain}`))) return undefined;
  return [...emails].sort();
}

function agentVersion(config: InfraConfig, input: MonitoringOverrides, report: Report): string | undefined {
  const tokens = config.account.cloudflare.service_tokens;
  if (!Object.hasOwn(tokens, INSTALLER_TOKEN) || !tokens[INSTALLER_TOKEN]) {
    report("monitoring-token", "monitoring", `Host monitoring needs ${INSTALLER_TOKEN} in account.yaml cloudflare.service_tokens`);
  }
  const version = input.agent?.version ?? config.account.monitoring?.agent.version;
  const releases = config.agentReleases ?? {};
  const release = version && Object.hasOwn(releases, version) ? releases[version] : undefined;
  if (!release || release.version !== version || validate("agent-release", release).length) {
    report("monitoring-release", "monitoring.agent.version", "Host monitoring needs an exact account or droplet pin with approved digests in agent-releases/<version>.yaml");
    return undefined;
  }
  return version;
}

const normalized = (monitoring: MonitoringInput): MonitoringOverrides => typeof monitoring === "string" ? { profile: monitoring } : monitoring;

/** A Worker's file as a service of its own: a root with one node, no agent and nothing to link. */
function resolveWorker(config: InfraConfig, { file, source }: WorkerEntry, diagnostics: Diagnostic[]): EffectiveNode | undefined {
  const { name, repo, owners: who, monitoring } = file;
  if (monitoring === undefined) return undefined;
  let invalid = false;
  const report: Report = (code, path, message, level = "error") => {
    diagnostics.push({ level, code, file: source, path, message });
    if (level === "error") invalid = true;
  };
  // As for a droplet: the loader's schema for in-memory callers too, without the parts that are normalized by now.
  for (const issue of validate("worker", { name, repo, owners: who, monitoring })) report("monitoring-input", issue.path, issue.message);
  // Cloudflare takes a name such as "mail-", but the monitoring Worker would refuse its whole configuration over it.
  const service = workerService(name);
  if (!monitoringDomain.test(service)) report("monitoring-domain", "name", "Monitoring requires a Worker name that starts and ends with a letter or digit");
  // Its address, the other of www and bare (checked here, counted only once it is attached) and the proxies; never its staging.
  const hosts = hostsIn(config, file);
  if (hosts.length > maxHosts) report("monitoring-host-limit", file.hostname === undefined ? "hostnames" : "proxies", `Monitoring permits at most ${maxHosts} hosts`);
  else {
    hosts.forEach(({ hostname, path }) => {
      if (!monitoringDomain.test(hostname)) report("monitoring-domain", path, "Monitoring requires a canonical hostname with a final label starting with a letter");
    });
  }
  if (invalid) return undefined;
  const input = normalized(monitoring);
  const settings = settingsFor(config, "worker", input, report);
  if (!settings) return undefined;
  const owners = audience(config.account, who);
  if (!owners) report("monitoring-owners", "owners", "Monitoring requires a service owner set of known groups or internal email addresses");
  if (!hosts.length) dropEdgeChecks(settings, input, "hostnames in the Worker's file", report);
  if (invalid || !owners) return undefined;
  const implied = hosts.find((h) => h.implied)?.hostname;
  return { node: service, service, mode: input.mode ?? "live", settings, needsAgent: false, workloads: [], ownerSetId: peopleSetId(owners),
    hosts: hosts.filter((h) => !h.implied).map((h) => h.hostname), ...(implied === undefined ? {} : { impliedHost: implied }) };
}

/**
 * Whether two checkouts ask for the same hostnames, as far as the files tell: a name only one of them implies may or may
 * not be counted there, which the live account decides.
 */
export function sameHosts(a: Pick<EffectiveNode, "hosts" | "impliedHost"> | undefined, b: Pick<EffectiveNode, "hosts" | "impliedHost"> | undefined): boolean {
  const of = (x: typeof a) => x?.hosts ?? [], implied = (x: typeof a) => x?.impliedHost;
  if (implied(a) === undefined && implied(b) === undefined) return JSON.stringify(of(a)) === JSON.stringify(of(b));
  return of(a).every((h) => of(b).includes(h) || h === implied(b)) && of(b).every((h) => of(a).includes(h) || h === implied(a));
}

/**
 * `workers` (by service name) stays apart from `nodes`: a node is a droplet, and agent-intent.ts holds any node that has
 * no running one.
 */
export function resolveMonitoring(config: InfraConfig): { nodes: Map<string, EffectiveNode>; workers: Map<string, EffectiveNode>; diagnostics: Diagnostic[] } {
  const nodes = new Map<string, EffectiveNode>();
  const diagnostics: Diagnostic[] = [];
  const roots = new Map<string, { spec: DropletFile; node: EffectiveNode; owners: string[] }>();
  const links: DropletEntry[] = [];

  function resolve({ file: spec, source }: DropletEntry) {
    const { name, repo, env, ssh, monitoring } = spec;
    if (monitoring === undefined) return;
    let invalid = false;
    const report: Report = (code, path, message, level = "error") => {
      diagnostics.push({ level, code, file: source, droplet: name, path, message });
      if (level === "error") invalid = true;
    };
    // Reuse the loader's schema for in-memory callers as well. Other file fields
    // (e.g. web.access) are already normalized and no longer in their YAML shape.
    for (const issue of validate("droplet", { name, repo, env, ssh, monitoring })) report("monitoring-input", issue.path, issue.message);
    // Explicit monitoring.service already uses the v1 domain schema. Legacy
    // droplet names (also the implicit service) and web targets do not.
    if (!monitoringDomain.test(name)) report("monitoring-domain", "name", "Monitoring requires a canonical node domain with a final label starting with a letter");
    // Such a name is a Worker's service: the journal and the monitoring Worker would take one for the other.
    else if (name.endsWith(workerService(""))) report("monitoring-domain", "name", "Names ending in .worker.internal are kept for monitored Cloudflare Workers");
    if (spec.web) {
      if (1 + spec.web.hostnames.length > maxHosts) {
        report("monitoring-host-limit", "web.hostnames", `Monitoring permits at most ${maxHosts} hosts including the service root`);
      } else {
        spec.web.hostnames.forEach((host, i) => {
          if (!monitoringDomain.test(host)) report("monitoring-domain", `web.hostnames[${i}]`, "Monitoring requires a canonical hostname with a final label starting with a letter");
        });
      }
    }
    if (invalid) return;
    const input = normalized(monitoring);
    const settings = settingsFor(config, "droplet", input, report);
    if (!settings) return;
    const mode = input.mode ?? "live";
    const workloads = [...(input.workloads ?? [])];
    let owners = audience(config.account, spec.owners ?? []);
    if (input.service !== undefined) {
      const root = roots.get(input.service);
      if (!root?.spec.web || spec.web || !spec.swarm || spec.swarm.cluster !== root.spec.swarm?.cluster || !spec.env || spec.env !== root.spec.env) {
        report("monitoring-service", "monitoring.service", "Link a non-web node directly to an opted-in web root in the same explicit cluster and environment");
        return;
      }
      if (!workloads.length) report("monitoring-workloads", "monitoring.workloads", "Linked nodes require exact stack/service selectors");
      if (mode !== root.node.mode) report("monitoring-mode", "monitoring.mode", "Linked nodes must match their service root's mode");
      if (settings.incident.recovery_minutes !== root.node.settings.incident.recovery_minutes) {
        report("monitoring-recovery", "monitoring.incident.recovery_minutes", "Linked nodes must match their service root's recovery policy");
      }
      // Flapping counts failure starts across the service, not per agent. A
      // worker's profile cannot silently undo its root's escalation settings.
      const flapping = root.node.settings.checks.flapping;
      const requested = input.checks?.flapping;
      if (requested && (Object.keys(requested) as (keyof typeof requested)[]).some((key) => requested[key] !== flapping?.[key])) {
        report("monitoring-flapping", "monitoring.checks.flapping", "Configure service-wide flapping on the root");
      }
      if (flapping) settings.checks.flapping = { ...flapping };
      else delete settings.checks.flapping;
      if (spec.owners !== undefined && owners?.join("\n") !== root.owners.join("\n")) {
        report("monitoring-owners", "owners", "Linked owners must resolve to the same audience as the service root");
      }
      owners = root.owners;
    }
    if (!owners) {
      report("monitoring-owners", "owners", "Monitoring requires a service owner set of known groups or internal email addresses");
      return;
    }
    const needsAgent = applyDependencies(settings, input, !!spec.web, report);
    const version = needsAgent ? agentVersion(config, input, report) : undefined;
    if (invalid) return;
    const node: EffectiveNode = {
      node: name, service: input.service ?? name, mode, settings, needsAgent, ...(version ? { version } : {}),
      workloads, ownerSetId: peopleSetId(owners), hosts: spec.web ? [name, ...spec.web.hostnames] : [],
    };
    nodes.set(name, node);
    if (input.service === undefined) roots.set(name, { spec, node, owners });
  }

  // Only validated, unlinked roots are eligible targets. Chains and cycles
  // cannot resolve, even when a worker sorts before its service root.
  for (const entry of config.droplets) {
    if (!Object.hasOwn(entry.file, "monitoring")) continue;
    const input = entry.file.monitoring;
    if (typeof input === "object" && input?.service !== undefined) links.push(entry);
    else resolve(entry);
  }
  for (const entry of links) resolve(entry);

  const workers = new Map<string, EffectiveNode>();
  for (const entry of config.workers) {
    const node = resolveWorker(config, entry, diagnostics);
    if (node) workers.set(node.service, node);
  }
  return { nodes, workers, diagnostics };
}
