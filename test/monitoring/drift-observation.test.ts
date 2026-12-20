import { describe, expect, it, vi } from "vitest";
import type { FetchFn } from "../../src/core/http.js";
import { Secrets } from "../../src/core/secrets.js";
import { monitoringDriftLines, observeDrift } from "../../src/monitoring/drift.js";
import * as observation from "../../src/monitoring/drift-observation.js";
import type { LegacyHistoryPage, LegacyHistoryRead } from "../../src/monitoring/drift-observation.js";
import { monitorDescription } from "../../src/oneuptime/monitors.js";
import { config, desiredOf, now, shop, workerName } from "./fake-transport.js";

const minute = 60_000, brand = "brand.example.test", stage = "stage.example.test";
const window = { from: now - 8 * 24 * 60 * minute, to: now };
const prod = { service: shop, environment: "prod" };
const staging = { service: stage, environment: "staging" };
const originId = "fixture-root-monitor", brandId = "fixture-brand-monitor", stageId = "fixture-staging-monitor";
const prodIds = [originId, brandId];
const allIds = [...prodIds, stageId];

function reviewed() {
  const input = config();
  const root = input.droplets[0]!;
  root.file.web!.hostnames = [brand];
  input.droplets.push({ ...root, source: "fixture-stage.yaml", file: {
    ...root.file, name: stage, env: "staging", web: { ...root.file.web!, hostnames: [] },
  } });
  return desiredOf(input);
}

function observed() {
  const desired = reviewed();
  const owned = desired.droplets.flatMap((node) => node.monitors.map(({ hostname, path }) => {
    const key = `${hostname}${path}`;
    return {
      id: hostname === shop ? originId : hostname === brand ? brandId : stageId,
      description: monitorDescription(key, "fixture.yaml"),
      url: `https://${key}`, type: "Website", name: "unrelated fixture title", key, raw: null,
    };
  }));
  return { owned, complete: true };
}

const row = (id: string, monitorIds: string[], start = now - 12 * minute, end: number | null = now - 11 * minute) =>
  ({ id, monitorIds, start, end, title: "fixture-sensitive-title", details: "fixture-sensitive-details" });
// The local fixture's ownership evidence is independent of the current inventory and requested scope.
const historicalOwners = new Map([[originId, prod], [brandId, prod], [stageId, staging], ["fixture-health-monitor", prod]]);
const historyBindings = (monitorIds: string[] = allIds) => monitorIds.map((monitorId) =>
  ({ monitorId, ...historicalOwners.get(monitorId)!, from: window.from - minute, through: window.to }));
const page = (records: LegacyHistoryPage["records"] = [], nextCursor: string | null = null, monitorIds: string[] = allIds) =>
  ({ records, nextCursor, snapshot: "fixture-snapshot-1", coverage: { from: window.from, through: window.to, monitorIds },
    bindings: historyBindings(monitorIds) });
const read = (source: LegacyHistoryRead, services = [prod, staging], signal = new AbortController().signal) =>
  observation.legacyShadowReader(reviewed(), observed(), source)(services, window, signal);

it("projects sanitized origin and brand history by observed monitor ID, with exact environment attribution", async () => {
  expect(typeof observation.legacyShadowReader).toBe("function");
  const sharedStart = now - 12 * minute, sharedEnd = now - 11 * minute;
  const source = vi.fn<LegacyHistoryRead>(async ({ cursor }) => cursor === undefined
    ? page([row("fixture-origin-incident", [originId]), row("fixture-stage-incident", [stageId])], "next-1")
    : page([row("fixture-brand-incident", [brandId]), row("fixture-carry-in", prodIds, window.from - minute, null)]));
  await expect(read(source)).resolves.toEqual([
    { id: "fixture-origin-incident", ...prod, start: sharedStart, end: sharedEnd },
    { id: "fixture-stage-incident", ...staging, start: sharedStart, end: sharedEnd },
    { id: "fixture-brand-incident", ...prod, start: sharedStart, end: sharedEnd },
    { id: "fixture-carry-in", ...prod, start: window.from - minute, end: null },
  ]);
  expect(source.mock.calls).toHaveLength(2);
  for (const [{ monitorIds, window: requested, limit }] of source.mock.calls) {
    expect([...monitorIds].sort()).toEqual([...allIds].sort());
    expect(requested).toEqual(window);
    expect(limit).toBe(64);
  }
  expect(source.mock.calls.map(([request]) => request.cursor)).toEqual([undefined, "next-1"]);
});

