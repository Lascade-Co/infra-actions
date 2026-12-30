// Pure: how a login behaves on a zone, from account.yaml. Shared by the droplets' sites (plan.ts) and
// the Workers' names (workers/logins.ts), so that both answer the same way.
//
//   cloudflare.warp_zones   people reach the logins of these zones over WARP: the address goes on the WARP
//                           include list (login-warp.ts), and a browser's CORS preflight gets past the login
//   cloudflare.login_zones  zones that keep the login page. On any other, a list whose only people are staff
//                           lets in a device on our WARP instead, and answers anyone else 401. Those zones
//                           are over WARP too: without that, our own devices would be refused.
//
// Without these keys nothing changes: no address is added and no setting of an app is compared.

import type { DesiredAccess, DesiredState } from "../core/desired.js";
import type { Diagnostic } from "../core/diagnostics.js";
import type { AccountConfig } from "../core/model.js";
import { zoneOf } from "../core/naming.js";
import { servesHost } from "../workers/hosts.js";
import { appDestinations } from "./bodies.js";
import type { RunMode } from "../core/plan.js";
import type { AccessApp, AccessPolicy, DeviceSettings } from "./types.js";

/** What webAccessAppBody needs to know beyond the who-list. Undefined: not the tool's to say, so an app keeps what it has. */
export interface LoginForm {
  /** options_preflight_bypass. */
  preflight?: boolean;
  /** false: staff get in by their device, without a login page. Needs `posture`. */
  page?: boolean;
  /** The id of the posture check that says a device is on our WARP. */
  posture?: string;
}

/** The rules of an address, and whether its file insists on the login page (web.login). */
export interface LoginSite {
  access: readonly DesiredAccess[];
  login?: boolean;
}

/** account.yaml says how logins behave per zone. Emptying warp_zones takes its settings back; removing the key only stops looking. */
export const hasLoginZones = (account: AccountConfig): boolean => account.cloudflare.warp_zones !== undefined || account.cloudflare.login_zones !== undefined;

export const keepsLoginPage = (account: AccountConfig, zone: string): boolean => account.cloudflare.login_zones?.includes(zone) ?? true;

const overWarp = (account: AccountConfig, zone: string): boolean => !!account.cloudflare.warp_zones?.includes(zone) || !keepsLoginPage(account, zone);

/** A person named one by one, or by a group: their login needs to know who they are. */
export const namesPeople = (rule: DesiredAccess): boolean => rule.who.some((w) => w.kind === "group" || w.kind === "email");

/** Staff get in by their device on this rule, with no login page. */
export const withoutPage = (account: AccountConfig, zone: string, site: LoginSite, rule: DesiredAccess): boolean =>
  rule.needsLogin && !namesPeople(rule) && !site.login && !keepsLoginPage(account, zone);

/** People reach this address over WARP: its zone says so, and there is a login on the whole of it, or one without a page. */
export function warpAddress(account: AccountConfig, zone: string, site: LoginSite): boolean {
  return overWarp(account, zone) && site.access.some((a) => (a.norm === "" && !a.everyone) || withoutPage(account, zone, site, a));
}

/** The form of one rule's app. */
export function loginForm(account: AccountConfig, zone: string, site: LoginSite, rule: DesiredAccess): LoginForm {
  if (!hasLoginZones(account)) return {};
  const page = !withoutPage(account, zone, site, rule);
  const root = site.access.some((a) => a.norm === "" && !a.everyone);
  return { preflight: rule.needsLogin && overWarp(account, zone) && (root || !page), page };
}

/** Every place of these, host or host/path, whose files ask for a login without a page. */
export const pagelessPlaces = (account: AccountConfig, sites: Iterable<{ hostname: string } & LoginSite>): Set<string> =>
  new Set([...sites].flatMap((s) => {
    const host = s.hostname.toLowerCase(), zone = zoneOf(host, account.cloudflare.zones);
    return zone ? s.access.filter((a) => withoutPage(account, zone, s, a)).map((a) => host + a.norm) : [];
  }));

/** Some address of these has a login without a page, so the posture check is needed. */
export const needsPosture = (account: AccountConfig, sites: Iterable<{ hostname: string } & LoginSite>): boolean => pagelessPlaces(account, sites).size > 0;

