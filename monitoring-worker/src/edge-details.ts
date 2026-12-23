// What a failing service answered: statuses, route templates and scans, for people reading the incident. Best effort
// and separate from the totals (src/edge.ts), which decide everything except how much of a 4xx rise is a scan.
import type { EdgeDetails, EdgeObservation, GraphQLRequest, QueryGraphQL, ServiceTarget } from "./types.js";

const MINUTE = 60_000;
const ZONES = 10;
const LIMIT = 500;
const MAX_BODY = 2 * 1024 * 1024;
const MAX_ROUTES = 5; // Of 5xx, and again of 4xx.
const MAX_STATUSES = 8;
/** One client getting 404 on this many different route templates is trying paths, not using the site. */
const SCAN_TEMPLATES = 15;
/** A position under one parent with more names than this holds names, not endpoints. */
const MAX_SIBLINGS = 8;
/** Below this many requests a name is not worth keeping for its own sake. */
const MIN_KEPT = 5;

const record = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const isoMinute = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");

/** Ids, encoded text, addresses and long tokens never leave this file. */
function plain(segment: string): string {
  if (!segment || /^v\d{1,2}$/.test(segment)) return segment;
  const digits = segment.match(/\d/g)?.length ?? 0;
  return digits > 2 || digits === segment.length || segment.length > 40 || !/^[\w.~-]+$/.test(segment) ? "{id}" : segment;
}

/** Route templates of these paths, in order. A position that holds many different names (user names, codes) becomes
 * `{…}`, except for a name that alone makes up a tenth of the requests. The first position keeps its names. */
