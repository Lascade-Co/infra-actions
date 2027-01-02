// Our own broken links. Once a day it opens each website as a visitor would, follows the links between its pages and
// reports those that lead to a 404 or 410. Real traffic can't show this: Cloudflare has the referrer on paid zones only.
// The one part of this Worker that sends requests to a site. Raw paths are used here and never returned.
import type { MissingPage } from "../../src/monitoring/types.js";
import { GONE } from "./edge.js";
import { ASSET, pageId, readable, websites } from "./missing-pages.js";
import type { ServiceTarget } from "./types.js";

const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
/** The first website's turn: 04:00 UTC, a working morning for the people it tells. */
const FIRST = 4 * 60;
/** The next one's turn comes this many minutes later. A check never takes longer than that. */
const EVERY = 5;
const LASTS = 4 * MINUTE;
const AT_ONCE = 4;
const MAX_PAGES = 300;
const MAX_KNOWN = 5_000;
const MAX_PATH = 300;
const MAX_FOUND = 50;
/** After this many errors in a row a site is down or wants to be left alone. */
const MAX_ERRORS = 5;
export const AGENT = "Mozilla/5.0 (compatible; monitoring-worker link check; +https://github.com/Lascade-Co/infra-actions)";

export type GetPage = (url: string, signal: AbortSignal) => Promise<Response>;
/** What the links of a page point to, as absolute addresses. */
export type ReadLinks = (page: Response, url: string) => Promise<string[]>;

/** The website whose turn it is at `at`. */
export function linksDue(targets: readonly ServiceTarget[], at: number): ServiceTarget | undefined {
  const turn = Math.floor(at % DAY / MINUTE) - FIRST;
  return turn >= 0 && turn % EVERY === 0 ? websites(targets).sort((a, b) => a.root < b.root ? -1 : 1)[turn / EVERY] : undefined;
}

