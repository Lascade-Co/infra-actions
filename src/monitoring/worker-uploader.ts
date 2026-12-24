// Version transport for an existing, privately bootstrapped Worker. This module neither
// selects a deployment from checkout data nor creates namespaces, routes or credentials.
// It is not registered in apply: a separately authorized caller must supply every input.
import { createHash } from "node:crypto";
import type { FetchFn } from "../core/http.js";
import { canonicalJson } from "./canonical-json.js";
import {
  encodeWorkerBindings, isWorkerBindingName, WORKER_FIXED_SECRETS, WORKER_OPTIONAL_SECRETS, WORKER_PAGING_SECRETS, WORKER_RESERVED_BINDINGS,
} from "./worker-bindings.js";
import { trust, type WorkerConfigV1 } from "./worker-contract.js";
import { createPropagation, type Propagation } from "./worker-propagation.js";
import type { ServingWorker, WorkerUpload, WorkerUploader } from "./worker-deploy.js";

const WORKER = "monitoring-worker";
const COMPATIBILITY = "2026-12-18";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID = /^[a-f0-9]{32}$/;
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
// Secrets the deployment keeps across versions. Values are never read back.
const FIXED: readonly string[] = WORKER_FIXED_SECRETS;
const PAGING: readonly string[] = WORKER_PAGING_SECRETS;
const OPTIONAL: readonly string[] = WORKER_OPTIONAL_SECRETS;
const MAX_RESPONSE = 2 * 1024 * 1024;
const MAX_MODULE = 64 * 1024 * 1024;
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const matches = (x: unknown, re: RegExp): x is string => typeof x === "string" && re.test(x);

export interface WorkerVersionManifest extends WorkerUpload {
  versionId: string;
  moduleSha256: string;
}
export interface WorkerUploaderDeps {
  mode: "apply";
  accountId: string;
  namespaceId: string;
  apiToken: string;
  fetch: FetchFn;
  operatorDigests: { read: string; write: string };
  bundle: { source: string; module: string; sha256: string; bindingFormat: "legacy" | "chunks-v1" };
  /** Private immutable version journal, including the separately approved bootstrap. */
  journal: {
    read(id: string): Promise<WorkerVersionManifest | undefined>;
    record(manifest: WorkerVersionManifest): Promise<void>;
  };
  /** The exact trusted bundle's own deployment validator. */
  preflight(bindings: Record<string, string>): boolean;
  /** The Worker's OneUptime login, for live paging. Given, every upload sets all six values, so a changed one takes
   * effect with the next upload. Absent, a new version inherits whatever the serving one carries. */
  paging?: Readonly<Record<(typeof WORKER_PAGING_SECRETS)[number], string>>;
  /** The token the Worker sends its site metrics to OneUptime with. As `paging`: given, set anew; absent, inherited. */
  telemetryToken?: string;
  /** The run's window for answers from before a promotion, shared with the deployer. Default: its own, on real time. */
  propagation?: Propagation;
}

type Failure = "configuration" | "version" | "upload" | "upload-uncertain" | "journal" | "promotion";
const REQUEST_MS = 20_000, UPLOAD_MS = 120_000;
class UploaderError extends Error {}
const failure = (code: Failure) => new UploaderError(`Monitoring Worker uploader: ${code}`);
function check(ok: unknown): asserts ok {
  if (!ok) throw failure("version");
}

/** Only a commitment is visible in the version message. The version ID is assigned after
 * upload; its association with these exact bytes comes from the private journal. */
export function workerManifestCommitment(m: Omit<WorkerVersionManifest, "versionId">): string {
  return `monitoring-v1:${sha256(canonicalJson({ source: m.source, moduleSha256: m.moduleSha256,
    config: m.config, verifiers: m.verifiers }))}`;
}

/** A bounded, strict Cloudflare API envelope. No status text or error body leaves this function. */
async function resultOf(response: Response): Promise<Record<string, unknown>> {
  const body = response.body;
  if (!body || !response.ok || response.redirected || Number(response.headers.get("content-length") ?? 0) > MAX_RESPONSE) {
    await body?.cancel().catch(() => undefined);
    throw failure("version");
  }
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      check(bytes <= MAX_RESPONSE);
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const envelope: unknown = JSON.parse(text);
  check(object(envelope) && envelope.success === true && Array.isArray(envelope.errors) && envelope.errors.length === 0);
  const result = envelope.result;
  check(object(result));
  return result;
}

