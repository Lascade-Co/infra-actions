import { expect, it, vi } from "vitest";
import type { FetchFn } from "../../src/core/http.js";
import type { RunMode } from "../../src/core/plan.js";
import { newReport } from "../../src/core/report.js";
import { Secrets } from "../../src/core/secrets.js";
import { monitoringDriftLines, monitoringDriftNeedsAttention, observeDrift, type LegacyShadowRead } from "../../src/monitoring/drift.js";
import { targetOf, type AgentObserved } from "../../src/monitoring/plan.js";
import { MAX_CLOCK_SKEW_MS } from "../../src/monitoring/worker-contract.js";
import { renderDriftReport, renderTelegram } from "../../src/output/index.js";
import { config, desiredOf, enrolled, now, shop, workerName } from "./fake-transport.js";

const origin = "https://operator.example.test";
const token = "synthetic-read-only-bearer-for-testing";
const env = { MONITORING_DRIFT_ORIGIN: origin, MONITORING_DRIFT_READ_TOKEN: token };
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
const status = {
  generation: 7, highWater: 7, installed: true, activeHash: "a".repeat(64), revision: 14, mode: "shadow", heartbeats: {}, candidate: null,
  queued: 0, suspended: false, skippedReopens: 0, pipeline: { at: now, healthy: true, issues: [] }, lastProcessedMinute: now - 60_000,
};
const coverage = { service: shop, environment: "prod", from: now - 360_000, through: now };
const evictions = { expired: 8, overflow: 2, gapOverflow: 3, orphaned: 1 };
const record = { service: shop, environment: "prod", generation: 1, start: now - 180_000, end: now - 60_000,
  evidenceQuality: "complete", severity: "major", wouldPage: true, pages: 1, legacyIncidentIds: [], checks: ["agent_silent"] };
const page = { generation: 7, revision: 14, coverage, evictions, records: [record], nextCursor: null };

async function run(fetch: FetchFn, options: {
  desired?: ReturnType<typeof desiredOf>; inventory?: AgentObserved["inventory"]; legacyShadow?: LegacyShadowRead;
  mode?: RunMode; inputs?: Record<string, string>; pin?: string;
} = {}) {
  const desired = options.desired ?? desiredOf(config());
  const drift = await observeDrift({ mode: options.mode ?? "drift", account: desired.account,
    secrets: new Secrets(options.inputs ?? env), fetch, allowWrites: false, now: () => new Date(now), sleep: async () => {} },
    desired, { at: now, inventory: options.inventory, access: new Map() }, options.pin ?? origin, options.legacyShadow);
  return { drift };
}

const endpoint = (url: string, init?: RequestInit) => {
  const parsed = new URL(url);
  expect(parsed.origin).toBe(origin);
  expect(parsed.searchParams.get("service")).toBe(shop);
  expect(init?.method).toBe("GET");
  expect(init?.redirect).toBe("manual");
  expect(init?.body).toBeUndefined();
  expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
  return parsed;
};

it("drift_reports_mismatch_without_write", async () => {
  const desired = desiredOf(config(3));
  const known = { ...enrolled(), credentialGeneration: 3 };
  const target = targetOf(desired.droplets.find((d) => d.name === shop)!.monitoring!, known);
  const beat = { ...target, bootId: "synthetic-boot", at: now - 360_000, telemetryDrops: 3, recordingBytes: 0, features: [] };
  const inputStatus = { ...status, heartbeats: { [shop]: { ...beat, configHash: "d".repeat(64) }, [workerName(1)]: beat },
    highWater: 8, candidate: { generation: 8, hash: "b".repeat(64), preparedAt: now, heartbeats: {} },
    queued: 2, suspended: true, skippedReopens: 4, pipeline: { at: now - 360_000, healthy: false, issues: ["transport"] } };
  const fetch = vi.fn<FetchFn>(async (url, init) => endpoint(url, init).pathname === "/v1/status" ? json(inputStatus) : json(page));
  const { drift } = await run(fetch, { desired,
    inventory: new Map([[shop, known], [workerName(1), { ...known, deployed: undefined }]]),
  });
  expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(["/v1/status", "/v1/shadow"]);
  expect(drift).toMatchObject({ services: 1, statusAvailable: 1, configMismatches: 2, staleHeartbeats: 2,
    missingHeartbeats: 1, pendingEnrollment: 2, cronGaps: 1, pipelineGaps: 1, queued: 2, suspended: 1, skippedReopens: 4,
    shadow: { snapshots: 1, expected: 1 } });
  expect(drift?.shadow?.comparison).toBeUndefined();
  expect(JSON.stringify(drift)).not.toMatch(/example\.|synthetic-|d{64}/);
});

