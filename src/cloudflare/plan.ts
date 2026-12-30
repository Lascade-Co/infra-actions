// Pure planning, ported from the infra-sync Worker (src/plan.ts there): buildPlan + planWeb.
//
// The input changes from DigitalOcean tags + web-config.json to the desired state built from the
// droplet files (adaptDroplets below). Everything after the adapter follows the Worker step by
// step, so that a plan against what the Worker built shows no change (phase D). New here:
// allow.tunnel routes (planRoutes), per-droplet SSH access (decision 18: one infrastructure app per
// distinct access set in place of the Worker's single app, targets tagged with their set, each ssh-
// app for the droplet's own list) and web access rules (decision 19: web.access who-lists in place
// of the web tags and web-config.json; the Worker's sites map onto them without a change).

import {
  DNS_COMMENT_MARKER,
  HEALTH_BYPASS_PATH,
  KNOWN_AFTER_CREATE,
  NAME_PREFIX,
  RESERVED_PREFIXES,
  SSH_ACCESS_TAG_KEY,
  TARGET_TAG_KEY,
  TARGET_TAG_VALUE,
  WEB_ADMIN_APP_PREFIX,
  WEB_APP_PREFIX,
  WEB_EXCEPTION_APP_PREFIX,
} from "../core/constants.js";
import { pathUnder, type DesiredAccess, type DesiredDroplet, type DesiredState, type DesiredWeb } from "../core/desired.js";
import type { AccountConfig, EnvName, Who } from "../core/model.js";
import { flattenName } from "../core/naming.js";
import { dropletCallerAddresses, resolvedWho, whoProblem, workerCallers, type WorkerKey } from "../core/who.js";
import { couldBeInstaller, installerDecision, provenSshGate, suspectInstaller, type InstallerAuthority, type InstallerBinding } from "./installer-access.js";
import { INSTALLER_TOKEN } from "../monitoring/resolve.js";
import {
  type AppBody,
  appBody,
  appSelects,
  appDestinations,
  appDomains,
  type DnsBody,
  dnsBody,
  healthAppBody,
  type InfraAppBody,
  infraAppBody,
  isLink,
  isOwnedApp,
  isOwnedDns,
  isOwnedHealthApp,
  isOwnedInfraApp,
  isOwnedRouteApp,
  isOwnedTarget,
  isOwnedVpcDns,
  isOwnedWebApp,
  isOwnedWebDns,
  isOwnedWorkerApp,
  isReservedName,
  lc,
  normCriteria,
  normPolicies,
  type ResolvedWho,
  routeAppBody,
  sameTags,
  sameSshApp,
  sameWebApp,
  sshAccessOf,
  sshAccessSetId,
  sshListOnlyAppBody,
  type SshAccessView,
  type TargetBody,
  targetBody,
  targetIp,
  cleanTargetIp,
  type VpcBody,
  vpcBody,
  type WebAppBody,
  type WebAppKind,
  webAccessAppBody,
  webAppKind,
  webIngress,
  withPolicyIds,
} from "./bodies.js";
import { servesHost } from "../workers/hosts.js";
import { type LoginForm, loginForm, losesPage, PAGE_GONE } from "./login-form.js";
import { findDependents, type SiteHosts } from "./dependents.js";
import { hostnamesIn, type IngressTarget, NOT_FOUND_SERVICE } from "./ingress.js";
import { foreignAppsByHost, isToolApp, type TakenHostname, takenHostnames } from "./taken.js";
import type { AccessApp, CloudflareObserved, Dependent, DnsRecord, InfraTarget, ReadError, TunnelConfiguration, Zone } from "./types.js";

// ---------- inputs ----------

/** The Worker's Snapshot without the droplets (which come from the desired state). */
export interface Snapshot {
  zones: Zone[];
  targets: InfraTarget[];
  apps: AccessApp[];
  tunnels: Record<string, TunnelConfiguration | ReadError>;
  /** By zone id: records whose name starts with ssh- (the Worker read them with name.startswith=ssh-). */
  dns: Record<string, DnsRecord[] | ReadError>;
  /** By zone id: records whose name starts with vpc-. */
  vpcDns: Record<string, DnsRecord[] | ReadError>;
  /** By zone id: every record (site hostnames, dependents). */
  zoneDns: Record<string, DnsRecord[] | ReadError>;
}

/** The Worker's SyncConfig, from account.yaml (plus what who-lists resolve against). */
export interface Cfg {
  /** Lowercase. */
  staffPolicyId: string;
  maxDeletes: number;
  maxDeleteFraction: number;
  /** Most routes (hostnames) one run may delete from one tunnel (decision 37). */
  maxTunnelDeletes: number;
  /** A run may delete every route of a tunnel that has some. */
  allowEmptyingTunnels: boolean;
  /** name -> token id */
  serviceTokens: Record<string, string>;
  tunnelsByRegion: Record<string, string>;
  /** account.yaml groups and email_domain (who-lists). */
  account: AccountConfig;
  /** The posture check for logins without a page (login-form.ts staffDevices). Unset: none can be built now. */
  staffDevices?: string;
  /** A device can't stand for staff (who may enrol one lets in more), so every login has its page. */
  keepPages?: true;
  /** The keys of the staging Workers who-lists name (DesiredState.workerKeys). */
  workerKeys?: ReadonlyMap<string, WorkerKey>;
  /**
   * Monitoring rollout approval for newly derived installer grants: exactly MONITORING_AGENTS_ENABLED === "true",
   * read once per run by the production provider. Never set from account.yaml (cfgFrom leaves it unset).
   */
  installerRollout?: "approved";
  /** Trusted per-node controller data only: the installer grant records in Monitoring state plus a fresh Access
   * read (installer-inventory.ts), supplied by the production provider. cfgFrom leaves it unset. */
  installerInventory?: ReadonlyMap<string, InstallerAuthority>;
  /**
   * Nodes whose installer access an operator revoked (an emergency revocation: recorded, or the recorded
   * attachment found gone). The plan never adds the derived grant back for them.
   */
  installerRevoked?: ReadonlySet<string>;
  /** Keep rows for revoked nodes: people writes proceed with the installer link kept absent. */
  installerRevokedKeep?: ReadonlyMap<string, InstallerAuthority>;
  /**
   * Nodes whose SSH app carries an installer link with no record in Monitoring state: held, never adopted. The
   * row (when the link is verifiably the installer policy alone) lets the gate check prove the rest of the app, and
   * its keep row (unrecordedKeep) lets people and group writes proceed with the link left exactly as it is.
   */
  installerUnrecorded?: ReadonlyMap<string, InstallerAuthority | undefined>;
  /**
   * Nodes whose record is held as it is (detaching, or not naming the one account policy and the node's one SSH
   * app): never a trusted row, never attached from. The reason names no value; the gate row as for unrecorded.
   */
  installerHeldRecords?: ReadonlyMap<string, { reason: string; gate?: InstallerAuthority; keep?: InstallerAuthority }>;
  /** Why no new derived grant may be attached this run (the agent transport is closed in this build, or an apply input
   * is missing). Names only, never values. */
  installerHold?: string;
  /**
   * Monitoring is on but the installer inventory could not be read (records, the account's policies or the state
   * itself): why, names only. Every SSH app whose links could be the installer grant (an unexpanded link, one
   * listing the installer principal, or the historical name) then counts as having installer evidence: such a link
   * is never dropped by a legacy replacement (which a later readable run would mistake for an emergency
   * revocation) or adopted. Other apps plan as before.
   */
  installerUnread?: string;
}

/** A droplet as the planner sees it (the Worker's Droplet, built from a droplet file). */
export interface Drop {
  name: string;
  region: string;
  /** KNOWN_AFTER_CREATE for a droplet the tool is about to create. */
  privateIp?: string;
  publicIps: string[];
  /** Its site (droplet file `web:`, defaults applied): the Worker's web tag + web-config.json entry. */
  site?: DesiredWeb;
  /** Undefined for a droplet with no file: reported by the engine, held here. */
  dd?: DesiredDroplet;
  /** Planned and its ops are pending (status create). */
  pending: boolean;
}

// ---------- plan types ----------

export type Op = "create" | "update" | "noop";

export interface VpcPlan {
  name: string;
  vpcName: string;
  zoneId: string;
  op: Op;
  existingId?: string;
  existing?: DnsRecord;
  body: VpcBody;
  pending: boolean;
}

export interface HealthPlan {
  name: string;
  domain: string;
  op: Op;
  existingId?: string;
  existing?: AccessApp;
  body: AppBody;
  pending: boolean;
}

export interface WebAppPlan {
  kind: WebAppKind;
  /** host/path, lowercase, no trailing slash (appDestinations form) */
  destination: string;
  /** the route goes up only when every gating app is in place */
  gating: boolean;
  op: Op;
  existingId?: string;
  existingKind?: WebAppKind;
  existing?: AccessApp;
  body: WebAppBody;
}

export interface WebSitePlan {
  name: string;
  hostname: string;
  zone: string;
  zoneId: string;
  tunnelId: string;
  /** web.access "/" is [everyone]: no Access app on the root (the Worker's web-public). */
  rootOpen: boolean;
  /** The route. For an extra hostname of a site whose "/" is [everyone] it carries notFoundPaths. */
  ingress: IngressTarget;
  apps: WebAppPlan[];
  /** undefined while another record holds the name (awaiting cutover), and for implicit hostnames */
  dns?: { op: Op; existingId?: string; existing?: DnsRecord; body: DnsBody };
  /** an "infra-sync: web H" (whole-host) app existed before this run */
  hasHostApp: boolean;
  source: "base" | "declared" | "implicit";
  pending: boolean;
}

export interface HostPlan {
  name: string;
  privateIp: string;
  region: string;
  tunnelId: string;
  zone: string;
  zoneId: string;
  sshHostname: string;
  env?: EnvName;
  target: { op: Op; existingId?: string; existing?: InfraTarget; body: TargetBody };
  /** The droplet's SSH access list, resolved (lowercase, sorted), and its set id (the ssh-access tag). */
  sshEmails: string[];
  /** The ssh list has staff: everyone with an address in this domain. */
  staffDomain?: string;
  setId: string;
  /** Frozen droplet: its ops become report ops, except its SSH access (frozenTarget, frozenApp). */
  frozen: boolean;
  /**
   * Frozen droplet whose target exists with another ssh-access tag: the existing target with only
   * that tag changed (applied despite frozen; the rest of the target change stays report-only).
   */
  frozenTarget?: { existingId: string; existing: InfraTarget; body: TargetBody };
  /** Frozen droplet whose ssh- app lets in other people: the existing app with only that include list changed. */
  frozenApp?: { existingId: string; existing: AccessApp; body: AppBody };
  /** Who may SSH into the droplet through the infrastructure apps now and after this apply, when that changes. */
  access?: { before: SshAccessView; after: SshAccessView };
  /** Set when something on the ssh- hostname belongs to someone else or cannot be read: then only the target is managed. */
  hostnameBlocked?: string;
  /** Separate from inline ssh-list policies; toOps attaches the verified reusable policy by ID only. */
  installer?: InstallerBinding;
  app?: { op: Op; existingId?: string; existing?: AccessApp; body: AppBody };
  ingressService: string;
  dns?: { op: Op; existingId?: string; existing?: DnsRecord; body: DnsBody };
  pending: boolean;
}

/** An allow.tunnel route (new in this tool). */
export interface RoutePlan {
  name: string;
  hostname: string;
  zoneId: string;
  tunnelId: string;
  ingressService: string;
  app: { op: Op; existingId?: string; existing?: AccessApp; body: WebAppBody };
  dns: { op: Op; existingId?: string; existing?: DnsRecord; body: DnsBody };
  pending: boolean;
}

/** A route the plan shows but does not build (UDP or a port range with service tokens; the checks refuse both). */
export interface RouteReport {
  name: string;
  hostname: string;
  port: string;
  who: Who[];
  reason: string;
}

/** One SSH access set's infrastructure app. */
export interface InfraAppPlan {
  setId: string;
  emails: string[];
  /** The droplets in this set, sorted. */
  droplets: string[];
  op: Op;
  existingId?: string;
  existing?: AccessApp;
  body: InfraAppBody;
}

