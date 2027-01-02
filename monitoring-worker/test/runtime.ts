import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, Response, type Request } from "miniflare";
import { expect } from "vitest";
import { workerOf } from "../../src/monitoring/worker-contract.js";
import { dueTimes, parseCron } from "../src/cron.js";
import type { ProviderContext } from "../src/coordinator.js";
import type { SyncTarget } from "../src/delivery.js";
import type { Effect } from "../src/episodes.js";
import type { ServiceConfig, ServiceStatus } from "../src/storage.js";
import type { Settings } from "../src/types.js";

// Keep automatic alarms in the future; manually advance only the test Worker clock.
export const start = Date.UTC(2036, 0, 12, 10);
export const min = 60_000;
export const root = "store.example.test", node = "jobs.example.test", stage = "staging.example.test";
export const red = "red.example.test", blue = "blue.example.test";
export const hash = (v: string) => createHash("sha256").update(v).digest("hex");
export const read = hash("reader"), write = hash("writer");
export const key = (name = root, generation = 1) => hash(`${name}:${generation}`);
export const heartbeatOrigin = "https://monitor.example.test";
export const heartbeatPathToken = hash("synthetic heartbeat path");
export const heartbeatUrl = `${heartbeatOrigin}/ping/${heartbeatPathToken}`;
export const heartbeatSecret = hash("synthetic independent heartbeat header");
export const heartbeat = (name = root, generation = 1, at = start) => ({
  v: 1, kind: "heartbeat", service: name === stage ? stage : root, node: name, id: `boot:${generation}:${at}`, at,
  payload: { version: "1.2.3", configHash: hash(`config:${name}:${generation}`), bootId: `boot-${generation}`,
    features: ["host_metrics"], telemetryDrops: 0, recordingBytes: 0 },
});
export const switches = (generation = 1, names = [root], at = start) =>
  names.map((node) => ({ node, bootId: `boot-${generation}`, switchedAt: at - 1 }));
export const host = (at = start, active = true, name = root) => ({
  v: 1, kind: "host", service: root, node: name, id: `memory:${at}:${Number(active)}`, at,
  payload: { signal: "memory_high", active, workload: "host" },
});
const settings: Settings = { checks: { memory_high: { enabled: true, severity: "major" } },
  incident: { recovery_minutes: 30 }, diagnostics: { host_metrics: true } };
