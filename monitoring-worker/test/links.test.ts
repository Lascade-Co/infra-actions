import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT, brokenLinks, linksDue, robots, type ReadLinks } from "../src/links.js";
import { judgeMissing, mergeMissing, pageId } from "../src/missing-pages.js";
import type { MissingPage, ServiceTarget, Settings } from "../src/types.js";

const min = 60_000, host = "www.example.test", at = Date.UTC(2027, 0, 12, 4);
const settings: Settings = { checks: { http_4xx_spike: { enabled: true, severity: "minor" } }, diagnostics: {}, incident: { recovery_minutes: 30 } };
const site = (root = "site.worker.internal", ...names: string[]): ServiceTarget =>
  ({ root, settings, hosts: (names.length ? names : [host]).map((name) => ({ name, zoneTag: "a".repeat(32) })) });

/** A page is its links, or a status, or `>` and where it redirects to. Anything else is a 404. */
type Pages = Record<string, string[] | number | string | (() => string[] | number | string)>;
/** The Worker's own reader needs its runtime (test/coordinator.test.ts). This one reads plain attributes only. */
const links: ReadLinks = async (page, url) => [...(await page.text()).matchAll(/href="([^"]*)"/g)].map((m) => new URL(m[1]!, url).href);
function web(pages: Pages) {
  const asked: string[] = [];
  return { asked, get: async (address: string) => {
    const url = new URL(address);
    expect(url.protocol).toBe("https:");
    const name = url.hostname === host ? url.pathname : url.hostname + url.pathname;
    asked.push(name);
    const known = pages[name], page = typeof known === "function" ? known() : known ?? 404;
    if (typeof page === "number") return new Response(null, { status: page });
    if (typeof page === "string") return page.startsWith(">") ? new Response(null, { status: 307, headers: { location: page.slice(1) } }) : new Response(page);
    return new Response(page.map((href) => `<a href="${href}">x</a>`).join(""), { headers: { "content-type": "text/html; charset=utf-8" } });
  } };
}
async function check(pages: Pages, target = site(), when = at) {
  const { asked, get } = web(pages);
  const broken = await brokenLinks(target, when, get, links);
  return { asked, broken: broken?.map(({ id: _id, host: name, ...page }) => ({ ...page, ...(name === host ? {} : { host: name }) })) };
}
let logged: unknown[] = [];
beforeEach(() => { logged = []; for (const name of ["log", "warn"] as const) vi.spyOn(console, name).mockImplementation((w) => { logged.push(w); }); });
afterEach(() => { vi.restoreAllMocks(); });

describe("which links are broken", () => {
  it("those that lead to a 404 or 410, with the page that has the link", async () => {
    const { broken } = await check({ "/": ["/about", "/cookie-policy"], "/about": ["/", "/team/", "https://www.example.test/old#top"], "/old": 410 });
    expect(broken).toHaveLength(3);
    expect(broken).toEqual(expect.arrayContaining([{ route: "/cookie-policy", from: "/" }, { route: "/team/", from: "/about" }, { route: "/old", from: "/about", gone: true }]));
    expect(logged).toEqual([{ event: "links_checked", service: "site.worker.internal", pages: 5, broken: 3, left: 0 }]);
  });

  it("follows a redirect to where it leads", async () => {
    expect((await check({ "/": ">/en", "/en": ["/blog"], "/blog": ">/news", "/news": 404 })).broken).toEqual([{ route: "/news", from: "/en" }]);
    // To another site, such as a sign-in.
    expect((await check({ "/": ["/account"], "/account": ">https://login.example.test/" })).broken).toEqual([]);
  });

  it("not a page that is back a moment later, nor one that fails or is refused", async () => {
    let n = 0;
    expect((await check({ "/": ["/deploying", "/error", "/members"], "/deploying": () => n++ ? [] : 404, "/error": 500, "/members": 403 })).broken).toEqual([]);
  });

  it("not the home page itself, which nothing links to", async () => {
    const { broken } = await check({ "/": ["/a"], "/a": [], "files.example.test/": 404 }, site("site.worker.internal", host, "files.example.test"));
    expect(broken).toEqual([]);
  });

  it("hides ids in both addresses", async () => {
    expect((await check({ "/": ["/u/aB3xKq9ZpQ"], "/u/aB3xKq9ZpQ": ["/order/710033390"] })).broken).toEqual([{ route: "/order/{id}", from: "/u/{id}" }]);
  });
});

