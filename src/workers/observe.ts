// Reads the Workers side of the account. Read-only, with CF_API_TOKEN.

import { appDomains, isOwnedWorkerApp, lc } from "../cloudflare/bodies.js";
import { cloudflareClient } from "../cloudflare/index.js";
import type { AccessApp, DnsRecord, ReadError, Zone } from "../cloudflare/types.js";
import type { DesiredState } from "../core/desired.js";
import { zoneOf } from "../core/naming.js";
import type { RunContext } from "../core/plan.js";
import { WorkersClient } from "./client.js";

export interface LiveWorker {
  id: string;
  name: string;
  /** The workers.dev hostname, whether or not it is on. Absent when Cloudflare doesn't say. */
  devHost?: string;
  devOn: boolean;
  previewsOn: boolean;
  /** Route patterns. */
  routes: string[];
}

/** A custom domain. */
export interface WorkerDomain {
  id: string;
  hostname: string;
  zone_id: string;
  /** The Worker's name. */
  service: string;
  enabled: boolean;
  previews_enabled: boolean;
}

export interface WorkersObserved {
  zones: Zone[];
  workers: LiveWorker[];
  domains: WorkerDomain[];
  apps: AccessApp[];
  /**
   * By hostname: the records of each hostname with no custom domain that a file wants or a login of
   * the tool's is on. One in no zone of the account, and a workers.dev name, is left out.
   */
  records: Record<string, DnsRecord[]>;
  /** Pages project names; drift only. */
  pages?: string[] | ReadError;
}

/** Record types that send a name's traffic somewhere; MX, TXT and the rest live beside a custom domain. */
const ADDRESS_TYPES = new Set(["A", "AAAA", "CNAME"]);

/** The record sends its name's traffic to something other than a Worker's custom domain. */
export const answersElsewhere = (r: DnsRecord): boolean => ADDRESS_TYPES.has(r.type.toUpperCase()) && !r.meta?.origin_worker_id;

/** There is a Worker file in the head or the base, or the previews login is on. */
export function workersInUse(desired: DesiredState): boolean {
  return desired.workers.length > 0 || !!desired.baseWorkers?.length || desired.account.cloudflare.protect_worker_previews;
}

/**
 * Makes no request unless workersInUse. A failed read throws, because planning from a partial
 * picture could remove a login; only the Pages projects (reported in drift, nothing is planned from
 * them) are kept as { error }.
 */
export async function observeWorkers(ctx: RunContext, desired: DesiredState): Promise<WorkersObserved> {
  if (!workersInUse(desired)) return { zones: [], workers: [], domains: [], apps: [], records: {} };
  const cf = cloudflareClient(ctx);
  const api = new WorkersClient(cf, ctx.account.cloudflare.account_id);
  const readPages = async (): Promise<string[] | ReadError> => {
    try {
      return (await api.listPagesProjects()).map((p) => p.name);
    } catch (e) {
      return { error: ctx.secrets.redact(e instanceof Error ? e.message : String(e)) };
    }
  };
  const [zones, workers, scripts, domains, apps, pages] = await Promise.all([
    cf.listZones(true),
    api.listWorkers(),
    api.listScripts(),
    api.listDomains(),
    cf.listAccessApps(true),
    ctx.mode === "drift" ? readPages() : undefined,
  ]);
  if (!zones.length) throw new Error("Cloudflare returned zero zones; refusing to plan");

  const routes = new Map(scripts.map((s) => [s.id, (s.routes ?? []).map((r) => r.pattern)]));
  const attached = new Set(domains.map((d) => lc(d.hostname)));
  const zoneNames = zones.map((z) => lc(z.name));
  // A login may be all that protects a name an admin pointed elsewhere, so what answers there is read too.
  const withLogin = apps.filter(isOwnedWorkerApp).flatMap(appDomains).flatMap((h): Array<[string, string]> => {
    const zone = h.includes("*") ? undefined : zoneOf(h, zoneNames);
    return zone ? [[h, zone]] : [];
  });
  const wanted = desired.workers.flatMap((w) => w.hosts).map((h): [string, string] => [h.hostname, h.zone]);
  const unattached = new Map([...withLogin, ...wanted].filter(([h]) => !attached.has(lc(h))));
  const records = await Promise.all(
    [...unattached].map(async ([hostname, zone]): Promise<[string, DnsRecord[]]> => {
      const z = zones.find((x) => lc(x.name) === zone);
      if (!z) throw new Error(`Cloudflare returned no zone ${zone}, so ${hostname} can't be checked; refusing to plan`);
      return [hostname, await api.listRecords(z.id, hostname)];
    }),
  );

  return {
    zones,
    workers: workers.map((w) => {
      const sub = w.subdomain;
      return {
        id: w.id,
        name: w.name,
        ...(sub?.url ? { devHost: new URL(sub.url).host } : {}),
        devOn: sub?.enabled ?? false,
        previewsOn: sub?.previews_enabled ?? false,
        routes: routes.get(w.name) ?? [],
      };
    }),
    domains,
    apps,
    records: Object.fromEntries(records),
    ...(pages ? { pages } : {}),
  };
}
