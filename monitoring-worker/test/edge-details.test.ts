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
type Missing = [host: string, path: string, clientIP: string, count: number];
function provider(routes: Route[], missing: Missing[] = []) {
  const calls: GraphQLRequest[] = [];
  return { calls, send: async (request: GraphQLRequest) => {
    calls.push(request);
    return Response.json({ data: { viewer: { z0: [{
      routes: routes.map(([clientRequestHTTPHost, clientRequestPath, edgeResponseStatus, count]) => ({ count, dimensions: { clientRequestHTTPHost, clientRequestPath, edgeResponseStatus } })),
      missing: missing.map(([clientRequestHTTPHost, clientRequestPath, clientIP, count]) => ({ count, dimensions: { clientRequestHTTPHost, clientRequestPath, clientIP } })),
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
  const routes = (missing: Missing[], ...more: Route[]): Route[] => [...missing.map(([h, p, , n]): Route => [h, p, 404, n]), ...more];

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
});