/** An infrastructure app the tool owns that no set wants (the Worker's single app, an unused set, a duplicate). */
export interface StaleInfraApp {
  app: AccessApp;
  /**
   * Targets that would be left with no infrastructure app if it went (frozen droplets, droplets not
   * managed this run): the app is kept and reported. Empty: it is deleted.
   */
  keptFor: string[];
}

export interface StaleIngress {
  tunnelId: string;
  hostname: string;
  reason: "gone" | "moved";
}

export interface Diag {
  level: "error" | "warning" | "info";
  code: string;
  message: string;
  droplet?: string;
  /** A deferred error (Diagnostic.deferred): fails the run, blocks no write. planCloudflare carries it. */
  deferred?: true;
}

export interface Plan {
  hosts: HostPlan[];
  staleDns: Array<{ zoneId: string; record: DnsRecord }>;
  staleIngress: StaleIngress[];
  staleApps: AccessApp[];
  staleTargets: InfraTarget[];
  vpc: VpcPlan[];
  staleVpcDns: Array<{ zoneId: string; record: DnsRecord }>;
  health: HealthPlan[];
  staleHealthApps: AccessApp[];
  web: WebSitePlan[];
  staleWebDns: Array<{ zoneId: string; record: DnsRecord }>;
  staleWebIngress: StaleIngress[];
  staleWebApps: AccessApp[];
  routes: RoutePlan[];
  routeReports: RouteReport[];
  /** allow.tunnel route hostnames: declared in a file, or carrying a tunnel-route app (planRoutes owns their rules). */
  routeHostnames: Set<string>;
  staleRouteDns: Array<{ zoneId: string; record: DnsRecord }>;
  staleRouteIngress: StaleIngress[];
  staleRouteApps: AccessApp[];
  deletionsAllowed: boolean;
  deletionBlockReason?: string;
  deleteCount: number;
  ownedCount: number;
  /** One per distinct SSH access set, sorted by set id. */
  infraApps: InfraAppPlan[];
  staleInfraApps: StaleInfraApp[];
  diagnostics: Diag[];
  dependents: Dependent[];
  readErrors: boolean;
  /**
   * Droplet names and web.hostnames entries (droplets with a site, and droplets about to be created)
   * that something the tool didn't create holds; planCloudflare makes the ones the PR introduces an error.
   */
  taken: TakenHostname[];
  /** Droplet name a site hostname belongs to (from the droplet files), or the hostname itself. */
  ownerOf: (h: string) => string;
}

// ---------- adapter: account.yaml + droplet files -> the Worker's inputs ----------

const isErr = <T>(x: T | ReadError | undefined): x is ReadError => !!x && typeof x === "object" && "error" in x;

export function snapshotFrom(observed: CloudflareObserved): Snapshot {
  const dns: Snapshot["dns"] = {};
  const vpcDns: Snapshot["vpcDns"] = {};
  const zoneDns: Snapshot["zoneDns"] = {};
  for (const z of observed.zones) {
    const recs = observed.dns[z.id] ?? { error: "not read" };
    if (isErr(recs)) {
      dns[z.id] = recs;
      vpcDns[z.id] = recs;
      zoneDns[z.id] = recs;
      continue;
    }
    // The Worker listed these with name.startswith=ssh- / vpc-.
    dns[z.id] = recs.filter((r) => r.name.startsWith("ssh-"));
    vpcDns[z.id] = recs.filter((r) => r.name.startsWith("vpc-"));
    zoneDns[z.id] = recs;
  }
  return { zones: observed.zones, targets: observed.targets, apps: observed.apps, tunnels: observed.tunnels, dns, vpcDns, zoneDns };
}

export function cfgFrom(account: AccountConfig): Cfg {
  const cf = account.cloudflare;
  return {
    staffPolicyId: cf.staff_policy_id.trim().toLowerCase(),
    maxDeletes: cf.guards.max_deletes,
    maxDeleteFraction: cf.guards.max_delete_fraction,
    maxTunnelDeletes: cf.guards.max_tunnel_deletes,
    allowEmptyingTunnels: cf.guards.allow_emptying_tunnels,
    serviceTokens: { ...cf.service_tokens },
    tunnelsByRegion: { ...cf.tunnels },
    account,
  };
}

/** Every droplet the planner knows: the droplet files, then the droplets that have no file. */
export function adaptDroplets(desired: DesiredState): Drop[] {
  const out: Drop[] = desired.droplets.map((dd) => ({
    name: dd.name,
    region: dd.region ?? "",
    ...(dd.status === "create" ? { privateIp: KNOWN_AFTER_CREATE } : dd.privateIpv4 ? { privateIp: dd.privateIpv4 } : {}),
    publicIps: [dd.observed?.publicIpv4, dd.observed?.publicIpv6].filter((x): x is string => !!x),
    ...(dd.web ? { site: dd.web } : {}),
    dd,
    pending: dd.status === "create",
  }));
  for (const u of desired.unmanaged) {
    out.push({ name: u.name, region: u.region, ...(u.privateIpv4 ? { privateIp: u.privateIpv4 } : {}), publicIps: [], pending: false });
  }
  return out;
}

// ---------- planning ----------

