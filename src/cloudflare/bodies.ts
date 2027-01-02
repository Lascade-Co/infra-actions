// Request bodies and the comparisons that decide create / update / noop. Ported unchanged in
// behaviour from the infra-sync Worker (src/plan.ts there): every predicate here is what decides
// whether the tool sees a difference against what the Worker built, so keep them exactly as they are.
// Changed on purpose (decision 18): the infrastructure apps (one per SSH access set, ubuntu only),
// the target tags (plus ssh-access=<set id>) and the people on each droplet's ssh- app. Decision 19:
// the site apps are built from web.access who-lists (webAccessAppBody); for the lists the Worker's
// sites had ([staff], [everyone], IPs) the bodies are exactly the Worker's.

import {
  DEFAULT_WEB_ORIGIN,
  DNS_COMMENT_MARKER,
  HEALTH_APP_PREFIX,
  HEALTH_BYPASS_PATH,
  INFRA_APP_PREFIX,
  LEGACY_INFRA_APP_NAME,
  NAME_PREFIX,
  RESERVED_PREFIXES,
  SSH_ACCESS_TAG_KEY,
  SSH_USERNAME,
  TARGET_TAG_KEY,
  TARGET_TAG_VALUE,
  VPC_PREFIX,
  VPC_TTL,
  WEB_ADMIN_APP_PREFIX,
  WEB_APP_PREFIX,
  WEB_EXCEPTION_APP_PREFIX,
  STAGING_APP_PREFIX,
  WORKER_APP_PREFIX,
} from "../core/constants.js";
import type { EnvName, Who } from "../core/model.js";
import { peopleSetId } from "../core/naming.js";
import { canonicalCidr } from "../core/values.js";
import type { OauthConfiguration } from "../workers/claude-connector.js";
import type { LoginForm } from "./login-form.js";
import { type IngressTarget, protectedPathRegex } from "./ingress.js";
import type { AccessApp, AccessPolicy, AccessRule, DnsRecord, InfraTarget } from "./types.js";

/**
 * Access apps for allow.tunnel routes (new in this tool; the Worker had none). A prefix of its own,
 * so the Worker-era rules never mistake them for ssh- apps (which would make them stale).
 */
export const TUNNEL_APP_PREFIX = "infra-sync: tunnel ";

export const lc = (s: string | undefined | null) => (s ?? "").toLowerCase();

// ---------- ownership ----------

export const isOwnedHealthApp = (a: AccessApp) => (a.name ?? "").startsWith(HEALTH_APP_PREFIX) && a.type === "self_hosted";
export type WebAppKind = "site" | "admin" | "exception";
export function webAppKind(name: string | undefined): WebAppKind | undefined {
  const n = name ?? "";
  if (n.startsWith(WEB_APP_PREFIX)) return "site";
  if (n.startsWith(WEB_ADMIN_APP_PREFIX)) return "admin";
  if (n.startsWith(WEB_EXCEPTION_APP_PREFIX)) return "exception";
  return undefined;
}
/** The tool's site apps: "infra-sync: web <H>", "infra-sync: web-admin <H>/<path>", "infra-sync: web-exception <H>/<path>". */
export const isOwnedWebApp = (a: AccessApp) => a.type === "self_hosted" && webAppKind(a.name) !== undefined;
/** The tool's allow.tunnel route apps: "infra-sync: tunnel <H>". */
export const isOwnedRouteApp = (a: AccessApp) => a.type === "self_hosted" && (a.name ?? "").startsWith(TUNNEL_APP_PREFIX);
/** The workers module's Access apps for Cloudflare Workers: "infra-sync: worker …". */
export const isOwnedWorkerApp = (a: AccessApp) => a.type === "self_hosted" && (a.name ?? "").startsWith(WORKER_APP_PREFIX);
/** The workers module's Access apps for staging addresses: "infra-sync: staging …". */
export const isOwnedStagingApp = (a: AccessApp) => a.type === "self_hosted" && (a.name ?? "").startsWith(STAGING_APP_PREFIX);
/** What a staging app is for, by its name: a host, or host/path. */
export const stagingPlaceOf = (a: AccessApp): string => lc(a.name).slice(STAGING_APP_PREFIX.length).replace(/\/+$/, "");
/** The tool's ssh- apps (not the infrastructure app, not healthcheck, site, tunnel-route or Cloudflare Workers apps). */
export const isOwnedApp = (a: AccessApp) =>
  (a.name ?? "").startsWith(NAME_PREFIX) &&
  a.type === "self_hosted" &&
  a.name !== LEGACY_INFRA_APP_NAME &&
  !isOwnedHealthApp(a) &&
  !isOwnedWebApp(a) &&
  !isOwnedRouteApp(a) &&
  !isOwnedWorkerApp(a) &&
  !isOwnedStagingApp(a);