export function target(mode: "shadow" | "live" = "shadow", generation = 1, service = root): ServiceConfig {
  const route = (severity: string) => ({ severityId: `severity-${severity}`, alertSeverityId: `alert-${severity}`, policyId: `policy-${severity}` });
  return { service, generation, mode, nodes: [{ node: service, version: "1.2.3", configHash: heartbeat(service, generation).payload.configHash,
    workloads: ["app/web"], settings: structuredClone(settings) }], hosts: [],
    ...(mode === "live" ? { routing: { critical: route("critical"), major: route("major"), minor: route("minor") } } : {}) };
}
export function web(t = target()) {
  t.hosts = [root, red, blue].map((name) => ({ name, zoneTag: "a".repeat(32) }));
  const checks = t.nodes[0]!.settings.checks;
  checks.http_unavailable = { enabled: true, severity: "critical", duration_minutes: 1 };
  checks.brand_unreachable = { enabled: true, severity: "major" };
  return t;
}
export const engine = "mail-engine.worker.internal", account = "c".repeat(32);
/** A Worker's service without hostnames: no agent, so no proof is needed to activate it. */
export function worker(mode: "shadow" | "live" = "shadow", generation = 1, service = engine): ServiceConfig {
  const t = target(mode, generation, service), n = t.nodes[0]!;
  delete n.version;
  n.workloads = [];
  n.settings = { incident: { recovery_minutes: 30 }, diagnostics: {}, checks: { scheduled_job: { enabled: true, severity: "major" },
    schedule_removed: { enabled: true, severity: "minor" }, worker_crash: { enabled: true, severity: "major", window_minutes: 15, min_ratio: 0.05, min_errors: 3 } } };
  return t;
}
/** Cloudflare's account API, where every Worker has the same schedules. Change its fields between crons. Records show up 3 minutes after a run, unless `lag` says otherwise. */
export function accountApi(clock: { now: number }) {
  const iso = (ms: number) => new Date(ms).toISOString();
  const api = {
    crons: ["*/5 * * * *"], modified: start - 600 * min,
    /** Minutes until the record of a job shows up. Our own runs' always take 3. */
    lag: 3,
    /** The status of the run due at that minute, counted from `start`. Null: it never started. */
    status: (_minute: number, _cron: string): string | null => "success",
    /** Of 10 runs in that minute, how many crashed. */
    crashes: (_minute: number) => 0,
    /** Answers in place of the real one. */
    runs: undefined as (() => Response | Promise<Response>) | undefined,
    refused: undefined as (() => Response) | undefined,
    /** Workers that were deleted. */
    gone: new Set<string>(),
    /** What was asked, in order. */
    asked: [] as string[],
    from: [] as number[],
    async analytics(req: Request): Promise<Response> {
      const { query, variables } = await req.json() as { query: string; variables: { account: string; workers: string[]; from: string; to: string } };
      expect(variables.account).toBe(account);
      const from = Date.parse(variables.from), to = Date.parse(variables.to), answer = (data: object) => Response.json({ data: { viewer: { accounts: [data] } } });
      if (query.includes("workersInvocationsScheduled")) {
        api.asked.push("runs"); api.from.push(from);
        if (api.runs) return api.runs();
        const until = Math.min(to, clock.now - 3 * min + 1);
        const row = (scriptName: string, cron: string, due: number, status: string) => ({ scriptName, cron, scheduledDatetime: iso(due + 20_000), status });
        return answer({ workersInvocationsScheduled: [...dueTimes(parseCron("* * * * *")!, from - 1, until).map((due) => row("monitoring-worker", "* * * * *", due, "success")),
          ...variables.workers.filter((w) => w !== "monitoring-worker" && !api.gone.has(w)).flatMap((w) => api.crons.flatMap((cron) => (parseCron(cron) ? dueTimes(parseCron(cron)!, from - 1, Math.min(to, clock.now - api.lag * min + 1)) : []).flatMap((due) => {
            const status = api.status((due - start) / min, cron);
            return status === null ? [] : [row(w, cron, due, status)];
          })))] });
      }
      api.asked.push("crashes");
      return answer({ workersInvocationsAdaptive: dueTimes(parseCron("* * * * *")!, from - 1, to - 1).map((minute) => ({
        sum: { requests: 10, errors: api.crashes((minute - start) / min) }, avg: { sampleInterval: 1 }, confidence: null,
        dimensions: { scriptName: "mail-engine", datetimeMinute: iso(minute) } })) });
    },
    schedules(name: string): Response {
      api.asked.push(`schedules of ${name}`);
      if (api.gone.has(name) && !api.refused) return new Response(null, { status: 404 });
      return api.refused?.() ?? Response.json({ success: true, result: { schedules: api.crons.map((cron) => ({ cron, created_on: iso(api.modified), modified_on: iso(api.modified) })) } });
    },
  };
  return api;
}
export const confirmed = { disposition: "confirmed", incidentId: "incident-1", resolved: false };
export function fixture(services = [target()]) {
  return {
    MONITORING_CONFIG: JSON.stringify({ v: 1, services, tombstones: [{ service: root, generation: 9 }],
      ...(services.some((s) => workerOf(s.service)) ? { account } : {}) }),
    MONITORING_VERIFIERS: JSON.stringify(services.flatMap(({ service, nodes, generation }) => nodes.filter((n) => n.version).map(({ node }) =>
      ({ service, generation, node, sha256: hash(key(node, generation)) })))),
    OPERATOR_READ_SHA256: hash(read), OPERATOR_WRITE_SHA256: hash(write), ANALYTICS_TOKEN: hash("analytics"),
    WORKER_HEARTBEAT_URL: heartbeatUrl, WORKER_HEARTBEAT_ORIGIN: heartbeatOrigin, WORKER_HEARTBEAT_SECRET: heartbeatSecret,
  };
}

