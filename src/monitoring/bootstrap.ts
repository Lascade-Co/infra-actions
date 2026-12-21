// The one-time monitoring bootstrap: `infra monitoring-bootstrap <infra-checkout> [--dry-run]`.
//
// A person runs it from an operator machine, never CI. It creates what apply never creates: the
// monitoring Worker (its Durable Object namespace at migration v1, the six fixed secrets, its cron and
// its Custom Domain), the OneUptime heartbeat monitor and agent ingestion key, and the start of
// Monitoring state. Apply afterwards only uploads new versions (worker-uploader.ts).
//
// Every check that does not need the created objects runs before the first write, and --dry-run
// stops there. What can only be checked afterwards (the monitor's real URL key, the uploader's
// inspection of the deployed version) refuses before any secret is stored or state is recorded. The command
// refuses instead of guessing: an existing Worker, Custom Domain, heartbeat monitor, ingestion key or
// worker/bootstrap.json stops it, and it never deletes or overwrites anything.
//
// Secret values go only to the Worker upload (secret_text), Infisical and the GitHub production
// environment (through the injected seams: a 0600 temp file and stdin). Never to argv, the log or a
// thrown message: every error leaving this module is a BootstrapError with fixed text naming at most
// a step or a variable name, and no provider's error text is passed on.
//
// UNVERIFIED AGAINST THE LIVE APIS (no live call was made while building this; check each in the
// dry run and the first real run, and stop on any surprise):
//   - Cloudflare first deploy, as the installed wrangler 4.168.0 does it (wrangler-dist/cli.js):
//     PUT  /workers/scripts/<name> multipart (metadata.migrations { new_tag, steps }, annotations,
//          observability), POST <script>/subdomain, PUT <script>/schedules, PUT <script>/domains/records,
//     GET  /workers/services/<name> (404 with code 10007 or 10090 = no such Worker),
//     GET  /workers/durable_objects/namespaces (entries { id, class, script }).
//     GET  /workers/domains?hostname= (the Custom Domain pre-check) is from Cloudflare's API reference.
//   - OneUptime (see ONEUPTIME below): monitorType "Incoming Request", the criteria checkOn and
//     filterType strings, the monitor's incomingRequestSecretKey and the /heartbeat/<key> URL, and the
//     telemetry-ingestion-key model with its secretKey.

import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ApiClient, FetchFn } from "../core/http.js";
import { loadInfraDir } from "../core/loader.js";
import type { AccountConfig } from "../core/model.js";
import { MissingSecretError, Secrets } from "../core/secrets.js";
import { listAll, oneUptimeClient, PATHS, readStatus, rowId, STATUS_SELECT, unwrap, type MonitorStatusRef } from "../oneuptime/api.js";
import { monitoringWorkerOrigin } from "./resolve.js";
import { createStateBranch, openStateBranch, StateBranchError, versionJournal, type StateBranch } from "./state-branch.js";
import { encodeWorkerBindings, isWorkerBindingName, WORKER_FIXED_SECRETS, WORKER_RESERVED_BINDINGS } from "./worker-bindings.js";
import { workerConfigJson } from "./worker-config.js";
import { trust } from "./worker-contract.js";
import { createWorkerUploader, workerManifestCommitment, type WorkerUploaderDeps, type WorkerVersionManifest } from "./worker-uploader.js";

export const WORKER_SCRIPT = "monitoring-worker";
export const HEARTBEAT_MONITOR = "monitoring-worker heartbeat";
export const INGESTION_KEY = "monitoring-agents";
export const BOOTSTRAP_FILE = "worker/bootstrap.json";
export const INFISICAL_FOLDER = "/monitoring";
export const GITHUB_ENVIRONMENT = "production";
/** Created by a person in the Cloudflare dashboard and pasted into Infisical; this command never creates Cloudflare tokens. */
export const REQUIRED_IN_INFISICAL = ["MONITORING_WORKER_TOKEN", "ANALYTICS_TOKEN"] as const;
/** Kept in Infisical only: the Worker holds them, apply never needs them. */
const INFISICAL_ONLY = ["WORKER_HEARTBEAT_URL", "WORKER_HEARTBEAT_ORIGIN", "WORKER_HEARTBEAT_SECRET"] as const;
/** Generated here and needed by apply: Infisical (source of record) and the GitHub production environment. */
const APPLY_SECRETS = ["MONITORING_CREDENTIAL_KEY", "MONITORING_OPERATOR_TOKEN", "MONITORING_OPERATOR_READ_TOKEN", "MONITORING_OTLP_TOKEN"] as const;
export const INFISICAL_WRITES: readonly string[] = [...APPLY_SECRETS, ...INFISICAL_ONLY];
export const GITHUB_WRITES: readonly string[] = [...APPLY_SECRETS];