export const isOwnedTarget = (t: InfraTarget) => t.tags?.[TARGET_TAG_KEY] === TARGET_TAG_VALUE;
export const isOwnedDns = (r: DnsRecord) => (r.comment ?? "").startsWith(DNS_COMMENT_MARKER);
export const isOwnedVpcDns = (r: DnsRecord) => isOwnedDns(r) && lc(r.name).startsWith(VPC_PREFIX);
/**
 * The tool's infrastructure apps: "infra-sync: SSH <set id>", and the Worker's single
 * "infra-sync: SSH targets" (stale once every target is covered by a set app).
 */
export const isOwnedInfraApp = (a: AccessApp) => a.type === "infrastructure" && (a.name ?? "").startsWith(INFRA_APP_PREFIX);
export const isReservedName = (h: string) => RESERVED_PREFIXES.some((p) => lc(h).startsWith(p));
/** A site CNAME the tool created: marked, CNAME, and not one of the generated ssh-/vpc- names. */
export const isOwnedWebDns = (r: DnsRecord) => isOwnedDns(r) && r.type === "CNAME" && !isReservedName(r.name);

/** Hostnames (no path) an app covers. */
export function appDomains(a: AccessApp): string[] {
  const out = new Set<string>();
  if (a.domain) out.add(lc(a.domain).split("/")[0]!);
  for (const d of a.self_hosted_domains ?? []) out.add(lc(d).split("/")[0]!);
  for (const d of a.destinations ?? []) if (d.uri) out.add(lc(d.uri).split("/")[0]!);
  return [...out];
}

/** Full destinations (host/path, lowercase, no trailing slash) an app covers. */
export function appDestinations(a: AccessApp): string[] {
  const out = new Set<string>();
  const add = (d?: string) => d && out.add(lc(d).replace(/\/+$/, ""));
  add(a.domain);
  for (const d of a.self_hosted_domains ?? []) add(d);
  for (const d of a.destinations ?? []) add(d.uri);
  return [...out];
}

// ---------- bodies ----------

export interface TargetIp {
  /** virtual_network_id omitted => default virtual network */
  ipv4: { ip_addr: string; virtual_network_id?: string };
  ipv6?: { ip_addr: string; virtual_network_id?: string };
}
export interface TargetBody {
  hostname: string;
  ip: TargetIp;
  tags: Record<string, string>;
}
export interface AppBody {
  name: string;
  type: "self_hosted";
  domain: string;
  app_launcher_visible: boolean;
  session_duration: string;
  /** ssh- apps: on (decision 38), so a device enrolled in WARP gets in on its WARP session. */
  allow_authenticate_via_warp?: boolean;
  policies: AccessPolicy[];
}
export interface InfraAppBody {
  name: string;
  type: "infrastructure";
  target_criteria: Array<{ port: number; protocol: "SSH"; include: { tags: Record<string, string[]> } }>;
  policies: AccessPolicy[];
}
export interface DnsBody {
  type: "CNAME";
  name: string;
  content: string;
  proxied: true;
  ttl: 1;
  comment: string;
}
export interface VpcBody {
  type: "A";
  name: string;
  content: string;
  proxied: false;
  ttl: number;
  comment: string;
}
/** A reusable (account-level) policy attached to an app by id. */
export interface PolicyLink {
  id: string;
  precedence: number;
}
export interface WebAppBody {
  name: string;
  type: "self_hosted";
  domain: string;
  /** Only for the login that several paths of a Worker share (workers/shared-logins.ts): every one of them. */
  destinations?: Array<{ type: "public"; uri: string }>;
  app_launcher_visible: boolean;
  session_duration: string;
  allow_authenticate_via_warp?: boolean;
  /** Set only for an account that says how logins behave per zone (login-form.ts). */
  options_preflight_bypass?: boolean;
  /** true: no login page, a 401 instead. */
  service_auth_401_redirect?: boolean;
  /** Only for the login of a Worker that is a sign-in for Claude, or was one (workers/claude-connector.ts). */
  oauth_configuration?: OauthConfiguration;
  auto_redirect_to_identity?: boolean;
  allowed_idps?: string[];
  policies: Array<AccessPolicy | PolicyLink>;
}

