import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ajv } from "ajv";
import { readFileSync } from "node:fs";
import { initialState, reduceEdgeBatch, type Effect, type ServiceState } from "../src/episodes.js";
import { findMissingPages, judgeMissing, readable } from "../src/missing-pages.js";
import type { EdgeObservation, GraphQLRequest, MissingPage, ServiceTarget, Settings } from "../src/types.js";

const min = 60_000, root = "site.worker.internal", host = "www.example.test", zoneTag = "a".repeat(32);
/** The cron. One zone alone is read in the first minute of every ten. */
const at = Date.UTC(2027, 0, 12, 10), end = at - 2 * min;
const settings: Settings = { checks: { http_4xx_spike: { enabled: true, severity: "minor" } }, diagnostics: {}, incident: { recovery_minutes: 30 } };
const target: ServiceTarget = { root, settings, hosts: [{ name: host, zoneTag }] };
const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
const ago = (minutes: number) => iso(end - minutes * min);

const observation = (minute = end - min, ok = 1, service = root): EdgeObservation => ({ v: 1, kind: "edge", node: service, service, id: `edge:${minute}`, at: minute + min,
  payload: { minute, quality: ok ? "complete" : "idle", hosts: [{ name: host, ok, app4xx: 0, failed: 0, blocked: 0, rateLimited: 0, aborted: 0, topRoutes: [] }] } });

interface Site {
  /** [path, minutes ago] */
  missing?: [string, number][];
  lately?: [string, number][];
  /** [path, day] */
  before?: [string, string][];
  /** Days on which a made-up address got a page, without and with a dot in it. */
  madeUp?: { page?: string[]; file?: string[] };
  /** [path, address] */
  linked?: [string, string][];
  /** Queries that Cloudflare refuses, by name. */
  refuse?: string[];
}
function cloudflare({ missing = [], lately = [], before = [], linked = [], madeUp = {}, refuse = [] }: Site) {
  const calls: GraphQLRequest[] = [];
  const rows = <T>(list: T[], of: (v: T) => object) => list.map((v) => ({ count: 1, dimensions: { clientRequestHTTPHost: host, ...of(v) } }));
  return { calls, asked: () => calls.map((c) => /^query (\w+)/.exec(c.query)![1]), send: async (request: GraphQLRequest) => {
    calls.push(request);
    if (refuse.some((name) => request.query.startsWith(`query ${name}(`))) return Response.json({ data: null, errors: [{ message: "no access to the field" }] });
    const only = (filter: unknown) => { const paths = (filter as { clientRequestPath_in?: string[] } | undefined)?.clientRequestPath_in; return ([path]: [string, unknown]) => !paths || paths.includes(path); };
    const v = request.variables;
    return Response.json({ errors: null, data: { viewer: { zones: [{
      missing: rows(missing, ([clientRequestPath, m]) => ({ clientRequestPath, datetimeMinute: ago(m) })),
      lately: rows(lately.filter(only(v["lately"])), ([clientRequestPath, m]) => ({ clientRequestPath, datetimeMinute: ago(m) })),
      before: rows(before.filter(only(v["before"])), ([clientRequestPath, date]) => ({ clientRequestPath, date })),
      page: rows(madeUp.page ?? [], (date) => ({ date })), file: rows(madeUp.file ?? [], (date) => ({ date })),
      linked: rows(linked.filter(only(v["linked"])), ([clientRequestPath, clientIP]) => ({ clientRequestPath, clientIP })),
    }] } } });
  } };
}
async function find(site: Site, when = at, targets = [target]): Promise<Omit<MissingPage, "id" | "host">[] | undefined> {
  const obs = [observation(end - 2 * min), observation()];
  await findMissingPages(obs, targets, when, cloudflare(site).send);
  expect(obs[0]!.payload.missing).toBeUndefined();
  return obs[1]!.payload.missing?.map(({ id, host: name, ...page }) => { expect(id).toMatch(/^[0-9a-f]{16}$/); expect(name).toBe(host); return page; });
}
let warnings: unknown[] = [];
beforeEach(() => { warnings = []; vi.spyOn(console, "warn").mockImplementation((w) => { warnings.push(w); }); });
afterEach(() => { vi.restoreAllMocks(); });