export function buildPlan(snap: Snapshot, cfg: Cfg, drops: Drop[]): Plan {
  const diagnostics: Diag[] = [];
  const diag = (level: Diag["level"], code: string, message: string, droplet?: string) =>
    diagnostics.push({ level, code, message, ...(droplet ? { droplet } : {}) });
  // The Worker's lists, by the severity they get here (README: Worker errors that are reads or
  // breaking dependents -> error; conflicts, skipped, warnings -> warning).
  const skipped = (name: string, reason: string) => diag("warning", "cloudflare-skipped", `${name}: ${reason}`, name);
  const conflict = (name: string, reason: string) => diag("warning", "cloudflare-conflict", `${name}: ${reason}`, name);
  const warn = (message: string, droplet?: string) => diag("warning", "cloudflare-warning", message, droplet);
  const readError = (message: string) => diag("error", "cloudflare-read-error", message);

  const zoneNames = snap.zones.map((z) => lc(z.name));
  const zoneIdByName = new Map(snap.zones.map((z) => [lc(z.name), z.id]));

  // Hostnames/names that must not be deleted even though they are not managed this run.
  const heldHostnames = new Set<string>();
  const heldNames = new Set<string>();
  const heldVpcNames = new Set<string>();
  const hold = (name: string) => {
    heldNames.add(name);
    const f = flattenName(name, zoneNames);
    if (f.ok) {
      heldHostnames.add(f.sshHostname);
      heldVpcNames.add(f.vpcHostname);
    }
  };

  // 1. Droplets -> candidate hosts
  type Cand = {
    name: string;
    privateIp: string;
    region: string;
    tunnelId: string;
    zone: string;
    zoneId: string;
    sshHostname: string;
    vpcHostname: string;
    env?: EnvName;
    /** The ssh list's service tokens (ids): Service Auth on the ssh- app. */
    tokenIds: string[];
    /** web.access opens /healthcheck/ to everyone: the healthcheck bypass app (4c). */
    publicHealthcheck: boolean;
    sshEmails: string[];
    /** The ssh list has staff: the account's email domain. */
    staffDomain?: string;
    frozen: boolean;
    drop: Drop;
    pending: boolean;
  };
  const cands: Cand[] = [];
  for (const d of drops) {
    // New: a droplet with no file is left alone, and so is a file whose droplet can't be managed
    // (missing, several droplets with its name). Their objects are kept, never changed.
    if (!d.dd || d.dd.status === "missing" || d.dd.status === "conflict") {
      hold(d.name);
      continue;
    }
    const f = flattenName(d.name, zoneNames);
    if (!f.ok) {
      skipped(d.name, f.reason);
      heldNames.add(d.name);
      continue;
    }
    const region = d.region;
    const tunnelId = cfg.tunnelsByRegion[region];
    if (!tunnelId) {
      skipped(d.name, `region "${region}" has no tunnel in account.cloudflare.tunnels`);
      continue;
    }
    const ip = d.privateIp;
    if (!ip) {
      skipped(d.name, "no private IPv4 yet (networks.v4[type=private])");
      heldNames.add(d.name);
      heldHostnames.add(f.sshHostname);
      heldVpcNames.add(f.vpcHostname);
      continue;
    }
    if (!d.dd.sshEmails.length && !d.dd.sshStaff) {
      // The checks reject this (an unknown group); never build an app that lets no one in.
      skipped(d.name, "its ssh list names no one (an unknown group?); its SSH target and Access apps are left as they are");
      heldNames.add(d.name);
      heldHostnames.add(f.sshHostname);
      heldVpcNames.add(f.vpcHostname);
      continue;
    }
    const env = d.dd.env;
    // Unknown names are an error in src/checks; they add nothing here.
    const tokenIds = [...new Set(d.dd.sshTokens.flatMap((n) => (cfg.serviceTokens[n] ? [lc(cfg.serviceTokens[n])] : [])))].sort();
    cands.push({
      name: d.name,
      privateIp: ip,
      region,
      tunnelId,
      zone: f.zone,
      zoneId: zoneIdByName.get(f.zone)!,
      sshHostname: f.sshHostname,
      vpcHostname: f.vpcHostname,
      ...(env ? { env } : {}),
      tokenIds,
      publicHealthcheck: !!d.dd.web?.publicHealthcheck,
      sshEmails: d.dd.sshEmails,
      ...(d.dd.sshStaff ? { staffDomain: cfg.account.email_domain } : {}),
      frozen: d.dd.frozen,
      drop: d,
      pending: d.pending,
    });
  }

  // 2. Duplicates (same droplet name, or two names flattening to one hostname): manage neither.
  const countBy = (k: (c: Cand) => string) => {
    const m = new Map<string, number>();
    for (const c of cands) m.set(k(c), (m.get(k(c)) ?? 0) + 1);
    return m;
  };
  const nameCount = countBy((c) => c.name);
  const hostCount = countBy((c) => c.sshHostname);
  const unique: Cand[] = [];
  for (const c of cands) {
    if ((nameCount.get(c.name) ?? 0) > 1 || (hostCount.get(c.sshHostname) ?? 0) > 1) {
      conflict(c.name, `another droplet has the same name or flattens to ${c.sshHostname}`);
      heldNames.add(c.name);
      heldHostnames.add(c.sshHostname);
      heldVpcNames.add(c.vpcHostname);
      continue;
    }
    unique.push(c);
  }

  // 3. Index current Cloudflare state
  const ownedApps = snap.apps.filter(isOwnedApp);
  const ownedHostnames = new Set<string>();
  const ownedAppByHost = new Map<string, AccessApp[]>();
  for (const a of ownedApps) {
    for (const h of appDomains(a)) {
      ownedHostnames.add(h);
      ownedAppByHost.set(h, [...(ownedAppByHost.get(h) ?? []), a]);
    }
  }
  const foreignAppHosts = foreignAppsByHost(snap.apps, (a) => isOwnedApp(a) || isOwnedInfraApp(a));

  const ownedTargets = snap.targets.filter(isOwnedTarget);
  const foreignTargets = snap.targets.filter((t) => !isOwnedTarget(t));
  const ownedTargetsByName = new Map<string, InfraTarget[]>();
  for (const t of ownedTargets) {
    const k = lc(t.hostname);
    ownedTargetsByName.set(k, [...(ownedTargetsByName.get(k) ?? []), t]);
  }

  const tunnelErrors = new Map<string, string>();
  for (const [tid, tc] of Object.entries(snap.tunnels)) {
    if (isErr(tc)) tunnelErrors.set(tid, tc.error);
    else if (tc.source !== "cloudflare") tunnelErrors.set(tid, `tunnel ${tid} is not remotely managed (source=${tc.source})`);
  }
  for (const [tid, e] of tunnelErrors) readError(`tunnel ${tid}: ${e}`);

  const dnsErrors = new Map<string, string>();
  const dnsByName = new Map<string, Array<{ zoneId: string; record: DnsRecord }>>();
  for (const [zid, recs] of Object.entries(snap.dns)) {
    if (isErr(recs)) {
      dnsErrors.set(zid, recs.error);
      readError(`dns zone ${zid}: ${recs.error}`);
      continue;
    }
    for (const r of recs) {
      const k = lc(r.name);
      dnsByName.set(k, [...(dnsByName.get(k) ?? []), { zoneId: zid, record: r }]);
    }
  }

  // The managed tunnels are authoritative (decision 37): every rule with a hostname in a tunnel of
  // account.yaml is the tool's (only those tunnels are read). Their ssh- hostnames are planned here,
  // allow.tunnel route hostnames in planRoutes, every other hostname in planWeb.
  const sshIngressIn = (tc: TunnelConfiguration) => hostnamesIn(tc.config).filter((h) => h.startsWith("ssh-"));

  // Quarantine before target matching or stale deletion. A disabled region, rename, duplicate or
  // missing file must not strand a cleanup or silently transfer access to another machine. There
  // is no automatic destroyed-host exception: an operator must dispose of the attachment/route.
  const installerHolds = new Set<string>();
  const heldApps = new Set<string>();
  const bindings = new Map<string, InstallerBinding>();
  const candidates = new Map(unique.map((c) => [c.sshHostname, c]));
  const quarantine = (host: string, reason: string, node?: string) => {
    if (!installerHolds.has(host)) diag("warning", "cloudflare-installer-held", `${node ?? host}: ${reason}`, node);
    installerHolds.add(host);
    heldHostnames.add(host);
    if (node) heldNames.add(node);
  };
  const stale = "installer attachment or route is ambiguous; pending manual cleanup, including destroyed hosts";
  for (const [node, row] of cfg.installerInventory ?? []) {
    if (candidates.get(row.host)?.name !== node || foreignAppHosts.has(row.host)) quarantine(row.host, stale, node);
  }
  // Positive installer evidence only: monitoring intent, trusted inventory or a cleanup tombstone
  // (the historical installer name counts on its own). Legacy nodes plan as before.
  // A tombstone outlives the droplet file, so map revoked node names to their ssh- hostnames too.
  const evidenceHosts = new Set(Array.from(cfg.installerInventory?.values() ?? [], (row) => row.host));
  for (const name of cfg.installerRevoked ?? []) {
    const f = flattenName(lc(name), zoneNames);
    if (f.ok) evidenceHosts.add(f.sshHostname);
  }
  const installerId = lc(cfg.serviceTokens[INSTALLER_TOKEN]) || undefined;
  const unreadEvidence = (apps: readonly AccessApp[]) => !!cfg.installerUnread && apps.some((a) => couldBeInstaller(a, installerId));
  const known = (c: (typeof unique)[number] | undefined) => !!c && (!!c.drop.dd?.monitoring || !!c.drop.dd?.derivedInstaller ||
    !!cfg.installerRevoked?.has(c.name) || !!cfg.installerInventory?.has(c.name) || !!cfg.installerUnrecorded?.has(c.name) ||
    !!cfg.installerHeldRecords?.has(c.name));
  const nodeEvidence = (c: (typeof unique)[number] | undefined) => !!c && (known(c) || unreadEvidence(ownedAppByHost.get(c.sshHostname) ?? []));
  for (const a of snap.apps) {
    const evidence = appDomains(a).some((h) => evidenceHosts.has(h) || known(candidates.get(h))) || unreadEvidence([a]);
    if (!suspectInstaller(a, evidence)) continue;
    const domains = appDomains(a);
    if (!isOwnedApp(a) && !domains.some((h) => h.startsWith("ssh-"))) continue;
    if (isOwnedApp(a) && domains.length === 1 && candidates.has(domains[0]!)) continue;
    heldApps.add(a.id);
    for (const host of domains.length ? domains : ["unknown SSH app"]) quarantine(host, stale);
  }
  for (const c of unique) {
    const apps = ownedAppByHost.get(c.sshHostname) ?? [];
    const decision = installerDecision(cfg, c.name, c.sshHostname, c.frozen, !!c.drop.dd?.derivedInstaller, c.tokenIds, apps, nodeEvidence(c));
    if (decision.block) quarantine(c.sshHostname, decision.block, c.name);
    if (decision.binding) bindings.set(c.name, decision.binding);
    if (decision.note) {
      const warning = decision.note.includes("manual cleanup") || decision.note.includes("not in account.yaml");
      diag(warning ? "warning" : "info", warning ? "cloudflare-installer-held" : "cloudflare-installer-grant", `${c.name}: ${decision.note}`, c.name);
    }
  }
  const blockedIps = new Set<string>();
  for (const t of ownedTargets) {
    const f = flattenName(lc(t.hostname), zoneNames);
    if (!f.ok || !installerHolds.has(f.sshHostname)) continue;
    heldNames.add(lc(t.hostname));
    if (t.ip?.ipv4?.ip_addr) blockedIps.add(t.ip.ipv4.ip_addr);
  }

  const claimedTargetIds = new Set<string>(); // owned targets matched to a droplet this run (by name or, after a rename, by IP)
  // 4. Per-host plan
  const hosts: HostPlan[] = [];
  for (const c of unique) {
    const nameKey = lc(c.name);
    if (installerHolds.has(c.sshHostname) || blockedIps.has(c.privateIp)) {
      hold(c.name);
      continue;
    }
    // Target conflicts: a target the tool does not own with the same hostname or IP.
    const clash = foreignTargets.find((t) => lc(t.hostname) === nameKey || (!c.pending && t.ip?.ipv4?.ip_addr === c.privateIp));
    if (clash) {
      conflict(
        c.name,
        `infrastructure target ${clash.id} (${clash.hostname}, ${clash.ip?.ipv4?.ip_addr}) is not managed by the tool; tag it ${TARGET_TAG_KEY}=${TARGET_TAG_VALUE} to adopt it or delete it`,
      );
      heldNames.add(c.name);
      heldHostnames.add(c.sshHostname);
      continue;
    }
    const setId = sshAccessSetId(c.sshEmails, c.staffDomain);
    // A renamed droplet keeps its private IP: update its target in place (a second target with the
    // same IP is refused by the API), unless a droplet with the old name still exists.
    const existingT =
      ownedTargetsByName.get(nameKey)?.[0] ??
      (c.pending
        ? undefined
        : ownedTargets.find(
            (t) => t.ip?.ipv4?.ip_addr === c.privateIp && !unique.some((u) => lc(u.name) === lc(t.hostname)) && !heldNames.has(t.hostname),
          ));
    if (existingT) claimedTargetIds.add(existingT.id);
    const tBody = targetBody(c.name, c.privateIp, setId, existingT?.tags, existingT?.ip);
    const target: HostPlan["target"] = !existingT
      ? { op: "create", body: tBody }
      : existingT.ip?.ipv4?.ip_addr !== c.privateIp || existingT.hostname !== c.name || !sameTags(existingT.tags, tBody.tags)
        ? { op: "update", existingId: existingT.id, existing: existingT, body: tBody }
        : { op: "noop", existingId: existingT.id, existing: existingT, body: tBody };

    // A frozen droplet's SSH access is the one thing applied for it (option b): its target's tag only.
    const frozenTarget =
      c.frozen && existingT && !sameTags(existingT.tags, tBody.tags)
        ? { existingId: existingT.id, existing: existingT, body: { hostname: existingT.hostname, ip: existingT.ip?.ipv4?.ip_addr ? targetIp(existingT.ip.ipv4.ip_addr, existingT.ip) : cleanTargetIp(existingT.ip), tags: tBody.tags } as unknown as TargetBody }
        : undefined;
    const hp: HostPlan = {
      name: c.name,
      privateIp: c.privateIp,
      region: c.region,
      tunnelId: c.tunnelId,
      zone: c.zone,
      zoneId: c.zoneId,
      sshHostname: c.sshHostname,
      ...(c.env ? { env: c.env } : {}),
      target,
      sshEmails: c.sshEmails,
      ...(c.staffDomain ? { staffDomain: c.staffDomain } : {}),
      setId,
      frozen: c.frozen,
      ...(frozenTarget ? { frozenTarget } : {}),
      ingressService: `ssh://${c.privateIp}:22`,
      pending: c.pending,
    };

    // Hostname-level conflicts (fail closed: no app/route/DNS for this droplet).
    const h = c.sshHostname;
    const reasons: string[] = [];
    if (foreignAppHosts.has(h)) reasons.push(`Access app "${foreignAppHosts.get(h)}" already covers ${h}`);
    const foreignDns = (dnsByName.get(h) ?? []).filter((x) => !isOwnedDns(x.record));
    if (foreignDns.length) {
      reasons.push(`DNS ${foreignDns.map((x) => `${x.record.type} ${x.record.name} -> ${x.record.content}`).join(", ")} has no "${DNS_COMMENT_MARKER}" comment; not overwritten`);
    }
    if (tunnelErrors.has(c.tunnelId)) reasons.push(`tunnel ${c.tunnelId} configuration unavailable`);
    if (dnsErrors.has(c.zoneId)) reasons.push(`DNS records of zone ${c.zone} unavailable`);
    if (reasons.length) {
      hp.hostnameBlocked = reasons.join("; ");
      const isConflict = foreignAppHosts.has(h) || foreignDns.length > 0;
      if (isConflict) conflict(c.name, hp.hostnameBlocked);
      else skipped(c.name, `hostname ${h} not managed this run: ${hp.hostnameBlocked}`);
      heldHostnames.add(h);
      hosts.push(hp);
      continue;
    }

    const existingA = ownedAppByHost.get(h)?.[0];
    const aBody = appBody(h, c.sshEmails, c.tokenIds, c.env, c.staffDomain);
    if (!existingA) hp.app = { op: "create", body: aBody };
    else {
      const pin = bindings.get(c.name);
      if (pin) hp.installer = pin;
      // Never pass expanded reusable rules to the legacy inline policy builders (even frozen).
      const local = pin?.attached ? { ...existingA, policies: existingA.policies!.slice(0, -1) } : existingA;
      const same = (!pin?.policyId || pin.attached) && sameSshApp(local, aBody, h);
      hp.app = same
        ? { op: "noop", existingId: existingA.id, existing: existingA, body: aBody }
        : { op: "update", existingId: existingA.id, existing: existingA, body: { ...aBody, policies: withPolicyIds(aBody.policies, local.policies?.filter((p) => !p.reusable)) } };
      // Frozen: only the people on its ssh- app change (the rest stays report-only).
      const listOnly = c.frozen && !same ? sshListOnlyAppBody(local, c.sshEmails, c.staffDomain) : undefined;
      if (listOnly && normPolicies(listOnly.policies) !== normPolicies(local.policies)) {
        hp.frozenApp = { existingId: existingA.id, existing: existingA, body: listOnly };
      }
    }

    const dBody = dnsBody(h, c.tunnelId);
    const existingD = (dnsByName.get(h) ?? []).find((x) => isOwnedDns(x.record))?.record;
    if (!existingD) hp.dns = { op: "create", body: dBody };
    else {
      const same = existingD.type === "CNAME" && lc(existingD.content) === lc(dBody.content) && existingD.proxied === true;
      hp.dns = { op: same ? "noop" : "update", existingId: existingD.id, existing: existingD, body: dBody };
    }
    hosts.push(hp);
  }

  // 4b. vpc-<label>.<zone> records. Independent of tunnels, Access and targets: every droplet that
  // qualifies gets one, even when its ssh- hostname is blocked.
  const vpcErrors = new Set<string>();
  const vpcByName = new Map<string, Array<{ zoneId: string; record: DnsRecord }>>();
  for (const [zid, recs] of Object.entries(snap.vpcDns)) {
    if (isErr(recs)) {
      vpcErrors.add(zid);
      readError(`dns zone ${zid} (vpc- records): ${recs.error}`);
      continue;
    }
    for (const r of recs) {
      const k = lc(r.name);
      vpcByName.set(k, [...(vpcByName.get(k) ?? []), { zoneId: zid, record: r }]);
    }
  }
  const vpc: VpcPlan[] = [];
  for (const c of unique) {
    const vName = c.vpcHostname;
    if (vpcErrors.has(c.zoneId)) {
      heldVpcNames.add(vName);
      continue;
    }
    const existing = vpcByName.get(vName) ?? [];
    const foreign = existing.filter((x) => !isOwnedDns(x.record));
    if (foreign.length) {
      conflict(
        c.name,
        `DNS ${foreign.map((x) => `${x.record.type} ${x.record.name} -> ${x.record.content}`).join(", ")} has no "${DNS_COMMENT_MARKER}" comment; ${vName} not managed`,
      );
      heldVpcNames.add(vName);
      continue;
    }
    const body = vpcBody(vName, c.privateIp);
    const mine = existing.find((x) => isOwnedDns(x.record))?.record;
    const op: Op = !mine
      ? "create"
      : mine.type === "A" && mine.content === body.content && mine.proxied === false && mine.ttl === body.ttl
        ? "noop"
        : "update";
    vpc.push({ name: c.name, vpcName: vName, zoneId: c.zoneId, op, ...(mine ? { existingId: mine.id, existing: mine } : {}), body, pending: c.pending });
  }
  const wantedVpc = new Set(vpc.map((v) => v.vpcName));
  const staleVpcDns: Plan["staleVpcDns"] = [];
  for (const [name, list] of vpcByName) {
    const owned = list.filter((x) => isOwnedVpcDns(x.record));
    if (!owned.length) continue;
    if (wantedVpc.has(name)) staleVpcDns.push(...owned.slice(1)); // duplicates of our own record
    else if (!heldVpcNames.has(name)) staleVpcDns.push(...owned);
  }

  // 4c. Public /healthcheck (web.access "/healthcheck/": [everyone]) on the droplet's own name.
  // Independent of tunnels, targets and DNS.
  const ownedHealth = snap.apps.filter(isOwnedHealthApp);
  const ownedHealthByDomain = new Map<string, AccessApp[]>();
  for (const a of ownedHealth) {
    for (const d of appDestinations(a)) ownedHealthByDomain.set(d, [...(ownedHealthByDomain.get(d) ?? []), a]);
  }
  const foreignDestinations = new Map<string, string>();
  for (const a of snap.apps) {
    if (isOwnedHealthApp(a)) continue;
    for (const d of appDestinations(a)) foreignDestinations.set(d, a.name ?? a.id);
  }
  const heldByWorker = workerHolds(snap);
  const health: HealthPlan[] = [];
  const heldHealth = new Set<string>(); // domains kept but not managed this run
  for (const n of heldNames) heldHealth.add(lc(`${n}/${HEALTH_BYPASS_PATH}`));
  // A droplet with no web section keeps the bypass it has (like its site objects, step 4d): the
  // Worker gave one to every deploy target, with a site or not, and only web.access can ask for it.
  // Without an Access app on its host it changes nothing; remove it by hand if it is not wanted.
  for (const c of unique) if (!c.drop.site) heldHealth.add(lc(`${c.name}/${HEALTH_BYPASS_PATH}`));
  for (const c of unique) {
    const domain = lc(`${c.name}/${HEALTH_BYPASS_PATH}`);
    if (!c.publicHealthcheck) continue;
    if (heldByWorker(c.name)) {
      heldHealth.add(domain); // planWeb says why
      continue;
    }
    const foreign = foreignDestinations.get(domain);
    if (foreign) {
      warn(`${c.name}: Access app "${foreign}" already covers ${domain}; the healthcheck bypass is left to it`, c.name);
      continue;
    }
    const body = healthAppBody(c.name);
    const existing = ownedHealthByDomain.get(domain)?.[0];
    const op: Op = !existing
      ? "create"
      : existing.name === body.name && appDestinations(existing).join() === domain && normPolicies(existing.policies) === normPolicies(body.policies)
        ? "noop"
        : "update";
    health.push({
      name: c.name,
      domain,
      op,
      ...(existing ? { existingId: existing.id, existing } : {}),
      body: op === "update" ? { ...body, policies: withPolicyIds(body.policies, existing!.policies) } : body,
      pending: c.pending,
    });
  }
  const wantedHealth = new Set(health.map((h) => h.domain));
  const staleHealthApps: AccessApp[] = [];
  for (const a of ownedHealth) {
    const ds = appDestinations(a);
    const keep = ds.some((d) => wantedHealth.has(d) || heldHealth.has(d));
    const isDup = ds.length === 1 && wantedHealth.has(ds[0]!) && ownedHealthByDomain.get(ds[0]!)?.[0]?.id !== a.id;
    if (!keep || isDup) staleHealthApps.push(a);
  }

  // 4e (new). allow.tunnel routes. Planned before the sites so their hostnames stay out of the
  // sites' ownership and keep rules.
  const routes = planRoutes(snap, cfg, drops, unique, tunnelErrors, dnsErrorZonesOf(snap), { diag, conflict, skipped, warn });

  // 4d. Sites. Independent of targets and the ssh- chain; needs the region's tunnel and the private IP.
  const web = planWeb(
    snap,
    cfg,
    drops,
    unique.map((c) => ({ name: c.name, privateIp: c.privateIp, tunnelId: c.tunnelId, pending: c.pending })),
    tunnelErrors,
    routes.routeHosts,
    { diag, conflict, skipped, warn, readError },
  );

  // Taken names, for droplets with a site and droplets about to be created: a foreign app is any app
  // the tool didn't create (so its own healthcheck app on <name>/healthcheck never takes <name>).
  // Tunnel rules never take a name: the managed tunnels are the tool's (decision 37).
  const taken = takenHostnames(drops, (h) => (web.recsByName.get(h) ?? []).map((x) => x.record), foreignAppsByHost(snap.apps, isToolApp));

  // 5. Stale objects (owned, and no longer wanted)
  const wantedHost = new Map(hosts.filter((x) => !x.hostnameBlocked).map((x) => [x.sshHostname, x]));
  const keepHost = (h: string) => wantedHost.has(h) || heldHostnames.has(h) || hosts.some((x) => x.sshHostname === h);
  const keepName = (n: string) => heldNames.has(n) || hosts.some((x) => lc(x.name) === n);

  const staleDns: Plan["staleDns"] = [];
  for (const [name, list] of dnsByName) {
    const owned = list.filter((x) => isOwnedDns(x.record));
    if (!owned.length) continue;
    if (!keepHost(name)) staleDns.push(...owned);
    else if (wantedHost.has(name)) staleDns.push(...owned.slice(1)); // duplicates of our own record
  }

  const staleIngress: StaleIngress[] = [];
  for (const [tid, tc] of Object.entries(snap.tunnels)) {
    if (isErr(tc)) continue;
    for (const h of sshIngressIn(tc)) {
      const w = wantedHost.get(h);
      if (w) {
        if (w.tunnelId !== tid) staleIngress.push({ tunnelId: tid, hostname: h, reason: "moved" });
      } else if (!keepHost(h)) {
        staleIngress.push({ tunnelId: tid, hostname: h, reason: "gone" });
      }
    }
  }

  // A quarantined host bypasses normal app repair. A pending teardown is not a gate: neither
  // deleting its ingress nor creating an inline policy is authorized. Without an independently
  // verified replacement, block the run and surface the exposure even if its tunnel fell out of
  // the mapping (a surviving DNS record can still point at it). A path-only app is insufficient.
  const expectedGates = new Map(Array.from(cfg.installerInventory?.values() ?? [], (row) => [row.host, row]));
  // An unrecorded link that is verifiably the installer policy alone leaves a provable gate: held, not unprotected.
  for (const row of cfg.installerUnrecorded?.values() ?? []) if (row && !expectedGates.has(row.host)) expectedGates.set(row.host, row);
  for (const { gate } of cfg.installerHeldRecords?.values() ?? []) if (gate && !expectedGates.has(gate.host)) expectedGates.set(gate.host, gate);
  // A revoked grant re-added by hand, verifiably the installer policy alone: a provable gate too. Contained to its node
  // (a deferred security finding, installerDiagnostics), never this blocking error.
  for (const row of cfg.installerRevokedKeep?.values() ?? []) if (row.attached && !expectedGates.has(row.host)) expectedGates.set(row.host, row);
  for (const host of installerHolds) {
    if (provenSshGate(host, snap.apps, expectedGates.get(host))) continue;
    const routed = Object.values(snap.tunnels).some((tc) => !isErr(tc) && sshIngressIn(tc).includes(host));
    if (!routed && !dnsByName.has(host)) continue;
    // While the inventory is unread no host has a trusted gate row: name that cause and how to clear it.
    const unread = cfg.installerUnread && !expectedGates.has(host)
      ? ` Cause: the installer inventory could not be read (${cfg.installerUnread}); its links are kept, not dropped. Fix: restore the read (INFRA_GH_TOKEN, the monitoring-state branch, or the Cloudflare token's Access policy read) and re-run.`
      : "";
    diag("error", "cloudflare-installer-unprotected", `${host}: missing or unverifiable Access gate; treat the SSH route as unprotected and potentially reachable. Immediate manual remediation required. Blocking the run does not protect the host.${unread}`, candidates.get(host)?.name);
  }

  // Ordinary SSH routes with no Access app on their name: unprotected until repaired. A warning,
  // not an error, for a gate the normal apply can repair. Quarantines are handled above.
  const goneSsh = new Set(staleIngress.map((x) => `${x.tunnelId} ${x.hostname}`));
  for (const [tid, tc] of Object.entries(snap.tunnels)) {
    if (isErr(tc)) continue;
    for (const h of sshIngressIn(tc)) {
      if (installerHolds.has(h) || ownedHostnames.has(h) || foreignAppHosts.has(h)) continue;
      const next = goneSsh.has(`${tid} ${h}`)
        ? "removing it"
        : wantedHost.get(h)?.tunnelId === tid
          ? "recreating it, or removing the route if that fails"
          : "kept as it is: its SSH route is not managed this run";
      diag("warning", "cloudflare-repair", `tunnel ${tid}: route ${h} has no "${NAME_PREFIX}" Access app (deleted out-of-band?); ${next}`);
    }
  }

  const staleApps: AccessApp[] = [];
  for (const a of ownedApps) {
    const ds = appDomains(a);
    if (heldApps.has(a.id) || ds.some((h) => installerHolds.has(h))) continue;
    if (!ds.some(keepHost)) {
      staleApps.push(a);
      continue;
    }
    // Duplicate app for a wanted hostname (only the first one is managed).
    const isDuplicate = ds.length === 1 && wantedHost.has(ds[0]!) && ownedAppByHost.get(ds[0]!)?.[0]?.id !== a.id;
    if (isDuplicate) staleApps.push(a);
  }

  const staleTargets: InfraTarget[] = [];
  for (const [name, list] of ownedTargetsByName) {
    const unclaimed = (xs: InfraTarget[]) => xs.filter((t) => !claimedTargetIds.has(t.id));
    if (!keepName(name)) staleTargets.push(...unclaimed(list));
    else staleTargets.push(...unclaimed(list.slice(1))); // duplicates
  }

  // 6a. Infrastructure apps (decision 18): one per distinct SSH access set, selecting its targets by
  // the ssh-access tag, for those people as ubuntu only. Planned before the deletion guard, since
  // the apps no set wants count as deletes.
  const infra = planInfraApps(snap, hosts, ownedTargets, claimedTargetIds, staleTargets, warn);

  // 6. Deletion safety
  const deleteCount =
    infra.deletes.length +
    staleDns.length +
    staleIngress.length +
    staleApps.length +
    staleTargets.length +
    staleVpcDns.length +
    staleHealthApps.length +
    web.staleWebDns.length +
    web.staleWebIngress.length +
    web.staleWebApps.length +
    routes.staleRouteDns.length +
    routes.staleRouteIngress.length +
    routes.staleRouteApps.length;
  let ownedIngressCount = 0;
  for (const tc of Object.values(snap.tunnels)) {
    if (!isErr(tc)) ownedIngressCount += sshIngressIn(tc).length;
  }
  let ownedDnsCount = 0;
  for (const list of dnsByName.values()) ownedDnsCount += list.filter((x) => isOwnedDns(x.record)).length;
  let ownedVpcCount = 0;
  for (const list of vpcByName.values()) ownedVpcCount += list.filter((x) => isOwnedVpcDns(x.record)).length;
  const ownedCount =
    ownedApps.length + infra.owned.length + ownedTargets.length + ownedIngressCount + ownedDnsCount + ownedVpcCount + ownedHealth.length + web.ownedCount + routes.ownedCount;

  // Which droplets the deletions belong to, keyed "<flattened label>.<zone>" so a droplet's ssh-,
  // vpc-, target, healthcheck and site objects share one key.
  const ownerKey = (name: string) => {
    const f = flattenName(lc(name), zoneNames);
    return f.ok ? `${f.label}.${f.zone}` : lc(name);
  };
  const generated = (h: string) => lc(h).replace(/^(ssh|vpc)-/, "");
  const deleteOwners = new Set<string>();
  for (const x of staleDns) deleteOwners.add(generated(x.record.name));
  for (const x of staleIngress) deleteOwners.add(generated(x.hostname));
  for (const a of staleApps) for (const d of appDomains(a)) deleteOwners.add(generated(d));
  for (const t of staleTargets) deleteOwners.add(ownerKey(t.hostname));
  for (const x of staleVpcDns) deleteOwners.add(generated(x.record.name));
  for (const a of staleHealthApps) for (const d of appDomains(a)) deleteOwners.add(ownerKey(d));
  for (const x of web.staleWebDns) deleteOwners.add(ownerKey(web.ownerOf(x.record.name)));
  for (const x of web.staleWebIngress) deleteOwners.add(ownerKey(web.ownerOf(x.hostname)));
  for (const a of web.staleWebApps) for (const d of appDomains(a)) deleteOwners.add(ownerKey(web.ownerOf(d)));
  for (const x of routes.staleRouteDns) deleteOwners.add(`route ${lc(x.record.name)}`);
  for (const x of routes.staleRouteIngress) deleteOwners.add(`route ${x.hostname}`);
  for (const a of routes.staleRouteApps) for (const d of appDomains(a)) deleteOwners.add(`route ${d}`);
  // An unwanted infrastructure app has no owner key: a retired droplet's own access set goes with it.

  let deletionBlockReason: string | undefined;
  if (tunnelErrors.size || dnsErrors.size || vpcErrors.size || web.dnsErrorZones.size) {
    deletionBlockReason = "a tunnel configuration or DNS zone could not be read; no deletions this run";
  } else if (deleteCount > 0) {
    const fraction = ownedCount ? deleteCount / ownedCount : 1;
    if (deleteCount > cfg.maxDeletes) {
      deletionBlockReason = `refusing to delete ${deleteCount} objects (> guards.max_deletes=${cfg.maxDeletes}); raise account.cloudflare.guards in its own pull request if this is intended`;
    } else if (deleteCount > 6 && deleteOwners.size > 1 && fraction > cfg.maxDeleteFraction) {
      // Deleting one droplet is always allowed (up to max_deletes), even in a small fleet:
      //  - > 6: a droplet without a site has at most 6 objects (ssh- DNS + ingress + app + target +
      //    vpc- DNS + healthcheck app), so any 6 deletions pass (its access set's app, if no other
      //    droplet shares the set, is a 7th, but adds no owner, so the next rule lets it through);
      //  - deleteOwners.size > 1: a site droplet can have many more (per hostname: CNAME, route,
      //    one app per protected/exception path), so the fraction applies only when the deletions
      //    span more than one droplet.
      deletionBlockReason = `refusing to delete ${deleteCount} of ${ownedCount} managed objects (${Math.round(fraction * 100)}% > ${Math.round(cfg.maxDeleteFraction * 100)}%); raise account.cloudflare.guards in its own pull request if this is intended`;
    }
  }
  // The deletes become report ops; creates and updates still apply (as in the Worker). A read
  // failure is already an error above.
  if (deletionBlockReason && deleteCount > 0) diag("warning", "cloudflare-guard", deletionBlockReason);

  // 6b. Per-tunnel mass-delete guard (decision 37). The managed tunnels are authoritative, so a bad
  // desired state (say a loader bug that yields no sites) would delete their routes. An error, which
  // blocks the whole apply, when one run would delete more than guards.max_tunnel_deletes routes
  // (hostnames, "gone" or "moved") from one tunnel, or every route of a tunnel that has some unless
  // guards.allow_emptying_tunnels. Counted whether or not the guard rails above hold deletes back.
  const regionOf = new Map(Object.entries(cfg.tunnelsByRegion).map(([region, tid]) => [tid, region]));
  for (const [tid, tc] of Object.entries(snap.tunnels)) {
    if (isErr(tc)) continue;
    const names = hostnamesIn(tc.config);
    const deleting = new Set([...staleIngress, ...web.staleWebIngress, ...routes.staleRouteIngress].filter((x) => x.tunnelId === tid).map((x) => x.hostname));
    const where = `tunnel ${tid}${regionOf.has(tid) ? ` (${regionOf.get(tid)})` : ""}`;
    if (deleting.size > cfg.maxTunnelDeletes) {
      diag(
        "error",
        "cloudflare-tunnel-guard",
        `${where}: this run would delete ${deleting.size} of its ${names.length} routes (more than guards.max_tunnel_deletes=${cfg.maxTunnelDeletes}); nothing is applied. If this is intended, raise account.cloudflare.guards.max_tunnel_deletes in its own pull request`,
      );
    } else if (names.length && deleting.size === names.length && !cfg.allowEmptyingTunnels) {
      diag(
        "error",
        "cloudflare-tunnel-guard",
        `${where}: this run would delete every route it has (${names.length}); nothing is applied. If this is intended, set account.cloudflare.guards.allow_emptying_tunnels: true in its own pull request`,
      );
    }
  }

  // 7. Who may SSH into each droplet now and after this apply (the PR comment shows the change).
  // Unwanted apps stay when they are kept for a target, and all of them when deletions are blocked.
  const appsAfter: AccessApp[] = [
    ...infra.apps.map((p) => ({ id: p.existingId ?? "", ...p.body }) as AccessApp),
    ...infra.stale.filter((x) => x.keptFor.length || deletionBlockReason).map((x) => x.app),
  ];
  for (const h of hosts) {
    const before = h.target.existing ? sshAccessOf(infra.owned.filter((a) => appSelects(a, h.target.existing!.tags))) : { emails: [], usernames: [] };
    const after = sshAccessOf(appsAfter.filter((a) => appSelects(a, h.target.body.tags)));
    if (JSON.stringify(before) !== JSON.stringify(after)) h.access = { before, after };
  }

  return {
    hosts,
    staleDns,
    staleIngress,
    staleApps,
    staleTargets,
    vpc,
    staleVpcDns,
    health,
    staleHealthApps,
    web: web.sites,
    staleWebDns: web.staleWebDns,
    staleWebIngress: web.staleWebIngress,
    staleWebApps: web.staleWebApps,
    routes: routes.routes,
    routeReports: routes.reports,
    routeHostnames: routes.routeHosts,
    staleRouteDns: routes.staleRouteDns,
    staleRouteIngress: routes.staleRouteIngress,
    staleRouteApps: routes.staleRouteApps,
    deletionsAllowed: !deletionBlockReason,
    ...(deletionBlockReason ? { deletionBlockReason } : {}),
    dependents: web.dependents,
    readErrors: !!(tunnelErrors.size || dnsErrors.size || vpcErrors.size || web.dnsErrorZones.size),
    taken,
    deleteCount,
    ownedCount,
    infraApps: infra.apps,
    staleInfraApps: infra.stale,
    diagnostics,
    ownerOf: web.ownerOf,
  };
}