/**
 * `setId`: the droplet's SSH access set (sshAccessSetId), as the tag the set's infrastructure app
 * selects. Tags the tool doesn't manage (other keys on an existing target) are kept.
 */
export function targetBody(
  name: string,
  ip: string,
  setId: string,
  existingTags: Record<string, string> = {},
  existingIp?: InfraTarget["ip"],
): TargetBody {
  const kept = Object.fromEntries(Object.entries(existingTags).filter(([k]) => k !== TARGET_TAG_KEY && k !== SSH_ACCESS_TAG_KEY));
  return { hostname: name, ip: targetIp(ip, existingIp), tags: { ...kept, [TARGET_TAG_KEY]: TARGET_TAG_VALUE, [SSH_ACCESS_TAG_KEY]: setId } };
}

/**
 * The target's ip for a create or a PUT. The update is a full replace, so when the private IP is
 * unchanged the existing virtual network (and an IPv6 address, if the target has one) are carried
 * over: a retag must not move the target to another virtual network. A new IP goes to the default
 * virtual network, as the Worker did.
 */
export function targetIp(ip: string, existing?: InfraTarget["ip"]): TargetIp {
  const v4 = existing?.ipv4;
  if (!v4 || v4.ip_addr !== ip) return { ipv4: { ip_addr: ip } };
  const v6 = existing?.ipv6;
  return {
    ipv4: { ip_addr: ip, ...(v4.virtual_network_id ? { virtual_network_id: v4.virtual_network_id } : {}) },
    ...(v6?.ip_addr ? { ipv6: { ip_addr: v6.ip_addr, ...(v6.virtual_network_id ? { virtual_network_id: v6.virtual_network_id } : {}) } } : {}),
  };
}

/** A target's ip as read, without the null entries the API returns (ipv6: null). */
export function cleanTargetIp(ip: InfraTarget["ip"] | undefined): Record<string, unknown> {
  return Object.fromEntries(Object.entries(ip ?? {}).filter(([, v]) => v !== null && v !== undefined));
}

/** Tags compared by key and value, order ignored. */
export const sameTags = (a: Record<string, string> | undefined, b: Record<string, string>): boolean => {
  const norm = (t: Record<string, string>) => JSON.stringify(Object.entries(t).sort(([x], [y]) => x.localeCompare(y)));
  return norm(a ?? {}) === norm(b);
};

// ---------- SSH access sets (decision 18) ----------

/**
 * A stable id for a set of people who may SSH (lowercase, deduplicated, sorted emails, plus
 * "@<domain>" when the list has `staff`): the first 12 hex digits of its SHA-256. Droplets with the
 * same people share one infrastructure app.
 */
export function sshAccessSetId(emails: readonly string[], staffDomain?: string): string {
  return peopleSetId([...emails, ...(staffDomain ? [`@${lc(staffDomain)}`] : [])]);
}

export const infraAppName = (setId: string) => INFRA_APP_PREFIX + setId;

/** Who an app lets in and as which users: the emails of its Allow policies, their SSH usernames. */
export interface SshAccessView {
  emails: string[];
  usernames: string[];
}

