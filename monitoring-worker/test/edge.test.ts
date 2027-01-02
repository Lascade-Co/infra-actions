import { readFileSync } from "node:fs";
import { Ajv } from "ajv";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fixture from "../../test/fixtures/monitoring/v1.json" with { type: "json" };
import {
  batchSizes, classify, collectEdge, evaluateEdge, inspectEdge, rememberEdge, SETTLE_MINUTES, windows,
} from "../src/edge.js";
import type { EdgeObservation, EdgeRow, GraphQLRequest, ObservationV1, QueryGraphQL, ServiceTarget, Settings } from "../src/types.js";

const min = 60_000;
const week = 7 * 24 * 60 * min;
const minute = Date.UTC(2026, 0, 12, 10);
const root = "shop.example.test";
const brand = "brand.example.test";
const zoneTag = "a".repeat(32);
const settings = fixture.settings as Settings;
const target: ServiceTarget = {
  root, settings,
  hosts: [
    { name: root, zoneTag, probeUserAgents: ["HealthCheck/1"], failurePaths: ["/", "/webhook"] },
    { name: brand, zoneTag, failurePaths: ["/webhook"] },
  ],
};

// The shared, synthetic T1 contract is the oracle for the observations produced here.
const schemaDir = new URL("../../schema/", import.meta.url);
const ajv = new Ajv({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
ajv.addKeyword({ keyword: "x-error", schemaType: "string" });
ajv.addKeyword({ keyword: "x-enum-descriptions", schemaType: "object" });
const schema = (name: string) => JSON.parse(readFileSync(new URL(`${name}.schema.json`, schemaDir), "utf8")) as object;
for (const name of ["monitoring", "agent-release"]) ajv.addSchema(schema(name));
const validObservation = ajv.compile(schema("monitoring-event"));

function expectContract(...observations: EdgeObservation[]) {
  for (const observation of observations) {
    expect(validObservation(observation), JSON.stringify(validObservation.errors)).toBe(true);
  }
}

beforeEach(() => { vi.stubGlobal("fetch", () => { throw new Error("unexpected global fetch"); }); });
afterEach(() => { vi.unstubAllGlobals(); });

function row(name: string, at: number, edgeStatus: number, count: number, originStatus = edgeStatus): EdgeRow {
  return { name, minute: at, edgeStatus, originStatus, count, sampleInterval: 1 };
}

function observe(at: number, rows: EdgeRow[], complete = true): EdgeObservation {
  return windows(rows, [target], at, complete)[0]!;
}

function traffic(at: number, ok: number, failed: number, app4xx = 0): EdgeObservation {
  return observe(at, [row(root, at, 200, ok), row(root, at, 503, failed), row(root, at, 404, app4xx)]);
}

function active(obs: EdgeObservation, previous: EdgeObservation[] = [], using = settings) {
  return evaluateEdge(obs, rememberEdge(new Map(), previous), using).filter((s) => s.active).map((s) => s.key);
}

function withChecks(checks: Partial<Settings["checks"]>): Settings {
  return { ...settings, checks: { ...settings.checks, ...checks } };
}

describe("edge_classifier", () => {
  it("batches 10 zones per request and classifies what the visitor received", () => {
    expect(batchSizes(11)).toEqual([10, 1]);
    expect(batchSizes(0)).toEqual([]);
    expect(batchSizes(20)).toEqual([10, 10]);
    expect(classify(403, 0)).toBe("blocked");
    expect(classify(429, 429)).toBe("rateLimited");
    expect(classify(499, 0)).toBe("aborted");
    expect(classify(403, 403)).toBe("app4xx");
    expect(classify(429, 0)).toBe("rateLimited");
    expect(classify(404, 0)).toBe("app4xx");
    expect(classify(410, 0)).toBe("ok"); // Removed on purpose.
    expect(classify(504, 0)).toBe("failed");
    expect(classify(524, 0)).toBe("failed");
    expect(classify(302, 0)).toBe("ok");
    expect(classify(0, 0)).toBe("ignored");
  });

  it("emits schema-valid minute summaries stamped at the end of the bucket", () => {
    const window = observe(minute, [row(root, minute, 200, 3)]);
    expect(window).toMatchObject({ v: 1, kind: "edge", service: root, node: root, at: minute + min });
    expectContract(window, observe(minute, [], false), observe(minute, []));
    const event = fixture.events.accepted.find((entry) => entry.name === "edge minute")!.event as EdgeObservation;
    expect(event.at).toBe(event.payload.minute + min);
    expect(evaluateEdge(event, new Map(), settings)).toContainEqual(expect.objectContaining({
      key: "http_unavailable", active: false, at: event.at,
      evidence: expect.objectContaining({ responses: 36, failures: 4, app4xx: 2 }),
    }));
  });

  it("gives each service its own hosts and never reads another service's rows", () => {
    const other: ServiceTarget = { root: "other.example.test", settings, hosts: [{ name: "other.example.test", zoneTag }] };
    const [first, second] = windows([row(root, minute, 200, 3), row("other.example.test", minute, 503, 4)], [target, other], minute, true);
    expect(first!.payload.hosts.map((h) => [h.name, h.ok, h.failed])).toEqual([[root, 3, 0], [brand, 0, 0]]);
    expect(second!.payload.hosts.map((h) => [h.name, h.ok, h.failed])).toEqual([["other.example.test", 0, 4]]);
  });

  it("counts a duplicate bucket once, keeps real / and /webhook traffic, and lets only approved eyeball traffic through", () => {
    const error = row(root, minute, 503, 20);
    const path = (route: string, count: number): EdgeRow => ({ ...error, count, path: route, diagnostic: true });
    const window = observe(minute, [
      error, error, row(root, minute, 200, 2), row(root, minute, 302, 1),
      { ...row(root, minute, 503, 100), userAgent: "HealthCheck/1" },
      { ...row(root, minute, 502, 100), requestSource: "worker" },
      row("other.example.test", minute, 503, 100), row(root, minute + min, 503, 100),
      path("/", 4), path("/webhook", 3), path("/webhook", 3),
      path("/private-value", 7), path("/webhook?secret=synthetic", 6),
    ]);
    expect(window.payload.hosts).toContainEqual({
      name: root, ok: 3, app4xx: 0, blocked: 0, rateLimited: 0, aborted: 0, failed: 20,
      topRoutes: [{ route: "/", failed: 4 }, { route: "/webhook", failed: 3 }],
    });
    expect(JSON.stringify(window)).not.toMatch(/synthetic|private-value|HealthCheck|other\.example/);
    expectContract(window);
  });

  it("does not trust malformed or conflicting counts, but loses only the ambiguous route", () => {
    const conflict = (count: number): EdgeRow => row(root, minute, 200, count);
    for (const rows of [
      [conflict(3), conflict(4)], [conflict(1.5)], [conflict(-1)], [row(root, minute, 99, 3)],
      [{ ...conflict(3), sampleInterval: 0 }],
    ]) expect(observe(minute, rows).payload).toEqual({ minute, quality: "unknown", hosts: [] });
    const paths = [3, 4].map((count) => ({ ...row(root, minute, 503, count), path: "/", diagnostic: true }));
    expect(observe(minute, [row(root, minute, 503, 8), ...paths]).payload.hosts[0]).toMatchObject({ failed: 8, topRoutes: [] });
  });

  it("does not clear, raise or hide a symptom on missing, idle, ambiguous or excluded-only minutes", () => {
    const history = rememberEdge(new Map(), [traffic(minute - min, 1, 2), traffic(minute, 1, 2)]);
    const next = minute + min;
    expect(evaluateEdge(traffic(minute, 1, 2), new Map(), settings)).toEqual([]);
    for (const obs of [observe(next, [], false), observe(next, []), observe(next, [row(root, next, 200, 3), row(root, next, 200, 4)])]) {
      expect(evaluateEdge(obs, history, settings)).toEqual([]);
    }
    const excluded = observe(next, [row(root, next, 429, 2), row(root, next, 403, 8, 0), row(root, next, 499, 7, 0)]);
    expect(excluded.payload.quality).toBe("idle");
    expect(excluded.payload.hosts[0]).toMatchObject({ rateLimited: 2, blocked: 8, aborted: 7 });
    expect(evaluateEdge(excluded, history, settings)).toEqual([]);
  });

  it("does not confuse extrapolated data with measured volume", () => {
    const sampled = observe(minute, [{ ...row(root, minute, 200, 100), sampleInterval: 20 }]);
    expect(sampled.payload).toMatchObject({ quality: "unknown", hosts: [] });
  });

  it("requires >50%, at least three eligible responses, and consecutive complete minutes", () => {
    const previous = traffic(minute - min, 1, 2), failing = traffic(minute, 1, 2);
    expect(active(failing, [previous])).toEqual(["http_unavailable"]);
    expect(active(failing, [traffic(minute - 2 * min, 1, 2)])).toEqual([]);
    expect(active(failing, [observe(minute - min, [], false)])).toEqual([]);
    expect(active(traffic(minute, 0, 2), [previous])).toEqual([]);
    expect(active(traffic(minute, 2, 2), [previous])).toEqual([]);
    const excluded = observe(minute, [row(root, minute, 302, 1), row(root, minute, 520, 2, 0),
      row(root, minute, 499, 100, 0), row(root, minute, 429, 100), row(root, minute, 403, 100, 0)]);
    expect(active(excluded, [previous])).toEqual(["http_unavailable"]);
    expect(active(observe(minute, [row(root, minute, 404, 2), row(root, minute, 520, 2, 0)]), [previous])).toEqual([]);
    expect(evaluateEdge(failing, rememberEdge(new Map(), [previous]), settings)[0]!.evidence)
      .toMatchObject({ hosts: [root], responses: 6, failures: 4, minutes: 2 });
    const three = withChecks({ http_unavailable: { enabled: true, severity: "critical", duration_minutes: 3 } });
    expect(active(failing, [previous], three)).toEqual([]);
    expect(active(failing, [previous, traffic(minute - 2 * min, 1, 2)], three)).toEqual(["http_unavailable"]);
    expect(active(failing, [previous], withChecks({ http_unavailable: { enabled: false, severity: "critical", duration_minutes: 2 } }))).toEqual([]);
  });

  it("does not page when cached application 404s make three 5xx only three out of seven responses", () => {
    const mixed = (at: number) => observe(at, [row(root, at, 404, 4, 0), row(root, at, 503, 3)]);
    const signals = evaluateEdge(mixed(minute), rememberEdge(new Map(), [mixed(minute - min)]), settings);
    expect(signals).toContainEqual(expect.objectContaining({ key: "http_unavailable", active: false,
      evidence: expect.objectContaining({ responses: 7, failures: 3, app4xx: 4 }) }));
    expect(signals.filter((s) => s.key === "http_unavailable" && s.active)).toEqual([]);
  });

  it("recovers on a sufficiently healthy minute, not on low volume or silence", () => {
    const state = rememberEdge(new Map(), [traffic(minute - min, 1, 2)]);
    expect(evaluateEdge(traffic(minute, 3, 1), state, settings))
      .toContainEqual(expect.objectContaining({ key: "http_unavailable", active: false, severity: "critical", at: minute + min }));
    expect(evaluateEdge(traffic(minute, 1, 0), state, settings).map((s) => s.key)).not.toContain("http_unavailable");
    expect(evaluateEdge(traffic(minute, 0, 1), state, settings).filter((s) => s.key === "http_unavailable")).toEqual([]);
    expect(evaluateEdge(observe(minute, []), state, settings)).toEqual([]);
    expect(evaluateEdge(observe(minute, [], false), state, settings)).toEqual([]);
  });

  it("raises one brand Major for an isolated failure, and only that brand's traffic can clear it", () => {
    const isolated = (at: number) => observe(at, [row(root, at, 200, 30), row(brand, at, 503, 3)]);
    const earlier = Array.from({ length: 14 }, (_, i) => isolated(minute - (i + 1) * min));
    const state = rememberEdge(new Map(), earlier);
    expect(evaluateEdge(isolated(minute), state, settings).filter((s) => s.active)).toEqual([expect.objectContaining({
      key: `brand_unreachable:${brand}`, severity: "major", at: minute + min,
      evidence: expect.objectContaining({ hosts: [brand], responses: 6, failures: 6 }),
    })]);
    expect(active(isolated(minute), [observe(minute - min, [row(root, minute - min, 200, 30)])])).toEqual([]);
    expect(active(isolated(minute), [])).toEqual([]);
    expect(evaluateEdge(traffic(minute, 30, 0), state, settings).map((s) => s.key)).not.toContain(`brand_unreachable:${brand}`);
    expect(evaluateEdge(observe(minute, [row(root, minute, 200, 30), row(brand, minute, 503, 1)]), state, settings)
      .map((s) => s.key)).not.toContain(`brand_unreachable:${brand}`);
    expect(evaluateEdge(observe(minute, [row(root, minute, 200, 30), row(brand, minute, 200, 3)]), state, settings))
      .toContainEqual(expect.objectContaining({ key: `brand_unreachable:${brand}`, active: false }));
  });

  it("gives confirmed service-wide failure precedence and refuses a brand call when nothing else is healthy", () => {
    const mixed = (at: number) => observe(at, [row(root, at, 200, 3), row(brand, at, 503, 6)]);
    const earlier = Array.from({ length: 14 }, (_, i) => mixed(minute - (i + 1) * min));
    expect(active(mixed(minute), earlier)).toEqual(["http_unavailable"]);
    const alone = (at: number) => observe(at, [row(brand, at, 503, 3)]);
    expect(active(alone(minute), [alone(minute - min)])).toEqual(["http_unavailable"]);
    const both = (at: number) => observe(at, [row(root, at, 503, 4), row(root, at, 200, 2), row(brand, at, 503, 3)]);
    expect(active(both(minute), [both(minute - min)])).toEqual(["http_unavailable"]);
  });

  it("requires a complete 15-minute lookback for partial 5xx and clears when the current failures stop", () => {
    const idle = Array.from({ length: 14 }, (_, i) => traffic(minute - (i + 1) * min, 0, 0));
    expect(active(traffic(minute, 57, 3), idle)).toEqual(["http_5xx"]);
    expect(active(traffic(minute, 58, 3), idle)).toEqual([]);
    expect(active(traffic(minute, 18, 2), idle)).toEqual([]);
    expect(active(traffic(minute, 57, 3), idle.slice(1))).toEqual([]);
    expect(active(traffic(minute, 57, 3), [...idle.slice(1), observe(minute - min, [], false)])).toEqual([]);
    // Without a complete lookback nothing can raise it again, so one clean minute is enough to clear it.
    expect(evaluateEdge(traffic(minute, 57, 0), rememberEdge(new Map(), [traffic(minute - min, 0, 4)]), settings))
      .toContainEqual(expect.objectContaining({ key: "http_5xx", active: false }));
    expect(evaluateEdge(traffic(minute, 100, 1), rememberEdge(new Map(), idle), settings))
      .toContainEqual(expect.objectContaining({ key: "http_5xx", active: false }));
  });

  /** Evaluates every minute in order and returns when http_5xx switched on or off, in minutes from the start. */
  function switches(minutes: EdgeObservation[]): [number, boolean][] {
    let history = rememberEdge(new Map(), Array.from({ length: 14 }, (_, i) => traffic(minute - (i + 1) * min, 100, 0)));
    const out: [number, boolean][] = [];
    for (const [i, window] of minutes.entries()) {
      const ongoing = new Set(out.at(-1)?.[1] ? ["http_5xx"] : []);
      const signal = evaluateEdge(window, history, settings, ongoing).find((s) => s.key === "http_5xx");
      expect(signal, `minute ${i} needs a verdict`).toBeDefined();
      if (signal && signal.active !== (out.at(-1)?.[1] ?? false)) out.push([i, signal.active]);
      history = rememberEdge(history, [window]);
    }
    return out;
  }
  const series = (failed: number[]) => failed.map((f, i) => traffic(minute + i * min, 100 - f, f));

  it("keeps an intermittent partial failure one symptom instead of raising it again after each clean minute", () => {
    // 90 errors in the last 15 minutes stay above 5%; each clean minute used to clear them and the next error raise them.
    expect(switches(series([90, 0, 3, 0, 0, 4, 0, 5, 0, 6]))).toEqual([[0, true], [5, false]]);
    expect(switches(series([30, 40, 0, 20, 0, 30, 0, 25, 0, 30, 0, 20]))).toEqual([[3, true]]);
  });

  it("clears five minutes after a short outage, well before the 15-minute call", () => {
    expect(switches(series([40, 45, ...Array<number>(18).fill(0)]))).toEqual([[1, true], [6, false]]);
  });

  it("does not raise on old failures and one new error", () => {
    expect(switches(series([80, 0, 0, 0, 0, 0, 1, 0, 1]))).toEqual([[0, true], [5, false]]);
  });

  it("reports a 4xx spike only against a comparable last-week window", () => {
    const buckets = (shift: number, ok: number, app4xx: number) =>
      Array.from({ length: 5 }, (_, i) => traffic(minute - shift - i * min, i ? 0 : ok, 0, i ? 0 : app4xx));
    const [current, ...prior] = buckets(0, 20, 10) as [EdgeObservation, ...EdgeObservation[]];
    const baseline = buckets(week, 27, 3);
    expect(active(current, [...prior, ...baseline])).toEqual(["http_4xx_spike"]);
    expect(evaluateEdge(current, rememberEdge(new Map(), [...prior, ...baseline]), settings).find((signal) => signal.key === "http_4xx_spike")?.evidence)
      .toMatchObject({ app4xx: 10, responses: 30, baseline: { responses: 30, app4xx: 3 } });
    expect(active(traffic(minute, 21, 9), [...prior, ...baseline])).toEqual([]);
    expect(active(current, [...prior, ...buckets(week, 26, 4)])).toEqual([]);
    expect(active(current, [...prior, ...buckets(week, 26, 3)])).toEqual([]);
    // 12/40 equals 3 × 4/40; binary floating point must not decide the boundary.
    const [exact, ...exactPrior] = buckets(0, 28, 12) as [EdgeObservation, ...EdgeObservation[]];
    expect(active(exact, [...exactPrior, ...buckets(week, 36, 4)])).toEqual(["http_4xx_spike"]);
    expect(active(exact, [...exactPrior, ...buckets(week, 35, 5)])).toEqual([]);
    const lowVolume = traffic(minute, 19, 0, 10);
    expect(inspectEdge(lowVolume, rememberEdge(new Map(), [...prior, ...baseline]), settings).diagnostics)
      .toEqual([{ check: "http_4xx_spike", reason: "low_volume" }]);
    expect(inspectEdge(current, rememberEdge(new Map(), prior), settings).diagnostics)
      .toEqual([{ check: "http_4xx_spike", reason: "baseline_incomplete" }]);
    expect(inspectEdge(current, rememberEdge(new Map(), baseline), settings).diagnostics)
      .toEqual([{ check: "http_4xx_spike", reason: "current_incomplete" }]);
    expect(active(current, prior)).toEqual([]);
    expect(evaluateEdge(traffic(minute, 30, 0), rememberEdge(new Map(), [...prior, ...baseline]), settings))
      .toContainEqual(expect.objectContaining({ key: "http_4xx_spike", active: false }));
  });

  it("does not take pages removed on purpose for a 4xx spike", () => {
    const at = (status: number, shift: number, count: number) => Array.from({ length: 5 }, (_, i) =>
      observe(minute - shift - i * min, i ? [] : [row(root, minute - shift, 200, 50), row(root, minute - shift, status, count)]));
    const spike = (status: number) => {
      const [now, ...prior] = at(status, 0, 60);
      return evaluateEdge(now!, rememberEdge(new Map(), [...prior, ...at(status, week, 1)]), settings).find((s) => s.key === "http_4xx_spike")?.active;
    };
    expect(spike(404)).toBe(true);
    expect(spike(410)).toBe(false);
  });

  it("leaves the 404s of a website out of the spike, however many, and not its other 4xx", () => {
    const site: ServiceTarget = { ...target, root: "site.worker.internal" };
    const spike = (status: number) => {
      const five = (shift: number, count: number) => Array.from({ length: 5 }, (_, i) => windows(i ? [] :
        [row(root, minute - shift, 200, 50), row(root, minute - shift, status, count)], [site], minute - shift - i * min, true)[0]!);
      const [now, ...prior] = five(0, 60);
      expect(now!.payload.hosts.find((h) => h.name === root)!.notFound).toBe(status === 404 ? 60 : undefined);
      return evaluateEdge(now!, rememberEdge(new Map(), [...prior, ...five(week, 1)]), settings).find((s) => s.key === "http_4xx_spike")?.active;
    };
    expect(spike(404)).toBe(false);
    expect(spike(403)).toBe(true);
  });

  it("clears a 4xx spike once too few are left, however quiet the site or incomplete last week's data", () => {
    const quiet = (app4xx: number, ok = 5) => Array.from({ length: 5 }, (_, i) => traffic(minute - i * min, i ? 0 : ok, 0, i ? 0 : app4xx));
    const verdict = ([now, ...prior]: EdgeObservation[], baseline: EdgeObservation[] = []) =>
      evaluateEdge(now!, rememberEdge(new Map(), [...prior, ...baseline]), settings).find((s) => s.key === "http_4xx_spike")?.active;
    const lastWeek = Array.from({ length: 5 }, (_, i) => traffic(minute - week - i * min, i ? 0 : 5, 0));
    // A spike needs ten. Fewer is an all-clear, also on a site that never sees thirty requests in five minutes.
    expect(verdict(quiet(0), lastWeek)).toBe(false);
    expect(verdict(quiet(9), lastWeek)).toBe(false);
    expect(verdict(quiet(9))).toBe(false);
    // Ten or more still needs a comparison, so it decides nothing here.
    expect(verdict(quiet(10), lastWeek)).toBeUndefined();
    expect(verdict(quiet(10))).toBeUndefined();
    // Neither does an incomplete current window.
    expect(verdict(quiet(0).slice(0, 3), lastWeek)).toBeUndefined();
  });

  it("ignores a 4xx rise that is a small share of a busy site's traffic", () => {
    const at4xx = (app4xx: number, spread?: boolean) => {
      const window = (m: number, ok: number, bad: number) => {
        const w = traffic(m, ok, 0, bad);
        if (spread) w.payload.hosts[0]!.spread = { ok: 100, app4xx: 4, failed: 0, interval: 2 };
        return w;
      };
      const recent = Array.from({ length: 5 }, (_, i) => window(minute - i * min, i ? 0 : 1000 - app4xx, i ? 0 : app4xx));
      const before = Array.from({ length: 5 }, (_, i) => traffic(minute - week - i * min, i ? 0 : 995, 0, i ? 0 : 5));
      return evaluateEdge(recent[0]!, rememberEdge(new Map(), [...recent.slice(1), ...before]), settings).find((s) => s.key === "http_4xx_spike")?.active;
    };
    expect(at4xx(20)).toBe(false); // Four times last week's rate, and still 2% of the traffic.
    expect(at4xx(49)).toBe(false);
    expect(at4xx(50)).toBe(true); // 5%
    expect(at4xx(20, true)).toBe(false);
    expect(at4xx(50, true)).toBeUndefined(); // An estimate this close to the limit decides nothing.
    expect(at4xx(70, true)).toBe(true);
  });

  it.each([
    {
      key: "http_5xx",
      earlier: Array.from({ length: 14 }, (_, i) => traffic(minute - (i + 1) * min, 0, 0)),
      onset: traffic(minute, 50, 3),
      cleared: traffic(minute + min, 200, 0), // 3/253 is under half the limit.
    },
    {
      key: "http_4xx_spike",
      earlier: [
        ...Array.from({ length: 4 }, (_, i) => traffic(minute - (i + 1) * min, 0, 0)),
        ...Array.from({ length: 6 }, (_, i) => traffic(minute - week + (1 - i) * min, i === 1 ? 37 : 0, 0, i === 1 ? 3 : 0)),
      ],
      onset: traffic(minute, 28, 0, 12),
      cleared: traffic(minute + min, 3, 0), // 12/43 still exceeds 3 × (3/40).
    },
  ])("sees $key start then clear when evaluating consecutive closed minutes", ({ key, earlier, onset, cleared }) => {
    let history = rememberEdge(new Map(), earlier);
    const transitions = [onset, cleared].map((window) => {
      const signal = evaluateEdge(window, history, settings).find((s) => s.key === key);
      history = rememberEdge(history, [window]);
      return { active: signal?.active, at: signal?.at };
    });
    expect(transitions).toEqual([{ active: true, at: minute + min }, { active: false, at: minute + 2 * min }]);
  });

  it("ignores other observation kinds", () => {
    const heartbeat = fixture.events.accepted.find((entry) => entry.name === "heartbeat")!.event as ObservationV1;
    expect(evaluateEdge(heartbeat, new Map(), settings)).toEqual([]);
  });

  it("keeps a stable service-scoped bucket ID across refreshes", () => {
    const first = traffic(minute, 1, 2), later = traffic(minute, 4, 2);
    expect(traffic(minute, 1, 2).id).toBe(first.id);
    expect(later.id).toBe(first.id);
    expect(first.id).toMatch(/^edge:\d+$/);
    expectContract(first, later);
  });

  it("remembers the newest known snapshot of each minute in per-service history", () => {
    const first = traffic(minute, 1, 2), later = traffic(minute, 4, 2);
    const state = rememberEdge(new Map(), [first, later, observe(minute, [], false)]);
    expect([...state.values()]).toEqual([later]);
    expect(() => rememberEdge(state, [{ ...first, service: "other.example.test" }])).toThrow("per service");
  });
});

// A small analytics service. Rows with a path answer only EdgePaths queries.
interface Scope {
  requestSource: string; datetime_geq: string; datetime_lt: string;
  edgeResponseStatus_geq?: number; edgeResponseStatus_lt?: number;
  OR: Array<{ clientRequestHTTPHost: string; AND?: Array<{ userAgent_neq: string }>; clientRequestPath_in?: string[] }>;
}

function analytics(dataset: EdgeRow[], after?: (viewer: Record<string, unknown>) => void) {
  const calls: Array<{ request: GraphQLRequest; signal: AbortSignal }> = [];
  const send: QueryGraphQL = async (request, signal) => {
    calls.push({ request, signal });
    const limit = Number(/limit: (\d+)/.exec(request.query)?.[1]);
    const paths = request.query.includes("query EdgePaths");
    const viewer: Record<string, unknown> = {};
    for (const key of Object.keys(request.variables)) {
      const index = /^zone(\d+)$/.exec(key)?.[1];
      if (index === undefined) continue;
      const scope = request.variables[`scope${index}`] as Scope;
      const from = Date.parse(scope.datetime_geq), to = Date.parse(scope.datetime_lt);
      const rows = dataset.filter((r) => {
        const clause = scope.OR.find((c) => c.clientRequestHTTPHost === r.name);
        return clause && (r.requestSource ?? "eyeball") === scope.requestSource && r.minute >= from && r.minute < to &&
          !clause.AND?.some((c) => c.userAgent_neq === r.userAgent) &&
          (paths ? r.path !== undefined && clause.clientRequestPath_in?.includes(r.path) &&
            r.edgeStatus >= scope.edgeResponseStatus_geq! && r.edgeStatus < scope.edgeResponseStatus_lt! : r.path === undefined);
      });
      if (paths) rows.sort((a, b) => b.count - a.count);
      viewer[`z${index}`] = [{ httpRequestsAdaptiveGroups: rows.slice(0, limit).map((r) => ({
        count: r.count, avg: { sampleInterval: r.sampleInterval },
        dimensions: {
          clientRequestHTTPHost: r.name, datetimeMinute: new Date(r.minute).toISOString().replace(".000Z", "Z"),
          edgeResponseStatus: r.edgeStatus, originResponseStatus: r.originStatus,
          ...(paths ? { clientRequestPath: r.path } : {}),
        },
      })) }];
    }
    after?.(viewer);
    return Response.json({ data: { viewer }, errors: null });
  };
  return { send, calls };
}

const qualities = (obs: EdgeObservation[]) => obs.map((x) => x.payload.quality);
const sizes = (calls: Array<{ request: GraphQLRequest }>) =>
  calls.map(({ request }) => Object.keys(request.variables).filter((k) => /^zone\d+$/.test(k)).length);

describe("edge_classifier recent analytics", () => {
  // The newest judged minute is `minute`: it closed SETTLE_MINUTES before this cron.
  const now = minute + (1 + SETTLE_MINUTES) * min + 123;

  it("never queries or returns a minute newer than the settling margin", async () => {
    // Spec §3: analytics ran about a minute behind, with no freshness guarantee.
    expect(SETTLE_MINUTES).toBeGreaterThanOrEqual(2);
    const cron = minute + min; // `minute` closed 0.1 s ago and has no rows yet
    const { send, calls } = analytics([row(root, minute - SETTLE_MINUTES * min, 503, 5)]);
    const result = await collectEdge([target], cron + 100, send, { baseline: false });
    const horizon = cron - SETTLE_MINUTES * min;
    expect((calls[0]!.request.variables["scope0"] as Scope).datetime_lt).toBe(new Date(horizon).toISOString().replace(".000Z", "Z"));
    expect(result.recent.map((x) => x.payload.minute)).toEqual([5, 4, 3, 2, 1].map((n) => horizon - n * min));
    expect(result.recent.some((x) => x.payload.minute >= horizon)).toBe(false);
    expect(qualities(result.recent).at(-1)).toBe("complete");
  });

  it("queries five closed minutes of eyeball traffic, excluding probes, then failure paths for failing hosts only", async () => {
    const dataset: EdgeRow[] = [
      row(root, minute, 302, 2, 0), row(root, minute, 522, 3, 0),
      { ...row(root, minute, 503, 50), userAgent: "HealthCheck/1" }, { ...row(root, minute, 200, 9), requestSource: "worker" },
      { ...row(root, minute, 522, 2, 0), path: "/" }, { ...row(root, minute, 522, 1, 0), path: "/raw-identifier" },
      { ...row(root, minute, 200, 4), path: "/" },
    ];
    const { send, calls } = analytics(dataset);
    const result = await collectEdge([target], now, send, { baseline: false });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.request.query).toContain("query EdgeTotals");
    expect(calls[0]!.request.query).not.toMatch(/clientRequestPath/);
    expect(calls[0]!.signal.aborted).toBe(false);
    expect(calls[0]!.request.variables).toEqual({
      zone0: zoneTag,
      scope0: {
        requestSource: "eyeball", datetime_geq: "2026-01-12T09:56:00Z", datetime_lt: "2026-01-12T10:01:00Z",
        OR: [{ clientRequestHTTPHost: root, AND: [{ userAgent_neq: "HealthCheck/1" }] }, { clientRequestHTTPHost: brand }],
      },
    });
    expect(calls[1]!.request.query).toContain("query EdgePaths");
    expect(calls[1]!.request.variables["scope0"]).toEqual({
      requestSource: "eyeball", datetime_geq: "2026-01-12T09:56:00Z", datetime_lt: "2026-01-12T10:01:00Z",
      edgeResponseStatus_geq: 500, edgeResponseStatus_lt: 600,
      OR: [{ clientRequestHTTPHost: root, AND: [{ userAgent_neq: "HealthCheck/1" }], clientRequestPath_in: ["/", "/webhook"] }],
    });
    expect(result.recent.map((x) => x.payload.minute)).toEqual([minute - 4 * min, minute - 3 * min, minute - 2 * min, minute - min, minute]);
    expect(qualities(result.recent)).toEqual(["idle", "idle", "idle", "idle", "complete"]);
    expect(result.recent.at(-1)!.payload.hosts).toContainEqual({
      name: root, ok: 2, app4xx: 0, blocked: 0, rateLimited: 0, aborted: 0, failed: 3, topRoutes: [{ route: "/", failed: 2 }],
    });
    expect(result.issues).toEqual([]);
    expectContract(...result.recent);
  });

  it("uses 10-zone requests and makes no path or history query for a healthy target without those checks", async () => {
    const targets = Array.from({ length: 11 }, (_, i): ServiceTarget => ({
      root: `site-${i}.example.test`, settings: withChecks({ http_4xx_spike: { enabled: false, severity: "minor" } }),
      hosts: [{ name: `site-${i}.example.test`, zoneTag: i.toString(16).padStart(32, "0") }],
    }));
    const { send, calls } = analytics([]);
    const result = await collectEdge(targets, now, send);
    expect(sizes(calls)).toEqual([10, 1]);
    expect(result.recent).toHaveLength(55);
    expect(qualities(result.recent).every((q) => q === "idle")).toBe(true);
    expect(result.baseline).toEqual([]);
  });

  it("queries every initial zone batch before spending requests refining truncated pages", async () => {
    const targets = Array.from({ length: 11 }, (_, i): ServiceTarget => ({
      root: `site-${i}.example.test`, settings,
      hosts: [{ name: `site-${i}.example.test`, zoneTag: i.toString(16).padStart(32, "0") }],
    }));
    const first = targets[0]!.root, last = targets[10]!.root;
    const { send, calls } = analytics([
      row(first, minute, 200, 1), row(first, minute, 302, 1), row(first, minute, 503, 1), row(last, minute, 200, 5),
    ]);
    const result = await collectEdge(targets, now, send, { baseline: false, rowLimit: 3, maxRequests: 2 });
    expect(qualities(result.recent.filter((x) => x.service === last))).toEqual(["idle", "idle", "idle", "idle", "complete"]);
    expect(result.recent.find((x) => x.service === last && x.payload.minute === minute)?.payload.hosts[0]?.ok).toBe(5);
    expect(qualities(result.recent.filter((x) => x.service === first))).toEqual(Array(5).fill("unknown"));
    expect(calls[1]?.request.variables["zone0"]).toBe(targets[10]!.hosts[0]!.zoneTag);
    expect(result.issues).toContain("budget");
  });

  it("never spends the last available totals request refining recent data before the baseline's first pass", async () => {
    const { send } = analytics([
      row(root, minute, 200, 1), row(root, minute, 302, 1), row(root, minute, 503, 1), row(root, minute - week, 200, 30),
    ]);
    const result = await collectEdge([target], now, send, { rowLimit: 3, maxRequests: 2 });
    expect(result.recent.at(-1)?.payload.quality).toBe("unknown");
    expect(result.baseline.at(-1)?.payload.quality).toBe("complete");
  });

  it("fetches the same UTC slice a week earlier only for targets that enable the 4xx check, and detects the spike end to end", async () => {
    const off: ServiceTarget = { root: "off.example.test", settings: withChecks({ http_4xx_spike: { enabled: false, severity: "minor" } }),
      hosts: [{ name: "off.example.test", zoneTag: "b".repeat(32) }] };
    const { send, calls } = analytics([
      row(root, minute, 200, 20), row(root, minute, 404, 10), row(root, minute - week, 200, 27), row(root, minute - week, 404, 3),
    ]);
    const result = await collectEdge([target, off], now, send);
    expect(sizes(calls)).toEqual([2, 1]);
    expect(calls[1]!.request.variables).toMatchObject({
      zone0: zoneTag, scope0: { datetime_geq: "2026-01-05T09:56:00Z", datetime_lt: "2026-01-05T10:01:00Z" },
    });
    const mine = result.recent.filter((x) => x.service === root);
    expect(result.baseline.map((x) => x.service)).toEqual(Array(5).fill(root));
    expect(result.baseline.at(-1)!.payload.minute).toBe(minute - week);
    const history = rememberEdge(new Map(), [...mine, ...result.baseline]);
    expect(evaluateEdge(mine.at(-1)!, history, settings)).toContainEqual(expect.objectContaining({ key: "http_4xx_spike", active: true }));
    expectContract(...result.baseline);
  });

  it("re-queries saturated scopes by minute, then host, instead of using a partial page", async () => {
    const dataset = [
      ...Array.from({ length: 4 }, (_, i) => row(root, minute - (4 - i) * min, 200, 5)),
      row(root, minute, 200, 3), row(root, minute, 302, 1), row(brand, minute, 200, 2),
    ];
    const { send, calls } = analytics(dataset);
    const result = await collectEdge([target], now, send, { baseline: false, rowLimit: 3 });
    expect(calls.some(({ request }) => (request.variables["scope0"] as Scope).OR.length === 1)).toBe(true);
    expect(result.issues).toEqual([]);
    expect(qualities(result.recent)).toEqual(Array(5).fill("complete"));
    expect(result.recent.at(-1)!.payload.hosts.map((h) => [h.name, h.ok])).toEqual([[root, 4], [brand, 2]]);
  });

  it("marks only the minute whose smallest scope is still saturated as unknown", async () => {
    const dataset = [row(root, minute, 200, 3), row(root, minute, 302, 1), row(root, minute, 404, 1)];
    const { send, calls } = analytics(dataset);
    const result = await collectEdge([target], now, send, { baseline: false, rowLimit: 3 });
    expect(calls.some(({ request }) => (request.variables["scope0"] as Scope).OR.length === 1)).toBe(true);
    expect(qualities(result.recent)).toEqual(["idle", "idle", "idle", "idle", "unknown"]);
    expect(result.issues).toEqual(["truncated"]);
  });

  it("fails the unfinished scope closed when it runs out of request budget", async () => {
    const { send, calls } = analytics([row(root, minute, 200, 100)]);
    const result = await collectEdge([target], now, send, { baseline: false, rowLimit: 1, maxRequests: 1 });
    expect(calls).toHaveLength(1);
    expect(qualities(result.recent)).toEqual(Array(5).fill("unknown"));
    expect(result.issues).toEqual(["budget"]);
  });

  it("keeps the other zone when one zone's response is unusable", async () => {
    const second: ServiceTarget = { root: "other.example.test", settings, hosts: [{ name: "other.example.test", zoneTag: "b".repeat(32) }] };
    const { send } = analytics([row(root, minute, 200, 3), row("other.example.test", minute, 200, 3)], (viewer) => { delete viewer["z0"]; });
    const result = await collectEdge([target, second], now, send, { baseline: false });
    expect(result.recent.filter((x) => x.payload.minute === minute).map((x) => [x.service, x.payload.quality]))
      .toEqual([[root, "unknown"], ["other.example.test", "complete"]]);
    expect(result.issues).toEqual(["invalid_response"]);
  });

  it("marks extrapolated data unknown and reports the reason", async () => {
    const { send } = analytics([{ ...row(root, minute, 200, 100), sampleInterval: 20 }]);
    const result = await collectEdge([target], now, send, { baseline: false });
    expect(result.recent.at(-1)!.payload).toMatchObject({ quality: "unknown", hosts: [] });
    expect(result.issues).toEqual(["sampled"]);
    expect(result.sampled).toEqual([root]);
  });

  it("treats path details as optional: a failed path query leaves totals alone", async () => {
    const dataset = [
      row(root, minute, 503, 7), row(root, minute, 200, 3),
      { ...row(root, minute, 503, 4), path: "/" }, { ...row(root, minute, 503, 3), path: "/webhook" },
    ];
    const real = analytics(dataset).send;
    const second = await collectEdge([target], now, async (request, signal) =>
      request.query.includes("EdgePaths") ? new Response("private-value", { status: 500 }) : real(request, signal), { baseline: false });
    expect(second.recent.at(-1)!.payload.quality).toBe("complete");
    expect(second.recent.at(-1)!.payload.hosts[0]).toMatchObject({ failed: 7, topRoutes: [] });
    expect(second.issues).toEqual(["http"]);
  });

  it.each([
    ["partial GraphQL error", () => Response.json({ data: { viewer: { z0: [{ httpRequestsAdaptiveGroups: [] }] } }, errors: [{ message: "private-value" }] })],
    ["missing zone", () => Response.json({ data: { viewer: { z0: [] } }, errors: null })],
    ["bad dimension", () => Response.json({ data: { viewer: { z0: [{ httpRequestsAdaptiveGroups: [{ count: 1, dimensions: {} }] }] } } })],
    ["HTML", () => new Response("<html>private-value", { headers: { "content-type": "text/html" } })],
    ["oversized JSON", () => new Response(`{"data":"${"x".repeat(2 * 1024 * 1024)}"}`, { headers: { "content-type": "application/json" } })],
    ["server error", () => new Response("private-value", { status: 503 })],
    ["network error", () => { throw new Error("private-value"); }],
  ] as const)("does not recover from a %s", async (_, response) => {
    const result = await collectEdge([target], now, async () => response(), { baseline: false });
    expect(qualities(result.recent)).toEqual(Array(5).fill("unknown"));
    expect(evaluateEdge(result.recent.at(-1)!, rememberEdge(new Map(), [traffic(minute - min, 1, 2)]), settings)).toEqual([]);
    expect(result.issues).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain("private-value");
  });

  it("stops spending requests when throttled and reports Retry-After without response text", async () => {
    const send = vi.fn<QueryGraphQL>().mockResolvedValue(new Response("private-value", { status: 429, headers: { "Retry-After": "60" } }));
    const result = await collectEdge([target], now, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(result.retryAfterMs).toBe(60_000);
    expect(result.issues).toEqual(["rate_limited"]);
    expect(qualities([...result.recent, ...result.baseline])).toEqual(Array(10).fill("unknown"));
    expect(JSON.stringify(result)).not.toContain("private-value");
  });

  it("rejects ambiguous service or hostname ownership before sending anything", async () => {
    const send = vi.fn<QueryGraphQL>();
    const copy = { ...target, root: "copy.example.test" };
    await expect(collectEdge([target, copy], now, send)).rejects.toThrow("hostname");
    await expect(collectEdge([target, target], now, send)).rejects.toThrow("service");
    await expect(collectEdge([{ ...target, hosts: [{ name: root, zoneTag: "not-a-zone" }] }], now, send)).rejects.toThrow("hostname");
    await expect(collectEdge([{ ...target, hosts: [{ name: "Shop.Example.Test", zoneTag }] }], now, send)).rejects.toThrow("hostname");
    await expect(collectEdge([target], 1, send)).rejects.toThrow("time");
    expect(send).not.toHaveBeenCalled();
  });
});

/** What Cloudflare returns for a count estimated from requests that each stand for `w`: the total and its variance. */
function sampledRow(name: string, at: number, status: number, weights: readonly number[]): EdgeRow {
  const count = Math.round(weights.reduce((a, b) => a + b, 0));
  return { name, minute: at, edgeStatus: status, originStatus: status, count, sampleInterval: count / weights.length,
    ...(count > weights.length ? { variance: weights.reduce((a, w) => a + w * (w - 1), 0) } : {}) };
}
const each = (n: number, w: number) => Array<number>(n).fill(w);

describe("sampled traffic", () => {
  const now = minute + 60_000 + SETTLE_MINUTES * 60_000;
  const sampledMinute = (at: number, ok: readonly number[], failed: readonly number[]) =>
    observe(at, [...(ok.length ? [sampledRow(root, at, 200, ok)] : []), ...(failed.length ? [sampledRow(root, at, 503, failed)] : [])]);
  const keys = (obs: EdgeObservation, previous: EdgeObservation[] = [], using = settings) =>
    evaluateEdge(obs, rememberEdge(new Map(), previous), using).map((s) => [s.key, s.active]);
  const run = (n: number, make: (at: number) => EdgeObservation) => Array.from({ length: n }, (_, i) => make(minute - (n - 1 - i) * 60_000));

  it("keeps a busy host's estimated minute, with how far it may be off", () => {
    const obs = sampledMinute(minute, [...each(2000, 1), ...each(400, 2)], each(3, 1));
    expect(obs.payload.quality).toBe("complete");
    expect(obs.payload.hosts.find((h) => h.name === root)).toMatchObject({ ok: 2800, failed: 3, spread: { ok: 800, app4xx: 0, failed: 0 } });
    expect(obs.payload.hosts.find((h) => h.name === root)!.spread!.interval).toBeGreaterThan(1.16);
    expect(validObservation(obs)).toBe(true);
    // An exact minute is stored exactly as before.
    expect(traffic(minute, 100, 1).payload.hosts.find((h) => h.name === root)).not.toHaveProperty("spread");
  });

  it("raises an outage on a sampled host, and clears it once healthy", () => {
    const down = run(settings.checks.http_unavailable!.duration_minutes, (at) => sampledMinute(at, each(20, 2), each(900, 1.5)));
    expect(keys(down.at(-1)!, down.slice(0, -1))).toContainEqual(["http_unavailable", true]);
    const up = sampledMinute(minute + 60_000, each(2000, 1.3), []);
    expect(keys(up, down)).toEqual(expect.arrayContaining([["http_unavailable", false], ["http_5xx", false]]));
  });

  it("does not take two recorded errors standing for three as three errors", () => {
    const using = withChecks({ http_5xx: { enabled: true, severity: "major", window_minutes: 1, min_ratio: 0.0001, min_errors: 3 } });
    expect(keys(sampledMinute(minute, each(2000, 1.2), [1, 2]), [], using).filter(([k]) => k === "http_5xx")).toEqual([]);
    // Three exact ones still are.
    expect(keys(traffic(minute, 2000, 3), [], using)).toContainEqual(["http_5xx", true]);
    // As are more than enough estimated ones.
    expect(keys(sampledMinute(minute, each(2000, 1.2), each(40, 2)), [], using)).toContainEqual(["http_5xx", true]);
  });

  it("decides nothing when the limit lies inside the range, neither raising nor clearing", () => {
    // About half failed, each recorded request standing for 20.
    const obs = sampledMinute(minute, each(10, 20), each(11, 20));
    expect(keys(obs, run(4, (at) => sampledMinute(at - 60_000, each(10, 20), each(11, 20)))).filter(([k]) => k === "http_unavailable")).toEqual([]);
  });

  it("does not call a heavily sampled minute clean just because no error was recorded", () => {
    const using = withChecks({ http_5xx: { enabled: true, severity: "major", window_minutes: 1, min_ratio: 0.05, min_errors: 3 } });
    expect(keys(sampledMinute(minute, each(5, 50), []), [], using).filter(([k]) => k === "http_5xx")).toEqual([]);
    expect(keys(sampledMinute(minute, each(5000, 50), []), [], using)).toContainEqual(["http_5xx", false]);
  });

  it("asks for the range, and keeps a sampled minute without one unknown", async () => {
    const { send, calls } = analytics([row(root, minute, 200, 100)]);
    await collectEdge([target], now, send, { baseline: false });
    expect(calls[0]!.request.query).toContain("confidence(level: 0.95) { count { upper } }");
  });

  it("reads Cloudflare's range into a variance", async () => {
    // As returned live: 37 requests estimated from 34 recorded ones, at most 41.80 with 95% confidence.
    const { send } = analytics([{ ...row(root, minute, 200, 37), sampleInterval: 37 / 34 }], (viewer) => {
      const [zone] = viewer["z0"] as [{ httpRequestsAdaptiveGroups: Record<string, unknown>[] }];
      for (const g of zone.httpRequestsAdaptiveGroups) g["confidence"] = { count: { upper: 41.800911676355305 } };
    });
    const result = await collectEdge([target], now, send, { baseline: false });
    expect(result.issues).toEqual([]);
    expect(result.sampled).toBeUndefined();
    expect(result.recent.at(-1)!.payload.quality).toBe("complete");
    expect(result.recent.at(-1)!.payload.hosts.find((h) => h.name === root)).toMatchObject({ ok: 37, spread: { ok: 6, failed: 0, interval: 1.09 } });
  });

  it("rarely raises on healthy traffic and reliably on a real rise, whatever the sampling (simulated)", () => {
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const using = withChecks({ http_5xx: { enabled: true, severity: "major", window_minutes: 1, min_ratio: 0.05, min_errors: 3 } });
    /** Each true request is recorded with probability 1/w and then stands for w. */
    const thin = (n: number, w: number) => { let k = 0; for (let i = 0; i < n; i++) if (random() < 1 / w) k++; return each(k, w); };
    const raised = (total: number, share: number, w: number) => {
      let hits = 0;
      for (let i = 0; i < 300; i++) {
        const failed = Math.round(total * share);
        if (keys(sampledMinute(minute, thin(total - failed, w), thin(failed, w)), [], using).some(([k, on]) => k === "http_5xx" && on)) hits++;
      }
      return hits / 300;
    };
    for (const w of [2, 5, 10]) {
      expect(raised(2000, 0.02, w), `2% errors, 1 in ${w} recorded`).toBeLessThan(0.01);
      expect(raised(2000, 0.05, w), `exactly at the limit, 1 in ${w} recorded`).toBeLessThan(0.06);
      expect(raised(2000, 0.2, w), `20% errors, 1 in ${w} recorded`).toBeGreaterThan(0.99);
    }
  });
});
