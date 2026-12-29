// Offline checks of the Worker files' hostnames and access patterns. Their who-lists (owners,
// access) are checked with the droplets' in index.ts.

import { RESERVED_PREFIXES } from "../core/constants.js";
import type { Diagnostic } from "../core/diagnostics.js";
import type { DropletEntry, InfraConfig } from "../core/model.js";
import { zoneOf } from "../core/naming.js";
import { dottedPath } from "../core/schema.js";
import { MONITORING_WORKER } from "../monitoring/resolve.js";
import { bestPattern } from "../workers/desired.js";
import { dropletClaims, monitoringClaim } from "./claims.js";

/** Claimed name -> where. A droplet's own name is set last, so it is the claim reported. */
function claimedBy(droplets: readonly DropletEntry[]): Map<string, string> {
  const all = [...dropletClaims(droplets)];
  const namesLast = [...all.filter((c) => c.what !== "droplet name"), ...all.filter((c) => c.what === "droplet name")];
  return new Map(namesLast.map((c) => [c.host, `${c.entry.source} (${c.path})`]));
}

export function checkWorkers(config: InfraConfig): Diagnostic[] {
  const out: Diagnostic[] = [];
  const zones = config.account.cloudflare.zones;
  const claims = claimedBy(config.droplets);
  /** Every name some file claims, for the ones previews would be served on. */
  const names = [...claims.keys(), ...config.workers.flatMap((w) => w.file.hostnames)];
  // Workers are sorted by name, so a hostname in two files is reported on the later name.
  for (const e of config.workers) {
    const patterns = e.file.access.map((b) => b.pattern);
    const used = new Set<string>();
    const err = (code: string, segs: Array<string | number>, message: string) =>
      out.push({ level: "error", code, file: e.source, path: dottedPath(segs), message });

    if (e.file.name === MONITORING_WORKER) {
      err("worker-reserved", ["name"], `${MONITORING_WORKER} is the monitoring Worker: monitoring manages it, its hostname and its versions, so it has no Worker file; remove this one`);
    }
    e.file.hostnames.forEach((host, i) => {
      const at = ["hostnames", i];
      if (!zoneOf(host, zones)) {
        err("not-in-zone", at, `${host} is not in an account zone (zones: ${zones.join(", ")}); use a name in one of them`);
      }
      if (RESERVED_PREFIXES.some((p) => host.startsWith(p))) {
        err("reserved-name", at, `${host}: names starting with ${RESERVED_PREFIXES.join(" or ")} are generated for droplets; use another name`);
      }
      const reserved = monitoringClaim(config.account, host);
      if (reserved) err("hostname-claimed", at, reserved);
      const other = claims.get(host);
      if (other) err("hostname-claimed", at, `${host} is already claimed by ${other}; a name can be served by one thing only, so remove it from one`);
      else claims.set(host, `${e.source} (${dottedPath(at)})`);

      const best = bestPattern(patterns, host);
      if (best !== undefined) used.add(best);
      else err("worker-hostname-no-access", at, `no access pattern matches ${host}: add one for it (the name, *.<suffix> or "*")`);
    });

    if (e.file.previews && !config.account.cloudflare.protect_worker_previews) {
      err("worker-previews-no-login", ["previews"], "previews needs cloudflare.protect_worker_previews: true in account.yaml: without the staff login on every preview, anyone could open them");
    }
    e.file.previews?.forEach((host, i) => {
      if (!e.file.hostnames.includes(host)) err("worker-previews-unlisted", ["previews", i], `${host} is not one of this file's hostnames; list it there too, or take it out of previews`);
      const taken = names.filter((n) => n.endsWith(`.${host}`) && !n.slice(0, -host.length - 1).includes("."));
      if (taken.length) err("worker-previews-clash", ["previews", i], `previews of ${host} are served one label under it, where ${taken.join(", ")} is claimed too; rename that, or take ${host} out of previews`);
    });

    for (const p of patterns) {
      if (!used.has(p)) {
        err("worker-pattern-unused", ["access", p], `access "${p}" applies to no hostname (only the most specific matching pattern does); remove it, or list a hostname it should cover`);
      }
    }
  }
  return out;
}