export function sshAccessOf(apps: readonly AccessApp[]): SshAccessView {
  const emails = new Set<string>();
  const users = new Set<string>();
  for (const a of apps) {
    for (const p of a.policies ?? []) {
      if (p.decision !== "allow") continue;
      for (const r of p.include ?? []) {
        const e = (r as { email?: { email?: string } }).email?.email;
        if (e) emails.add(lc(e));
        const d = (r as { email_domain?: { domain?: string } }).email_domain?.domain;
        if (d) emails.add(`*@${lc(d)}`);
      }
      for (const u of p.connection_rules?.ssh?.usernames ?? []) users.add(u);
    }
  }
  return { emails: [...emails].sort(), usernames: [...users].sort() };
}

/** True when one of the app's target criteria selects a target with these tags (every tag key must match). */
export function appSelects(a: AccessApp, tags: Record<string, string> | undefined): boolean {
  return (a.target_criteria ?? []).some((c) => {
    const want = (c as { include?: { tags?: Record<string, string[]> } }).include?.tags ?? {};
    const keys = Object.keys(want);
    return keys.length > 0 && keys.every((k) => tags?.[k] !== undefined && (want[k] ?? []).includes(tags[k]!));
  });
}

const emailRules = (emails: string[]): AccessRule[] => emails.map((email) => ({ email: { email } }));
/** The people of an SSH access list: its emails, then (for `staff`) everyone with an address in the domain. */
const peopleRules = (emails: string[], staffDomain?: string): AccessRule[] => [
  ...emailRules(emails),
  ...(staffDomain ? [{ email_domain: { domain: lc(staffDomain) } } as AccessRule] : []),
];
const tokenRules = (ids: string[]): AccessRule[] => ids.map((token_id) => ({ service_token: { token_id } }));

/** Name of the Allow policy on a droplet's ssh- app that lists its people (the Worker's name). */
export const SSH_LIST_POLICY = `${NAME_PREFIX} ssh-admins`;

/**
 * The Service Auth policy of the ssh- app for the `token:` entries of the ssh list. Its name keeps
 * the Worker's "ci-deploy (<env>)" (so the live apps show no change), "ci-deploy" for a droplet
 * with no env.
 */
export const sshTokenPolicyName = (env?: EnvName): string => `${NAME_PREFIX} ci-deploy${env ? ` (${env})` : ""}`;

/** Historical inline marker: a reason to HOLD an app, never evidence of ownership. */
export const SSH_INSTALLER_POLICY = `${NAME_PREFIX} monitoring installer`;

/**
 * The droplet's ssh- route app: Service Auth for the ssh list's service tokens (e.g. CI's), then the
 * people of the list. The policy keeps the Worker's name "ssh-admins", so a droplet whose list
 * equals the Worker's admins shows no change. `staffDomain`: the list has `staff`.
 */
export function appBody(sshHostname: string, sshEmails: string[], tokenIds: string[], env?: EnvName, staffDomain?: string): AppBody {
  const policies: AccessPolicy[] = [];
  if (tokenIds.length) {
    policies.push({
      name: sshTokenPolicyName(env),
      decision: "non_identity", // "Service Auth"
      include: tokenRules(tokenIds),
    });
  }
  policies.push({ name: SSH_LIST_POLICY, decision: "allow", include: peopleRules(sshEmails, staffDomain) });
  policies.forEach((p, i) => (p.precedence = i + 1));
  return {
    name: `${NAME_PREFIX} ${sshHostname}`,
    type: "self_hosted",
    domain: sshHostname,
    app_launcher_visible: false,
    session_duration: "24h",
    // Its list always has people (decision 38: as the web and tunnel apps already did).
    allow_authenticate_via_warp: true,
    policies,
  };
}