describe("which 404s count", () => {
  it("a page that used to answer, on its first 404 and whoever asked", async () => {
    expect(await find({ missing: [["/blog/best-beaches", 3]], before: [["/blog/best-beaches", "2027-01-02"], ["/blog/best-beaches", "2027-01-09"]] }))
      .toEqual([{ route: "/blog/best-beaches", worked: "2027-01-09" }]);
  });

  it("not a page that never was, however many ask for it", async () => {
    expect(await find({ missing: Array.from({ length: 200 }, (_, i): [string, number] => [`/made-up/${i}`, i % 20]) })).toBeUndefined();
  });

  it("a page that stopped within these minutes, and not one that works again", async () => {
    expect(await find({ missing: [["/gone", 2], ["/back", 9], ["/unclear", 5]], lately: [["/gone", 8], ["/back", 4], ["/unclear", 5]],
      before: [["/back", "2027-01-09"], ["/unclear", "2027-01-09"]] })).toEqual([{ route: "/gone", worked: "2027-01-12" }]);
  });

  it("a page that our own site links to, once two addresses came that way", async () => {
    const missing: [string, number][] = [["/guides/rome", 1]];
    expect(await find({ missing, linked: [["/guides/rome", "192.0.2.1"]] })).toBeUndefined();
    expect(await find({ missing, linked: [["/guides/rome", "192.0.2.1"], ["/guides/rome", "192.0.2.2"]] })).toEqual([{ route: "/guides/rome", linked: 2 }]);
  });

  it("not a scan that says it comes from our own site", async () => {
    const list = Array.from({ length: 12 }, (_, i) => `/plugin/${i}`);
    expect(await find({ missing: list.map((p) => [p, 1]), linked: ["192.0.2.1", "192.0.2.2"].flatMap((ip) => list.map((p): [string, string] => [p, ip])) })).toBeUndefined();
  });

  it("not the files that browsers ask for by themselves, unless they used to be there", async () => {
    const paths = ["/favicon.ico", "/apple-touch-icon-120x120-precomposed.png", "/.well-known/change-password"];
    const site: Site = { missing: paths.map((p) => [p, 1]), linked: paths.flatMap((p): [string, string][] => [[p, "192.0.2.1"], [p, "192.0.2.2"]]) };
    expect(await find(site)).toBeUndefined();
    expect(await find({ ...site, before: [["/favicon.ico", "2027-01-09"]] })).toEqual([{ route: "/favicon.ico", worked: "2027-01-09" }]);
  });

  it("not an address that answered while the site answered made-up ones too", async () => {
    const before: [string, string][] = [["/contact-us", "2026-12-20"], ["/old.webp", "2026-12-22"], ["/guide", "2026-12-22"]];
    const site: Site = { missing: before.map(([p]) => [p, 1]), before };
    expect(await find({ ...site, madeUp: { page: ["2026-12-18", "2026-12-21"], file: ["2027-01-11"] } })).toEqual([{ route: "/guide", worked: "2026-12-22" }]);
    // The same day proves nothing either, and a made-up page says nothing about files.
    expect(await find({ ...site, madeUp: { page: ["2026-12-22"] } })).toEqual([{ route: "/old.webp", worked: "2026-12-22" }]);
    // Not even within these minutes.
    expect(await find({ missing: [["/gone", 2]], lately: [["/gone", 8]], madeUp: { page: ["2027-01-12"] } })).toBeUndefined();
    // A link of our own is a broken link all the same.
    expect(await find({ ...site, madeUp: { page: ["2026-12-22"], file: ["2026-12-22"] }, linked: [["/guide", "192.0.2.1"], ["/guide", "192.0.2.2"]] }))
      .toEqual([{ route: "/guide", linked: 2 }]);
  });

  it("but one that people came to on five days or more", async () => {
    const on = (days: number) => Array.from({ length: days }, (_, i): [string, string] => ["/about", `2026-12-${15 + i}`]);
    const madeUp = { page: ["2027-01-02"] };
    expect(await find({ missing: [["/about", 1]], before: on(4), madeUp })).toBeUndefined();
    expect(await find({ missing: [["/about", 1]], before: on(5), madeUp })).toEqual([{ route: "/about", worked: "2026-12-19" }]);
  });

  it("an API only when it says nothing but 404 for a while", async () => {
    const before: [string, string][] = [["/api/extras", "2027-01-11"]];
    const missing = (...minutes: number[]) => minutes.map((m): [string, number] => ["/api/extras", m]);
    expect(await find({ missing: missing(1, 4), before })).toBeUndefined();
    expect(await find({ missing: missing(1, 1, 1), before })).toBeUndefined();
    expect(await find({ missing: missing(1, 4, 9), before, lately: [["/api/extras", 12]] })).toBeUndefined();
    expect(await find({ missing: missing(1, 4, 9), before })).toEqual([{ route: "/api/extras", worked: "2027-01-11" }]);
    expect(await find({ missing: missing(1, 4, 9) })).toBeUndefined();
  });

  it("not a build's own files, nor paths that only scans ask for", async () => {
    const paths = ["/_next/static/chunks/main-3f2a.js", "/assets/app.css", "/app.js.map", "/.env", "/index.php", "/wp-json", "/cdn-cgi/rum"];
    const api = cloudflare({ missing: paths.map((p) => [p, 1]), before: paths.map((p) => [p, "2027-01-09"]) });
    const obs = [observation()];
    await findMissingPages(obs, [target], at, api.send);
    expect(obs[0]!.payload.missing).toBeUndefined();
    expect(api.asked()).toEqual(["MissingPages"]);
  });
});

