// Pure: the names a Worker's file stands for. Everything that needs a file's names reads them here,
// for the head and the base alike, so no reader has to know the old form (hostnames) from the new
// one (hostname and proxies). The UI runs this in the browser too.

import { dropletClaims } from "../checks/claims.js";
import type { InfraConfig, WorkerFile } from "../core/model.js";
import { zoneOf } from "../core/naming.js";

/** main: the site's address. sibling: the other of www and bare. proxy: another name, served as it is. */
export type HostRole = "main" | "sibling" | "proxy";

export interface FileHost {
  hostname: string;
  role: HostRole;
  /** Where the file says so, for messages: hostname, proxies[0], hostnames[1]. */
  path: string;
  /** The file doesn't list it, its hostname implies it. The tool leaves such a name alone when anything else has it. */
  implied?: true;
}

/** The site's domain: its address without a leading www. */
export const baseDomain = (hostname: string): string => hostname.replace(/^www\./, "");

/** www.<zone> for the bare zone name and the other way round; no deeper name has one. */
export function siblingName(hostname: string, zone: string): string | undefined {
  if (hostname === zone) return `www.${zone}`;
  return hostname === `www.${zone}` ? zone : undefined;
}

export const stagingHost = (hostname: string): string => `staging.${baseDomain(hostname)}`;
export const stagingWorkerName = (worker: string): string => `${worker}-staging`;

/** The staging address of a file; an old file, or one without an address, has none. */
export const stagingHostOf = (file: Pick<WorkerFile, "hostname">): string | undefined => file.hostname && stagingHost(file.hostname);

type Names = Pick<WorkerFile, "hostname" | "hostnames" | "proxies">;

/** The site's address; undefined for a Worker with none. */
export const mainHostname = (file: Names): string | undefined => file.hostname ?? file.hostnames[0];

/** The names of one file, in file order. An old file implies none: it stands for exactly what it lists. */
export function fileHosts(file: Names, zones: readonly string[]): FileHost[] {
  const main = mainHostname(file);
  if (main === undefined) return [];
  const zone = zoneOf(main, zones);
  const sibling = zone && siblingName(main, zone);
  if (file.hostname === undefined) {
    return file.hostnames.map((hostname, i) => ({ hostname, role: i === 0 ? "main" : hostname === sibling ? "sibling" : "proxy", path: `hostnames[${i}]` }));
  }
  return [
    { hostname: main, role: "main", path: "hostname" },
    ...(sibling ? [{ hostname: sibling, role: "sibling" as const, path: "hostname", implied: true as const }] : []),
    ...file.proxies.map((hostname, i) => ({ hostname, role: "proxy" as const, path: `proxies[${i}]` })),
  ];
}

/** As fileHosts, without an implied name that any file of the checkout claims: it is that file's. */
export function hostsIn(config: Pick<InfraConfig, "account" | "droplets" | "workers">, file: Names): FileHost[] {
  const { zones } = config.account.cloudflare;
  const hosts = fileHosts(file, zones);
  const implied = hosts.find((h) => h.implied)?.hostname;
  if (implied === undefined) return hosts;
  const claimed =
    implied === config.account.monitoring?.worker?.hostname ||
    [...dropletClaims(config.droplets)].some((c) => c.host === implied) ||
    config.workers.some((w) => fileHosts(w.file, zones).some((h) => !h.implied && h.hostname === implied));
  return claimed ? hosts.filter((h) => !h.implied) : hosts;
}
