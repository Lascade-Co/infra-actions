import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { main } from "../../src/cli.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import type { AccountConfig } from "../../src/core/model.js";
import { Secrets } from "../../src/core/secrets.js";
import { oneUptimeClient } from "../../src/oneuptime/api.js";
import {
  BOOTSTRAP_FILE, BootstrapError, githubCli, GITHUB_WRITES, heartbeatProblem, HEARTBEAT_MONITOR, infisicalCli, INFISICAL_WRITES,
  INGESTION_KEY, runBootstrap, SIGNAL_EXIT, WORKER_SETTINGS, type BootstrapDeps, type Exec, type Interrupts, type InterruptSignal,
} from "../../src/monitoring/bootstrap.js";
import { versionJournal, type StateBranch, type StateTx } from "../../src/monitoring/state-branch.js";
import { WORKER_FIXED_SECRETS } from "../../src/monitoring/worker-bindings.js";
import { heartbeatTarget } from "../../src/monitoring/worker-contract.js";
import { exampleFiles } from "../helpers.js";

const auth = (await import(fileURLToPath(new URL("../../monitoring-worker/src/auth.ts", import.meta.url)))) as {
  trust(env: object): unknown;
  heartbeatTarget: unknown;
};

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const HOSTNAME = "monitor.example.com";
const CF_TOKEN = "operator-cloudflare-token-value";
const CF_BASE = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}`;
const VERSION = "0d1c2b3a-4958-4776-8a9b-0c1d2e3f4a5b";
const NAMESPACE = "fedcba9876543210fedcba9876543210";
const OU_URL = "https://status.example.com";
const HEARTBEAT_KEY = "7b3e9c41-2d8f-4a6b-9e15-c0f48a2d7e63";
const OTLP_SECRET = "5f2a8c17-9e3b-4d60-b84f-1a7c2e9d0b36";
const ANALYTICS = "analytics-token-from-infisical-0001";
const WORKER_TOKEN = "worker-token-from-infisical-0002";
const OU_ENV = { ONEUPTIME_API_KEY: "oneuptime-api-key-value", ONEUP_ACCESS_CLIENT_ID: "access-client-id.example", ONEUP_ACCESS_CLIENT_SECRET: "access-client-secret-value" };

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const cfOk = (result: unknown) => json(200, { success: true, errors: [], messages: [], result });

type Binding = Record<string, unknown> & { name: string; type: string };

/** The Cloudflare account API as the first deploy uses it: one script, its version and deployment. */
class FakeCloudflare {
  workerExists = false;
  domains: unknown[] = [];
  calls: Array<{ method: string; path: string }> = [];
  metadata?: Record<string, unknown> & { bindings: Binding[] };
  module?: string;
  subdomain = { enabled: true, previews_enabled: true };
  schedules?: unknown;
  domainRecords?: unknown;
  /** Changes the version the API reports, after the upload. */
  tamper?: (version: Record<string, unknown>) => void;
  /** Fails this "METHOD path" with a 500 carrying a value in its error text. */
  failOn?: string;
  /** Successful script uploads. */
  uploads = 0;
  events?: string[];

  writes(): string[] {
    return this.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`);
  }

  fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const method = (init.method ?? "GET").toUpperCase();
    expect(url.startsWith(CF_BASE)).toBe(true);
    const path = url.slice(CF_BASE.length);
    this.calls.push({ method, path });
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${CF_TOKEN}`);
    expect(init.redirect).toBe("manual");
    if (this.failOn === `${method} ${path.split("?")[0]}`) return json(500, { success: false, errors: [{ code: 1, message: `boom ${ANALYTICS}` }] });
    const script = "/workers/scripts/monitoring-worker";
    if (method === "GET" && path === "/workers/services/monitoring-worker") {
      return this.workerExists ? cfOk({ id: "monitoring-worker" }) : json(404, { success: false, errors: [{ code: 10090, message: "not found" }] });
    }
    if (method === "GET" && path === `/workers/domains?hostname=${HOSTNAME}`) return cfOk(this.domains);
    if (method === "PUT" && path === script) {
      const form = init.body as FormData;
      this.metadata = JSON.parse(String(form.get("metadata")));
      this.module = await (form.get("worker.mjs") as Blob).text();
      this.workerExists = true;
      this.uploads++;
      this.events?.push("cloudflare upload");
      return cfOk({ id: "monitoring-worker", deployment_id: VERSION.replaceAll("-", "") });
    }
    if (method === "POST" && path === `${script}/subdomain`) {
      this.subdomain = JSON.parse(String(init.body));
      return cfOk(this.subdomain);
    }
    if (method === "PUT" && path === `${script}/schedules`) {
      this.schedules = JSON.parse(String(init.body));
      return cfOk({ schedules: this.schedules });
    }
    if (method === "PUT" && path === `${script}/domains/records`) {
      this.domainRecords = JSON.parse(String(init.body));
      this.domains = [{ id: "domain-1", hostname: HOSTNAME, service: "monitoring-worker", zone_name: "example.com" }];
      return cfOk([]);
    }
    if (method === "GET" && path === `${script}/deployments` && this.metadata) {
      return cfOk({ deployments: [{ id: "d1", strategy: "percentage", versions: [{ version_id: VERSION, percentage: 100 }] }] });
    }
    if (method === "GET" && path === "/workers/durable_objects/namespaces?per_page=1000" && this.metadata) {
      return cfOk([
        { id: "0".repeat(32), class: "Other", script: "other-worker" },
        { id: NAMESPACE, class: "Coordinator", script: "monitoring-worker" },
      ]);
    }
    if (method === "GET" && path === "/workers/workers/monitoring-worker" && this.metadata) {
      return cfOk({ id: "monitoring-worker", name: "monitoring-worker", subdomain: this.subdomain });
    }
    if (method === "GET" && path === `${script}/versions/${VERSION}` && this.metadata) {
      const m = this.metadata;
      // Secret values are never returned; the namespace gets its ID.
      const bindings = m.bindings.map((b) =>
        b.type === "secret_text" ? { name: b.name, type: b.type }
          : b.type === "durable_object_namespace" ? { ...b, namespace_id: NAMESPACE } : b);
      const runtime = m["migrations"] as { new_tag: string };
      const version: Record<string, unknown> = {
        id: VERSION, annotations: m["annotations"],
        resources: { bindings, script_runtime: { migration_tag: runtime.new_tag, compatibility_date: m["compatibility_date"],
          // Cloudflare leaves compatibility_flags out of a version that has none.
          ...((m["compatibility_flags"] as string[]).length ? { compatibility_flags: m["compatibility_flags"] } : {}) } },
      };
      this.tamper?.(version);
      return cfOk(version);
    }
    throw new Error(`fake Cloudflare refused ${method} ${path}`);
  };
}

/** OneUptime's CRUD API for the three models the bootstrap reads and creates. */
class FakeOneUptime {
  monitors: Array<Record<string, unknown>> = [];
  keys: Array<Record<string, unknown>> = [];
  calls: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  failOn?: string;
  events?: string[];
  statuses = [
    { _id: "status-operational", name: "Operational", isOperationalState: true, isOfflineState: false, priority: 1 },
    { _id: "status-offline", name: "Offline", isOperationalState: false, isOfflineState: true, priority: 3 },
  ];

  writes(): string[] {
    return this.calls.filter((c) => !c.path.endsWith("/get-list")).map((c) => `${c.method} ${c.path}`);
  }

  fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const method = (init.method ?? "GET").toUpperCase();
    const u = new URL(url);
    expect(u.origin).toBe(OU_URL);
    const path = u.pathname;
    const headers = init.headers as Record<string, string>;
    expect(headers["ApiKey"]).toBe(OU_ENV.ONEUPTIME_API_KEY);
    expect(headers["CF-Access-Client-Secret"]).toBe(OU_ENV.ONEUP_ACCESS_CLIENT_SECRET);
    const body = (init.body === undefined ? {} : JSON.parse(String(init.body))) as Record<string, unknown>;
    this.calls.push({ method, path, body });
    if (this.failOn === `${method} ${path}`) return json(500, { message: `boom ${HEARTBEAT_KEY}` });
    const list = (rows: Array<Record<string, unknown>>) => {
      const query = (body["query"] ?? {}) as Record<string, unknown>;
      const hits = rows.filter((r) => Object.entries(query).every(([k, v]) => r[k] === v));
      return json(200, { count: hits.length, skip: 0, limit: 100, data: hits });
    };
    if (method === "POST" && path === "/api/monitor/get-list") return list(this.monitors);
    if (method === "POST" && path === "/api/monitor-status/get-list") return list(this.statuses);
    if (method === "POST" && path === "/api/telemetry-ingestion-key/get-list") return list(this.keys);
    if (method === "POST" && path === "/api/monitor") {
      const row: Record<string, unknown> = { ...(body["data"] as Record<string, unknown>), _id: "monitor-1", incomingRequestSecretKey: { _type: "ObjectID", value: HEARTBEAT_KEY } };
      this.monitors.push(row);
      this.events?.push("oneuptime monitor");
      return json(200, { _id: "monitor-1", name: row["name"] });
    }
    if (method === "POST" && path === "/api/telemetry-ingestion-key") {
      this.keys.push({ ...(body["data"] as Record<string, unknown>), _id: "key-1", secretKey: OTLP_SECRET });
      this.events?.push("oneuptime key");
      return json(200, { _id: "key-1" });
    }
    throw new Error(`fake OneUptime refused ${method} ${path}`);
  };
}

class MemoryState implements StateBranch {
  files = new Map<string, unknown>();
  puts: string[] = [];
  readonly writable = true;
  async read(path: string) {
    return structuredClone(this.files.get(path));
  }
  async list(prefix: string) {
    return [...this.files.keys()].filter((p) => p.startsWith(prefix) && p.endsWith(".json")).sort();
  }
  async transaction<T>(body: (tx: StateTx) => Promise<T>): Promise<T> {
    const staged = new Map<string, unknown>();
    const tx: StateTx = {
      get: async (p) => structuredClone(staged.has(p) ? staged.get(p) : this.files.get(p)),
      put: async (p, v) => void staged.set(p, structuredClone(v)),
      delete: async () => { throw new Error("this fake does not delete"); },
    };
    const result = await body(tx);
    for (const [p, v] of staged) {
      this.files.set(p, v);
      this.puts.push(p);
    }
    return result;
  }
}

async function account(hostname: string | undefined = HOSTNAME): Promise<AccountConfig> {
  const { config } = loadInfraFiles(await exampleFiles());
  const a = config!.account;
  return hostname === undefined ? a : { ...a, monitoring: { ...a.monitoring!, worker: { hostname } } };
}

const MODULE = "export default { fetch() { return new Response(null, { status: 404 }); } };\n";

async function setup(over: { branch?: boolean; dryRun?: boolean; infisical?: Record<string, string>; hostname?: string } = {}) {
  const cf = new FakeCloudflare();
  const ou = new FakeOneUptime();
  const events: string[] = [];
  cf.events = events;
  ou.events = events;
  let randomCalls = 0;
  const state = new MemoryState();
  let created = 0;
  const branch = { exists: over.branch ?? true };
  const vault = new Map(Object.entries(over.infisical ?? { MONITORING_WORKER_TOKEN: WORKER_TOKEN, ANALYTICS_TOKEN: ANALYTICS }));
  const infisicalSets: Array<{ path: string; name: string; value: string }> = [];
  const githubSets: Array<{ name: string; value: string; environment: string }> = [];
  const lines: string[] = [];
  let n = 0;
  const deps: BootstrapDeps = {
    account: await account(over.hostname),
    dryRun: over.dryRun ?? false,
    cloudflare: { apiToken: CF_TOKEN, fetch: cf.fetch },
    oneuptime: oneUptimeClient({ url: OU_URL, projectId: "00000000-0000-4000-8000-000000000201", secrets: new Secrets(OU_ENV), fetch: ou.fetch, allowWrites: !over.dryRun }),
    infisical: {
      get: async (path, name) => {
        expect(path).toBe("/monitoring");
        return vault.get(name);
      },
      set: async (s) => {
        infisicalSets.push(s);
        vault.set(s.name, s.value);
        events.push(`infisical ${s.name}`);
      },
    },
    github: async (s) => void githubSets.push(s),
    state: {
      open: async () => (branch.exists ? state : undefined),
      create: async () => {
        created++;
        branch.exists = true;
        return state;
      },
    },
    bundle: { source: "a".repeat(40), module: MODULE, sha256: createHash("sha256").update(MODULE).digest("hex"), bindingFormat: "chunks-v1" },
    preflight: (env) => !!auth.trust(env),
    random: (bytes) => {
      randomCalls++;
      return new Uint8Array(createHash("sha512").update(`seed-${++n}`).digest().subarray(0, bytes));
    },
    log: (line) => void lines.push(line),
  };
  const noWrites = () => {
    expect(cf.writes()).toEqual([]);
    expect(ou.writes()).toEqual([]);
    expect(infisicalSets).toEqual([]);
    expect(githubSets).toEqual([]);
    expect(state.puts).toEqual([]);
    expect(created).toBe(0);
  };
  return { cf, ou, state, deps, lines, vault, events, infisicalSets, githubSets, created: () => created, randomCalls: () => randomCalls, noWrites };
}

const refusal = async (p: Promise<unknown>) => {
  const e = await p.then(() => undefined, (err: unknown) => err);
  expect(e).toBeInstanceOf(BootstrapError);
  return (e as BootstrapError).message;
};

describe("monitoring-bootstrap", () => {
  it("creates the Worker, records state and prints only IDs, digests and names", async () => {
    const t = await setup({ branch: false });
    const result = await runBootstrap(t.deps);
    expect(result).toEqual({ versionId: VERSION, namespaceId: NAMESPACE, operatorDigests: expect.objectContaining({}) });
    const digests = (result as { operatorDigests: { read: string; write: string } }).operatorDigests;
    expect(digests.read).toMatch(/^[a-f0-9]{64}$/);
    expect(digests.write).toMatch(/^[a-f0-9]{64}$/);
    expect(t.created()).toBe(1);

    expect(t.cf.writes()).toEqual([
      "PUT /workers/scripts/monitoring-worker",
      "POST /workers/scripts/monitoring-worker/subdomain",
      "PUT /workers/scripts/monitoring-worker/schedules",
      "PUT /workers/scripts/monitoring-worker/domains/records",
    ]);
    expect(t.cf.subdomain).toEqual({ enabled: false, previews_enabled: false });
    expect(t.cf.schedules).toEqual([{ cron: "* * * * *" }]);
    expect(t.cf.domainRecords).toEqual({
      override_scope: true, override_existing_origin: false, override_existing_dns_record: false,
      origins: [{ hostname: HOSTNAME, zone_name: "example.com" }],
    });
    expect(t.cf.module).toBe(MODULE);

    const byName = Object.fromEntries(t.infisicalSets.map((s) => [s.name, s.value]));
    expect(t.infisicalSets.every((s) => s.path === "/monitoring")).toBe(true);
    expect(Object.keys(byName)).toEqual([...INFISICAL_WRITES]);
    expect(t.githubSets.map((s) => s.name)).toEqual([...GITHUB_WRITES]);
    const apply: Record<string, string> = { ...byName, MONITORING_WORKER_TOKEN: WORKER_TOKEN };
    expect(t.githubSets.every((s) => s.environment === "production" && s.value === apply[s.name])).toBe(true);
    expect(t.githubSets.find((s) => s.name === "MONITORING_WORKER_TOKEN")!.value).toBe(WORKER_TOKEN);
    expect(byName["MONITORING_OTLP_TOKEN"]).toBe(OTLP_SECRET);
    expect(byName["WORKER_HEARTBEAT_URL"]).toBe(`${OU_URL}/heartbeat/${HEARTBEAT_KEY}`);
    expect(byName["WORKER_HEARTBEAT_ORIGIN"]).toBe(OU_URL);
    // Operator tokens are 32 random bytes, base64url; the digests are of those exact strings.
    expect(byName["MONITORING_OPERATOR_READ_TOKEN"]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(createHash("sha256").update(byName["MONITORING_OPERATOR_READ_TOKEN"]!).digest("hex")).toBe(digests.read);
    expect(createHash("sha256").update(byName["MONITORING_OPERATOR_TOKEN"]!).digest("hex")).toBe(digests.write);
    expect(Buffer.from(byName["MONITORING_CREDENTIAL_KEY"]!, "base64url")).toHaveLength(32);

    expect(t.state.files.get(BOOTSTRAP_FILE)).toEqual({ v: 1, scriptName: "monitoring-worker", namespaceId: NAMESPACE, operatorDigests: digests, versionId: VERSION });
    const manifest = await versionJournal(t.state).read(VERSION);
    expect(manifest).toMatchObject({ versionId: VERSION, source: "a".repeat(40), verifiers: [], config: '{"services":[],"tombstones":[],"v":1}' });
    // The journal entry is written before bootstrap.json, which marks the bootstrap done.
    expect(t.state.puts).toEqual([`worker/versions/${VERSION}.json`, BOOTSTRAP_FILE]);

    expect(t.lines).toEqual([
      `monitoring-bootstrap: Worker version ${VERSION}`,
      `monitoring-bootstrap: Durable Object namespace ${NAMESPACE}`,
      `monitoring-bootstrap: operator read digest ${digests.read}`,
      `monitoring-bootstrap: operator write digest ${digests.write}`,
      `monitoring-bootstrap: secrets written to Infisical /monitoring: ${INFISICAL_WRITES.join(", ")}`,
      `monitoring-bootstrap: secrets written to the GitHub production environment: ${GITHUB_WRITES.join(", ")}`,
    ]);
  });

  it("refuses when the Worker exists", async () => {
    const t = await setup();
    t.cf.workerExists = true;
    expect(await refusal(runBootstrap(t.deps))).toMatch(/the monitoring Worker already exists/);
    t.noWrites();
  });

  it("refuses when it cannot tell whether the Worker exists", async () => {
    const t = await setup();
    t.cf.failOn = "GET /workers/services/monitoring-worker";
    expect(await refusal(runBootstrap(t.deps))).toMatch(/could not tell whether the monitoring Worker exists/);
    t.noWrites();
  });

  it("refuses when bootstrap.json exists", async () => {
    const t = await setup();
    t.state.files.set(BOOTSTRAP_FILE, { v: 1 });
    expect(await refusal(runBootstrap(t.deps))).toMatch(/worker\/bootstrap\.json already exists/);
    t.noWrites();
  });

  it.each([
    [{ ANALYTICS_TOKEN: ANALYTICS }, "MONITORING_WORKER_TOKEN"],
    [{ MONITORING_WORKER_TOKEN: WORKER_TOKEN }, "ANALYTICS_TOKEN"],
    [{}, "MONITORING_WORKER_TOKEN, ANALYTICS_TOKEN"],
  ])("refuses when MONITORING_WORKER_TOKEN or ANALYTICS_TOKEN is missing in Infisical (%o)", async (vault, names) => {
    const t = await setup({ infisical: vault });
    expect(await refusal(runBootstrap(t.deps))).toBe(`monitoring-bootstrap: missing in Infisical /monitoring: ${names}`);
    t.noWrites();
  });

  it("refuses an existing heartbeat monitor, ingestion key or Custom Domain, and a missing hostname", async () => {
    let t = await setup();
    t.ou.monitors.push({ _id: "m0", name: HEARTBEAT_MONITOR });
    expect(await refusal(runBootstrap(t.deps))).toMatch(/OneUptime monitor named "monitoring-worker heartbeat" already exists/);
    t.noWrites();
    t = await setup();
    t.ou.keys.push({ _id: "k0", name: INGESTION_KEY });
    expect(await refusal(runBootstrap(t.deps))).toMatch(/ingestion key named "monitoring-agents" already exists/);
    t.noWrites();
    t = await setup();
    t.cf.domains = [{ id: "x", hostname: HOSTNAME, service: "other" }];
    expect(await refusal(runBootstrap(t.deps))).toMatch(/already a Custom Domain/);
    t.noWrites();
    t = await setup({ hostname: "monitor.example.org" });
    expect(await refusal(runBootstrap(t.deps))).toMatch(/in none of cloudflare.zones/);
    t.noWrites();
  });

  it("refuses, before any write, values that would only fail after the upload", async () => {
    let t = await setup();
    t.deps.cloudflare.apiToken = "short";
    expect(await refusal(runBootstrap(t.deps))).toMatch(/CLOUDFLARE_API_TOKEN is not a Cloudflare API token/);
    t.noWrites();
    t = await setup({ infisical: { MONITORING_WORKER_TOKEN: WORKER_TOKEN, ANALYTICS_TOKEN: "some table\nof output" } });
    expect(await refusal(runBootstrap(t.deps))).toBe("monitoring-bootstrap: not a Cloudflare API token in Infisical /monitoring: ANALYTICS_TOKEN");
    t.noWrites();
    t = await setup();
    t.deps.account = { ...t.deps.account, oneuptime: { ...t.deps.account.oneuptime!, url: "https://status.example.com:8443" } };
    expect(await refusal(runBootstrap(t.deps))).toMatch(/oneuptime.url cannot carry the heartbeat: .*port/);
    t.noWrites();
  });

  it("heartbeat monitor is created with no on-call policy", async () => {
    const t = await setup();
    await runBootstrap(t.deps);
    const creates = t.ou.calls.filter((c) => c.path === "/api/monitor");
    expect(creates).toHaveLength(1);
    const body = creates[0]!.body;
    // No owners, no other create-time extras: only the monitor's own data.
    expect(Object.keys(body)).toEqual(["data"]);
    const data = body["data"] as Record<string, unknown>;
    expect(data).toMatchObject({ name: HEARTBEAT_MONITOR, monitorType: "Incoming Request" });
    const text = JSON.stringify(data);
    expect(text).not.toMatch(/onCallPolic|notification|ownerUser|ownerTeam/i);
    const steps = (data["monitorSteps"] as { value: { monitorStepsInstanceArray: Array<{ value: { monitorCriteria: { value: { monitorCriteriaInstanceArray: Array<{ value: Record<string, unknown> }> } } } }>; defaultMonitorStatusId: string } }).value;
    expect(steps.defaultMonitorStatusId).toBe("status-offline");
    const criteria = steps.monitorStepsInstanceArray[0]!.value.monitorCriteria.value.monitorCriteriaInstanceArray.map((c) => c.value);
    for (const c of criteria) expect(c).toMatchObject({ createIncidents: false, incidents: [], createAlerts: false, alerts: [] });
    // Up only with the Worker's secret header.
    const secret = t.infisicalSets.find((s) => s.name === "WORKER_HEARTBEAT_SECRET")!.value;
    expect(criteria[0]).toMatchObject({ monitorStatusId: "status-operational", filterCondition: "All" });
    expect(criteria[0]!["filters"]).toContainEqual({ checkOn: "Request Header Value", filterType: "Contains", value: secret });
    expect(criteria[1]).toMatchObject({ monitorStatusId: "status-offline" });
    // The ingestion key: one create, named monitoring-agents.
    expect(t.ou.calls.filter((c) => c.path === "/api/telemetry-ingestion-key").map((c) => (c.body["data"] as { name: string }).name)).toEqual([INGESTION_KEY]);
  });

  it("uploads exactly six secrets as secret_text and the COORDINATORS binding", async () => {
    const t = await setup();
    await runBootstrap(t.deps);
    const m = t.cf.metadata!;
    expect(m).toMatchObject({
      main_module: "worker.mjs", compatibility_date: "2026-12-18", compatibility_flags: [],
      migrations: { new_tag: "v1", steps: [{ new_sqlite_classes: ["Coordinator"] }] },
    });
    const secrets = m.bindings.filter((b) => b.type === "secret_text");
    // The six fixed Worker secrets, plus the verifier payload that every version carries as a secret (empty here).
    expect(secrets.map((b) => b.name).filter((n) => n !== "MONITORING_VERIFIERS").sort()).toEqual([...WORKER_FIXED_SECRETS].sort());
    expect(secrets.find((b) => b.name === "MONITORING_VERIFIERS")).toMatchObject({ text: "[]" });
    expect(m.bindings.filter((b) => b.type === "durable_object_namespace")).toEqual([{ name: "COORDINATORS", type: "durable_object_namespace", class_name: "Coordinator" }]);
    expect(m.bindings.filter((b) => b.type === "plain_text")).toEqual([{ name: "MONITORING_CONFIG", type: "plain_text", text: '{"services":[],"tombstones":[],"v":1}' }]);
    expect(m.bindings).toHaveLength(9);
    const value = (name: string) => secrets.find((b) => b.name === name)!["text"];
    const written = Object.fromEntries(t.infisicalSets.map((s) => [s.name, s.value]));
    expect(value("ANALYTICS_TOKEN")).toBe(ANALYTICS);
    expect(value("WORKER_HEARTBEAT_SECRET")).toBe(written["WORKER_HEARTBEAT_SECRET"]);
    expect(value("WORKER_HEARTBEAT_URL")).toBe(written["WORKER_HEARTBEAT_URL"]);
    expect(value("OPERATOR_READ_SHA256")).toBe(createHash("sha256").update(written["MONITORING_OPERATOR_READ_TOKEN"]!).digest("hex"));
  });

  it.each([
    ["another message", (v: Record<string, unknown>) => { v["annotations"] = { "workers/message": "monitoring-v1:other" }; }],
    ["a missing secret", (v: Record<string, unknown>) => {
      const r = v["resources"] as { bindings: Binding[] };
      r.bindings = r.bindings.filter((b) => b.name !== "WORKER_HEARTBEAT_SECRET");
    }],
    ["another namespace", (v: Record<string, unknown>) => {
      const r = v["resources"] as { bindings: Binding[] };
      r.bindings = r.bindings.map((b) => (b.name === "COORDINATORS" ? { ...b, namespace_id: "1".repeat(32) } : b));
    }],
  ])("records state only after inspect passes (%s)", async (_, tamper) => {
    const t = await setup();
    t.cf.tamper = tamper;
    expect(await refusal(runBootstrap(t.deps))).toBe("monitoring-bootstrap: inspecting the deployed version failed");
    expect(t.state.puts).toEqual([]);
    expect(t.githubSets).toEqual([]);
    // Every value is already durable in Infisical, so --resume can finish once the cause is fixed.
    expect(t.infisicalSets.map((x) => x.name)).toEqual([...INFISICAL_WRITES]);
  });

  it("refuses to record when the Worker kept workers.dev on", async () => {
    const t = await setup();
    const fetch = t.cf.fetch;
    t.deps.cloudflare.fetch = async (url, init) => {
      const response = await fetch(url, init);
      if (String(url).endsWith("/subdomain")) t.cf.subdomain = { enabled: true, previews_enabled: false };
      return response;
    };
    expect(await refusal(runBootstrap(t.deps))).toMatch(/inspecting the deployed version failed/);
    expect(t.state.puts).toEqual([]);
  });

  it("log output contains no generated value", async () => {
    const t = await setup({ branch: false });
    await runBootstrap(t.deps);
    const values = new Set<string>([
      ...t.infisicalSets.map((s) => s.value), ...t.githubSets.map((s) => s.value),
      ...t.cf.metadata!.bindings.filter((b) => b.type === "secret_text").map((b) => String(b["text"])),
      ANALYTICS, WORKER_TOKEN, CF_TOKEN, OTLP_SECRET, HEARTBEAT_KEY,
    ]);
    // Digests are printed on purpose and are not secret; MONITORING_VERIFIERS is an empty list here.
    values.delete("[]");
    for (const s of t.cf.metadata!.bindings) if (String(s.name).startsWith("OPERATOR_")) values.delete(String(s["text"]));
    expect(values.size).toBeGreaterThanOrEqual(9);
    const printed = t.lines.join("\n");
    for (const v of values) expect(printed).not.toContain(v);
    // Nothing reaches the state branch either.
    const stateText = JSON.stringify([...t.state.files]);
    for (const v of values) expect(stateText).not.toContain(v);
  });

  it.each([
    ["Cloudflare upload", (t: Awaited<ReturnType<typeof setup>>) => { t.cf.failOn = "PUT /workers/scripts/monitoring-worker"; }],
    ["Custom Domain", (t: Awaited<ReturnType<typeof setup>>) => { t.cf.failOn = "PUT /workers/scripts/monitoring-worker/domains/records"; }],
    ["OneUptime monitor", (t: Awaited<ReturnType<typeof setup>>) => { t.ou.failOn = "POST /api/monitor"; }],
    ["OneUptime key", (t: Awaited<ReturnType<typeof setup>>) => { t.ou.failOn = "POST /api/telemetry-ingestion-key"; }],
    ["Infisical", (t: Awaited<ReturnType<typeof setup>>) => {
      t.deps.infisical.set = async (s) => { throw new Error(`infisical said ${s.value}`); };
    }],
    ["GitHub", (t: Awaited<ReturnType<typeof setup>>) => {
      t.deps.github = async (s) => { throw new Error(`gh said ${s.value}`); };
    }],
    ["state", (t: Awaited<ReturnType<typeof setup>>) => {
      t.state.transaction = async () => { throw new Error(`state said ${ANALYTICS}`); };
    }],
  ])("a failure at the %s leaves no value in the thrown message", async (_, fault) => {
    const t = await setup();
    const seen: string[] = [];
    const set = t.deps.infisical.set;
    t.deps.infisical.set = async (s) => { seen.push(s.value); return set(s); };
    fault(t);
    const message = await refusal(runBootstrap(t.deps));
    for (const v of [...seen, ANALYTICS, WORKER_TOKEN, CF_TOKEN, OTLP_SECRET, HEARTBEAT_KEY]) expect(message).not.toContain(v);
    expect(message).toMatch(/^monitoring-bootstrap: [a-zA-Z ]+[a-zA-Z_ ]* failed$/);
    expect(t.lines).toEqual([]);
  });

  it("writes every generated value to Infisical before any OneUptime create or upload, and each returned value right after its create", async () => {
    const t = await setup();
    await runBootstrap(t.deps);
    expect(t.events).toEqual([
      "infisical MONITORING_CREDENTIAL_KEY", "infisical MONITORING_OPERATOR_TOKEN", "infisical MONITORING_OPERATOR_READ_TOKEN",
      "infisical WORKER_HEARTBEAT_SECRET",
      "oneuptime monitor", "infisical WORKER_HEARTBEAT_URL", "infisical WORKER_HEARTBEAT_ORIGIN",
      "oneuptime key", "infisical MONITORING_OTLP_TOKEN",
      "cloudflare upload",
    ]);
  });

  type T = Awaited<ReturnType<typeof setup>>;
  /** Runs once with a fault, then removes it: each case names where the first run stopped. */
  const interruptions: Array<[string, (t: T) => () => void, boolean]> = [
    ["after the Infisical writes (the monitor create fails)", (t) => {
      t.ou.failOn = "POST /api/monitor";
      return () => { t.ou.failOn = undefined; };
    }, false],
    ["between the monitor create and storing its URL", (t) => {
      const set = t.deps.infisical.set;
      t.deps.infisical.set = async (x) => {
        if (x.name === "WORKER_HEARTBEAT_URL") throw new Error("network");
        return set(x);
      };
      return () => { t.deps.infisical.set = set; };
    }, false],
    ["after the OneUptime creates (the upload fails)", (t) => {
      t.cf.failOn = "PUT /workers/scripts/monitoring-worker";
      return () => { t.cf.failOn = undefined; };
    }, false],
    ["after the upload (the cron fails)", (t) => {
      t.cf.failOn = "PUT /workers/scripts/monitoring-worker/schedules";
      return () => { t.cf.failOn = undefined; };
    }, true],
    ["after the GitHub secrets (the version journal fails)", (t) => {
      const tx = t.state.transaction.bind(t.state);
      t.state.transaction = async () => { throw new Error("state"); };
      return () => { t.state.transaction = tx; };
    }, true],
    ["after the version journal (bootstrap.json fails)", (t) => {
      const tx = t.state.transaction.bind(t.state);
      let n = 0;
      t.state.transaction = async (body) => {
        if (++n === 2) throw new Error("state");
        return tx(body);
      };
      return () => { t.state.transaction = tx; };
    }, true],
  ];

  it.each(interruptions)("--resume finishes a run interrupted %s, generating nothing and creating nothing twice", async (_, fault, workerExists) => {
    const t = await setup({ branch: false });
    const heal = fault(t);
    const first = await runBootstrap(t.deps).then(() => undefined, (e: unknown) => e);
    expect(first).toBeInstanceOf(BootstrapError);
    heal();
    expect(t.cf.uploads).toBe(workerExists ? 1 : 0);
    const generatedBefore = Object.fromEntries(["MONITORING_CREDENTIAL_KEY", "MONITORING_OPERATOR_TOKEN", "MONITORING_OPERATOR_READ_TOKEN", "WORKER_HEARTBEAT_SECRET"].map((n) => [n, t.vault.get(n)]));
    expect(Object.values(generatedBefore).every(Boolean)).toBe(true);

    // A plain rerun refuses whatever the first run already created outside Infisical.
    if (t.ou.monitors.length) {
      const writes = [t.cf.writes().length, t.ou.writes().length, t.infisicalSets.length, t.githubSets.length];
      expect(await refusal(runBootstrap(t.deps))).toMatch(/already exists/);
      expect([t.cf.writes().length, t.ou.writes().length, t.infisicalSets.length, t.githubSets.length]).toEqual(writes);
    }

    const randomCalls = t.randomCalls();
    t.deps.resume = true;
    const result = await runBootstrap(t.deps);
    expect(result).toMatchObject({ versionId: VERSION, namespaceId: NAMESPACE });
    expect(t.randomCalls()).toBe(randomCalls);
    for (const [name, value] of Object.entries(generatedBefore)) expect(t.vault.get(name)).toBe(value);
    expect(t.ou.monitors).toHaveLength(1);
    expect(t.ou.keys).toHaveLength(1);
    expect(t.cf.uploads).toBe(1);
    expect(t.created()).toBe(1);
    // The Worker carries the stored values, and GitHub and state agree with Infisical.
    const secrets = Object.fromEntries(t.cf.metadata!.bindings.filter((b) => b.type === "secret_text").map((b) => [b.name, b["text"]]));
    for (const name of ["WORKER_HEARTBEAT_SECRET", "WORKER_HEARTBEAT_URL", "WORKER_HEARTBEAT_ORIGIN"]) expect(secrets[name]).toBe(t.vault.get(name));
    expect(secrets["OPERATOR_WRITE_SHA256"]).toBe(createHash("sha256").update(t.vault.get("MONITORING_OPERATOR_TOKEN")!).digest("hex"));
    const github = new Map(t.githubSets.map((x) => [x.name, x.value]));
    for (const name of GITHUB_WRITES) expect(github.get(name)).toBe(t.vault.get(name));
    expect(t.state.files.get(BOOTSTRAP_FILE)).toMatchObject({ v: 1, versionId: VERSION, namespaceId: NAMESPACE, operatorDigests: (result as { operatorDigests: unknown }).operatorDigests });
    expect(await versionJournal(t.state).read(VERSION)).toMatchObject({ versionId: VERSION });

    // No value in any printed line or thrown message, across both runs.
    const values = new Set([...t.vault.values(), ...github.values(), ...Object.values(secrets).map(String), CF_TOKEN, OTLP_SECRET, HEARTBEAT_KEY]);
    values.delete("[]");
    values.delete(String(secrets["OPERATOR_READ_SHA256"]));
    values.delete(String(secrets["OPERATOR_WRITE_SHA256"]));
    const printed = [...t.lines, (first as Error).message].join("\n");
    for (const v of values) expect(printed).not.toContain(v);

    // Done means done: neither a resume nor a plain run touches it again.
    expect(await refusal(runBootstrap(t.deps))).toMatch(/bootstrap\.json already exists/);
  });

  it("a plain rerun refuses while the Worker exists", async () => {
    const t = await setup();
    t.cf.failOn = "PUT /workers/scripts/monitoring-worker/schedules";
    await refusal(runBootstrap(t.deps));
    t.cf.failOn = undefined;
    const sets = t.infisicalSets.length;
    expect(await refusal(runBootstrap(t.deps))).toMatch(/the monitoring Worker already exists.*--resume/);
    expect(t.infisicalSets).toHaveLength(sets);
    expect(t.ou.monitors).toHaveLength(1);
  });

  it("--resume refuses, naming them, when generated values are missing from Infisical", async () => {
    const t = await setup();
    t.deps.resume = true;
    expect(await refusal(runBootstrap(t.deps))).toBe(
      "monitoring-bootstrap: missing in Infisical /monitoring: MONITORING_CREDENTIAL_KEY, MONITORING_OPERATOR_TOKEN, MONITORING_OPERATOR_READ_TOKEN, WORKER_HEARTBEAT_SECRET");
    t.noWrites();
    expect(t.randomCalls()).toBe(0);
  });

  it("--dry-run makes no write calls", async () => {
    const t = await setup({ dryRun: true, branch: false });
    expect(await runBootstrap(t.deps)).toEqual({ dryRun: true });
    t.noWrites();
    // It still ran every read check.
    expect(t.cf.calls.map((c) => c.path)).toEqual(["/workers/services/monitoring-worker", `/workers/domains?hostname=${HOSTNAME}`]);
    expect(t.ou.calls.map((c) => c.path)).toEqual(["/api/monitor/get-list", "/api/telemetry-ingestion-key/get-list", "/api/monitor-status/get-list"]);
    expect(t.lines[0]).toBe("monitoring-bootstrap: dry run: every check passed; nothing was created or written");
    expect(t.lines.join("\n")).not.toMatch(/[a-f0-9]{64}/);
  });

  it("--dry-run still refuses what the real run would refuse", async () => {
    const t = await setup({ dryRun: true });
    t.cf.workerExists = true;
    expect(await refusal(runBootstrap(t.deps))).toMatch(/already exists/);
    t.noWrites();
  });

  it("keeps the Worker settings equal to monitoring-worker/wrangler.jsonc", () => {
    const wrangler = JSON.parse(readFileSync(fileURLToPath(new URL("../../monitoring-worker/wrangler.jsonc", import.meta.url)), "utf8"));
    expect(wrangler.compatibility_date).toBe(WORKER_SETTINGS.compatibilityDate);
    expect(wrangler.migrations).toEqual([{ tag: WORKER_SETTINGS.migration.tag, new_sqlite_classes: WORKER_SETTINGS.migration.newSqliteClasses }]);
    expect(wrangler.triggers.crons).toEqual(WORKER_SETTINGS.crons);
    expect(wrangler.observability).toEqual(WORKER_SETTINGS.observability);
    expect(wrangler.workers_dev).toBe(false);
    expect(wrangler.preview_urls).toBe(false);
    expect(wrangler.durable_objects.bindings).toEqual([{ name: "COORDINATORS", class_name: "Coordinator" }]);
    expect([...wrangler.secrets.required].sort()).toEqual([...WORKER_FIXED_SECRETS, "MONITORING_VERIFIERS"].sort());
  });

  it("checks heartbeat values with the one rule set the Worker uses", () => {
    // The Worker's auth module re-exports the contract's function: one implementation, not a copy.
    expect(auth.heartbeatTarget).toBe(heartbeatTarget);
    const worker = readFileSync(fileURLToPath(new URL("../../monitoring-worker/src/index.ts", import.meta.url)), "utf8");
    expect(worker).toContain("heartbeatTarget(raw, origin, secret)");
    expect(worker).not.toMatch(/function heartbeatCredential|URL\.parse\(raw\)/);
    // The bootstrap refuses exactly what the shared rules refuse (other-binding checks aside).
    const secret = "Q".repeat(4) + "abcdefghijklmnopqrstuvwxyz0123456789";
    const url = `${OU_URL}/heartbeat/${HEARTBEAT_KEY}`;
    const cases: Array<[string, string, string]> = [
      [url, OU_URL, secret],
      [`${OU_URL}:8443/heartbeat/${HEARTBEAT_KEY}`, `${OU_URL}:8443`, secret],
      [`${OU_URL}/heartbeat/short`, OU_URL, secret],
      [`${url}?x=1`, OU_URL, secret],
      [`${url}#`, OU_URL, secret],
      [url.replace("https://", "https://user@"), OU_URL, secret],
      [`${OU_URL}/a/../heartbeat/${HEARTBEAT_KEY}`, OU_URL, secret],
      [`${OU_URL}/heartbeat/%2e/${HEARTBEAT_KEY}`, OU_URL, secret],
      [url.replace("https:", "http:"), OU_URL, secret],
      [url, "https://other.example.com", secret],
      [OU_URL, OU_URL, secret],
      [url, OU_URL, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
      [`${OU_URL}/heartbeat/${secret}-x`, OU_URL, secret],
    ];
    for (const [u, o, s] of cases) {
      const shared = heartbeatTarget(u, o, s);
      expect(heartbeatProblem(u, o, s, [])).toBe("problem" in shared ? shared.problem : undefined);
    }
    expect(cases.filter(([u, o, s]) => "problem" in heartbeatTarget(u, o, s))).toHaveLength(cases.length - 1);
  });

  it("checks heartbeat values by the Worker's own rules", () => {
    const secret = "Q".repeat(4) + "abcdefghijklmnopqrstuvwxyz0123456789";
    const url = `${OU_URL}/heartbeat/${HEARTBEAT_KEY}`;
    expect(heartbeatProblem(url, OU_URL, secret, [])).toBeUndefined();
    expect(heartbeatProblem(`https://status.example.com:8443/heartbeat/${HEARTBEAT_KEY}`, "https://status.example.com:8443", secret, [])).toMatch(/port/);
    expect(heartbeatProblem(`${OU_URL}/heartbeat/short`, OU_URL, secret, [])).toMatch(/strong key/);
    expect(heartbeatProblem(`${url}?x=1`, OU_URL, secret, [])).toMatch(/plain HTTPS/);
    expect(heartbeatProblem(url, OU_URL, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", [])).toMatch(/strong header/);
    expect(heartbeatProblem(url, OU_URL, secret, [secret])).toMatch(/repeats/);
    expect(heartbeatProblem(url, OU_URL, secret, [createHash("sha256").update(secret).digest("hex")])).toMatch(/repeats/);
  });
});

