// Pages of our websites that stopped working. A 404 alone says little: scans ask for pages that never existed, all day. So
// this looks at the page and not at who asked: it counts when the page used to answer, or when our own site links to it.
// A site can also answer 200 to any address, so an answer counts for little while it did the same for made-up ones.
// Best effort and separate from the totals (src/edge.ts). Client addresses and raw paths are used here and never returned.
import type { MissingPage } from "../../src/monitoring/types.js";
import { workerOf } from "../../src/monitoring/worker-contract.js";
import { sha256 } from "./auth.js";
import { ask, PROBE } from "./edge-details.js";
import { record, settledEnd } from "./edge.js";
import type { EdgeObservation, GraphQLRequest, QueryGraphQL, ServiceTarget } from "./types.js";

const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
/** Each zone is read once in this many minutes, each in its own one. */
const EVERY = 10;
/** And looks back over this many, so that one failed read loses nothing. */
const WINDOW = 20 * MINUTE;
/** Cloudflare keeps 31 days on every plan, and answers 30 of them at a time. */
const MEMORY = 30 * DAY;
/** Addresses that none of our sites has. One that answers them with a page does so for anything, "/contact-us" included. */
const MADE_UP = ["/wp-admin%", "/wp-json%", "/wp-includes%", "/.env%", "/.git/%", "%.php"];
/** Still, an address that answered on this many different days is one that people use. */
const MANY_DAYS = 5;
/** An API says 404 on purpose too ("no such search"). It is missing when it says nothing else in this many minutes. */
const API = /^\/api\//i;
const API_MINUTES = 3;
/** How long requests from our own pages add up. */
const LINKED = DAY;
/** One address can claim to come from our site. That many are visitors. */
const MIN_LINKED = 2;
/** But not if each asked for more missing pages than this: a scan can send any referrer. */
const MAX_TRIED = 10;
const ROWS = 2_000;
const MAX_PATHS = 300;
const MAX_PATH = 300;
/** A build's own files. Each deploy replaces them, and open pages and crawlers go on asking for the old ones. */
export const ASSET = /^\/(?:_next|_astro|cdn-cgi)\/|\.(?:m?js|css|map)$/i;

/** Browsers and phones ask for these by themselves, whatever page is open. So no link of ours led there. */
const UNASKED = /^\/(?:favicon\.ico|apple-touch-icon[\w-]*\.png|\.well-known\/.*)$/i;

const isoMinute = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** A page's address for people to read. Names made of words and short numbers stay; ids, tokens and addresses don't. */
export function readable(path: string): string {
  const word = /^(?:[A-Z]?[a-z]{1,24}|[A-Z]{1,5}|\d{1,4}|(?=.{1,6}$)[a-z]*\d{1,2}[a-z]*)$/;
  const shown = (part: string) => !part || (part.length <= 120 && part.replace(/^\./, "").split(/[-_.~]/).every((w) => word.test(w)));
  return path.split("/").slice(0, 12).map((part) => shown(part) ? part : "{id}").join("/").slice(0, 200);
}

interface Site { zone: string; hosts: ServiceTarget["hosts"][number][]; /** Every host of these websites: a link may come from another zone. */ own: string[] }

/** The sites whose pages are judged one by one: a Worker's, with the 4xx check on. */
export const websites = (targets: readonly ServiceTarget[]) =>
  targets.filter((t) => workerOf(t.root) !== undefined && t.settings.checks.http_4xx_spike?.enabled);

/** The websites whose turn it is at `at`. */
function due(targets: readonly ServiceTarget[], at: number): Site[] {
  const sites = websites(targets);
  const zones = [...new Set(sites.flatMap((t) => t.hosts.map((h) => h.zoneTag)))].sort();
  const turn = Math.floor(at / MINUTE) % EVERY;
  return zones.filter((_, i) => i % EVERY === turn).map((zone) => {
    const here = sites.filter((t) => t.hosts.some((h) => h.zoneTag === zone));
    return { zone, hosts: here.flatMap((t) => t.hosts.filter((h) => h.zoneTag === zone)), own: here.flatMap((t) => t.hosts.map((h) => h.name)) };
  });
}