it("returns an empty set only for fully covered history of every requested monitor", async () => {
  await expect(read(async () => page())).resolves.toEqual([]);
  await expect(read(async () => undefined)).resolves.toBeUndefined();
  await expect(read(async () => page([], null, [originId, stageId]))).resolves.toBeUndefined();
});

describe("refuses ambiguous or unreviewed monitor attribution without reading history", () => {
  it.each(["missing brand ID", "duplicate managed key", "same ID on two keys", "title-only fallback", "unmanaged lookalike",
    "stale target", "duplicate reviewed key in another environment", "shared hostname on a different path", "wrong environment",
    "duplicate request", "no explicit environment", "managed name fallback collision", "incomplete inventory"])("%s", async (problem) => {
    const desired = reviewed(), inventory = observed();
    const brandMonitor = inventory.owned.find(({ id }) => id === brandId)!;
    const rootMonitor = inventory.owned.find(({ id }) => id === originId)!;
    const other = desired.droplets.find(({ name }) => name === stage)!;
    let scopes = [prod];
    switch (problem) {
      case "missing brand ID": inventory.owned = inventory.owned.filter(({ id }) => id !== brandId); break;
      case "duplicate managed key": inventory.owned.push({ ...brandMonitor, id: "fixture-duplicate" }); break;
      case "same ID on two keys": brandMonitor.id = stageId; break;
      case "title-only fallback": Object.assign(brandMonitor, { description: "managed-by:infra-sync", name: brandMonitor.key }); break;
      case "managed name fallback collision": inventory.owned.push({ ...brandMonitor, id: "fixture-duplicate", description: "managed-by:infra-sync", name: brandMonitor.key }); break;
      case "incomplete inventory": inventory.complete = false; break;
      case "unmanaged lookalike": brandMonitor.description = `other-tool ${brandMonitor.key}`; break;
      case "stale target": rootMonitor.url = "https://stale.example.test/"; break;
      case "duplicate reviewed key in another environment": other.monitors.push(desired.droplets.find(({ name }) => name === shop)!.monitors[0]!); break;
      case "shared hostname on a different path": other.monitors.push({ hostname: brand, path: "/different", role: "brand", type: "http", acceptApp404: false, title: "fixture" }); break;
      case "wrong environment": scopes = [{ ...prod, environment: "staging" }]; break;
      case "duplicate request": scopes = [prod, prod]; break;
      case "no explicit environment": {
        delete desired.droplets.find(({ name }) => name === shop)!.env;
        scopes = [{ ...prod, environment: "unspecified" }];
        break;
      }
    }
    const source = vi.fn<LegacyHistoryRead>(async () => page([], null, prodIds));
    const reader = observation.legacyShadowReader(desired, inventory, source);
    await expect(reader(scopes, window, new AbortController().signal)).resolves.toBeUndefined();
    expect(source).not.toHaveBeenCalled();
  });
});

