import { describe, expect, it } from "vitest";
import { Response } from "miniflare";
import { accountApi, engine, fixture, hash, heartbeatOrigin, heartbeatPathToken, heartbeatSecret, heartbeatUrl, min, read, runtime, start, target, web, worker, write } from "./runtime.js";

const tick = start + min;

describe("scheduled pipeline heartbeat", () => {
  it.each([heartbeatUrl, heartbeatUrl.replace(heartbeatOrigin, "https://MONITOR.example.test:443")])(
    "sends the exact separate header on the trusted HTTPS origin (%#)", async (url) => {
      await runtime({ bindings: { ...fixture(), WORKER_HEARTBEAT_URL: url } }, async (c) => {
        expect(await c.control("urlOnlyPing", tick)).toBe(403);
        await c.activate();
        await c.control("cron", tick);
        expect(c.heartbeatResponses).toEqual([403, 204]);
        expect(c.calls).toEqual([]);
      });
    },
  );

  const unsafe = [
    ["missing URL", "WORKER_HEARTBEAT_URL", undefined],
    ["missing trusted origin", "WORKER_HEARTBEAT_ORIGIN", undefined],
    ["missing header secret", "WORKER_HEARTBEAT_SECRET", undefined],
    ["short header secret", "WORKER_HEARTBEAT_SECRET", "test-short"],
    ["repeated header secret", "WORKER_HEARTBEAT_SECRET", "x".repeat(64)],
    ["header whitespace", "WORKER_HEARTBEAT_SECRET", `${heartbeatSecret} `],
    ["header line break", "WORKER_HEARTBEAT_SECRET", `${heartbeatSecret}\r\n`],
    ["non-ASCII header", "WORKER_HEARTBEAT_SECRET", `${heartbeatSecret}é`],
    ["header list", "WORKER_HEARTBEAT_SECRET", `${heartbeatSecret},suffix`],
    ["same path and header credentials", "WORKER_HEARTBEAT_SECRET", heartbeatPathToken],
    ["case-folded path credential", "WORKER_HEARTBEAT_SECRET", heartbeatPathToken.toUpperCase()],
    ["path credential with padding", "WORKER_HEARTBEAT_SECRET", `prefix-${heartbeatPathToken}`],
    ["header credential exposed in the URL", "WORKER_HEARTBEAT_URL", `${heartbeatOrigin}/ping/${heartbeatSecret}-${heartbeatPathToken}`],
    ["missing credential path", "WORKER_HEARTBEAT_URL", heartbeatOrigin],
    ["weak path credential", "WORKER_HEARTBEAT_URL", `${heartbeatOrigin}/ping/weak`],
    ["dot path alias", "WORKER_HEARTBEAT_URL", `${heartbeatOrigin}/alias/../ping/${heartbeatPathToken}`],
    ["encoded path alias", "WORKER_HEARTBEAT_URL", `${heartbeatOrigin}/ping/%2e/${heartbeatPathToken}`],
    ["HTTP", "WORKER_HEARTBEAT_URL", heartbeatUrl.replace("https:", "http:")],
    ["different host", "WORKER_HEARTBEAT_URL", heartbeatUrl.replace("monitor.example.test", "monitor.example.test.other.test")],
    ["non-default port", "WORKER_HEARTBEAT_URL", heartbeatUrl.replace(heartbeatOrigin, `${heartbeatOrigin}:8443`)],
    ["URL userinfo", "WORKER_HEARTBEAT_URL", heartbeatUrl.replace("https://", "https://synthetic@")],
    ["empty URL userinfo", "WORKER_HEARTBEAT_URL", heartbeatUrl.replace("https://", "https://@")],
    ["URL query", "WORKER_HEARTBEAT_URL", `${heartbeatUrl}?check=synthetic`],
    ["empty URL query", "WORKER_HEARTBEAT_URL", `${heartbeatUrl}?`],
    ["empty URL fragment", "WORKER_HEARTBEAT_URL", `${heartbeatUrl}#`],
    ["path on trusted origin", "WORKER_HEARTBEAT_ORIGIN", `${heartbeatOrigin}/`],
    ["default port on trusted origin", "WORKER_HEARTBEAT_ORIGIN", `${heartbeatOrigin}:443`],
    ["query on trusted origin", "WORKER_HEARTBEAT_ORIGIN", `${heartbeatOrigin}?`],
  ] as const;

  it.each(unsafe)("makes no outbound request with %s", async (_case, name, value) => {
    const bindings: Record<string, string> = fixture();
    if (value === undefined) delete bindings[name];
    else bindings[name] = value;
    await runtime({ bindings }, async (c) => {
      await c.activate();
      await c.control("cron", tick);
      expect(c.heartbeatResponses).toEqual([]);
      expect(c.calls).toEqual([]);
    });
  });

  const protectedBindings = {
    ...fixture(),
    ONEUPTIME_API_KEY: hash("synthetic provider key"),
    ONEUPTIME_ACCESS_CLIENT_ID: hash("synthetic access client ID"),
    ONEUPTIME_ACCESS_CLIENT_SECRET: hash("synthetic access client secret"),
  };
  const reused = [
    ["analytics token", protectedBindings.ANALYTICS_TOKEN],
    ["provider API key", protectedBindings.ONEUPTIME_API_KEY],
    ["Access client ID", protectedBindings.ONEUPTIME_ACCESS_CLIENT_ID],
    ["Access client secret", protectedBindings.ONEUPTIME_ACCESS_CLIENT_SECRET],
    ["operator read bearer", read],
    ["operator write bearer", write],
    ["operator read verifier", protectedBindings.OPERATOR_READ_SHA256],
    ["operator write verifier", protectedBindings.OPERATOR_WRITE_SHA256],
  ] as const;

  it.each(reused.flatMap(([name, value]) => (["header", "path token"] as const).map((part) => [name, part, value] as const)))(
    "does not send a reused %s in the heartbeat %s", async (_name, part, value) => {
      const bindings = { ...protectedBindings, ...(part === "header"
        ? { WORKER_HEARTBEAT_SECRET: value }
        : { WORKER_HEARTBEAT_URL: `${heartbeatOrigin}/ping/${value}` }) };
      await runtime({ bindings }, async (c) => {
        await c.activate();
        await c.control("cron", tick);
        expect(c.heartbeatResponses).toEqual([]);
        expect(c.calls).toEqual([]);
      });
    },
  );

  it.each(["same_origin", "other_origin"] as const)("never follows a %s redirect", async (heartbeatRedirect) => {
    await runtime({ heartbeatRedirect }, async (c) => {
      await c.activate();
      await c.control("cron", tick);
      expect(c.heartbeatResponses).toEqual([307]); // Every other outbound attempt fails the runtime harness.
      expect(c.calls).toEqual([]);
    });
  });
});

