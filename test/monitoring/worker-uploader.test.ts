// The fake consumes real multipart bodies and models immutable versions with write-only secrets.
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { FetchFn } from "../../src/core/http.js";
import { decodeWorkerBinding } from "../../src/monitoring/worker-bindings.js";
import { createWorkerUploader, workerManifestCommitment, type WorkerUploaderDeps, type WorkerVersionManifest } from "../../src/monitoring/worker-uploader.js";

const auth = (await import(fileURLToPath(new URL("../../monitoring-worker/src/auth.ts", import.meta.url)))) as {
  trust(env: Record<string, string>): unknown;
};

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const accountId = "a".repeat(32), namespaceId = "b".repeat(32);
const old = "00000000-0000-4000-8000-000000000001", next = "00000000-0000-4000-8000-000000000002";
const source = "c".repeat(40), module = "export default { fetch() { return new Response() } };";
const apiToken = "synthetic-token-not-for-logs";
const operatorDigests = { read: hash("synthetic read"), write: hash("synthetic write") };
const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers`, scripts = `${base}/scripts/monitoring-worker`;
const fixedSecrets = ["OPERATOR_READ_SHA256", "OPERATOR_WRITE_SHA256", "ANALYTICS_TOKEN", "WORKER_HEARTBEAT_URL",
  "WORKER_HEARTBEAT_ORIGIN", "WORKER_HEARTBEAT_SECRET"];
const empty = '{"v":1,"services":[],"tombstones":[]}';
const bootstrap = { versionId: old, source: "d".repeat(40), moduleSha256: hash("old module"), config: empty, verifiers: [] };

function candidate(count = 1) {
  const service = "synthetic.example.org";
  const nodes = Array.from({ length: count }, (_, i) => ({
    node: i ? `node${i}.${"x".repeat(60)}.${"y".repeat(60)}.example.org` : service,
    version: "1.2.3", configHash: hash(`config ${i}`), workloads: [],
    settings: { checks: {}, diagnostics: {}, incident: { recovery_minutes: 30 } },
  }));
  return {
    source, config: JSON.stringify({ v: 1, services: [{ service, generation: 2, mode: "shadow", hosts: [], nodes }], tombstones: [] }),
    verifiers: nodes.map(({ node }) => ({ service, generation: 2, node, sha256: hash(node) })),
  };
}

interface Binding { name: string; type: string; text?: string; class_name?: string; namespace_id?: string; script_name?: string }
function observedBindings(bindings: Binding[]): Binding[] {
  return bindings.map((b) => {
    if (b.type === "inherit" || b.type === "secret_text") return { name: b.name, type: "secret_text" };
    if (b.type === "durable_object_namespace") return { ...b, namespace_id: namespaceId };
    return b;
  });
}
function version(id: string, bindings: Binding[], message: string) {
  return { id, annotations: { "workers/message": message }, resources: {
    script_runtime: { migration_tag: "v1", compatibility_date: "2026-12-18", compatibility_flags: [] as string[] },
    bindings: observedBindings(bindings),
  } };
}
const allocation = (id: string) => [{ percentage: 100, version_id: id }];

function harness() {
  const records = new Map<string, WorkerVersionManifest>([[old, bootstrap]]);
  const versions = new Map([[old, version(old, [
    { name: "COORDINATORS", type: "durable_object_namespace", class_name: "Coordinator" },
    { name: "MONITORING_CONFIG", type: "plain_text", text: empty }, { name: "MONITORING_VERIFIERS", type: "secret_text" },
    ...fixedSecrets.map((name) => ({ name, type: "secret_text" })),
  ], workerManifestCommitment(bootstrap))]]);
  let serving = allocation(old);
  const requests: string[] = [];
  const state = {
    previews: false, lostPromotion: false, ignorePromotion: false, journalFailure: false, redirect: false, lostUpload: false,
    upload: undefined as { bindings: Binding[]; main_module: string; annotations: { "workers/message": string } } | undefined,
    part: undefined as File | undefined,
    allocations: () => serving,
    setServing: (value: typeof serving) => { serving = value; },
  };
  const ok = (result: unknown) => Response.json({ success: true, errors: [], messages: [], result });
  const fetch: FetchFn = async (url, init) => {
    if (init?.redirect !== "manual" || !init.signal || new Headers(init.headers).get("authorization") !== `Bearer ${apiToken}`) throw Error("bad request");
    const req = `${init.method} ${url}`;
    requests.push(req);
    switch (req) {
      case `GET ${base}/workers/monitoring-worker`:
        return ok({ id: "monitoring-worker", subdomain: { enabled: false, previews_enabled: state.previews } });
      case `GET ${scripts}/deployments`:
        if (state.redirect) return new Response("private-error-data", { status: 302, headers: { location: "https://never.example.org/" } });
        return ok({ deployments: [{ versions: serving }, { versions: allocation(old) }] });
      case `GET ${scripts}/versions/${old}`:
      case `GET ${scripts}/versions/${next}`:
        return ok(versions.get(url.slice(-36)));
      case `POST ${scripts}/versions?bindings_inherit=strict`: {
        if (!(init.body instanceof FormData) || new Headers(init.headers).has("content-type")) throw Error("not multipart");
        const meta = JSON.parse(String(init.body.get("metadata"))) as NonNullable<typeof state.upload>;
        const part = init.body.get("worker.mjs");
        if (!part || typeof part === "string" || [...init.body.keys()].length !== 2) throw Error("not a single module");
        state.part = part;
        state.upload = meta;
        versions.set(next, version(next, meta.bindings, meta.annotations["workers/message"]));
        if (state.lostUpload) throw Error("private-error-data");
        return ok({ id: next, metadata: { has_preview: false } });
      }
      case `POST ${scripts}/deployments`: {
        if (new Headers(init.headers).get("content-type") !== "application/json") throw Error("not JSON");
        const payload = JSON.parse(String(init.body));
        if (!state.ignorePromotion) serving = payload.versions;
        if (state.lostPromotion) throw Error("private-error-data");
        return ok(payload);
      }
      default: throw Error("fake refused unexpected request");
    }
  };
  const deps: WorkerUploaderDeps = {
    mode: "apply", accountId, namespaceId, apiToken, fetch, operatorDigests,
    bundle: { source, module, sha256: hash(module), bindingFormat: "chunks-v1" },
    journal: {
      async read(id) { return structuredClone(records.get(id)); },
      async record(manifest) {
        if (state.journalFailure || records.has(manifest.versionId)) throw Error("private journal payload");
        records.set(manifest.versionId, structuredClone(manifest));
      },
    },
    preflight(env) {
      // The real Worker now decodes the exact chunk family itself; adding the base
      // fields alongside chunks would be an ambiguous (and rejected) deployment.
      auth.trust(env);
      return true;
    },
  };
  return { state, requests, records, versions, deps, writes: () => requests.filter((r) => r.startsWith("POST ")) };
}

async function ready(h: ReturnType<typeof harness>) {
  const uploader = createWorkerUploader(h.deps);
  expect(await uploader.compatible(source, old)).toBe(true);
  return uploader;
}

describe("approved Worker version transport", () => {
  it("versions a single pinned module, proves staged secret metadata and rolls back only traffic", async () => {
    const h = harness(), uploader = await ready(h), upload = candidate(32);
    expect(await uploader.serving()).toEqual({ versionId: old, source: bootstrap.source, config: JSON.parse(empty), verifiers: [] });
    expect(await uploader.upload(upload)).toBe(next);
    const meta = h.state.upload!;
    expect(Object.keys(meta).sort()).toEqual(["annotations", "bindings", "compatibility_date", "compatibility_flags", "main_module"]);
    expect(meta.main_module).toBe("worker.mjs");
    expect(h.state.part?.type).toBe("application/javascript+module");
    expect(await h.state.part?.text()).toBe(module);
    expect(meta.bindings.filter((b) => b.type === "inherit").map((b) => b.name).sort()).toEqual([...fixedSecrets].sort());
    const secrets = Object.fromEntries(meta.bindings.filter((b) => b.type === "secret_text").map((b) => [b.name, b.text]));
    expect(Object.keys(secrets).length).toBeGreaterThan(2);
    expect(JSON.parse(decodeWorkerBinding(secrets, "MONITORING_VERIFIERS"))).toEqual(upload.verifiers);
    expect(meta.bindings.filter((b) => b.type !== "secret_text").some((b) => b.text?.includes(upload.verifiers[0]!.sha256))).toBe(false);
    expect(h.state.allocations()).toEqual(allocation(old));
    expect(h.versions.get(next)?.resources.bindings.filter((b) => b.type === "secret_text").every((b) => b.text === undefined)).toBe(true);
    expect(await uploader.staged(next)).toEqual({ versionId: next, source, config: JSON.parse(upload.config), verifiers: upload.verifiers });
    await uploader.promote(next, old);
    expect(h.state.allocations()).toEqual(allocation(next));
    expect(await uploader.serving()).toMatchObject({ versionId: next, verifiers: upload.verifiers });
    await expect(uploader.staged(next)).rejects.toThrow("Monitoring Worker uploader");
    await uploader.promote(old, next);
    expect(h.state.allocations()).toEqual(allocation(old));
    expect(h.writes()).toEqual([`POST ${scripts}/versions?bindings_inherit=strict`, `POST ${scripts}/deployments`, `POST ${scripts}/deployments`]);
  });

  it.each(["wrong namespace", "migration", "split", "wrong source", "broken pin", "missing journal", "preview", "unknown binding", "redirect"])(
    "cannot stage with %s", async (problem) => {
      const h = harness(), existing = h.versions.get(old)!;
      const doBinding = existing.resources.bindings[0]!;
      if (problem === "wrong namespace") doBinding.namespace_id = "0".repeat(32);
      if (problem === "migration") existing.resources.script_runtime.migration_tag = "v2";
      if (problem === "split") h.state.setServing([{ version_id: old, percentage: 50 }, { version_id: next, percentage: 50 }]);
      if (problem === "broken pin") h.deps.bundle.sha256 = "0".repeat(64);
      if (problem === "missing journal") h.records.delete(old);
      if (problem === "preview") h.state.previews = true;
      if (problem === "unknown binding") existing.resources.bindings.push({ name: "PR_CHOSEN", type: "secret_text" });
      if (problem === "redirect") h.state.redirect = true;
      if (problem === "broken pin") expect(() => createWorkerUploader(h.deps)).toThrow("Monitoring Worker uploader");
      else {
        const uploader = createWorkerUploader(h.deps);
        expect(await uploader.compatible(problem === "wrong source" ? "e".repeat(40) : source, old)).toBe(false);
        await expect(uploader.upload(candidate())).rejects.toThrow("Monitoring Worker uploader");
      }
      expect(h.writes()).toEqual([]);
    },
  );

  it("rejects non-apply mode and path-shaped account IDs before fetch", () => {
    const h = harness();
    expect(() => createWorkerUploader({ ...h.deps, mode: "drift" as "apply" })).toThrow("Monitoring Worker uploader");
    expect(() => createWorkerUploader({ ...h.deps, accountId: "../elsewhere" })).toThrow("Monitoring Worker uploader");
    expect(h.requests).toEqual([]);
  });

  it("rejects oversized combined bindings and chunks for a legacy bundle before any write", async () => {
    const oversized = harness(), legacy = harness();
    legacy.deps.bundle.bindingFormat = "legacy";
    const a = await ready(oversized), b = await ready(legacy);
    await expect(a.upload({ ...candidate(), config: empty + " ".repeat(300_000) })).rejects.toThrow("Monitoring Worker uploader");
    await expect(b.upload(candidate(32))).rejects.toThrow("Monitoring Worker uploader");
    expect([...oversized.writes(), ...legacy.writes()]).toEqual([]);
  });

  it("checks Worker preflight and refuses a deployment with missing verifier coverage", async () => {
    const h = harness(), uploader = await ready(h);
    await expect(uploader.upload({ ...candidate(), verifiers: [] })).rejects.toThrow("Monitoring Worker uploader");
    expect(h.writes()).toEqual([]);
  });

  it.each(["secret type", "stale chunk", "duplicate", "wrong value", "annotation", "wrong journal", "missing journal"])(
    "cannot promote invalid staged evidence: %s", async (problem) => {
      const h = harness(), uploader = await ready(h);
      await uploader.upload(candidate());
      const v = h.versions.get(next)!;
      const secret = v.resources.bindings.find((b) => b.name === "MONITORING_VERIFIERS")!;
      if (problem === "secret type") secret.type = "plain_text";
      if (problem === "stale chunk") v.resources.bindings.push({ name: "MONITORING_VERIFIERS_02", type: "secret_text" });
      if (problem === "duplicate") v.resources.bindings.push(secret);
      if (problem === "wrong value") v.resources.bindings.find((b) => b.name === "MONITORING_CONFIG")!.text = empty;
      if (problem === "annotation") v.annotations["workers/message"] = "changed";
      if (problem === "wrong journal") h.records.get(next)!.verifiers[0]!.sha256 = hash("wrong private value");
      if (problem === "missing journal") h.records.delete(next);
      await expect(uploader.staged(next)).rejects.toThrow("Monitoring Worker uploader");
      await expect(uploader.promote(next, old)).rejects.toThrow("Monitoring Worker uploader");
      expect(h.writes()).toHaveLength(1);
      expect(h.state.allocations()).toEqual(allocation(old));
    },
  );

  it("does not retry or promote an inactive version whose journal write fails", async () => {
    const h = harness(), uploader = await ready(h);
    h.state.journalFailure = true;
    await expect(uploader.upload(candidate())).rejects.toThrow(/^Monitoring Worker uploader: journal$/);
    await expect(uploader.staged(next)).rejects.toThrow("Monitoring Worker uploader");
    expect(h.writes()).toHaveLength(1);
    expect(h.state.allocations()).toEqual(allocation(old));
  });

  it("requires both independent heartbeat bindings to survive staging", async () => {
    for (const field of ["WORKER_HEARTBEAT_ORIGIN", "WORKER_HEARTBEAT_SECRET"]) {
      const h = harness();
      const oldVersion = h.versions.get(old)!;
      oldVersion.resources.bindings = oldVersion.resources.bindings.filter(b => b.name !== field);
      expect(await createWorkerUploader(h.deps).compatible(source, old)).toBe(false);
      expect(h.writes()).toEqual([]);
    }
  });

  it("does not accept an arbitrary manifest as a request to promote an unreviewed version", async () => {
    const h = harness(), uploader = await ready(h);
    const other = { ...bootstrap, versionId: next };
    h.records.set(next, other);
    h.versions.set(next, { ...h.versions.get(old)!, id: next });
    await expect(uploader.promote(next, old)).rejects.toThrow("Monitoring Worker uploader");
    expect(h.writes()).toEqual([]);
  });

  it("rechecks preview exposure immediately before traffic changes", async () => {
    const h = harness(), uploader = await ready(h);
    await uploader.upload(candidate());
    h.state.previews = true;
    await expect(uploader.promote(next, old)).rejects.toThrow("Monitoring Worker uploader");
    expect(h.writes()).toHaveLength(1);
  });

  it("does not promote from a stale expected allocation", async () => {
    const h = harness(), uploader = await ready(h);
    await uploader.upload(candidate());
    h.state.setServing(allocation(next));
    await expect(uploader.promote(next, old)).rejects.toThrow("Monitoring Worker uploader");
    expect(h.writes()).toHaveLength(1);
  });

  it("reads back a lost upload response, never retries it and cannot promote the unjournaled version", async () => {
    const h = harness(), uploader = await ready(h);
    h.state.lostUpload = true;
    await expect(uploader.upload(candidate())).rejects.toThrow(/^Monitoring Worker uploader: upload-uncertain$/);
    const post = h.requests.indexOf(`POST ${scripts}/versions?bindings_inherit=strict`);
    expect(h.requests.slice(post + 1)).toContain(`GET ${scripts}/deployments`);
    expect(h.records.has(next)).toBe(false);
    await expect(uploader.staged(next)).rejects.toThrow("Monitoring Worker uploader");
    await expect(uploader.promote(next, old)).rejects.toThrow("Monitoring Worker uploader");
    expect(h.writes()).toHaveLength(1);
    expect(h.state.allocations()).toEqual(allocation(old));
  });

  it("never re-sends an uncertain promotion while traffic still looks unchanged", async () => {
    const h = harness(), uploader = await ready(h);
    await uploader.upload(candidate());
    h.state.ignorePromotion = true;
    await expect(uploader.promote(next, old)).rejects.toThrow(/^Monitoring Worker uploader: promotion$/);
    h.state.ignorePromotion = false;
    // The platform may still apply the first request later; this instance must not send it twice.
    await expect(uploader.promote(next, old)).rejects.toThrow(/^Monitoring Worker uploader: promotion$/);
    expect(h.writes()).toHaveLength(2);
    expect(h.state.allocations()).toEqual(allocation(old));
  });

  it("keeps every unconfirmed promotion latched, also after a lost restore", async () => {
    const h = harness(), uploader = await ready(h);
    await uploader.upload(candidate());
    h.state.lostPromotion = true;
    await expect(uploader.promote(next, old)).rejects.toThrow(/^Monitoring Worker uploader: promotion$/);
    await expect(uploader.promote(old, next)).rejects.toThrow(/^Monitoring Worker uploader: promotion$/);
    h.state.lostPromotion = false;
    await expect(uploader.promote(next, old)).rejects.toThrow(/^Monitoring Worker uploader: promotion$/);
    expect(h.writes()).toHaveLength(3);
  });

  it("can still restore the previous version after a promotion whose response was lost", async () => {
    const h = harness(), uploader = await ready(h);
    await uploader.upload(candidate());
    h.state.lostPromotion = true;
    await expect(uploader.promote(next, old)).rejects.toThrow(/^Monitoring Worker uploader: promotion$/);
    h.state.lostPromotion = false;
    await uploader.promote(old, next);
    expect(h.state.allocations()).toEqual(allocation(old));
    expect(h.writes()).toHaveLength(3);
  });

  it.each(["ignored", "lost"])("does a readback without retrying or trusting an %s promotion response", async (outcome) => {
    const h = harness(), uploader = await ready(h);
    await uploader.upload(candidate());
    h.state.ignorePromotion = outcome === "ignored";
    h.state.lostPromotion = outcome === "lost";
    await expect(uploader.promote(next, old)).rejects.toThrow(/^Monitoring Worker uploader: promotion$/);
    const post = h.requests.lastIndexOf(`POST ${scripts}/deployments`);
    expect(h.requests.slice(post + 1)).toContain(`GET ${scripts}/deployments`);
    expect(h.writes()).toHaveLength(2);
    expect((await uploader.serving())?.versionId).toBe(outcome === "lost" ? next : old);
  });
});
