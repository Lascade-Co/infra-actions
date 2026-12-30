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

/** Why a who-list can't be resolved: it names a service token or an IP group account.yaml doesn't list. */
export function whoProblem(account: AccountConfig, tokens: Readonly<Record<string, string>>, a: DesiredAccess): string | undefined {
  const names = (kind: "token" | "ip-group", known: Readonly<Record<string, unknown>>) =>
    [...new Set(a.who.flatMap((w) => (w.kind === kind && !(Object.hasOwn(known, w.name) && known[w.name]) ? [w.name] : [])))].join(", ");
  const token = names("token", tokens);
  const group = names("ip-group", account.ip_groups);
  const problems = [
    ...(token ? [`service token ${token} is not in account.cloudflare.service_tokens`] : []),
    ...(group ? [`IP group ${group} is not in account.ip_groups`] : []),
  ];
  return problems.length ? problems.join("; ") : undefined;
}

/** The key of one staging Worker that a who-list names. */
export interface WorkerKey {
  worker: string;
  /** Its service token, only while the Worker has the whole key. */
  tokenId?: string;
  /** The hosts whose lists name it. */
  hosts: string[];
  /** This plan makes its key: the logins that name it take the token right after (workers/waiting-logins.ts). */
  coming?: true;
  /** Why its key couldn't be read: a login that names it stays as it is. */
  unread?: string;
}

/** Stands for the token id of a key that is still to be made. Lowercase, as every token id is compared. */
export const comingToken = (worker: string): string => `(known once ${worker} has its key)`;
export const comingWorker = (tokenId: string): string | undefined => /^\(known once (\S+) has its key\)$/.exec(tokenId)?.[1];

/** The tokens of the staging Workers a who-list names. One whose key isn't complete is left out; `unread`: nothing can be said. */
export function workerCallers(keys: ReadonlyMap<string, WorkerKey> | undefined, a: DesiredAccess): { tokenIds: string[] } | { unread: string } {
  const found = a.who.flatMap((w) => (w.kind === "worker" ? [keys ? keys.get(w.name) : { unread: "not read" }] : []));
  const unread = found.find((k) => k?.unread !== undefined)?.unread;
  if (unread !== undefined) return { unread };
  return { tokenIds: found.flatMap((k) => (k && "tokenId" in k && k.tokenId ? [k.tokenId.toLowerCase()] : [])) };
}

/** A who-list resolved, with its droplet callers' addresses and its staging Workers' tokens. Its tokens and IP groups must all be known (above). */
export function resolvedWho(account: AccountConfig, tokens: Readonly<Record<string, string>>, a: DesiredAccess, callerIps: readonly string[], workerTokens: readonly string[] = []): ResolvedWho {
  const ranges = a.who.flatMap((w) => (w.kind === "ip" ? [w.cidr] : w.kind === "ip-group" ? account.ip_groups[w.name]! : []));
  return {
    everyone: a.everyone,
    staff: a.who.some((w) => w.kind === "staff"),
    emails: resolvePeople(account, a.who),
    ips: [...new Set([...ranges.map(canonicalCidr), ...callerIps])].sort(),
    tokenIds: [...new Set([...a.who.flatMap((w) => (w.kind === "token" ? [tokens[w.name]!.toLowerCase()] : [])), ...workerTokens])].sort(),
  };
}
