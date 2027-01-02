// What a failing service answered: statuses, route templates and scans, for people reading the incident. Best effort
// and separate from the totals (src/edge.ts), which decide everything except how much of a 4xx rise is a scan.
import { workerOf } from "../../src/monitoring/worker-contract.js";
import { GONE, tripled } from "./edge.js";
import type { EdgeDetails, EdgeObservation, GraphQLRequest, QueryGraphQL, ServiceTarget } from "./types.js";

const MINUTE = 60_000;
/** Three queries each, every minute while something fails. The token has 300 per five minutes, and the totals use most. */
const ZONES = 6;
const LIMIT = 500;
const MAX_BODY = 2 * 1024 * 1024;
const MAX_ROUTES = 5; // Of 5xx, and again of 4xx.
const MAX_STATUSES = 8;
/** One client rejected on this many different route templates is trying paths, not using the site. */
const SCAN_TEMPLATES = 15;
/** Or on this many different first names (`/a/…`, `/b/…`). The callers of an API only know two or three. */
const SCAN_NAMES = 6;
/** Or on this many paths that nobody asks for by accident. */
const SCAN_PROBES = 2;
/** Secrets, source control, development servers and software that we don't run. */
const PROBE = /\/(?:\.(?:env|git|aws|svn|ssh|vscode|ds_store|htpasswd)|wp-(?:admin|content|includes|login|config)|phpmyadmin|xmlrpc|cgi-bin|@fs\/)|\.php\d?(?:\/|$)|\/etc\/passwd|\/proc\/self/i;
/** A client that asked only for paths that a scan tried too, and for this many of them, is another address of that scan. */
const SCAN_SHARE = 3;
/** What search engines and other crawlers call themselves. Nearly all name a bot or give an address to read about them. A
 * script's name, such as `python-requests`, is not here: our own servers call each other with those. Cubot makes phones. */
const CRAWLER = /(?<!cu)bot(?![a-z])|crawler|spider|slurp|\+https?:\/\//i;
/** A path that this many clients were rejected on is something that visitors use. */
const SHARED = 3;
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