export function routeTemplates(paths: readonly { path: string; count: number }[]): string[] {
  const rows = paths.map(({ path, count }) => ({ count, parts: path.split(/[?#]/, 1)[0]!.split("/").slice(0, 12).map(plain) }));
  const total = rows.reduce((n, r) => n + r.count, 0);
  for (let i = 2; i < 12; i++) {
    const parents = new Map<string, Map<string, number>>();
    const here = rows.filter((r) => r.parts[i]).map((r) => ({ r, parent: r.parts.slice(0, i).join("/") }));
    for (const { r, parent } of here) {
      const names = parents.get(parent) ?? new Map<string, number>();
      parents.set(parent, names.set(r.parts[i]!, (names.get(r.parts[i]!) ?? 0) + r.count));
    }
    for (const { r, parent } of here) {
      const names = parents.get(parent)!;
      if (names.size > MAX_SIBLINGS && names.get(r.parts[i]!)! < Math.max(total / 10, MIN_KEPT)) r.parts[i] = "{…}";
    }
  }
  return rows.map((r) => r.parts.join("/").slice(0, 200));
}

interface Failing { target: ServiceTarget; newest: EdgeObservation }

/** Services with enough failures or 4xx in these minutes that a check may be about to fire. */
function failing(recent: readonly EdgeObservation[], targets: readonly ServiceTarget[]): Failing[] {
  return targets.flatMap((target) => {
    const own = recent.filter((o) => o.service === target.root && o.payload.quality !== "unknown");
    const newest = own.reduce<EdgeObservation | undefined>((a, b) => !a || b.payload.minute > a.payload.minute ? b : a, undefined);
    let ok = 0, app4xx = 0, failed = 0;
    for (const h of own.flatMap((o) => o.payload.hosts)) { ok += h.ok; app4xx += h.app4xx; failed += h.failed; }
    const wanted = failed >= 3 || (app4xx >= 10 && app4xx / (ok + app4xx + failed) >= 0.05);
    return newest && wanted ? [{ target, newest }] : [];
  });
}

function request(zones: [zone: string, hosts: ServiceTarget["hosts"][number][]][], start: number, end: number): GraphQLRequest {
  const definitions: string[] = [], fields: string[] = [], variables: Record<string, unknown> = {};
  const type = "ZoneHttpRequestsAdaptiveGroupsFilter_InputObject!";
  zones.forEach(([zone, hosts], i) => {
    definitions.push(`$zone${i}: string`, `$routes${i}: ${type}`, `$missing${i}: ${type}`);
    const base = { datetime_geq: isoMinute(start), datetime_lt: isoMinute(end), requestSource: "eyeball" };
    const any = { OR: hosts.map((h) => ({ clientRequestHTTPHost: h.name,
      ...(h.probeUserAgents?.length ? { AND: h.probeUserAgents.map((ua) => ({ userAgent_neq: ua })) } : {}) })) };
    variables[`zone${i}`] = zone;
    // The same answers classify() counts as failed or app4xx: not rate limits, aborted requests or Cloudflare's own blocks.
    variables[`routes${i}`] = { ...base, edgeResponseStatus_geq: 400, edgeResponseStatus_lt: 600, edgeResponseStatus_notin: [429, 499],
      AND: [any, { OR: [{ edgeResponseStatus_neq: 403 }, { originResponseStatus_neq: 0 }] }] };
    variables[`missing${i}`] = { ...base, edgeResponseStatus: 404, ...any };
    const groups = (alias: string, dimension: string) => `${alias}: httpRequestsAdaptiveGroups(limit: ${LIMIT}, filter: $${alias}${i}, orderBy: [count_DESC]) {
        count dimensions { clientRequestHTTPHost clientRequestPath ${dimension} } }`;
    fields.push(`z${i}: zones(filter: {zoneTag: $zone${i}}) { ${groups("routes", "edgeResponseStatus")} ${groups("missing", "clientIP")} }`);
  });
  return { query: `query EdgeDetails(${definitions.join(", ")}) { viewer { ${fields.join("\n")} } }`, variables };
}

interface Row { host: string; path: string; count: number; status?: number; client?: string }

function parse(groups: unknown): Row[] {
  if (!Array.isArray(groups)) return [];
  return groups.flatMap((value): Row[] => {
    const group = record(value), d = record(group?.["dimensions"]);
    const host = d?.["clientRequestHTTPHost"], path = d?.["clientRequestPath"], count = group?.["count"];
    if (typeof host !== "string" || typeof path !== "string" || typeof count !== "number" || !Number.isSafeInteger(count) || count < 1) return [];
    const status = d?.["edgeResponseStatus"], client = d?.["clientIP"];
    return [{ host, path: path.slice(0, 2048), count, ...(typeof status === "number" ? { status } : {}), ...(typeof client === "string" ? { client } : {}) }];
  });
}

function details(routes: readonly Row[], missing: readonly Row[], minutes: number): EdgeDetails {
  const clients = new Map<string, Row[]>();
  for (const r of missing) if (r.client) clients.set(r.client, [...(clients.get(r.client) ?? []), r]);
  const scanned = new Map<string, number>();
  let count = 0, scanners = 0;
  for (const rows of clients.values()) {
    if (rows.length < SCAN_TEMPLATES || new Set(routeTemplates(rows)).size < SCAN_TEMPLATES) continue;
    scanners++;
    for (const r of rows) {
      count += r.count;
      scanned.set(`${r.host} ${r.path}`, (scanned.get(`${r.host} ${r.path}`) ?? 0) + r.count);
    }
  }
  // Leave the scan's own requests out of the list, so it shows what real visitors met.
  const real = routes.flatMap((r) => {
    const left = r.count - (r.status === 404 ? scanned.get(`${r.host} ${r.path}`) ?? 0 : 0);
    return left > 0 && r.status !== undefined ? [{ ...r, status: r.status, count: left }] : [];
  });
  const templates = routeTemplates(real);
  const byRoute = new Map<string, EdgeDetails["routes"][number]>(), byStatus = new Map<number, number>();
  real.forEach((r, i) => {
    const route = templates[i]!, key = `${r.status} ${r.host} ${route}`;
    byRoute.set(key, { host: r.host, route, status: r.status, count: (byRoute.get(key)?.count ?? 0) + r.count });
    byStatus.set(r.status, (byStatus.get(r.status) ?? 0) + r.count);
  });
  const ranked = [...byRoute.values()].sort((a, b) => b.count - a.count || a.route.localeCompare(b.route));
  return {
    minutes,
    statuses: [...byStatus].map(([status, n]) => ({ status, count: n })).sort((a, b) => b.count - a.count || a.status - b.status).slice(0, MAX_STATUSES),
    routes: [...ranked.filter((r) => r.status >= 500).slice(0, MAX_ROUTES), ...ranked.filter((r) => r.status < 500).slice(0, MAX_ROUTES)],
    ...(count ? { scan: { count, clients: scanners } } : {}),
  };
}

/** Adds `details` to the newest minute of each service that is failing. One request at most, and never an error: without
 * an answer the incident only says less. Client addresses are used here to spot scans and are never returned. */
export async function describeFailures(recent: readonly EdgeObservation[], targets: readonly ServiceTarget[], send: QueryGraphQL): Promise<void> {
  try {
    const wanted = failing(recent, targets);
    if (!wanted.length) return;
    const zones = new Map<string, ServiceTarget["hosts"][number][]>();
    for (const h of wanted.flatMap((w) => [...w.target.hosts])) zones.set(h.zoneTag, [...(zones.get(h.zoneTag) ?? []), h]);
    const batch = [...zones].slice(0, ZONES);
    const start = Math.min(...recent.map((o) => o.payload.minute)), end = Math.max(...recent.map((o) => o.payload.minute)) + MINUTE;
    const response = await send(request(batch, start, end), AbortSignal.timeout(4_000));
    if (!response.ok) { await response.body?.cancel(); return; }
    const text = await response.text();
    if (text.length > MAX_BODY) return;
    const envelope = record(JSON.parse(text)), errors = envelope?.["errors"];
    const viewer = record(record(envelope?.["data"])?.["viewer"]);
    if (!viewer || (Array.isArray(errors) && errors.length)) return;
    const routes: Row[] = [], missing: Row[] = [];
    batch.forEach((_, i) => {
      const zone = viewer[`z${i}`], data = Array.isArray(zone) ? record(zone[0]) : undefined;
      routes.push(...parse(data?.["routes"]));
      missing.push(...parse(data?.["missing"]));
    });
    for (const { target, newest } of wanted) {
      const own = new Set(target.hosts.map((h) => h.name));
      const found = details(routes.filter((r) => own.has(r.host)), missing.filter((r) => own.has(r.host)), (end - start) / MINUTE);
      if (found.routes.length || found.scan) newest.payload.details = found;
    }
  } catch {
    // Best effort by design.
  }
}