type Lists = Record<string, { filter: Record<string, unknown>; dimensions: string; order: string; /** Not which page. */ pathless?: true }>;
function request(name: string, { zone, hosts }: Site, lists: Lists): GraphQLRequest {
  const entries = Object.entries(lists);
  const any = { OR: hosts.map((h) => ({ clientRequestHTTPHost: h.name,
    ...(h.probeUserAgents?.length ? { AND: h.probeUserAgents.map((ua) => ({ userAgent_neq: ua })) } : {}) })) };
  return {
    query: `query ${name}($zone: string, ${entries.map(([alias]) => `$${alias}: ZoneHttpRequestsAdaptiveGroupsFilter_InputObject!`).join(", ")}) { viewer { zones(filter: {zoneTag: $zone}) { ${
      entries.map(([alias, { dimensions, order, pathless }]) => `${alias}: httpRequestsAdaptiveGroups(limit: ${ROWS}, filter: $${alias}, orderBy: [${order}]) {
        count dimensions { clientRequestHTTPHost ${pathless ? "" : "clientRequestPath "}${dimensions} } }`).join("\n")} } } }`,
    // Only pages that were opened: a form sent to a page that doesn't take one can answer 404 too.
    variables: { zone, ...Object.fromEntries(entries.map(([alias, { filter }]) => [alias,
      { requestSource: "eyeball", clientRequestHTTPMethodName: "GET", ...filter, AND: [any] }])) },
  };
}

interface Row { host: string; path: string; client?: string; date?: string; minute?: string }
async function read(name: string, site: Site, lists: Lists, send: QueryGraphQL): Promise<Record<string, Row[]> | undefined> {
  const query = request(name, site, lists);
  let answer = await ask(query, send);
  if ("problem" in answer && answer.retry) answer = await ask(query, send);
  if ("problem" in answer) { console.warn({ event: "missing_pages_unavailable", part: name, problem: answer.problem }); return undefined; }
  const zones = answer.viewer["zones"], zone = Array.isArray(zones) ? record(zones[0]) : undefined;
  const names = new Set(site.hosts.map((h) => h.name));
  return Object.fromEntries(Object.keys(lists).map((alias) => {
    const groups = Array.isArray(zone?.[alias]) ? zone[alias] as unknown[] : [];
    if (groups.length >= ROWS) console.warn({ event: "missing_pages_truncated", part: alias });
    return [alias, groups.flatMap((group): Row[] => {
      const d = record(record(group)?.["dimensions"]);
      const host = d?.["clientRequestHTTPHost"], path = lists[alias]!.pathless ? "/" : d?.["clientRequestPath"], client = d?.["clientIP"], date = d?.["date"], minute = d?.["datetimeMinute"];
      if (typeof host !== "string" || !names.has(host) || typeof path !== "string" || !path.startsWith("/")) return [];
      return [{ host, path, ...(typeof client === "string" ? { client } : {}), ...(typeof date === "string" ? { date } : {}),
        ...(typeof minute === "string" ? { minute } : {}) }];
    })];
  }));
}

export const pageId = async (host: string, path: string) => (await sha256(`${host}${path}`)).slice(0, 16);
const key = (r: Row) => `${r.host}${r.path}`;
/** The newest of these times for each page. ISO times sort as text. */
const newest = (rows: readonly Row[], time: "date" | "minute") => rows.reduce((all, r) =>
  (r[time] ?? "") > (all.get(key(r)) ?? "") ? all.set(key(r), r[time]!) : all, new Map<string, string>());

/** `/a.php` and `/a` can take different ways through a site, and only one of them answer everything. */
const shape = (host: string, path: string) => `${path.includes(".") ? "file" : "page"} ${host}`;