describe("what it asks Cloudflare", () => {
  const site: Site = { missing: [["/gone", 1]], before: [["/gone", "2027-01-09"]] };

  it("asks for opened pages of the 20 minutes, and for their 30 days before", async () => {
    const api = cloudflare(site);
    await findMissingPages([observation()], [target], at, api.send);
    expect(api.asked()).toEqual(["MissingPages", "WorkedBefore", "OwnLinks", "MadeUp"]);
    const [first, second, third, fourth] = api.calls.map((c) => c.variables as Record<string, Record<string, unknown>>);
    const base = { requestSource: "eyeball", clientRequestHTTPMethodName: "GET", AND: [{ OR: [{ clientRequestHTTPHost: host }] }] };
    expect(first).toEqual({ zone: zoneTag, missing: { ...base, edgeResponseStatus: 404, datetime_geq: ago(20), datetime_lt: ago(0) } });
    const these = { ...base, clientRequestPath_in: ["/gone"] };
    expect(second!["before"]).toEqual({ ...these, edgeResponseStatus_in: [200, 304], datetime_geq: ago(20 + 30 * 24 * 60), datetime_lt: ago(20) });
    expect(second!["lately"]).toEqual({ ...these, edgeResponseStatus_in: [200, 304], datetime_geq: ago(20), datetime_lt: ago(0) });
    expect(third!["linked"]).toEqual({ ...these, edgeResponseStatus: 404, clientRefererHost_in: [host], datetime_geq: ago(24 * 60), datetime_lt: ago(0) });
    const madeUp = { ...base, edgeResponseStatus: 200, datetime_geq: ago(30 * 24 * 60), datetime_lt: ago(0),
      OR: ["/wp-admin%", "/wp-json%", "/wp-includes%", "/.env%", "/.git/%", "%.php"].map((like) => ({ clientRequestPath_like: like })) };
    expect(fourth!["page"]).toEqual({ ...madeUp, clientRequestPath_notlike: "%.%" });
    expect(fourth!["file"]).toEqual({ ...madeUp, clientRequestPath_like: "%.%" });
    // Days only: a scan has more made-up addresses than one answer holds.
    expect(api.calls[3]!.query).not.toContain("clientRequestPath");
  });

  it("asks about made-up addresses only for a page that answered before, and does without if that is refused", async () => {
    const api = cloudflare({ missing: [["/never", 1]] });
    await findMissingPages([observation()], [target], at, api.send);
    expect(api.asked()).toEqual(["MissingPages", "WorkedBefore", "OwnLinks"]);
    expect(await find({ ...site, refuse: ["MadeUp"] })).toEqual([{ route: "/gone", worked: "2027-01-09" }]);
    expect(warnings).toEqual([{ event: "missing_pages_unavailable", part: "MadeUp", problem: "query" }]);
  });

  it("reads each website once in ten minutes, each in its own minute, and no server or website without the check", async () => {
    const other: ServiceTarget = { root: "other.worker.internal", settings, hosts: [{ name: "other.example.test", zoneTag: "b".repeat(32) }] };
    const server: ServiceTarget = { root: "api.example.test", settings, hosts: [{ name: "api.example.test", zoneTag: "c".repeat(32) }] };
    const off: ServiceTarget = { root: "off.worker.internal", settings: { ...settings, checks: {} }, hosts: [{ name: "off.example.test", zoneTag: "d".repeat(32) }] };
    const api = cloudflare({});
    for (let i = 0; i < 20; i++) await findMissingPages([observation()], [target, other, server, off], at + i * min, api.send);
    expect(api.calls.map((c) => (c.variables["zone"] as string)[0])).toEqual(["a", "b", "a", "b"]);
  });

  it("still finds pages that used to work where Cloudflare refuses the referrer", async () => {
    expect(await find({ ...site, refuse: ["OwnLinks"] })).toEqual([{ route: "/gone", worked: "2027-01-09" }]);
    expect(warnings).toEqual([{ event: "missing_pages_unavailable", part: "OwnLinks", problem: "query" }]);
  });

  it("reports nothing it couldn't check, and never fails", async () => {
    const linked: [string, string][] = [["/gone", "192.0.2.1"], ["/gone", "192.0.2.2"]];
    expect(await find({ ...site, linked, refuse: ["WorkedBefore"] })).toBeUndefined();
    const obs = [observation()];
    await findMissingPages(obs, [target], at, async () => { throw new Error("offline"); });
    expect(obs[0]!.payload.missing).toBeUndefined();
  });
});

