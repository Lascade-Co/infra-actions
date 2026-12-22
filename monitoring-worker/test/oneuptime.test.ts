import { describe, expect, it } from "vitest";
import fixture from "./fixtures/oneuptime.json" with { type: "json" };
import { BUDGET_MS, OneUptimeClient, parseEndpoint, REQUEST_TIMEOUT_MS, retryAfterMs, type Fetch } from "../src/oneuptime.js";

// Contract tests for the HTTP client alone. Every response is a synthetic stub: no network.
const env = fixture.env;
const input = {
  origin: env.ONEUPTIME_ORIGIN, projectId: env.ONEUPTIME_PROJECT_ID, apiKey: env.ONEUPTIME_API_KEY,
  accessClientId: env.ONEUPTIME_ACCESS_CLIENT_ID, accessClientSecret: env.ONEUPTIME_ACCESS_CLIENT_SECRET,
};
const endpoint = parseEndpoint(input)!;
const SECRETS = [env.ONEUPTIME_API_KEY, env.ONEUPTIME_ACCESS_CLIENT_ID, env.ONEUPTIME_ACCESS_CLIENT_SECRET];
const NOW = Date.UTC(2026, 11, 18, 10, 0, 0);

function stub(respond: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: Fetch = async (url, init) => {
    calls.push({ url, init });
    return respond(url, init);
  };
  return { calls, fetch };
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const client = (fetch: Fetch, extra: Partial<ConstructorParameters<typeof OneUptimeClient>[1]> = {}) =>
  new OneUptimeClient(endpoint, { fetch, now: () => NOW, requestTimeoutMs: 200, budgetMs: 2000, ...extra });
const leaks = (value: unknown, extra: string[] = []) => [...SECRETS, ...extra].filter((s) => JSON.stringify(value).includes(s));

describe("OneUptime client", () => {
  it("sends the fixed origin, API key, project and Access headers on every request and never follows a redirect", async () => {
    const { calls, fetch } = stub((url) => url.includes("/get-list?")
      ? json({ count: 0, data: [] })
      : new Response(null, { status: 302, headers: { location: "https://login.example.test/cdn-cgi/access/login" } }));
    const c = client(fetch);
    expect(await c.list("incident", { _id: "i1" }, { _id: true }, 2)).toEqual({ ok: true, value: { rows: [], count: 0 } });
    const redirected = await c.create("incident", { title: "t" });
    expect(redirected).toMatchObject({ ok: false, applied: "no", failure: "redirect", status: 302 });
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.url)).toEqual([
      "https://oneuptime.example.test/api/incident/get-list?skip=0&limit=2",
      "https://oneuptime.example.test/api/incident",
    ]);
    for (const { init } of calls) {
      const h = new Headers(init.headers);
      expect(init.redirect).toBe("manual");
      expect(h.get("ApiKey")).toBe(env.ONEUPTIME_API_KEY);
      expect(h.get("ProjectID")).toBe(env.ONEUPTIME_PROJECT_ID);
      expect(h.get("CF-Access-Client-Id")).toBe(env.ONEUPTIME_ACCESS_CLIENT_ID);
      expect(h.get("CF-Access-Client-Secret")).toBe(env.ONEUPTIME_ACCESS_CLIENT_SECRET);
      expect(h.get("Content-Type")).toBe("application/json");
    }
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      query: { _id: "i1" }, select: { _id: true, createdAt: true }, sort: { createdAt: "ASC" },
    });
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ data: { title: "t" } });
    expect(leaks(redirected)).toEqual([]);
  });

  it("maps 401, 403, 4xx and 429 to definitely not applied and 5xx to unknown, honouring Retry-After", async () => {
    const date = new Date(NOW + 45_000).toUTCString();
    const cases: [Response, object][] = [
      [new Response("denied", { status: 401 }), { applied: "no", failure: "auth", status: 401 }],
      [new Response("<html>Access</html>", { status: 403, headers: { "content-type": "text/html" } }), { applied: "no", failure: "auth", status: 403 }],
      [json({ message: "Invalid API Key" }, 400), { applied: "no", failure: "refused", status: 400 }],
      [json({}, 404), { applied: "no", failure: "refused", status: 404 }],
      [json({}, 429, { "retry-after": "7" }), { applied: "no", failure: "rate_limited", status: 429, retryAfterMs: 7000 }],
      [json({}, 429), { applied: "no", failure: "rate_limited", status: 429, retryAfterMs: 60_000 }],
      [json({}, 500), { applied: "unknown", failure: "server", status: 500 }],
      [new Response("bad gateway", { status: 502 }), { applied: "unknown", failure: "server", status: 502 }],
      [json({}, 503, { "retry-after": date }), { applied: "unknown", failure: "server", status: 503, retryAfterMs: 45_000 }],
      [new Response("", { status: 504 }), { applied: "unknown", failure: "server", status: 504 }],
    ];
    for (const [response, expected] of cases) {
      const { fetch } = stub(() => response);
      const result = await client(fetch).create("incident", { title: "t" });
      expect(result).toEqual({ ok: false, ...expected });
    }
  });

  it("treats HTML, malformed JSON, missing IDs and oversized bodies as unknown without echoing the body", async () => {
    const secretBody = `<html>${env.ONEUPTIME_API_KEY} echo</html>`;
    const big = JSON.stringify({ _id: "i1", pad: "x".repeat(4096) });
    const cases: [() => Response, object][] = [
      [() => new Response(secretBody, { status: 200, headers: { "content-type": "text/html" } }), { failure: "html" }],
      [() => new Response("{not json", { status: 200, headers: { "content-type": "application/json" } }), { failure: "invalid" }],
      [() => json({ title: "no id" }), { failure: "invalid" }],
      [() => json({ _id: "../escape" }), { failure: "invalid" }],
      [() => new Response(big, { status: 200, headers: { "content-type": "application/json" } }), { failure: "too_large" }],
      [() => new Response("{}", { status: 200, headers: { "content-type": "application/json", "content-length": "999999999" } }), { failure: "too_large" }],
    ];
    for (const [respond, expected] of cases) {
      const { fetch } = stub(respond);
      const result = await client(fetch, { maxBytes: 1024 }).create("incident", { title: "t" });
      expect(result).toMatchObject({ ok: false, applied: "unknown", status: 200, ...expected });
      expect(leaks(result, ["echo", "pad"])).toEqual([]);
    }
    const { fetch } = stub(() => json({ count: 3, data: "rows" }));
    expect(await client(fetch).list("incident", {}, { _id: true }, 10)).toMatchObject({ ok: false, failure: "invalid" });
  });

  it("treats a 2xx write whose body stream fails as possibly applied, never as refused", async () => {
    const broken = () => new Response(new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new TextEncoder().encode("{\"_id\":\"")); },
      pull(c) { c.error(new TypeError("connection reset")); },
    }), { status: 201, headers: { "content-type": "application/json" } });
    const { fetch } = stub(broken);
    const c = client(fetch);
    expect(await c.list("incident", {}, { _id: true }, 1)).toMatchObject({ ok: false, failure: "transport", status: 201 });
    expect(c.maybeApplied).toBe(false);
    expect(await c.create("alert", { title: "t" })).toEqual({ ok: false, applied: "unknown", failure: "transport", status: 201 });
    expect(c.maybeApplied).toBe(true);
    // A later write that is certainly refused does not clear an earlier possible application.
    const refused = stub(() => new Response("", { status: 403 }));
    const d = client(async (url, init) => (url.endsWith("/api/alert") ? broken() : refused.fetch(url, init)));
    await d.create("alert", { title: "t" });
    expect(await d.create("incidentAlert", { incidentId: "i1", alertId: "a1" })).toMatchObject({ applied: "no", failure: "auth" });
    expect(d.maybeApplied).toBe(true);
  });

  it("requires a current lease for every mutation, not reads; denial never clears earlier ambiguity", async () => {
    const { fetch, calls } = stub((url) => url.includes("/get-list?") ? json({ count: 0, data: [] }) : json({}, 500));
    let granted = false;
    const c = client(fetch, { canWrite: async () => granted });
    expect(await c.list("incident", {}, { _id: true }, 1)).toMatchObject({ ok: true });
    expect(await c.update("incident", "i1", {})).toMatchObject({ ok: false, applied: "no" });
    expect(c.maybeApplied).toBe(false);
    granted = true;
    expect(await c.create("incidentInternalNote", {})).toMatchObject({ ok: false, applied: "unknown" });
    granted = false;
    expect(await c.create("incidentAlert", {})).toMatchObject({ ok: false, applied: "no" });
    expect(c.maybeApplied).toBe(true);
    expect(calls.map((r) => new URL(r.url).pathname)).toEqual(["/api/incident/get-list", "/api/incident-internal-note"]);
  });

  it("starts a write only with its full request timeout left in the budget", async () => {
    const { calls, fetch } = stub(async (url) => {
      if (url.includes("/get-list?")) await new Promise((resolve) => setTimeout(resolve, 600));
      return json({ count: 0, data: [] });
    });
    const c = client(fetch, { requestTimeoutMs: 1000, budgetMs: 1500 });
    expect(await c.list("incident", {}, { _id: true }, 1)).toMatchObject({ ok: true });
    expect(await c.create("incident", { title: "t" })).toEqual({ ok: false, applied: "no", failure: "budget" });
    expect(c.maybeApplied).toBe(false);
    expect(calls).toHaveLength(1);
    // A read still fits in what is left.
    expect(await c.list("incident", {}, { _id: true }, 1)).toMatchObject({ ok: true });
  });

  it("times out a hanging request within its bound, even when fetch ignores the abort signal", async () => {
    let aborted = false;
    const { fetch } = stub((_url, init) => {
      init.signal?.addEventListener("abort", () => { aborted = true; });
      return new Promise<Response>(() => {});
    });
    const started = Date.now();
    const write = await client(fetch, { requestTimeoutMs: 60 }).create("incident", { title: "t" });
    const read = await client(fetch, { requestTimeoutMs: 60 }).list("incident", {}, { _id: true }, 1);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(aborted).toBe(true);
    expect(write).toEqual({ ok: false, applied: "unknown", failure: "timeout" });
    expect(read).toMatchObject({ ok: false, failure: "timeout" });
  });

  it("stops sending once the per-operation budget is spent", async () => {
    const { calls, fetch } = stub(() => new Promise<Response>(() => {}));
    const c = client(fetch, { requestTimeoutMs: 100, budgetMs: 150 });
    expect(await c.list("incident", {}, { _id: true }, 1)).toMatchObject({ ok: false, failure: "timeout" });
    expect(await c.create("incident", { title: "t" })).toEqual({ ok: false, applied: "no", failure: "budget" });
    expect(calls).toHaveLength(1);
    expect(c.maybeApplied).toBe(false);
    expect(REQUEST_TIMEOUT_MS).toBeLessThan(BUDGET_MS);
    expect(BUDGET_MS).toBeLessThanOrEqual(20_000);
  });

  it("reports unknown application for a write whose transport fails and records that a write may have applied", async () => {
    const { fetch } = stub(() => { throw new TypeError("network connection lost"); });
    const c = client(fetch);
    expect(await c.list("incident", {}, { _id: true }, 1)).toMatchObject({ ok: false, failure: "transport" });
    expect(c.maybeApplied).toBe(false);
    expect(await c.create("incident", { title: "t" })).toEqual({ ok: false, applied: "unknown", failure: "transport" });
    expect(c.maybeApplied).toBe(true);
  });

  it("refuses untrusted origins, unsafe IDs and any route outside the private allowlist before sending", async () => {
    for (const origin of ["http://oneuptime.example.test", "https://user:pw@oneuptime.example.test",
      "https://oneuptime.example.test/api", "https://oneuptime.example.test?x=1", "not a url", ""]) {
      expect(parseEndpoint({ ...input, origin })).toBeNull();
    }
    expect(parseEndpoint({ ...input, apiKey: "key\r\nX-Injected: 1" })).toBeNull();
    expect(parseEndpoint({ ...input, accessClientSecret: undefined })).toBeNull();
    expect(parseEndpoint({ ...input, projectId: "../other" })).toBeNull();
    expect(parseEndpoint({ ...input, origin: "https://OneUptime.Example.Test/" })?.origin).toBe("https://oneuptime.example.test");

    const { calls, fetch } = stub(() => json({}));
    const c = client(fetch);
    expect(await c.update("incident", "../../status-page/x", { title: "t" })).toEqual({ ok: false, applied: "no", failure: "forbidden_route" });
    for (const model of ["incidentPublicNote", "statusPage", "statusPageSubscriber", "incidentPublicNote/x"]) {
      expect(await c.create(model as never, { note: "n" })).toEqual({ ok: false, applied: "no", failure: "forbidden_route" });
    }
    expect(await c.update("alert" as never, "a1", { title: "t" })).toEqual({ ok: false, applied: "no", failure: "forbidden_route" });
    expect(calls).toHaveLength(0);
  });

  it("parses Retry-After seconds and HTTP dates, bounded", () => {
    expect(retryAfterMs("12", NOW)).toBe(12_000);
    expect(retryAfterMs(new Date(NOW + 5000).toUTCString(), NOW)).toBe(5000);
    expect(retryAfterMs(new Date(NOW - 5000).toUTCString(), NOW)).toBe(0);
    expect(retryAfterMs("99999999", NOW)).toBe(3_600_000);
    expect(retryAfterMs("soon", NOW)).toBeUndefined();
    expect(retryAfterMs(null, NOW)).toBeUndefined();
  });
});