// Test-only worker module: production routes plus a clock, alarm trigger and HTTP provider double.
const entry = `
import worker, { Coordinator as Real } from './src/index.ts';
let now = ${start}; Date.now = () => now;
export class Coordinator extends Real {
  async fire(at) { now = at; await this.alarm(); return this.ctx.storage.getAlarm(); }
  async nextWake() { return this.ctx.storage.getAlarm(); }
  async advance(at) { now = at; }
  // Simulate a durable generation prepared under a different immutable version.
  async mismatch(slot) {
    const snapshot = await this.ctx.storage.get('snapshot-v1');
    snapshot[slot].config.verifiers['${root}'] = 'f'.repeat(64);
    await this.ctx.storage.put('snapshot-v1', snapshot);
  }
  stateLimit() { return this.testLimit ?? super.stateLimit(); }
  async limit(bytes) { this.testLimit = bytes; }
  async size() { return new TextEncoder().encode(JSON.stringify(await this.ctx.storage.get('snapshot-v1'))).length; }
  async state() { return { signals: Object.keys((await this.ctx.storage.get('snapshot-v1')).active.state.active) }; }
  async retained() {
    const histories = await this.ctx.storage.list({ prefix: 'shadow-v1:' });
    return [...histories.values()].reduce((sum, row) => sum + row.store.entries.length, 0);
  }
  async collection() {
    if (this.env.BROKEN_SERVICE && this.ctx.id.equals(this.env.COORDINATORS.idFromName(this.env.BROKEN_SERVICE))) {
      throw new Error('simulated unavailable coordinator');
    }
    return super.collection();
  }
  provider(context) {
    if (this.env.TEST_PROVIDER !== 'enabled') return super.provider(context);
    const send = async (value) => {
      const result = await (await fetch('https://provider.example.test/effects', {
        method:'POST',body:JSON.stringify({context,...value})})).json();
      for (const event of result?.events ?? []) context.log?.(event);
      // Simulate a separate mutation after provider reads interleaved with a switch or recovery.
      if (result?.mutate && (!context.canWrite || await context.canWrite())) await send({mutation: true});
      return result;
    };
    const deliver = async effect => {
      if (effect.kind === 'page' && this.env.TEST_PAGE_LOOKUP) {
        await send({lookupBeforePage: true});
        if (context.canWrite && !await context.canWrite()) return {disposition: 'rejected'};
      }
      return send({effect});
    };
    return {deliver, reconcile: key => send({key}), sync: sync => send({sync})};
  }
}
export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname !== '/test') return worker.fetch(req, env, ctx);
    const {action,at,data,service} = await req.json(); now = at;
    if (action === 'urlOnlyPing') {
      const res = await fetch('${heartbeatUrl}', {redirect: 'manual'});
      await res.body?.cancel(); return Response.json(res.status);
    }
    const stub = env.COORDINATORS.getByName(service ?? '${root}');
    if (action === 'cron') { await worker.scheduled({scheduledTime:at},env,ctx); return Response.json(true); }
    if (action === 'edge') return Response.json(await stub.edge(...data));
    if (action === 'advance') { await stub.advance(at); return Response.json(true); }
    if (action === 'mismatch') { await stub.mismatch(data[0]); return Response.json(true); }
    if (action === 'size') return Response.json(await stub.size());
    if (action === 'state') return Response.json(await stub.state());
    if (action === 'retained') return Response.json(await stub.retained());
    if (action === 'limit') { await stub.limit(data[0]); return Response.json(true); }
    return Response.json(action === 'alarm' ? await stub.fire(at) : await stub.nextWake());
  }
};`;