// As monitoring-worker/wrangler.jsonc (a test keeps them equal). The uploader checks the date and tag.
export const WORKER_SETTINGS = {
  compatibilityDate: "2026-12-18",
  migration: { tag: "v1", newSqliteClasses: ["Coordinator"] },
  crons: ["* * * * *"],
  observability: {
    enabled: true,
    redact_query_string: true,
    logs: { enabled: true, invocation_logs: false, head_sampling_rate: 0.1 },
    traces: { enabled: true, head_sampling_rate: 0.01 },
  },
} as const;

/** The uploader's own rule for a Cloudflare API token (worker-uploader.ts). */
const CLOUDFLARE_TOKEN = /^[A-Za-z0-9._~-]{16,512}$/;
/** Stands in for OneUptime's monitor key when the heartbeat URL's shape is checked before anything exists. */
const PLACEHOLDER_KEY = "abcdefgh-ijkl-4mno-8pqr-stuvwxyz0123";
const ID = /^[a-f0-9]{32}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA = /^[a-f0-9]{40}$/;
const REQUEST_MS = 20_000, UPLOAD_MS = 120_000;
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

export class BootstrapError extends Error {
  constructor(message: string) {
    super(`monitoring-bootstrap: ${message}`);
    this.name = "BootstrapError";
  }
}

export interface BootstrapDeps {
  /** account.yaml of the infra checkout given on the command line. */
  account: AccountConfig;
  /** Every read and check, no write. */
  dryRun?: boolean;
  /** The operator's own Cloudflare credential (CLOUDFLARE_API_TOKEN), never logged. */
  cloudflare: { apiToken: string; fetch: FetchFn };
  /** account.oneuptime's API through Cloudflare Access (oneUptimeClient: ONEUPTIME_API_KEY, ONEUP_ACCESS_*). */
  oneuptime: ApiClient;
  /** Infisical, infra project, prod environment. get answers undefined for a missing secret. */
  infisical: {
    get(path: string, name: string): Promise<string | undefined>;
    set(set: { path: string; name: string; value: string }): Promise<void>;
  };
  /** One secret of the GitHub production environment of infra-actions, value on stdin. */
  github(set: { name: string; value: string; environment: "production" }): Promise<void>;
  /** The monitoring-state branch of account.github.infra_repo. */
  state: {
    /** undefined when the branch does not exist yet. */
    open(): Promise<StateBranch | undefined>;
    /** Creates it (orphan commit with a README) when absent, then opens it writable. */
    create(): Promise<StateBranch>;
  };
  /** The exact Worker bundle to upload and its validator, as the uploader takes them. */
  bundle: WorkerUploaderDeps["bundle"];
  preflight(bindings: Record<string, string>): boolean;
  random(bytes: number): Uint8Array;
  log(line: string): void;
}

export interface BootstrapResult {
  versionId: string;
  namespaceId: string;
  operatorDigests: { read: string; write: string };
}

/** worker/bootstrap.json in Monitoring state. No secret: IDs and digests only. */
export interface BootstrapRecord extends BootstrapResult {
  v: 1;
  scriptName: string;
}

/** Runs one step; anything it throws leaves as a BootstrapError naming the step only. */
async function step<T>(what: string, fn: () => Promise<T> | T): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof BootstrapError) throw e;
    throw new BootstrapError(`${what} failed`);
  }
}

function generated(random: (bytes: number) => Uint8Array): string {
  const bytes = random(32);
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) throw new BootstrapError("the random source did not give 32 bytes");
  return Buffer.from(bytes).toString("base64url");
}

// ---------- Cloudflare ----------

interface CfAnswer { status: number; ok: boolean; result: unknown; codes: number[] }