describe("monitoring-bootstrap command line", () => {
  const VALUE = "s3cr3t-value_ABC.def~123";

  it("passes an Infisical value only in a 0600 file that is gone afterwards, also on failure", async () => {
    for (const code of [0, 1]) {
      const calls: Array<{ cmd: string; args: readonly string[]; input?: string }> = [];
      let file = "";
      const exec: Exec = async (cmd, args, input) => {
        calls.push({ cmd, args, ...(input === undefined ? {} : { input }) });
        file = args.find((a) => a.startsWith("--file="))!.slice("--file=".length);
        expect((await stat(file)).mode & 0o777).toBe(0o600);
        expect(await readFile(file, "utf8")).toBe(`MONITORING_OTLP_TOKEN=${VALUE}\n`);
        return { code, stdout: "a table that may name values" };
      };
      const set = infisicalCli(exec, { INFISICAL_PROJECT_ID: "project-1" }).set({ path: "/monitoring", name: "MONITORING_OTLP_TOKEN", value: VALUE });
      if (code === 0) await set;
      else expect(await refusal(set)).toBe("monitoring-bootstrap: infisical could not write MONITORING_OTLP_TOKEN");
      expect(calls).toHaveLength(1);
      expect(calls[0]!.cmd).toBe("infisical");
      expect(calls[0]!.args.slice(0, 2)).toEqual(["secrets", "set"]);
      expect(calls[0]!.args).toEqual(expect.arrayContaining(["--path=/monitoring", "--env=prod", "--projectId=project-1"]));
      expect(calls[0]!.args.join(" ")).not.toContain(VALUE);
      await expect(access(file)).rejects.toThrow();
    }
  });

  /** Interrupts that record listeners and exit codes instead of ending the test process. */
  function fakeInterrupts() {
    const listeners = new Map<InterruptSignal, Set<() => void>>([["SIGINT", new Set()], ["SIGTERM", new Set()]]);
    const exits: number[] = [];
    const interrupts: Interrupts = {
      on: (signal, handler) => void listeners.get(signal)!.add(handler),
      off: (signal, handler) => void listeners.get(signal)!.delete(handler),
      exit: (code) => void exits.push(code),
    };
    const raise = (signal: InterruptSignal) => { for (const handler of [...listeners.get(signal)!]) handler(); };
    const count = () => listeners.get("SIGINT")!.size + listeners.get("SIGTERM")!.size;
    return { interrupts, raise, exits, count };
  }

  it.each([["SIGINT", 130], ["SIGTERM", 143]] as const)("removes the Infisical temp file on %s while infisical runs, then exits %i", async (signal, code) => {
    expect(SIGNAL_EXIT[signal]).toBe(code);
    const sig = fakeInterrupts();
    let file = "";
    const exec: Exec = async (_, args) => {
      file = args.find((a) => a.startsWith("--file="))!.slice("--file=".length);
      expect(await readFile(file, "utf8")).toBe(`MONITORING_OTLP_TOKEN=${VALUE}\n`);
      expect(sig.count()).toBe(2);
      sig.raise(signal); // the operator interrupts `infisical secrets set`
      await expect(access(dirname(file))).rejects.toThrow();
      expect(sig.exits).toEqual([code]);
      return { code: 1, stdout: "" };
    };
    await refusal(infisicalCli(exec, {}, sig.interrupts).set({ path: "/monitoring", name: "MONITORING_OTLP_TOKEN", value: VALUE }));
    await expect(access(dirname(file))).rejects.toThrow();
    expect(sig.count()).toBe(0);
  });

  it("removes its interrupt handlers after every write, and exits nothing without an interrupt", async () => {
    const sig = fakeInterrupts();
    let file = "";
    const exec: Exec = async (_, args) => {
      file = args.find((a) => a.startsWith("--file="))!.slice("--file=".length);
      return { code: 0, stdout: "" };
    };
    const vault = infisicalCli(exec, {}, sig.interrupts);
    for (const name of ["MONITORING_OTLP_TOKEN", "MONITORING_CREDENTIAL_KEY"]) {
      await vault.set({ path: "/monitoring", name, value: VALUE });
      expect(sig.count()).toBe(0);
      await expect(access(dirname(file))).rejects.toThrow();
    }
    // A refused value never registers anything; an interrupt after the write has nothing left to do.
    await refusal(vault.set({ path: "/monitoring", name: "X_TOKEN", value: "a b#c" }));
    expect(sig.count()).toBe(0);
    sig.raise("SIGINT");
    expect(sig.exits).toEqual([]);
  });

  it("refuses an Infisical value a .env file cannot carry, before writing any file", async () => {
    let ran = false;
    const exec: Exec = async () => { ran = true; return { code: 0, stdout: "" }; };
    expect(await refusal(infisicalCli(exec, {}).set({ path: "/monitoring", name: "X_TOKEN", value: "a b#c" }))).toMatch(/cannot carry safely/);
    expect(ran).toBe(false);
  });

  it("reads an Infisical value from stdout and treats the not-found answer as missing", async () => {
    const answers: Record<string, string> = { ANALYTICS_TOKEN: `${VALUE}\n`, MONITORING_WORKER_TOKEN: "*not found*\n" };
    const exec: Exec = async (_, args) => ({ code: 0, stdout: answers[args[2]!]! });
    const vault = infisicalCli(exec, {});
    expect(await vault.get("/monitoring", "ANALYTICS_TOKEN")).toBe(VALUE);
    expect(await vault.get("/monitoring", "MONITORING_WORKER_TOKEN")).toBeUndefined();
  });

  it("sets a GitHub environment secret with the value on stdin", async () => {
    const calls: Array<{ cmd: string; args: readonly string[]; input?: string }> = [];
    const exec: Exec = async (cmd, args, input) => {
      calls.push({ cmd, args, ...(input === undefined ? {} : { input }) });
      return { code: 0, stdout: "" };
    };
    await githubCli(exec)({ name: "MONITORING_OPERATOR_TOKEN", value: VALUE, environment: "production" });
    expect(calls).toEqual([{ cmd: "gh", args: ["secret", "set", "MONITORING_OPERATOR_TOKEN", "--env", "production", "-R", "Lascade-Co/infra-actions"], input: VALUE }]);
  });

  it("answers usage for a missing checkout argument", async () => {
    const err: string[] = [];
    const io = { stdout: () => undefined, stderr: (l: string) => void err.push(l), env: {}, fetch: async () => { throw new Error("no network"); } };
    expect(await main(["monitoring-bootstrap"], io)).toBe(2);
    expect(err).toEqual(["usage: infra monitoring-bootstrap <infra-checkout> [--dry-run] [--resume]"]);
  });
});