export const dropletSites = (desired: Pick<DesiredState, "droplets">) => desired.droplets.flatMap((d) => (d.web ? d.web.hostnames.map((hostname) => ({ hostname, access: d.web!.access, login: !!d.web!.login })) : []));
export const workerSites = (desired: Pick<DesiredState, "workers">) => desired.workers.flatMap((w) => w.hosts);

/**
 * Why "a device on our WARP" can't stand for staff: who may enrol a device is a policy of its own (the Access app of type
 * "warp"), and everyone it lets in would count. `known`: it was read, and lets in more than staff.
 */
export function enrolmentProblem(account: AccountConfig, apps: readonly AccessApp[]): { why: string; known: boolean } | undefined {
  const enrolment = apps.filter((a) => a.type === "warp");
  const policies = enrolment.length === 1 ? (enrolment[0]!.policies ?? []) : [];
  if (!policies.length) return { why: "who may enrol a device in WARP can't be read", known: false };
  const domain = account.email_domain.toLowerCase();
  const staffRule = (r: object): boolean => {
    const { email_domain, email } = r as { email_domain?: { domain?: string }; email?: { email?: string } };
    return Object.keys(r).length === 1 && (email_domain?.domain?.toLowerCase() === domain || !!email?.email?.toLowerCase().endsWith(`@${domain}`));
  };
  const onlyStaff = (p: AccessPolicy): boolean =>
    p.id?.toLowerCase() === account.cloudflare.staff_policy_id.toLowerCase() || (p.decision === "allow" && !!p.include?.length && p.include.every(staffRule));
  const wide = policies.filter((p) => p.decision !== "deny" && !onlyStaff(p));
  return wide.length ? { why: `the WARP enrolment lets in more than staff (policy ${wide.map((p) => `"${p.name ?? p.id}"`).join(", ")})`, known: true } : undefined;
}

/**
 * The posture check to use for a login without a page, or why there can be none now. `pages`: a device can't stand for staff,
 * so every login has its page, also one that went without; otherwise those logins are left as they are. The enrolment is an
 * error only for the pull request that would take a page away: later, an error would block every other change.
 */
export function staffDevices(desired: DesiredState, sites: Iterable<{ hostname: string } & LoginSite>, apps: readonly AccessApp[], devices: DeviceSettings | undefined, mode: RunMode): { posture: string } | { problem: Pick<Diagnostic, "level" | "code" | "message">; pages?: true } {
  const { account, basePageless } = desired;
  const problem = enrolmentProblem(account, apps);
  if (problem) {
    const level = mode === "check" && [...pagelessPlaces(account, sites)].some((p) => !basePageless?.has(p)) ? "error" : "warning";
    const now = problem.known ? "every login of the other zones keeps its page or gets it back until then" : "those logins are left as they are until then";
    return { problem: { level, code: "web-login-enrolment", message: `${problem.why}, so a device on WARP can't stand for staff, and no login may go without its page: ${now}. Correct the enrolment policy, or list every zone in cloudflare.login_zones` }, ...(problem.known ? { pages: true as const } : {}) };
  }
  const unread = [devices?.posture ?? { error: "the posture checks were not read" }, devices?.include ?? { error: "the WARP include list was not read" }].flatMap((x) => ("error" in x ? [x.error] : []));
  if (unread.length) return { problem: { level: "warning", code: "web-login-held", message: `the device settings can't be read (${unread.join("; ")})` } };
  const checks = (devices!.posture as Array<{ id: string; type: string }>).filter((p) => p.type === "gateway");
  if (checks.length !== 1) return { problem: { level: "warning", code: "web-login-held", message: `a login without a page needs exactly one device posture check of type gateway, and Cloudflare has ${checks.length}` } };
  return { posture: checks[0]!.id };
}

/** The app lets in a device on our WARP somewhere on this host, so the host has to stay on the WARP list. */
export const asksForDevice = (a: AccessApp, host: string): boolean =>
  !!a.policies?.some((p) => [...(p.include ?? []), ...(p.require ?? [])].some((r) => "device_posture" in (r as object))) &&
  appDestinations(a).some((d) => servesHost(d, host));

/** People signed in on this app until now, and won't any more. */
export const losesPage = (existing: AccessApp | undefined, body: { service_auth_401_redirect?: boolean }): boolean =>
  !!body.service_auth_401_redirect && !!existing?.policies?.some((p) => p.decision === "allow");

export const PAGE_GONE = "has no login page any more: staff get in with a device on our WARP, everyone else the list doesn't name gets a 401, and the site is no longer told who the person is";