// ---------- 6a. infrastructure apps ----------

interface InfraResult {
  apps: InfraAppPlan[];
  stale: StaleInfraApp[];
  /** Stale apps to delete (no target relies on them). */
  deletes: AccessApp[];
  /** Every infrastructure app the tool owns. */
  owned: AccessApp[];
}

/**
 * The wanted apps (one per set the managed droplets use) and the owned ones no set wants. An
 * unwanted app is deleted only when no target would be left without an app: every owned target
 * that remains after this apply must carry the ssh-access tag of a wanted set. Frozen droplets are
 * retagged too (their SSH access is the one change applied for them); targets of droplets not
 * managed this run keep their tags, so the app they rely on (the Worker's single app, or an old
 * set's app) is kept and reported.
 * Apply order (ops.ts): wanted apps first, then targets (each retag waits for its set's app), then
 * the deletes, after every app and target op of the run succeeded.
 */
function planInfraApps(
  snap: Snapshot,
  hosts: HostPlan[],
  ownedTargets: InfraTarget[],
  claimedTargetIds: Set<string>,
  staleTargets: InfraTarget[],
  warn: (message: string, droplet?: string) => void,
): InfraResult {
  const owned = snap.apps.filter(isOwnedInfraApp);
  const sets = new Map<string, { emails: string[]; staffDomain?: string; droplets: string[] }>();
  for (const h of hosts) {
    const set = sets.get(h.setId) ?? { emails: h.sshEmails, ...(h.staffDomain ? { staffDomain: h.staffDomain } : {}), droplets: [] };
    set.droplets.push(h.name);
    sets.set(h.setId, set);
  }
  const apps: InfraAppPlan[] = [];
  const managed = new Set<string>();
  for (const setId of [...sets.keys()].sort()) {
    const set = sets.get(setId)!;
    const body = infraAppBody(setId, set.emails, set.staffDomain);
    const existing = owned.find((a) => a.name === body.name);
    const base = { setId, emails: set.emails, droplets: [...set.droplets].sort() };
    if (!existing) {
      apps.push({ ...base, op: "create", body });
      continue;
    }
    managed.add(existing.id);
    const same = normCriteria(existing.target_criteria) === normCriteria(body.target_criteria) && normPolicies(existing.policies) === normPolicies(body.policies);
    apps.push(
      same
        ? { ...base, op: "noop", existingId: existing.id, existing, body }
        : { ...base, op: "update", existingId: existing.id, existing, body: { ...body, policies: withPolicyIds(body.policies, existing.policies) } },
    );
  }

  // Every owned target as it will be after this apply. A target this apply creates gets its set's
  // tag, and its set's app is created first; a deleted target needs no app (if deletions are
  // blocked, nothing is deleted, so nothing loses an app either).
  const gone = new Set(staleTargets.map((t) => t.id));
  const remaining: Array<{ label: string; tags: Record<string, string> | undefined }> = [];
  for (const h of hosts) {
    if (!h.target.existing) continue;
    // A frozen droplet's tag is changed too (its SSH access is the one thing applied for it).
    remaining.push({ label: h.name, tags: h.target.body.tags });
  }
  for (const t of ownedTargets) {
    if (claimedTargetIds.has(t.id) || gone.has(t.id)) continue;
    remaining.push({ label: `${t.hostname} (not managed this run)`, tags: t.tags });
  }
  const uncovered = remaining.filter((t) => !sets.has(t.tags?.[SSH_ACCESS_TAG_KEY] ?? ""));

  const stale: StaleInfraApp[] = [];
  for (const a of owned) {
    if (managed.has(a.id)) continue;
    const keptFor = uncovered.filter((t) => appSelects(a, t.tags)).map((t) => t.label);
    stale.push({ app: a, keptFor });
    if (keptFor.length) {
      warn(
        `Access app "${a.name}" is kept: SSH to ${keptFor.join(", ")} still goes only through it. ` +
          "It is removed once their targets are tagged with their own SSH access set (fix what holds them)",
      );
    }
  }
  return { apps, stale, deletes: stale.filter((x) => !x.keptFor.length).map((x) => x.app), owned };
}

