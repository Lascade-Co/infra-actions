import { readFileSync } from "node:fs";
import { Ajv } from "ajv";
import { describe, expect, it } from "vitest";
import fixture from "../../test/fixtures/monitoring/v1.json" with { type: "json" };
import { describeFailures, routeTemplates } from "../src/edge-details.js";
import { evaluateEdge, rememberEdge, windows } from "../src/edge.js";
import type { EdgeObservation, EdgeRow, GraphQLRequest, ServiceTarget, Settings } from "../src/types.js";

const min = 60_000, week = 7 * 24 * 60 * min;
const minute = Date.UTC(2026, 0, 12, 10);
const root = "shop.example.test", brand = "brand.example.test";
const zoneTag = "a".repeat(32);
const settings = fixture.settings as Settings;
const target: ServiceTarget = { root, settings, hosts: [{ name: root, zoneTag, probeUserAgents: ["HealthCheck/1"] }, { name: brand, zoneTag }] };

const row = (name: string, at: number, edgeStatus: number, count: number): EdgeRow =>
  ({ name, minute: at, edgeStatus, originStatus: edgeStatus, count, sampleInterval: 1 });
/** Five minutes ending with `minute`, all of the traffic in the last one. */
function recent(ok: number, failed: number, app4xx: number, shift = 0): EdgeObservation[] {
  return Array.from({ length: 5 }, (_, i) => {
    const at = minute - shift - (4 - i) * min;
    return windows(i < 4 ? [] : [row(root, at, 200, ok), row(root, at, 503, failed), row(root, at, 404, app4xx)], [target], at, true)[0]!;
  });
}

type Route = [host: string, path: string, status: number, count: number];
type Missing = [host: string, path: string, clientIP: string, count: number, status?: number];
/** Like Cloudflare, it returns at most `limit` rows of each list. */
function provider(routes: Route[], missing: Missing[] = [], limit = 500) {
  const calls: GraphQLRequest[] = [];
  return { calls, send: async (request: GraphQLRequest) => {
    calls.push(request);
    return Response.json({ data: { viewer: { z0: [{
      routes: routes.map(([clientRequestHTTPHost, clientRequestPath, edgeResponseStatus, count]) => ({ count, dimensions: { clientRequestHTTPHost, clientRequestPath, edgeResponseStatus } })),
      rejected: missing.slice(0, limit).map(([clientRequestHTTPHost, clientRequestPath, clientIP, count, edgeResponseStatus = 404]) =>
        ({ count, dimensions: { clientRequestHTTPHost, clientRequestPath, clientIP, edgeResponseStatus } })),
      clients: [...new Set(missing.map(([, , ip]) => ip))].map((clientIP) =>
        ({ count: missing.reduce((n, r) => n + (r[2] === clientIP ? r[3] : 0), 0), dimensions: { clientRequestHTTPHost: root, clientIP } })),
    }] } }, errors: null });
  } };
}
const scan = (ip: string, n: number): Missing[] => Array.from({ length: n }, (_, i) => [root, `/${String.fromCharCode(97 + i % 26)}${String.fromCharCode(97 + Math.floor(i / 26))}/.env`, ip, 1]);
const last = (obs: EdgeObservation[]) => obs.at(-1)!;

describe("route templates", () => {
  it("replaces ids and anything that could identify a person, and keeps endpoints readable", () => {
    const one = (path: string) => routeTemplates([{ path, count: 1 }])[0]!;
    expect(one("/api/ads/v1/inline/hotel/")).toBe("/api/ads/v1/inline/hotel/");
    expect(one("/ships/710033390/")).toBe("/ships/{id}/");
    expect(one("/orders/7")).toBe("/orders/{id}");
    expect(one("/u/someone@example.test/summary")).toBe("/u/{id}/summary");
    expect(one("/u/%73omeone/summary")).toBe("/u/{id}/summary");
    expect(one(`/reset/${"k".repeat(41)}`)).toBe("/reset/{id}");
    expect(one("/files/3f2a9c81d0")).toBe("/files/{id}");
    expect(one("/.env")).toBe("/.env");
    expect(one("/a?email=x")).toBe("/a");
    expect(one("/")).toBe("/");
  });

  it("folds a position holding many different names, but not one that carries much of the traffic", () => {
    const names = ["ann", "bob", "cat", "dan", "eve", "fay", "gus", "hal", "ida"];
    expect(new Set(routeTemplates(names.map((n) => ({ path: `/u/${n}/summary`, count: 1 }))))).toEqual(new Set(["/u/{…}/summary"]));
    expect(routeTemplates([...names.map((n) => ({ path: `/api/${n}`, count: 1 })), { path: "/api/search", count: 30 }]).at(-1)).toBe("/api/search");
  });
});