it("shows a page's words and hides ids, tokens and addresses", () => {
  for (const path of ["/", "/blog/10-best-beaches-in-south-goa-2027", "/de/reise/Rom", "/images/hero.png", "/.well-known/security.txt", "/car-rental/LAX/"]) expect(readable(path)).toBe(path);
  expect(readable("/order/710033390")).toBe("/order/{id}");
  expect(readable("/u/someone@example.test/edit")).toBe("/u/{id}/edit");
  expect(readable("/reset/550e8400-e29b-41d4-a716-446655440000")).toBe("/reset/{id}");
  expect(readable("/s/aB3xKq9ZpQ")).toBe("/s/{id}");
  expect(readable("/t/%73ecret")).toBe("/t/{id}");
  expect(readable(`/x/${"k".repeat(40)}`)).toBe("/x/{id}");
});

describe("reporting", () => {
  const page = (id: string, extra: Partial<MissingPage> = {}): MissingPage => ({ id: id.repeat(16), host, route: `/${id}`, worked: "2027-01-09", ...extra });
  const day = 24 * 60 * min;

  it("reports a page once, and again only after it worked on a later day", () => {
    const first = judgeMissing(undefined, [page("a")], at);
    expect(first.fresh).toEqual({ missing: [{ host, route: "/a", worked: "2027-01-09" }], more: 0 });
    expect(judgeMissing(first.reported, [page("a")], at + day).fresh).toBeNull();
    expect(judgeMissing(first.reported, [page("a", { worked: "2027-01-12" })], at + day).fresh).toBeNull(); // It broke that day.
    expect(judgeMissing(first.reported, [page("a", { worked: "2027-01-14" })], at + 3 * day).fresh).not.toBeNull();
  });

  it("lists ten pages, our own broken links first, and remembers a bounded number for 31 days", () => {
    const many = Array.from({ length: 1_200 }, (_, i): MissingPage => ({ id: i.toString(16).padStart(16, "0"), host, route: `/${i}`, worked: "2027-01-09" }));
    const { fresh, reported } = judgeMissing(undefined, [...many, page("f", { linked: 3 })], at);
    expect(fresh!.missing).toHaveLength(10);
    expect(fresh!.missing[0]).toMatchObject({ route: "/f", linked: 3 });
    expect(fresh!.more).toBe(1_191);
    expect(Object.keys(reported)).toHaveLength(1_000);
    expect(Object.keys(judgeMissing(reported, [page("e")], at + 32 * day).reported)).toEqual(["e".repeat(16)]);
  });

  /** Runs one observation a minute; `pages` maps a minute to what was found in it. */
  function run(minutes: number, pages: Record<number, MissingPage[]>, from: ServiceState = initialState(root, "live", true), ok: (m: number) => number = () => 5, start = 0) {
    const effects: Effect[] = [];
    let state = from;
    for (let m = start; m < start + minutes; m++) {
      const obs = observation(at + m * min, ok(m));
      if (pages[m]) obs.payload.missing = pages[m]!;
      const next = reduceEdgeBatch(state, { recent: [obs], baseline: [] }, settings);
      state = next.state; effects.push(...next.effects);
    }
    return { state, effects, kinds: effects.map((e) => `${(e.at - at) / min - 1} ${e.kind}${e.kind === "note" ? ` ${e.reason}` : ""}`) };
  }

  it("opens a minor incident with one message, and closes it by itself", () => {
    const { kinds, effects, state } = run(50, { 3: [page("a")], 13: [page("a")] });
    expect(kinds).toEqual(["3 open", "3 page", "4 note recovered", "34 resolve"]);
    expect(effects[1]).toMatchObject({ kind: "page", severity: "minor", callAt: null, signals: [{ key: "missing_page", evidence: { missing: [{ route: "/a" }] } }] });
    // Neither the address nor its hash's source is kept.
    expect(JSON.stringify(state)).not.toContain("/a\"");
    expect(Object.keys(state.missing!)).toEqual(["a".repeat(16)]);
  });

  it("adds a further page to the open incident without another message", () => {
    const { effects } = run(20, { 3: [page("a")], 13: [page("a"), page("b")] });
    expect(effects.filter((e) => e.kind === "open" || e.kind === "page")).toHaveLength(2);
    expect(effects.filter((e) => e.kind === "note" && e.signals.some((s) => JSON.stringify(s.evidence).includes("\"/b\"")))).toHaveLength(1);
  });

  it("works on a site so quiet that its newest minute had no requests", () => {
    const { kinds } = run(50, { 3: [page("a")] }, undefined, () => 0);
    expect(kinds.slice(0, 2)).toEqual(["3 open", "3 page"]);
    expect(kinds.at(-1)).toMatch(/resolve$/);
  });

  it("does not take a page for reported when a closure dropped its minute", () => {
    const closed: ServiceState = { ...initialState(root, "live", true), closedAt: at + 10 * min };
    const dropped = run(5, { 3: [page("a")] }, closed);
    expect(dropped.kinds).toEqual([]);
    expect(dropped.state.missing).toBeUndefined();
    expect(run(10, { 12: [page("a")] }, dropped.state, undefined, 10).kinds.slice(0, 2)).toEqual(["12 open", "12 page"]);
  });

  it("fits the event schema", () => {
    const ajv = new Ajv({ strict: false, formats: { uuid: true, "date-time": true } });
    for (const name of ["monitoring", "agent-release", "monitoring-event"]) ajv.addSchema(JSON.parse(readFileSync(`../schema/${name}.schema.json`, "utf8")), name);
    const obs = observation();
    obs.payload.missing = [page("a", { linked: 2, from: "/", gone: true })];
    obs.payload.hosts[0]!.notFound = 1;
    const validate = ajv.getSchema("monitoring-event")!;
    expect(validate(obs), JSON.stringify(validate.errors)).toBe(true);
  });
});