it.each([
  ["missing coverage range", { coverage: { from: window.from, monitorIds: allIds } }],
  ["missing old history", { coverage: { from: window.from + 1, through: now, monitorIds: allIds } }],
  ["stale high-water mark", { coverage: { from: window.from, through: now - 1, monitorIds: allIds } }],
  ["a missing terminal cursor", { nextCursor: undefined }],
  ["an empty non-final page", { nextCursor: "next-1", records: [] }],
  ["a missing record", { records: Array(1) }],
  ["a missing close timestamp", { records: [{ ...row("fixture-id", [originId]), end: undefined }] }],
  ["an invalid interval", { records: [row("fixture-id", [originId], now - 1, now - 2)] }],
  ["an out-of-window incident", { records: [row("fixture-id", [originId], window.to, null)] }],
  ["an untrusted incident identifier", { records: [row("fixture incident description", [originId])] }],
  ["an unmapped monitor", { records: [{ ...row("fixture-id", ["unrelated-monitor"]), title: shop }] }],
  ["a mixed-environment incident", { records: [row("fixture-id", [originId, stageId])] }],
  ["an incident without monitor IDs", { records: [row("fixture-id", [])] }],
])("refuses %s rather than returning a partial comparison", async (_, patch) => {
  const candidate = { ...page([row("fixture-valid", [originId])]), ...patch } as LegacyHistoryPage;
  await expect(read(async () => candidate)).resolves.toBeUndefined();
});

it("does not treat a list containing all expected IDs as proof of current inventory completeness", async () => {
  const inventory = { owned: observed().owned } as ReturnType<typeof observed>;
  const source = vi.fn<LegacyHistoryRead>(async () => page());
  const reader = observation.legacyShadowReader(reviewed(), inventory, source);
  await expect(reader([prod, staging], window, new AbortController().signal)).resolves.toBeUndefined();
  expect(source).not.toHaveBeenCalled();
});

it.each([
  ["ID coverage without ownership evidence", undefined],
  ["a historical brand reassignment to another service", historyBindings().map((b) => b.monitorId === brandId ? { ...b, service: stage } : b)],
  ["a historical environment change", historyBindings().map((b) => b.monitorId === brandId ? { ...b, environment: "staging" } : b)],
  ["ownership that begins after the window starts", historyBindings().map((b) => b.monitorId === brandId ? { ...b, from: window.from + 1 } : b)],
  ["ownership that expires before the window ends", historyBindings().map((b) => b.monitorId === brandId ? { ...b, through: window.to - 1 } : b)],
  ["ambiguous historical ownership", historyBindings([originId, originId, stageId])],
])("rejects %s even with complete incident coverage", async (_, bindings) => {
  await expect(read(async () => ({ ...page(), bindings } as LegacyHistoryPage))).resolves.toBeUndefined();
});

it("requires stable attribution back to the opening of a carry-in incident for every linked monitor", async () => {
  const first = page([row("fixture-first", [originId])], "next-1");
  const next = page([row("fixture-carry-in", prodIds, window.from - minute, null)]);
  first.bindings = next.bindings = historyBindings().map((b) => b.monitorId === brandId ? { ...b, from: window.from - 1 } : b);
  await expect(read(async ({ cursor }) => cursor === undefined ? first : next)).resolves.toBeUndefined();
});

it("rejects a staging record in a production-only history even with valid timestamps", async () => {
  await expect(read(async () => page([row("fixture-id", [stageId])], null, prodIds), [prod])).resolves.toBeUndefined();
});

it.each(["changed snapshot", "changed coverage", "changed ownership evidence", "duplicate incident", "repeated cursor"])("does not stitch pages across %s", async (problem) => {
  const initial = page([row("fixture-first", [originId])], "next-1");
  const next = page([row("fixture-second", [brandId])]);
  if (problem === "changed snapshot") next.snapshot = "fixture-snapshot-2";
  if (problem === "changed coverage") next.coverage = { ...next.coverage, from: window.from - 1 };
  if (problem === "changed ownership evidence") next.bindings = historyBindings().map((b) => ({ ...b, from: b.from - 1 }));
  if (problem === "duplicate incident") next.records = [row("fixture-first", [stageId])];
  if (problem === "repeated cursor") next.nextCursor = "next-1";
  const source = vi.fn<LegacyHistoryRead>(async ({ cursor }) => cursor === undefined ? initial : next);
  await expect(read(source)).resolves.toBeUndefined();
  expect(source).toHaveBeenCalledTimes(2);
});