describe("what it opens", () => {
  it("only plain pages of the site, each once", async () => {
    const { asked } = await check({ "/": ["/a", "/a#part", "/a", "/search?q=rome", "/api/v1/cars", "/_next/static/x.js", "/app.css", "mailto:a@example.test", "tel:1",
      "https://elsewhere.test/", "http://www.example.test/b", "https://www.example.test:8443/c"], "/a": ["/"], "/b": [] });
    expect(asked.sort()).toEqual(["/", "/a", "/b", "/robots.txt"]);
  });

  it("not what robots.txt asks to leave alone", async () => {
    expect((await check({ "/robots.txt": "User-agent: *\nDisallow: /search/\n", "/": ["/search/rome", "/a"], "/a": [] })).asked).not.toContain("/search/rome");
  });

  it("some of every kind of page, and others every day", async () => {
    const cars = Array.from({ length: 2_000 }, (_, i) => `/car-hire-${i}`), posts = Array.from({ length: 400 }, (_, i) => `/blog/post-${i}`);
    const pages: Pages = Object.fromEntries([["/", [...cars, ...posts, "/about", "/gone"]], ...[...cars, ...posts, "/about"].map((p): [string, string[]] => [p, []])]);
    const today = await check(pages), tomorrow = await check(pages, site(), at + 24 * 60 * min);
    const opened = ({ asked }: typeof today, start: string) => asked.filter((p) => p.startsWith(start));
    expect(today.broken).toEqual([{ route: "/gone", from: "/" }]);
    expect(today.asked).toHaveLength(302); // robots.txt, 300 pages, and the broken one once more.
    for (const start of ["/car-hire-", "/blog/"]) {
      expect(opened(today, start).length).toBeGreaterThan(140);
      expect(opened(today, start).filter((p) => tomorrow.asked.includes(p)).length).toBeLessThan(100);
    }
  });

  it("leaves a failing site alone after a few errors, and says when it saw nothing", async () => {
    const { asked, broken } = await check({ "/": Array.from({ length: 50 }, (_, i) => `/p${i}`), ...Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`/p${i}`, 429])) });
    expect(broken).toEqual([]);
    expect(asked.length).toBeLessThan(12);
    logged = [];
    expect((await check({ "/": 403 })).broken).toBeUndefined();
    expect(await brokenLinks(site(), at, async () => { throw new Error("offline"); }, links)).toBeUndefined();
    expect(logged).toEqual(Array(2).fill({ event: "links_unchecked", service: "site.worker.internal" }));
  });

  it("stops in time on a slow site", async () => {
    let clock = 0;
    const { asked, get } = web({ "/": Array.from({ length: 50 }, (_, i) => `/p${i}`), ...Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`/p${i}`, []])) });
    await brokenLinks(site(), at, async (url) => { clock += 10_000; return get(url); }, links, () => clock);
    expect(asked.length).toBeLessThan(30);
  });

  it("says who it is", () => expect(AGENT).toContain("link check"));
});

it("reads robots.txt like a crawler", () => {
  const may = robots(["User-agent: Googlebot", "Disallow: /", "", "User-agent: other", "User-agent: *", "Disallow: /cars/ # deals", "Allow: /cars/help", "Disallow: /*/print$", "Disallow:", "Sitemap: https://x.test/s.xml"].join("\n"));
  expect(["/", "/cars", "/cars/help", "/a/print/2"].filter(may)).toHaveLength(4);
  expect(["/cars/", "/cars/rome", "/a/print"].filter(may)).toEqual([]);
  expect(robots("")("/x")).toBe(true);
  expect(robots("User-agent: *\nDisallow: /")("/")).toBe(false);
});

it("gives each website with the check one turn a day, five minutes apart", () => {
  const off: ServiceTarget = { ...site("a-off.worker.internal"), settings: { ...settings, checks: {} } };
  const targets = [site("c.worker.internal"), site("a.worker.internal"), site("api.example.test"), off, site("b.worker.internal")];
  const turns = Array.from({ length: 1440 }, (_, i) => [i, linksDue(targets, Date.UTC(2027, 0, 12) + i * min)?.root] as const).filter(([, root]) => root);
  expect(turns).toEqual([[240, "a.worker.internal"], [245, "b.worker.internal"], [250, "c.worker.internal"]]);
});

it("is one report with what visitors showed of the same page", async () => {
  const id = await pageId(host, "/help"), seen: MissingPage = { id, host, route: "/help", worked: "2027-01-09" }, other: MissingPage = { id: "b".repeat(16), host, route: "/b", worked: "2027-01-10" };
  const all = mergeMissing([other, seen], [{ id, host, route: "/help", from: "/" }]);
  expect(all).toEqual([other, { ...seen, from: "/" }]);
  const { fresh, reported } = judgeMissing({}, all, at);
  expect(fresh!.missing.map((p) => p.route)).toEqual(["/help", "/b"]);
  expect(judgeMissing(reported, [{ id, host, route: "/help", from: "/" }], at + 24 * 60 * min).fresh).toBeNull();
});
