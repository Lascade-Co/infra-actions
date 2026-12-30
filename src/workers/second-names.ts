// Pure: the second names (the other of www and bare) that a site gives up. Before the site took such a name, a rule of the zone may have answered on it, and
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
  /** Not given up by this change, but maybe by an earlier one that couldn't write the record: told, never written. */
  earlier?: true;
}

/** The body of the record; the tool's own placeholder is replaced like any other when a site takes the name again. */
export const placeholderBody = (host: string) => ({ type: "AAAA", name: host, content: "100::", proxied: true, ttl: 1, comment: "infra-sync: placeholder, so that the zone's rules work on this name" });

/**
 * `live`: the names of the Workers that exist. Only the base proves that a site gives a name up. A staging Worker beside a
 * file without `hostname` is a hint that it once did, no more: anyone can have made that Worker.
 */
export function givenUpSecondNames(desired: DesiredState, live: ReadonlySet<string>): SecondName[] {
  const { zones } = desired.account.cloudflare;
  const taken = new Set([
    ...desired.workers.flatMap((w) => w.hosts.map((h) => lc(h.hostname))),
    ...[...dropletClaims(desired.droplets.map((d) => ({ file: d.spec, source: d.source })))].map((c) => c.host),
    ...(desired.account.monitoring?.worker ? [desired.account.monitoring.worker.hostname] : []),
  ]);
  const out = new Map<string, SecondName>();
  const add = (host: string | undefined, worker: string, earlier?: true) => {
    const zone = host && zoneOf(host, zones);
    if (zone && !taken.has(host) && !out.has(host)) out.set(host, { host, zone, worker, ...(earlier ? { earlier } : {}) });
  };
  for (const { file } of desired.baseWorkers ?? []) {
    const hosts = file.frozen ? [] : fileHosts(file, zones);
    // The site stays when its Worker's file still has an address, or another file has this one.
    const stays = desired.workers.some((w) => (w.name === file.name && w.hosts.length > 0) || w.hosts.some((h) => h.hostname === file.hostname));
    if (stays) add(hosts.find((h) => h.implied)?.hostname, file.name);
  }
  for (const w of desired.workers) {
    const main = w.hosts.find((h) => h.role === "main");
    if (!w.staging && main && live.has(stagingWorkerName(w.name))) add(siblingName(main.hostname, main.zone), w.name, true);
  }
  return [...out.values()];
}