/** The last day that each host answered a made-up address of each shape with a page. Scans don't come every day, so the
 * days before it prove no more than that one. */
async function anythingGoes(site: Site, end: number, send: QueryGraphQL): Promise<Map<string, string>> {
  const list = (dot: Record<string, string>) => ({ dimensions: "date", order: "date_DESC", pathless: true as const,
    filter: { datetime_geq: isoMinute(end - MEMORY), datetime_lt: isoMinute(end), edgeResponseStatus: 200,
      OR: MADE_UP.map((like) => ({ clientRequestPath_like: like })), ...dot } });
  // Apart from the others, so that a refusal costs only this.
  const found = await read("MadeUp", site, { page: list({ clientRequestPath_notlike: "%.%" }), file: list({ clientRequestPath_like: "%.%" }) }, send);
  return new Map(["page", "file"].flatMap((kind) => [...newest(found?.[kind] ?? [], "date")].map(([at, date]): [string, string] => [`${kind} ${at.slice(0, -1)}`, date])));
}

async function missing(site: Site, end: number, send: QueryGraphQL): Promise<MissingPage[]> {
  const start = end - WINDOW, span = (from: number, to: number) => ({ datetime_geq: isoMinute(from), datetime_lt: isoMinute(to) });
  const first = await read("MissingPages", site, { missing: { filter: { ...span(start, end), edgeResponseStatus: 404 }, dimensions: "datetimeMinute", order: "datetimeMinute_DESC" } }, send);
  const asked = (first?.["missing"] ?? []).filter((r) => r.path.length <= MAX_PATH && !ASSET.test(r.path) && !PROBE.test(r.path));
  if (!asked.length) return [];
  const paths = [...new Set(asked.map((r) => r.path))];
  if (paths.length > MAX_PATHS) console.warn({ event: "missing_pages_truncated", part: "paths" });
  const these = { clientRequestPath_in: paths.slice(0, MAX_PATHS) };
  // A redirect is no proof that there was a page: http:// addresses redirect whatever the path.
  const worked = { ...these, edgeResponseStatus_in: [200, 304] };
  const [history, links] = await Promise.all([
    read("WorkedBefore", site, {
      before: { filter: { ...worked, ...span(start - MEMORY, start) }, dimensions: "date", order: "date_DESC" },
      lately: { filter: { ...worked, ...span(start, end) }, dimensions: "datetimeMinute", order: "datetimeMinute_DESC" },
    }, send),
    // Apart from the other: Cloudflare has the referrer only on paid plans, and refuses the whole request elsewhere.
    read("OwnLinks", site, { linked: { filter: { ...these, ...span(end - LINKED, end), edgeResponseStatus: 404, clientRefererHost_in: site.own },
      dimensions: "clientIP", order: "count_DESC" } }, send),
  ]);
  // Without its history nobody can tell whether a page works again.
  if (!history) return [];
  const before = newest(history["before"]!, "date"), lately = newest(history["lately"]!, "minute"), failed = newest(asked, "minute");
  const tried = new Map<string, Set<string>>(), visitors = new Map<string, Set<string>>();
  for (const r of links?.["linked"] ?? []) if (r.client) tried.set(r.client, (tried.get(r.client) ?? new Set()).add(key(r)));
  for (const r of links?.["linked"] ?? []) {
    if (r.client && tried.get(r.client)!.size <= MAX_TRIED) visitors.set(key(r), (visitors.get(key(r)) ?? new Set()).add(r.client));
  }
  const days = new Map<string, Set<string>>(), minutes = new Map<string, Set<string>>();
  for (const r of history["before"]!) if (r.date) days.set(key(r), (days.get(key(r)) ?? new Set()).add(r.date));
  for (const r of asked) if (r.minute) minutes.set(key(r), (minutes.get(key(r)) ?? new Set()).add(r.minute));
  const loose = before.size || lately.size ? await anythingGoes(site, end, send) : new Map<string, string>();
  const pages: MissingPage[] = [];
  for (const r of new Map(asked.map((r) => [key(r), r])).values()) {
    const answered = lately.get(key(r));
    if (API.test(r.path) && (answered || (minutes.get(key(r))?.size ?? 0) < API_MINUTES)) continue;
    // It works again, or both came in one minute and nobody can tell which was last: the next read shows.
    if (answered && answered >= (failed.get(key(r)) ?? "")) continue;
    const last = answered?.slice(0, 10) ?? before.get(key(r));
    const date = last && (last > (loose.get(shape(r.host, r.path)) ?? "") || (days.get(key(r))?.size ?? 0) >= MANY_DAYS) ? last : undefined;
    const linked = UNASKED.test(r.path) ? 0 : visitors.get(key(r))?.size ?? 0;
    if (!date && linked < MIN_LINKED) continue;
    pages.push({ id: await pageId(r.host, r.path), host: r.host, route: readable(r.path),
      ...(date ? { worked: date } : {}), ...(linked >= MIN_LINKED ? { linked } : {}) });
  }
  return pages;
}