describe("Worker heartbeat before the first activation", () => {
  it("pings once every coordinator answered, even with nothing active yet", async () => {
    await runtime({}, async (c) => {
      await c.control("cron", tick);
      await c.prepare(1, tick);
      await c.control("cron", tick + min);
      expect(c.heartbeatResponses).toEqual([204, 204]);
      expect(c.calls).toEqual([]);
    });
  });

  it("still withholds it when a coordinator is unavailable", async () => {
    const other = "other.example.test";
    await runtime({ bindings: fixture([target(), target("shadow", 1, other)]), broken: other }, async (c) => {
      await c.control("cron", tick);
      expect(c.heartbeatResponses).toEqual([]);
      expect(c.calls).toEqual([]);
    });
  });

  it("still sends nothing when no service is configured", async () => {
    await runtime({ bindings: fixture([]) }, async (c) => {
      await c.control("cron", tick);
      expect(c.heartbeatResponses).toEqual([]);
    });
  });
});

describe("with a Worker's service", () => {
  const settled = start + 4 * min; // The cron that judges the first two minutes of traffic.
  /** One minute of 503 for every zone query, and the Worker's runs from `api`. */
  const both = (api: ReturnType<typeof accountApi>) => async (req: Parameters<typeof api.analytics>[0]) => {
    const body = await req.clone().text();
    if (body.includes("workersInvocations")) return api.analytics(req);
    if (body.includes("EdgeDetails")) return new Response(null, { status: 503 });
    return Response.json({ data: { viewer: { z0: [{ httpRequestsAdaptiveGroups: [{ count: 20, avg: { sampleInterval: 1 }, dimensions: {
      clientRequestHTTPHost: target().service, datetimeMinute: new Date(start + min).toISOString(), edgeResponseStatus: 503, originResponseStatus: 503 } }] }] } } });
  };

  it("a failed runs read withholds the heartbeat, and a droplet service's traffic is still recorded and judged", async () => {
    const api = accountApi({ now: settled });
    api.runs = () => new Response("private text", { status: 500 });
    await runtime({ bindings: fixture([web(), worker()]), analytics: both(api), schedules: (name) => api.schedules(name) }, async (c) => {
      await c.activate();
      await c.activateWorker();
      await c.control("cron", settled);
      expect(c.heartbeatResponses).toEqual([]);
      expect(await c.status()).toMatchObject({ lastProcessedMinute: start + min, activeSeverity: "critical", runs: null, pipeline: { healthy: true, issues: [] } });
      expect(await c.status(engine)).toMatchObject({ pipeline: { healthy: false, issues: ["runs"] }, runs: { through: null, readAt: settled } });
      api.runs = undefined;
      await c.control("cron", settled + min);
      expect(c.heartbeatResponses).toEqual([204]);
    });
  });

  it("a droplet service doesn't wait for the runs", async () => {
    const api = accountApi({ now: settled }), release = Promise.withResolvers<void>();
    api.runs = async () => { await release.promise; return new Response(null, { status: 500 }); };
    await runtime({ bindings: fixture([web(), worker()]), analytics: both(api), schedules: (name) => api.schedules(name) }, async (c) => {
      await c.activate();
      await c.activateWorker();
      const pending = c.control("cron", settled);
      try {
        await expect.poll(async () => (await c.status()).lastProcessedMinute, { timeout: 3000 }).toBe(start + min);
        expect((await c.status(engine)).pipeline).toBeNull();
      } finally { release.resolve(); await pending; }
      expect((await c.status(engine)).pipeline).toMatchObject({ healthy: false });
    });
  });

  it("asks for no runs in a minute in which the traffic was rate limited", async () => {
    const api = accountApi({ now: settled });
    await runtime({ bindings: fixture([web(), worker()]), schedules: (name) => api.schedules(name),
      analytics: async (req) => (await req.clone().text()).includes("workersInvocations") ? api.analytics(req) : new Response(null, { status: 429 }) }, async (c) => {
      await c.activate();
      await c.activateWorker();
      await c.control("cron", settled);
      expect(api.asked).toEqual([]);
      expect((await c.status(engine)).pipeline).toMatchObject({ healthy: false, issues: ["rate_limited"] });
      expect(c.heartbeatResponses).toEqual([]);
    });
  });

  it("worker_missing doesn't withhold the heartbeat", async () => {
    const api = accountApi({ now: tick });
    api.refused = () => new Response(null, { status: 404 });
    await runtime({ bindings: fixture([worker()]), analytics: api.analytics, schedules: (name) => api.schedules(name) }, async (c) => {
      await c.activateWorker();
      await c.control("cron", tick);
      expect(c.heartbeatResponses).toEqual([204]);
      expect(await c.status(engine)).toMatchObject({ pipeline: { healthy: true, issues: ["worker_missing"] }, runs: { readAt: null } });
    });
  });

  // Any other request fails the harness.
  it("no Worker services: no account query and no schedule read is sent", async () => {
    const queries: string[] = [];
    await runtime({ bindings: fixture([web()]), analytics: async (req) => {
      queries.push(await req.text());
      return Response.json({ data: { viewer: { z0: [{ httpRequestsAdaptiveGroups: [] }] } } });
    } }, async (c) => {
      await c.activate();
      await c.control("cron", settled);
      expect(queries).toHaveLength(1);
      expect(queries[0]).toContain("query EdgeTotals");
      expect(c.heartbeatResponses).toEqual([204]);
    });
  });

  it("nor for a Worker service whose three checks are off", async () => {
    const t = worker();
    t.nodes[0]!.settings.checks = {};
    await runtime({ bindings: fixture([t]) }, async (c) => {
      await c.activateWorker();
      await c.control("cron", tick);
      expect(c.heartbeatResponses).toEqual([204]);
      expect((await c.status(engine)).pipeline).toMatchObject({ healthy: true });
    });
  });
});
