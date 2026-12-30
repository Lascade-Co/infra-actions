// Pure: the second names (the other of www and bare) that a site has just given up, or gave up in a run
// that couldn't finish. Before the site took such a name, a rule of the zone may have answered on it, and
// a rule needs a proxied record. The attach replaced that record, and a detach leaves none. So a name
// that is given up while its site stays gets a placeholder: a proxied record to an address that never answers.

import { dropletClaims } from "../checks/claims.js";
import { lc } from "../cloudflare/bodies.js";
import type { DesiredState } from "../core/desired.js";
import { zoneOf } from "../core/naming.js";
import { fileHosts, siblingName, stagingWorkerName } from "./names.js";

export interface SecondName {
  host: string;
  zone: string;
  worker: string;
}

/** The body of the record; the tool's own placeholder is replaced like any other when a site takes the name again. */
export const placeholderBody = (host: string) => ({ type: "AAAA", name: host, content: "100::", proxied: true, ttl: 1, comment: "infra-sync: placeholder, so that the zone's rules work on this name" });

/**
 * `live`: the names of the Workers that exist. The base tells what this change gives up. A later run has no such base, so
 * there the site's staging Worker tells: the tool made it while the file had `hostname`, and never deletes it.
 */
export function givenUpSecondNames(desired: DesiredState, live: ReadonlySet<string>): SecondName[] {
  const { zones } = desired.account.cloudflare;
  const taken = new Set([
    ...desired.workers.flatMap((w) => w.hosts.map((h) => lc(h.hostname))),
    ...[...dropletClaims(desired.droplets.map((d) => ({ file: d.spec, source: d.source })))].map((c) => c.host),
    ...(desired.account.monitoring?.worker ? [desired.account.monitoring.worker.hostname] : []),
  ]);
  const out = new Map<string, SecondName>();
  const add = (host: string | undefined, worker: string) => {
    const zone = host && zoneOf(host, zones);
    if (zone && !taken.has(host)) out.set(host, { host, zone, worker });
  };
  for (const { file } of desired.baseWorkers ?? []) {
    const hosts = file.frozen ? [] : fileHosts(file, zones);
    // The site stays when its Worker's file still has an address, or another file has this one.
    const stays = desired.workers.some((w) => (w.name === file.name && w.hosts.length > 0) || w.hosts.some((h) => h.hostname === file.hostname));
    if (stays) add(hosts.find((h) => h.implied)?.hostname, file.name);
  }
  for (const w of desired.workers) {
    const main = w.hosts.find((h) => h.role === "main");
    if (!w.staging && main && live.has(stagingWorkerName(w.name))) add(siblingName(main.hostname, main.zone), w.name);
  }
  return [...out.values()];
}
