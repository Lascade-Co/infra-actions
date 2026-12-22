// Reads the Workers side of the account. Read-only, with CF_API_TOKEN.

import { cloudflareClient } from "../cloudflare/index.js";
import type { AccessApp, DnsRecord, ReadError, Zone } from "../cloudflare/types.js";
import type { DesiredState } from "../core/desired.js";
import type { RunContext } from "../core/plan.js";
import { WorkersClient } from "./client.js";

export interface LiveWorker {
  id: string;
  name: string;
  /** The workers.dev hostname, whether or not it is on. */
  devHost: string;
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
  /** By hostname: the records of each wanted hostname that has no custom domain. */
  records: Record<string, DnsRecord[]>;
  /** Pages project names; drift only. */
  pages?: string[] | ReadError;
}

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
      return { error: e instanceof Error ? e.message : String(e) };
    }
  };
  const [zones, workers, scripts, domains, apps, pages] = await Promise.all([
    cf.listZones(),
    api.listWorkers(),
    api.listScripts(),
    api.listDomains(),
    cf.listAccessApps(),
    ctx.mode === "drift" ? readPages() : undefined,
  ]);

  const routes = new Map(scripts.map((s) => [s.id, (s.routes ?? []).map((r) => r.pattern)]));
  const attached = new Set(domains.map((d) => d.hostname));
  const unattached = new Map(desired.workers.flatMap((w) => w.hosts).filter((h) => !attached.has(h.hostname)).map((h) => [h.hostname, h.zone]));
  const records = await Promise.all(
    [...unattached].map(async ([hostname, zone]): Promise<[string, DnsRecord[]]> => {
      const z = zones.find((x) => x.name === zone);
      if (!z) throw new Error(`Cloudflare returned no zone ${zone}, so ${hostname} can't be checked; refusing to plan`);
      return [hostname, await api.listRecords(z.id, hostname)];
    }),
  );

  return {
    zones,
    workers: workers.map((w) => ({
      id: w.id,
      name: w.name,
      devHost: new URL(w.subdomain.url).host,
      devOn: w.subdomain.enabled,
      previewsOn: w.subdomain.previews_enabled,
      routes: routes.get(w.name) ?? [],
    })),
    domains,
    apps,
    records: Object.fromEntries(records),
    ...(pages ? { pages } : {}),
  };
}