/** True when an existing ssh- app has the body's name, hostname, WARP session setting and policies. */
export const sameSshApp = (existing: AccessApp, body: AppBody, hostname: string): boolean =>
  existing.name === body.name &&
  lc(existing.domain) === hostname &&
  (body.allow_authenticate_via_warp === undefined || existing.allow_authenticate_via_warp === body.allow_authenticate_via_warp) &&
  normPolicies(existing.policies) === normPolicies(body.policies);

/** One SSH access set: port 22 of every target tagged ssh-access=<set id>, for these people, as ubuntu only. */
/**
 * A frozen droplet's ssh- app with only its people changed: the existing app as it is, with the
 * include list of its SSH_LIST_POLICY replaced. Undefined when the app has no such policy.
 */
export function sshListOnlyAppBody(existing: AccessApp, sshEmails: string[], staffDomain?: string): AppBody | undefined {
  const ps = existing.policies ?? [];
  if (!ps.some((p) => !p.reusable && p.name === SSH_LIST_POLICY && p.decision === "allow")) return undefined;
  return {
    name: existing.name ?? "",
    type: "self_hosted",
    domain: existing.domain ?? "",
    app_launcher_visible: existing.app_launcher_visible ?? false,
    session_duration: existing.session_duration ?? "24h",
    // A PUT replaces the app: keep its WARP session setting as it is (frozen: only the people change).
    ...(existing.allow_authenticate_via_warp !== undefined ? { allow_authenticate_via_warp: existing.allow_authenticate_via_warp } : {}),
    // Keep expanded reusable policies untouched for comparison; sshReplacement sends links only.
    policies: ps.map((p, i) => p.reusable ? p : ({
      ...(p.id ? { id: p.id } : {}),
      name: p.name,
      decision: p.decision,
      include: p.name === SSH_LIST_POLICY && p.decision === "allow" ? peopleRules(sshEmails, staffDomain) : p.include,
      ...(p.exclude?.length ? { exclude: p.exclude } : {}),
      ...(p.require?.length ? { require: p.require } : {}),
      precedence: p.precedence ?? i + 1,
    })),
  };
}

/** `staffDomain`: the set has `staff` (anyone with an address in that domain). Service tokens never go here (no short-lived certificates). */
export function infraAppBody(setId: string, emails: string[], staffDomain?: string): InfraAppBody {
  return {
    name: infraAppName(setId),
    type: "infrastructure",
    target_criteria: [{ port: 22, protocol: "SSH", include: { tags: { [SSH_ACCESS_TAG_KEY]: [setId] } } }],
    policies: [
      {
        name: `${NAME_PREFIX} ssh-access`,
        decision: "allow",
        include: peopleRules(emails, staffDomain),
        connection_rules: { ssh: { usernames: [SSH_USERNAME] } },
        precedence: 1,
      },
    ],
  };
}

export function dnsBody(hostname: string, tunnelId: string): DnsBody {
  return { type: "CNAME", name: hostname, content: `${tunnelId}.cfargotunnel.com`, proxied: true, ttl: 1, comment: DNS_COMMENT_MARKER };
}

export function vpcBody(vpcHostname: string, ip: string): VpcBody {
  return { type: "A", name: vpcHostname, content: ip, proxied: false, ttl: VPC_TTL, comment: DNS_COMMENT_MARKER };
}

export function healthAppBody(dropletName: string): AppBody {
  return {
    name: HEALTH_APP_PREFIX + dropletName,
    type: "self_hosted",
    domain: `${dropletName}/${HEALTH_BYPASS_PATH}`,
    app_launcher_visible: false,
    session_duration: "24h",
    policies: [{ name: `${NAME_PREFIX} public healthcheck`, decision: "bypass", include: [{ everyone: {} }], precedence: 1 }],
  };
}

const STAFF_SESSION = "24h";

/**
 * A web.access who-list resolved for one Access app: groups expanded to emails, token names to ids,
 * CIDRs normalised (each list deduplicated and sorted).
 */
export interface ResolvedWho {
  everyone: boolean;
  staff: boolean;
  emails: string[];
  ips: string[];
  tokenIds: string[];
}

