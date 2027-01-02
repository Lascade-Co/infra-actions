// Reads the Workers side of the account. Read-only, with CF_API_TOKEN.

import { appDomains, isOwnedStagingApp, isOwnedWorkerApp, lc, stagingPlaceOf } from "../cloudflare/bodies.js";
import { DevicesClient } from "../cloudflare/devices.js";
import { needsPosture, workerSites } from "../cloudflare/login-form.js";
import { cloudflareClient } from "../cloudflare/index.js";
import type { AccessApp, DeviceSettings, DnsRecord, ReadError, Zone } from "../cloudflare/types.js";
import type { DesiredState } from "../core/desired.js";
import { zoneOf } from "../core/naming.js";
import type { RunContext } from "../core/plan.js";
import type { IdentityProvider } from "./claude-connector.js";
import { WorkersClient } from "./client.js";
import { wildcardsOver } from "./hosts.js";
import { listKeyTokens, storedNames } from "./key-store.js";
import { type KeysObserved, parseTokenName, wantedKeys } from "./keys.js";
import { fileHosts, stagingHostOf } from "./names.js";
import { givenUpSecondNames } from "./second-names.js";

export interface LiveWorker {
  id: string;
  name: string;
  /** The workers.dev hostname, whether or not it is on. Absent when Cloudflare doesn't say. */
  devHost?: string;
  devOn: boolean;
  previewsOn: boolean;
  /** false: Cloudflare says it was never deployed, so it has no code. */
  deployed?: false;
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
   * By name: the records of each hostname a file wants that has no custom domain, and of each one no
   * file lists that has a login of the tool's and no custom domain, or one this run may detach; for
   * the latter kind also the wildcards over it, up to the first that exists. A hostname in no zone of the
   * account, and a workers.dev name, is left out.
   */
  records: Record<string, DnsRecord[]>;
  /** By staging address (as `records`): the records of every name under it. */
  under?: Record<string, DnsRecord[]>;
  /**
   * What staging addresses need, each kept as { error } when it can't be read: staging never gets in the way of the
   * rest. The posture checks are read only for a file that has staging or had it, and for a login without a page; the WARP list always, since entries of
   * the tool's may be left in it.
   */
  devices?: DeviceSettings;
  /** The keys of staging Workers. The tokens are read in every run, so that one a removal left behind is found again. */
  keys?: KeysObserved;
  /** The account's identity providers; only when a file asks for a sign-in for Claude. */
  providers?: IdentityProvider[] | ReadError;
  /** Pages project names; drift only. */
  pages?: string[] | ReadError;
}

/** Record types that send a name's traffic somewhere; MX, TXT and the rest live beside a custom domain. */
const ADDRESS_TYPES = new Set(["A", "AAAA", "CNAME"]);

/** Not a record Cloudflare keeps for a Worker's custom domain, which goes when that is detached. */
const isNotWorkers = (r: DnsRecord): boolean => !r.meta?.origin_worker_id;

/** The record sends its name's traffic to something other than a Worker's custom domain. */
export const answersElsewhere = (r: DnsRecord): boolean => ADDRESS_TYPES.has(r.type.toUpperCase()) && isNotWorkers(r);

/** A proxied record to an address that never answers (192.0.2.0/24 or 100::): nothing but the zone's rules can answer on its name. */
export function isPlaceholder(r: DnsRecord): boolean {
  if (r.proxied !== true || !isNotWorkers(r)) return false;
  if (r.type === "A") return /^192\.0\.2\.\d{1,3}$/.test(r.content);
  return r.type === "AAAA" && /^0*100:[0:]*$/.test(r.content);
}

/** The placeholder, when it is the only record that sends the name's traffic anywhere. */
export function onlyPlaceholder(records: readonly DnsRecord[]): DnsRecord | undefined {
  const all = records.filter(answersElsewhere);
  return all.length === 1 && isPlaceholder(all[0]!) ? all[0] : undefined;
}

/**
 * The records that decide what answers on a name without a custom domain: its own or, when it has
 * none, the closest wildcard's. undefined: they were not read.
 */
