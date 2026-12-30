// Synthetic data only: an in-memory operator Worker and uploader; no network, wrangler or secrets.
import { WORKER_SCRIPT } from "../../src/monitoring/bootstrap.js";
import { MONITORING_WORKER } from "../../src/monitoring/resolve.js";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDesired, type DesiredState } from "../../src/core/desired.js";
import type { InfraConfig } from "../../src/core/model.js";
import type { RoutingIds } from "../../src/oneuptime/refs.js";
import type { Settings } from "../../src/monitoring/types.js";
import { targetOf, type Enrollment } from "../../src/monitoring/plan.js";
import { canonicalJson } from "../../src/monitoring/canonical.js";
import { decodeWorkerBinding, encodeWorkerBindings } from "../../src/monitoring/worker-bindings.js";
import { workerConfig, workerConfigJson, type ServiceConfig, type VerifierMaterial, type WorkerConfigV1 } from "../../src/monitoring/worker-config.js";
import {
  CLOSE_OUT_RETRY_MS, CLOSE_OUT_WAIT_MS, createWorkerDeployer, declaredHostnames, rolloutInputs, WorkerDeployError,
  type DeployDeps, type DeployEvent, type PendingActivation, type ServingWorker, type WorkerUpload,
} from "../../src/monitoring/worker-deploy.js";
import { MAX_CLOCK_SKEW_MS } from "../../src/monitoring/worker-contract.js";
import { HEARTBEAT_DEADLINE_MS, HEARTBEAT_POLL_MS } from "../../src/monitoring/installer.js";
import { createPropagation, PROPAGATION_POLL_MS, PROPAGATION_READS, PROPAGATION_WAIT_MS } from "../../src/monitoring/worker-propagation.js";
import { openRolloutJournal, type RolloutStorage } from "../../src/monitoring/rollout-journal.js";
import v1 from "../fixtures/monitoring/v1.json" with { type: "json" };

// The Worker's own deployment validator, read-only: every upload must be a deployment it accepts.
const auth = (await import(fileURLToPath(new URL("../../monitoring-worker/src/auth.ts", import.meta.url)))) as {
  trust(env: Record<string, string>): unknown;
};

const shop = "shop.example.com", blog = "blog.example.com", worker = "worker-1.example.com";
const origin = "https://operator.example.net";
const sha = "a".repeat(40), source = "b".repeat(40);
const readToken = `read-${"r".repeat(40)}`, writeToken = `write-${"w".repeat(40)}`;
const start = 1_800_000_000_000;
const minute = 60_000;
const zoneTag = "0123456789abcdef0123456789abcdef";
const edgeSettings: Settings = {
  checks: { http_unavailable: { enabled: true, severity: "critical", duration_minutes: 3 } }, diagnostics: {}, incident: { recovery_minutes: 30 },
};
const routing: RoutingIds = {
  critical: { severityId: "00000000-0000-4000-8000-000000000301", alertSeverityId: "alert-critical", policyId: "00000000-0000-4000-8000-000000000201" },
  major: { severityId: "00000000-0000-4000-8000-000000000302", alertSeverityId: "alert-major", policyId: "00000000-0000-4000-8000-000000000202" },
  minor: { severityId: "00000000-0000-4000-8000-000000000303", alertSeverityId: "alert-minor", policyId: "00000000-0000-4000-8000-000000000203" },
};
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const digestOf = (service: string, node: string, generation: number) => sha256(`token:${service}:${node}:${generation}`);

function infra(mode: "shadow" | "live", frozen = false): InfraConfig {
  const base = { repo: "https://github.com/example-org/app", env: "prod" as const, frozen: false, ssh: ["owners"], owners: ["owners"], allow: { ip: [], droplet: [], tunnel: [] } };
  const web = { hostnames: [], access: [{ path: "/", who: ["everyone"] }] };
  const settings = (v1.hashCases[0]!.input as { settings: Settings }).settings;
  return {
    account: {
      cloudflare: { zones: ["example.com"], tunnels: {}, service_tokens: { "infra-monitoring": "00000000-0000-4000-8000-000000000106" },
        account_id: "", staff_policy_id: "", team_domain: "", guards: { max_deletes: 0, max_delete_fraction: 0, max_tunnel_deletes: 0, allow_emptying_tunnels: false, max_worker_deletes: 0 }, protect_worker_previews: false },
      digitalocean: { regions: { prod: "nyc1", staging: "nyc1", internal: "nyc1" } },
      github: { infra_repo: "", ssh_config_branch: "", ssh_config_file: "", snapshot_branch: "" },
      email_domain: "example.com", groups: { owners: ["person@example.com"] }, external_people: [], ip_groups: {}, ssh_config: { title: "", user: "" },
      monitoring: { agent: { version: "1.2.3" } },
      oneuptime: { mode: "apply", url: "https://status.example.com", project_id: "", team_id: "" },
    },
    profiles: { small: { size: "s-1vcpu-1gb", image: "ubuntu-24-04-x64" } } as unknown as InfraConfig["profiles"],
    monitoringProfiles: { web: { name: "web", ...structuredClone(settings) }, edge: { name: "edge", ...structuredClone(edgeSettings) } },
    agentReleases: { "1.2.3": { version: "1.2.3", sha256: { "linux-amd64": "c".repeat(64) } } },
    droplets: [
      { source: `droplets/${shop}.yaml`, file: { ...base, name: shop, swarm: { cluster: "shop", role: "manager", encrypted_overlay: false },
        web, monitoring: { profile: "web", mode, workloads: ["shop/web", "shop/tasks"] } } },
      { source: `droplets/${worker}.yaml`, file: { ...base, name: worker, frozen, profile: "small", swarm: { cluster: "shop", role: "worker", encrypted_overlay: false },
        monitoring: { profile: "web", mode, service: shop, workloads: ["shop/tasks"] } } },
      { source: `droplets/${blog}.yaml`, file: { ...base, name: blog, web, monitoring: { profile: "edge", mode: "live" } } },
    ],
    workers: [],
  };
}
/** existing: droplets that exist now (a missing one with a profile is created by apply). */
function desiredOf(config: InfraConfig, existing = [shop, worker, blog]): DesiredState {
  return buildDesired(config, existing.map((name, id) => ({ id, name, status: "active", region: "nyc1", tags: [] })));
}
const inventory = new Map<string, Enrollment>([[shop, { managed: true, service: shop, credentialGeneration: 1 }]]);
function build(desired: DesiredState, shopGen: number, blogGen = 1, refs = routing): WorkerConfigV1 {
  const { credentialGenerations } = rolloutInputs(desired, { inventory });
  return workerConfig(desired, { monitoringIds: () => structuredClone(refs) }, {
    zones: [{ id: zoneTag, name: "example.com" }], generations: new Map([[shop, shopGen], [blog, blogGen]]), credentialGenerations,
  });
}

// ---------- in-memory Worker: the operator API semantics of monitoring-worker/src/coordinator.ts ----------

const proof = { bootId: "this-boot", switchedAt: start };
const features = ["host_metrics", "docker_events", "container_logs", "gunicorn_logs", "traces", "local_recording"];
interface Beat { version: string; configHash: string; at: number; bootId: string; features: string[] }
interface Slot { highWater: number; candidate?: { entry: ServiceConfig; preparedAt: number; heartbeats: Record<string, Beat> }; active?: ServiceConfig; previous?: ServiceConfig }
const same = (a?: ServiceConfig, b?: ServiceConfig) => !!a && !!b && JSON.stringify(a) === JSON.stringify(b);
function fingerprint(entry: ServiceConfig, keys: VerifierMaterial[]) {
  const verifiers = Object.fromEntries(keys.filter((k) => k.service === entry.service && k.generation === entry.generation).map((k) => [k.node, k.sha256]));
  return sha256(canonicalJson({ ...entry, verifiers }));
}

class FakeWorker {
  now = start;
  events: string[] = [];
  requests: Array<{ method: string; url: string; auth: string; body: string }> = [];
  uploads: WorkerUpload[] = [];
  served?: { versionId: string; upload: WorkerUpload };
  slots = new Map<string, Slot>();
  failMigration = false;
  statusFails = false;
  prepareStatus?: number;
  rejectActivation = false;
  /** The live writer has an open incident: it says so in its status and refuses any activation. */
  openIncident = false;
  /** Activations answered 409 "closing-out" while the live writer drains its open incidents. */
  closingOut = 0;
  /** Per service: revokes answered 409 "closing-out" while its retired live writer drains its open incident. */
  revokeClosingOut: Record<string, number> = {};
  delayActivation = false;
  finishActivation?: () => void;
  beforeActivation?: () => void;
  pending = new Map<string, PendingActivation>();
  committed = new Map<string, string>();
  readonly journal: DeployDeps["journal"] = {
    pending: async () => structuredClone([...this.pending.values()]),
    begin: async (record) => {
      if (this.pending.has(record.service)) throw Error("already outstanding");
      this.pending.set(record.service, structuredClone(record));
    },
    clear: async (record) => {
      if (canonicalJson(record) !== canonicalJson(this.pending.get(record.service))) throw Error("journal changed");
      this.pending.delete(record.service);
    },
    markClosingOut: async (record, proofs) => {
      if (canonicalJson(record) !== canonicalJson(this.pending.get(record.service))) throw Error("journal changed");
      this.pending.set(record.service, { ...structuredClone(record), closeOutProofs: structuredClone(proofs) });
    },
    commitEdge: async (record) => {
      if (canonicalJson(record) !== canonicalJson(this.pending.get(record.service))) return "unknown";
      this.pending.delete(record.service);
      this.committed.set(record.service, record.hash);
      return "committed";
    },
  };
  failure?: string;
  lostReply?: string;
  /** The request for this action is lost on its way: it never reaches the Worker (a transport error, code 0). */
  dropRequest?: string;
  falseOK?: string;
  /** Whether the previous version answers this operator request, after a promotion. */
  stale?: (request: "status" | "command", action?: string) => boolean;
  afterRead?: () => void;
  statusChange?: (data: Record<string, unknown>) => void;
  stagedChange?: (upload: WorkerUpload) => void;
  failUploadAt?: number;
  // Like the DO, keep the exact identity installed when a slot was prepared, independent of future uploads.
  installed = new Map<ServiceConfig, string>();

  config(): WorkerConfigV1 { return this.served ? JSON.parse(this.served.upload.config) : { v: 1, services: [], tombstones: [] }; }
  /** A previously deployed version with these generations already active. */
  seed(config: WorkerConfigV1) {
    const upload: WorkerUpload = { source, config: workerConfigJson(config), verifiers: verifiersOf(config) };
    this.served = { versionId: "version-0", upload };
    this.remember();
    for (const s of config.services) {
      this.installed.set(s, fingerprint(s, upload.verifiers));
      this.slots.set(s.service, { highWater: s.generation, active: s });
    }
  }
  private binding(versionId: string, upload: WorkerUpload): ServingWorker {
    return { versionId, source: upload.source, config: JSON.parse(upload.config), verifiers: structuredClone(upload.verifiers) };
  }
  readonly uploader = {
    compatible: async () => !this.failMigration,
    serving: async (): Promise<ServingWorker | undefined> => this.served && this.binding(this.served.versionId, this.served.upload),
    staged: async (id: string) => {
      const upload = this.uploads[Number(id.split("-")[1]) - 1]!;
      this.stagedChange?.(upload);
      return this.binding(id, upload);
    },
    upload: async (u: WorkerUpload): Promise<string> => {
      this.events.push("upload");
      if (this.failUploadAt === this.uploads.length + 1) throw Error("untrusted diagnostic");
      this.uploads.push(structuredClone(u));
      return `version-${this.uploads.length}`;
    },
    promote: async (versionId: string) => {
      this.events.push(`promote:${versionId}`);
      if (this.failure === "rollback" && versionId === "version-0") throw new Error("rejected");
      if (versionId === "version-0") { this.seedServed(); return; }
      this.served = { versionId, upload: this.uploads[Number(versionId.split("-")[1]) - 1]! };
    },
  };
  private original?: { versionId: string; upload: WorkerUpload };
  remember() { this.original = this.served; }
  private seedServed() { this.served = this.original; }

  readonly fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input);
    const authHeader = new Headers(init.headers).get("authorization") ?? "";
    const body = typeof init.body === "string" ? init.body : "";
    this.requests.push({ method: init.method ?? "GET", url: input, auth: authHeader, body });
    if (url.origin !== origin) throw new Error("unexpected network I/O");
    const reply = (status: number, data?: unknown) => new Response(JSON.stringify(data ?? { ok: status === 200 }), { status });
    const status = url.pathname === "/v1/status", action = body ? (JSON.parse(body) as { action: string }).action : undefined;
    const old = this.served !== this.original && this.stale?.(status ? "status" : "command", action) === true;
    // The previous version does not know the promoted slots: a command for them is refused before it reaches the object.
    if (old && !status) return reply(409);
    const config: WorkerConfigV1 = old ? JSON.parse(this.original!.upload.config) : this.config();
    if (url.pathname === "/v1/status" && init.method === "GET") {
      if (authHeader !== `Bearer ${readToken}`) return reply(403);
      if (this.statusFails) return reply(503);
      const service = url.searchParams.get("service")!;
      if (![...config.services, ...config.tombstones].some((s) => s.service === service)) return reply(404);
      const slot = this.slot(service);
      const matches = (s?: ServiceConfig) => !s || config.services.some((d) => same(s, d) && this.installed.get(s) === fingerprint(d, this.served!.upload.verifiers));
      const status = { generation: slot.active?.generation ?? null, mode: slot.active?.mode ?? null,
        highWater: slot.highWater, installed: matches(slot.active) && matches(slot.candidate?.entry),
        activeHash: slot.active ? this.installed.get(slot.active) : null,
        candidate: slot.candidate ? { generation: slot.candidate.entry.generation, preparedAt: slot.candidate.preparedAt,
          hash: this.installed.get(slot.candidate.entry), heartbeats: slot.candidate.heartbeats } : null, openIncident: this.openIncident };
      this.statusChange?.(status);
      this.afterRead?.();
      return reply(200, status);
    }
    if (url.pathname === "/v1/config" && init.method === "PUT") {
      if (authHeader !== `Bearer ${writeToken}`) return reply(403);
      const { service, generation, action } = JSON.parse(body) as { service: string; generation: number; action: string };
      if (this.dropRequest === action) throw Error("lost before it landed");
      this.events.push(`${action}:${service}`);
      if (this.failure === action) return reply(503);
      if (this.falseOK === action) return reply(200, { ok: false });
      const accepted = () => {
        if (this.lostReply === action) throw Error("lost after commit");
        return reply(200);
      };
      const slot = this.slot(service);
      if (action === "revoke") {
        if (!config.tombstones.some((t) => t.service === service && t.generation === generation) || generation < slot.highWater) return reply(409);
        if (generation > slot.highWater && (this.revokeClosingOut[service] ?? 0) > 0) {
          this.revokeClosingOut[service]!--;
          return reply(409, { ok: false, reason: "closing-out" });
        }
        this.slots.set(service, { highWater: generation });
        return accepted();
      }
      const entry = config.services.find((s) => s.service === service && s.generation === generation);
      if (!entry) return reply(409);
      if (action === "prepare") {
        if (this.prepareStatus) return reply(this.prepareStatus);
        if (slot.candidate && same(slot.candidate.entry, entry)) return reply(200);
        if (generation <= slot.highWater || slot.candidate) return reply(409);
        slot.candidate = { entry, preparedAt: this.now, heartbeats: {} };
        slot.highWater = generation;
        this.installed.set(entry, fingerprint(entry, this.served!.upload.verifiers));
        return accepted();
      }
      if (generation !== slot.highWater) return reply(409);
      if (action === "restore") {
        if (slot.candidate && same(slot.candidate.entry, entry)) { delete slot.candidate; return reply(200); }
        if (!same(slot.active, entry)) return reply(409);
        slot.active = slot.previous; delete slot.previous;
        return reply(200);
      }
      if (action === "activate") {
        if (same(slot.active, entry)) return reply(200);
        const c = slot.candidate;
        const ready = c && same(c.entry, entry) && entry.nodes.every((n) => !n.version || (c.heartbeats[n.node]?.at ?? -1) >= c.preparedAt &&
          c.heartbeats[n.node]!.version === n.version && c.heartbeats[n.node]!.configHash === n.configHash);
        if (!ready) return reply(409);
        this.beforeActivation?.();
        if (this.rejectActivation || this.openIncident) return reply(409);
        if (this.closingOut > 0) { this.closingOut--; return reply(409, { ok: false, reason: "closing-out" }); }
        const commit = () => { slot.previous = slot.active; slot.active = c.entry; delete slot.candidate; };
        if (this.delayActivation) { this.finishActivation = commit; throw Error("timeout while PUT in flight"); }
        commit();
        return accepted();
      }
    }
    return reply(404);
  };
  slot(service: string): Slot {
    if (!this.slots.has(service)) this.slots.set(service, { highWater: 0 });
    return this.slots.get(service)!;
  }
  /** An agent heartbeat authenticated with its node-scoped token for one generation. */
  beat(service: string, node: string, generation: number, identity: Pick<Beat, "version" | "configHash"> & Partial<Beat>, at = this.now,
      token = digestOf(service, node, generation)): boolean {
    const keys = this.served?.upload.verifiers ?? [];
    if (!keys.some((k) => k.service === service && k.node === node && k.generation === generation && k.sha256 === token)) return false;
    const slot = this.slot(service);
    if (slot.candidate?.entry.generation === generation) slot.candidate.heartbeats[node] = { features, bootId: proof.bootId, ...identity, at };
    else if (slot.active?.generation !== generation) return false;
    return true;
  }
}