/** Policy names (the Worker's for the IP bypass; "web exception service tokens" was the tool's own). */
export const WEB_BYPASS_POLICY = `${NAME_PREFIX} web exception`;
export const WEB_TOKENS_POLICY = `${NAME_PREFIX} web exception service tokens`;
export const WEB_PEOPLE_POLICY = `${NAME_PREFIX} web people`;
export const WEB_DEVICES_POLICY = `${NAME_PREFIX} web devices`;
export const WEB_NOBODY_POLICY = `${NAME_PREFIX} web nobody`;

/**
 * The policies of a who-list, in this order: Bypass for everyone (alone), Bypass for the IP ranges,
 * Service Auth for the tokens, the reusable staff policy, one Allow policy for the groups' and
 * emails' people. With `posture`, Service Auth for a device that passes that check stands in for the staff policy: an
 * Allow policy would bring the login page back. A list that resolves to nobody is one Block policy for everyone. [staff] is the Worker's site/admin body; [everyone] and IP lists its exception body.
 */
export function accessPolicies(who: ResolvedWho, staffPolicyId: string, posture?: string): Array<AccessPolicy | PolicyLink> {
  if (who.everyone) return [{ name: WEB_BYPASS_POLICY, decision: "bypass", include: [{ everyone: {} }], precedence: 1 }];
  const policies: Array<AccessPolicy | PolicyLink> = [];
  if (who.ips.length) policies.push({ name: WEB_BYPASS_POLICY, decision: "bypass", include: who.ips.map((ip) => ({ ip: { ip } })) });
  if (who.tokenIds.length) policies.push({ name: WEB_TOKENS_POLICY, decision: "non_identity", include: tokenRules(who.tokenIds) });
  if (who.staff && posture) policies.push({ name: WEB_DEVICES_POLICY, decision: "non_identity", include: [{ device_posture: { integration_uid: posture } }] });
  else if (who.staff) policies.push({ id: staffPolicyId, precedence: 0 });
  if (who.emails.length) policies.push({ name: WEB_PEOPLE_POLICY, decision: "allow", include: emailRules(who.emails) });
  // A list left with nobody (its only droplet callers have no address, decision 39): Block everyone,
  // so the path stays closed and an address that was in its bypass is taken out.
  if (!policies.length) policies.push({ name: WEB_NOBODY_POLICY, decision: "deny", include: [{ everyone: {} }] });
  policies.forEach((p, i) => (p.precedence = i + 1));
  return policies;
}

/**
 * The Access app of one web.access rule on one hostname:
 *  - site:      the root "/" (any list but [everyone]), "infra-sync: web <host>";
 *  - admin:     a path whose list has a person (staff, group, email), "infra-sync: web-admin <host><path>";
 *  - exception: a path open without a login (everyone, tokens, IPs), "infra-sync: web-exception <host><path>".
 * The path is used as written (the names of existing apps embed it). Devices enrolled in the
 * Cloudflare One client get in on their WARP session when the list has a person.
 */
export function webAccessAppBody(kind: WebAppKind, hostname: string, path: string, who: ResolvedWho, staffPolicyId: string, form: LoginForm = {}): WebAppBody {
  // No list with a group or a person gets here without its page (login-form.ts), and none goes without the check.
  const pageless = form.page === false;
  if (pageless && !form.posture) throw new Error(`${hostname}${path}: a login without a page needs a device posture check`);
  const person = !pageless && (who.staff || who.emails.length > 0);
  const name = kind === "site" ? WEB_APP_PREFIX + hostname : `${kind === "admin" ? WEB_ADMIN_APP_PREFIX : WEB_EXCEPTION_APP_PREFIX}${hostname}${path}`;
  return {
    name,
    type: "self_hosted",
    domain: kind === "site" ? hostname : `${hostname}${path}`,
    app_launcher_visible: false,
    session_duration: STAFF_SESSION,
    ...(person && !who.everyone ? { allow_authenticate_via_warp: true } : {}),
    ...(form.preflight !== undefined ? { options_preflight_bypass: form.preflight } : {}),
    ...(form.page !== undefined ? { service_auth_401_redirect: pageless } : {}),
    policies: accessPolicies(who, staffPolicyId, pageless ? form.posture : undefined),
  };
}