function dnsErrorZonesOf(snap: Snapshot): Set<string> {
  return new Set(snap.zones.filter((z) => !snap.zoneDns[z.id] || isErr(snap.zoneDns[z.id])).map((z) => z.id));
}

// ---------- 4d. sites ----------

export interface WebCand {
  name: string;
  privateIp: string;
  tunnelId: string;
  pending: boolean;
}

interface WebResult {
  sites: WebSitePlan[];
  staleWebDns: Array<{ zoneId: string; record: DnsRecord }>;
  staleWebIngress: StaleIngress[];
  staleWebApps: AccessApp[];
  ownedCount: number;
  dnsErrorZones: Set<string>;
  dependents: Dependent[];
  ownerOf: (h: string) => string;
  /** Every record of every zone read, by name (lowercase). */
  recsByName: Map<string, Array<{ zoneId: string; record: DnsRecord }>>;
}

interface Sink {
  diag: (level: Diag["level"], code: string, message: string, droplet?: string) => void;
  conflict: (name: string, reason: string) => void;
  skipped: (name: string, reason: string) => void;
  warn: (message: string, droplet?: string) => void;
}

/**
 * Why a hostname is a Cloudflare Worker's, or undefined when it isn't: its DNS record is a Worker
 * custom domain's, or one of the workers module's logins covers it. Whether the pull request
 * introduces the name makes no difference.
 */