export const readLinks: ReadLinks = async (page, url) => {
  const found = new Set<string>();
  let base = url;
  const add = (href: string | null) => {
    // Attributes come as written in the page. One with an entity would be read as another address.
    if (!href || /&#?\w+;/.test(href)) return;
    try { found.add(new URL(href, base).href); } catch { /* Not an address. */ }
  };
  await new HTMLRewriter()
    .on("base[href]", { element(e) { try { base = new URL(e.getAttribute("href")!, url).href; } catch { /* As if there were none. */ } } })
    .on("a[href]", { element(e) { if (!/\b(?:nofollow|sponsored)\b/i.test(e.getAttribute("rel") ?? "")) add(e.getAttribute("href")); } })
    .transform(page).body?.pipeTo(new WritableStream());
  return [...found];
};

/** What a robots.txt asks of everyone: whether a path may be opened. The longest matching rule decides. */
export function robots(text: string): (path: string) => boolean {
  const rules: { allow: boolean; length: number; match: RegExp }[] = [];
  let ours = false, naming = false;
  for (const line of text.slice(0, 100_000).split(/\r?\n/)) {
    const [, name, value] = /^\s*([\w-]+)\s*:\s*([^#]*?)\s*(?:#.*)?$/.exec(line) ?? [];
    const field = name?.toLowerCase();
    if (field === "user-agent") { ours = value === "*" || (naming && ours); naming = true; continue; }
    if (!field) continue;
    naming = false;
    if (!ours || !value || (field !== "allow" && field !== "disallow") || value.length > 500) continue;
    const pattern = value.replace(/\*+/g, "*").split("*").map((part) => part.replace(/[\\^$.+?()[\]{}|]/g, "\\$&")).join(".*").replace(/\\\$$/, "$");
    rules.push({ allow: field === "allow", length: value.length, match: new RegExp(`^${pattern}`) });
  }
  return (path) => {
    const best = rules.filter((r) => r.match.test(path)).sort((a, b) => b.length - a.length || Number(b.allow) - Number(a.allow))[0];
    return best?.allow ?? true;
  };
}

/** Pages built alike share a group: how deep they are and the first word of their first name. */
const group = (path: string) => `${path.split("/").length} ${/^\/[a-z]*/i.exec(path)![0].toLowerCase()}`;
/** Another order every day, so that a large site is seen whole over time. */
function shuffle(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h ^ h >>> 15) >>> 0;
}

interface Found { url: URL; /** The page that links to it. Absent for the home page. */ from?: string; order: number }

/** The website's own links that lead nowhere, or undefined when it couldn't be looked at. Never an error. */
export async function brokenLinks(site: ServiceTarget, at: number, get: GetPage, links: ReadLinks = readLinks, now = Date.now): Promise<MissingPage[] | undefined> {
  const hosts = new Set(site.hosts.map((h) => h.name)), until = now() + LASTS, today = Math.floor(at / DAY);
  const open = async (url: string) => get(url, AbortSignal.timeout(10_000));
  const allowed = new Map(await Promise.all([...hosts].map(async (host): Promise<[string, (path: string) => boolean]> => {
    try {
      const answer = await open(`https://${host}/robots.txt`);
      if (answer.ok) return [host, robots(await answer.text())];
      await answer.body?.cancel();
    } catch { /* As if there were none. */ }
    return [host, () => true];
  })));
  const known = new Set<string>(), waiting: Found[] = [], opened = new Map<string, number>(), dead: Found[] = [];
  let pages = 0, read = 0, errors = 0;
  const add = (address: string, from?: string) => {
    const url = new URL(address);
    // Only plain pages: a query can search or buy something, and an API isn't a page.
    if (!/^https?:$/.test(url.protocol) || url.port || url.username || !hosts.has(url.hostname) || url.search || url.pathname.length > MAX_PATH ||
        ASSET.test(url.pathname) || /^\/(?:api|cdn-cgi)\//.test(url.pathname) || !allowed.get(url.hostname)!(url.pathname)) return;
    url.protocol = "https:"; url.hash = "";
    if (known.has(url.href) || known.size >= MAX_KNOWN) return;
    known.add(url.href);
    waiting.push({ url, ...(from === undefined ? {} : { from }), order: shuffle(`${today} ${url.href}`) });
  };
  /** The next page of the group that was opened least, so that each kind of page gets its share. */
  const next = (): Found | undefined => {
    let best = -1, least = Infinity;
    waiting.forEach((page, i) => {
      const seen = opened.get(group(page.url.pathname)) ?? 0;
      if (seen < least || (seen === least && page.order < waiting[best]!.order)) { best = i; least = seen; }
    });
    const page = waiting.splice(best, 1)[0];
    if (page) opened.set(group(page.url.pathname), least + 1);
    return page;
  };
  const gone = (answer: Response) => answer.status === 404 || answer.status === GONE;
  const visit = async (page: Found) => {
    try {
      const answer = await open(page.url.href);
      errors = answer.status === 429 || answer.status >= 500 ? errors + 1 : 0;
      if (answer.ok && answer.headers.get("content-type")?.toLowerCase().startsWith("text/html")) {
        const found = await links(answer, page.url.href);
        read++;
        for (const address of found) add(address, page.url.pathname);
        return;
      }
      await answer.body?.cancel();
      const to = answer.headers.get("location");
      if (answer.status >= 300 && answer.status < 400 && to) add(new URL(to, page.url).href, page.from);
      // A home page that isn't there has no link to it: some hostnames only serve files.
      else if (gone(answer) && page.from !== undefined) dead.push(page);
    } catch { errors++; }
  };

  for (const host of hosts) add(`https://${host}/`);
  while (waiting.length && pages < MAX_PAGES && errors < MAX_ERRORS && now() < until) {
    const batch = Array.from({ length: Math.min(AT_ONCE, MAX_PAGES - pages) }, next).filter((p) => p !== undefined);
    pages += batch.length;
    await Promise.all(batch.map(visit));
  }
  if (!read) { console.warn({ event: "links_unchecked", service: site.root }); return undefined; }
  const broken: MissingPage[] = [];
  for (const { url, from } of dead.slice(0, MAX_FOUND)) {
    // Once more: a deploy can take a page away for a moment.
    try {
      const answer = await open(url.href);
      await answer.body?.cancel();
      if (gone(answer)) broken.push({ id: await pageId(url.hostname, url.pathname), host: url.hostname, route: readable(url.pathname), from: readable(from!),
        ...(answer.status === GONE ? { gone: true } : {}) });
    } catch { /* Tomorrow shows. */ }
  }
  console.log({ event: "links_checked", service: site.root, pages, broken: broken.length, left: waiting.length });
  return broken;
}
