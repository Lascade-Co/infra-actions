import { afterEach, expect, it, vi } from "vitest";
import type { EdgeHost } from "../../src/monitoring/types.js";
import { sendTraffic, trafficMetrics } from "../src/traffic.js";
import type { EdgeObservation } from "../src/types.js";

const min = 60_000, shop = "shop.example.test", brand = "brand.example.test";
/** The cron at 10:05 judges the minute from 10:02 to 10:03. */
const at = Date.UTC(2026, 0, 12, 10, 5), settled = Date.UTC(2026, 0, 12, 10, 2);
const host = (name: string, counts: Partial<EdgeHost> = {}): EdgeHost => ({ name, ok: 0, app4xx: 0, blocked: 0, rateLimited: 0, aborted: 0, failed: 0, topRoutes: [], ...counts });
const seen = (hosts: EdgeHost[], minute = settled, quality: EdgeObservation["payload"]["quality"] = "complete", service = shop): EdgeObservation =>
  ({ v: 1, kind: "edge", id: `edge:${minute}`, service, node: service, at: minute + min, payload: { minute, quality, hosts } });
/** [service, metric, host, value, time] of every point. */
const points = (body: object | null) => ((body as { resourceMetrics: any[] } | null)?.resourceMetrics ?? []).flatMap((r) => r.scopeMetrics[0].metrics.flatMap((m: any) =>
  m.gauge.dataPoints.map((p: any) => [r.resource.attributes[0].value.stringValue, m.name, p.attributes[0].value.stringValue, Number(p.asInt), Number(p.timeUnixNano) / 1e6])));
const env = { ONEUPTIME_ORIGIN: "https://status.example.test", TELEMETRY_OTLP_TOKEN: "synthetic-telemetry-token" };
afterEach(() => { vi.unstubAllGlobals(); });

it("counts the requests, server errors and rejected requests of each hostname in the newest settled minute", () => {
  const recent = [seen([host(shop, { ok: 90, app4xx: 5, blocked: 1, rateLimited: 1, aborted: 1, failed: 2 }), host(brand, { ok: 7 })]), seen([host(shop, { ok: 1000 })], settled - min)];
  expect(points(trafficMetrics(recent, at))).toEqual([
    [shop, "site.requests", shop, 100, settled + min], [shop, "site.requests", brand, 7, settled + min],
    [shop, "site.errors", shop, 2, settled + min], [shop, "site.errors", brand, 0, settled + min],
    [shop, "site.rejected", shop, 5, settled + min], [shop, "site.rejected", brand, 0, settled + min]]);
});

it("still counts a website's 404s as rejected", () => {
  expect(points(trafficMetrics([seen([host(shop, { ok: 90, notFound: 60, app4xx: 5 })])], at)).map((p) => p[3])).toEqual([95, 0, 65]);
});

it("draws a quiet minute as zero and leaves one that could not be read out", () => {
  expect(points(trafficMetrics([seen([host(shop)], settled, "idle")], at)).map((p) => p[3])).toEqual([0, 0, 0]);
  expect(trafficMetrics([seen([], settled, "unknown")], at)).toBeNull();
  expect(trafficMetrics([], at)).toBeNull();
});

it("names a Worker's service as people know it", () => {
  expect(points(trafficMetrics([seen([host(brand, { ok: 1 })], settled, "complete", "mail-engine.worker.internal")], at))[0]![0]).toBe("mail-engine");
});

it("sends them with the token to OneUptime's own address only, once", async () => {
  const fetch = vi.fn(async (_url: URL, _init: RequestInit) => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetch);
  expect(await sendTraffic(env, [seen([host(shop, { ok: 1 })])], at)).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0]!;
  expect(String(url)).toBe("https://status.example.test/otlp/v1/metrics");
  expect(init).toMatchObject({ method: "POST", redirect: "manual", headers: { "x-oneuptime-token": "synthetic-telemetry-token", "content-type": "application/json" } });
});

it("reports a failure without throwing, and sends nothing without a token or an https address", async () => {
  const recent = [seen([host(shop, { ok: 1 })])];
  const fetch = vi.fn(async () => { throw new Error("synthetic outage"); });
  vi.stubGlobal("fetch", fetch);
  expect(await sendTraffic(env, recent, at)).toBe(false);
  fetch.mockClear();
  expect(await sendTraffic({ ...env, TELEMETRY_OTLP_TOKEN: undefined }, recent, at)).toBe(true);
  expect(await sendTraffic({ ...env, ONEUPTIME_ORIGIN: "http://status.example.test" }, recent, at)).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});