/** The single version receiving all traffic, or a refusal. */
function allocation(versions: unknown): string {
  check(Array.isArray(versions) && versions.length === 1);
  const v: unknown = versions[0];
  check(object(v));
  const id = v.version_id;
  check(v.percentage === 100 && matches(id, UUID));
  return id;
}

interface CheckedVersion { version: ServingWorker; inherited: string[]; commitment: string; moduleSha256: string }

/** An uploader that knows this run's own build. */
export interface BundledUploader extends WorkerUploader {
  /** Whether the serving version runs other code than this build. By content: another commit with the same module is not.
   * Read-only. Throws when the serving version can't be read or verified. */
  outdated(): Promise<boolean>;
}

export function createWorkerUploader(deps: WorkerUploaderDeps): BundledUploader {
  const { mode, accountId, namespaceId, apiToken, fetch, journal, preflight } = deps;
  const propagation = deps.propagation ?? createPropagation();
  const bundle = { ...deps.bundle }, operators = { ...deps.operatorDigests };
  const paging: Record<string, string> | undefined = deps.paging && { ...deps.paging };
  const optional: Record<string, string> = deps.telemetryToken === undefined ? {} : { TELEMETRY_OTLP_TOKEN: deps.telemetryToken };
  if (mode !== "apply" || !matches(accountId, ID) || !matches(namespaceId, ID) || !matches(apiToken, /^[A-Za-z0-9._~-]{16,512}$/) ||
      !matches(operators.read, DIGEST) || !matches(operators.write, DIGEST) || operators.read === operators.write ||
      typeof fetch !== "function" || typeof preflight !== "function" ||
      !matches(bundle.source, SHA) || typeof bundle.module !== "string" || !bundle.module ||
      Buffer.byteLength(bundle.module) > MAX_MODULE || sha256(bundle.module) !== bundle.sha256 ||
      (bundle.bindingFormat !== "legacy" && bundle.bindingFormat !== "chunks-v1") ||
      !Object.values(optional).every((v) => matches(v, /^[\x21-\x7e]{1,4096}$/)) ||
      (paging && (Object.keys(paging).length !== PAGING.length || !PAGING.every((name) => matches(paging[name], /^[\x21-\x7e]{1,4096}$/))))) throw failure("configuration");

  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers`;
  const script = `/scripts/${WORKER}`;
  // Each promotion is constrained by the verified serving predecessor and the version this
  // uploader staged. A manifest alone, or a version found on the platform, is not permission.
  let compatibleWith: string | undefined;
  let pair: { prior: CheckedVersion; next: string; commitment: string; secrets: number } | undefined;
  // Every promotion whose outcome was not confirmed is never sent again for this staged pair,
  // even after a later confirmed move. Only a new upload starts a new pair.
  const uncertain = new Set<string>();

  async function request(path: string, body?: FormData | string, timeoutMs = REQUEST_MS) {
    const headers: Record<string, string> = { authorization: `Bearer ${apiToken}`, accept: "application/json" };
    if (typeof body === "string") headers["content-type"] = "application/json";
    const response = await fetch(base + path, { method: body === undefined ? "GET" : "POST", headers,
      ...(body === undefined ? {} : { body }), redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    return resultOf(response);
  }
  /** Create a deployment: true when Cloudflare accepted it. The reply's fields are never evidence (the live API did not
   * repeat the request as documented): the caller proves the switch by reading the active version back. `force`: only the
   * way back to the version this run replaced, which Cloudflare otherwise refuses (10220) when a secret changed since. */
  async function deploy(body: string, force: boolean): Promise<boolean> {
    const response = await fetch(`${base}${script}/deployments${force ? "?force=true" : ""}`, { method: "POST",
      headers: { authorization: `Bearer ${apiToken}`, accept: "application/json", "content-type": "application/json" },
      body, redirect: "manual", signal: AbortSignal.timeout(REQUEST_MS) });
    await response.body?.cancel().catch(() => undefined);
    return response.ok && !response.redirected;
  }
  async function privateWorker() {
    // Public workers.dev and preview URLs would expose an unreviewed version.
    const w = await request(`/workers/${WORKER}`);
    const subdomain = w.subdomain;
    check((w.name === WORKER || (w.name === undefined && w.id === WORKER)) && object(subdomain) &&
      subdomain.enabled === false && subdomain.previews_enabled === false);
  }
  async function activeId() {
    const { deployments } = await request(`${script}/deployments`);
    check(Array.isArray(deployments));
    const latest: unknown = deployments[0];
    check(object(latest));
    return allocation(latest.versions);
  }
  function bindings(input: Omit<WorkerUpload, "source">, inherited: readonly string[], reserved: number) {
    check(inherited.length + 1 <= reserved);
    const values = encodeWorkerBindings(input.config, JSON.stringify(input.verifiers), reserved);
    const env = { ...values, OPERATOR_READ_SHA256: operators.read, OPERATOR_WRITE_SHA256: operators.write };
    const checked = trust(env);
    // Live delivery needs the private provider inputs carried by the serving version.
    check(!checked.deployments.some((d) => d.mode === "live") || PAGING.every((name) => inherited.includes(name)));
    check(preflight(env) === true);
    return values;
  }
  async function inspect(id: string): Promise<CheckedVersion> {
    check(matches(id, UUID));
    const manifest = structuredClone(await journal.read(id));
    check(manifest && manifest.versionId === id && matches(manifest.source, SHA) && matches(manifest.moduleSha256, DIGEST) &&
      typeof manifest.config === "string" && Array.isArray(manifest.verifiers));
    const commitment = workerManifestCommitment(manifest);
    const v = await request(`${script}/versions/${id}`);
    const annotations = v.annotations, resources = v.resources;
    check(v.id === id && object(annotations) && annotations["workers/message"] === commitment && object(resources));
    const runtime = resources.script_runtime, raw = resources.bindings;
    check(object(runtime) && runtime.migration_tag === "v1" && runtime.compatibility_date === COMPATIBILITY &&
      // Cloudflare leaves compatibility_flags out of a version that has none; any flag is refused.
      (runtime.compatibility_flags === undefined || (Array.isArray(runtime.compatibility_flags) && runtime.compatibility_flags.length === 0)) &&
      Array.isArray(raw));
    const seen = new Map<string, Record<string, unknown>>();
    for (const b of raw as unknown[]) {
      check(object(b) && typeof b.name === "string" && !seen.has(b.name));
      seen.set(b.name, b);
    }
    const coordinator = seen.get("COORDINATORS");
    check(coordinator?.type === "durable_object_namespace" && coordinator.class_name === "Coordinator" &&
      coordinator.namespace_id === namespaceId && (coordinator.script_name == null || coordinator.script_name === WORKER) &&
      coordinator.environment == null && coordinator.dispatch_namespace == null);
    const inherited = [...FIXED, ...(PAGING.some((name) => seen.has(name)) ? PAGING : []), ...OPTIONAL.filter((name) => seen.has(name))];
    // Secret values are never returned. Check exact names and types against the private
    // manifest; the coordinator's protected slot hashes prove the loaded verifiers later.
    for (const name of inherited) check(seen.get(name)?.type === "secret_text");
    // Reading a version counts only the secrets it carries, so one already serving stays readable.
    const values = bindings(manifest, inherited, inherited.length + 1);
    check(seen.size === 1 + inherited.length + Object.keys(values).length);
    for (const [name, value] of Object.entries(values)) {
      const b = seen.get(name);
      if (isWorkerBindingName("MONITORING_VERIFIERS", name)) check(b?.type === "secret_text");
      else check(b?.type === "plain_text" && b.text === value);
    }
    const config = JSON.parse(manifest.config) as WorkerConfigV1;
    return { version: { versionId: id, source: manifest.source, config, verifiers: manifest.verifiers }, inherited, commitment, moduleSha256: manifest.moduleSha256 };
  }
  async function current() {
    try {
      await privateWorker();
      const checked = await inspect(await activeId());
      check(await activeId() === checked.version.versionId);
      return checked;
    } catch {
      throw failure("version");
    }
  }
  const serving = async () => (await current()).version;
  const outdated = async () => (await current()).moduleSha256 !== bundle.sha256;
  async function compatible(source: string, servingVersionId: string) {
    compatibleWith = undefined;
    try {
      check(source === bundle.source && matches(servingVersionId, UUID));
      check((await serving()).versionId === servingVersionId);
      compatibleWith = servingVersionId;
      return true;
    } catch {
      return false;
    }
  }
  async function upload(input: WorkerUpload) {
    const expected = compatibleWith;
    compatibleWith = undefined;
    pair = undefined;
    uncertain.clear();
    let manifest: WorkerVersionManifest, prior: CheckedVersion, carried: string[];
    let sent = false;
    try {
      check(expected && input.source === bundle.source && typeof input.config === "string" && Array.isArray(input.verifiers));
      const draft = { source: bundle.source, moduleSha256: bundle.sha256, config: input.config, verifiers: structuredClone(input.verifiers) };
      await privateWorker();
      prior = await inspect(expected);
      // The deployer's preflight rule: reserve the namespace and every fixed and paging secret, even when the
      // serving version carries fewer, so both sides accept exactly the same new payloads.
      const given = { ...paging, ...optional };
      const kept = prior.inherited.filter((name) => !Object.hasOwn(given, name));
      carried = [...kept, ...Object.keys(given)];
      const values = bindings(draft, carried, WORKER_RESERVED_BINDINGS);
      // An older bundle that cannot decode chunks must never receive them.
      check(bundle.bindingFormat === "chunks-v1" || Object.keys(values).length === 2);
      const meta = {
        main_module: "worker.mjs", compatibility_date: COMPATIBILITY, compatibility_flags: [],
        annotations: { "workers/message": workerManifestCommitment(draft) },
        bindings: [
          { name: "COORDINATORS", type: "durable_object_namespace", class_name: "Coordinator" },
          // Name each retained secret. Unnamed old bindings (such as stale chunks) are dropped.
          ...kept.map((name) => ({ name, type: "inherit" })),
          ...[...PAGING, ...OPTIONAL].flatMap((name) => Object.hasOwn(given, name) ? [{ name, type: "secret_text", text: given[name as keyof typeof given]! }] : []),
          ...Object.entries(values).map(([name, text]) => ({ name, text,
            type: isWorkerBindingName("MONITORING_VERIFIERS", name) ? "secret_text" : "plain_text" })),
        ],
      };
      const form = new FormData();
      form.set("metadata", JSON.stringify(meta));
      form.set("worker.mjs", new Blob([bundle.module], { type: "application/javascript+module" }), "worker.mjs");
      check(await activeId() === expected);
      sent = true;
      const created = await request(`${script}/versions?bindings_inherit=strict`, form, UPLOAD_MS);
      const metadata = created.metadata;
      check(matches(created.id, UUID) && created.id !== expected && object(metadata) && metadata.has_preview === false);
      manifest = { ...draft, versionId: created.id };
    } catch {
      if (!sent) throw failure("upload");
      // The platform may have created a version without telling us. It has no journal entry, so
      // this uploader can never promote it; confirm traffic did not move and never retry.
      let unchanged = false;
      try { unchanged = await activeId() === expected; } catch { /* reported as uncertain */ }
      throw failure(unchanged ? "upload-uncertain" : "version");
    }
    // An unjournaled version is never promoted; there is no retry of the upload.
    try {
      await journal.record(structuredClone(manifest));
    } catch {
      throw failure("journal");
    }
    pair = { prior, next: manifest.versionId, commitment: workerManifestCommitment(manifest),
      secrets: carried.length };
    return manifest.versionId;
  }
  async function staged(id: string) {
    try {
      check(pair && id === pair.next && await activeId() === pair.prior.version.versionId);
      const checked = await inspect(id);
      check(checked.commitment === pair.commitment && checked.inherited.length === pair.secrets);
      return checked.version;
    } catch {
      throw failure("version");
    }
  }
  async function promote(id: string, expected: string) {
    try {
      const p = pair;
      check(p && !uncertain.has(id) && ((expected === p.prior.version.versionId && id === p.next) ||
        (expected === p.next && id === p.prior.version.versionId)));
      for (const v of [await inspect(expected), await inspect(id)]) {
        check(v.commitment === (v.version.versionId === p.next ? p.commitment : p.prior.commitment));
        check(v.inherited.length === (v.version.versionId === p.next ? p.secrets : p.prior.inherited.length));
      }
      await privateWorker();
      // No platform compare-and-swap exists. Serialized apply, a final allocation check and an
      // authoritative read-back bound the race. An ambiguous POST is never replayed.
      check(await activeId() === expected);
      let confirmed = false;
      uncertain.add(id);
      try {
        // Immediate: by default an active Durable Object keeps its old code for up to 300 s, and refuses the commands of
        // the version just promoted. The strategy belongs to this one deployment, so every one (a rollback too) sends it.
        const body = JSON.stringify({ strategy: "percentage", versions: [{ percentage: 100, version_id: id }],
          code_update_strategy: { mode: "immediate" } });
        propagation.open();
        confirmed = await deploy(body, id === p.prior.version.versionId);
      } catch { /* Still perform the read-back below. */ }
      // The list can lag the POST: the predecessor (or a failed read) is read again within the window, only when the
      // POST itself was confirmed. Any third version is a real disagreement.
      const actual = confirmed ? await propagation.settled(async () => {
        const active = await activeId();
        check(active !== expected);
        return active;
      }) : await activeId();
      check(confirmed && actual === id);
      uncertain.delete(id);
    } catch {
      throw failure("promotion");
    }
  }
  return { serving, outdated, compatible, upload, staged, promote };
}