function cloudflareApi(accountId: string, c: BootstrapDeps["cloudflare"]) {
  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}`;
  return async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<CfAnswer> => {
    const headers: Record<string, string> = { authorization: `Bearer ${c.apiToken}`, accept: "application/json", ...extra };
    let payload: FormData | string | undefined;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const response = await c.fetch(base + path, {
      method, headers, ...(payload === undefined ? {} : { body: payload }), redirect: "manual",
      signal: AbortSignal.timeout(body instanceof FormData ? UPLOAD_MS : REQUEST_MS),
    });
    let envelope: unknown;
    try {
      envelope = JSON.parse(await response.text());
    } catch {
      envelope = undefined;
    }
    const errors = object(envelope) && Array.isArray(envelope.errors) ? envelope.errors : [];
    return {
      status: response.status,
      ok: response.ok && !response.redirected && object(envelope) && envelope.success === true,
      result: object(envelope) ? envelope.result : undefined,
      codes: errors.map((e: unknown) => (object(e) && typeof e.code === "number" ? e.code : 0)),
    };
  };
}

function okResult(a: CfAnswer): unknown {
  if (!a.ok) throw new Error("Cloudflare refused the request");
  return a.result;
}

/** The single version serving 100% of the script's latest deployment. */
function servingVersion(result: unknown): string {
  const deployments = object(result) ? result.deployments : undefined;
  const latest: unknown = Array.isArray(deployments) ? deployments[0] : undefined;
  const versions = object(latest) ? latest.versions : undefined;
  const only: unknown = Array.isArray(versions) && versions.length === 1 ? versions[0] : undefined;
  if (!object(only) || only.percentage !== 100 || typeof only.version_id !== "string" || !UUID.test(only.version_id)) {
    throw new Error("no single serving version");
  }
  return only.version_id;
}

/** The Coordinator namespace the upload's migration created for this script. */
function coordinatorNamespace(result: unknown): string {
  const rows = Array.isArray(result) ? result.filter((n: unknown) => object(n) && n.script === WORKER_SCRIPT && n.class === "Coordinator") : [];
  const id: unknown = rows.length === 1 && object(rows[0]) ? rows[0].id : undefined;
  if (typeof id !== "string" || !ID.test(id)) throw new Error("no single Coordinator namespace");
  return id;
}

/** Longest reviewed zone that the hostname lies in, on a label boundary. */
function zoneOf(account: AccountConfig, hostname: string): string | undefined {
  return account.cloudflare.zones
    .map((z) => z.toLowerCase())
    .filter((z) => hostname === z || hostname.endsWith(`.${z}`))
    .sort((a, b) => b.length - a.length)[0];
}

// ---------- OneUptime (request shapes unverified against the live API) ----------

export const ONEUPTIME = {
  monitorType: "Incoming Request",
  /** Read back after the create; the monitor's heartbeat URL is <oneuptime url>/heartbeat/<key>. */
  secretKeyField: "incomingRequestSecretKey",
  heartbeatPath: "/heartbeat/",
  header: { checkOn: "Request Header Value", filterType: "Contains" },
  received: { checkOn: "Incoming Request", filterType: "Recieved In Minutes", minutes: 2 },
  silent: { checkOn: "Incoming Request", filterType: "Not Recieved In Minutes", minutes: 3 },
  ingestionKeyList: "/telemetry-ingestion-key/get-list",
  ingestionKeyCreate: "/telemetry-ingestion-key",
  ingestionKeySecretField: "secretKey",
} as const;

const text = (v: unknown): string | undefined => {
  const u = unwrap(v);
  return typeof u === "string" ? u : undefined;
};

function statusIds(rows: Record<string, unknown>[]): { operational: string; offline: string } {
  const statuses = rows.map(readStatus).filter((s): s is MonitorStatusRef => !!s);
  const byPriority = (a: MonitorStatusRef, b: MonitorStatusRef) => a.priority - b.priority || a.id.localeCompare(b.id);
  const operational = statuses.filter((s) => s.operational).sort(byPriority)[0];
  const offline = statuses.filter((s) => s.offline).sort(byPriority)[0];
  if (!operational || !offline) throw new BootstrapError("OneUptime has no monitor status marked operational and one marked offline");
  return { operational: operational.id, offline: offline.id };
}

/**
 * The heartbeat monitor: up only while authenticated heartbeats arrive, offline when they stop or
 * when a request lacks the secret header (the default status). It opens no incident and no alert,
 * pages no on-call policy and has no owners: nothing notifies anyone during shadow.
 */
export function heartbeatMonitorData(headerSecret: string, ids: { operational: string; offline: string }): Record<string, unknown> {
  const criterion = (name: string, description: string, filterCondition: "All" | "Any", filters: unknown[], statusId: string) => ({
    _type: "MonitorCriteriaInstance",
    value: {
      id: randomUUID(), name, description, filterCondition, filters,
      changeMonitorStatus: true, monitorStatusId: statusId,
      createIncidents: false, incidents: [], createAlerts: false, alerts: [],
    },
  });
  const { header, received, silent } = ONEUPTIME;
  return {
    name: HEARTBEAT_MONITOR,
    description: "Pipeline heartbeat of the monitoring Worker. Created by monitoring-bootstrap; no paging during shadow.",
    monitorType: ONEUPTIME.monitorType,
    monitorSteps: {
      _type: "MonitorSteps",
      value: {
        monitorStepsInstanceArray: [{
          _type: "MonitorStep",
          value: {
            id: randomUUID(),
            monitorCriteria: {
              _type: "MonitorCriteria",
              value: {
                monitorCriteriaInstanceArray: [
                  criterion("monitoring-bootstrap: authenticated heartbeat", "Up: a heartbeat carrying the Worker's secret header arrived recently.", "All", [
                    { checkOn: header.checkOn, filterType: header.filterType, value: headerSecret },
                    { checkOn: received.checkOn, filterType: received.filterType, value: received.minutes },
                  ], ids.operational),
                  criterion("monitoring-bootstrap: heartbeat stopped", `Down: no heartbeat for ${silent.minutes} minutes.`, "Any", [
                    { checkOn: silent.checkOn, filterType: silent.filterType, value: silent.minutes },
                  ], ids.offline),
                ],
              },
            },
          },
        }],
        defaultMonitorStatusId: ids.offline,
      },
    },
  };
}

async function namedRows(client: ApiClient, list: string, name: string): Promise<number> {
  const rows = await listAll(client, list, { _id: true, name: true }, { name });
  // Filtered again: a server that ignored the query must not hide or invent a match.
  return rows.filter((r) => text(r["name"]) === name).length;
}

/** One field of one row, read back by id after a create. */
async function readBack(client: ApiClient, list: string, id: string, field: string): Promise<string> {
  const rows = (await listAll(client, list, { _id: true, [field]: true }, { _id: id })).filter((r) => rowId(r) === id);
  const value = rows.length === 1 ? text(rows[0]![field]) : undefined;
  if (!value) throw new Error("no value read back");
  return value;
}

// ---------- heartbeat values: the Worker's own rules (monitoring-worker/src/index.ts pingHeartbeat) ----------

const CREDENTIAL = /^[A-Za-z0-9_-]{32,256}$/;
const credential = (v: string) => CREDENTIAL.test(v) && new Set(v.toLowerCase()).size >= 8;

/** Why the Worker would refuse to ping with these values, or undefined when it would ping. */
export function heartbeatProblem(url: string, origin: string, secret: string, others: readonly string[]): string | undefined {
  if (!credential(secret)) return "the heartbeat secret is not a strong header value";
  if (!url.startsWith("https://") || url.length > 2048 || /[^\x21-\x7e]|[%@?#\\]/.test(url)) return "the heartbeat URL is not a plain HTTPS URL";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "the heartbeat URL does not parse";
  }
  if (parsed.port || parsed.origin !== origin) return "the heartbeat URL has a port or another origin";
  const start = url.indexOf("/", "https://".length);
  if (start <= "https://".length) return "the heartbeat URL has no path";
  const path = url.slice(start);
  if (parsed.pathname !== path || !/^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]+$/.test(path)) return "the heartbeat URL path is not plain";
  const pathSecret = path.slice(path.lastIndexOf("/") + 1);
  if (!credential(pathSecret)) return "the heartbeat URL does not end in a strong key";
  if (parsed.href.toLowerCase().includes(secret.toLowerCase()) || secret.toLowerCase().includes(pathSecret.toLowerCase())) {
    return "the heartbeat secret and URL key overlap";
  }
  for (const other of others) {
    if (other === secret || other === pathSecret || other === sha256(secret) || other === sha256(pathSecret)) return "a heartbeat credential repeats another binding";
  }
  return undefined;
}

// ---------- the command ----------

export async function runBootstrap(o: BootstrapDeps): Promise<BootstrapResult | { dryRun: true }> {
  const { account, bundle } = o;
  const origin = monitoringWorkerOrigin(account);
  if (!origin) throw new BootstrapError("account.yaml has no monitoring.worker.hostname");
  const hostname = origin.slice("https://".length);
  const zone = zoneOf(account, hostname);
  if (!zone) throw new BootstrapError("monitoring.worker.hostname is in none of cloudflare.zones");
  const accountId = account.cloudflare.account_id;
  if (!ID.test(accountId)) throw new BootstrapError("cloudflare.account_id is not a Cloudflare account ID");
  const oneUptimeUrl = account.oneuptime?.url.replace(/\/+$/, "");
  if (!oneUptimeUrl) throw new BootstrapError("account.yaml has no oneuptime section");
  if (!CLOUDFLARE_TOKEN.test(o.cloudflare.apiToken)) throw new BootstrapError("CLOUDFLARE_API_TOKEN is not a Cloudflare API token");
  if (!SHA.test(bundle.source) || typeof bundle.module !== "string" || !bundle.module || sha256(bundle.module) !== bundle.sha256) {
    throw new BootstrapError("the Worker bundle does not match its source commit and digest");
  }
  const cf = cloudflareApi(accountId, o.cloudflare);
  const script = `/workers/scripts/${WORKER_SCRIPT}`;

  // 1. Refuse when anything this command creates already exists.
  const service = await step("checking for the Worker", () => cf("GET", `/workers/services/${WORKER_SCRIPT}`));
  if (service.ok) throw new BootstrapError("the monitoring Worker already exists; apply only uploads new versions of it");
  if (service.status !== 404 || !service.codes.some((c) => c === 10007 || c === 10090)) {
    throw new BootstrapError("could not tell whether the monitoring Worker exists");
  }
  const domains = await step("checking the Custom Domain", async () => okResult(await cf("GET", `/workers/domains?hostname=${encodeURIComponent(hostname)}`)));
  if (!Array.isArray(domains)) throw new BootstrapError("could not tell whether the Custom Domain exists");
  if (domains.some((d: unknown) => object(d) && d.hostname === hostname)) throw new BootstrapError("monitoring.worker.hostname is already a Custom Domain");

  const existing = await step("opening Monitoring state", () => o.state.open());
  if (existing && (await step("reading Monitoring state", () => existing.read(BOOTSTRAP_FILE))) !== undefined) {
    throw new BootstrapError(`${BOOTSTRAP_FILE} already exists in Monitoring state`);
  }

  const provided: Record<string, string> = {};
  for (const name of REQUIRED_IN_INFISICAL) {
    const value = await step(`reading ${name} from Infisical`, () => o.infisical.get(INFISICAL_FOLDER, name));
    if (value) provided[name] = value;
  }
  const missing = REQUIRED_IN_INFISICAL.filter((name) => !provided[name]);
  if (missing.length) throw new BootstrapError(`missing in Infisical ${INFISICAL_FOLDER}: ${missing.join(", ")}`);
  // Both are used as Cloudflare bearer tokens (MONITORING_WORKER_TOKEN by apply's uploader); stray CLI output is not one.
  const malformed = REQUIRED_IN_INFISICAL.filter((name) => !CLOUDFLARE_TOKEN.test(provided[name]!));
  if (malformed.length) throw new BootstrapError(`not a Cloudflare API token in Infisical ${INFISICAL_FOLDER}: ${malformed.join(", ")}`);
  const analyticsToken = provided["ANALYTICS_TOKEN"]!;

  if (await step("listing OneUptime monitors", () => namedRows(o.oneuptime, PATHS.monitorList, HEARTBEAT_MONITOR))) {
    throw new BootstrapError(`a OneUptime monitor named "${HEARTBEAT_MONITOR}" already exists`);
  }
  if (await step("listing OneUptime ingestion keys", () => namedRows(o.oneuptime, ONEUPTIME.ingestionKeyList, INGESTION_KEY))) {
    throw new BootstrapError(`a OneUptime ingestion key named "${INGESTION_KEY}" already exists`);
  }
  const statuses = statusIds(await step("listing OneUptime monitor statuses", () => listAll(o.oneuptime, PATHS.monitorStatusList, STATUS_SELECT)));

  // 2. Generate, and check the version's own bindings before anything is created.
  const credentialKey = generated(o.random);
  const writeToken = generated(o.random);
  const readToken = generated(o.random);
  const heartbeatSecret = generated(o.random);
  if (new Set([credentialKey, writeToken, readToken, heartbeatSecret, analyticsToken]).size !== 5) throw new BootstrapError("generated values repeat");
  if (!credential(heartbeatSecret)) throw new BootstrapError("the generated heartbeat secret is too uniform; run again");
  // The URL's shape depends only on oneuptime.url; check it now with a stand-in key, and the real one once it exists.
  const urlShape = heartbeatProblem(`${oneUptimeUrl}${ONEUPTIME.heartbeatPath}${PLACEHOLDER_KEY}`, new URL(oneUptimeUrl).origin, heartbeatSecret, []);
  if (urlShape) throw new BootstrapError(`oneuptime.url cannot carry the heartbeat: ${urlShape}`);
  const operatorDigests = { read: sha256(readToken), write: sha256(writeToken) };
  const draft: Omit<WorkerVersionManifest, "versionId"> = {
    source: bundle.source, moduleSha256: bundle.sha256, config: workerConfigJson({ v: 1, services: [], tombstones: [] }), verifiers: [],
  };
  const payload = encodeWorkerBindings(draft.config, JSON.stringify(draft.verifiers), WORKER_RESERVED_BINDINGS);
  await step("checking the version's bindings", () => {
    const env = { ...payload, OPERATOR_READ_SHA256: operatorDigests.read, OPERATOR_WRITE_SHA256: operatorDigests.write };
    trust(env);
    if (o.preflight(env) !== true) throw new Error("preflight refused");
  });

  if (o.dryRun) {
    o.log("monitoring-bootstrap: dry run: every check passed; nothing was created or written");
    o.log(`monitoring-bootstrap: would create: ${existing ? "" : "the Monitoring state branch, "}OneUptime monitor "${HEARTBEAT_MONITOR}" (no paging), ` +
      `ingestion key "${INGESTION_KEY}", Worker ${WORKER_SCRIPT} version 1 with its cron and Custom Domain`);
    o.log(`monitoring-bootstrap: would write to Infisical ${INFISICAL_FOLDER}: ${INFISICAL_WRITES.join(", ")}`);
    o.log(`monitoring-bootstrap: would write to the GitHub ${GITHUB_ENVIRONMENT} environment: ${GITHUB_WRITES.join(", ")}`);
    return { dryRun: true };
  }

  // Monitoring state must be writable before anything outside it is created.
  const state = existing ?? await step("creating the Monitoring state branch", () => o.state.create());
  if (!state.writable) throw new BootstrapError("Monitoring state was opened read-only");

  // 3. OneUptime: the heartbeat monitor (no on-call policy, no notification rule) and the ingestion key.
  const monitorId = await step("creating the OneUptime heartbeat monitor", async () => {
    const created = await o.oneuptime.request<Record<string, unknown>>("POST", PATHS.monitorCreate, { body: { data: heartbeatMonitorData(heartbeatSecret, statuses) } });
    const id = object(created) ? rowId(created) : undefined;
    if (!id) throw new Error("no monitor id");
    return id;
  });
  const heartbeatKey = await step("reading the heartbeat monitor's URL key", () => readBack(o.oneuptime, PATHS.monitorList, monitorId, ONEUPTIME.secretKeyField));
  const heartbeatUrl = `${oneUptimeUrl}${ONEUPTIME.heartbeatPath}${heartbeatKey}`;
  const heartbeatOrigin = await step("reading the heartbeat origin", () => new URL(heartbeatUrl).origin);
  const problem = heartbeatProblem(heartbeatUrl, heartbeatOrigin, heartbeatSecret, [analyticsToken, operatorDigests.read, operatorDigests.write]);
  if (problem) throw new BootstrapError(`${problem}; delete the "${HEARTBEAT_MONITOR}" monitor before running again`);

  const keyId = await step("creating the OneUptime ingestion key", async () => {
    const created = await o.oneuptime.request<Record<string, unknown>>("POST", ONEUPTIME.ingestionKeyCreate, {
      body: { data: { name: INGESTION_KEY, description: "Telemetry of every monitoring agent. Created by monitoring-bootstrap." } },
    });
    const id = object(created) ? rowId(created) : undefined;
    if (!id) throw new Error("no key id");
    return id;
  });
  const otlpToken = await step("reading the ingestion key", () => readBack(o.oneuptime, ONEUPTIME.ingestionKeyList, keyId, ONEUPTIME.ingestionKeySecretField));

  // 4. Cloudflare: version 1 with the six fixed secrets, private, with its cron and Custom Domain.
  const secrets: Record<(typeof WORKER_FIXED_SECRETS)[number], string> = {
    OPERATOR_READ_SHA256: operatorDigests.read, OPERATOR_WRITE_SHA256: operatorDigests.write, ANALYTICS_TOKEN: analyticsToken,
    WORKER_HEARTBEAT_URL: heartbeatUrl, WORKER_HEARTBEAT_ORIGIN: heartbeatOrigin, WORKER_HEARTBEAT_SECRET: heartbeatSecret,
  };
  const metadata = {
    main_module: "worker.mjs",
    compatibility_date: WORKER_SETTINGS.compatibilityDate,
    compatibility_flags: [],
    annotations: { "workers/message": workerManifestCommitment(draft) },
    migrations: { new_tag: WORKER_SETTINGS.migration.tag, steps: [{ new_sqlite_classes: [...WORKER_SETTINGS.migration.newSqliteClasses] }] },
    observability: WORKER_SETTINGS.observability,
    bindings: [
      { name: "COORDINATORS", type: "durable_object_namespace", class_name: "Coordinator" },
      ...WORKER_FIXED_SECRETS.map((name) => ({ name, type: "secret_text", text: secrets[name] })),
      ...Object.entries(payload).map(([name, value]) => ({ name, text: value,
        type: isWorkerBindingName("MONITORING_VERIFIERS", name) ? "secret_text" : "plain_text" })),
    ],
  };
  await step("uploading the Worker", async () => {
    const form = new FormData();
    form.set("metadata", JSON.stringify(metadata));
    form.set("worker.mjs", new Blob([bundle.module], { type: "application/javascript+module" }), "worker.mjs");
    okResult(await cf("PUT", script, form));
  });
  await step("turning off workers.dev and preview URLs", async () =>
    okResult(await cf("POST", `${script}/subdomain`, { enabled: false, previews_enabled: false }, { "Cloudflare-Workers-Script-Api-Date": "2025-08-01" })));
  await step("setting the Worker's cron", async () => okResult(await cf("PUT", `${script}/schedules`, WORKER_SETTINGS.crons.map((cron) => ({ cron })))));
  await step("attaching the Custom Domain", async () => okResult(await cf("PUT", `${script}/domains/records`, {
    override_scope: true, override_existing_origin: false, override_existing_dns_record: false, origins: [{ hostname, zone_name: zone }],
  })));
  const versionId = await step("reading the Worker's deployment", async () => servingVersion(okResult(await cf("GET", `${script}/deployments`))));
  const namespaceId = await step("reading the Coordinator namespace", async () =>
    coordinatorNamespace(okResult(await cf("GET", "/workers/durable_objects/namespaces?per_page=1000"))));

  // 5. The uploader's own inspection of the serving version, against the manifest not yet recorded.
  const manifest: WorkerVersionManifest = { ...draft, versionId };
  await step("inspecting the deployed version", async () => {
    const uploader = createWorkerUploader({
      mode: "apply", accountId, namespaceId, apiToken: o.cloudflare.apiToken, fetch: o.cloudflare.fetch, operatorDigests, bundle,
      journal: {
        read: async (id) => (id === versionId ? structuredClone(manifest) : undefined),
        record: async () => { throw new Error("the bootstrap records state itself"); },
      },
      preflight: o.preflight,
    });
    const serving = await uploader.serving();
    if (serving?.versionId !== versionId || serving.source !== bundle.source || serving.verifiers.length !== 0 ||
        workerConfigJson(serving.config) !== draft.config) throw new Error("the serving version is not the uploaded one");
  });

  // 6. Every generated value to Infisical (source of record) and what apply needs to GitHub.
  const values: Record<string, string> = {
    MONITORING_CREDENTIAL_KEY: credentialKey, MONITORING_OPERATOR_TOKEN: writeToken, MONITORING_OPERATOR_READ_TOKEN: readToken,
    MONITORING_OTLP_TOKEN: otlpToken, WORKER_HEARTBEAT_URL: heartbeatUrl, WORKER_HEARTBEAT_ORIGIN: heartbeatOrigin,
    WORKER_HEARTBEAT_SECRET: heartbeatSecret,
  };
  for (const name of INFISICAL_WRITES) {
    await step(`writing ${name} to Infisical`, () => o.infisical.set({ path: INFISICAL_FOLDER, name, value: values[name]! }));
  }
  for (const name of GITHUB_WRITES) {
    await step(`writing ${name} to GitHub`, () => o.github({ name, value: values[name]!, environment: GITHUB_ENVIRONMENT }));
  }

  // 7. Monitoring state: the version manifest, then worker/bootstrap.json, which marks the bootstrap done.
  await step("recording the Worker version", () => versionJournal(state).record(manifest));
  const record: BootstrapRecord = { v: 1, scriptName: WORKER_SCRIPT, namespaceId, operatorDigests, versionId };
  await step(`recording ${BOOTSTRAP_FILE}`, () => state.transaction(async (tx) => {
    if ((await tx.get(BOOTSTRAP_FILE)) !== undefined) throw new StateBranchError("conflict", "written by another run");
    await tx.put(BOOTSTRAP_FILE, record);
  }));

  // 8. IDs, digests and secret names only.
  o.log(`monitoring-bootstrap: Worker version ${versionId}`);
  o.log(`monitoring-bootstrap: Durable Object namespace ${namespaceId}`);
  o.log(`monitoring-bootstrap: operator read digest ${operatorDigests.read}`);
  o.log(`monitoring-bootstrap: operator write digest ${operatorDigests.write}`);
  o.log(`monitoring-bootstrap: secrets written to Infisical ${INFISICAL_FOLDER}: ${INFISICAL_WRITES.join(", ")}`);
  o.log(`monitoring-bootstrap: secrets written to the GitHub ${GITHUB_ENVIRONMENT} environment: ${GITHUB_WRITES.join(", ")}`);
  return { versionId, namespaceId, operatorDigests };
}

// ---------- the command line: real seams ----------

export const BOOTSTRAP_USAGE = "usage: infra monitoring-bootstrap <infra-checkout> [--dry-run]";
/** The repository whose production environment apply reads its secrets from. */
export const INFRA_ACTIONS_REPO = "Lascade-Co/infra-actions";
/** Runs a program without a shell. stdin gets `input` (or nothing); stdout is returned, stderr discarded. */
export type Exec = (cmd: string, args: readonly string[], input?: string) => Promise<{ code: number; stdout: string }>;

const SECRET_NAME = /^[A-Z][A-Z0-9_]*$/;
/** What a one-line .env value can carry unquoted. Anything else is refused, never escaped. */
const DOTENV_SAFE = /^[A-Za-z0-9._~:/+=-]+$/;
/** The Infisical CLI's answer for a name it does not have (`secrets get --plain`). Unverified against the CLI's source. */
const INFISICAL_NOT_FOUND = "*not found*";

export const spawnExec: Exec = (cmd, args, input) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, [...args], { stdio: ["pipe", "pipe", "ignore"] });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.on("error", () => reject(new BootstrapError(`could not run ${cmd}`)));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout }));
    child.stdin.on("error", () => undefined);
    child.stdin.end(input ?? "");
  });

/** Infisical, infra project, prod environment. A value travels only in a 0600 temp file, deleted in finally. */
export function infisicalCli(exec: Exec, env: Record<string, string | undefined>): BootstrapDeps["infisical"] {
  const project = env["INFISICAL_PROJECT_ID"];
  if (project !== undefined && !/^[A-Za-z0-9-]{1,64}$/.test(project)) throw new BootstrapError("INFISICAL_PROJECT_ID is not a project ID");
  // Without INFISICAL_PROJECT_ID the CLI uses the .infisical.json of the working directory.
  const common = ["--env=prod", "--silent", ...(project ? [`--projectId=${project}`] : [])];
  const checkName = (name: string) => {
    if (!SECRET_NAME.test(name)) throw new BootstrapError("not a secret name");
  };
  return {
    async get(path, name) {
      checkName(name);
      const r = await exec("infisical", ["secrets", "get", name, `--path=${path}`, "--plain", ...common]);
      if (r.code !== 0) throw new BootstrapError(`infisical could not read ${name}`);
      const value = r.stdout.replace(/\r?\n$/, "");
      return value === "" || value === INFISICAL_NOT_FOUND ? undefined : value;
    },
    async set({ path, name, value }) {
      checkName(name);
      if (!DOTENV_SAFE.test(value)) throw new BootstrapError(`the value of ${name} has characters a .env file cannot carry safely`);
      const dir = await mkdtemp(join(tmpdir(), "infra-bootstrap-"));
      try {
        const file = join(dir, "secret.env");
        await writeFile(file, `${name}=${value}\n`, { mode: 0o600, flag: "wx" });
        await chmod(file, 0o600);
        const r = await exec("infisical", ["secrets", "set", `--file=${file}`, `--path=${path}`, ...common]);
        if (r.code !== 0) throw new BootstrapError(`infisical could not write ${name}`);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

/** `gh secret set NAME --env production -R Lascade-Co/infra-actions`, the value on stdin. */
export function githubCli(exec: Exec): BootstrapDeps["github"] {
  return async ({ name, value, environment }) => {
    if (!SECRET_NAME.test(name)) throw new BootstrapError("not a secret name");
    const r = await exec("gh", ["secret", "set", name, "--env", environment, "-R", INFRA_ACTIONS_REPO], value);
    if (r.code !== 0) throw new BootstrapError(`gh could not write ${name}`);
  };
}

export interface BootstrapCliIO {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  env: Record<string, string | undefined>;
  fetch: FetchFn;
  exec?: Exec;
}

/** The bundle Task 5's `npm --prefix monitoring-worker run bundle` writes, at a clean commit of this repository. */
async function localBundle(exec: Exec): Promise<WorkerUploaderDeps["bundle"]> {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  let module: string;
  try {
    module = await readFile(join(root, "monitoring-worker", "dist", "worker.js"), "utf8");
  } catch {
    throw new BootstrapError("monitoring-worker/dist/worker.js is missing; run npm --prefix monitoring-worker run bundle");
  }
  const head = await exec("git", ["-C", root, "rev-parse", "HEAD"]);
  const dirty = await exec("git", ["-C", root, "status", "--porcelain", "--untracked-files=no"]);
  const source = head.stdout.trim();
  if (head.code !== 0 || !SHA.test(source)) throw new BootstrapError("could not read this checkout's commit");
  if (dirty.code !== 0 || dirty.stdout.trim() !== "") throw new BootstrapError("this checkout has uncommitted changes; bootstrap from a clean commit");
  return { source, module, sha256: sha256(module), bindingFormat: "chunks-v1" };
}

/** Returns the exit code: 0 done, 1 refused or failed, 2 usage. */
export async function runBootstrapCli(argv: readonly string[], io: BootstrapCliIO): Promise<number> {
  const dryRun = argv.includes("--dry-run");
  const positional = argv.filter((a) => a !== "--dry-run");
  if (positional.length !== 1 || positional[0]!.startsWith("--")) {
    io.stderr(BOOTSTRAP_USAGE);
    return 2;
  }
  const exec = io.exec ?? spawnExec;
  try {
    const loaded = await loadInfraDir(positional[0]!);
    if (!loaded.config) throw new BootstrapError("the infra checkout does not load; run infra validate on it");
    const account = loaded.config.account;
    const apiToken = io.env["CLOUDFLARE_API_TOKEN"]?.trim();
    if (!apiToken) throw new BootstrapError("CLOUDFLARE_API_TOKEN is not set (the operator's own Cloudflare token)");
    if (!account.oneuptime) throw new BootstrapError("account.yaml has no oneuptime section");
    const secrets = new Secrets(io.env);
    const oneuptime = oneUptimeClient({ url: account.oneuptime.url, projectId: account.oneuptime.project_id, secrets, fetch: io.fetch, allowWrites: !dryRun });
    let ghToken = io.env["INFRA_GH_TOKEN"]?.trim();
    if (!ghToken) {
      const r = await exec("gh", ["auth", "token"]);
      ghToken = r.code === 0 ? r.stdout.trim() : "";
      if (!ghToken) throw new BootstrapError("set INFRA_GH_TOKEN or log in with gh auth login");
    }
    const token = ghToken;
    const repo = account.github.infra_repo;
    const open = (writable: boolean) => openStateBranch({ repo, token, fetch: io.fetch, writable });
    await runBootstrap({
      account, dryRun, oneuptime,
      cloudflare: { apiToken, fetch: io.fetch },
      infisical: infisicalCli(exec, io.env),
      github: githubCli(exec),
      state: {
        open: () => open(!dryRun).catch((e: unknown) => {
          if (e instanceof StateBranchError && e.code === "missing") return undefined;
          throw e;
        }),
        create: async () => {
          await createStateBranch({ repo, token, fetch: io.fetch });
          return open(true);
        },
      },
      bundle: await localBundle(exec),
      preflight: (bindings) => {
        try {
          return !!trust(bindings);
        } catch {
          return false;
        }
      },
      random: (bytes) => new Uint8Array(randomBytes(bytes)),
      log: io.stdout,
    });
    return 0;
  } catch (e) {
    // Only messages this tool wrote: they name steps and variables, never values.
    io.stderr(e instanceof BootstrapError || e instanceof MissingSecretError ? e.message : "monitoring-bootstrap: internal error");
    return 1;
  }
}