const STAFF_ONLY: ResolvedWho = { everyone: false, staff: true, emails: [], ips: [], tokenIds: [] };

/** A staff site: the whole hostname, for the account's reusable "staff" policy (web.access "/": [staff]). */
export function webSiteAppBody(hostname: string, staffPolicyId: string): WebAppBody {
  return webAccessAppBody("site", hostname, "/", STAFF_ONLY, staffPolicyId);
}

/** A public site's protected path (e.g. /admin), for the reusable "staff" policy (web.access "/admin": [staff]). */
export function webAdminAppBody(hostname: string, path: string, staffPolicyId: string): WebAppBody {
  return webAccessAppBody("admin", hostname, path, STAFF_ONLY, staffPolicyId);
}

/** A path open without a login: Bypass for everyone, or for IP ranges and/or Service Auth for tokens. */
export function webExceptionAppBody(hostname: string, path: string, allow: "everyone" | { ips?: string[]; tokenIds?: string[] }): WebAppBody {
  const who: ResolvedWho =
    allow === "everyone"
      ? { everyone: true, staff: false, emails: [], ips: [], tokenIds: [] }
      : { everyone: false, staff: false, emails: [], ips: [...(allow.ips ?? [])], tokenIds: [...(allow.tokenIds ?? [])] };
  return webAccessAppBody("exception", hostname, path, who, "");
}

/**
 * An allow.tunnel route (decision 38): Service Auth for the entry's service tokens only. People in
 * the entry reach the port over WARP (a Gateway network rule, warp.ts), never through the route.
 */
export function routeAppBody(hostname: string, who: Who[], serviceTokens: Record<string, string>): WebAppBody {
  const tokenIds = [...new Set(who.flatMap((w) => (w.kind === "service-token" && serviceTokens[w.name] ? [serviceTokens[w.name]!] : [])))].sort();
  const policies: Array<AccessPolicy | PolicyLink> = [];
  if (tokenIds.length) policies.push({ name: `${NAME_PREFIX} tunnel service tokens`, decision: "non_identity", include: tokenRules(tokenIds), precedence: 1 });
  return {
    name: TUNNEL_APP_PREFIX + hostname,
    type: "self_hosted",
    domain: hostname,
    app_launcher_visible: false,
    session_duration: STAFF_SESSION,
    policies,
  };
}

/**
 * Tunnel route target: https origins keep their certificate but it is not checked.
 * `notFoundPaths` (on an extra hostname of a site whose "/" is [everyone]: the paths that need a login)
 * become 404 rules before the route.
 */
export function webIngress(origin: string | undefined, privateIp: string, notFoundPaths: string[] = []): IngressTarget {
  const service = (origin ?? DEFAULT_WEB_ORIGIN).replace("{ip}", privateIp);
  const t: IngressTarget = /^https:/i.test(service) ? { service, originRequest: { noTLSVerify: true } } : { service };
  if (notFoundPaths.length) t.notFoundPaths = notFoundPaths.map(protectedPathRegex);
  return t;
}

// ---------- normalisation for idempotent comparison ----------

export const isLink = (p: AccessPolicy | PolicyLink): p is PolicyLink => !("decision" in p);

function normRule(r: AccessRule): string {
  const any = r as Record<string, { email?: string; token_id?: string; ip?: string } | undefined>;
  if (any.email?.email) return `email:${lc(any.email.email)}`;
  if (any.service_token?.token_id) return `token:${lc(any.service_token.token_id)}`;
  // One spelling per address (decision 39): DigitalOcean and Cloudflare may write an IPv6 address
  // expanded or in capitals, or a single address without /32, which must not plan an update each run.
  if (any.ip?.ip && Object.keys(r).length === 1) {
    try {
      return `ip:${canonicalCidr(any.ip.ip)}`;
    } catch {
      // not an address the tool writes: compared as it is
    }
  }
  return JSON.stringify(r);
}