it("refuses overfilled pages and stops a continuation at the page cap", async () => {
  await expect(read(async ({ limit }) => page(Array.from({ length: limit + 1 }, (_, i) => row(`fixture-${i}`, [originId]))))).resolves.toBeUndefined();
  let calls = 0;
  const source: LegacyHistoryRead = async () => {
    const index = ++calls;
    if (index > 32) throw new Error("exceeded history page budget");
    return page([row(`fixture-${index}`, [originId])], `next-${index}`);
  };
  await expect(read(source)).resolves.toBeUndefined();
  expect(calls).toBe(32);
});

it("refuses more history records than the comparison accepts", async () => {
  const source: LegacyHistoryRead = async ({ cursor, limit }) => {
    const i = cursor === undefined ? 0 : Number(cursor);
    return page(Array.from({ length: limit }, (_, j) => row(`fixture-${i}-${j}`, [originId])), i === 31 ? null : String(i + 1));
  };
  await expect(read(source)).resolves.toBeUndefined();
});

it("does not read already-cancelled or invalid windows", async () => {
  const abort = new AbortController();
  abort.abort("fixture-sensitive-reason");
  const source = vi.fn<LegacyHistoryRead>(async () => page());
  const reader = observation.legacyShadowReader(reviewed(), observed(), source);
  await expect(reader([prod], window, abort.signal)).resolves.toBeUndefined();
  for (const invalid of [{ from: now, to: now }, { from: NaN, to: now }, { from: window.from - 1, to: now }]) {
    await expect(reader([prod], invalid, new AbortController().signal)).resolves.toBeUndefined();
  }
  expect(source).not.toHaveBeenCalled();
});

it("aborts a source on caller cancellation and suppresses its rejection", async () => {
  const abort = new AbortController();
  let signal: AbortSignal | undefined;
  const result = read(async (request) => {
    signal = request.signal;
    return new Promise((_, reject) => request.signal.addEventListener("abort", () => reject(new Error("fixture-sensitive-error")), { once: true }));
  }, [prod], abort.signal);
  abort.abort("fixture-sensitive-reason");
  await expect(result).resolves.toBeUndefined();
  expect(signal?.aborted).toBe(true);
  expect(signal?.reason).not.toBe("fixture-sensitive-reason");
});

