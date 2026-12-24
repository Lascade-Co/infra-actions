// The fake consumes real multipart bodies and models immutable versions with write-only secrets.
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { FetchFn } from "../../src/core/http.js";
import {
  decodeWorkerBinding, encodeWorkerBindings, MAX_WORKER_BINDINGS, WORKER_PAGING_SECRETS, WORKER_RESERVED_BINDINGS,
} from "../../src/monitoring/worker-bindings.js";
import { createPropagation, PROPAGATION_POLL_MS, PROPAGATION_WAIT_MS } from "../../src/monitoring/worker-propagation.js";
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
    // As Cloudflare returns it: a version with no compatibility flags carries no compatibility_flags key.
    script_runtime: { migration_tag: "v1", compatibility_date: "2026-12-18" } as { migration_tag: string; compatibility_date: string; compatibility_flags?: string[] },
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
  let serving = allocation(old), before = serving;
  const requests: string[] = [];
  const state = {
    previews: false, lostPromotion: false, ignorePromotion: false, journalFailure: false, redirect: false, lostUpload: false, staleReads: 0, bodies: [] as unknown[],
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
        // The list lags the last POST for this many reads.
        if (state.bodies.length && state.staleReads > 0) { state.staleReads--; return ok({ deployments: [{ versions: before }] }); }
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
      case `POST ${scripts}/deployments?force=true`:
      case `POST ${scripts}/deployments`: {
        // Cloudflare refuses (10220) to return to a version whose secrets changed since, unless forced.
        if (String(init.body).includes(old) && !req.endsWith("?force=true")) {
          return Response.json({ success: false, errors: [{ code: 10220, message: "secrets have changed" }], messages: [], result: null }, { status: 400 });
        }
        if (new Headers(init.headers).get("content-type") !== "application/json") throw Error("not JSON");
        const payload = JSON.parse(String(init.body));
        state.bodies.push(payload);
        before = serving;
        if (!state.ignorePromotion) serving = payload.versions;
        if (state.lostPromotion) throw Error("private-error-data");
        // Never an echo of the request: the first live promotion landed, and its reply did not repeat it as documented.
        return ok({ id: "00000000-0000-4000-8000-0000000000dd" });
      }
      default: throw Error("fake refused unexpected request");
    }
  };
  const slept: number[] = [];
  let clock = 0;
  const deps: WorkerUploaderDeps = {
    propagation: createPropagation(() => clock, async (ms) => { slept.push(ms); clock += ms; }),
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
  return { state, requests, records, versions, deps, slept, writes: () => requests.filter((r) => r.startsWith("POST ")) };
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
    expect(h.writes()).toEqual([`POST ${scripts}/versions?bindings_inherit=strict`, `POST ${scripts}/deployments`, `POST ${scripts}/deployments?force=true`]);
  });

  it("compares the live code with this build by content, and reads only", async () => {
    const h = harness();
    // The serving version was uploaded from another commit: what counts is its module.
    expect(h.records.get(old)!.source).not.toBe(source);
    h.records.set(old, { ...h.records.get(old)!, moduleSha256: hash(module) });
    h.versions.get(old)!.annotations["workers/message"] = workerManifestCommitment(h.records.get(old)!);
    expect(await createWorkerUploader(h.deps).outdated()).toBe(false);
    const changed = `${module}// changed`;
    expect(await createWorkerUploader({ ...h.deps, bundle: { ...h.deps.bundle, module: changed, sha256: hash(changed) } }).outdated()).toBe(true);
    h.records.delete(old);
    await expect(createWorkerUploader(h.deps).outdated()).rejects.toThrow("Monitoring Worker uploader");
    expect(h.writes()).toEqual([]);
  });

  it.each(["wrong namespace", "migration", "split", "wrong source", "broken pin", "missing journal", "preview", "unknown binding", "redirect", "compatibility flag"])(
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
      if (problem === "compatibility flag") existing.resources.script_runtime.compatibility_flags = ["nodejs_compat"];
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

  it("makes every deployment, a rollback too, update active Durable Objects at once", async () => {
    const h = harness(), uploader = await ready(h);
    await uploader.upload(candidate());
    await uploader.promote(next, old);
    await uploader.promote(old, next);
    expect(h.state.bodies).toEqual([next, old].map((id) => ({ strategy: "percentage", versions: allocation(id), code_update_strategy: { mode: "immediate" } })));
    // Only the way back is forced: a new version is never pushed past Cloudflare's own checks.
    expect(h.requests.filter((r) => r.startsWith("POST") && r.includes("/deployments"))).toEqual([`POST ${scripts}/deployments`, `POST ${scripts}/deployments?force=true`]);
    expect(h.slept).toEqual([]); // Read back at once: nothing to wait for.
  });

  it("reads a stale deployments list again after a confirmed promotion, and never sends the promotion twice", async () => {
    const h = harness(), uploader = await ready(h);
    await uploader.upload(candidate());
    h.state.staleReads = 3;
    await uploader.promote(next, old);
    expect(h.slept).toEqual([PROPAGATION_POLL_MS, PROPAGATION_POLL_MS, PROPAGATION_POLL_MS]);
    expect(h.state.bodies).toHaveLength(1);
  });

  it("fails a promotion the list never shows, within the bound; a third version fails at once", async () => {
    const h = harness(), uploader = await ready(h);
    await uploader.upload(candidate());
    h.state.staleReads = Number.POSITIVE_INFINITY;
    await expect(uploader.promote(next, old)).rejects.toThrow(/^Monitoring Worker uploader: promotion$/);
    expect(h.slept.reduce((a, b) => a + b, 0)).toBe(PROPAGATION_WAIT_MS);
    expect(h.state.bodies).toHaveLength(1);

    const third = harness(), other = await ready(third);
    await other.upload(candidate());
    const { fetch } = third.deps;
    const wrapped = createWorkerUploader({ ...third.deps, fetch: async (url, init) => {
      if (third.state.bodies.length) third.state.setServing(allocation("00000000-0000-4000-8000-000000000003"));
      return fetch(url, init);
    } });
    third.records.delete(next);
    expect(await wrapped.compatible(source, old)).toBe(true);
    await wrapped.upload(candidate());
    await expect(wrapped.promote(next, old)).rejects.toThrow(/^Monitoring Worker uploader: promotion$/);
    expect(third.slept).toEqual([]);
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

describe("binding budget shared with the deployer's preflight", () => {
  const paging = WORKER_PAGING_SECRETS;
  const fits = MAX_WORKER_BINDINGS - WORKER_RESERVED_BINDINGS;
  const routing = Object.fromEntries((["critical", "major", "minor"] as const).map((level, i) => [level, {
    severityId: `00000000-0000-4000-8000-00000000030${i}`, alertSeverityId: `alert-${level}`, policyId: `00000000-0000-4000-8000-00000000020${i}`,
  }]));
  /** A valid payload whose two fields encode to exactly `values` bindings (chunked config, one verifier field). */
  function sized(values: number, mode: "live" | "shadow") {
    const service = "synthetic.example.org", node = { node: service, version: "1.2.3", configHash: hash("config"), workloads: [],
      settings: { checks: {}, diagnostics: {}, incident: { recovery_minutes: 30 } } };
    const verifiers = [{ service, generation: 2, node: service, sha256: hash(service) }];
    const agents = Array.from({ length: 8 }, (_, i) => `probe-${i}`.padEnd(200, "x"));
    const paths = Array.from({ length: 4 }, (_, i) => `/path${i}`.padEnd(200, "y"));
    for (let count = 1; count <= 128; count++) {
      const hosts = Array.from({ length: count }, (_, i) => ({ name: `host-${String(i).padStart(3, "0")}.example.org`,
        probeUserAgents: agents, failurePaths: paths, zoneTag: "0".repeat(32) }));
      const config = JSON.stringify({ v: 1, services: [{ service, generation: 2, mode, ...(mode === "live" ? { routing } : {}), hosts,
        nodes: [node] }], tombstones: [] });
      const encoded = Object.keys(encodeWorkerBindings(config, JSON.stringify(verifiers), 0)).length;
      if (encoded === values) return { source, config, verifiers };
      if (encoded > values) break;
    }
    throw Error("no payload of that size");
  }
  function withPaging(h: ReturnType<typeof harness>) {
    h.versions.get(old)!.resources.bindings.push(...paging.map((name) => ({ name, type: "secret_text" })));
  }

  // 64 bindings in all: the namespace, six fixed and six paging secrets are always reserved, so the
  // preflight's layout is the uploaded layout whatever the slots' modes or the serving version's secrets.
  it.each([
    ["shadow", false], ["shadow", true], ["live", true],
  ] as const)("fits exactly the shared budget of payload bindings for a %s deployment (paging secrets inherited: %s)", async (mode, inherited) => {
    const h = harness();
    if (inherited) withPaging(h);
    const uploader = await ready(h);
    expect(fits).toBe(50);
    expect(await uploader.upload(sized(fits, mode))).toBe(next);
    expect(h.state.upload!.bindings).toHaveLength(1 + 6 + (inherited ? 6 : 0) + fits);
  });

  // Reading is not uploading: a version already serving under the older, inherited-count rule stays readable.
  it.each([fits + 1, MAX_WORKER_BINDINGS - 7])("still reads a serving shadow version of %i payload bindings that fit its own secrets", async (count) => {
    const h = harness();
    const payload = sized(count, "shadow");
    const manifest = { ...bootstrap, config: payload.config, verifiers: payload.verifiers };
    const values = encodeWorkerBindings(payload.config, JSON.stringify(payload.verifiers), 7);
    h.records.set(old, manifest);
    h.versions.set(old, version(old, [
      { name: "COORDINATORS", type: "durable_object_namespace", class_name: "Coordinator" },
      ...fixedSecrets.map((name) => ({ name, type: "secret_text" })),
      ...Object.entries(values).map(([name, text]) => name.startsWith("MONITORING_VERIFIERS")
        ? { name, type: "secret_text" } : { name, type: "plain_text", text }),
    ], workerManifestCommitment(manifest)));
    const uploader = createWorkerUploader(h.deps);
    expect((await uploader.serving())?.versionId).toBe(old);
    expect(await uploader.compatible(source, old)).toBe(true);
    await expect(uploader.upload(payload)).rejects.toThrow(/^Monitoring Worker uploader: upload$/); // Re-uploading needs the shared budget.
    expect(h.writes()).toEqual([]);
  });

  it.each([
    ["shadow", false], ["shadow", true], ["live", true], ["live", false],
  ] as const)("refuses one payload binding over the shared budget for a %s deployment (paging secrets inherited: %s) before any write", async (mode, inherited) => {
    const h = harness();
    if (inherited) withPaging(h);
    const uploader = await ready(h);
    await expect(uploader.upload(sized(fits + 1, mode))).rejects.toThrow(/^Monitoring Worker uploader: upload$/);
    expect(h.writes()).toEqual([]);
  });
});

describe("paging inputs", () => {
  const values = Object.fromEntries(WORKER_PAGING_SECRETS.map((name) => [name, `synthetic-${name.toLowerCase()}`])) as NonNullable<WorkerUploaderDeps["paging"]>;
  const given = (h: ReturnType<typeof harness>, paging: unknown = values) => ({ ...h.deps, paging }) as WorkerUploaderDeps;
  const routing = Object.fromEntries((["critical", "major", "minor"] as const).map((level, i) => [level, {
    severityId: `00000000-0000-4000-8000-00000000030${i}`, alertSeverityId: `alert-${level}`, policyId: `00000000-0000-4000-8000-00000000020${i}` }]));
  function live() {
    const payload = candidate(), config = JSON.parse(payload.config);
    Object.assign(config.services[0], { mode: "live", routing });
    return { ...payload, config: JSON.stringify(config) };
  }

  it.each([["none", false], ["older ones", true]] as const)("sets every given value on the new version when the serving one has %s, and promotes it", async (_, had) => {
    const h = harness();
    if (had) h.versions.get(old)!.resources.bindings.push(...WORKER_PAGING_SECRETS.map((name) => ({ name, type: "secret_text" })));
    const uploader = createWorkerUploader(given(h));
    expect(await uploader.compatible(source, old)).toBe(true);
    expect(await uploader.upload(live())).toBe(next);
    const sent = h.state.upload!.bindings;
    expect(sent.filter((b) => b.name.startsWith("ONEUPTIME_"))).toEqual(WORKER_PAGING_SECRETS.map((name) => ({ name, type: "secret_text", text: values[name] })));
    expect(sent.filter((b) => b.type === "inherit").map((b) => b.name)).toEqual(fixedSecrets);
    expect((await uploader.staged(next)).versionId).toBe(next);
    await uploader.promote(next, old);
    expect((await uploader.serving())?.versionId).toBe(next);
    // The way back is to a version that may carry fewer secrets.
    await uploader.promote(old, next);
    expect((await uploader.serving())?.versionId).toBe(old);
  });

  it("sets the metrics token when the run has one, and keeps the serving version's otherwise", async () => {
    const token = "synthetic-telemetry-token", name = "TELEMETRY_OTLP_TOKEN", h = harness();
    const sent = () => h.state.upload!.bindings.filter((b) => b.name === name);
    const first = createWorkerUploader({ ...given(h), telemetryToken: token });
    expect(await first.compatible(source, old)).toBe(true);
    await first.upload(live());
    expect(sent()).toEqual([{ name, type: "secret_text", text: token }]);
    expect((await first.staged(next)).versionId).toBe(next);
    await first.promote(next, old);
    expect((await first.serving())?.versionId).toBe(next);
    // The way back is to a version without it.
    await first.promote(old, next);
    expect((await first.serving())?.versionId).toBe(old);

    const later = harness();
    later.versions.get(old)!.resources.bindings.push({ name, type: "secret_text" });
    const second = createWorkerUploader(given(later));
    expect(await second.compatible(source, old)).toBe(true);
    await second.upload(live());
    expect(later.state.upload!.bindings.filter((b) => b.name === name)).toEqual([{ name, type: "inherit" }]);
    expect((await second.staged(next)).versionId).toBe(next);
    expect(() => createWorkerUploader({ ...given(harness()), telemetryToken: "a\nb" })).toThrow(/^Monitoring Worker uploader: configuration$/);
  });

  it("refuses a live service, before any write, when neither the serving version nor the run has them", async () => {
    const h = harness();
    const uploader = await ready(h);
    await expect(uploader.upload(live())).rejects.toThrow(/^Monitoring Worker uploader: upload$/);
    expect(h.writes()).toEqual([]);
  });

  it.each([
    ["one missing", { ...values, ONEUPTIME_API_KEY: undefined }], ["one empty", { ...values, ONEUPTIME_API_KEY: "" }],
    ["an unknown name", { ...values, OTHER: "x" }], ["a line break", { ...values, ONEUPTIME_API_KEY: "a\nb" }],
  ])("refuses %s as a configuration error, naming no value", (_, paging) => {
    expect(() => createWorkerUploader(given(harness(), paging))).toThrow(/^Monitoring Worker uploader: configuration$/);
  });
});