describe("failure details", () => {
  it("leaves removed pages out everywhere, and 404s on a website", async () => {
    const site: ServiceTarget = { root: "site.worker.internal", settings, hosts: [{ name: "www.example.test", zoneTag }] };
    const five = Array.from({ length: 5 }, (_, i) => windows(i < 4 ? [] : [row("www.example.test", minute, 200, 5), row("www.example.test", minute, 503, 5)], [site], minute - (4 - i) * min, true)[0]!);
    const api = provider([]);
    await describeFailures([...recent(5, 5, 0), ...five], [target, site], api.send);
    const filter = api.calls[0]!.variables["routes0"] as { edgeResponseStatus_notin: number[]; AND: [{ OR: object[] }] };
    expect(filter.edgeResponseStatus_notin).toContain(410);
    expect(filter.AND[0].OR.map((h) => "edgeResponseStatus_neq" in h)).toEqual([false, false, true]);
  });

  it("asks once for hosts that are failing, and adds statuses and routes to the newest minute", async () => {
    const obs = recent(40, 12, 0), before = JSON.stringify(obs.slice(0, 4));
    const { calls, send } = provider([[root, "/api/v3/poll/123456", 502, 5], [root, "/api/v3/poll/98765", 502, 4], [brand, "/api/search/", 503, 3], [root, "/x", 404, 2]]);
    await describeFailures(obs, [target], send);
    expect(calls).toHaveLength(1);
    expect(last(obs).payload.details).toEqual({ minutes: 5,
      statuses: [{ status: 502, count: 9 }, { status: 503, count: 3 }, { status: 404, count: 2 }],
      routes: [{ host: root, route: "/api/v3/poll/{id}", status: 502, count: 9 }, { host: brand, route: "/api/search/", status: 503, count: 3 },
        { host: root, route: "/x", status: 404, count: 2 }] });
    expect(JSON.stringify(obs.slice(0, 4))).toBe(before);
    const sent = JSON.stringify(calls[0]!.variables);
    expect(sent).toContain(new Date(minute - 4 * min).toISOString().replace(".000Z", "Z"));
    expect(sent).toContain(new Date(minute + min).toISOString().replace(".000Z", "Z"));
    expect(sent).toContain("HealthCheck/1");
  });

  it("asks nothing for a healthy service", async () => {
    const { calls, send } = provider([]);
    await describeFailures(recent(400, 2, 9), [target], send);
    await describeFailures(recent(4000, 0, 30), [target], send); // Well under the least share a spike needs.
    await describeFailures([], [target], send);
    expect(calls).toEqual([]);
  });

  it("is only a bonus: any failure leaves the observations as they were", async () => {
    for (const send of [async () => { throw new Error("network"); }, async () => new Response("no", { status: 429 }),
      async () => Response.json({ data: null, errors: [{ message: "x" }] }), async () => new Response("{", { headers: { "content-type": "application/json" } })]) {
      const obs = recent(40, 12, 0), before = JSON.stringify(obs);
      await describeFailures(obs, [target], send);
      expect(JSON.stringify(obs)).toBe(before);
    }
  });

  it("keeps the client address out of what it returns and matches the shared contract", async () => {
    const obs = recent(40, 0, 40);
    await describeFailures(obs, [target], provider([[root, "/x", 404, 40]], scan("192.0.2.7", 30)).send);
    expect(JSON.stringify(obs)).not.toContain("192.0.2");
    const ajv = new Ajv({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
    ajv.addKeyword({ keyword: "x-error", schemaType: "string" });
    ajv.addKeyword({ keyword: "x-enum-descriptions", schemaType: "object" });
    const schema = (name: string) => JSON.parse(readFileSync(new URL(`../../schema/${name}.schema.json`, import.meta.url), "utf8")) as object;
    for (const name of ["monitoring", "agent-release"]) ajv.addSchema(schema(name));
    const valid = ajv.compile(schema("monitoring-event"));
    for (const o of obs) expect(valid(o), JSON.stringify(valid.errors)).toBe(true);
  });
});

describe("scans", () => {
  const spike = (obs: EdgeObservation[]) => evaluateEdge(last(obs), rememberEdge(new Map(), [...obs.slice(0, 4), ...recent(1000, 0, 5, week)]), settings)
    .find((s) => s.key === "http_4xx_spike");
  const routes = (missing: Missing[], ...more: Route[]): Route[] => [...missing.map(([h, p, , n, status = 404]): Route => [h, p, status, n]), ...more];
  /** The given requests against last week's quiet minutes: whether it alerts, and what was found. */
  async function judge(ok: number, missing: Missing[], limit?: number) {
    const app4xx = missing.reduce((n, r) => n + r[3], 0), obs = recent(ok, 0, app4xx), lastWeek = recent(53, 0, 0, week);
    const history = () => rememberEdge(new Map(), [...obs.slice(0, 4), ...lastWeek]);
    const alerts = () => evaluateEdge(last(obs), history(), settings).find((s) => s.key === "http_4xx_spike")?.active;
    const before = alerts();
    await describeFailures(obs, [target], provider(routes(missing), missing, limit).send, lastWeek);
    return { before, after: alerts(), details: last(obs).payload.details };
  }

  it("does not alert when the rise is one address trying many different paths", async () => {
    const obs = recent(1000, 0, 130), missing = scan("192.0.2.7", 120);
    expect(spike(obs)?.active).toBe(true);
    await describeFailures(obs, [target], provider(routes(missing, [root, "/ships/123456/", 404, 10]), missing).send);
    expect(last(obs).payload.details).toMatchObject({ scan: { count: 120, clients: 1 }, routes: [{ route: "/ships/{id}/", status: 404, count: 10 }] });
    expect(spike(obs)?.active).toBe(false);
  });

  it("still alerts on real errors behind a scan, and names them", async () => {
    const obs = recent(1000, 0, 170), missing = [...scan("192.0.2.7", 60), ...scan("192.0.2.8", 40)];
    await describeFailures(obs, [target], provider(routes(missing, [root, "/api/hotel/", 400, 70]), missing).send);
    expect(spike(obs)).toMatchObject({ active: true, evidence: { app4xx: 170, details: { scan: { count: 100, clients: 2 },
      routes: [{ host: root, route: "/api/hotel/", status: 400, count: 70 }] } } });
  });

  it("does not take one client's many ids on one endpoint for a scan", async () => {
    const obs = recent(1000, 0, 130);
    const missing = Array.from({ length: 120 }, (_, i): Missing => [root, `/ships/${710000000 + i}/`, "192.0.2.7", 1]);
    await describeFailures(obs, [target], provider(routes(missing), missing).send);
    expect(last(obs).payload.details?.scan).toBeUndefined();
    expect(spike(obs)?.active).toBe(true);
  });

  const from = (ip: string, paths: string[], status = 404): Missing[] => paths.map((p) => [root, p, ip, 1, status]);
  // The next four have the shapes of real incidents. Each came from one address.
  it("leaves out a crawler that adds a character to every link", async () => {
    const pages = ["/cookie-policy%5C", "/%5C", "/flights%5C", "/privacy-policy%5C", "/hotels%5C", "/about%5C"];
    const missing = [...from("192.0.2.7", [...pages, ...pages, "/cars%5C", "/terms-condition%5C"]), ...from("192.0.2.9", ["/.aws/config"])];
    expect(await judge(80, missing)).toMatchObject({ before: true, after: false, details: { scan: { count: 14, clients: 1 }, clients: 1 } });
  });

  it("leaves out a person trying a few addresses by hand", async () => {
    const missing = from("192.0.2.7", ["/does-not-exist", "/does-not-exist", "/does-not-exist/deeper", "/does-not-exist/deeper", "/ads.txt",
      "/.well-known/apple-app-site-association", "/hotels/st.moritz", "/.well-known/assetlinks.json", "/de", "/app-ads.txt"]);
    expect(await judge(54, missing)).toMatchObject({ before: true, after: false });
  });

  it("leaves out a search for secrets that stays under a few folders", async () => {
    const missing = from("192.0.2.7", [..."abcdefghij".split("").map((c) => `/_next/static/chunks/${c}Qx.js.map`),
      "/api/env", "/api/env", "/api/swagger.json", "/api/graphql", "/api/.env", "/api/.git/config", "/api/config.js"]);
    expect(await judge(56, missing)).toMatchObject({ before: true, after: false });
  });

  it("leaves out a scan that is answered with something other than 404", async () => {
    const missing = from("192.0.2.7", ["/swagger.json", "/env", "/sw.js", "/settings.json", "/.env", "/login", "/robots.txt", "/build-manifest.json",
      "/asset-manifest.json", "/runtime-config.js", "/settings", "/swagger"], 400);
    expect(await judge(200, missing)).toMatchObject({ before: true, after: false });
  });

  it("leaves out all of a scan that has more paths than one answer holds", async () => {
    const names = Array.from({ length: 700 }, (_, i) => `/x${String.fromCharCode(97 + i % 26, 97 + Math.floor(i / 26))}.php`);
    expect(await judge(560, from("192.0.2.7", names))).toMatchObject({ before: true, after: false, details: { scan: { count: 700, clients: 1 } } });
  });

  it("alerts when visitors meet the same missing pages", async () => {
    const pages = ["/a", "/b", "/c", "/d", "/e", "/f", "/g"];
    const missing = ["192.0.2.1", "192.0.2.2", "192.0.2.3"].flatMap((ip) => from(ip, pages));
    const { after, details } = await judge(200, missing);
    expect({ after, clients: details?.clients, scan: details?.scan }).toEqual({ after: true, clients: 3, scan: undefined });
  });

  it("alerts when a sign-in breaks, whatever the number of endpoints each visitor calls", async () => {
    const calls = Array.from({ length: 16 }, (_, i) => `/${String.fromCharCode(97 + i)}/me/`);
    const missing = ["192.0.2.1", "192.0.2.2", "192.0.2.3"].flatMap((ip) => from(ip, calls, 401));
    expect(await judge(200, missing)).toMatchObject({ after: true, details: { clients: 3 } });
  });

  it("alerts when one caller is refused on a few endpoints, as after a changed key", async () => {
    const missing = Array.from({ length: 40 }, (_, i): Missing => [root, `/api/${["ads", "rates", "places"][i % 3]}/${1000 + i}/`, "192.0.2.7", 1, 401]);
    expect(await judge(200, missing)).toMatchObject({ after: true });
  });

  it("alerts when the whole site is broken, though a crawler makes most of the requests", async () => {
    const missing = [...from("192.0.2.7", ["/a", "/b", "/c", "/d", "/e", "/f", "/g", "/h"]), ...["192.0.2.1", "192.0.2.2", "192.0.2.3"].flatMap((ip) => from(ip, ["/", "/hotels"])),
      ...from("192.0.2.4", Array(20).fill("/flights") as string[])];
    expect(await judge(5, missing)).toMatchObject({ after: true, details: { clients: 5 } });
  });
});

describe("which services are asked about", () => {
  const zone = (i: number) => i.toString(16).padStart(32, "0");
  const big: ServiceTarget = { root: "ads.example.test", settings, hosts: Array.from({ length: 11 }, (_, i) => ({ name: i ? `ads${i}.example.test` : "ads.example.test", zoneTag: zone(i + 1) })) };
  const small: ServiceTarget = { root: "tiny.example.test", settings, hosts: [{ name: "tiny.example.test", zoneTag: zone(99) }] };
  const five = (service: ServiceTarget, ok: number, app4xx: number, shift = 0, failed = 0) => Array.from({ length: 5 }, (_, i) => {
    const at = minute - shift - (4 - i) * min;
    return windows(i < 4 ? [] : service.hosts.flatMap(({ name }) => [row(name, at, 200, ok), row(name, at, 404, app4xx), row(name, at, 503, failed)]), [service], at, true)[0]!;
  });
  const asked = async (recent: EdgeObservation[], baseline: EdgeObservation[]) => {
    const { calls, send } = provider([]);
    await describeFailures(recent, [big, small], send, baseline);
    return calls.map((c) => Object.entries(c.variables).filter(([k]) => k.startsWith("zone")).map(([, v]) => v));
  };

  it("finds room for a small site beside one whose brands fill the request", async () => {
    const [zones] = await asked([...five(big, 30, 10), ...five(small, 60, 15)], [...five(big, 40, 0, week), ...five(small, 60, 0, week)]);
    expect(zones).toHaveLength(6);
    expect(zones).toContain(zone(99));
  });

  it("puts a 4xx rise before failures, which alert without the answer", async () => {
    const [zones] = await asked([...five(big, 30, 0, 0, 5), ...five(small, 60, 15)], [...five(big, 40, 0, week), ...five(small, 60, 0, week)]);
    expect(zones?.[0]).toBe(zone(99));
    expect(zones).toHaveLength(6);
  });

  it("asks nothing about a service that rejected as many a week ago", async () => {
    expect(await asked(five(big, 30, 10), five(big, 30, 10, week))).toEqual([]);
  });

  it("asks again once after a failure, and not after a refusal", async () => {
    for (const [status, times] of [[503, 2], [429, 1]] as const) {
      let calls = 0;
      await describeFailures(five(small, 60, 15), [small], async () => { calls++; return new Response("no", { status }); }, five(small, 60, 0, week));
      expect(calls).toBe(times);
    }
  });
});