it("shares one four-second deadline across pages even when the source ignores cancellation", async () => {
  vi.useFakeTimers();
  try {
    const source = vi.fn<LegacyHistoryRead>(async ({ cursor }) => {
      if (cursor !== undefined) return new Promise(() => {});
      await new Promise<void>((resolve) => setTimeout(resolve, 3_000));
      return page([row("fixture-first", [originId])], "next-1");
    });
    const finish = vi.fn();
    const result = read(source).then(finish);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(source).toHaveBeenCalledTimes(2);
    expect(finish).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(finish).toHaveBeenCalledWith(undefined);
    expect(source.mock.calls[1]![0].signal.aborted).toBe(true);
    await result;
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("does not start another page after elapsed time exhausts the deadline before the timer can run", async () => {
  const initialAt = performance.now();
  const clock = vi.spyOn(performance, "now").mockReturnValue(initialAt);
  try {
    const source = vi.fn<LegacyHistoryRead>(async ({ cursor }) => {
      if (cursor !== undefined) return page();
      clock.mockReturnValue(initialAt + 4_001);
      return page([row("fixture-first", [originId])], "next-1");
    });
    await expect(read(source)).resolves.toBeUndefined();
    expect(source).toHaveBeenCalledTimes(1);
    expect(source.mock.calls[0]![0].signal.aborted).toBe(true);
  } finally {
    clock.mockRestore();
  }
});

it("attributes a reviewed linked health monitor to its root service without exposing the target", async () => {
  const desired = desiredOf(config(2));
  const node = desired.droplets.find(({ name }) => name === workerName(1))!;
  node.healthMonitor = { type: "tcp", privateIpv4: "192.0.2.11", port: 1234 };
  const key = `health:${node.name}`;
  const id = "fixture-health-monitor";
  const inventory = observed();
  inventory.owned.push({ id, key, description: monitorDescription(key, "fixture.yaml"), url: "tcp://192.0.2.11:1234",
    type: "Port", name: "arbitrary title", raw: null });
  const result = await observation.legacyShadowReader(desired, inventory,
    async () => page([row("fixture-health-incident", [id])], null, [originId, id]))([prod], window, new AbortController().signal);
  expect(result).toEqual([{ id: "fixture-health-incident", ...prod, start: now - 12 * minute, end: now - 11 * minute }]);
});

it("feeds real drift comparison without leaking legacy IDs, titles, scope, cursor or source errors", async () => {
  const desired = reviewed();
  const origin = "https://fixture-operator.example.test";
  const start = now - 10 * minute;
  const status = { generation: 7, highWater: 7, installed: true, activeHash: "a".repeat(64), revision: 14,
    mode: "shadow", heartbeats: {}, candidate: null, queued: 0, suspended: false, skippedReopens: 0,
    pipeline: { at: now, healthy: true }, lastProcessedMinute: now - minute };
  const fetch: FetchFn = async (url, init) => {
    const request = new URL(url);
    expect(request.origin).toBe(origin);
    expect(init?.method).toBe("GET");
    const service = request.searchParams.get("service");
    if (service !== shop && service !== stage) throw new Error("unexpected fixture scope");
    const scope = service === shop ? prod : staging;
    let body: unknown;
    if (request.pathname === "/v1/status") body = status;
    else if (request.pathname === "/v1/shadow") {
      body = { generation: 7, revision: 14, coverage: { ...scope, from: now - 60 * minute, through: now },
        evictions: { expired: 0, overflow: 0, gapOverflow: 0, orphaned: 0 }, nextCursor: null, records: service === shop ? [
          { ...prod, generation: 1, start, end: start + minute, severity: "major", wouldPage: true, evidenceQuality: "complete", legacyIncidentIds: [] },
          { ...prod, generation: 0, start: now - 40 * minute, end: now - 39 * minute, severity: null, wouldPage: false, evidenceQuality: "unknown", legacyIncidentIds: [] },
        ] : [] };
    } else throw new Error("unexpected fixture path");
    return Response.json(body, { headers: { "cache-control": "no-store" } });
  };
  const run = (source: LegacyHistoryRead) => observeDrift({ mode: "drift", account: desired.account,
    allowWrites: false, now: () => new Date(now), sleep: async () => {}, fetch,
    secrets: new Secrets({ MONITORING_DRIFT_ORIGIN: origin, MONITORING_DRIFT_READ_TOKEN: "fixture-read-token-for-test-only-1234" }),
  }, desired, { at: now, access: new Map() }, origin, observation.legacyShadowReader(desired, observed(), source));
  const result = await run(async ({ cursor }) => cursor === undefined
    ? page([row("fixture-brand-incident", [brandId], start, start + minute)], "fixture-private-cursor")
    : page([row("fixture-origin-incident", [originId], start, start + minute), row("fixture-staging-incident", [stageId], start, start + minute)]));
  expect(result?.shadow?.comparison).toEqual(expect.arrayContaining([
    "Matched grouped incidents: 1", "Legacy-only outages: 1", "Shadow-only incidents: 0",
    "Unknown-data periods: 1 (1 min); legacy outages not judged: 0",
  ]));
  const failed = await run(async ({ cursor }) => {
    if (cursor !== undefined) throw new Error("fixture-sensitive-error");
    return page([row("fixture-brand-incident", [brandId], start, start + minute)], "fixture-private-cursor");
  });
  expect(failed?.shadow?.comparison).toBeUndefined();
  expect(monitoringDriftLines(failed)).toContain("Shadow comparison: unavailable");
  expect(JSON.stringify([result, failed, monitoringDriftLines(result), monitoringDriftLines(failed)]))
    .not.toMatch(/example\.|fixture-|\bstaging\b|\bprod\b/);
});