export function recordsBehind(records: WorkersObserved["records"], host: string): { name: string; records: DnsRecord[] } | undefined {
  const own = records[host]?.filter(isNotWorkers);
  if (!own) return undefined;
  const name = own.length ? host : wildcardsOver(host).find((w) => records[w]?.length);
  return name ? { name, records: records[name]! } : { name: host, records: [] };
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
  const orError = async <T>(read: () => Promise<T>): Promise<T | ReadError> => {
    try {
      return await read();
    } catch (e) {
      return { error: ctx.secrets.redact(e instanceof Error ? e.message : String(e)) };
    }
  };
  const readPages = () => orError(async () => (await api.listPagesProjects()).map((p) => p.name));
  const readProviders = () => orError(async () => (await cf.listAll<IdentityProvider>(`/accounts/${cf.accountId}/access/identity_providers`, {}, 50, true)).map(({ id, type, name }) => ({ id, type, ...(name ? { name } : {}) })));
  const [zones, workers, scripts, domains, apps, pages, providers] = await Promise.all([
    cf.listZones(true),
    api.listWorkers(),
    api.listScripts(),
    api.listDomains(),
    cf.listAccessApps(true),
    ctx.mode === "drift" ? readPages() : undefined,
    desired.workers.some((w) => w.connector) ? readProviders() : undefined,
  ]);
  if (!zones.length) throw new Error("Cloudflare returned zero zones; refusing to plan");

  const routes = new Map(scripts.map((s) => [s.id, (s.routes ?? []).map((r) => r.pattern)]));
  const attached = new Set(domains.map((d) => lc(d.hostname)));
  const reads = new Map<string, Promise<DnsRecord[]>>();
  const read = (name: string, zone: string): Promise<DnsRecord[]> => {
    const z = zones.find((x) => lc(x.name) === zone);
    if (!z) throw new Error(`Cloudflare returned no zone ${zone}, so ${name} can't be checked; refusing to plan`);
    const found = reads.get(name) ?? api.listRecords(z.id, name);
    reads.set(name, found);
    return found;
  };
  const hosts = desired.workers.flatMap((w) => w.hosts);
  // A name a file only implies is taken when nothing answers there, so it is read as one no file lists.
  const listed = new Set(hosts.filter((h) => !h.implied).map((h) => lc(h.hostname)));
  const inBase = new Set((desired.baseWorkers ?? []).flatMap((b) => (b.file.frozen ? [] : fileHosts(b.file, desired.account.cloudflare.zones).map((h) => lc(h.hostname)))));
  const staging = desired.workers.flatMap((w) => (w.staging ? [lc(w.staging.host)] : []));
  const stagingBefore = (desired.baseWorkers ?? []).flatMap((b) => (b.file.frozen ? [] : (stagingHostOf(b.file) ?? [])));
  for (const h of stagingBefore) inBase.add(h);
  const stagingApps = apps.filter(isOwnedStagingApp).map((a) => stagingPlaceOf(a).split("/")[0]!);
  const stagingHosts = [...new Set([...staging, ...stagingBefore, ...stagingApps])];
  const devicesApi = new DevicesClient(cf, ctx.account.cloudflare.account_id);
  const readDevices = async () => {
    const [posture, include] = await Promise.all([
      staging.length || stagingBefore.length || needsPosture(desired.account, workerSites(desired)) ? orError(() => devicesApi.listPostureChecks()) : undefined,
      orError(() => devicesApi.listInclude()),
    ]);
    return { ...(posture ? { posture } : {}), include };
  };
  const readKeys = async (): Promise<KeysObserved> => {
    const named = [...wantedKeys(desired).keys()];
    const at = ctx.now().toISOString();
    const found = await orError(() => listKeyTokens(cf));
    const tokens = "error" in found ? found : found.tokens;
    const ofTokens = "error" in tokens ? [] : tokens.map((t) => parseTokenName(t.name)!.worker);
    const exist = [...new Set([...named, ...ofTokens])].filter((name) => workers.some((w) => w.name === name));
    const stored = await Promise.all(exist.map(async (name) => [name, await orError(() => storedNames(cf, name))] as const));
    return { tokens, ...("error" in found || !found.others.length ? {} : { others: found.others }), stored: Object.fromEntries(stored), at };
  };
  const under: Record<string, DnsRecord[]> = {};
  // A login may be all that protects a name once its Worker doesn't answer there: one no file lists
  // that isn't attached, or that this run may detach. So what answers then is read too: the name's own
  // records or, when it has none but the Worker's, the closest wildcard's.
  const withLogin = new Set(apps.filter(isOwnedWorkerApp).flatMap(appDomains));
  const zoneNames = zones.map((z) => lc(z.name));
  const readUnlisted = async (host: string) => {
    const zone = host.includes("*") || listed.has(host) || (attached.has(host) && !inBase.has(host)) ? undefined : zoneOf(host, zoneNames);
    if (!zone || (await read(host, zone)).some(isNotWorkers)) return;
    for (const wildcard of wildcardsOver(host).filter((w) => w.endsWith(`.${zone}`))) {
      if ((await read(wildcard, zone)).length) return;
    }
  };
  const readUnder = async (host: string) => {
    const z = zones.find((x) => lc(x.name) === zoneOf(host, zoneNames));
    if (z) under[host] = await api.listRecordsUnder(z.id, host);
  };
  const [devices, keys] = await Promise.all([
    readDevices(),
    readKeys(),
    ...hosts.filter((h) => !attached.has(lc(h.hostname))).map(async (h) => read(h.hostname, h.zone)),
    ...[...withLogin].map(readUnlisted),
    ...hosts.filter((h) => h.implied).map((h) => readUnlisted(lc(h.hostname))),
    ...givenUpSecondNames(desired, new Set(workers.map((w) => w.name))).map((n) => readUnlisted(n.host)),
    ...stagingHosts.flatMap((h) => [readUnlisted(h), readUnder(h)]),
  ]);
  const records = await Promise.all([...reads].map(async ([name, found]): Promise<[string, DnsRecord[]]> => [name, await found]));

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
        ...(w.deployed_on === null ? { deployed: false as const } : {}),
        routes: routes.get(w.name) ?? [],
      };
    }),
    domains,
    apps,
    records: Object.fromEntries(records),
    devices,
    keys,
    ...(stagingHosts.length ? { under } : {}),
    ...(pages ? { pages } : {}),
    ...(providers ? { providers } : {}),
  };
}