it("uses the exact known credential generation without assuming zero when inventory is absent", async () => {
  const desired = desiredOf(config());
  const known = { ...enrolled(), credentialGeneration: 12 };
  const pair = targetOf(desired.droplets[0]!.monitoring!, known);
  const heartbeat = { ...pair, at: now, bootId: "synthetic-boot", telemetryDrops: 0, recordingBytes: 0, features: [] };
  const fetch: FetchFn = async (url, init) => endpoint(url, init).pathname === "/v1/status"
    ? json({ ...status, heartbeats: { [shop]: heartbeat } }) : json(page);
  const inventory = new Map([[shop, known]]);
  expect((await run(fetch, { desired, inventory })).drift).toMatchObject({ configMismatches: 0, unknownAgents: 0 });
  expect((await run(fetch, { desired })).drift).toMatchObject({ configMismatches: 0, unknownAgents: 1 });
});

it("uses only explicit Drift credentials at an unambiguous HTTPS origin and rejects desired routes", async () => {
  const desired = desiredOf(config());
  desired.droplets[0]!.web!.hostnames.push("brand.example.test");
  const fetch = vi.fn<FetchFn>(async () => { throw new Error("unexpected request"); });
  const blocked = ["http://operator.example.test", `${origin}:443`, `${origin}/path`, `${origin}?`, `${origin}#`,
    "https://name@operator.example.test", "https://%6fperator.example.test", "https://127.1", "https://operator.example.test.",
    `https://${shop}`, "https://brand.example.test", `https://${desired.droplets[0]!.vpcHostname}`, `https://${desired.droplets[0]!.sshHostname}`];
  for (const url of blocked) expect((await run(fetch, { desired, pin: url, inputs: { ...env, MONITORING_DRIFT_ORIGIN: url } })).drift)
    .toMatchObject({ services: 1, statusAvailable: 0 });
  expect((await run(fetch, { desired, pin: "https://independent.example.test" })).drift).toMatchObject({ statusAvailable: 0 });
  expect((await run(fetch, { desired, inputs: { MONITORING_DRIFT_ORIGIN: origin } })).drift).toMatchObject({ statusAvailable: 0 });
  for (const mode of ["check", "apply"] as const) expect((await run(fetch, { mode, desired })).drift).toBeUndefined();
  const noOptIn = config();
  for (const { file } of noOptIn.droplets) delete file.monitoring;
  expect((await run(fetch, { desired: desiredOf(noOptIn) })).drift).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});

