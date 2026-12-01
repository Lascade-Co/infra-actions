// Taken hostnames: a droplet name or web.hostnames entry that something the tool didn't create
// already holds in Cloudflare. The planner lists them for every droplet with a site and every droplet
// it is about to create (Plan.taken); planCloudflare makes the ones the PR introduces a
// `hostname-taken` error. Pure: no API call.

import {
  appDomains,
  isOwnedApp,
  isOwnedDns,
  isOwnedHealthApp,
  isOwnedInfraApp,
  isOwnedRouteApp,
  isOwnedWebApp,
  isReservedName,
  lc,
} from "./bodies.js";
import type { Drop } from "./plan.js";
import type { AccessApp, DnsRecord } from "./types.js";

export interface TakenHostname {
  /** Lowercase. */
  hostname: string;
  droplet: string;
  reasons: string[];
}

/** The droplet a record may point at: its public IPs, and its own name and web.hostnames. */
export interface DropletSelf {
  publicIps: readonly string[];
  ownHostnames: readonly string[];
}

/** Any app the tool creates: ssh-, infrastructure, healthcheck, site and allow.tunnel route apps. */
export const isToolApp = (a: AccessApp) =>
  isOwnedApp(a) || isOwnedInfraApp(a) || isOwnedHealthApp(a) || isOwnedWebApp(a) || isOwnedRouteApp(a);

/** Hostname -> name (or id) of an app covering it that `isMine` does not claim. The last app listed wins. */
export function foreignAppsByHost(apps: readonly AccessApp[], isMine: (a: AccessApp) => boolean): Map<string, string> {
  const out = new Map<string, string>();
  for (const a of apps) {
    if (isMine(a)) continue;
    for (const h of appDomains(a)) out.set(h, a.name ?? a.id);
  }
  return out;
}

/**
 * The record points at the droplet itself: an A/AAAA record to one of its public IPs, or a CNAME
 * (case and a trailing dot ignored) to its own name or one of its web.hostnames. Other types never do.
 */
export function pointsAtDroplet(r: DnsRecord, self: DropletSelf): boolean {
  const type = r.type.toUpperCase();
  const content = lc(r.content).trim();
  if (type === "A" || type === "AAAA") return self.publicIps.some((ip) => lc(ip) === content);
  if (type === "CNAME") {
    const target = content.replace(/\.$/, "");
    return self.ownHostnames.some((h) => lc(h) === target);
  }
  return false;
}

/**
 * Why `hostname` is taken, or [] when it isn't. `foreignApps`: hostname -> app name or id;
 * `foreignIngress`: hostname -> tunnel id; `records`: the zone's records named `hostname` (only
 * exact names count, so a wildcard never takes a name). The tool's own records, and records that
 * point at the droplet itself, don't count.
 */
export function takenReasons(
  hostname: string,
  foreignApps: ReadonlyMap<string, string>,
  foreignIngress: ReadonlyMap<string, string>,
  records: readonly DnsRecord[],
  self: DropletSelf,
): string[] {
  const h = lc(hostname);
  const reasons: string[] = [];
  const app = foreignApps.get(h);
  if (app !== undefined) reasons.push(`Access app "${app}" covers ${h}`);
  const tid = foreignIngress.get(h);
  if (tid !== undefined) reasons.push(`tunnel ${tid} has an ingress rule for ${h}`);
  for (const r of records) {
    if (lc(r.name) !== h || isOwnedDns(r) || pointsAtDroplet(r, self)) continue;
    reasons.push(`DNS record ${r.type} ${h} -> ${r.content}`);
  }
  return reasons;
}

/**
 * One entry per droplet name and web.hostnames entry with at least one reason, for every droplet
 * with a file that has a site or that the tool is about to create. An existing droplet without a
 * site is skipped: the tool writes nothing at its name, so adopting it must not fail. ssh-/vpc-
 * names are the tool's own and are left out. A droplet the tool is about to create has no "itself"
 * yet: every record not the tool's counts.
 */
export function takenHostnames(
  drops: readonly Drop[],
  recordsOf: (hostname: string) => readonly DnsRecord[],
  foreignApps: ReadonlyMap<string, string>,
  foreignIngress: ReadonlyMap<string, string>,
): TakenHostname[] {
  const out: TakenHostname[] = [];
  for (const d of drops) {
    if (!d.dd || (!d.dd.web && !d.pending)) continue;
    const names = [...new Set([d.name, ...(d.dd.web?.extraHostnames ?? [])].map(lc))].filter((h) => !isReservedName(h));
    const self: DropletSelf = d.pending ? { publicIps: [], ownHostnames: [] } : { publicIps: d.publicIps, ownHostnames: names };
    for (const h of names) {
      const reasons = takenReasons(h, foreignApps, foreignIngress, recordsOf(h), self);
      if (reasons.length) out.push({ hostname: h, droplet: d.name, reasons });
    }
  }
  return out;
}