function verifiersOf(config: WorkerConfigV1): VerifierMaterial[] {
  return config.services.flatMap((s) => s.nodes.flatMap((n) => n.version
    ? [{ service: s.service, node: n.node, generation: s.generation, sha256: digestOf(s.service, n.node, s.generation) }] : []));
}

let fake: FakeWorker;
let head: string;
let logged: Array<{ event: DeployEvent; counts?: Record<string, number> }>;
const consoleSpies: Array<{ mock: { calls: unknown[][] }; mockRestore(): void }> = [];

function deps(overrides: Partial<DeployDeps> = {}): DeployDeps {
  return {
    mode: "apply", pinnedOrigin: origin,
    operator: { origin, readToken, writeToken, fetch: fake.fetch },
    preflight: (env) => !!auth.trust(env),
    uploader: fake.uploader, journal: fake.journal,
    credentials: { verifier: async (service, node, generation) => digestOf(service, node, generation) },
    approval: { sha, head: async () => head },
    declaredHostnames: [shop, worker, blog],
    now: () => fake.now,
    // Every version answers at once here; "propagation after a promotion" below uses the real window.
    propagation: { open: () => {}, pause: async () => false, settled: (read) => read() },
    log: (event, counts) => logged.push({ event, ...(counts ? { counts } : {}) }),
    ...overrides,
  };
}
const candidateOf = (service: string) => fake.config().services.filter((s) => s.service === service);
const puts = () => fake.requests.filter((r) => r.method === "PUT").map((r) => JSON.parse(r.body) as { action: string; service: string; generation: number });
const errorCode = async (run: Promise<unknown>) => {
  try { await run; } catch (e) {
    expect(e).toBeInstanceOf(WorkerDeployError);
    expect((e as Error).message).not.toMatch(/example|[0-9a-f]{32}/);
    return (e as WorkerDeployError).code;
  }
  throw new Error("expected a WorkerDeployError");
};

beforeEach(() => {
  fake = new FakeWorker();
  head = sha;
  logged = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) consoleSpies.push(vi.spyOn(console, level).mockImplementation(() => {}));
});
afterEach(() => {
  // Nothing logs the configuration, hostnames, ids, tokens or digests: fixed event names and counts only.
  const text = JSON.stringify(logged) + JSON.stringify(consoleSpies.map((s) => s.mock.calls));
  for (const secret of ["example.com", "example.net", zoneTag, routing.critical.policyId, "00000000-", readToken, writeToken, digestOf(shop, shop, 1), "configHash", sha, source]) {
    expect(text).not.toContain(secret);
  }
  for (const s of consoleSpies.splice(0)) s.mockRestore();
});

const deploy = (config: WorkerConfigV1, options?: Partial<DeployDeps>) => createWorkerDeployer(deps(options)).deployWorker(source, config);
const empty = (): WorkerConfigV1 => ({ v: 1, services: [], tombstones: [] });
const old = () => build(desiredOf(infra("shadow")), 1);
const next = (generation = 2) => build(desiredOf(infra("live")), generation);
const retirement = (generation = 2): WorkerConfigV1 => ({ ...empty(), tombstones: [{ service: shop, generation }] });
const edge = () => ({ ...empty(), services: next().services.filter((s) => s.service === blog) });
const fresh = () => {
  fake.now++;
  const entry = fake.slot(shop).candidate!.entry;
  for (const n of entry.nodes) fake.beat(shop, n.node, entry.generation, { version: n.version!, configHash: n.configHash });
};

/** A durable store with transaction semantics: the real journal decides what commits. */
function memoryStorage(): RolloutStorage {
  let data = new Map<string, unknown>();
  return { async transaction(body) {
    const working = new Map(data);
    const result = await body({ get: async (k) => structuredClone(working.get(k)), put: async (k, v) => { working.set(k, structuredClone(v)); } });
    data = working;
    return result;
  } };
}
describe("reverting an agent pair", () => {
  it("carries the rollback slot's bound verifier when a revert restores the exact earlier node, and activates with it", async () => {
    const original = old();
    fake.seed(original);
    // A store keyed by configHash (it binds service, node and credential generation): a revert asks for the
    // credential the node was first installed with, which is still bound in the retained rollback slot.
    const issued = new Map(original.services.find((s) => s.service === shop)!.nodes.map((n) => [n.configHash, digestOf(shop, n.node, 1)]));
    const lookups: string[] = [];
    const credentials = { verifier: async (service: string, node: string, generation: number, configHash: string) => {
      lookups.push(`${node}@${generation}`);
      if (!issued.has(configHash)) issued.set(configHash, digestOf(service, node, generation));
      return issued.get(configHash);
    } };
    const upgrade = await deploy(next(), { credentials }); fresh();
    await upgrade.activate(shop, proof); await upgrade.activate(worker, proof);
    expect(upgrade.services.get(shop)).toMatchObject({ state: "activated", generation: 2 });
    fake.pending.delete(shop); // The installer's cohort commit.
    const committed = new Map([[shop, fake.installed.get(fake.slot(shop).active!)!]]);
    lookups.length = 0;

    const revert = await deploy(old(), { credentials, committed });
    expect(revert.outcome).not.toBe("refused");
    expect(revert.services.get(shop)).toMatchObject({ state: "prepared", generation: 3, cohort: [shop, worker] });
    expect(lookups).toEqual([]); // Carried from the rollback slot, never re-resolved.
    const keys = fake.served!.upload.verifiers.filter((k) => k.service === shop);
    for (const name of [shop, worker]) {
      expect(keys.filter((k) => k.node === name).map((k) => [k.generation, k.sha256])).toEqual([[2, digestOf(shop, name, 2)], [3, digestOf(shop, name, 1)]]);
    }
    const switched = { ...proof, switchedAt: fake.slot(shop).candidate!.preparedAt }; // The installer switched after prepare.
    fake.now++;
    const candidate = fake.slot(shop).candidate!.entry;
    for (const n of candidate.nodes) {
      expect(fake.beat(shop, n.node, 3, { version: n.version!, configHash: n.configHash }, fake.now, digestOf(shop, n.node, 1))).toBe(true);
    }
    await revert.activate(shop, switched); await revert.activate(worker, switched);
    expect(revert.services.get(shop)).toMatchObject({ state: "activated", generation: 3 });
    expect(fake.slot(shop).active?.nodes).toEqual(original.services.find((s) => s.service === shop)!.nodes);
  });

  // After a committed removal the old slot is still the rollback, and its key for the removed node was revoked.
  // A re-opt-in with the same configHash must get the fresh token the transport sends, never that revoked key.
  it.each([
    ["a linked node dropped from the cohort", worker],
    ["the root kept without an agent", shop],
  ])("looks up a fresh verifier when re-adding %s that only the rollback slot still binds", async (_, removed) => {
    const original = old(), installed = original.services.find((s) => s.service === shop)!;
    const removal: ServiceConfig = { ...structuredClone(installed), generation: 2,
      nodes: installed.nodes.flatMap((n) => {
        if (n.node !== removed) return [structuredClone(n)];
        if (removed !== shop) return [];
        const { version: _version, ...edgeOnly } = structuredClone(n);
        return [edgeOnly];
      }) };
    fake.seed({ ...original, services: [...original.services, removal] });
    expect(fake.slot(shop).active?.generation).toBe(2);
    const committed = new Map([[shop, fake.installed.get(fake.slot(shop).active!)!]]);
    const lookups: string[] = [];
    const credentials = { verifier: async (service: string, node: string, generation: number) => {
      lookups.push(`${node}@${generation}`);
      return digestOf(service, node, generation); // A new token: the revoked one is never re-issued.
    } };
    const reinstall = await deploy(old(), { credentials, committed });
    expect(reinstall.services.get(shop)).toMatchObject({ state: "prepared", generation: 3, cohort: [removed] });
    expect(lookups).toEqual([`${removed}@3`]);
    const keys = fake.served!.upload.verifiers.filter((k) => k.service === shop && k.generation === 3);
    expect(keys.find((k) => k.node === removed)?.sha256).toBe(digestOf(shop, removed, 3));
    const kept = [shop, worker].find((n) => n !== removed)!;
    expect(keys.find((k) => k.node === kept)?.sha256).toBe(digestOf(shop, kept, 2)); // The unchanged node keeps its live key.
    const switched = { ...proof, switchedAt: fake.slot(shop).candidate!.preparedAt };
    fake.now++;
    for (const n of fake.slot(shop).candidate!.entry.nodes) {
      const token = n.node === removed ? digestOf(shop, n.node, 3) : digestOf(shop, n.node, 2);
      expect(fake.beat(shop, n.node, 3, { version: n.version!, configHash: n.configHash }, fake.now, token)).toBe(true);
    }
    await reinstall.activate(removed, switched);
    expect(reinstall.services.get(shop)).toMatchObject({ state: "activated", generation: 3 });
  });

  it("still refuses a changed node whose new verifier is bound to a different identity", async () => {
    fake.seed(old());
    const result = await deploy(next(), { credentials: { verifier: async (service, node) => digestOf(service, node, 1) } });
    expect(result.services.get(shop)).toMatchObject({ state: "refused", reason: "credentials" });
    expect(fake.uploads).toHaveLength(0);
  });
});

