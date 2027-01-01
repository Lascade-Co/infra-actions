// Pure: what a Worker file asks for: the matching of access's host patterns, each hostname's
// rules and who they let in. The UI runs this in the browser too, so it imports nothing Node-only.
// core/desired.ts imports this module, so only types come back from there (no runtime cycle).

import type { ResolvedWho } from "../cloudflare/bodies.js";
import type { DesiredAccess, DesiredState } from "../core/desired.js";
import type { InfraConfig } from "../core/model.js";
import { peopleSetId, zoneOf } from "../core/naming.js";
import { desiredAccess, parseWhoList, resolvePeople } from "../core/values.js";
import { dropletCallerAddresses, resolvedWho, whoProblem, workerCallers } from "../core/who.js";
import type { EffectiveNode } from "../monitoring/resolve.js";
import { workerService } from "../monitoring/worker-contract.js";
import { hostsIn, type HostRole, stagingHost, stagingWorkerName } from "./names.js";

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
  role: HostRole;
  /** Its file doesn't list it, only its hostname implies it: left alone when anything else has it. */
  implied?: true;
  /** Where its file names it, for messages: hostname, proxies[0], hostnames[1]. */
  path: string;
  /** The rules of the one access block that applies to the hostname, in file order. */
  access: DesiredAccess[];
  /** Its custom domain may also serve the Worker's previews. */
  previews?: true;
}

/** A site's staging: a Worker of its own, on staging.<domain>, with a pull request each one label under it. */
export interface DesiredStaging {
  worker: string;
  host: string;
  zone: string;
  /** Names in cloudflare.service_tokens. */
  tokens: string[];
  publicPaths: string[];
}

export interface DesiredWorker {
  name: string;
  /** workers/<name>.yaml */
  source: string;
  frozen: boolean;
  /** The login on the main address is also a sign-in for Claude (claude-connector.ts). */
  connector?: true;
  /** In file order. A hostname outside every zone or without a pattern is left out (src/checks reports it). */
  hosts: DesiredWorkerHost[];
  /** Only for a file with `hostname`, in an account zone. */
  staging?: DesiredStaging;
  /** Opt-in service settings: the Worker is its service's only node. */
  monitoring?: EffectiveNode;
  /** The people owners: names, as for a droplet (DesiredDroplet.ownerEmails). */
  ownerEmails: string[];
  /** The owner set's id; undefined when it is empty. */
  ownerSetId?: string;
}

/** `monitored`: the resolved services of the Workers that opt in (resolveMonitoring), by service name. */
export function desiredWorkers(config: InfraConfig, monitored?: ReadonlyMap<string, EffectiveNode>): DesiredWorker[] {
  return config.workers.map(({ file, source }) => {
    const patterns = file.access.map((b) => b.pattern);
    const hosts = hostsIn(config, file).flatMap(({ hostname, role, implied, path }) => {
      const zone = zoneOf(hostname, config.account.cloudflare.zones);
      // An implied name has the main address's rules unless a pattern is exactly that name: a wider pattern
      // meant for the proxies must not open what the main address keeps closed.
      const best = implied && !patterns.includes(hostname) ? bestPattern(patterns, file.hostname!) : bestPattern(patterns, hostname);
      const block = file.access.find((b) => b.pattern === best);
      if (!zone || !block) return [];
      return [{ hostname, zone, role, path, ...(implied ? { implied } : {}), access: desiredAccess(block.rules), ...(file.previews?.includes(hostname) ? { previews: true as const } : {}) }];
    });
    const zone = file.hostname === undefined ? undefined : zoneOf(file.hostname, config.account.cloudflare.zones);
    const staging: DesiredStaging | undefined = zone
      ? { worker: stagingWorkerName(file.name), host: stagingHost(file.hostname!), zone, tokens: file.staging?.tokens ?? [], publicPaths: file.staging?.public_paths ?? [] }
      : undefined;
    const monitoring = monitored?.get(workerService(file.name));
    const ownerEmails = resolvePeople(config.account, parseWhoList(file.owners));
    return {
      name: file.name, source, frozen: file.frozen, ...(file.claude_connector ? { connector: true as const } : {}), hosts, ...(staging ? { staging } : {}), ...(monitoring ? { monitoring } : {}),
      ownerEmails, ...(ownerEmails.length ? { ownerSetId: peopleSetId(ownerEmails) } : {}),
    };
  });
}

/**
 * The Workers that are frozen: by their head file, or, for a Worker the head has no file for, by
 * its base file (so removing a frozen Worker's file changes nothing).
 */
export function frozenWorkerNames(head: InfraConfig, base: InfraConfig | undefined): Set<string> {
  const inHead = new Set(head.workers.map((w) => w.file.name));
  const removed = (base?.workers ?? []).filter((w) => !inHead.has(w.file.name));
  return new Set([...head.workers, ...removed].filter((w) => w.file.frozen).map((w) => w.file.name));
}

/**
 * Who a Worker's access rule lets in, as `resolve` in cloudflare/plan.ts does for a site, except
 * that a droplet caller with no address is a problem, not left out: a login is never built with a
 * caller silently missing. `pending`: a caller's droplet is about to be created.
 */
export function resolveWorkerWho(desired: DesiredState, a: DesiredAccess): { who: ResolvedWho; pending: boolean } | { problem: string } {
  const { account } = desired;
  const tokens = account.cloudflare.service_tokens;
  const unknown = whoProblem(account, tokens, a);
  if (unknown) return { problem: unknown };

  const ips: string[] = [];
  let pending = false;
  for (const w of a.who) {
    if (w.kind !== "droplet") continue;
    const dd = desired.droplets.find((d) => d.name === w.name);
    const found = dd ? dropletCallerAddresses(dd) : { why: "there is no droplet file with that name" };
    if ("why" in found) return { problem: `droplet caller ${w.name} has no public address (${found.why})` };
    pending ||= found.pending;
    ips.push(...found.ips);
  }

  const callers = workerCallers(desired.workerKeys, a);
  if ("unread" in callers) return { problem: `the key of a staging Worker in its list can't be read (${callers.unread})` };

  return { who: resolvedWho(account, tokens, a, ips, callers.tokenIds), pending };
}
