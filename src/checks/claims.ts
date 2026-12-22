// The names the droplet files claim. One list for both readers (index.ts, workers.ts), so that a new
// kind of claim can't be seen by one and missed by the other.

import type { AccountConfig, DropletEntry } from "../core/model.js";

export interface Claim {
  host: string;
  entry: DropletEntry;
  path: string;
  what: "droplet name" | "a site hostname" | "a tunnel route";
}

/** Per droplet, in file order: its own name, its extra site hostnames, its tunnel routes. */
export function* dropletClaims(droplets: readonly DropletEntry[]): Generator<Claim> {
  for (const entry of droplets) {
    const spec = entry.file;
    yield { host: spec.name, entry, path: "name", what: "droplet name" };
    for (const [i, host] of (spec.web?.hostnames ?? []).entries()) yield { host, entry, path: `web.hostnames[${i}]`, what: "a site hostname" };
    for (const [i, t] of spec.allow.tunnel.entries()) {
      if (t.route !== undefined) yield { host: t.route, entry, path: `allow.tunnel[${i}].route`, what: "a tunnel route" };
    }
  }
}

/** The error for a file that claims the monitoring Worker's endpoint; undefined for any other name. */
export function monitoringClaim(account: AccountConfig, host: string): string | undefined {
  return host === account.monitoring?.worker?.hostname
    ? `${host} is the monitoring Worker's (account.yaml monitoring.worker.hostname); nothing else can serve it, so use another name`
    : undefined;
}