describe("propagation after a promotion", () => {
  let slept: number[];
  const waited = () => slept.reduce((a, b) => a + b, 0);
  const sleep = async (ms: number) => { slept.push(ms); fake.now += ms; };
  const run = (config: WorkerConfigV1, options: Partial<DeployDeps> = {}) =>
    deploy(config, { sleep, propagation: createPropagation(() => fake.now, sleep), ...options });
  const promotions = () => fake.events.filter((e) => e.startsWith("promote:"));
  beforeEach(() => { slept = []; fake.seed(empty()); });

  it("waits out a previous version that answers 404 on status, then 409 on prepare, and prepares", async () => {
    let status = 4, command = 3;
    fake.stale = (request) => (request === "status" ? status-- > 0 : command-- > 0);
    const result = await run(next());
    expect(result).toMatchObject({ outcome: "deployed" });
    expect(result.services.get(shop)).toMatchObject({ state: "prepared", generation: 2 });
    expect(promotions()).toHaveLength(1);
    expect(puts().filter((p) => p.action === "prepare")).toHaveLength(3 + 2); // Three refused, then one per service.
    expect(waited()).toBeLessThanOrEqual(PROPAGATION_WAIT_MS);
  });

  it("counts only consecutive good reads: flapping isolates never prove the version", async () => {
    let n = 0;
    fake.stale = (request) => request === "status" && n++ % 2 === 0;
    const result = await run({ ...empty(), services: next().services.filter((s) => s.service === shop) });
    expect(result).toMatchObject({ outcome: "failed", reason: "verification" });
    expect(promotions()).toEqual(["promote:version-1", "promote:version-0"]);
    expect(puts()).toEqual([]);
  });

  it("fails and rolls back within the bound when the version never answers", async () => {
    fake.stale = () => true;
    const result = await run(next());
    expect(result).toMatchObject({ outcome: "failed", reason: "verification" });
    expect(promotions()).toEqual(["promote:version-1", "promote:version-0"]);
    expect(logged.map((l) => l.event)).toContain("worker-rolled-back");
    expect(waited()).toBeLessThanOrEqual(PROPAGATION_WAIT_MS + (PROPAGATION_READS - 1) * PROPAGATION_POLL_MS);
  });

  it("still refuses a prepare the new version itself refuses, once the window is spent", async () => {
    fake.prepareStatus = 409;
    const result = await run(next());
    expect(result).toMatchObject({ outcome: "refused" });
    expect([...result.services.values()].filter((r) => r.state === "refused")).toMatchObject([{ reason: "conflict" }]);
    expect(waited()).toBe(PROPAGATION_WAIT_MS);
  });

  it("resends an activation and a restore the previous version refused, each landing once", async () => {
    let refuse = "activate", left = 2;
    fake.stale = (_request, action) => action === refuse && left-- > 0;
    const handle = await run(next()); // blog has no agent: its activation follows its prepare at once.
    expect(handle).toMatchObject({ outcome: "deployed" });
    expect(fake.slot(blog).active?.generation).toBe(1);
    expect(puts().filter((p) => p.action === "activate")).toHaveLength(3);
    expect(fake.events.filter((e) => e === `activate:${blog}`)).toHaveLength(1);

    refuse = "restore"; left = 2;
    expect(handle.services.get(shop)?.state).toBe("prepared");
    await handle.restore(shop);
    expect(fake.slot(shop).candidate).toBeUndefined();
    expect(fake.events.filter((e) => e === `restore:${shop}`)).toHaveLength(1);
  });

  it("resends a retirement's revoke the previous version refused", async () => {
    fake = new FakeWorker();
    fake.seed(old());
    let left = 2;
    fake.stale = (_request, action) => action === "revoke" && left-- > 0;
    const result = await run(retirement(), { committed: new Map([[shop, fake.installed.get(fake.slot(shop).active!)!]]) });
    expect(result.services.get(shop)).toMatchObject({ state: "revoked" });
    expect(puts().filter((p) => p.action === "revoke")).toHaveLength(3);
    expect(fake.events.filter((e) => e === `revoke:${shop}`)).toHaveLength(1);
  });

  it("never resends a command whose readback shows anything else moved", async () => {
    fake.stale = (_request, action) => {
      if (action === "prepare") fake.slot(shop).highWater = 7; // Another writer.
      return action === "prepare";
    };
    const result = await run({ ...empty(), services: next().services.filter((s) => s.service === shop) });
    expect(result.outcome).not.toBe("deployed");
    expect(puts().filter((p) => p.action === "prepare")).toHaveLength(1);
  });

  it("does not wait when nothing was promoted in the run", async () => {
    fake.seed(old());
    fake.statusFails = true;
    expect(await run(old())).toMatchObject({ outcome: "failed" });
    fake.statusFails = false;
    expect(await run(old())).toMatchObject({ outcome: "unchanged" });
    expect(slept).toEqual([]);
  });

  it("is bounded on real timers even when the clock does not advance", async () => {
    vi.useFakeTimers();
    try {
      const window = createPropagation(() => 0);
      window.open();
      const failed = window.settled(async () => { throw new Error("old version"); }).then(() => "settled", (e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(PROPAGATION_WAIT_MS);
      expect(await failed).toBe("old version");
    } finally { vi.useRealTimers(); }
  });
});

describe("a slot that never activated", () => {
  /** shop active at generation 1, and a generation 2 slot the Worker prepared and then withdrew (never activated). */
  function withdrawn() {
    const original = old(), dead = next().services.find((s) => s.service === shop)!;
    fake.seed({ ...original, services: [...original.services, dead] });
    fake.slots.set(shop, { highWater: 2, active: original.services.find((s) => s.service === shop)! });
    return { original, dead };
  }
  /** A store keyed by configHash, as the coordinator's: the same node config gets the same token. */
  const sameToken = (bound: Map<string, string>) => ({ verifier: async (service: string, node: string, generation: number, configHash: string) =>
    bound.get(configHash) ?? digestOf(service, node, generation) });

  it("lets a new generation bind the verifier a withdrawn slot still holds, and drops that slot's bindings", async () => {
    const { dead } = withdrawn();
    const bound = new Map(dead.nodes.filter((n) => n.version).map((n) => [n.configHash, digestOf(shop, n.node, 2)]));
    const result = await deploy(next(), { credentials: sameToken(bound) });
    expect(result.services.get(shop)).toMatchObject({ state: "prepared", generation: 3 });
    const keys = fake.served!.upload.verifiers.filter((k) => k.service === shop);
    expect(keys.filter((k) => k.generation === 2)).toEqual([]);
    for (const n of dead.nodes.filter((x) => x.version)) {
      // The active slot keeps its own bindings; the new generation binds the withdrawn slot's verifier.
      expect(keys.filter((k) => k.node === n.node).map((k) => [k.generation, k.sha256])).toEqual([[1, digestOf(shop, n.node, 1)], [3, digestOf(shop, n.node, 2)]]);
    }
  });

  it("never lets a changed node take the active slot's verifier, a withdrawn slot or not", async () => {
    withdrawn();
    const result = await deploy(next(), { credentials: { verifier: async (service, node) => digestOf(service, node, 1) } });
    expect(result.services.get(shop)).toMatchObject({ state: "refused", reason: "credentials" });
    expect(fake.uploads).toHaveLength(0);
  });

  it("never lets a re-added node take the revoked verifier its activated rollback slot still binds", async () => {
    const original = old(), installed = original.services.find((s) => s.service === shop)!;
    const removal: ServiceConfig = { ...structuredClone(installed), generation: 2, nodes: installed.nodes.filter((n) => n.node !== worker) };
    fake.seed({ ...original, services: [...original.services, removal] });
    expect(fake.slot(shop).active?.generation).toBe(2);
    const committed = new Map([[shop, fake.installed.get(fake.slot(shop).active!)!]]);
    const result = await deploy(old(), { committed, credentials: { verifier: async (service, node) => digestOf(service, node, 1) } });
    expect(result.services.get(shop)).toMatchObject({ state: "refused", reason: "credentials" });
    expect(fake.uploads).toHaveLength(0);
  });
});

describe("an unchanged member's beat at activation", () => {
  /** shop's worker node re-added after a committed removal: a cohort of one, and shop's own agent left unchanged. */
  async function reAdded(options: Partial<DeployDeps> = {}) {
    const original = old(), installed = original.services.find((s) => s.service === shop)!;
    const removal: ServiceConfig = { ...structuredClone(installed), generation: 2, nodes: installed.nodes.filter((n) => n.node !== worker) };
    fake.seed({ ...original, services: [...original.services, removal] });
    const committed = new Map([[shop, fake.installed.get(fake.slot(shop).active!)!]]);
    const run = await deploy(old(), { committed, ...options });
    expect(run.services.get(shop)).toMatchObject({ state: "prepared", generation: 3, cohort: [worker] });
    const candidate = fake.slot(shop).candidate!.entry;
    const beat = (node: string) => {
      const n = candidate.nodes.find((x) => x.node === node)!;
      expect(fake.beat(shop, node, 3, { version: n.version!, configHash: n.configHash }, fake.now, digestOf(shop, node, node === worker ? 3 : 2))).toBe(true);
    };
    const switched = { ...proof, switchedAt: fake.slot(shop).candidate!.preparedAt };
    fake.now++;
    beat(worker); // The cohort member proved its own beat before activating.
    return { run, beat, switched };
  }

  it("waits for an unchanged member's beat that arrives inside the window, then activates", async () => {
    const slept: number[] = [];
    let late: (() => void) | undefined;
    const { run, beat, switched } = await reAdded({ sleep: async (ms) => { slept.push(ms); fake.now += ms; if (slept.length === 3) late!(); } });
    late = () => beat(shop);
    await run.activate(worker, switched);
    expect(run.services.get(shop)).toMatchObject({ state: "activated", generation: 3 });
    expect(slept).toEqual([HEARTBEAT_POLL_MS, HEARTBEAT_POLL_MS, HEARTBEAT_POLL_MS]);
  });

  it("fails with the existing reason when no beat comes within the bound, and waits no longer", async () => {
    const slept: number[] = [], cap = Math.ceil(HEARTBEAT_DEADLINE_MS / HEARTBEAT_POLL_MS);
    // An unbounded wait fails here instead of hanging the suite.
    const { run, switched } = await reAdded({ sleep: async (ms) => { if (slept.push(ms) > cap) throw new Error("unbounded wait"); fake.now += ms; } });
    expect(await errorCode(run.activate(worker, switched))).toBe("heartbeat");
    expect(slept.every((ms) => ms <= HEARTBEAT_POLL_MS)).toBe(true);
    expect(slept.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(HEARTBEAT_DEADLINE_MS);
    expect(fake.slot(shop)).toMatchObject({ active: { generation: 2 }, candidate: { entry: { generation: 3 } } });
  });

  it("is bounded on real timers too, even when the clock does not advance", async () => {
    vi.useFakeTimers();
    try {
      const { run, switched } = await reAdded(); // The default sleep (setTimeout); fake.now never moves.
      const failed = errorCode(run.activate(worker, switched));
      await vi.advanceTimersByTimeAsync(HEARTBEAT_DEADLINE_MS);
      expect(await failed).toBe("heartbeat");
    } finally {
      vi.useRealTimers();
    }
  });

  it("never waits for staleness time cannot fix: a recent beat of another pair fails at once", async () => {
    const slept: number[] = [];
    const { run, switched } = await reAdded({ sleep: async (ms) => { slept.push(ms); fake.now += ms; } });
    const n = fake.slot(shop).candidate!.entry.nodes.find((x) => x.node === shop)!;
    expect(fake.beat(shop, shop, 3, { version: n.version!, configHash: "f".repeat(64) }, fake.now, digestOf(shop, shop, 2))).toBe(true);
    expect(await errorCode(run.activate(worker, switched))).toBe("heartbeat");
    expect(slept).toEqual([]);
  });

  it("treats a failed status read while waiting as a missed poll, not a failure", async () => {
    let polls = 0, late: (() => void) | undefined;
    const { run, beat, switched } = await reAdded({ sleep: async (ms) => {
      fake.now += ms;
      polls++;
      fake.statusFails = polls === 1; // The first poll's read fails.
      if (polls === 2) late!();
    } });
    late = () => beat(shop);
    await run.activate(worker, switched);
    expect(run.services.get(shop)).toMatchObject({ state: "activated", generation: 3 });
    expect(polls).toBe(2);
  });

  // infra-agent beats as soon as it starts and collects host metrics once a minute, so a fresh install's first beat names
  // no feature and its second one, 60 s later, does (measured on v0.1.1).
  it("waits for a just-installed member whose first beat does not name its features yet, then activates", async () => {
    const slept: number[] = [];
    let late: (() => void) | undefined;
    const { run, beat, switched } = await reAdded({ sleep: async (ms) => { slept.push(ms); fake.now += ms; if (slept.length === 12) late!(); } });
    beat(shop);
    fake.slot(shop).candidate!.heartbeats[worker]!.features = [];
    late = () => { beat(shop); beat(worker); };
    await run.activate(worker, switched);
    expect(run.services.get(shop)).toMatchObject({ state: "activated", generation: 3 });
    expect(slept.reduce((a, b) => a + b, 0)).toBe(60_000);
  });

  it("fails within the bound when a just-installed member never reports its features", async () => {
    const slept: number[] = [], cap = Math.ceil(HEARTBEAT_DEADLINE_MS / HEARTBEAT_POLL_MS);
    const { run, beat, switched } = await reAdded({ sleep: async (ms) => {
      if (slept.push(ms) > cap) throw new Error("unbounded wait");
      fake.now += ms; beat(shop); beat(worker);
      fake.slot(shop).candidate!.heartbeats[worker]!.features = [];
    } });
    beat(shop);
    fake.slot(shop).candidate!.heartbeats[worker]!.features = [];
    expect(await errorCode(run.activate(worker, switched))).toBe("heartbeat");
    expect(slept.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(HEARTBEAT_DEADLINE_MS);
    expect(fake.slot(shop)).toMatchObject({ active: { generation: 2 }, candidate: { entry: { generation: 3 } } });
  });

  it("never waits for a cohort member: a stale one fails at once", async () => {
    const slept: number[] = [];
    const { run } = await reAdded({ sleep: async (ms) => { slept.push(ms); fake.now += ms; } });
    expect(await errorCode(run.activate(worker, { bootId: "another-boot", switchedAt: proof.switchedAt }))).toBe("heartbeat");
    expect(slept).toEqual([]);
  });
});

describe("node clock skew", () => {
  it.each([
    [30_000, "activated"],
    [MAX_CLOCK_SKEW_MS, "activated"],
    [MAX_CLOCK_SKEW_MS + 1, "refused"],
  ] as const)("accepts candidate heartbeats stamped by a node clock up to the skew allowance ahead (%i ms)", async (ahead, outcome) => {
    fake.seed(old());
    const upgrade = await deploy(next());
    const entry = fake.slot(shop).candidate!.entry;
    fake.now++;
    for (const n of entry.nodes) fake.beat(shop, n.node, entry.generation, { version: n.version!, configHash: n.configHash }, fake.now + ahead);
    const switched = { ...proof, switchedAt: fake.slot(shop).candidate!.preparedAt + ahead }; // Same fast node clock.
    await upgrade.activate(shop, switched);
    if (outcome === "refused") {
      expect(await errorCode(upgrade.activate(worker, switched))).toBe("heartbeat");
      expect(fake.slot(shop).active?.generation).toBe(1);
      return;
    }
    await upgrade.activate(worker, switched);
    expect(upgrade.services.get(shop)).toMatchObject({ state: "activated", generation: 2 });
  });
});

describe("edge-only activation settlement", () => {
  const editedEdge = () => {
    const c = infra("live");
    c.monitoringProfiles["edge"]!.incident.recovery_minutes = 45;
    return { ...empty(), services: build(desiredOf(c), 2).services.filter((s) => s.service === blog) };
  };
  const nextSha = "e".repeat(40); // An edited proposal is always a newly approved commit.
  const journalOf = (storage: RolloutStorage, approved = sha) => openRolloutJournal(approved, [{ service: blog, nodes: [], storage }]);
  const run = (config: WorkerConfigV1, session: Awaited<ReturnType<typeof journalOf>>, approved = sha, options: Partial<DeployDeps> = {}) =>
    deploy(config, { journal: session.journal, committed: session.committed, approval: { sha: approved, head: async () => approved }, ...options });
  const activeHash = () => fake.installed.get(fake.slot(blog).active!);

  it("commits a verified edge-only activation through the journal so an edited proposal deploys next run", async () => {
    fake.seed(empty());
    const storage = memoryStorage();
    const run1 = await run(edge(), await journalOf(storage));
    expect(run1).toMatchObject({ outcome: "deployed" });
    expect(run1.services.get(blog)).toMatchObject({ state: "activated", generation: 1, cohort: [] });
    const reopened = await journalOf(storage, nextSha);
    expect(await reopened.journal.pending()).toEqual([]);
    expect([...reopened.committed]).toEqual([[blog, activeHash()]]);
    expect(await errorCode(run1.restore(blog))).toBe("restore-failed"); // A committed edge slot is never compensated.

    const run2 = await run(editedEdge(), reopened, nextSha);
    expect(run2).toMatchObject({ outcome: "deployed" });
    expect(run2.services.get(blog)).toMatchObject({ state: "activated", generation: 2 });
    const settled = await journalOf(storage, nextSha);
    expect(await settled.journal.pending()).toEqual([]);
    expect([...settled.committed]).toEqual([[blog, activeHash()]]);
    expect(puts().map((p) => p.action)).toEqual(["prepare", "activate", "prepare", "activate"]);
  });

  it("settles an edge-only activation an interrupted run left pending, only after the combined proposal validates", async () => {
    fake.seed(empty());
    const storage = memoryStorage();
    const first = await journalOf(storage);
    const interrupted = { ...first.journal, commitEdge: async (): Promise<never> => { throw Error("process stopped"); } };
    const run1 = await run(edge(), first, sha, { journal: interrupted });
    expect(run1).toMatchObject({ outcome: "failed", reason: "journal" });
    expect(run1.services.get(blog)?.state).toBe("activated");
    expect(fake.slot(blog).active?.generation).toBe(1);

    const restarted = await journalOf(storage);
    const [pending] = await restarted.journal.pending();
    expect(pending).toMatchObject({ service: blog, generation: 1, previous: null, hash: activeHash() });
    const refused = await run(edge(), restarted, sha, { preflight: () => false });
    expect(refused).toMatchObject({ outcome: "failed", reason: "preflight" });
    expect(await restarted.journal.pending()).toEqual([pending]); // A refused run does not touch the journal.

    const retried = await run(edge(), restarted);
    expect(retried.services.get(blog)).toMatchObject({ state: "unchanged", generation: 1 });
    const reopened = await journalOf(storage, nextSha);
    expect(await reopened.journal.pending()).toEqual([]);
    expect([...reopened.committed]).toEqual([[blog, pending!.hash]]);

    const run2 = await run(editedEdge(), reopened, nextSha);
    expect(run2).toMatchObject({ outcome: "deployed" });
    expect(run2.services.get(blog)).toMatchObject({ state: "activated", generation: 2 });
    const settled = await journalOf(storage, nextSha);
    expect(await settled.journal.pending()).toEqual([]);
    expect([...settled.committed]).toEqual([[blog, activeHash()]]);
    expect(puts().map((p) => p.action)).toEqual(["prepare", "activate", "prepare", "activate"]);
  });

  it("leaves an interrupted edge activation from an earlier approval to independent reconciliation", async () => {
    fake.seed(empty());
    const storage = memoryStorage();
    const first = await journalOf(storage);
    await run(edge(), first, sha, { journal: { ...first.journal, commitEdge: async () => "unknown" as const } });
    const moved = await journalOf(storage, nextSha);
    const result = await run(editedEdge(), moved, nextSha);
    expect(result).toMatchObject({ outcome: "refused" });
    expect(result.services.get(blog)).toMatchObject({ state: "activated", reason: "uncommitted" });
    expect(await moved.journal.pending()).toHaveLength(1);
    expect(puts().map((p) => p.action)).toEqual(["prepare", "activate"]);
  });

  it("never settles a recovered activation that has a host cohort", async () => {
    fake.seed(old());
    const first = await deploy(next()); fresh();
    await first.activate(shop, proof); await first.activate(worker, proof);
    expect(fake.pending.size).toBe(1);
    const replay = await deploy(next(), { committed: fake.committed });
    expect(replay.services.get(shop)).toMatchObject({ state: "activated", generation: 2 });
    expect(fake.pending.size).toBe(1); // Only the installer's cohort commit settles host members.
    expect(fake.committed.size).toBe(0);
  });
});

describe("activation journal", () => {
  it.each(["first activation", "new intent", "omitted service"])("reconstructs a post-activation crash from the journal: %s", async (scenario) => {
    const initial = scenario === "first activation";
    fake.seed(initial ? edge() : old());
    const before = fake.slot(shop).active;
    const first = await deploy(next()); fresh();
    await first.activate(shop, proof); await first.activate(worker, proof);
    const priorCalls = puts().length;
    const replay = await deploy(initial ? next() : scenario === "new intent" ? build(desiredOf(infra("shadow")), 3) : empty());
    expect(puts()).toHaveLength(priorCalls);
    expect(replay.services.get(shop)).toMatchObject({ generation: 2, state: "activated" });
    expect(replay.prepared(shop)).toBe(false);
    await replay.restore(worker);
    expect(puts().at(-1)).toMatchObject({ service: shop, generation: 2, action: "restore" });
    expect(fake.slot(shop).active).toEqual(before);
    expect(fake.pending.size).toBe(0);
  });

  it("requires the exact previous identity, including an explicit null predecessor, to authorize crash recovery", async () => {
    fake.seed(old()); const first = await deploy(next()); fresh();
    await first.activate(shop, proof); await first.activate(worker, proof);
    const row = fake.pending.get(shop);
    expect(row?.previous).toBe(1);
    for (const invalid of [{ previous: null, previousHash: null }, { previousHash: sha256("other") }, { hash: sha256("wrong") }]) {
      fake.pending.set(shop, { ...row!, ...invalid });
      expect((await deploy(retirement(3))).reason).toBe("verification");
      expect(fake.slot(shop).active?.generation).toBe(2);
    }
  });

  it("a late rollback callback cannot undo a cohort whose pending journal was already committed", async () => {
    fake.seed(old()); const first = await deploy(next()); fresh();
    await first.activate(shop, proof); await first.activate(worker, proof);
    fake.pending.delete(shop); // The inventory transaction committed this activation.
    expect(await errorCode(first.restore(shop))).toBe("restore-failed");
    expect(fake.slot(shop).active?.generation).toBe(2);
    expect(puts().map((p) => p.action)).toEqual(["prepare", "activate"]);
  });

  it("does not infer an empty journal from empty desired and deployed bindings", async () => {
    fake.seed(empty());
    fake.pending.set(shop, { service: shop, approvedSha: sha, generation: 2, previous: null, previousHash: null, hash: sha256("missing") });
    expect((await deploy(empty())).reason).toBe("verification");
    expect(fake.pending.has(shop)).toBe(true);
    expect(fake.events).toEqual([]);
  });

  it("refuses to dispatch without the write-ahead journal, including for edge-only services", async () => {
    fake.seed(empty());
    const journal = { ...fake.journal, begin: async () => { throw Error("unavailable"); } };
    expect((await deploy(edge(), { journal })).outcome).toBe("failed");
    expect(puts().map((p) => p.action)).toEqual(["prepare"]);
  });

  it("never auto-withdraws when a timed-out PUT commits after a GET still shows the candidate", async () => {
    fake.seed(empty()); fake.delayActivation = true;
    const first = await deploy(edge());
    expect(first.reason).toBe("activation-pending");
    expect(first.services.get(blog)?.state).toBe("activation-pending");
    expect(await errorCode(first.restore(blog))).toBe("activation-pending");
    expect(fake.pending.get(blog)).toMatchObject({ service: blog, generation: 1, previous: null, previousHash: null });
    // An intervening apply must not mistake an in-flight candidate for stale work.
    const replacement = edge(); replacement.services[0]!.hosts.pop();
    expect((await deploy(replacement)).reason).toBe("activation-pending");
    fake.finishActivation!();
    const [intent] = fake.pending.values();
    const confirmed = await deploy(edge());
    // The late commit is now verified: the edge-only row is settled as committed, never withdrawn.
    expect(confirmed.services.get(blog)).toMatchObject({ state: "unchanged", generation: 1 });
    expect(fake.pending.size).toBe(0);
    expect([...fake.committed]).toEqual([[blog, intent!.hash]]);
    expect(puts().map((p) => p.action)).toEqual(["prepare", "activate"]);
  });

  it.each(["status unavailable", "version unavailable", "version missing"])("keeps the no-compensation signal after restart: %s", async (fault) => {
    fake.seed(old()); const first = await deploy(next()); fresh();
    fake.beforeActivation = () => { fake.statusFails = true; };
    await first.activate(shop, proof);
    expect(await errorCode(first.activate(worker, proof))).toBe("activation-pending");
    const before = [...fake.events];
    const uploader = fault === "status unavailable" ? fake.uploader : { ...fake.uploader,
      serving: async () => { if (fault === "version missing") return undefined; throw Error("platform unavailable"); },
    };
    // Neither the new desired state nor an unavailable platform can identify this pending cohort.
    const restart = await deploy(empty(), { uploader });
    expect(restart).toMatchObject({ outcome: "failed", reason: "activation-pending" });
    expect(restart.services.get(shop)).toMatchObject({ generation: 2, state: "activation-pending" });
    expect(restart.prepared(worker)).toBe(false);
    expect(await errorCode(restart.restore(worker))).toBe("activation-pending");
    expect(await errorCode(restart.activate(shop, proof))).toBe("activation-pending");
    expect(fake.events).toEqual(before);
    expect(fake.pending.get(shop)?.generation).toBe(2);
    fake.statusFails = false;
    expect((await deploy(empty())).services.get(shop)?.state).toBe("activated");
  });

  it.each(["timeout", "status error", "malformed response"])("marks pending before an agent PUT and holds compensation on %s", async (fault) => {
    fake.seed(old()); const result = await deploy(next()); fresh();
    let during: unknown;
    fake.beforeActivation = () => {
      during = [result.services.get(shop)?.state, fake.pending.get(shop)?.generation];
      if (fault === "status error") fake.statusFails = true;
    };
    fake.delayActivation = fault === "timeout";
    if (fault === "malformed response") fake.falseOK = "activate";
    await result.activate(shop, proof);
    expect(await errorCode(result.activate(worker, proof))).toBe("activation-pending");
    if (fault !== "malformed response") expect(during).toEqual(["activation-pending", 2]);
    expect(result.services.get(shop)?.state).toBe("activation-pending");
    expect(await errorCode(result.activate(worker, proof))).toBe("activation-pending");
    expect(await errorCode(result.restore(shop))).toBe("activation-pending");
    expect(puts().map((p) => p.action)).toEqual(["prepare", "activate"]);
  });
});

describe("independent rollout holds", () => {
  it("carries frozen linked settings and the deployed key through unrelated retirement", async () => {
    fake.seed(old());
    const desired = desiredOf(infra("shadow", true));
    desired.droplets.find((d) => d.name === worker)!.monitoring!.settings.diagnostics.host_metrics = false;
    const config = build(desired, 2);
    config.services = config.services.filter((s) => s.service === shop);
    config.tombstones.push({ service: blog, generation: 2 });
    const result = await deploy(config, { holdOut: new Set([worker]) });
    expect(result.services.get(shop)).toMatchObject({ state: "unchanged", generation: 1, heldOut: [worker] });
    expect(result.services.get(blog)?.state).toBe("revoked");
    expect(puts().map((p) => p.action)).toEqual(["revoke"]);
    expect(candidateOf(shop)).toEqual(old().services.filter((s) => s.service === shop));
    expect(fake.served!.upload.verifiers.find((k) => k.node === worker)?.sha256).toBe(digestOf(shop, worker, 1));
  });

  it("isolates a held mode change from an unrelated activation and retirement", async () => {
    fake.seed(old());
    const config = next();
    config.services = config.services.filter((s) => s.service === shop);
    config.tombstones.push({ service: blog, generation: 2 });
    const other = edge().services[0]!;
    other.service = other.nodes[0]!.node = other.hosts[0]!.name = "separate.example.com";
    config.services.push(other);
    const result = await deploy(config, { holdOut: new Set([worker]) });
    expect(result.outcome).toBe("deployed");
    expect(result.services.get(shop)).toMatchObject({ state: "refused", reason: "held" });
    expect(result.services.get(blog)?.state).toBe("revoked");
    expect(result.services.get(other.service)?.state).toBe("activated");
    expect(puts().map((p) => p.service)).toEqual([blog, other.service, other.service]);
  });

  it("leaves a service it is not given exactly as it is, also with a held node in it (a removal's one-service proposal)", async () => {
    fake.seed(old());
    const before = fake.config().services.filter((s) => s.service === blog);
    const keys = () => fake.served!.upload.verifiers.filter((k) => k.service === blog);
    const blogKeys = keys();
    expect(before).toHaveLength(1);
    const config = next();
    config.services = config.services.filter((s) => s.service === shop);
    const result = await deploy(config, { holdOut: new Set([blog]) });
    expect(result.outcome).toBe("deployed");
    expect(result.services.get(shop)).toMatchObject({ state: "prepared", generation: 2 });
    expect(result.services.has(blog)).toBe(false);
    expect(puts().map((p) => [p.action, p.service])).toEqual([["prepare", shop]]);
    expect(fake.config().services.filter((s) => s.service === blog)).toEqual(before);
    expect(keys()).toEqual(blogKeys);
  });

  it("never relaxes global ownership validation for a local hold", async () => {
    fake.seed(old()); const conflict = next();
    conflict.services[0]!.generation = 2;
    conflict.services[0]!.hosts.push({ name: worker, zoneTag });
    const result = await deploy(conflict, { holdOut: new Set([worker]) });
    expect(result.reason).toBe("preflight");
    expect(fake.uploads).toHaveLength(0);
    expect(puts()).toEqual([]);
  });
});

describe("deployment recovery", () => {
  it("preserves the exact active and resumed keys, independent of today's credential lookup", async () => {
    fake.seed(old());
    const requests: number[] = [];
    const credentials = { verifier: async (s: string, n: string, g: number) => {
      requests.push(g); return g === 1 ? sha256("rotated") : digestOf(s, n, g);
    } };
    expect((await deploy(next(), { credentials })).prepared(shop)).toBe(true);
    expect(fake.served!.upload.verifiers).toContainEqual({ service: shop, node: worker, generation: 1, sha256: digestOf(shop, worker, 1) });
    expect((await deploy(next(8), { credentials })).services.get(shop)).toMatchObject({ state: "prepared", generation: 2 });
    expect(requests).toEqual([2, 2]);
    expect(puts().map((p) => p.action)).toEqual(["prepare"]);
  });

  it.each(["activeHash", "installed", "highWater"])("fails closed when %s is missing or contradicts the installed identity", async (field) => {
    fake.seed(old());
    fake.statusChange = (status) => { if (field === "activeHash") status[field] = "c".repeat(64); else delete status[field]; };
    expect((await deploy(next())).outcome).toBe("failed");
    expect(fake.uploads).toHaveLength(0);
  });

  it("refuses staged verifier drift before promotion; checks candidate hash even on no-upload resume", async () => {
    fake.seed(old());
    fake.stagedChange = (u) => { u.verifiers[0]!.sha256 = sha256("drift"); };
    expect((await deploy(next())).outcome).toBe("failed");
    expect(fake.events).toEqual(["upload"]);
    fake.stagedChange = undefined;
    await deploy(next());
    fake.statusChange = (status) => { if (status.candidate) Object.assign(status.candidate, { hash: sha256("drift") }); };
    expect((await deploy(next())).outcome).toBe("failed");
    expect(puts().map((p) => p.action)).toEqual(["prepare"]);
  });

  it("publishes a higher reviewed tombstone, verifies revoke, then removes bindings and retries cleanup", async () => {
    fake.seed(old());
    await deploy(empty());
    expect(fake.events).toEqual([]);
    expect((await deploy(retirement(1))).outcome).toBe("refused");
    fake.failUploadAt = 2;
    fake.lostReply = "revoke";
    expect((await deploy(retirement())).outcome).toBe("failed");
    expect(fake.events.slice(0, 4)).toEqual(["upload", "promote:version-1", `revoke:${shop}`, "upload"]);
    expect(fake.served!.upload.verifiers).toHaveLength(2);
    expect(fake.slot(shop)).toEqual({ highWater: 2 });
    fake.failUploadAt = undefined;
    expect((await deploy(retirement())).outcome).toBe("deployed");
    expect(fake.served!.upload.verifiers).toHaveLength(0);
    expect(fake.config().tombstones).toEqual(retirement().tombstones);
    expect(candidateOf(shop)).toEqual([]);
    expect(puts().map((p) => p.action)).toEqual(["revoke"]);
    expect((await deploy(retirement())).outcome).toBe("unchanged");
    // Tombstone-only services must still be observed. The old input gets a new generation only on re-add.
    fake.slot(shop).highWater = 5;
    const readd = await deploy(next());
    expect(readd.services.get(shop)).toMatchObject({ state: "prepared", generation: 6 });
  });

  it("resends a retirement's revoke while the live writer closes out its incident, then removes the bindings", async () => {
    fake.seed(old()); fake.revokeClosingOut = { [shop]: 3 };
    const slept: number[] = [];
    const result = await deploy(retirement(), { sleep: async (ms) => { slept.push(ms); fake.now += ms; } });
    expect(result.outcome).toBe("deployed");
    expect(result.services.get(shop)?.state).toBe("revoked");
    expect(slept).toEqual([CLOSE_OUT_RETRY_MS, CLOSE_OUT_RETRY_MS, CLOSE_OUT_RETRY_MS]);
    expect(puts().map((p) => p.action)).toEqual(["revoke", "revoke", "revoke", "revoke"]);
    expect(fake.slot(shop)).toEqual({ highWater: 2 });
    expect(fake.served!.upload.verifiers.filter((k) => k.service === shop)).toHaveLength(0);
  });

  it("contains a retirement still closing out after the bounded wait to its service; the next run resends it", async () => {
    fake.seed(old()); fake.revokeClosingOut = { [shop]: Number.POSITIVE_INFINITY };
    const both = { ...empty(), tombstones: [{ service: blog, generation: 2 }, { service: shop, generation: 2 }] };
    const slept: number[] = [];
    // blog lands at once; shop's writer is still closing out when the wait runs out.
    const result = await deploy(both, { sleep: async (ms) => { slept.push(ms); fake.now += ms; } });
    expect(result.outcome).toBe("deployed");
    expect(result.services.get(blog)?.state).toBe("revoked");
    expect(result.services.get(shop)).toMatchObject({ state: "failed", failure: "closing-out" });
    expect(slept.reduce((a, b) => a + b, 0)).toBe(CLOSE_OUT_WAIT_MS);
    // Still serving: its slot, tombstone and bindings stay; blog's bindings are removed.
    expect(fake.slot(shop).active?.generation).toBe(1);
    expect(fake.config().tombstones).toEqual(both.tombstones);
    expect(fake.served!.upload.verifiers.filter((k) => k.service === shop)).not.toHaveLength(0);
    expect(fake.served!.upload.verifiers.filter((k) => k.service === blog)).toHaveLength(0);
    fake.revokeClosingOut = {};
    const next = await deploy(both);
    expect(next.services.get(shop)?.state).toBe("revoked");
    expect(fake.served!.upload.verifiers).toHaveLength(0);
  });

  it("refuses at preflight a hostname another served service still holds, as one retiring later in the same apply would", async () => {
    // A hostname moved in one commit from a service being retired to another: the main pass runs before the retirement's
    // own pass, so the old owner still serves the name. The whole pass fails; once the retirement lands, a later apply deploys it.
    fake.seed(old());
    const config = next();
    config.services = config.services.filter((s) => s.service === shop);
    config.services[0]!.hosts.push(old().services.find((s) => s.service === blog)!.hosts[0]!);
    expect(await deploy(config)).toMatchObject({ outcome: "failed", reason: "preflight" });
    expect(puts()).toEqual([]);
    expect((await deploy({ ...retirement(), tombstones: [{ service: blog, generation: 2 }] })).services.get(blog)?.state).toBe("revoked");
    expect((await deploy(config)).services.get(shop)).toMatchObject({ state: "prepared", generation: 2 });
  });

  it("stops publishing a retirement's tombstone that never landed once the service is wanted again unchanged", async () => {
    fake.seed(old()); fake.revokeClosingOut = { [shop]: Number.POSITIVE_INFINITY };
    const slept: number[] = [];
    expect((await deploy(retirement(), { sleep: async (ms) => { slept.push(ms); fake.now += ms; } })).services.get(shop))
      .toMatchObject({ state: "failed", failure: "closing-out" });
    expect(fake.config().tombstones).toEqual(retirement().tombstones);
    // Reverted before the revoke landed: the same content is still active, so nothing is prepared, and the tombstone
    // goes, so the Worker withdraws the close-out and a late revoke can no longer land.
    const again = await deploy(old());
    expect(again.services.get(shop)).toMatchObject({ state: "unchanged", generation: 1 });
    expect(fake.config().tombstones).toEqual([]);
    expect(puts().filter((p) => p.action !== "revoke")).toEqual([]);
    // An earlier retirement's tombstone below the active generation stays (high-water reads on re-add).
    expect((await deploy(old())).outcome).toBe("unchanged");
  });

  it("never replays an uploaded slot below a stalled retirement's tombstone: the re-add deploys above it", async () => {
    fake.seed(old());
    // An update uploads generation 2 and fails before its prepare.
    fake.failure = "prepare";
    expect((await deploy(next())).outcome).toBe("failed");
    fake.failure = undefined;
    expect(candidateOf(shop).map((s) => s.generation)).toEqual([1, 2]);
    // Retired while its live writer closes out: tombstone 3 is published, the revoke never lands.
    fake.revokeClosingOut = { [shop]: Number.POSITIVE_INFINITY };
    expect((await deploy(retirement(3), { sleep: async (ms) => { fake.now += ms; } })).services.get(shop))
      .toMatchObject({ state: "failed", failure: "closing-out" });
    fake.revokeClosingOut = {};
    // Re-added with exactly generation 2's content: a fresh generation above the tombstone, never 2 under it.
    const readd = await deploy(next());
    expect(readd.services.get(shop)).toMatchObject({ state: "prepared", generation: 4 });
  });

  it("never prunes bindings if a revoke has not been verified", async () => {
    fake.seed(old()); fake.falseOK = "revoke";
    expect((await deploy(retirement())).outcome).toBe("failed");
    expect(fake.served!.upload.verifiers).toHaveLength(2);
    expect(fake.slot(shop).active?.generation).toBe(1);
    fake.falseOK = undefined;
    await deploy(retirement());
    expect(fake.slot(shop).active).toBeUndefined();
    expect(puts().map((p) => p.action)).toEqual(["revoke", "revoke"]);
  });

  it("retains omitted, refused and unsuccessfully withdrawn candidate keys for a retry", async () => {
    fake.seed(old()); await deploy(next());
    fake.failure = "restore";
    const rejected = next(3); delete rejected.services[1]!.routing;
    await deploy(rejected); await deploy(empty());
    expect(puts().map((p) => p.action)).toEqual(["prepare"]);
    const replacement = next(3); replacement.services[1]!.hosts.pop();
    expect((await deploy(replacement)).outcome).toBe("failed");
    // The replacement may be staged for preflight, but cannot serve until withdrawal is verified.
    expect(fake.served!.versionId).toBe("version-1");
    expect(candidateOf(shop).map((s) => s.generation)).toEqual([1, 2]);
    fake.failure = undefined;
    expect((await deploy(replacement)).prepared(shop)).toBe(true);
    expect(candidateOf(shop).map((s) => s.generation)).toEqual([1, 3]);
  });

  it("uses the combined Worker validator before any withdrawal, upload or promotion", async () => {
    fake.seed(old()); await deploy(next());
    const move = next(3);
    const moved = move.services[1]!.nodes.pop()!;
    move.services[0]!.nodes.push(moved);
    move.services[0]!.generation = 2;
    expect((await deploy(move)).reason).toBe("preflight");
    expect(fake.events).toEqual(["upload", "promote:version-1", `prepare:${shop}`]);
    expect((await deploy(move, { preflight: undefined })).outcome).toBe("failed");
    expect(puts()).toHaveLength(1);
  });

  it("retries the same published but unprepared generation and reconciles lost prepare and activation responses", async () => {
    fake.seed(old()); fake.failure = "prepare";
    const failed = await deploy(next());
    expect(failed.outcome).toBe("failed");
    expect(failed.services.get(shop)?.state).toBe("failed");
    fake.failure = undefined; fake.lostReply = "prepare";
    const resumed = await deploy(next());
    expect(resumed.prepared(shop)).toBe(true);
    expect(fake.uploads).toHaveLength(1);
    expect(puts().map((p) => p.generation)).toEqual([2, 2]);
    fake.lostReply = "activate"; fresh();
    await resumed.activate(shop, proof); await resumed.activate(worker, proof);
    expect(resumed.services.get(shop)?.state).toBe("activated");
    const replay = await deploy(next(3));
    expect(replay.services.get(shop)?.generation).toBe(2);
    expect(fake.uploads).toHaveLength(1);
    expect(candidateOf(shop).map((s) => s.generation)).toEqual([1, 2]);
    await replay.restore(shop);
    expect(fake.slot(shop).active!.generation).toBe(1);
  });

  it("retains the rollback pair across invocations until the installer commits the active identity", async () => {
    fake.seed(old()); const first = await deploy(next()); fresh();
    await first.activate(shop, proof); await first.activate(worker, proof);
    const third = build(desiredOf(infra("shadow")), 3);
    expect((await deploy(third)).outcome).toBe("refused");
    const active = fake.slot(shop).active!;
    expect((await deploy(third, { committed: new Map([[shop, fake.installed.get(active)!]]) })).prepared(shop)).toBe(true);
    expect(candidateOf(shop).map((s) => s.generation)).toEqual([2, 3]);
  });

  it("releases prior ownership for staged transfers only after the journal commits the replacement", async () => {
    fake.seed(old());
    const removed = next();
    removed.services[1]!.nodes.pop();
    const prepared = await deploy(removed); fresh();
    await prepared.activate(shop, proof);
    const move = structuredClone(removed);
    const node = next().services[1]!.nodes[1]!;
    move.services[0]!.nodes.push({ ...node, configHash: sha256("moved") });
    move.services[0]!.generation = 2;
    expect((await deploy(move)).reason).toBe("preflight");
    expect(candidateOf(shop).map((s) => s.generation)).toEqual([1, 2]);
    const committed = new Map([[shop, fake.installed.get(fake.slot(shop).active!)!]]);
    expect((await deploy(move, { committed })).prepared(worker)).toBe(true);
    expect(candidateOf(shop).map((s) => s.generation)).toEqual([2]);
  });

  it.each(["staging", undefined] as const)("requires staged retirement before a service changes environment to %s", async (environment) => {
    const config = infra("shadow");
    if (!environment) config.droplets = config.droplets.filter((d) => d.file.name !== worker);
    const initial = build(desiredOf(config), 1);
    fake.seed(initial);
    for (const d of config.droplets) if (d.file.swarm && environment) d.file.env = environment;
    const proposal = build(desiredOf(config), 2);
    // No file can leave env out, but a configuration published before env was required can.
    if (!environment) delete proposal.services[1]!.environment;
    expect(proposal.services[1]!.nodes).toEqual(initial.services[1]!.nodes); // no local hash change
    expect(proposal.services[1]!.environment).toBe(environment);
    const result = await deploy(proposal);
    expect(result.services.get(shop)).toMatchObject({ state: "refused", reason: "conflict" });
    expect(fake.uploads).toHaveLength(0);
    expect(puts()).toEqual([]);
  });

  it("does not withdraw an uncommitted first enrollment to repurpose its service in another environment", async () => {
    fake.seed(edge());
    expect((await deploy(old())).prepared(shop)).toBe(true);
    const proposal = old();
    proposal.services[1]!.environment = "staging";
    const result = await deploy(proposal);
    expect(result.services.get(shop)).toMatchObject({ state: "refused", reason: "conflict" });
    expect(puts().map((p) => p.action)).toEqual(["prepare"]);
  });

  it.each([
    // One shared rule with the uploader: the paging secrets are reserved even when no slot is live, since
    // the serving version may already carry them and every upload inherits what it carries.
    { active: "shadow", candidate: "shadow", count: 67, fixed: 14 },
    { active: "live", candidate: "shadow", count: 67, fixed: 14 },
    { active: "shadow", candidate: "live", count: 67, fixed: 14 },
  ] as const)("reserves all fixed bindings for $active → $candidate before any change", async ({ active, candidate, count, fixed }) => {
    // Each generation fits alone. Together the valid, chunked payload leaves exactly one fewer
    // binding than the new runtime needs. No agent or verifier lookup is needed for these roots.
    const agents = Array.from({ length: 8 }, (_, i) => `probe-${i}`.padEnd(200, "x"));
    function slot(mode: ServiceConfig["mode"], generation: number) {
      const s = edge().services[0]!;
      s.generation = generation; s.mode = mode;
      if (mode === "shadow") delete s.routing;
      s.hosts = Array.from({ length: count }, (_, i) => ({
        name: `host-${generation}${String(i).padStart(2, "0")}.example.com`, probeUserAgents: agents, zoneTag,
      }));
      return s;
    }
    const prior = slot(active, 1), proposed = slot(candidate, 2);
    const combined = { ...empty(), services: [prior, proposed] };
    const json = workerConfigJson(combined);
    const encoded = encodeWorkerBindings(json, "[]", fixed - 1);
    expect(Object.keys(encoded).length + fixed).toBe(65);
    expect(decodeWorkerBinding(encoded, "MONITORING_CONFIG")).toBe(json);
    expect(() => auth.trust({ ...encoded, OPERATOR_READ_SHA256: sha256(readToken), OPERATOR_WRITE_SHA256: sha256(writeToken) })).not.toThrow();
    expect(() => encodeWorkerBindings(json, "[]", fixed)).toThrow();

    const initial = { ...empty(), services: [prior] };
    fake.seed(initial);
    fake.failMigration = true; // Even a missing budget check cannot stage a version in this test.
    const desired = { ...empty(), services: [proposed] };
    const settled = { service: blog, generation: 1, hash: fake.installed.get(prior)!, previous: null, previousHash: null, approvedSha: sha };
    const committed = new Map([[blog, settled.hash]]);
    fake.pending.set(blog, structuredClone(settled));
    expect(await deploy(desired, { committed })).toMatchObject({ outcome: "failed", reason: "preflight" });
    expect(fake.events).toEqual([]);
    expect(puts()).toEqual([]);
    expect(fake.pending.get(blog)).toEqual(settled);

    // Once the complete proposal fits and the prior commit is still proven, the original row clears.
    expect((await deploy(initial, { committed })).outcome).toBe("unchanged");
    expect(fake.pending.size).toBe(0);

    // A pair already serving under an earlier contract needs no re-publication on an exact replay.
    fake.seed(combined);
    expect((await deploy(desired)).outcome).toBe("unchanged");
    expect(fake.events).toEqual([]);

    // At exactly 64 bindings preflight should accept the same pair and reach the offline guard.
    proposed.hosts.splice(-3);
    const fits = encodeWorkerBindings(workerConfigJson(combined), "[]", fixed);
    expect(Object.keys(fits).length + fixed).toBe(64);
    fake = new FakeWorker(); fake.seed({ ...empty(), services: [prior] }); fake.failMigration = true;
    expect((await deploy(desired)).reason).toBe("migration");
    expect(fake.events).toEqual([]);
  });

  it("clears only the original settled journal row after combined validation, never a replacement", async () => {
    const active = edge(); fake.seed(active);
    const hash = fake.installed.get(active.services[0]!)!;
    fake.pending.set(blog, { service: blog, generation: 1, hash, previous: null, previousHash: null, approvedSha: sha });
    const replacement = { service: blog, generation: 2, hash: sha256("newer"), previous: 1, previousHash: hash, approvedSha: sha };
    const desired = edge(); desired.services[0]!.hosts.pop();
    fake.failMigration = true;
    const result = await deploy(desired, { committed: new Map([[blog, hash]]), preflight: (env) => {
      const parsed: WorkerConfigV1 = JSON.parse(decodeWorkerBinding(env, "MONITORING_CONFIG"));
      if (parsed.services.length === 2) fake.pending.set(blog, replacement);
      return !!auth.trust(env);
    } });
    expect(result.reason).toBe("journal");
    expect(fake.pending.get(blog)).toEqual(replacement);
    expect(fake.events).toEqual([]);
    expect(puts()).toEqual([]);
  });

  describe("a change to the service's settings only", () => {
    const edited = () => { const edit = build(desiredOf(infra("shadow")), 2); edit.services[1]!.hosts.pop(); return edit; };
    /** Every agent beats its unchanged pair into the prepared generation. */
    const beats = (nodes: string[]) => {
      const candidate = fake.slot(shop).candidate!.entry;
      for (const node of nodes) {
        const n = candidate.nodes.find((x) => x.node === node)!;
        expect(fake.beat(shop, node, 2, { version: n.version!, configHash: n.configHash }, fake.now, digestOf(shop, node, 1))).toBe(true);
      }
    };

    it("waits for the agents to check in, and goes live in the same run", async () => {
      fake.seed(old());
      const slept: number[] = [];
      const result = await deploy(edited(), { waitForSettings: true, sleep: async (ms) => { slept.push(ms); fake.now += ms; if (slept.length === 2) beats([shop, worker]); } });
      expect(result.services.get(shop)).toMatchObject({ generation: 2, state: "activated", cohort: [] });
      expect(slept).toHaveLength(2);
    });

    it("names the agents that did not check in, after a bounded wait", async () => {
      fake.seed(old());
      const slept: number[] = [], cap = Math.ceil(HEARTBEAT_DEADLINE_MS / HEARTBEAT_POLL_MS);
      const result = await deploy(edited(), { waitForSettings: true, sleep: async (ms) => { if (slept.push(ms) > cap) throw new Error("unbounded wait"); fake.now += ms; beats([shop]); } });
      expect(result).toMatchObject({ outcome: "deployed" });
      expect(result.services.get(shop)).toMatchObject({ generation: 2, state: "prepared", waiting: { nodes: [worker] } });
    });

    it("says when the service's open incident is what refuses it, and leaves nothing pending", async () => {
      fake.seed(old());
      fake.openIncident = true;
      const result = await deploy(edited(), { waitForSettings: true, sleep: async (ms) => { fake.now += ms; beats([shop, worker]); } });
      expect(result).toMatchObject({ outcome: "deployed" }); // Contained: the other services of the run go ahead.
      expect(result.services.get(shop)).toMatchObject({ state: "prepared", waiting: "open-incident" });
      expect(fake.pending.size).toBe(0);
    });
  });

  it("retains the exact shared proofs on an edge-only edit and validates the chunked upload", async () => {
    fake.seed(old());
    const edit = build(desiredOf(infra("shadow")), 2); edit.services[1]!.hosts.pop();
    let checked: Record<string, string> = {};
    const result = await deploy(edit, { preflight: (env) => {
      checked = env;
      return !!auth.trust(env);
    } });
    expect(result.services.get(shop)).toMatchObject({ generation: 2, state: "prepared", cohort: [] });
    expect(checked.MONITORING_CONFIG_CHUNKS).toBeDefined();
    const upload = fake.uploads[0]!;
    expect(decodeWorkerBinding(checked, "MONITORING_CONFIG")).toBe(upload.config);
    expect(JSON.parse(decodeWorkerBinding(checked, "MONITORING_VERIFIERS"))).toEqual(upload.verifiers);
    for (const name of [shop, worker]) {
      expect(upload.verifiers.filter((k) => k.node === name).map((k) => k.sha256)).toEqual([digestOf(shop, name, 1), digestOf(shop, name, 1)]);
    }
  });

  it.each(["changed", "peer", "read", "write"])("refuses a colliding %s credential even with a permissive extra preflight", async (kind) => {
    fake.seed(old());
    const collision = { changed: digestOf(shop, shop, 1), peer: digestOf(shop, worker, 2), read: sha256(readToken), write: sha256(writeToken) }[kind]!;
    const result = await deploy(next(), { preflight: () => true, credentials: { verifier: async () => collision } });
    expect(result.outcome).toBe(kind === "changed" ? "refused" : "failed");
    expect(fake.uploads).toHaveLength(0);
    expect(puts()).toEqual([]);
  });

  it.each([undefined, "major.alert", "ALERT-MAJOR", routing.major.policyId])("rejects missing, unsafe and cross-model alert routing before upload (%s)", async (id) => {
    fake.seed(old());
    const config = next();
    Object.assign(config.services[1]!.routing!.minor, { alertSeverityId: id });
    const result = await deploy(config);
    expect(result.services.get(shop)).toMatchObject({ state: "refused", reason: "routing" });
    expect(fake.uploads).toHaveLength(0);
  });

  it("accepts idle Django with a fresh post-switch host proof, not duplicates or unknown features", async () => {
    fake.seed(old());
    const result = await deploy(next()); fresh();
    const beats = fake.slot(shop).candidate!.heartbeats;
    beats[shop]!.features = ["host_metrics"];
    await result.activate(shop, proof);
    // No feature yet is a starting agent, which is waited for: "an unchanged member's beat at activation".
    for (const invalid of [["host_metrics", "bogus"], ["host_metrics", "host_metrics"]]) {
      beats[worker]!.features = invalid;
      expect(await errorCode(result.activate(worker, proof))).toBe("heartbeat");
    }
    beats[worker]!.features = ["host_metrics"];
    expect(await errorCode(result.activate(worker, { ...proof, bootId: "wrong" }))).toBe("heartbeat");
    await result.activate(worker, proof);
    expect(result.services.get(shop)?.state).toBe("activated");
  });

  it.each([false, true])("resumes a published shadow pair over the real Worker wire (root rotation: %s)", async (rotate) => {
    const harness = fileURLToPath(new URL("../../monitoring-worker/test/runtime.ts", import.meta.url));
    interface Client {
      mf: { dispatchFetch: DeployDeps["operator"]["fetch"] };
      event(data: unknown, token: string): Promise<Response>;
      command(action: string, generation: number, service: string, proofs?: { node: string; bootId: string; switchedAt: number }[]): Promise<Response>;
      status(service: string): Promise<unknown>;
      control(action: string, at: number, data: undefined, service: string): Promise<unknown>;
      calls: unknown[];
    }
    const { runtime, start: clock, read, write, key } = await import(harness) as {
      start: number; read: string; write: string; key(name: string, generation: number): string;
      runtime(options: { bindings: Record<string, string>; unavailable: boolean }, run: (c: Client) => Promise<void>): Promise<void>;
    };
    const prior = old().services[1]!;
    const proposed = workerConfig(desiredOf(infra("shadow")), { monitoringIds: () => routing }, {
      zones: [{ id: zoneTag, name: "example.com" }], generations: new Map([[shop, 2], [blog, 1]]),
      credentialGenerations: new Map([[shop, rotate ? 2 : 1], [worker, 0]]),
    }).services[1]!;
    proposed.hosts.pop(); // edge-only change with both agents unchanged, or one rotated
    const manifest = { ...empty(), services: [prior, proposed] };
    fake.seed(manifest);
    const identity = (name: string, generation: number) => key(name, rotate && name === shop ? generation : 1);
    const upload = fake.served!.upload;
    for (const v of upload.verifiers) v.sha256 = sha256(identity(v.node, v.generation));
    const bindings = { ...encodeWorkerBindings(upload.config, JSON.stringify(upload.verifiers), 7),
      OPERATOR_READ_SHA256: sha256(read), OPERATOR_WRITE_SHA256: sha256(write) };
    await runtime({ bindings, unavailable: true }, async (c) => {
      let now = clock;
      const operator = { origin, readToken: read, writeToken: write, fetch: c.mf.dispatchFetch.bind(c.mf) };
      let raced = false;
      const journal = { ...fake.journal, begin: async (intent: PendingActivation) => {
        await fake.journal.begin(intent);
        if (!rotate || raced) return;
        raced = true; // Another boot replaces the checked beat between the final GET and PUT.
        await c.control("advance", ++now, undefined, shop);
        const { version, configHash } = proposed.nodes[0]!;
        const replacement = { v: 1, kind: "heartbeat", service: shop, node: shop, id: `beat-${now}`, at: now,
          payload: { version, configHash, bootId: "later-boot", features: ["host_metrics"], telemetryDrops: 0, recordingBytes: 0 } };
        expect((await c.event(replacement, identity(shop, 2))).status).toBe(200);
      } };
      const reconcile = () => deploy({ ...empty(), services: [proposed] }, { operator, journal, now: () => now });
      const beats = async (s: ServiceConfig) => {
        for (const { node, version, configHash } of s.nodes) {
          const data = { v: 1, kind: "heartbeat", service: shop, node, id: `beat-${now}`, at: now,
            payload: { version, configHash, bootId: proof.bootId, features: ["host_metrics"], telemetryDrops: 0, recordingBytes: 0 } };
          expect((await c.event(data, identity(node, s.generation))).status).toBe(200);
        }
      };
      await c.control("advance", clock - 1, undefined, shop);
      expect((await c.command("prepare", 1, shop)).status).toBe(200);
      await c.control("advance", clock, undefined, shop);
      await beats(prior);
      const installed = prior.nodes.map(({ node }) => ({ node, bootId: proof.bootId, switchedAt: clock - 1 }));
      expect((await c.command("activate", 1, shop, installed)).status).toBe(200);
      const result = await reconcile();
      expect(result.services.get(shop)).toMatchObject({ generation: 2, state: "prepared", cohort: rotate ? [shop] : [] });
      expect(await c.status(shop)).toMatchObject({ installed: true, highWater: 2, activeHash: fingerprint(prior, upload.verifiers),
        candidate: { hash: fingerprint(proposed, upload.verifiers), heartbeats: {} } });
      await c.control("advance", ++now, undefined, shop);
      await beats(proposed);
      const resumed = await reconcile();
      if (rotate) {
        expect(await errorCode(resumed.activate(shop, { bootId: "stale", switchedAt: clock }))).toBe("heartbeat");
        expect(await errorCode(resumed.activate(shop, { ...proof, switchedAt: clock }))).toBe("activation-refused");
        expect(await c.status(shop)).toMatchObject({ generation: 1, candidate: { generation: 2 } });
        expect(fake.pending.size).toBe(0);
        await resumed.activate(shop, { bootId: "later-boot", switchedAt: clock + 1 });
      }
      expect(resumed.services.get(shop)?.state).toBe("activated");
      expect(await c.status(shop)).toMatchObject({ generation: 2, candidate: null, activeHash: fingerprint(proposed, upload.verifiers) });
      if (rotate) {
        await resumed.restore(worker);
        expect(await c.status(shop)).toMatchObject({ generation: 1, highWater: 2, installed: true, activeHash: fingerprint(prior, upload.verifiers) });
      } else {
        // Zero cohort: the deployer settled the verified activation, so nothing may compensate it.
        expect(fake.pending.size).toBe(0);
        expect([...fake.committed]).toEqual([[shop, fingerprint(proposed, upload.verifiers)]]);
        expect(await errorCode(resumed.restore(worker))).toBe("restore-failed");
        expect(await c.status(shop)).toMatchObject({ generation: 2, candidate: null, activeHash: fingerprint(proposed, upload.verifiers) });
      }
      expect(fake.uploads).toHaveLength(0);
      expect(c.calls).toEqual([]);
    });
  });

  it("reports bootstrap, migration, edge activation and unverified rollback separately", async () => {
    expect((await deploy(edge())).reason).toBe("bootstrap");
    fake.seed(empty()); fake.rejectActivation = true;
    const rejected = await deploy(edge());
    expect(rejected).toMatchObject({ outcome: "failed", reason: "activation-refused" });
    expect(rejected.services.get(blog)?.state).toBe("prepared");
    expect(fake.pending.size).toBe(0);
    expect(puts().map((p) => p.action)).toEqual(["prepare", "activate"]);
    fake.failure = "restore";
    expect(await errorCode(rejected.restore(blog))).toBe("restore-failed");
    expect(fake.slot(blog).candidate).toBeDefined();
    fake = new FakeWorker(); fake.seed(old()); fake.failure = "rollback";
    const promote = fake.uploader.promote;
    fake.uploader.promote = async (id) => { await promote(id); fake.statusFails = true; };
    expect((await deploy(next())).reason).toBe("rollback-unverified");
  });

  describe("a live-to-shadow switch closing out open live incidents", () => {
    it("retries exactly the closing-out reply at a fixed interval, keeping the candidate, until the Worker activates", async () => {
      fake.seed(empty()); fake.closingOut = 3;
      const slept: number[] = [];
      const result = await deploy(edge(), { sleep: async (ms) => { slept.push(ms); fake.now += ms; } });
      expect(result).toMatchObject({ outcome: "deployed" });
      expect(result.services.get(blog)?.state).toBe("activated");
      expect(slept).toEqual([CLOSE_OUT_RETRY_MS, CLOSE_OUT_RETRY_MS, CLOSE_OUT_RETRY_MS]);
      expect(puts().map((p) => p.action)).toEqual(["prepare", "activate", "activate", "activate", "activate"]);
      expect(fake.slot(blog).candidate).toBeUndefined();
      expect(fake.slot(blog).active).toBeDefined();
      expect(fake.pending.size).toBe(0);
    });

    it("fails closed after the bounded wait: the candidate and the pending activation stay, and nothing restores it", async () => {
      fake.seed(empty()); fake.closingOut = Number.POSITIVE_INFINITY;
      const slept: number[] = [];
      const result = await deploy(edge(), { sleep: async (ms) => { slept.push(ms); fake.now += ms; } });
      expect(result).toMatchObject({ outcome: "failed", reason: "activation-pending" });
      expect(result.services.get(blog)?.state).toBe("activation-pending");
      expect(slept.reduce((a, b) => a + b, 0)).toBe(CLOSE_OUT_WAIT_MS);
      expect(puts().map((p) => p.action)).toEqual(["prepare", ...Array(1 + CLOSE_OUT_WAIT_MS / CLOSE_OUT_RETRY_MS).fill("activate")]);
      expect(fake.slot(blog).candidate).toBeDefined();
      expect(fake.pending.size).toBe(1);
      expect(await errorCode(result.restore(blog))).toBe("activation-pending");
      expect(puts().map((p) => p.action)).not.toContain("restore");
    });

    it("bounds the wait by elapsed time when each attempt is slow", async () => {
      fake.seed(empty()); fake.closingOut = Number.POSITIVE_INFINITY;
      let started: number | undefined;
      fake.beforeActivation = () => { started ??= fake.now; fake.now += 25_000; };
      const result = await deploy(edge(), { sleep: async (ms) => { fake.now += ms; } });
      expect(result).toMatchObject({ outcome: "failed", reason: "activation-pending" });
      expect(puts().filter((p) => p.action === "activate")).toHaveLength(5);
      expect(fake.now - started!).toBeLessThanOrEqual(CLOSE_OUT_WAIT_MS + CLOSE_OUT_RETRY_MS + 25_000);
    });

    // The real switch: mode is in every node's config hash, so the installer's last cohort proof activates.
    it("retries the installer's cohort activation of a live service switching to shadow", async () => {
      fake.seed(next()); fake.closingOut = 3;
      const slept: number[] = [];
      const shadow = await deploy(build(desiredOf(infra("shadow")), 3), { sleep: async (ms) => { slept.push(ms); fake.now += ms; } });
      expect(shadow.services.get(shop)).toMatchObject({ state: "prepared", generation: 3, cohort: [shop, worker] });
      fresh();
      await shadow.activate(shop, proof);
      await shadow.activate(worker, proof);
      expect(shadow.services.get(shop)).toMatchObject({ state: "activated", generation: 3 });
      expect(slept).toEqual([CLOSE_OUT_RETRY_MS, CLOSE_OUT_RETRY_MS, CLOSE_OUT_RETRY_MS]);
      expect(fake.slot(shop).active?.generation).toBe(3);
      expect(fake.pending.size).toBe(1); // Left for the installer's cohort commit.
    });

    it("holds the installer's cohort activation after the bounded wait, never restoring the candidate", async () => {
      fake.seed(next()); fake.closingOut = Number.POSITIVE_INFINITY;
      const shadow = await deploy(build(desiredOf(infra("shadow")), 3), { sleep: async (ms) => { fake.now += ms; } });
      fresh();
      await shadow.activate(shop, proof);
      expect(await errorCode(shadow.activate(worker, proof))).toBe("activation-pending");
      expect(shadow.services.get(shop)?.state).toBe("activation-pending");
      expect(fake.slot(shop)).toMatchObject({ active: { generation: 2 }, candidate: { entry: { generation: 3 } } });
      expect(fake.pending.size).toBe(1);
      expect(await errorCode(shadow.restore(shop))).toBe("activation-pending");
      expect(puts().map((p) => p.action)).not.toContain("restore");
    });

    // After a timed-out close-out, the next run resends the very same activation instead of freezing.
    const timedOut = async (config: () => WorkerConfigV1, nodes: string[]) => {
      fake.closingOut = Number.POSITIVE_INFINITY;
      const first = await deploy(config(), { sleep: async (ms) => { fake.now += ms; } });
      if (nodes.length) {
        fresh();
        for (const node of nodes.slice(0, -1)) await first.activate(node, proof);
        expect(await errorCode(first.activate(nodes.at(-1)!, proof))).toBe("activation-pending");
      } else expect(first).toMatchObject({ outcome: "failed", reason: "activation-pending" });
      expect(fake.pending.size).toBe(1);
      return puts().filter((p) => p.action === "activate").length;
    };

    it("resends a timed-out edge activation on the next run of the same approval, and settles it", async () => {
      fake.seed(empty());
      const sent = await timedOut(edge, []);
      fake.closingOut = 2;
      const slept: number[] = [];
      const next = await deploy(edge(), { sleep: async (ms) => { slept.push(ms); fake.now += ms; } });
      expect(next).toMatchObject({ outcome: "deployed" });
      expect(puts().filter((p) => p.action === "activate")).toHaveLength(sent + 3);
      expect(slept).toEqual([CLOSE_OUT_RETRY_MS, CLOSE_OUT_RETRY_MS]);
      expect(fake.slot(blog).candidate).toBeUndefined();
      expect(fake.pending.size).toBe(0);
      expect([...fake.committed.keys()]).toEqual([blog]);
    });

    it("stays activation-pending when the resent activation times out again, never discarding the candidate", async () => {
      fake.seed(empty());
      const sent = await timedOut(edge, []);
      const next = await deploy(edge(), { sleep: async (ms) => { fake.now += ms; } });
      expect(next).toMatchObject({ outcome: "failed", reason: "activation-pending" });
      expect(puts().filter((p) => p.action === "activate").length).toBeGreaterThan(sent);
      expect(fake.slot(blog).candidate).toBeDefined();
      expect(fake.pending.size).toBe(1);
      expect(puts().map((p) => p.action)).not.toContain("restore");
    });

    const later = { approval: { sha: "e".repeat(40), head: async () => "e".repeat(40) } };
    it("never resends under a different approval that does not desire that same slot: the pending activation stays a refusal to proceed", async () => {
      fake.seed(empty());
      const sent = await timedOut(edge, []);
      fake.closingOut = 0;
      for (const resendable of [undefined, () => false]) {
        const moved = await deploy(edge(), { ...later, ...(resendable ? { resendable } : {}), sleep: async (ms) => { fake.now += ms; } });
        expect(moved).toMatchObject({ outcome: "failed", reason: "activation-pending" });
      }
      expect(puts().filter((p) => p.action === "activate")).toHaveLength(sent);
      expect(fake.pending.size).toBe(1);
    });

    it("resends under a later approval that desires the very same slot, and leaves its settlement to the caller (another approval's row)", async () => {
      fake.seed(empty());
      const sent = await timedOut(edge, []);
      fake.closingOut = 0;
      const asked: string[] = [];
      const moved = await deploy({ ...empty() }, { ...later, sleep: async (ms) => { fake.now += ms; },
        resendable: (service, entry) => { asked.push(service); return entry.service === blog; } });
      expect(asked).toEqual([blog]);
      expect(puts().filter((p) => p.action === "activate")).toHaveLength(sent + 1);
      expect(fake.slot(blog).candidate).toBeUndefined();
      expect(moved.services.get(blog)).toMatchObject({ state: "activated" });
      // The row is another approval's: the deployer never commits it itself (settleLanded does, on its readback).
      expect(fake.pending.size).toBe(1);
      expect(moved.outcome).not.toBe("failed");
    });

    it("activates a pending row that has no journaled proofs with the caller's evidence-built proofs, and keeps the row on a refusal", async () => {
      fake.seed(empty());
      await timedOut(edge, []);
      const row = (await fake.journal.pending())[0]!;
      // As if no close-out proofs were journaled (the run stopped before the activation request).
      const { closeOutProofs: _dropped, ...unproven } = row;
      fake.pending.set(blog, unproven);
      fake.closingOut = 0;
      fake.rejectActivation = true;
      // As in production, the proposal leaves the pending service out (the caller holds it): the refusal is contained
      // to it, its row kept and its slots carried, while another service's change goes ahead.
      const shopOnly = { ...empty(), services: next().services.filter((s) => s.service === shop) };
      const before = fake.config().services.filter((s) => s.service === blog);
      const refused = await deploy(shopOnly, { recovered: new Map([[blog, []]]), sleep: async (ms) => { fake.now += ms; } });
      expect(refused.outcome).toBe("deployed");
      expect(refused.services.get(blog)).toMatchObject({ state: "activation-pending" });
      expect(refused.services.get(shop)).toMatchObject({ state: "prepared" });
      expect(fake.config().services.filter((s) => s.service === blog)).toEqual(before);
      expect(fake.pending.size).toBe(1); // Never cleared: the members' switch stays journaled.
      // Asked to change the pending service itself, a refused resend still stops the whole pass.
      expect(await deploy(edge(), { recovered: new Map([[blog, []]]), sleep: async (ms) => { fake.now += ms; } }))
        .toMatchObject({ outcome: "failed", reason: "activation-pending" });
      expect(fake.pending.size).toBe(1);
      fake.rejectActivation = false;
      const resent = await deploy(edge(), { recovered: new Map([[blog, []]]), sleep: async (ms) => { fake.now += ms; } });
      expect(resent).toMatchObject({ outcome: "deployed" });
      expect(fake.slot(blog).candidate).toBeUndefined();
      expect(fake.pending.size).toBe(0); // The same approval's edge row, settled on the readback.
    });

    it.each([
      ["the request is lost before it lands", "dropRequest", false],
      ["the reply is lost after it lands", "lostReply", true],
    ] as const)("contains a resend whose response is lost (%s) to its own service: the row kept, the others deploy", async (_name, loss, landed) => {
      fake.seed(empty());
      const sent = await timedOut(edge, []);
      fake.closingOut = 0;
      fake[loss] = "activate";
      const shopOnly = { ...empty(), services: next().services.filter((s) => s.service === shop) };
      const contained = await deploy(shopOnly, { ...later, sleep: async (ms) => { fake.now += ms; },
        resendable: (service) => service === blog });
      // The resend was sent, once, and its answer never came back.
      expect(puts().filter((p) => p.action === "activate")).toHaveLength(sent + 1);
      expect(contained.outcome).not.toBe("failed");
      expect(contained.services.get(shop)).toMatchObject({ state: "prepared" });
      expect(contained.services.get(blog)).toMatchObject({ state: landed ? "activated" : "activation-pending" });
      // Never settled by the deployer, never restored: the row stays for the caller's readback.
      expect(fake.pending.size).toBe(1);
      expect(fake.slot(blog).candidate === undefined).toBe(landed);
      expect(puts().map((p) => p.action)).not.toContain("restore");
    });

    it("contains an unresendable pending activation to its own service: the others deploy, its slots carried byte for byte", async () => {
      fake.seed(empty());
      await timedOut(edge, []);
      fake.closingOut = 0;
      const before = fake.config().services.filter((s) => s.service === blog);
      const keys = (service: string) => fake.served!.upload.verifiers.filter((k: VerifierMaterial) => k.service === service);
      const blogKeys = keys(blog);
      const shopOnly = { ...empty(), services: next().services.filter((s) => s.service === shop) };
      const contained = await deploy(shopOnly, { ...later, sleep: async (ms) => { fake.now += ms; } });
      expect(contained.outcome).toBe("deployed");
      expect(contained.services.get(blog)).toMatchObject({ state: "activation-pending" });
      expect(contained.services.get(shop)).toMatchObject({ state: "prepared" });
      expect(fake.config().services.filter((s) => s.service === blog)).toEqual(before);
      expect(keys(blog)).toEqual(blogKeys);
      expect(fake.slot(blog).candidate).toBeDefined();
      expect(fake.pending.size).toBe(1);
      expect(puts().map((p) => p.action)).not.toContain("restore");
      // Asked to change the pending service itself, the whole pass still refuses.
      expect(await deploy(edge(), { ...later, sleep: async (ms) => { fake.now += ms; } })).toMatchObject({ outcome: "failed", reason: "activation-pending" });
    });

    it("clears the row on a definite refusal of the resend (a node rebooted while waiting), so later runs proceed", async () => {
      fake.seed(empty());
      await timedOut(edge, []);
      fake.closingOut = 0; fake.rejectActivation = true; // The recorded boot no longer matches: a plain 409.
      const refused = await deploy(edge(), { sleep: async (ms) => { fake.now += ms; } });
      expect(refused).toMatchObject({ outcome: "failed", reason: "activation-refused" });
      expect(fake.pending.size).toBe(0);
      expect(fake.slot(blog).candidate).toBeDefined(); // Refused, not withdrawn by the resend.
      fake.rejectActivation = false;
      expect(await deploy(edge(), { sleep: async (ms) => { fake.now += ms; } })).toMatchObject({ outcome: "deployed" });
      expect([...fake.committed.keys()]).toEqual([blog]);
    });

    it("contains a definite refusal of the resend to its service when the proposal leaves it out: the row cleared, the others deploy", async () => {
      fake.seed(empty());
      await timedOut(edge, []);
      fake.closingOut = 0; fake.rejectActivation = true;
      const before = fake.config().services.filter((s) => s.service === blog);
      const shopOnly = { ...empty(), services: next().services.filter((s) => s.service === shop) };
      const contained = await deploy(shopOnly, { sleep: async (ms) => { fake.now += ms; } });
      expect(contained.outcome).toBe("deployed");
      expect(contained.services.get(blog)).toMatchObject({ state: "failed", failure: "activation-refused" });
      expect(contained.services.get(shop)).toMatchObject({ state: "prepared" });
      expect(fake.config().services.filter((s) => s.service === blog)).toEqual(before);
      expect(fake.pending.size).toBe(0);
    });

    it("reports a pending row whose candidate was withdrawn (the Worker restored the previous slot) as restored, not as settled", async () => {
      fake.seed(empty());
      await timedOut(edge, []);
      fake.closingOut = 0;
      delete fake.slot(blog).candidate; // Withdrawn: the previous slot still serves.
      const shopOnly = { ...empty(), services: next().services.filter((s) => s.service === shop) };
      const result = await deploy(shopOnly, { sleep: async (ms) => { fake.now += ms; } });
      expect(result.outcome).toBe("deployed");
      expect(result.services.get(blog)).toMatchObject({ state: "restored" });
      expect(fake.pending.size).toBe(0);
    });

    it("contains a pending row inconsistent with the serving Worker to its service when the proposal leaves it out", async () => {
      fake.seed(empty());
      await timedOut(edge, []);
      fake.closingOut = 0;
      const row = fake.pending.get(blog)!;
      fake.pending.set(blog, { ...row, hash: "e".repeat(64) }); // Not the slot the Worker serves or holds.
      const before = fake.config().services.filter((s) => s.service === blog);
      const shopOnly = { ...empty(), services: next().services.filter((s) => s.service === shop) };
      const contained = await deploy(shopOnly, { sleep: async (ms) => { fake.now += ms; } });
      expect(contained.outcome).toBe("deployed");
      expect(contained.services.get(blog)).toMatchObject({ state: "activation-pending", failure: "verification" });
      expect(contained.services.get(shop)).toMatchObject({ state: "prepared" });
      expect(fake.config().services.filter((s) => s.service === blog)).toEqual(before);
      expect(fake.pending.get(blog)).toMatchObject({ hash: "e".repeat(64) });
      // Asked to change that service, the whole pass still stops.
      expect(await deploy(edge(), { sleep: async (ms) => { fake.now += ms; } })).toMatchObject({ outcome: "failed", reason: "verification" });
    });

    it("never resends for a service held out after the timeout", async () => {
      fake.seed(empty());
      const sent = await timedOut(edge, []);
      fake.closingOut = 0;
      const held = await deploy(edge(), { holdOut: new Set([blog]), sleep: async (ms) => { fake.now += ms; } });
      expect(held).toMatchObject({ outcome: "failed", reason: "activation-pending" });
      expect(puts().filter((p) => p.action === "activate")).toHaveLength(sent);
      expect(fake.pending.size).toBe(1);
    });

    it("resends a timed-out cohort activation on the next run, leaving the cohort commit to the installer", async () => {
      fake.seed(next());
      const sent = await timedOut(() => build(desiredOf(infra("shadow")), 3), [shop, worker]);
      fake.closingOut = 1;
      const again = await deploy(build(desiredOf(infra("shadow")), 3), { sleep: async (ms) => { fake.now += ms; } });
      expect(puts().filter((p) => p.action === "activate")).toHaveLength(sent + 2);
      expect(again.services.get(shop)).toMatchObject({ state: "activated", generation: 3 });
      expect(fake.slot(shop).active?.generation).toBe(3);
      expect(fake.pending.size).toBe(1); // The installer's cohort commit settles the host members.
    });

    it("treats any other 409 as a refusal, without waiting", async () => {
      fake.seed(empty()); fake.rejectActivation = true;
      const slept: number[] = [];
      const result = await deploy(edge(), { sleep: async (ms) => { slept.push(ms); } });
      expect(result).toMatchObject({ outcome: "failed", reason: "activation-refused" });
      expect(slept).toEqual([]);
    });
  });

  it("never undoes an edge activation that succeeded with a lost response", async () => {
    fake.seed(empty()); fake.lostReply = "activate";
    const result = await deploy(edge());
    expect(result.services.get(blog)?.state).toBe("activated");
    expect(puts().map((p) => p.action)).toEqual(["prepare", "activate"]);
  });

  it("rechecks the approved head after awaited status and before activation", async () => {
    fake.seed(old()); const result = await deploy(next()); fresh();
    await result.activate(shop, proof);
    fake.afterRead = () => { head = "e".repeat(40); };
    expect(await errorCode(result.activate(worker, proof))).toBe("stale-approval");
    expect(puts().map((p) => p.action)).toEqual(["prepare"]);
  });

  it("requires durable installer proof, exact boot, post-switch time, and features, even after resume", async () => {
    fake.seed(old()); const first = await deploy(next()); fresh();
    await first.activate(shop, proof);
    const result = await deploy(next(), { sleep: async (ms) => { fake.now += ms; } });
    expect(await errorCode(result.activate(worker))).toBe("proof");
    await result.activate(worker, proof);
    expect(puts().map((p) => p.action)).toEqual(["prepare"]);
    expect(await errorCode(result.activate(shop, { ...proof, bootId: "older-boot" }))).toBe("heartbeat");
    expect(await errorCode(result.activate(shop, { ...proof, switchedAt: fake.now }))).toBe("heartbeat");
    fake.slot(shop).candidate!.heartbeats[shop]!.features = [];
    expect(await errorCode(result.activate(shop, proof))).toBe("heartbeat");
    expect(fake.slot(shop).active!.generation).toBe(1);
  });

  it("does not report restored until the exact prior slot is observed", async () => {
    fake.seed(old()); const result = await deploy(next());
    fake.falseOK = "restore";
    expect(await errorCode(result.restore(shop))).toBe("restore-failed");
    expect(result.services.get(shop)?.state).not.toBe("restored");
    fake.falseOK = undefined;
    await result.restore(shop);
    expect(result.services.get(shop)?.state).toBe("restored");
  });

  it("pins canonical DNS outside checkout-controlled routes and rejects non-apply clients", async () => {
    fake.seed(old());
    for (const pin of ["https://operator.example.net.", "https://127.0.0.1", "https://[::1]", "https://localhost", "https://other.example.net"]) {
      const operator = { ...deps().operator, origin: pin };
      const pinnedOrigin = pin.includes("other.") ? origin : pin;
      expect(await errorCode(deploy(next(), { operator, pinnedOrigin }))).toBe("origin");
    }
    expect(await errorCode(deploy(next(), { declaredHostnames: ["OPERATOR.EXAMPLE.NET."] }))).toBe("origin");
    const desired = desiredOf(infra("live"));
    desired.droplets[0]!.spec.allow.tunnel.push({ route: "operator.example.net", who: [], port: { from: 443, to: 443, protocol: "tcp", raw: "443" } });
    const { declaredHostnames: names } = rolloutInputs(desired, { inventory });
    expect(names.has("ssh-shop.example.com")).toBe(true);
    // A Worker file's hostname is declared too, and one that only the base's file has: it is detached after monitoring.
    const claimed = (name: string) => rolloutInputs({ ...desired, droplets: [], workers: [{ name, source: `workers/${name}.yaml`, frozen: false, ownerEmails: [],
      hosts: [{ hostname: "operator.example.net", zone: "example.net", role: "main", path: "hostname", access: [] }] }] }, { inventory }).declaredHostnames;
    expect(await errorCode(deploy(next(), { declaredHostnames: claimed("site-web") }))).toBe("origin");
    expect(WORKER_SCRIPT).toBe(MONITORING_WORKER);
    expect(claimed(MONITORING_WORKER).has("operator.example.net")).toBe(true);
    for (const frozen of [false, true]) {
      const file = { name: "site-web", repo: "https://github.com/example-org/app", owners: ["owners"], proxies: [], hostnames: ["operator.example.net"], access: [], frozen };
      expect(declaredHostnames({ ...desired, droplets: [], workers: [], baseWorkers: [{ source: "workers/site-web.yaml", file }] })).toEqual(new Set(["operator.example.net"]));
    }
    expect(await errorCode(deploy(next(), { declaredHostnames: names }))).toBe("origin");
    expect(await errorCode(deploy(next(), { mode: "check" as "apply" }))).toBe("mode");
    expect(fake.requests).toHaveLength(0);
  });

  it("keeps the DNS denylist and approved SHA fixed across retries and in-flight reads", async () => {
    fake.seed(old());
    const declaredHostnames = ["operator.example.net"].values();
    const guarded = createWorkerDeployer(deps({ declaredHostnames }));
    for (let i = 0; i < 2; i++) expect(await errorCode(guarded.deployWorker(source, next()))).toBe("origin");
    const approval = { sha, head: async () => head };
    fake.afterRead = () => { approval.sha = head = "e".repeat(40); };
    expect((await deploy(next(), { approval })).reason).toBe("stale-approval");
    expect(fake.uploads).toHaveLength(0);
  });

  it("cancels overlong operator bodies without reading them to completion", async () => {
    fake.seed(old()); let cancelled = false, reads = 0;
    const fetch = async () => new Response(new ReadableStream({
      pull(ctrl) { if (++reads === 10) ctrl.close(); else ctrl.enqueue(new Uint8Array(128 * 1024)); },
      cancel() { cancelled = true; },
    }));
    expect((await deploy(next(), { operator: { ...deps().operator, fetch } })).outcome).toBe("failed");
    expect(cancelled).toBe(true);
  });
});

describe("deployWorker", () => {
  it("failed_deploy_keeps_previous_version", async () => {
    const previous = build(desiredOf(infra("shadow")), 1);
    fake.seed(previous);
    fake.remember();
    fake.failMigration = true;
    const next = build(desiredOf(infra("live")), 2);
    const result = await createWorkerDeployer(deps()).deployWorker(source, next);
    expect(result).toMatchObject({ outcome: "failed", reason: "migration" });
    expect(fake.served!.versionId).toBe("version-0");
    expect(puts()).toEqual([]);
    expect(result.prepared(shop)).toBe(false);
    expect(await errorCode(result.activate(shop))).toBe("not-prepared");
    expect(fake.slot(shop).active!.generation).toBe(1);

    // A promoted version that cannot serve the previous generation is rolled back before any prepare.
    fake.failMigration = false;
    fake.statusFails = false;
    const promote = fake.uploader.promote;
    fake.uploader.promote = async (id) => { await promote(id); if (id !== "version-0") fake.statusFails = true; else fake.statusFails = false; };
    const second = await createWorkerDeployer(deps()).deployWorker(source, next);
    expect(second).toMatchObject({ outcome: "failed", reason: "verification" });
    expect(fake.events.filter((e) => e.startsWith("promote")).at(-1)).toBe("promote:version-0");
    expect(fake.served!.versionId).toBe("version-0");
    expect(puts()).toEqual([]);
  });

  it("prepares before any install and swaps modes only for a complete service cohort", async () => {
    fake.seed(build(desiredOf(infra("shadow")), 1));
    const next = build(desiredOf(infra("live")), 2);
    const result = await createWorkerDeployer(deps()).deployWorker(source, next);
    expect(result.outcome).toBe("deployed");
    expect(result.services.get(shop)).toMatchObject({ generation: 2, state: "prepared", cohort: [shop, worker], heldOut: [] });
    expect(result.services.get(blog)).toMatchObject({ generation: 1, state: "unchanged" });
    expect(result.prepared(shop) && result.prepared(worker)).toBe(true);
    expect(result.prepared(blog)).toBe(false);

    // The installer runs only after deployWorker resolved, node by node.
    const entry = next.services.find((s) => s.service === shop)!;
    const linked = entry.nodes.find((n) => n.node === worker)!;
    for (const node of entry.nodes) {
      fake.events.push(`install:${node.node}`);
      fake.now += minute / 2;
      expect(fake.beat(shop, node.node, 2, { version: node.version!, configHash: node.configHash })).toBe(true);
      // The linked agent already beats, but the installer has not confirmed its readiness yet.
      if (node.node === shop) fake.beat(shop, worker, 2, { version: linked.version!, configHash: linked.configHash });
      await result.activate(node.node, proof);
      // The first node alone never activates the live generation, even with fresh heartbeats from both.
      if (node.node === shop) {
        expect(puts().filter((p) => p.action === "activate")).toEqual([]);
        expect(fake.slot(shop).active!.mode).toBe("shadow");
      }
    }
    expect(fake.events.indexOf("prepare:shop.example.com")).toBeLessThan(fake.events.indexOf(`install:${shop}`));
    expect(fake.events.indexOf("upload")).toBeLessThan(fake.events.indexOf("prepare:shop.example.com"));
    expect(puts().filter((p) => p.action === "activate")).toEqual([{ v: 1, action: "activate", service: shop, generation: 2,
      proofs: [{ node: shop, ...proof }, { node: worker, ...proof }] }]);
    expect(fake.slot(shop).active).toMatchObject({ generation: 2, mode: "live" });
    expect(result.services.get(shop)!.state).toBe("activated");
  });

  it("never activates a live generation without verified policy refs", async () => {
    fake.seed(build(desiredOf(infra("shadow")), 1));
    const next = build(desiredOf(infra("live")), 2);
    delete next.services.find((s) => s.service === shop)!.routing;
    const result = await createWorkerDeployer(deps()).deployWorker(source, next);
    expect(result.services.get(shop)).toMatchObject({ state: "refused", reason: "routing" });
    expect(candidateOf(shop).map((s) => s.generation)).toEqual([1]);
    expect(puts()).toEqual([]);
    expect(result.prepared(shop)).toBe(false);
    expect(await errorCode(result.activate(shop))).toBe("not-prepared");
  });

  it("rejects an untrusted or PR-declared operator origin before any request", async () => {
    const config = build(desiredOf(infra("shadow")), 1);
    for (const bad of ["http://operator.example.net", "https://user:pw@operator.example.net", "https://operator.example.net/v1",
      "https://operator.example.net?x=1", "https://operator.example.net:8443", "https://shop.example.com", "not a url"]) {
      const deployer = () => createWorkerDeployer(deps({ operator: { origin: bad, readToken, writeToken, fetch: fake.fetch } }));
      let code: string | undefined;
      try { await deployer().deployWorker(source, config); } catch (e) { code = (e as WorkerDeployError).code; }
      expect(code).toBe("origin");
    }
    // A hostname the reviewed checkout declares can be repointed by a pull request: never an operator target.
    const declared = createWorkerDeployer(deps({ declaredHostnames: ["operator.example.net"] }));
    expect(await errorCode(declared.deployWorker(source, config))).toBe("origin");
    expect(fake.requests).toEqual([]);
    expect(fake.uploads).toEqual([]);
  });

  it("never activates on a stale approval or a pre-upgrade heartbeat", async () => {
    fake.seed(build(desiredOf(infra("shadow")), 1));
    const next = build(desiredOf(infra("live")), 2);
    head = "c".repeat(40);
    const stale = await createWorkerDeployer(deps()).deployWorker(source, next);
    expect(stale).toMatchObject({ outcome: "refused", reason: "stale-approval" });
    expect(fake.uploads).toEqual([]);

    head = sha;
    const result = await createWorkerDeployer(deps()).deployWorker(source, next);
    const entry = next.services.find((s) => s.service === shop)!;
    const [root, linked] = entry.nodes;
    const old = build(desiredOf(infra("shadow")), 1).services.find((s) => s.service === shop)!.nodes;
    // Pre-upgrade: the candidate token reports the old version and hash, or a beat before preparation.
    fake.beat(shop, root!.node, 2, { version: root!.version!, configHash: old[0]!.configHash });
    fake.beat(shop, linked!.node, 2, { version: linked!.version!, configHash: linked!.configHash }, start - minute);
    await result.activate(root!.node, proof);
    expect(await errorCode(result.activate(linked!.node, proof))).toBe("heartbeat");
    expect(puts().filter((p) => p.action === "activate")).toEqual([]);
    expect(result.services.get(shop)!.state).toBe("prepared");

    // Fresh matching beats, but the approved head moved on: still no activation.
    fake.now += minute;
    fake.beat(shop, root!.node, 2, { version: root!.version!, configHash: root!.configHash });
    fake.beat(shop, linked!.node, 2, { version: linked!.version!, configHash: linked!.configHash });
    head = "d".repeat(40);
    expect(await errorCode(result.activate(linked!.node, proof))).toBe("stale-approval");
    expect(puts().filter((p) => p.action === "activate")).toEqual([]);
    expect(fake.slot(shop).active!.generation).toBe(1);
  });

  it("restores the generation and its matching credential on failure", async () => {
    const previous = build(desiredOf(infra("shadow")), 1);
    fake.seed(previous);
    const next = build(desiredOf(infra("live")), 2);
    const result = await createWorkerDeployer(deps()).deployWorker(source, next);
    // The serving generation's node credentials stay deployed beside the candidate's, sent apart from the config.
    const upload = fake.uploads.at(-1)!;
    expect(upload.verifiers.filter((v) => v.node === worker).map((v) => v.generation).sort()).toEqual([1, 2]);
    expect(upload.config).not.toContain(digestOf(shop, worker, 1));
    expect(upload.config).not.toContain("sha256");
    for (const r of fake.requests) expect(r.body).not.toContain(digestOf(shop, worker, 2));

    const entry = next.services.find((s) => s.service === shop)!;
    fake.now++;
    for (const n of entry.nodes) fake.beat(shop, n.node, 2, { version: n.version!, configHash: n.configHash });
    for (const n of entry.nodes) await result.activate(n.node, proof);
    expect(fake.slot(shop).active!.generation).toBe(2);

    // The worker node then fails its readiness: the installer rolls it back and the Worker follows.
    await result.restore(worker);
    expect(puts().at(-1)).toEqual({ v: 1, action: "restore", service: shop, generation: 2 });
    expect(fake.slot(shop).active!.generation).toBe(1);
    expect(result.services.get(shop)!.state).toBe("restored");
    // The rolled-back agent's previous token still authenticates against the restored generation.
    const old = previous.services.find((s) => s.service === shop)!.nodes[1]!;
    expect(fake.beat(shop, worker, 1, { version: old.version!, configHash: old.configHash })).toBe(true);
    expect(await errorCode(result.activate(worker))).toBe("not-prepared");

    // Restoring a candidate that never activated just withdraws it.
    const again = build(desiredOf(infra("live")), 3);
    const second = await createWorkerDeployer(deps()).deployWorker(source, again);
    await second.restore(shop);
    expect(fake.slot(shop).candidate).toBeUndefined();
    expect(fake.slot(shop).active!.generation).toBe(1);
  });

  it("treats a 409 history-budget response as a clean refusal", async () => {
    fake.seed(build(desiredOf(infra("shadow")), 1));
    const next = build(desiredOf(infra("live")), 2);
    fake.prepareStatus = 409;
    const result = await createWorkerDeployer(deps()).deployWorker(source, next);
    expect(result.outcome).toBe("refused");
    expect(result.services.get(shop)).toMatchObject({ state: "refused", reason: "conflict" });
    expect(result.prepared(shop)).toBe(false);
    expect(fake.slot(shop).active!.generation).toBe(1);

    // Known to exceed the budget: refused before upload, the serving generation untouched.
    fake.prepareStatus = undefined;
    const wide = structuredClone(next);
    const s = wide.services.find((x) => x.service === shop)!;
    s.hosts = Array.from({ length: 12 }, (_, i) => ({ name: `brand-${i}.example.com`, zoneTag }));
    s.nodes[0]!.settings.checks.http_unavailable!.duration_minutes = 1440;
    const before = fake.uploads.length;
    const refused = await createWorkerDeployer(deps()).deployWorker(source, wide);
    expect(refused.services.get(shop)).toMatchObject({ state: "refused", reason: "history-budget" });
    expect(fake.uploads.length === before || !fake.uploads.at(-1)!.config.includes("brand-0")).toBe(true);
    expect(puts().filter((p) => p.action === "prepare" && p.generation === 2).length).toBe(1);
  });

  it("combines the serving generation with the candidate, at most two per service", async () => {
    fake.seed(build(desiredOf(infra("shadow")), 1));
    // An interrupted earlier rollout left generation 5 of another layout prepared: withdrawn first.
    const prior = build(desiredOf(infra("live")), 5);
    prior.services.find((s) => s.service === shop)!.hosts.pop();
    await createWorkerDeployer(deps()).deployWorker(source, prior);
    expect(fake.slot(shop).candidate!.entry.generation).toBe(5);
    const result = await createWorkerDeployer(deps()).deployWorker(source, build(desiredOf(infra("live")), 6));
    expect(puts().filter((p) => p.generation === 5).map((p) => p.action)).toEqual(["prepare", "restore"]);
    expect(result.services.get(shop)).toMatchObject({ generation: 6, state: "prepared" });
    expect(candidateOf(shop).map((s) => s.generation)).toEqual([1, 6]);
    expect(candidateOf(blog).map((s) => s.generation)).toEqual([1]);

    // A service no longer in the candidate keeps its serving generation until it is retired.
    const shopOnly = { ...build(desiredOf(infra("live")), 6), services: build(desiredOf(infra("live")), 6).services.filter((x) => x.service === shop) };
    await createWorkerDeployer(deps()).deployWorker(source, shopOnly);
    expect(candidateOf(blog).map((s) => s.generation)).toEqual([1]);

    // Nothing changed: no upload, no command.
    const uploads = fake.uploads.length, commands = puts().length;
    const unchanged = await createWorkerDeployer(deps()).deployWorker(source, shopOnly);
    expect(unchanged.outcome).toBe("unchanged");
    expect([fake.uploads.length, puts().length]).toEqual([uploads, commands]);
  });

  it("holds incompatible mode changes and removals without dropping a frozen agent's existing coverage", async () => {
    fake.seed(build(desiredOf(infra("shadow")), 1));
    for (const desired of [desiredOf(infra("live", true)), desiredOf(infra("live"), [shop, blog])]) {
      const { holdOut } = rolloutInputs(desired, { inventory });
      expect([...holdOut]).toEqual([worker]);
      const result = await deploy(next(), { holdOut });
      expect(result.services.get(shop)).toMatchObject({ state: "refused", reason: "held" });
      expect((await deploy(retirement(), { holdOut })).outcome).toBe("refused");
    }
    const optOut = desiredOf(infra("live", true));
    delete optOut.droplets.find((d) => d.name === worker)!.monitoring;
    expect(rolloutInputs(optOut, { inventory }).holdOut.has(worker)).toBe(true);
    expect(fake.uploads).toHaveLength(0);
    expect(puts()).toEqual([]);
  });

  it("can omit unserved frozen linked agents but never a missing service root", async () => {
    fake.seed(empty());
    const result = await deploy(next(), { holdOut: new Set([worker]) });
    expect(result.services.get(shop)).toMatchObject({ state: "prepared", cohort: [shop], heldOut: [worker] });
    expect(candidateOf(shop)[0]!.nodes.map((n) => n.node)).toEqual([shop]);
    fake = new FakeWorker(); fake.seed(empty());
    expect((await deploy(next(), { holdOut: new Set([shop]) })).services.get(shop)?.reason).toBe("held");
  });

  it("is inert when neither desired nor deployed monitoring exists", async () => {
    const result = await createWorkerDeployer(deps()).deployWorker(source, { v: 1, services: [], tombstones: [] });
    expect(result.outcome).toBe("unchanged");
    expect([fake.uploads, fake.requests, fake.events]).toEqual([[], [], []]);
    fake.seed(empty());
    const emptyRunner = createWorkerDeployer(deps());
    expect((await emptyRunner.deployWorker("d".repeat(40), empty())).outcome).toBe("unchanged");
    expect(fake.uploads).toHaveLength(0);
  });

  it("takes credential generations from the same agent inventory as planAgents", () => {
    const desired = desiredOf(infra("live"));
    const { credentialGenerations } = rolloutInputs(desired, { inventory });
    expect([...credentialGenerations]).toEqual([[shop, 1], [worker, 0]]);
    const config = build(desired, 2);
    for (const d of desired.droplets.filter((x) => x.monitoring?.version)) {
      const node = config.services.find((s) => s.service === shop)!.nodes.find((n) => n.node === d.name)!;
      expect(node.configHash).toBe(targetOf(d.monitoring!, inventory.get(d.name)).configHash);
    }
  });
});