function workerHolds(snap: Snapshot): (hostname: string) => string | undefined {
  const attached = new Set(
    Object.values(snap.zoneDns).flatMap((recs) => (!recs || isErr(recs) ? [] : recs.filter((r) => r.meta?.origin_worker_id).map((r) => lc(r.name)))),
  );
  const logins = snap.apps.filter(isOwnedWorkerApp);
  return (hostname) => {
    const h = lc(hostname);
    if (attached.has(h)) return "a Worker's custom domain holds the name";
    const login = logins.find((a) => appDestinations(a).some((d) => servesHost(d, h)));
    return login && `the Worker login "${login.name}" covers it`;
  };
}

const article = (type: string) => (/^[AEFHILMNORSX]/.test(type) ? "an" : "a");

function describeRecords(recs: DnsRecord[]): string {
  if (recs.length === 1) return `${article(recs[0]!.type)} ${recs[0]!.type} record`;
  return `${recs.length} records (${[...new Set(recs.map((r) => r.type))].join(", ")})`;
}

/**
 * `routeHosts`: allow.tunnel route hostnames (declared in a file, or carrying a tunnel-route app).
 * They belong to planRoutes: never a site's by marked DNS, never stale here.
 */
export function planWeb(
  snap: Snapshot,
  cfg: Cfg,
  drops: Drop[],
  cands: WebCand[],
  tunnelErrors: Map<string, string>,
  routeHosts: Set<string>,
  out: Sink & { readError: (message: string) => void },
): WebResult {
  const zoneNames = snap.zones.map((z) => lc(z.name));
  const zoneIdByName = new Map(snap.zones.map((z) => [lc(z.name), z.id]));
  const sitesCfg: Record<string, DesiredWeb> = {};
  for (const d of drops) if (d.site) sitesCfg[lc(d.name)] = d.site;
  // Droplet callers (decision 39) name droplet files: every file, whatever its region or zone.
  const dropletFiles = new Map(drops.flatMap((d) => (d.dd ? [[d.dd.name, d.dd] as const] : [])));
  const callerWarned = new Set<string>();
  const hostnamesOf = (n: string) => sitesCfg[n]?.extraHostnames ?? [];

  // Every record of every zone, by name. A zone that could not be read blocks its site hostnames
  // (we cannot prove a name is free) and all deletions.
  const dnsErrorZones = new Set<string>();
  const recsByName = new Map<string, Array<{ zoneId: string; record: DnsRecord }>>();
  for (const z of snap.zones) {
    const recs = snap.zoneDns[z.id];
    if (!recs || isErr(recs)) {
      dnsErrorZones.add(z.id);
      out.readError(`dns zone ${z.id} (site records): ${recs && isErr(recs) ? recs.error : "not read"}`);
      continue;
    }
    for (const r of recs) {
      const k = lc(r.name);
      recsByName.set(k, [...(recsByName.get(k) ?? []), { zoneId: z.id, record: r }]);
    }
  }

  // Apps: the tool's site apps by destination; every other app's destinations are foreign.
  const ownedApps = snap.apps.filter(isOwnedWebApp);
  const ownedByDest = new Map<string, AccessApp[]>();
  const ownedAppHosts = new Set<string>();
  for (const a of ownedApps) {
    for (const d of appDestinations(a)) ownedByDest.set(d, [...(ownedByDest.get(d) ?? []), a]);
    for (const h of appDomains(a)) if (!isReservedName(h)) ownedAppHosts.add(h);
  }
  const foreignDest = new Map<string, string>();
  for (const a of snap.apps) {
    if (isOwnedWebApp(a)) continue;
    for (const d of appDestinations(a)) foreignDest.set(d, a.name ?? a.id);
  }

  const ownerByHost = new Map<string, string>();
  for (const [name, s] of Object.entries(sitesCfg)) for (const h of s.extraHostnames) ownerByHost.set(lc(h), lc(name));
  const ownerOf = (h: string) => ownerByHost.get(lc(h)) ?? lc(h);
  const dropletNames = new Set(drops.map((d) => lc(d.name)));
  /** The droplet has a site (a web section): the Worker's web tag. */
  const hasSite = (name: string) => Object.hasOwn(sitesCfg, lc(name));

  // Guard rail 1: names in any zone that point at a site ("dependents"). An implicit extra hostname
  // (a proxied CNAME to a site hostname) is claimed like a hostname listed in a droplet file, and
  // needs a route before the site's cutover.
  const oneLevel = (h: string) => {
    const f = flattenName(h, zoneNames);
    return f.ok && !h.slice(0, h.length - f.zone.length - 1).includes(".");
  };
  const siteHosts: SiteHosts[] = [];
  for (const d of drops) {
    if (!d.site) continue;
    const n = lc(d.name);
    const hosts = [n, ...hostnamesOf(n).map(lc)].filter((h) => !isReservedName(h) && oneLevel(h));
    siteHosts.push({ site: n, hosts, publicIps: d.publicIps });
  }
  const allRecords = [...recsByName.values()].flat();
  const scan = findDependents(allRecords, siteHosts, zoneNames, dropletNames);
  for (const d of scan.dependents) {
    if (d.level === "error") out.diag("error", "cloudflare-dependent", `${d.site}: dependent ${d.detail}`, d.site);
    else if (d.level === "warning") out.diag("warning", "cloudflare-dependent", `${d.site}: dependent ${d.detail}`, d.site);
  }
  for (const w of scan.wildcardWarnings) out.diag("warning", "cloudflare-wildcard", w);
  const implicitBySite = new Map<string, string[]>();
  for (const d of scan.dependents) {
    if (d.kind !== "implicit") continue;
    implicitBySite.set(d.site, [...(implicitBySite.get(d.site) ?? []), d.name]);
    ownerByHost.set(d.name, d.site);
  }
  const implicitHosts = new Set([...implicitBySite.values()].flat());
  // Keep rule: a droplet that lost its web section keeps its implicit hostnames' objects too (like its
  // declared ones), so the same scan runs over every droplet, with a site or not, only to decide what is held.
  const heldImplicit = new Set<string>();
  const allHosts: SiteHosts[] = drops.map((d) => {
    const n = lc(d.name);
    return { site: n, hosts: [n, ...hostnamesOf(n).map(lc)].filter((h) => !isReservedName(h) && oneLevel(h)), publicIps: [] };
  });
  for (const d of findDependents(allRecords, allHosts, zoneNames, dropletNames).dependents) {
    if (d.kind !== "implicit") continue;
    heldImplicit.add(d.name);
    if (!ownerByHost.has(d.name)) ownerByHost.set(d.name, d.site);
  }

  // The site CNAMEs the tool owns (marked). The healthcheck bypass app sits on <droplet name>/healthcheck.
  let ownedDnsCount = 0;
  for (const [name, list] of recsByName) {
    if (routeHosts.has(name)) continue; // an allow.tunnel route's CNAME (planRoutes)
    ownedDnsCount += list.filter((x) => isOwnedWebDns(x.record)).length;
  }

  // Site routes: the managed tunnels are authoritative (decision 37), so every hostname in them that
  // is not ssh- (buildPlan) or an allow.tunnel route (planRoutes) is planned here: wanted, held, or
  // stale (deleted). No Access app or marked CNAME is needed to prove a route is the tool's.
  const ownedRoutes = new Map<string, string[]>(); // host -> tunnels carrying a route (group) for it
  const notFoundRoutes = new Set<string>(); // `${tid} ${host}`: the host's rules include a 404 path rule
  let ownedRouteCount = 0;
  for (const [tid, tc] of Object.entries(snap.tunnels)) {
    if (isErr(tc)) continue;
    for (const r of tc.config?.ingress ?? []) {
      const h = lc(r.hostname);
      if (!h || h.startsWith("ssh-") || routeHosts.has(h)) continue;
      if (r.path && r.service === NOT_FOUND_SERVICE) notFoundRoutes.add(`${tid} ${h}`);
      // A host's rules (404 path rules + main rule) are one route.
      if (!(ownedRoutes.get(h) ?? []).includes(tid)) {
        ownedRoutes.set(h, [...(ownedRoutes.get(h) ?? []), tid]);
        ownedRouteCount++;
      }
    }
  }

  const heldByWorker = workerHolds(snap);

  // 1. Which droplet claims which site hostname.
  type Claim = { cand: WebCand; zone: string; zoneId: string; site: DesiredWeb; source: WebSitePlan["source"] };
  const claims = new Map<string, Claim[]>();
  for (const c of cands) {
    const site = sitesCfg[lc(c.name)];
    if (!site) continue;
    const declared = new Set(site.extraHostnames.map(lc));
    for (const raw of [c.name, ...site.extraHostnames, ...(implicitBySite.get(lc(c.name)) ?? [])]) {
      const h = lc(raw);
      const source: WebSitePlan["source"] = h === lc(c.name) ? "base" : declared.has(h) ? "declared" : "implicit";
      if (isReservedName(h)) {
        out.warn(`${h}: site refused: names starting with ${RESERVED_PREFIXES.join(" or ")} are generated by the tool; nothing created for it`, c.name);
        continue;
      }
      const f = flattenName(h, zoneNames);
      if (!f.ok) {
        out.warn(`${h}: site refused: ${f.reason}; nothing created for it`, c.name);
        continue;
      }
      if (h.slice(0, h.length - f.zone.length - 1).includes(".")) {
        out.warn(
          `${h}: site refused: it is more than one level under ${f.zone}, and the free certificate only covers one level (*.${f.zone}); nothing created for it. Rename it to a one-level name such as ${f.label}.${f.zone}`,
          c.name,
        );
        continue;
      }
      const list = claims.get(h) ?? [];
      if (!list.some((x) => x.cand.name === c.name)) list.push({ cand: c, zone: f.zone, zoneId: zoneIdByName.get(f.zone)!, site, source });
      claims.set(h, list);
    }
  }

  // 2. One plan per claimed hostname.
  const sites: WebSitePlan[] = [];
  const blockedHosts = new Set<string>(); // claimed but not managed this run: kept as they are
  for (const [h, list] of claims) {
    if (list.length > 1) {
      const names = list.map((x) => x.cand.name).join(", ");
      for (const x of list) out.conflict(x.cand.name, `site ${h} is claimed by several droplets (${names}); no site changes for it`);
      blockedHosts.add(h);
      continue;
    }
    const { cand: c, zone, zoneId, site, source } = list[0]!;
    if (tunnelErrors.has(c.tunnelId) || dnsErrorZones.has(zoneId)) {
      const why = tunnelErrors.has(c.tunnelId) ? `tunnel ${c.tunnelId} configuration unavailable` : `DNS records of zone ${zone} unavailable`;
      out.skipped(c.name, `site ${h} not managed this run: ${why}`);
      blockedHosts.add(h);
      continue;
    }
    if (routeHosts.has(h)) {
      out.conflict(c.name, `site ${h} is also an allow.tunnel route; nothing created for it`);
      blockedHosts.add(h);
      continue;
    }

    // Before any app: an open path would let everyone into a private Worker that still answers here.
    const workerHold = heldByWorker(h);
    if (workerHold) {
      out.conflict(c.name, `site ${h}: ${workerHold}; nothing created for it until the Worker's hostname and logins are gone`);
      blockedHosts.add(h);
      continue;
    }

    // Path apps from web.access. The public /healthcheck/ is its own app on the droplet's own name
    // (step 4c) and is not built on extra hostnames (its parent's rule applies there).
    const isBase = h === lc(c.name);
    const healthNorm = `/${HEALTH_BYPASS_PATH}`;
    const rootRule = site.access.find((a) => a.norm === "");
    type PathApp = { kind: "admin" | "exception"; rule: DesiredAccess; dest: string; gating: boolean };
    const pathApps: PathApp[] = [];
    // On an extra hostname of a site whose "/" is [everyone], a path that needs a login answers 404 in
    // the tunnel (rules in the same document as the route, so they need no gating app): brand domains
    // never show the staff login page.
    const notFoundPaths: string[] = [];
    for (const a of site.access) {
      if (a.norm === "" || (a.norm === healthNorm && a.everyone)) continue;
      if (site.rootOpen && !isBase && a.needsLogin) {
        notFoundPaths.push(a.path);
        continue;
      }
      // Gating: the app keeps someone out whom the rule above it lets in (a login, or a token or IP
      // list under a path open to everyone), so the route must not go up before it.
      const parent = site.access
        .filter((p) => p !== a && pathUnder(a.norm, p.norm) && !(p.norm === healthNorm && p.everyone && !isBase))
        .sort((x, y) => y.norm.length - x.norm.length)[0];
      const gating = a.needsLogin || (!a.everyone && !!parent?.everyone);
      pathApps.push({ kind: a.needsLogin ? "admin" : "exception", rule: a, dest: h + a.norm, gating });
    }

    // A login without a page needs the posture check. Without it nothing changes here, and nothing opens.
    const formOf = (rule: DesiredAccess): LoginForm => ({ ...loginForm(cfg.account, zone, cfg.keepPages ? { ...site, login: true } : site, rule), ...(cfg.staffDevices ? { posture: cfg.staffDevices } : {}) });
    if (!cfg.staffDevices && [...(rootRule ? [rootRule] : []), ...pathApps.map((x) => x.rule)].some((rule) => formOf(rule).page === false)) {
      out.diag("warning", "web-login-held", `site ${h} is left as it is: its login should go without a page, and that isn't possible now`, c.name);
      blockedHosts.add(h);
      continue;
    }

    // Built without it, a login would refuse a Worker that gets in now.
    const unreadKey = site.access.map((a) => workerCallers(cfg.workerKeys, a)).find((k) => "unread" in k);
    if (unreadKey) {
      out.diag("warning", "worker-key-unread", `site ${h} is left as it is: the key of a staging Worker in its lists can't be read (${unreadKey.unread})`, c.name);
      blockedHosts.add(h);
      continue;
    }

    // Fail closed: a gating Access app the tool does not own => nothing for this hostname. A site
    // open to everyone with nothing that needs a login has no gating app: it gets its route and
    // CNAME like any other site (decision 37: the route needs no app to prove it is the tool's).
    const reasons: string[] = [];
    const appName = (x: PathApp) => `${x.kind === "admin" ? WEB_ADMIN_APP_PREFIX : WEB_EXCEPTION_APP_PREFIX}${h}${x.rule.path}`;
    const gating: Array<{ dest: string; name: string }> = [
      ...(site.rootOpen ? [] : [{ dest: h, name: WEB_APP_PREFIX + h }]),
      ...pathApps.filter((x) => x.gating).map((x) => ({ dest: x.dest, name: appName(x) })),
    ];
    for (const g of gating) {
      const f = foreignDest.get(g.dest);
      if (f) reasons.push(`Access app "${f}" already covers ${g.dest}; rename it to "${g.name}" to let the tool adopt it, or delete it`);
    }
    if (reasons.length) {
      out.conflict(c.name, `site ${h}: ${reasons.join("; ")}; nothing created for it`);
      blockedHosts.add(h);
      continue;
    }

    // A droplet caller about to be created makes the whole site pending: its apps wait for the
    // re-plan after the droplets are up, and so do its route and CNAME, which must never go up
    // before a gating app.
    let callerPending = false;
    const resolve = (a: DesiredAccess): ResolvedWho | string => {
      const unknown = whoProblem(cfg.account, cfg.serviceTokens, a);
      if (unknown) return unknown;
      const callers = callerAddresses(a);
      // A list left with nobody (its only callers have no address) is still built: accessPolicies
      // makes it Block everyone, which closes the path and takes a dead caller's address out.
      const workers = workerCallers(cfg.workerKeys, a);
      return resolvedWho(cfg.account, cfg.serviceTokens, a, callers.ips, "tokenIds" in workers ? workers.tokenIds : []);
    };
    /**
     * The public addresses of a rule's droplet callers (decision 39): IPv4 /32 and, when DigitalOcean
     * reports one, IPv6 /128; KNOWN_AFTER_CREATE for a droplet about to be created. A caller with no
     * address (no droplet, several droplets with the name, no public IPv4) is left out with a
     * warning. A name with no droplet file is an error from the checks, so it is skipped silently.
     */
    const callerAddresses = (a: DesiredAccess): { ips: string[] } => {
      const ips: string[] = [];
      for (const w of a.who) {
        if (w.kind !== "droplet") continue;
        const dd = dropletFiles.get(w.name);
        if (!dd) continue;
        const found = dropletCallerAddresses(dd);
        if ("why" in found) {
          const msg = `${c.name}: web.access "${a.path}": droplet caller ${w.name} has no public address (${found.why}); it is left out of the bypass`;
          if (!callerWarned.has(msg)) {
            callerWarned.add(msg);
            out.warn(msg, c.name);
          }
          continue;
        }
        callerPending ||= found.pending;
        ips.push(...found.ips);
      }
      return { ips };
    };

    const apps: WebAppPlan[] = [];
    const addApp = (kind: WebAppKind, destination: string, body: WebAppBody, isGating: boolean) => {
      const existing = ownedByDest.get(destination)?.[0];
      const base = { kind, destination, gating: isGating };
      if (!existing) return apps.push({ ...base, op: "create", body });
      const existingKind = webAppKind(existing.name);
      const ek = existingKind ? { existingKind } : {};
      if (sameWebApp(existing, body, destination)) return apps.push({ ...base, op: "noop", existingId: existing.id, ...ek, existing, body });
      // Inline policies keep their app-scoped ids (matched by name); reusable ones are never carried over.
      const inlineExisting = (existing.policies ?? []).filter((p) => !p.reusable);
      const policies = body.policies.map((p) => (isLink(p) ? p : withPolicyIds([p], inlineExisting)[0]!));
      if (losesPage(existing, body)) out.diag("warning", "web-login-page-gone", `${destination} ${PAGE_GONE}`, c.name);
      return apps.push({ ...base, op: "update", existingId: existing.id, ...ek, existing, body: { ...body, policies } });
    };
    // Paths open without a login first, then the gating apps. On a host that is already proxied the
    // login applies as soon as a gating app exists, so creating the open paths first keeps webhooks
    // and other machine paths from getting the login in between.
    for (const x of pathApps) {
      if (x.gating) continue;
      const f = foreignDest.get(x.dest);
      if (f) {
        out.warn(`${c.name}: Access app "${f}" already covers ${x.dest}; the path ${x.rule.path} is left to it`, c.name);
        continue;
      }
      const who = resolve(x.rule);
      if (typeof who === "string") {
        out.warn(`${h}${x.rule.path}: ${who}; its Access app is not built`, c.name);
        continue;
      }
      addApp(x.kind, x.dest, webAccessAppBody(x.kind, h, x.rule.path, who, cfg.staffPolicyId, formOf(x.rule)), false);
    }
    // A gating app that can't be resolved blocks the hostname's new route (fail closed): the apps
    // already there stay as they are, and the route only goes up with every gating app in place.
    let unresolved: string | undefined;
    const gatingApps: Array<{ kind: WebAppKind; dest: string; body: WebAppBody }> = [];
    for (const x of [...(rootRule && !site.rootOpen ? [{ kind: "site" as const, rule: rootRule, dest: h }] : []), ...pathApps.filter((p) => p.gating)]) {
      const who = resolve(x.rule);
      if (typeof who === "string") {
        unresolved = `${h}${x.rule.path === "/" ? "" : x.rule.path}: ${who}`;
        break;
      }
      gatingApps.push({ kind: x.kind, dest: x.dest, body: webAccessAppBody(x.kind, h, x.rule.path, who, cfg.staffPolicyId, formOf(x.rule)) });
    }
    if (unresolved) {
      out.warn(`${unresolved}; nothing created for ${h}`, c.name);
      blockedHosts.add(h);
      continue;
    }
    for (const g of gatingApps) addApp(g.kind, g.dest, g.body, true);

    // DNS: create the CNAME only when nothing else holds the name (cutover).
    const recs = recsByName.get(h) ?? [];
    const mine = recs.find((x) => isOwnedWebDns(x.record))?.record;
    const foreign = recs.filter((x) => !isOwnedWebDns(x.record)).map((x) => x.record);
    const dBody = dnsBody(h, c.tunnelId);
    let dns: WebSitePlan["dns"];
    if (source === "implicit") {
      // Its own record is the CNAME to the site that made it a dependent: it stays as it is (no cutover).
    } else if (mine) {
      const same = mine.type === "CNAME" && lc(mine.content) === lc(dBody.content) && mine.proxied === true;
      dns = { op: same ? "noop" : "update", existingId: mine.id, existing: mine, body: dBody };
    } else if (foreign.length) {
      out.diag(
        "warning",
        "cloudflare-awaiting-cutover",
        `${h}: awaiting cutover (${describeRecords(foreign)} not managed by the tool still holds the name; the Worker's cutover.sh swaps it in place)`,
        c.name,
      );
    } else {
      dns = { op: "create", body: dBody };
    }

    sites.push({
      name: c.name,
      hostname: h,
      zone,
      zoneId,
      tunnelId: c.tunnelId,
      rootOpen: site.rootOpen,
      ingress: webIngress(site.origin, c.privateIp, notFoundPaths),
      apps,
      ...(dns ? { dns } : {}),
      hasHostApp: (ownedByDest.get(h) ?? []).some((a) => webAppKind(a.name) === "site"),
      source,
      pending: c.pending || callerPending,
    });
  }

  // 3. Keep rule: every hostname of a droplet that still exists (with a site or not, managed or not).
  const wanted = new Map(sites.map((x) => [x.hostname, x]));
  const held = new Set<string>(blockedHosts);
  for (const d of drops) {
    const n = lc(d.name);
    held.add(n);
    for (const h of hostnamesOf(n)) held.add(lc(h));
  }
  for (const h of [...implicitHosts, ...heldImplicit]) held.add(h);
  const keepHost = (h: string) => wanted.has(h) || held.has(h);
  const ownedDnsNames = new Set([...recsByName].filter(([n, l]) => !routeHosts.has(n) && l.some((x) => isOwnedWebDns(x.record))).map(([n]) => n));
  for (const h of new Set([...ownedAppHosts, ...ownedDnsNames, ...ownedRoutes.keys()])) {
    if (wanted.has(h) || blockedHosts.has(h) || !held.has(h)) continue;
    if (hasSite(ownerOf(h)) || hasSite(h)) continue; // has a site but not manageable right now: the reason is already reported
    out.warn(
      ownedDnsNames.has(h)
        ? `${h}: no web section but still on the tunnel; to roll back re-add its A record in place of the "${DNS_COMMENT_MARKER}" CNAME, then remove its tunnel route and "infra-sync: web..." Access apps by hand (or add the web section back)`
        : ownedAppHosts.has(h)
          ? `${h}: no web section; its "infra-sync: web..." Access apps and tunnel route are kept while the droplet exists (the apps still apply if ${h} is proxied); remove them by hand if the site should leave Access`
          : `${h}: no web section; its tunnel route is kept while the droplet exists; remove it by hand if the site should leave the tunnel (or add the web section back)`,
    );
  }

  // Wanted sites that gate someone out but have lost every site app (deleted out-of-band):
  // unprotected until repaired. A warning: an error would block the apply that repairs it. A site
  // open to everyone has no app to lose, and an extra hostname's 404 rules need none.
  for (const [h, tids] of ownedRoutes) {
    if (ownedAppHosts.has(h)) continue;
    const w = wanted.get(h);
    if (!w || w.ingress.notFoundPaths?.length || !w.apps.some((a) => a.gating)) continue;
    for (const tid of tids) {
      if (notFoundRoutes.has(`${tid} ${h}`)) continue;
      out.diag("warning", "cloudflare-repair", `tunnel ${tid}: site route ${h} has no "infra-sync: web..." Access app (deleted out-of-band?); recreating its Access apps, or removing the route if that fails`);
    }
  }

  // 4. Stale objects.
  const staleWebDns: WebResult["staleWebDns"] = [];
  for (const [name, list] of recsByName) {
    if (routeHosts.has(name)) continue;
    const owned = list.filter((x) => isOwnedWebDns(x.record));
    if (!owned.length) continue;
    if (!keepHost(name)) staleWebDns.push(...owned);
    else if (wanted.has(name)) staleWebDns.push(...owned.slice(1)); // duplicates of our own record
  }
  const staleWebIngress: StaleIngress[] = [];
  for (const [tid, tc] of Object.entries(snap.tunnels)) {
    if (isErr(tc)) continue;
    for (const h of hostnamesIn(tc.config)) {
      if (h.startsWith("ssh-") || routeHosts.has(h)) continue; // buildPlan, planRoutes
      const w = wanted.get(h);
      if (w) {
        if (w.tunnelId !== tid) staleWebIngress.push({ tunnelId: tid, hostname: h, reason: "moved" });
      } else if (!keepHost(h)) {
        staleWebIngress.push({ tunnelId: tid, hostname: h, reason: "gone" });
      }
    }
  }
  const staleWebApps: AccessApp[] = [];
  for (const a of ownedApps) {
    const hosts = appDomains(a);
    if (!hosts.some(keepHost)) {
      staleWebApps.push(a);
      continue;
    }
    const w = hosts.length === 1 ? wanted.get(hosts[0]!) : undefined;
    if (!w) continue; // held: kept as it is
    // A wanted site keeps exactly the apps it plans (one per destination); the rest go
    // (exposure switched, path removed from the file, duplicates).
    if (!w.apps.some((p) => p.existingId === a.id)) staleWebApps.push(a);
  }

  return {
    sites,
    staleWebDns,
    staleWebIngress,
    staleWebApps,
    ownedCount: ownedApps.length + ownedDnsCount + ownedRouteCount,
    dnsErrorZones,
    dependents: scan.dependents,
    ownerOf,
    recsByName,
  };
}

