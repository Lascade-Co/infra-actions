// Pure: the names a hostname only implies (the other of www and bare). Such a name may have been
// something else's long before the site moved here: another host, a hand-made record. So one that is
// not free (a proxied placeholder record, to an address that never answers, doesn't count) is left out of the plan, as if no file had asked for it. That never holds the
// Worker and never fails a run; drift mentions it.

import { appDestinations, lc } from "../cloudflare/bodies.js";
import type { DesiredState } from "../core/desired.js";
import type { Diagnostic } from "../core/diagnostics.js";
import { servesHost } from "./hosts.js";
import { isOwnLogin } from "./logins.js";
import { fileHosts } from "./names.js";
import { answersElsewhere, onlyPlaceholder, recordsBehind, type WorkersObserved } from "./observe.js";

/** This change takes the hostname from Worker `from`: its base file listed it, its head file (if any) doesn't, and neither is frozen. */
export function givesUp(desired: DesiredState, from: string, hostname: string): boolean {
  const before = desired.baseWorkers?.find((w) => w.file.name === from)?.file;
  const now = desired.workers.find((w) => w.name === from);
  return (
    !!before && !before.frozen && !now?.frozen &&
    fileHosts(before, desired.account.cloudflare.zones).some((h) => lc(h.hostname) === hostname) &&
    !now?.hosts.some((h) => lc(h.hostname) === hostname)
  );
}

/** What has the implied name instead of Worker `worker`; undefined when it is attached there already, or free. */
function holder(desired: DesiredState, observed: WorkersObserved, worker: string, host: string): string | undefined {
  const app = observed.apps.find((a) => !isOwnLogin(a) && appDestinations(a).some((d) => servesHost(d, host)));
  if (app) return `Access app "${app.name ?? app.id}" covers it`;
  const domain = observed.domains.find((d) => lc(d.hostname) === host);
  if (domain?.service === worker) return domain.enabled ? undefined : "its custom domain is switched off";
  if (domain && !givesUp(desired, domain.service, host)) return `Worker ${domain.service} has it`;
  if (domain?.previews_enabled) return `it serves previews of Worker ${domain.service}`;
  const route = observed.workers.flatMap((w) => w.routes).find((r) => servesHost(r, host));
  if (route) return `the Worker route ${route} serves it`;
  if (domain) return undefined;
  // A wildcard counts as well: attaching the name would take its traffic.
  const behind = recordsBehind(observed.records, host);
  if (!behind) throw new Error(`the DNS records of ${host} were not read; refusing to plan`);
  if (behind.name === host && onlyPlaceholder(behind.records)) return undefined;
  const record = behind.records.find(answersElsewhere);
  return record && `DNS record ${record.type} ${behind.name} -> ${record.content} answers there`;
}

/** The desired state without the implied names something else has, and a note for each. */
export function withoutTakenSiblings(desired: DesiredState, observed: WorkersObserved): { desired: DesiredState; /** Why, by name. */ left: ReadonlyMap<string, string>; notes: Diagnostic[] } {
  const live = new Set(observed.workers.map((w) => w.name));
  const left = new Map<string, string>();
  const notes: Diagnostic[] = [];
  for (const w of desired.workers) {
    for (const h of w.hosts) {
      const host = lc(h.hostname);
      const why = h.implied && live.has(w.name) ? holder(desired, observed, w.name, host) : undefined;
      if (!why) continue;
      left.set(host, why);
      notes.push({ level: "info", code: "worker-sibling-elsewhere", file: w.source, path: h.path, message: `${host} is left alone: ${why}. Worker ${w.name} serves only the names it has` });
    }
  }
  if (!left.size) return { desired, left, notes };
  const workers = desired.workers.map((w) => ({ ...w, hosts: w.hosts.filter((h) => !(h.implied && left.has(lc(h.hostname)))) }));
  return { desired: { ...desired, workers }, left, notes };
}