export function normPolicies(ps: AccessPolicy[] | undefined): string {
  const list = (ps ?? []).map((p, i) => ({
    order: p.precedence ?? i + 1,
    name: p.name,
    decision: p.decision,
    include: (p.include ?? []).map(normRule).sort(),
    exclude: (p.exclude ?? []).map(normRule).sort(),
    require: (p.require ?? []).map(normRule).sort(),
    users: [...(p.connection_rules?.ssh?.usernames ?? [])].sort(),
  }));
  list.sort((a, b) => a.order - b.order);
  return JSON.stringify(list.map(({ order: _o, ...rest }) => rest));
}

/** Reusable policies are compared by id only: the API returns them expanded (name, include, ...). */
export function samePolicies(existing: AccessPolicy[] | undefined, desired: Array<AccessPolicy | PolicyLink>): boolean {
  if (desired.every(isLink)) {
    const ids = (existing ?? [])
      .map((p, i) => ({ order: p.precedence ?? i + 1, id: lc(p.id) }))
      .sort((a, b) => a.order - b.order)
      .map((x) => x.id);
    return JSON.stringify(ids) === JSON.stringify(desired.map((p) => lc(p.id)));
  }
  if (desired.some(isLink)) return sameMixedPolicies(existing, desired); // new: who-lists with staff and tokens or people
  return normPolicies(existing) === normPolicies(desired as AccessPolicy[]);
}

/** Inline and reusable policies in one list (web.access lists mixing staff with others; the Worker never built these). */
function sameMixedPolicies(existing: AccessPolicy[] | undefined, desired: Array<AccessPolicy | PolicyLink>): boolean {
  const ex = (existing ?? []).map((p, i) => ({ order: p.precedence ?? i + 1, p })).sort((a, b) => a.order - b.order);
  if (ex.length !== desired.length) return false;
  return desired.every((d, k) => {
    const e = ex[k]!.p;
    return isLink(d) ? lc(e.id) === lc(d.id) : !e.reusable && normPolicies([{ ...e, precedence: 1 }]) === normPolicies([{ ...d, precedence: 1 }]);
  });
}

export function sameWebApp(existing: AccessApp, body: WebAppBody, destination: string): boolean {
  return (
    existing.name === body.name &&
    !body.destinations &&
    // Destinations, not the raw domain: the API may drop a trailing slash.
    appDestinations(existing).join() === destination &&
    (body.allow_authenticate_via_warp === undefined || existing.allow_authenticate_via_warp === body.allow_authenticate_via_warp) &&
    (body.options_preflight_bypass === undefined || (existing.options_preflight_bypass ?? false) === body.options_preflight_bypass) &&
    (body.service_auth_401_redirect === undefined || (existing.service_auth_401_redirect ?? false) === body.service_auth_401_redirect) &&
    samePolicies(existing.policies, body.policies)
  );
}

export function normCriteria(c: unknown[] | undefined): string {
  return JSON.stringify(
    (c ?? []).map((x) => {
      const o = x as { port?: unknown; protocol?: unknown; include?: { tags?: Record<string, string[]> }; target_attributes?: unknown; exclude?: unknown; require?: unknown };
      const tags = o.include?.tags ?? {};
      const sortedTags = Object.fromEntries(
        Object.keys(tags)
          .sort()
          .map((k) => [k, [...tags[k]!].sort()]),
      );
      return { port: o.port, protocol: o.protocol, tags: sortedTags, attrs: o.target_attributes ?? null, ex: o.exclude ?? null, rq: o.require ?? null };
    }),
  );
}

/** Carry existing app-scoped policy ids (matched by name) so an update edits rather than duplicates them. */
export function withPolicyIds(desired: AccessPolicy[], existing: AccessPolicy[] | undefined): AccessPolicy[] {
  const byName = new Map((existing ?? []).filter((p) => p.id).map((p) => [p.name, p.id!]));
  return desired.map((p) => (byName.has(p.name) ? { ...p, id: byName.get(p.name) } : p));
}