// ---------- 4e. allow.tunnel routes (new) ----------

interface RouteResult {
  routes: RoutePlan[];
  reports: RouteReport[];
  /** Hostnames that belong to routes: declared in a file, or carrying a tunnel-route app. Their tunnel rules are planned here. */
  routeHosts: Set<string>;
  staleRouteDns: Array<{ zoneId: string; record: DnsRecord }>;
  staleRouteIngress: StaleIngress[];
  staleRouteApps: AccessApp[];
  ownedCount: number;
}

function planRoutes(
  snap: Snapshot,
  cfg: Cfg,
  drops: Drop[],
  cands: Array<{ name: string; privateIp: string; tunnelId: string; zoneId: string; pending: boolean }>,
  tunnelErrors: Map<string, string>,
  dnsErrorZones: Set<string>,
  out: Sink,
): RouteResult {
  const zoneNames = snap.zones.map((z) => lc(z.name));
  const zoneIdByName = new Map(snap.zones.map((z) => [lc(z.name), z.id]));
  const dropletNames = new Set(drops.map((d) => lc(d.name)));

  // Declared routes, by hostname. Every declared hostname is held: never deleted while a file names it.
  // Decision 38: only an entry with a service token has a route (people come in over WARP, warp.ts);
  // a route on an entry without one is a check error and is not built (fail closed: no app that
  // lets no one in), so its objects go as stale.
  const declared = new Map<string, Array<{ drop: Drop; port: { from: number; to: number; protocol: string; raw: string }; who: Who[] }>>();
  for (const d of drops) {
    for (const t of d.dd?.spec.allow.tunnel ?? []) {
      if (!t.route || !t.who.some((w) => w.kind === "service-token")) continue;
      const h = lc(t.route);
      declared.set(h, [...(declared.get(h) ?? []), { drop: d, port: t.port, who: t.who }]);
    }
  }
  const siteHostnames = new Set<string>();
  for (const d of drops) if (d.site) for (const h of d.site.hostnames) siteHostnames.add(lc(h));

  const ownedApps = snap.apps.filter(isOwnedRouteApp);
  const ownedByHost = new Map<string, AccessApp[]>();
  for (const a of ownedApps) for (const h of appDomains(a)) ownedByHost.set(h, [...(ownedByHost.get(h) ?? []), a]);
  const routeHosts = new Set<string>([...declared.keys(), ...ownedByHost.keys()]);

  const recsByName = new Map<string, Array<{ zoneId: string; record: DnsRecord }>>();
  for (const z of snap.zones) {
    const recs = snap.zoneDns[z.id];
    if (!recs || isErr(recs)) continue;
    for (const r of recs) recsByName.set(lc(r.name), [...(recsByName.get(lc(r.name)) ?? []), { zoneId: z.id, record: r }]);
  }
  let ownedDnsCount = 0;
  for (const h of routeHosts) ownedDnsCount += (recsByName.get(h) ?? []).filter((x) => isOwnedWebDns(x.record)).length;
  const foreignApps = new Map<string, string>();
  for (const a of snap.apps) {
    if (isOwnedRouteApp(a)) continue;
    for (const d of appDestinations(a)) foreignApps.set(d, a.name ?? a.id);
  }
  // The managed tunnels are authoritative (decision 37): every rule for a route hostname is the tool's.
  const ownedIngress = new Map<string, string[]>();
  for (const [tid, tc] of Object.entries(snap.tunnels)) {
    if (isErr(tc)) continue;
    for (const h of hostnamesIn(tc.config)) {
      if (routeHosts.has(h) && !h.startsWith("ssh-")) ownedIngress.set(h, [...(ownedIngress.get(h) ?? []), tid]);
    }
  }

  const candByName = new Map(cands.map((c) => [c.name, c]));
  const routes: RoutePlan[] = [];
  const reports: RouteReport[] = [];
  for (const [h, list] of declared) {
    if (list.length > 1) {
      for (const x of list) out.conflict(x.drop.name, `allow.tunnel route ${h} is declared ${list.length} times; nothing changed for it`);
      continue;
    }
    const { drop, port, who } = list[0]!;
    const c = candByName.get(drop.name);
    if (!c) continue; // the droplet is not planned this run (reported above); its route is held
    if (port.protocol !== "tcp" || port.from !== port.to) {
      const reason =
        port.protocol !== "tcp"
          ? `${port.raw}: service tokens are TCP only (cloudflared access tcp); people reach a UDP port over WARP, but a route can't carry it`
          : `${port.raw}: a tunnel route carries one TCP port; list each port as its own route`;
      reports.push({ name: drop.name, hostname: h, port: port.raw, who, reason });
      out.diag("warning", "cloudflare-route-not-built", `${h}: ${reason}`, drop.name);
      continue;
    }
    const f = flattenName(h, zoneNames);
    if (!f.ok || isReservedName(h) || h.slice(0, h.length - f.zone.length - 1).includes(".")) {
      out.warn(`${h}: allow.tunnel route refused: it must be a one-level name in an account zone, not starting with ${RESERVED_PREFIXES.join(" or ")}`, drop.name);
      continue;
    }
    if (dropletNames.has(h) || siteHostnames.has(h)) {
      out.conflict(drop.name, `allow.tunnel route ${h} is also a droplet name or a site hostname; nothing created for it`);
      continue;
    }
    const zoneId = zoneIdByName.get(f.zone)!;
    if (tunnelErrors.has(c.tunnelId) || dnsErrorZones.has(zoneId)) {
      out.skipped(drop.name, `route ${h} not managed this run: ${tunnelErrors.has(c.tunnelId) ? `tunnel ${c.tunnelId} configuration unavailable` : `DNS records of zone ${f.zone} unavailable`}`);
      continue;
    }
    const unknown = who.filter((w) => w.kind === "service-token" && !cfg.serviceTokens[w.name]);
    if (unknown.length) {
      out.warn(`${h}: service token ${unknown.map((w) => (w.kind === "service-token" ? w.name : "")).join(", ")} is not in account.cloudflare.service_tokens; nothing created for it`, drop.name);
      continue;
    }
    const reasons: string[] = [];
    const fa = foreignApps.get(h);
    if (fa) reasons.push(`Access app "${fa}" already covers ${h}`);
    const recs = recsByName.get(h) ?? [];
    const foreignDns = recs.filter((x) => !isOwnedWebDns(x.record));
    if (foreignDns.length) reasons.push(`DNS ${foreignDns.map((x) => `${x.record.type} ${x.record.name}`).join(", ")} has no "${DNS_COMMENT_MARKER}" comment; not overwritten`);
    if (reasons.length) {
      out.conflict(drop.name, `allow.tunnel route ${h}: ${reasons.join("; ")}; nothing created for it`);
      continue;
    }

    const body = routeAppBody(h, who, cfg.serviceTokens);
    const existing = ownedByHost.get(h)?.[0];
    let app: RoutePlan["app"];
    if (!existing) app = { op: "create", body };
    else if (sameWebApp(existing, body, h)) app = { op: "noop", existingId: existing.id, existing, body };
    else {
      const inlineExisting = (existing.policies ?? []).filter((p) => !p.reusable);
      const policies = body.policies.map((p) => (isLink(p) ? p : withPolicyIds([p], inlineExisting)[0]!));
      app = { op: "update", existingId: existing.id, existing, body: { ...body, policies } };
    }
    const dBody = dnsBody(h, c.tunnelId);
    const mine = recs.find((x) => isOwnedWebDns(x.record))?.record;
    const dns: RoutePlan["dns"] = !mine
      ? { op: "create", body: dBody }
      : {
          op: mine.type === "CNAME" && lc(mine.content) === lc(dBody.content) && mine.proxied === true ? "noop" : "update",
          existingId: mine.id,
          existing: mine,
          body: dBody,
        };
    routes.push({ name: drop.name, hostname: h, zoneId, tunnelId: c.tunnelId, ingressService: `tcp://${c.privateIp}:${port.from}`, app, dns, pending: c.pending });
  }

  // Stale: owned route objects for a hostname no file declares any more.
  const wanted = new Map(routes.map((r) => [r.hostname, r]));
  const keep = (h: string) => wanted.has(h) || declared.has(h);
  const staleRouteDns: RouteResult["staleRouteDns"] = [];
  for (const h of routeHosts) {
    const owned = (recsByName.get(h) ?? []).filter((x) => isOwnedWebDns(x.record));
    if (!keep(h)) staleRouteDns.push(...owned);
    else if (wanted.has(h)) staleRouteDns.push(...owned.slice(1));
  }
  const staleRouteIngress: StaleIngress[] = [];
  for (const [h, tids] of ownedIngress) {
    const w = wanted.get(h);
    for (const tid of tids) {
      if (w) {
        if (w.tunnelId !== tid) staleRouteIngress.push({ tunnelId: tid, hostname: h, reason: "moved" });
      } else if (!keep(h)) staleRouteIngress.push({ tunnelId: tid, hostname: h, reason: "gone" });
    }
  }
  const staleRouteApps: AccessApp[] = [];
  for (const a of ownedApps) {
    const hs = appDomains(a);
    if (!hs.some(keep)) {
      staleRouteApps.push(a);
      continue;
    }
    const w = hs.length === 1 ? wanted.get(hs[0]!) : undefined;
    if (w && w.app.existingId !== a.id) staleRouteApps.push(a); // a duplicate
  }
  let ownedIngressCount = 0;
  for (const tids of ownedIngress.values()) ownedIngressCount += tids.length;
  return {
    routes,
    reports,
    routeHosts,
    staleRouteDns,
    staleRouteIngress,
    staleRouteApps,
    ownedCount: ownedApps.length + ownedDnsCount + ownedIngressCount,
  };
}