const segments = (path: string) => path.split(/[?#]/, 1)[0]!.split("/").slice(0, 12).map(plain);

/** Route templates of these paths, in order. A position that holds many different names (user names, codes) becomes
 * `{…}`, except for a name that alone makes up a tenth of the requests. The first position keeps its names. */
export function routeTemplates(paths: readonly { path: string; count: number }[]): string[] {
  const rows = paths.map(({ path, count }) => ({ count, parts: segments(path) }));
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

interface Failing { target: ServiceTarget; newest: EdgeObservation; responses: number; app4xx: number; spike: boolean; zones: string[] }

/** Services with enough failures, or enough of a 4xx rise, in these minutes that a check may be about to fire. */
function failing(recent: readonly EdgeObservation[], baseline: readonly EdgeObservation[], targets: readonly ServiceTarget[]): Failing[] {
  return targets.flatMap((target) => {
    const known = (all: readonly EdgeObservation[]) => all.filter((o) => o.service === target.root && o.payload.quality !== "unknown");
    const own = known(recent), before = known(baseline);
    const newest = own.reduce<EdgeObservation | undefined>((a, b) => !a || b.payload.minute > a.payload.minute ? b : a, undefined);
    if (!newest) return [];
    const zoneOf = new Map(target.hosts.map((h) => [h.name, h.zoneTag])), bad = new Map<string, number>();
    let responses = 0, app4xx = 0, failed = 0;
    for (const h of own.flatMap((o) => o.payload.hosts)) {
      responses += h.ok + h.app4xx + h.failed; app4xx += h.app4xx; failed += h.failed;
      const zone = zoneOf.get(h.name);
      if (zone && h.app4xx + h.failed) bad.set(zone, (bad.get(zone) ?? 0) + h.app4xx + h.failed);
    }
    // Some sites always reject this many. Only a rise over last week can alert; without all of the minutes, assume one.
    const minutes = new Set(recent.map((o) => o.payload.minute)).size;
    const spike = !!target.settings.checks.http_4xx_spike?.enabled && app4xx >= 10 && app4xx / responses >= 0.05 &&
      (own.length < minutes || before.length < minutes || tripled(own, before, 0) !== "no");
    return failed >= 3 || spike
      ? [{ target, newest, responses, app4xx, spike, zones: [...bad].sort((a, b) => b[1] - a[1]).map(([zone]) => zone) }] : [];
  });
}

/** The zones to ask about, only those with something to explain. Every service's worst zone comes before anyone's second,
 * because one service alone can fill a request. A 4xx rise goes first: the answer decides whether it alerts. */
function chooseZones(wanted: readonly Failing[]): string[] {
  const ranked = wanted.flatMap(({ spike, zones }) => zones.map((zone, i) =>
    ({ zone, rank: i ? i + (spike ? 1 : 1_000) : spike ? 0 : 1 })));
  return [...new Set(ranked.sort((a, b) => a.rank - b.rank).map((z) => z.zone))].slice(0, ZONES);
}

function request(zones: [zone: string, hosts: ServiceTarget["hosts"][number][]][], start: number, end: number): GraphQLRequest {
  const definitions: string[] = [], fields: string[] = [], variables: Record<string, unknown> = {};
  const type = "ZoneHttpRequestsAdaptiveGroupsFilter_InputObject!";
  zones.forEach(([zone, hosts], i) => {
    definitions.push(`$zone${i}: string`, `$routes${i}: ${type}`, `$rejected${i}: ${type}`);
    const base = { datetime_geq: isoMinute(start), datetime_lt: isoMinute(end), requestSource: "eyeball" };
    const any = { OR: hosts.map((h) => ({ clientRequestHTTPHost: h.name,
      ...(h.probeUserAgents?.length ? { AND: h.probeUserAgents.map((ua) => ({ userAgent_neq: ua })) } : {}) })) };
    variables[`zone${i}`] = zone;
    // The same answers classify() counts as failed or app4xx: not removed pages, rate limits, aborted requests or Cloudflare's own blocks.
    const upTo = (status: number) => ({ ...base, edgeResponseStatus_geq: 400, edgeResponseStatus_lt: status, edgeResponseStatus_notin: [GONE, 429, 499],
      AND: [any, { OR: [{ edgeResponseStatus_neq: 403 }, { originResponseStatus_neq: 0 }] }] });
    variables[`routes${i}`] = upTo(600);
    variables[`rejected${i}`] = upTo(500);
    const groups = (alias: string, filter: string, dimensions: string) => `${alias}: httpRequestsAdaptiveGroups(limit: ${LIMIT}, filter: $${filter}${i}, orderBy: [count_DESC]) {
        count dimensions { clientRequestHTTPHost ${dimensions} } }`;
    // A large scan has more paths than one answer holds, so `clients` gives each client's total.
    fields.push(`z${i}: zones(filter: {zoneTag: $zone${i}}) { ${groups("routes", "routes", "clientRequestPath edgeResponseStatus")} ${
      groups("rejected", "rejected", "clientRequestPath edgeResponseStatus clientIP userAgent")} ${groups("clients", "rejected", "clientIP")} }`);
  });
  return { query: `query EdgeDetails(${definitions.join(", ")}) { viewer { ${fields.join("\n")} } }`, variables };
}

interface Row { host: string; path: string; count: number; status?: number; client?: string; crawler?: boolean }

function parse(groups: unknown): Row[] {
  if (!Array.isArray(groups)) return [];
  return groups.flatMap((value): Row[] => {
    const group = record(value), d = record(group?.["dimensions"]);
    const host = d?.["clientRequestHTTPHost"], path = d?.["clientRequestPath"] ?? "", count = group?.["count"];
    if (typeof host !== "string" || typeof path !== "string" || typeof count !== "number" || !Number.isSafeInteger(count) || count < 1) return [];
    const status = d?.["edgeResponseStatus"], client = d?.["clientIP"], agent = d?.["userAgent"];
    return [{ host, path: path.slice(0, 2048), count, ...(typeof status === "number" ? { status } : {}), ...(typeof client === "string" ? { client } : {}),
      ...(typeof agent === "string" && CRAWLER.test(agent) ? { crawler: true } : {}) }];
  });
}

/** The first name in a path. Unlike in a route template, odd characters don't make it an id: `/about%5C` and `/cars%5C` differ. */
function firstName(path: string): string {
  const name = path.split(/[?#]/, 1)[0]!.split("/")[1] ?? "", digits = name.match(/\d/g)?.length ?? 0;
  return digits > 2 || (digits && digits === name.length) || name.length > 40 ? "{id}" : name;
}

/** The clients that try paths instead of using the site. `website`: its callers are people, and nobody opens that many
 * missing pages in five minutes, even under one folder. An API's caller may ask one endpoint about many names. */
function scanners(rejected: readonly Row[], website: boolean): Set<string> {
  const clients = new Map<string, Row[]>(), askers = new Map<string, Set<string>>();
  for (const r of rejected) if (r.client) {
    clients.set(r.client, [...(clients.get(r.client) ?? []), r]);
    askers.set(r.path, (askers.get(r.path) ?? new Set()).add(r.client));
  }
  const different = <T>(rows: readonly Row[], by: (r: Row) => T) => new Set(rows.map(by)).size;
  const walked = new Set<string>(), found = new Set<string>();
  for (const [client, rows] of clients) {
    const alone = rows.filter((r) => askers.get(r.path)!.size < SHARED);
    // Any other status can also mean that a sign-in or a parameter broke, for everyone who uses that path.
    const templates = new Set(routeTemplates(rows.filter((r) => r.status === 404 || alone.includes(r))));
    if (templates.size >= SCAN_TEMPLATES || different(alone, (r) => firstName(r.path)) >= SCAN_NAMES ||
      different(rows.filter((r) => PROBE.test(r.path)), (r) => r.path) >= SCAN_PROBES) found.add(client);
    else if (website && different(rows.filter((r) => r.status === 404), (r) => segments(r.path).join("/")) >= SCAN_TEMPLATES) walked.add(client);
  }
  // Some scans send part of their list from each of several addresses. Pages that a crawler merely walked through are no such
  // list: visitors may be looking for them too.
  const tried = new Set(rejected.filter((r) => r.client && found.has(r.client) && r.status === 404).map((r) => r.path));
  for (const [client, rows] of clients) {
    if (!found.has(client) && rows.every((r) => r.status === 404 && tried.has(r.path)) && different(rows, (r) => r.path) >= SCAN_SHARE) walked.add(client);
  }
  return new Set([...found, ...walked]);
}

interface Totals { responses: number; app4xx: number; minutes: number; website: boolean }

function details(routes: readonly Row[], rejected: readonly Row[], clients: readonly Row[], { responses, app4xx, minutes, website }: Totals): EdgeDetails {
  const found = scanners(rejected.filter((r) => !r.crawler), website);
  const scanner = (r: Row) => r.client !== undefined && found.has(r.client);
  // A crawler is left out by its requests, not by its address: everything that Workers fetch comes from a single one.
  const noise = (r: Row) => r.crawler === true || scanner(r);
  const sum = (rows: readonly Row[]) => rows.reduce((n, r) => n + r.count, 0);
  const addresses = (rows: readonly Row[]) => new Set(rows.flatMap((r) => r.client ?? []));
  const listed = addresses(rejected);
  const others = addresses([...rejected.filter((r) => !noise(r)), ...clients.filter((r) => !listed.has(r.client ?? ""))]).size;
  let left = rejected.filter(noise), count = Math.max(sum(rejected.filter(scanner)), sum(clients.filter(scanner))) + sum(left.filter((r) => !scanner(r)));
  // Most of what the others asked for was rejected too: the site is broken, and a crawler is only its busiest visitor.
  if (others >= SHARED && (app4xx - count) * 2 >= responses - count) { left = []; count = 0; }
  const visitors = left.length ? others : addresses([...rejected, ...clients]).size;
  const scanned = new Map<string, number>();
  for (const r of left) {
    const key = `${r.status} ${r.host} ${r.path}`;
    scanned.set(key, (scanned.get(key) ?? 0) + r.count);
  }
  // Leave the scan's own requests out of the list, so it shows what real visitors met.
  const real = routes.flatMap((r) => {
    const count = r.count - (scanned.get(`${r.status} ${r.host} ${r.path}`) ?? 0);
    return count > 0 && r.path && r.status !== undefined ? [{ ...r, status: r.status, count }] : [];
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
    ...(count ? { scan: { count, clients: addresses(left).size } } : {}),
    ...(visitors ? { clients: visitors } : {}),
  };
}

/** Cloudflare's answer, or why there is none. */
async function ask(query: GraphQLRequest, send: QueryGraphQL): Promise<{ viewer: Record<string, unknown> } | { problem: string; retry: boolean }> {
  let response: Response, text: string;
  try {
    response = await send(query, AbortSignal.timeout(4_000));
    if (!response.ok) { await response.body?.cancel(); return { problem: `http_${response.status}`, retry: response.status >= 500 }; }
    text = await response.text();
  } catch { return { problem: "transport", retry: true }; }
  if (text.length > MAX_BODY) return { problem: "too_large", retry: false };
  try {
    const envelope = record(JSON.parse(text)), errors = envelope?.["errors"];
    const viewer = record(record(envelope?.["data"])?.["viewer"]);
    return !viewer || (Array.isArray(errors) && errors.length) ? { problem: "query", retry: false } : { viewer };
  } catch { return { problem: "invalid_response", retry: false }; }
}

/** Adds `details` to the newest minute of each service that is failing. Two requests at most, the second only when the first
 * got no answer, and never an error: without an answer the incident says less, and a scan counts as real. `baseline` holds
 * the same minutes a week earlier. Client addresses are used here to spot scans and are never returned. */
export async function describeFailures(recent: readonly EdgeObservation[], targets: readonly ServiceTarget[], send: QueryGraphQL,
    baseline: readonly EdgeObservation[] = []): Promise<void> {
  try {
    const wanted = failing(recent, baseline, targets);
    if (!wanted.length) return;
    const batch = chooseZones(wanted).map((zone): [string, ServiceTarget["hosts"][number][]] =>
      [zone, wanted.flatMap((w) => w.target.hosts.filter((h) => h.zoneTag === zone))]);
    const start = Math.min(...recent.map((o) => o.payload.minute)), end = Math.max(...recent.map((o) => o.payload.minute)) + MINUTE;
    const query = request(batch, start, end);
    let answer = await ask(query, send);
    if ("problem" in answer && answer.retry) answer = await ask(query, send);
    if ("problem" in answer) { console.warn({ event: "failure_details_unavailable", problem: answer.problem }); return; }
    const { viewer } = answer;
    const rows = (alias: string) => batch.flatMap((_, i) => {
      const zone = viewer[`z${i}`];
      return parse(Array.isArray(zone) ? record(zone[0])?.[alias] : undefined);
    });
    const routes = rows("routes"), rejected = rows("rejected"), clients = rows("clients");
    for (const { target, newest, responses, app4xx } of wanted) {
      const own = new Set(target.hosts.map((h) => h.name)), mine = (all: readonly Row[]) => all.filter((r) => own.has(r.host));
      const found = details(mine(routes), mine(rejected), mine(clients), { responses, app4xx, minutes: (end - start) / MINUTE,
        website: workerOf(target.root) !== undefined });
      if (found.routes.length || found.scan) newest.payload.details = found;
    }
  } catch {
    // Best effort by design.
  }
}