it("treats redirects, missing data and oversized responses as unavailable without exposing raw errors", async () => {
  for (const respond of [
    () => new Response("", { status: 302, headers: { location: "https://elsewhere.example.test/" } }),
    () => json({ generation: 1 }),
    () => json({ ...status, padding: "s".repeat(512 * 1024) }),
    () => { throw new Error(`synthetic-private-error ${token}`); },
  ]) {
    const fetch = vi.fn<FetchFn>(async (url, init) => { endpoint(url, init); return respond(); });
    const { drift } = await run(fetch);
    expect(drift).toMatchObject({ statusAvailable: 0, unknownAgents: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(drift)).not.toContain("synthetic-private-error");
  }
});

it.each([
  ["missing installed flag", { installed: undefined }], ["uninstalled deployment", { installed: false }],
  ["missing active hash", { activeHash: undefined }], ["invalid active hash", { activeHash: "synthetic-invalid-digest" }],
  ["missing fence", { highWater: undefined }], ["active above the fence", { highWater: 6 }],
  ["hash without an active slot", { generation: null, mode: null }],
  ["missing candidate hash", { highWater: 8, candidate: { generation: 8, preparedAt: now, heartbeats: {} } }],
  ["candidate off the fence", { highWater: 9, candidate: { generation: 8, hash: "b".repeat(64), preparedAt: now, heartbeats: {} } }],
  ["candidate reusing the active generation", { candidate: { generation: 7, hash: "b".repeat(64), preparedAt: now, heartbeats: {} } }],
] as const)("does not treat %s as usable evidence", async (_, patch) => {
  const fetch = vi.fn<FetchFn>(async (url, init) => { endpoint(url, init); return json({ ...status, ...patch }); });
  const { drift } = await run(fetch);
  expect(drift).toMatchObject({ statusAvailable: 0, unknownAgents: 1, shadow: { snapshots: 0 } });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(monitoringDriftNeedsAttention(drift!)).toBe(true);
  expect(JSON.stringify(drift)).not.toMatch(/synthetic-invalid|[ab]{64}/);
});

it.each([
  [["host_metrics"], 0, 5, false],
  [["traces"], 1, 4, true],
] as const)("distinguishes missing host metrics from unobserved optional inputs (%j)", async (features, missingHostMetrics, optionalInputsUnobserved, warns) => {
  const desired = desiredOf(config());
  const known = enrolled();
  const beat = { ...targetOf(desired.droplets[0]!.monitoring!, known), at: now, bootId: "fixture-boot", telemetryDrops: 0, recordingBytes: 0, features };
  const fetch: FetchFn = async (url, init) => endpoint(url, init).pathname === "/v1/status"
    ? json({ ...status, heartbeats: { [shop]: beat } }) : json(page);
  const { drift } = await run(fetch, { desired, inventory: new Map([[shop, known]]), legacyShadow: async () => [] });
  expect(drift).toMatchObject({ statusAvailable: 1, pendingEnrollment: 0, missingHostMetrics, optionalInputsUnobserved });
  expect(monitoringDriftNeedsAttention(drift!)).toBe(warns);
});

it.each([[30_000, 1], [MAX_CLOCK_SKEW_MS, 1], [MAX_CLOCK_SKEW_MS + 1, 0]])(
  "reads a heartbeat from a node clock %i ms ahead only within the skew allowance (statusAvailable: %i)", async (ahead, statusAvailable) => {
    const desired = desiredOf(config());
    const known = enrolled();
    const beat = { ...targetOf(desired.droplets[0]!.monitoring!, known), at: now + ahead, bootId: "fixture-boot", telemetryDrops: 0,
      recordingBytes: 0, features: ["host_metrics"] };
    const fetch: FetchFn = async (url, init) => endpoint(url, init).pathname === "/v1/status"
      ? json({ ...status, heartbeats: { [shop]: beat } }) : json(page);
    const { drift } = await run(fetch, { desired, inventory: new Map([[shop, known]]), legacyShadow: async () => [] });
    expect(drift).toMatchObject({ statusAvailable });
  });

it("reports a service closing out live incidents before a switch to shadow, and for how long", async () => {
  const closingOut = { generation: 8, since: now - 7 * 60_000, draining: 2 };
  const fetch: FetchFn = async (url, init) => endpoint(url, init).pathname === "/v1/status"
    ? json({ ...status, highWater: 8, closingOut }) : json(page);
  const { drift } = await run(fetch, { legacyShadow: async () => [] });
  expect(drift).toMatchObject({ statusAvailable: 1, closingOut: { services: 1, longestMs: 7 * 60_000, draining: 2 } });
  expect(monitoringDriftNeedsAttention(drift!)).toBe(true);
  expect(monitoringDriftLines(drift)).toContain(
    "Closing out live incidents before a switch to shadow: 1 service(s), the longest for 7 min (2 effect(s) still draining)");
});

it.each([
  ["absent (an older Worker)", undefined, true], ["null", null, true],
  ["from the future", { generation: 8, since: now + 1, draining: 0 }, false], ["a negative draining count", { generation: 8, since: now, draining: -1 }, false],
  ["not the prepared generation", { generation: 7, since: now, draining: 0 }, false],
])("reads a status whose close-out is %s only when well formed", async (_, closingOut, readable) => {
  const fetch: FetchFn = async (url, init) => endpoint(url, init).pathname === "/v1/status"
    ? json({ ...status, highWater: 8, ...(closingOut === undefined ? {} : { closingOut }) }) : json(page);
  const { drift } = await run(fetch, { legacyShadow: async () => [] });
  expect(drift).toMatchObject({ statusAvailable: readable ? 1 : 0 });
  expect(drift).not.toHaveProperty("closingOut");
});

it.each([["host_metrics", "host_metrics"], ["fixture-not-a-feature"]])("rejects malformed heartbeat features: %j", async (...features) => {
  const beat = { version: "1.2.3", configHash: "d".repeat(64), at: now, bootId: "fixture-boot", telemetryDrops: 0, recordingBytes: 0, features };
  const fetch = vi.fn<FetchFn>(async (url, init) => { endpoint(url, init); return json({ ...status, heartbeats: { [shop]: beat } }); });
  expect((await run(fetch)).drift).toMatchObject({ statusAvailable: 0 });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("counts redacted delivery history without claiming it is currently pending", async () => {
  const desired = desiredOf(config());
  desired.droplets[0]!.monitoring!.needsAgent = false;
  const delivery = { code: "hold_ambiguous", kind: "page", at: now - 2_000, attempts: 3 };
  const fetch: FetchFn = async (url, init) => endpoint(url, init).pathname === "/v1/status" ? json({ ...status, delivery }) : json(page);
  const { drift } = await run(fetch, { desired, legacyShadow: async () => [] });
  expect(drift).toMatchObject({ statusAvailable: 1, deliveryHistory: 1, queued: 0 });
  expect(monitoringDriftNeedsAttention(drift!)).toBe(false);
  expect(monitoringDriftLines(drift)).toContain("Historical delivery diagnostics: 1 (not proof of currently pending delivery)");
  expect(JSON.stringify(drift)).not.toMatch(/hold_ambiguous|attempts|fixture-boot/);
});

it("does not treat unrecognized delivery text as valid status or render it", async () => {
  const delivery = { code: "fixture-not-a-delivery-code", kind: "page", at: now, attempts: 1 };
  const fetch = vi.fn<FetchFn>(async (url, init) => { endpoint(url, init); return json({ ...status, delivery }); });
  const { drift } = await run(fetch);
  expect(drift).toMatchObject({ statusAvailable: 0, deliveryHistory: 0 });
  expect(JSON.stringify(drift)).not.toContain(delivery.code);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("bounds a hanging legacy comparison by the remaining operator-clock budget", async () => {
  vi.useFakeTimers();
  try {
    const fetch: FetchFn = async (url, init) => {
      const { pathname } = endpoint(url, init);
      if (pathname !== "/v1/status") return json(page);
      // The status read uses three seconds of the shared 25-second budget.
      await new Promise<void>((resolve) => setTimeout(resolve, 3_000));
      return json(status);
    };
    let enterLegacy!: () => void;
    const enteredLegacy = new Promise<void>((resolve) => { enterLegacy = resolve; });
    const legacyShadow = vi.fn<LegacyShadowRead>(() => {
      enterLegacy();
      return new Promise(() => {});
    });
    const finished = vi.fn<(result: Awaited<ReturnType<typeof run>>) => void>();
    const task = run(fetch, { legacyShadow }).then(finished);
    await vi.advanceTimersByTimeAsync(3_000);
    await enteredLegacy;
    expect(legacyShadow).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(21_999);
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(finished).toHaveBeenCalledTimes(1);
    const [result] = finished.mock.calls[0]!;
    expect(result.drift?.shadow).toMatchObject({ snapshots: 1 });
    expect(result.drift?.shadow?.comparison).toBeUndefined();
    const [, , signal] = legacyShadow.mock.calls[0]!;
    expect(signal.aborted).toBe(true);
    await task;
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("restarts a stale shadow cursor once, discards old records, and counts repeated evictions only once", async () => {
  const cursors: Array<string | null> = [];
  const oldRecord = { ...record, end: now, start: now - 350_000 };
  const fetch: FetchFn = async (url, init) => {
    const path = endpoint(url, init);
    if (path.pathname === "/v1/status") return json(status);
    expect(path.pathname).toBe("/v1/shadow");
    expect(path.searchParams.get("limit")).toBe("64");
    cursors.push(path.searchParams.get("cursor"));
    switch (cursors.length) {
      case 1: return json({ ...page, records: [oldRecord], nextCursor: "14.2.08.64" });
      case 2: return json({}, 409);
      case 3: return json({ ...page, revision: 15, nextCursor: "15.2.08.64" });
      case 4: return json({ ...page, revision: 15, records: [] });
      default: throw new Error("exceeded bounded restart");
    }
  };
  const legacyShadow = vi.fn(async () => [{ id: "synthetic-legacy-id", service: shop, environment: "prod", start: record.start, end: record.end }]);
  const { drift } = await run(fetch, { legacyShadow });
  expect(cursors).toEqual([null, "14.2.08.64", null, "15.2.08.64"]);
  expect(legacyShadow).toHaveBeenCalledTimes(1);
  expect(drift?.shadow).toMatchObject({ snapshots: 1, expected: 1, evictions });
  expect(drift?.shadow?.comparison).toEqual(expect.arrayContaining(["Matched grouped incidents: 1", "Shadow-only incidents: 0"]));
  expect(JSON.stringify(drift)).not.toMatch(/synthetic-legacy-id|shop\.example/);
});

const initialGap = { service: shop, environment: "prod", generation: 0, start: now - 300_000, end: now - 240_000,
  evidenceQuality: "unknown", severity: null, wouldPage: false, legacyIncidentIds: [] };

it("keeps a snapshot with a generation-zero gap before the first incident", async () => {
  const fetch: FetchFn = async (url, init) => endpoint(url, init).pathname === "/v1/status"
    ? json(status) : json({ ...page, records: [initialGap, record] });
  const { drift } = await run(fetch, { legacyShadow: async () => [] });
  expect(drift?.shadow).toMatchObject({ snapshots: 1, expected: 1 });
  expect(drift?.shadow?.comparison).toEqual(expect.arrayContaining([
    "Unknown-data periods: 1 (1 min); legacy outages not judged: 0", "Shadow-only incidents: 1 (agent_silent 1)",
  ]));
});

it.each([true, false])("expects edge progress from web roots only when a check is enabled (%s)", async (enabled) => {
  const desired = desiredOf(config());
  const root = desired.droplets[0]!.monitoring!;
  root.settings.checks = { http_5xx: { ...root.settings.checks.http_5xx!, enabled }, agent_silent: root.settings.checks.agent_silent };
  expect(root.hosts).not.toHaveLength(0);
  const fetch: FetchFn = async (url, init) => endpoint(url, init).pathname === "/v1/status"
    ? json({ ...status, lastProcessedMinute: null }) : json(page);
  expect((await run(fetch, { desired })).drift).toMatchObject({ cronGaps: 0, pipelineGaps: Number(enabled) });
});

it("does not present a completed comparison with zero coverage as healthy", async () => {
  const desired = desiredOf(config());
  desired.droplets[0]!.monitoring!.needsAgent = false;
  const fetch: FetchFn = async (url, init) => endpoint(url, init).pathname === "/v1/status"
    ? json(status) : json({ ...page, coverage: { ...coverage, from: null, through: null }, records: [] });
  const { drift } = await run(fetch, { desired, legacyShadow: async () => [] });
  expect(drift?.shadow?.comparison).toContain("Data availability: unavailable");
  const report = newReport("drift", new Date(now));
  report.plans.push({ module: "monitoring", ops: [], unchanged: 0, diagnostics: [], monitoringDrift: drift });
  const markdown = renderDriftReport(report), telegram = renderTelegram(report).join("\n");
  expect(markdown).toContain("monitoring runtime needs review");
  expect(telegram).toMatch(/^⚠️/);
  for (const text of [markdown, telegram]) expect(text).toContain("Shadow comparison evidence: unknown or incomplete");
});

it("can read a complete 2,000-record history after a late stale cursor without mixing attempts", async () => {
  let first = true, reads = 0, resumed = 0;
  const fetch: FetchFn = async (url, init) => {
    const path = endpoint(url, init);
    if (path.pathname === "/v1/status") return json(status);
    reads++;
    const cursor = path.searchParams.get("cursor");
    if (first) {
      if (reads === 32) { first = false; return json({}, 409); }
      return json({ ...page, nextCursor: `14.2.8.${reads}` });
    }
    expect(cursor).toBe(resumed === 0 ? null : `15.2.8.${resumed}`);
    const offset = resumed++ * 64;
    const records = Array.from({ length: Math.min(64, 2000 - offset) }, (_, i) => {
      const index = offset + i, start = now - 320_000 + index * 100;
      return { ...(index < 1000 ? record : initialGap), start, end: start + 5 };
    });
    return json({ ...page, revision: 15, records, nextCursor: resumed === 32 ? null : `15.2.8.${resumed}` });
  };
  const { drift } = await run(fetch, { legacyShadow: async () => [] });
  expect(reads).toBe(64);
  expect(drift?.shadow).toMatchObject({ snapshots: 1, evictions });
  expect(drift?.shadow?.comparison).toContain("Shadow-only incidents: 1000 (agent_silent 1000)");
});

it.each(["malformed cursor", "mixed snapshot", "different environment", "zero incident generation", "record cap", "page cap", "repeated stale"])(
  "discards the whole shadow snapshot on %s", async (failure) => {
    let reads = 0;
    const fetch: FetchFn = async (url, init) => {
      const path = endpoint(url, init);
      if (path.pathname === "/v1/status") return json(status);
      reads++;
      const nextCursor = `14.2.8.${reads}`;
      if (failure === "malformed cursor") return json({ ...page, nextCursor: "14.2.8.not-a-number" });
      if (failure === "different environment") return json({ ...page, records: [{ ...record, environment: "staging" }] });
      if (failure === "zero incident generation") return json({ ...page, records: [{ ...record, generation: 0 }] });
      if (failure === "mixed snapshot" && reads === 2) return json({ ...page, revision: 15 });
      if (failure === "repeated stale" && path.searchParams.has("cursor")) return json({}, 409);
      if (failure === "record cap") return json({ ...page, records: Array.from({ length: 64 }, (_, index) => ({ ...record, start: record.start + reads * 64 + index })), nextCursor });
      return json({ ...page, nextCursor });
    };
    const legacyShadow = vi.fn(async () => []);
    const { drift } = await run(fetch, { legacyShadow });
    expect(reads).toBeLessThanOrEqual(32);
    expect(drift?.shadow).toEqual({ snapshots: 0, expected: 1 });
    expect(legacyShadow).not.toHaveBeenCalled();
  },
);

it("reports retained recordings as information, not as a service to read or pending work", async () => {
  const desired = desiredOf(config());
  const known = { ...enrolled(), credentialGeneration: 0 };
  const pair = targetOf(desired.droplets[0]!.monitoring!, known);
  const heartbeat = { ...pair, at: now, bootId: "synthetic-boot", telemetryDrops: 0, recordingBytes: 0, features: ["host_metrics"] };
  const fetch = vi.fn<FetchFn>(async (url, init) => endpoint(url, init).pathname === "/v1/status"
    ? json({ ...status, heartbeats: { [shop]: heartbeat } }) : json(page));
  const retired = "retired.example.com";
  const marker = { managed: true, service: retired, credentialGeneration: 0, tombstone: true, cleanup: "retained", retained: true } as const;
  const baseline = (await run(fetch, { desired, inventory: new Map([[shop, known]]) })).drift!;
  fetch.mockClear();
  const { drift } = await run(fetch, { desired, inventory: new Map([[shop, known], [retired, marker], ["kept.example.com", { ...marker, service: shop }]]) });
  expect(fetch.mock.calls.every(([url]) => new URL(url).searchParams.get("service") === shop)).toBe(true);
  expect(drift).toEqual({ ...baseline, retainedData: 2 });
  expect(monitoringDriftNeedsAttention(drift!)).toBe(monitoringDriftNeedsAttention(baseline));
  expect(monitoringDriftLines(drift)).toContain("Removed agents whose recordings were kept for manual deletion: 2 (informational)");
  expect(monitoringDriftLines(baseline).join("\n")).not.toContain("recordings");
});

it("sends the Drift credential to no hostname that a Worker file claims", async () => {
  const desired = desiredOf(config());
  const claim = (name: string) => { desired.workers = [{ name, source: `workers/${name}.yaml`, frozen: false, ownerEmails: [], hosts: [{ hostname: new URL(origin).hostname, zone: "example.test", role: "main", path: "hostname", access: [] }] }]; };
  const fetch = vi.fn<FetchFn>(async (url, init) => endpoint(url, init).pathname === "/v1/status" ? json(status) : json(page));
  claim("site-web");
  expect((await run(fetch, { desired })).drift).toMatchObject({ services: 1, statusAvailable: 0 });
  expect(fetch).not.toHaveBeenCalled();
  claim("monitoring-worker"); // no file is exempt, that Worker's own included (it may have none)
  expect((await run(fetch, { desired })).drift).toMatchObject({ services: 1, statusAvailable: 0 });
  expect(fetch).not.toHaveBeenCalled();
  desired.workers = [];
  expect((await run(fetch, { desired })).drift).toMatchObject({ services: 1, statusAvailable: 1 });
});

/** config() with every droplet opted out and one live Worker, "mail-engine", without hostnames. */
function jobs(checks: object = { scheduled_job: { enabled: true, severity: "major" } }) {
  const c = config();
  for (const { file } of c.droplets) delete file.monitoring;
  c.monitoringProfiles["jobs"] = { name: "jobs", checks, diagnostics: {}, incident: { recovery_minutes: 30 } } as (typeof c.monitoringProfiles)[string];
  c.workers = [{ source: "workers/mail-engine.yaml", file: { name: "mail-engine", repo: "https://github.com/example-org/app", owners: ["admins"], proxies: [], hostnames: [], access: [], frozen: false, monitoring: "jobs" } }];
  return desiredOf(c);
}
async function runsDrift(runs: unknown, desired = jobs(), over: object = {}) {
  const fetch = vi.fn<FetchFn>(async () => json({ ...status, mode: "live", lastProcessedMinute: null, ...(runs === undefined ? {} : { runs }), ...over }));
  const { drift } = await run(fetch, { desired });
  expect(fetch.mock.calls.map(([url]) => new URL(url).searchParams.get("service"))).toEqual(["mail-engine.worker.internal"]);
  return drift!;
}
const MINUTE = 60_000;

it("drift reports a schedule that can't be read, and stale runs, by count", async () => {
  const drift = await runsDrift({ through: now - 16 * MINUTE, readAt: now - MINUTE, unreadable: 2 });
  expect(drift).toMatchObject({ services: 1, statusAvailable: 1, unreadableSchedules: 2, runGaps: 1, pipelineGaps: 0, modeMismatches: 0, unknownAgents: 0 });
  expect(monitoringDriftNeedsAttention(drift)).toBe(true);
  const lines = monitoringDriftLines(drift);
  expect(lines).toContain("Worker schedules that can't be read: 2; services whose Worker checks are behind: 1");
  // Late records, unreadable schedules and a Worker that is gone all look like this: the text claims none of them.
  expect(lines.join("\n")).not.toMatch(/mail-engine|run records|missing run/i);
});

it.each([
  ["15 minutes behind", { through: now - 15 * MINUTE, readAt: now, unreadable: 0 }, 0],
  ["just over 15 minutes behind", { through: now - 15 * MINUTE - 1, readAt: now, unreadable: 0 }, 1],
  ["never proven", { through: null, readAt: null, unreadable: 0 }, 1],
  ["absent (an older Worker)", undefined, 0], ["null", null, 0],
])("runs %s", async (_, runs, runGaps) => {
  const drift = await runsDrift(runs);
  expect(drift).toMatchObject({ statusAvailable: 1, runGaps, unreadableSchedules: 0 });
  expect(monitoringDriftNeedsAttention(drift)).toBe(runGaps > 0);
  expect(monitoringDriftLines(drift).some((l) => l.includes("Worker checks"))).toBe(runGaps > 0);
});

it("counts no run gap for a Worker with only the crash check, whose schedules are never read", async () => {
  const crashes = jobs({ worker_crash: { enabled: true, severity: "major", window_minutes: 15, min_ratio: 0.05, min_errors: 3 } });
  // `through` never moves without schedules: what was proven once stays where it was.
  for (const through of [null, now - 24 * 60 * MINUTE]) {
    const drift = await runsDrift({ through, readAt: null, unreadable: 0 }, crashes);
    expect(drift).toMatchObject({ statusAvailable: 1, runGaps: 0 });
    expect(monitoringDriftLines(drift).some((l) => l.includes("Worker checks"))).toBe(false);
  }
});

it("counts neither for a Worker with its three Worker checks off, nor before its first activation", async () => {
  const stale = { through: null, readAt: null, unreadable: 1 };
  const off = jobs({ scheduled_job: { enabled: false, severity: "major" }, flapping: { enabled: true, severity: "critical", failures: 3, window_minutes: 30 } });
  expect(await runsDrift(stale, off)).toMatchObject({ statusAvailable: 1, runGaps: 0, unreadableSchedules: 0 });
  expect(await runsDrift(stale, jobs(), { generation: null, activeHash: null, mode: null })).toMatchObject({ statusAvailable: 1, runGaps: 0, unreadableSchedules: 0, modeMismatches: 1 });
});

it.each([
  ["from the future", { through: now + 1, readAt: null, unreadable: 0 }], ["with a negative count", { through: null, readAt: null, unreadable: -1 }],
  ["without a time", { readAt: null, unreadable: 0 }], ["as a list", []],
])("does not read a status with runs %s", async (_, runs) => {
  expect(await runsDrift(runs)).toMatchObject({ statusAvailable: 0 });
});
