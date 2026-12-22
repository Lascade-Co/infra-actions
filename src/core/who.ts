// Who an access rule lets in, shared by the droplet planner (cloudflare/plan.ts) and the Workers
// (workers/desired.ts). It decides who skips a login, so both must read a who-list the same way;
// what to do about a droplet caller with no address is each caller's own. Pure; the UI loads it.

import type { ResolvedWho } from "../cloudflare/bodies.js";
import { KNOWN_AFTER_CREATE } from "./constants.js";
import type { DesiredAccess, DesiredDroplet } from "./desired.js";
import type { AccountConfig } from "./model.js";
import { canonicalCidr, resolvePeople } from "./values.js";

/** An address DigitalOcean reports, canonical; undefined when there is none or it doesn't parse. */
function reportedAddress(v: string | undefined): string | undefined {
  if (!v) return undefined;
  try {
    return canonicalCidr(v);
  } catch {
    return undefined;
  }
}

/**
 * The public addresses of a droplet caller (decision 39): IPv4 /32 and, when DigitalOcean reports
 * one, IPv6 /128; KNOWN_AFTER_CREATE, and `pending`, for a droplet about to be created. `why`: it
 * has no public address.
 */
export function dropletCallerAddresses(dd: DesiredDroplet): { ips: string[]; pending: boolean } | { why: string } {
  if (dd.status === "create") return { ips: [KNOWN_AFTER_CREATE], pending: true };
  const v4 = dd.status === "exists" ? reportedAddress(dd.observed?.publicIpv4) : undefined;
  if (!v4) {
    const why =
      dd.status === "missing" ? "its droplet does not exist" : dd.status === "conflict" ? "several droplets have that name" : "DigitalOcean reports no public IPv4 for it";
    return { why };
  }
  const v6 = reportedAddress(dd.observed?.publicIpv6);
  return { ips: v6 ? [v4, v6] : [v4], pending: false };
}

/** Why a who-list can't be resolved: it names a service token account.yaml doesn't list. */
export function unknownTokenProblem(tokens: Readonly<Record<string, string>>, a: DesiredAccess): string | undefined {
  const unknown = [...new Set(a.who.flatMap((w) => (w.kind === "token" && !(Object.hasOwn(tokens, w.name) && tokens[w.name]) ? [w.name] : [])))];
  return unknown.length ? `service token ${unknown.join(", ")} is not in account.cloudflare.service_tokens` : undefined;
}

/** A who-list resolved, with its droplet callers' addresses. Its tokens must all be known (above). */
export function resolvedWho(account: AccountConfig, tokens: Readonly<Record<string, string>>, a: DesiredAccess, callerIps: readonly string[]): ResolvedWho {
  return {
    everyone: a.everyone,
    staff: a.who.some((w) => w.kind === "staff"),
    emails: resolvePeople(account, a.who),
    ips: [...new Set([...a.who.flatMap((w) => (w.kind === "ip" ? [canonicalCidr(w.cidr)] : [])), ...callerIps])].sort(),
    tokenIds: [...new Set(a.who.flatMap((w) => (w.kind === "token" ? [tokens[w.name]!.toLowerCase()] : [])))].sort(),
  };
}