interface Options {
  bindings?: Record<string, string>;
  provider?: (request: { effect?: Effect; key?: string; sync?: SyncTarget; lookupBeforePage?: boolean; mutation?: boolean; context: ProviderContext }) => Promise<unknown>;
  analytics?: (req: Request) => Promise<Response>;
  /** The schedules endpoint of a Worker. Without it, reading schedules is an unexpected request. */
  schedules?: (worker: string) => Response | Promise<Response>;
  /** OneUptime itself, for a test of the production provider (with `unavailable`). */
  oneuptime?: (req: Request) => Response | Promise<Response>;
  /** The monitored sites themselves, for the daily look at their links. Without it, a request to one is unexpected. */
  sites?: (req: Request) => Response;
  heartbeatRedirect?: "same_origin" | "other_origin";
  unavailable?: boolean;
  /** Test-only fault injection for one named coordinator's collection RPC. */
  broken?: string;
}
export async function runtime(options: Options, test: (r: ReturnType<typeof client> & { rebind(bindings: Record<string, string>): Promise<void> }) => Promise<void>) {
  const resolveDir = fileURLToPath(new URL("../", import.meta.url));
  const { outputFiles } = await build({ stdin: { contents: entry, resolveDir }, logLevel: "silent", platform: "browser",
    bundle: true, write: false, format: "esm", target: "es2023", external: ["cloudflare:workers"] });
  const folder = await mkdtemp(join(tmpdir(), "coordinator-test-"));
  const calls: Effect[] = [], lookups: string[] = [], unexpected: string[] = [], heartbeatResponses: number[] = [];
  let mf: Miniflare | undefined;
  let rebind: (next: Record<string, string>) => Promise<void> = async () => {};
  try {
    const extra = { TEST_PROVIDER: options.unavailable ? "off" : "enabled", ...(options.broken ? { BROKEN_SERVICE: options.broken } : {}) };
    let bindings: Record<string, string> = { ...(options.bindings ?? fixture()), ...extra };
    const config = (): ConstructorParameters<typeof Miniflare>[0] => ({
      cf: false, host: "127.0.0.1", enableDevRegistry: false, telemetry: { enabled: false },
      resourcePersistencePath: folder, unsafeInspectDurableObjects: true,
      workers: [{ config: {
        name: "monitor", compatibilityDate: "2026-11-23", // workerd pinned by Wrangler
        manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm", contents: outputFiles[0]!.text } } },
        exports: { Coordinator: { type: "durable-object", storage: "sqlite" } },
        env: { ...Object.fromEntries(Object.entries(bindings).map(([k, value]) => [k, { type: "text" as const, value }])),
          COORDINATORS: { type: "durable-object", worker: "monitor", exportName: "Coordinator" } },
      }, dev: { outboundService: { type: "fetcher", async handler(req: Request) {
        // OneUptime strips X-OneUptime-Secret (its own project secret header) before monitor criteria see it.
        if (req.headers.has("X-OneUptime-Secret")) {
          unexpected.push("OneUptime's reserved secret header sent");
          throw new Error("reserved heartbeat header");
        }
        if (req.url !== heartbeatUrl && req.headers.has("X-Lascade-Heartbeat-Secret")) {
          unexpected.push("heartbeat header sent to an unexpected URL");
          throw new Error("unexpected heartbeat header");
        }
        if (req.url === "https://provider.example.test/effects" && req.method === "POST") {
          const request = await req.json() as Parameters<NonNullable<Options["provider"]>>[0];
          if (request.effect) calls.push(request.effect);
          if (request.key) lookups.push(request.key);
          const result = options.provider ? await options.provider(request) : { ...confirmed, pageId: "page-1" };
          return Response.json(result);
        }
        if (req.url === "https://api.cloudflare.com/client/v4/graphql" && options.analytics && req.method === "POST" &&
            req.headers.get("Authorization") === `Bearer ${bindings.ANALYTICS_TOKEN}`) return options.analytics(req);
        const name = new RegExp(`^https://api\\.cloudflare\\.com/client/v4/accounts/${account}/workers/scripts/([^/?]+)/schedules$`).exec(req.url)?.[1];
        if (name && options.schedules && req.method === "GET" && req.headers.get("Authorization") === `Bearer ${bindings.ANALYTICS_TOKEN}`) return options.schedules(name);
        if (options.oneuptime && bindings.ONEUPTIME_ORIGIN && new URL(req.url).origin === bindings.ONEUPTIME_ORIGIN) return options.oneuptime(req);
        if (options.sites && new URL(req.url).hostname === "mail.example.test") return options.sites(req);
        if (req.url === heartbeatUrl) {
          if (req.method !== "GET" || req.headers.get("X-Lascade-Heartbeat-Secret") !== heartbeatSecret) {
            heartbeatResponses.push(403);
            return new Response(null, { status: 403 });
          }
          if (options.heartbeatRedirect) {
            heartbeatResponses.push(307);
            return new Response(null, { status: 307, headers: {
              location: options.heartbeatRedirect === "same_origin" ? `${heartbeatOrigin}/redirected` : "https://other.example.test/redirected",
            } });
          }
          heartbeatResponses.push(204);
          return new Response(null, { status: 204 });
        }
        unexpected.push("unexpected outbound HTTP"); throw new Error("unexpected outbound HTTP");
      } } } }],
    });
    mf = new Miniflare(config());
    /** A promoted Worker version: new bindings, the same persisted Durable Object storage. */
    rebind = async (next: Record<string, string>) => { bindings = { ...next, ...extra }; await mf!.setOptions(config()); };
    await mf.ready;
    await test({ ...client(mf, calls, lookups, heartbeatResponses), rebind: (next: Record<string, string>) => rebind(next) });
    expect(unexpected).toEqual([]);
  } finally {
    try { await mf?.dispose(); } finally { await rm(folder, { recursive: true, force: true }); }
  }
}
function client(mf: Miniflare, calls: Effect[], lookups: string[], heartbeatResponses: number[]) {
  const send = (path: string, method: string, token: string, data?: unknown) => mf.dispatchFetch(`https://unit.example.test${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(data),
  });
  const event = (body: unknown, token = key()) => send("/v1/events", "POST", token, body);
  const command = (action: string, generation = 1, service = root, proofs: ReturnType<typeof switches> = []) =>
    send("/v1/config", "PUT", write, { v: 1, action, generation, service, ...(action === "activate" && { proofs }) });
  const status = async (name = root) => (await send(`/v1/status?service=${name}`, "GET", read)).json() as Promise<ServiceStatus>;
  const control = async (action: string, at = start, data?: unknown[], service = root) => {
    const r = await send("/test", "POST", "", { action, at, data, service });
    expect(r.status).toBe(200);
    return r.json() as Promise<number | null>;
  };
  async function prepare(generation = 1, at = start, service = root) {
    await control("advance", at - 1, undefined, service);
    expect((await command("prepare", generation, service)).status).toBe(200);
    await control("advance", at, undefined, service);
  }
  async function activate(generation = 1, names = [root], at = start) {
    await prepare(generation, at);
    for (const n of names) expect((await event(heartbeat(n, generation, at), key(n, generation))).status).toBe(200);
    expect((await command("activate", generation, root, switches(generation, names, at))).status).toBe(200);
  }
  /** Prepare and activate a Worker's service. */
  async function activateWorker(generation = 1, at = start, service = engine) {
    await prepare(generation, at, service);
    expect((await command("activate", generation, service)).status).toBe(200);
  }
  const evict = (name = root) => mf.unsafeEvictDurableObject("monitor", "Coordinator", { name });
  return { calls, lookups, heartbeatResponses, mf, send, event, command, status, control, prepare, activate, activateWorker, evict };
}
