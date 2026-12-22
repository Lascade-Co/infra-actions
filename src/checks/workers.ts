// Offline checks of the Worker files' hostnames and access patterns. Their who-lists (owners,
// access) are checked with the droplets' in index.ts.

import { RESERVED_PREFIXES } from "../core/constants.js";
import type { Diagnostic } from "../core/diagnostics.js";
import type { DropletEntry, InfraConfig } from "../core/model.js";
import { zoneOf } from "../core/naming.js";
import { dottedPath } from "../core/schema.js";
import { bestPattern } from "../workers/desired.js";

/** Every name the droplet files claim (droplet names, site hostnames, tunnel routes) -> where. */
function dropletClaims(droplets: readonly DropletEntry[]): Map<string, string> {
  const claims = new Map<string, string>();
  for (const e of droplets) {
    const claim = (host: string, path: string) => claims.set(host, `${e.source} (${path})`);
    e.file.web?.hostnames?.forEach((h, i) => claim(h, `web.hostnames[${i}]`));
    e.file.allow.tunnel.forEach((t, i) => {
      if (t.route !== undefined) claim(t.route, `allow.tunnel[${i}].route`);
    });
  }
  // Last, so that a droplet's own name is the claim that is reported.
  for (const e of droplets) claims.set(e.file.name, `${e.source} (name)`);
  return claims;
}

export function checkWorkers(config: InfraConfig): Diagnostic[] {
  const out: Diagnostic[] = [];
  const zones = config.account.cloudflare.zones;
  const claims = dropletClaims(config.droplets);
  // Workers are sorted by name, so a hostname in two files is reported on the later name.
  for (const e of config.workers) {
    const patterns = e.file.access.map((b) => b.pattern);
    const used = new Set<string>();
    const err = (code: string, segs: Array<string | number>, message: string) =>
      out.push({ level: "error", code, file: e.source, path: dottedPath(segs), message });

    e.file.hostnames.forEach((host, i) => {
      const at = ["hostnames", i];
      if (!zoneOf(host, zones)) {
        err("not-in-zone", at, `${host} is not in an account zone (zones: ${zones.join(", ")}); use a name in one of them`);
      }
      if (RESERVED_PREFIXES.some((p) => host.startsWith(p))) {
        err("reserved-name", at, `${host}: names starting with ${RESERVED_PREFIXES.join(" or ")} are generated for droplets; use another name`);
      }
      const other = claims.get(host);
      if (other) err("hostname-claimed", at, `${host} is already claimed by ${other}; a name can be served by one thing only, so remove it from one`);
      else claims.set(host, `${e.source} (${dottedPath(at)})`);

      const best = bestPattern(patterns, host);
      if (best !== undefined) used.add(best);
      else err("worker-hostname-no-access", at, `no access pattern matches ${host}: add one for it (the name, *.<suffix> or "*")`);
    });

    for (const p of patterns) {
      if (!used.has(p)) {
        err("worker-pattern-unused", ["access", p], `access "${p}" applies to no hostname (only the most specific matching pattern does); remove it, or list a hostname it should cover`);
      }
    }
  }
  return out;
}