/** Adds `missing` to the newest minute of each website whose turn it is. Never an error: the next turn reads it again. */
export async function findMissingPages(recent: readonly EdgeObservation[], targets: readonly ServiceTarget[], at: number, send: QueryGraphQL): Promise<void> {
  await Promise.all(due(targets, at).map(async (site) => {
    try {
      const pages = await missing(site, settledEnd(at), send);
      for (const target of targets) {
        const names = new Set(target.hosts.map((h) => h.name)), own = pages.filter((p) => names.has(p.host));
        const newest = recent.filter((o) => o.service === target.root).sort((a, b) => b.payload.minute - a.payload.minute)[0];
        if (own.length && newest) newest.payload.missing = [...newest.payload.missing ?? [], ...own];
      }
    } catch { console.warn({ event: "missing_pages_unavailable", part: "all", problem: "unexpected" }); }
  }));
}

// ---------- what the coordinator does with them ----------

/** Both lists as one: a page can be found by its visitors and by our own links (src/links.ts). */
export function mergeMissing(...lists: (readonly MissingPage[])[]): MissingPage[] {
  const all = new Map<string, MissingPage>();
  for (const page of lists.flat()) all.set(page.id, { ...all.get(page.id), ...page });
  return [...all.values()];
}

/** How long a page stays reported. Longer than it counts as a page that used to work. */
const REPORTED = 31 * DAY;
const MAX_REPORTED = 1_000;
const MAX_LISTED = 10;
/** Page id -> when it was reported. */
export type ReportedPages = Record<string, number>;
export interface MissingEvidence { missing: Omit<MissingPage, "id">[]; /** Further pages that aren't listed. */ more: number }

/** Reports each page once, and again only if it worked on a later day and then broke again. */
export function judgeMissing(reported: ReportedPages = {}, pages: readonly MissingPage[] = [], at: number): { fresh: MissingEvidence | null; reported: ReportedPages } {
  const fresh = pages.filter(({ id, worked }) => reported[id] === undefined || (worked !== undefined && worked > day(reported[id])));
  const kept = [...Object.entries(reported).filter(([id, time]) => time > at - REPORTED && !fresh.some((p) => p.id === id)),
    ...fresh.map(({ id }): [string, number] => [id, at])].slice(-MAX_REPORTED);
  const listed = [...fresh].sort((a, b) => Number(!!b.from) - Number(!!a.from) || (b.linked ?? 0) - (a.linked ?? 0) || (b.worked ?? "").localeCompare(a.worked ?? ""));
  return { reported: Object.fromEntries(kept), fresh: fresh.length
    ? { missing: listed.slice(0, MAX_LISTED).map(({ id: _id, ...page }) => page), more: Math.max(0, fresh.length - MAX_LISTED) } : null };
}
