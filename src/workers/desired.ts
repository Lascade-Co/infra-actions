// Pure: what a Worker file asks for: the matching of access's host patterns, each hostname's
// rules and who they let in. The UI runs this in the browser too, so it imports nothing Node-only.
// core/desired.ts imports this module, so only types come back from there (no runtime cycle).

import type { ResolvedWho } from "../cloudflare/bodies.js";
import { KNOWN_AFTER_CREATE } from "../core/constants.js";
import type { DesiredAccess, DesiredState } from "../core/desired.js";
import type { InfraConfig } from "../core/model.js";
import { zoneOf } from "../core/naming.js";
import { canonicalCidr, desiredAccess, resolvePeople } from "../core/values.js";

/** A pattern is "*" (every name), *.<suffix> (names under the suffix, not the suffix itself) or a hostname. */
export function patternMatches(pattern: string, hostname: string): boolean {
  if (pattern === "*") return true;
  return pattern.startsWith("*.") ? hostname.endsWith(pattern.slice(1)) : pattern === hostname;
}

/** The most specific of the patterns that match: the hostname itself, then the longest suffix, then "*". */
export function bestPattern(patterns: readonly string[], hostname: string): string | undefined {
  const matching = patterns.filter((p) => patternMatches(p, hostname));
  // The suffixes that match one name are nested, so the longest pattern is the narrowest.
  return matching.find((p) => p === hostname) ?? matching.sort((a, b) => b.length - a.length)[0];
}

export interface DesiredWorkerHost {
  hostname: string;
  zone: string;
  /** The rules of the one access block that applies to the hostname, in file order. */
  access: DesiredAccess[];
}

export interface DesiredWorker {
  name: string;
  /** workers/<name>.yaml */
  source: string;
  frozen: boolean;
  /** In file order. A hostname outside every zone or without a pattern is left out (src/checks reports it). */
  hosts: DesiredWorkerHost[];
}

export function desiredWorkers(config: InfraConfig): DesiredWorker[] {
  return config.workers.map(({ file, source }) => {
    const patterns = file.access.map((b) => b.pattern);
    const hosts = file.hostnames.flatMap((hostname) => {
      const zone = zoneOf(hostname, config.account.cloudflare.zones);
      const best = bestPattern(patterns, hostname);
      const block = file.access.find((b) => b.pattern === best);
      return zone && block ? [{ hostname, zone, access: desiredAccess(block.rules) }] : [];
    });
    return { name: file.name, source, frozen: file.frozen, hosts };
  });
}

/** An address as Cloudflare compares it; undefined when there is none or it doesn't parse. */
function address(v: string | undefined): string | undefined {
  if (!v) return undefined;
  try {
    return canonicalCidr(v);
  } catch {
    return undefined;
  }
}

/**
 * Who a Worker's access rule lets in, as `resolve` in cloudflare/plan.ts does for a site, except
 * that a droplet caller with no address is a problem, not left out: a login is never built with a
 * caller silently missing. `pending`: a caller's droplet is about to be created.
 */
export function resolveWorkerWho(desired: DesiredState, a: DesiredAccess): { who: ResolvedWho; pending: boolean } | { problem: string } {
  const { account } = desired;
  const tokens = account.cloudflare.service_tokens;
  const unknown = [...new Set(a.who.flatMap((w) => (w.kind === "token" && !Object.hasOwn(tokens, w.name) ? [w.name] : [])))];
  if (unknown.length) return { problem: `service token ${unknown.join(", ")} is not in account.cloudflare.service_tokens` };

  const ips: string[] = a.who.flatMap((w) => (w.kind === "ip" ? [canonicalCidr(w.cidr)] : []));
  let pending = false;
  for (const w of a.who) {
    if (w.kind !== "droplet") continue;
    const dd = desired.droplets.find((d) => d.name === w.name);
    if (dd?.status === "create") {
      pending = true;
      ips.push(KNOWN_AFTER_CREATE);
      continue;
    }
    const v4 = dd?.status === "exists" ? address(dd.observed?.publicIpv4) : undefined;
    if (!v4) {
      const why = !dd
        ? "there is no droplet file with that name"
        : dd.status === "missing"
          ? "its droplet does not exist"
          : dd.status === "conflict"
            ? "several droplets have that name"
            : "DigitalOcean reports no public IPv4 for it";
      return { problem: `droplet caller ${w.name} has no public address (${why})` };
    }
    ips.push(v4);
    const v6 = address(dd!.observed?.publicIpv6);
    if (v6) ips.push(v6);
  }

  return {
    who: {
      everyone: a.everyone,
      staff: a.who.some((w) => w.kind === "staff"),
      emails: resolvePeople(account, a.who),
      ips: [...new Set(ips)].sort(),
      tokenIds: [...new Set(a.who.flatMap((w) => (w.kind === "token" ? [tokens[w.name]!.toLowerCase()] : [])))].sort(),
    },
    pending,
  };
}
