// Synthetic data only: example zones, fake ids and digests; no network, credentials or deployment.
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildDesired, type DesiredState } from "../../src/core/desired.js";
import type { InfraConfig } from "../../src/core/model.js";
import type { ObservedDroplet } from "../../src/core/observed.js";
import type { RoutingIds } from "../../src/oneuptime/refs.js";
import { configHash, type ConfigHashInput } from "../../src/monitoring/canonical.js";
import type { Settings } from "../../src/monitoring/types.js";
import { resolveMonitoring } from "../../src/monitoring/resolve.js";
import {
  desiredEdgeContent, HISTORY_BUDGET, historyBytes, serviceContent, workerConfig, WorkerConfigError, workerConfigJson,
  type ServiceConfig, type VerifierMaterial, type WorkerConfigInputs, type WorkerConfigV1,
} from "../../src/monitoring/worker-config.js";
import v1 from "../fixtures/monitoring/v1.json" with { type: "json" };

// The Worker's own parser and budget, imported read-only at runtime. A computed specifier keeps the
// Worker's Cloudflare-only globals out of this package's typecheck; Vitest transpiles it like any test import.
const workerSource = (file: string) => fileURLToPath(new URL(`../../monitoring-worker/src/${file}`, import.meta.url));
interface WorkerAuth {
  trust(env: Record<string, string>): {
    deployments: Array<ServiceConfig & { verifiers: Record<string, string> }>;
    names: Set<string>;
    tombstones: WorkerConfigV1["tombstones"];
  };
}
interface WorkerStorage { HISTORY_BUDGET: number; historyBytes(d: ServiceConfig): number }
const auth = (await import(workerSource("auth.ts"))) as WorkerAuth;
const storage = (await import(workerSource("storage.ts"))) as WorkerStorage;

const shop = "shop.example.com", blog = "blog.example.com", worker = "worker-1.example.com";
const zone = { com: "0123456789abcdef0123456789abcdef", eu: "fedcba9876543210fedcba9876543210", org: "00112233445566778899aabbccddeeff" };
const tokenId = "00000000-0000-4000-8000-000000000106";
const origin = "https://origin.untrusted.example.net:8443";
const golden = v1.hashCases[0]!.input as ConfigHashInput;
const edgeSettings: Settings = {
  checks: { http_unavailable: { enabled: true, severity: "critical", duration_minutes: 3 } },
  diagnostics: {},
  incident: { recovery_minutes: 30 },
};
const routing: RoutingIds = {
  critical: { severityId: "00000000-0000-4000-8000-000000000301", alertSeverityId: "alert-critical", policyId: "00000000-0000-4000-8000-000000000201" },
  major: { severityId: "00000000-0000-4000-8000-000000000302", alertSeverityId: "alert-major", policyId: "00000000-0000-4000-8000-000000000202" },
  minor: { severityId: "00000000-0000-4000-8000-000000000303", alertSeverityId: "alert-minor", policyId: "00000000-0000-4000-8000-000000000203" },
};

function infra(): InfraConfig {
  const base = { repo: "https://github.com/example-org/app", env: "prod" as const, frozen: false, ssh: ["owners"], owners: ["owners"], allow: { ip: [], droplet: [], tunnel: [] } };
  const web = (hostnames: string[]) => ({ origin, hostnames, access: [{ path: "/", who: ["everyone"] }] });
  return {
    account: {
      cloudflare: { zones: ["example.com", "eu.example.com", "example.org"], tunnels: {}, service_tokens: { "infra-monitoring": tokenId },
        account_id: "synthetic-account", staff_policy_id: "", team_domain: "https://team.example.com",
        guards: { max_deletes: 0, max_delete_fraction: 0, max_tunnel_deletes: 0, allow_emptying_tunnels: false, max_worker_deletes: 0 }, protect_worker_previews: false },
      digitalocean: { regions: { prod: "nyc1", staging: "nyc1", internal: "nyc1" } },
      github: { infra_repo: "", ssh_config_branch: "", ssh_config_file: "", snapshot_branch: "" },
      email_domain: "example.com", groups: { owners: ["person@example.com"] }, external_people: [], ip_groups: {}, ssh_config: { title: "", user: "" },
      monitoring: { agent: { version: "1.2.3" } },
      oneuptime: { mode: "apply", url: "https://status.example.com", project_id: "synthetic-project", team_id: "" },
    },
    profiles: {},
    monitoringProfiles: {
      web: { name: "web", ...structuredClone(golden.settings) },
      edge: { name: "edge", ...structuredClone(edgeSettings) },
    },
    agentReleases: { "1.2.3": { version: "1.2.3", sha256: { "linux-amd64": "c".repeat(64) } } },
    droplets: [
      { source: `droplets/${shop}.yaml`, file: { ...base, name: shop, swarm: { cluster: "shop", role: "manager", encrypted_overlay: false },
        web: web(["shop.eu.example.com", "example.org"]), monitoring: { profile: "web", mode: "shadow", workloads: ["shop/web", "shop/tasks"] } } },
      { source: `droplets/${worker}.yaml`, file: { ...base, name: worker, swarm: { cluster: "shop", role: "worker", encrypted_overlay: false },
        monitoring: { profile: "web", mode: "shadow", service: shop, workloads: ["shop/tasks"] } } },
      { source: `droplets/${blog}.yaml`, file: { ...base, name: blog, web: web([]), monitoring: { profile: "edge", mode: "live" } } },
      { source: "droplets/plain.example.com.yaml", file: { ...base, name: "plain.example.com", web: web([]) } },
    ],
    workers: [],
  };
}

function desiredOf(config = infra()): DesiredState {
  const observed: ObservedDroplet[] = config.droplets.map(({ file }, id) => ({
    id, name: file.name, status: "active", region: "nyc1", tags: [], privateIpv4: `10.0.0.${id + 2}`, publicIpv4: `192.0.2.${id + 2}`,
  }));
  return buildDesired(config, observed);
}

const zones: WorkerConfigInputs["zones"] = [
  { id: zone.com, name: "example.com" }, { id: zone.eu, name: "eu.example.com" }, { id: zone.org, name: "example.org" },
];
function inputs(overrides: Partial<WorkerConfigInputs> = {}): WorkerConfigInputs {
  return {
    zones,
    generations: new Map([[shop, 7], [blog, 4]]),
    credentialGenerations: new Map([[shop, 0], [worker, 2]]),
    ...overrides,
  };
}
const ownerSetId = desiredOf().droplets[0]!.ownerSetId!;
const verified = { monitoringIds: (setId: string) => setId === ownerSetId ? structuredClone(routing) : undefined };

function verifiersFor(config: WorkerConfigV1): VerifierMaterial[] {
  return config.services.flatMap((s) => s.nodes.flatMap((n) => n.version
    ? [{ service: s.service, node: n.node, generation: s.generation, sha256: createHash("sha256").update(`synthetic:${s.service}:${n.node}:${s.generation}`).digest("hex") }]
    : []));
}
function trusted(config: WorkerConfigV1, verifiers = verifiersFor(config)) {
  return auth.trust({
    MONITORING_CONFIG: workerConfigJson(config), MONITORING_VERIFIERS: JSON.stringify(verifiers),
    OPERATOR_READ_SHA256: "e".repeat(64), OPERATOR_WRITE_SHA256: "f".repeat(64),
  });
}
function codes(run: () => unknown): string[] {
  try { run(); } catch (e) {
    expect(e).toBeInstanceOf(WorkerConfigError);
    return (e as WorkerConfigError).diagnostics.map((d) => d.code);
  }
  throw new Error("expected workerConfig to fail");
}
/** Reverse the key order at every depth; the content is unchanged. */
function reorder<T>(value: T): T {
  if (Array.isArray(value)) return value.map(reorder) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reorder(v)])) as T;
  return value;
}

describe("workerConfig", () => {
  it("config_is_deterministic_and_secret_free", () => {
    const desired = desiredOf();
    const config = workerConfig(desired, verified, inputs());
    const json = workerConfigJson(config);

    // The same reviewed data in another file, zone, key and map order publishes byte-identical config.
    const shuffled = infra();
    shuffled.droplets.reverse();
    shuffled.account.cloudflare.zones.reverse();
    shuffled.monitoringProfiles = reorder(shuffled.monitoringProfiles);
    const again = workerConfig(desiredOf(shuffled), verified, {
      zones: [...zones].reverse(), generations: new Map([[blog, 4], [shop, 7]]), credentialGenerations: new Map([[worker, 2], [shop, 0]]),
    });
    expect(workerConfigJson(again)).toBe(json);
    expect(JSON.stringify(again)).toBe(json);
    expect(JSON.stringify(config)).toBe(json);
    // Golden serialization of this synthetic checkout (reviewed: 2 services, root hash = T1 agent golden).
    expect(createHash("sha256").update(json).digest("hex")).toBe("f10228d4d41e01de0e1ba29ee06053b633255b43abfad56c858cf2a73d661ee4");

    // Exact smaller golden: an edge-only live service.
    const edgeOnly = { ...config, services: config.services.filter((s) => s.service === blog) };
    expect(workerConfigJson(edgeOnly)).toBe(
      `{"services":[{"environment":"prod","generation":4,"hosts":[{"name":"blog.example.com","zoneTag":"${zone.com}"}],"mode":"live","nodes":[{"configHash":"` +
      configHash({ v: 1, mode: "live", service: blog, node: blog, credentialGeneration: 0, workloads: [], settings: edgeSettings }) +
      `","node":"blog.example.com","settings":{"checks":{"http_unavailable":{"duration_minutes":3,"enabled":true,"severity":"critical"}},` +
      `"diagnostics":{},"incident":{"recovery_minutes":30}},"workloads":[]}],"routing":{"critical":{"alertSeverityId":"alert-critical",` +
      `"policyId":"${routing.critical.policyId}","severityId":"${routing.critical.severityId}"},"major":{"alertSeverityId":"alert-major",` +
      `"policyId":"${routing.major.policyId}","severityId":"${routing.major.severityId}"},"minor":{"alertSeverityId":"alert-minor",` +
      `"policyId":"${routing.minor.policyId}","severityId":"${routing.minor.severityId}"}},"service":"blog.example.com"}],"tombstones":[],"v":1}`,
    );

    // The agent golden shared with infra-agent: the root's hash is the T1 fixture value.
    const root = config.services.find((s) => s.service === shop)!.nodes[0]!;
    expect(root).toMatchObject({ node: shop, version: "1.2.3", configHash: v1.hashCases[0]!.configHash, workloads: ["shop/web", "shop/tasks"] });

    // No credentials, owners, origins, addresses or provider settings from the checkout or PR.
    const droplet = desired.droplets[0]!;
    for (const secret of [tokenId, "person@example.com", ownerSetId, droplet.ownerSetId!, origin, "untrusted", "10.0.0.", "192.0.2.", "synthetic-account",
      "team.example.com", "status.example.com", "synthetic-project", "nyc1", "sha256", "verifier", "token", "owner", "origin", "url"]) {
      expect(json).not.toContain(secret);
    }
    // A fresh copy: later edits to desired state cannot reach published config.
    droplet.monitoring!.settings.incident.recovery_minutes = 999;
    droplet.monitoring!.workloads.push("shop/other");
    expect(workerConfigJson(config)).toBe(json);
  });

  const jobs = { ...edgeSettings, name: "jobs", checks: { ...edgeSettings.checks, schedule_removed: { enabled: true, severity: "minor" } } } as const;
  const mail = "mail-engine.worker.internal", accountId = "8".repeat(32);
  /** infra() with a Worker that has two hostnames and shares the droplets' owners. */
  function withWorker(over = {}): InfraConfig {
    const input = infra();
    input.account.cloudflare.account_id = accountId;
    input.monitoringProfiles.jobs = structuredClone(jobs);
    input.workers = [{ source: "workers/mail-engine.yaml", file: { name: "mail-engine", repo: "https://github.com/example-org/app", owners: ["owners"], frozen: false,
      proxies: [], hostnames: ["www.example.org", "mail.eu.example.com"], access: [{ pattern: "*", rules: [{ path: "/", who: ["everyone"] }] }], monitoring: "jobs", ...over } }];
    return input;
  }
  const withMail = () => inputs({ generations: new Map([[shop, 7], [blog, 4], [mail, 3]]) });

  it("publishes a Worker service with account, one node without a version, and its hosts with zone tags", () => {
    const config = workerConfig(desiredOf(withWorker()), verified, withMail());
    expect(config.account).toBe(accountId);
    const published = config.services.find((s) => s.service === mail)!.nodes[0]!.configHash;
    expect(published).toMatch(/^[a-f0-9]{64}$/);
    expect(config.services.find((s) => s.service === mail)).toEqual({
      service: mail, generation: 3, mode: "live", routing,
      nodes: [{ node: mail, configHash: published, workloads: [], settings: { checks: jobs.checks, diagnostics: {}, incident: jobs.incident } }],
      hosts: [{ name: "mail.eu.example.com", zoneTag: zone.eu }, { name: "www.example.org", zoneTag: zone.org }],
    });
    expect(trusted(config).names).toContain(mail);
    // The droplets' services are exactly what they are without it.
    expect(config.services.filter((s) => s.service !== mail)).toEqual(workerConfig(desiredOf(), verified, inputs()).services);
    const slot = config.services.find((s) => s.service === mail)!;
    expect(desiredEdgeContent(mail, [...resolveMonitoring(withWorker()).workers.values()])).toBe(serviceContent(slot));
  });

  it("publishes no account without a Worker service, and the JSON is byte-identical to before", () => {
    const input = withWorker({ monitoring: undefined });
    const config = workerConfig(desiredOf(input), verified, inputs());
    expect(config).not.toHaveProperty("account");
    expect(createHash("sha256").update(workerConfigJson(config)).digest("hex")).toBe("f10228d4d41e01de0e1ba29ee06053b633255b43abfad56c858cf2a73d661ee4");
  });

  it("a Worker's hash covers its owners, a droplet's never does", () => {
    const other = (c: InfraConfig) => { c.account.groups.others = ["other@example.com"]; return c; };
    const content = (c: InfraConfig, service: string) => { const r = resolveMonitoring(c); return desiredEdgeContent(service, [...r.nodes.values(), ...r.workers.values()]); };
    expect(content(other(withWorker({ owners: ["others"] })), mail)).not.toBe(content(other(withWorker()), mail));
    const moved = other(withWorker());
    moved.droplets.find((d) => d.file.name === blog)!.file.owners = ["others"];
    expect(content(moved, blog)).toBe(content(infra(), blog));
  });

  it("names the Worker's file, and no droplet, when its service can't be built", () => {
    try {
      workerConfig(desiredOf(withWorker()), { monitoringIds: () => undefined }, withMail());
      throw new Error("expected workerConfig to fail");
    } catch (e) {
      const at = (e as WorkerConfigError).diagnostics.filter((d) => d.file === "workers/mail-engine.yaml");
      expect(at.map((d) => d.code)).toEqual(["monitoring-worker-routing"]);
      expect(at[0]).not.toHaveProperty("droplet");
    }
  });

  it("publishes only the reviewed root environment and never invents one", () => {
    const input = infra();
    // Linked deployments get their identity from the reviewed root.
    for (const d of input.droplets) if (d.file.swarm) d.file.env = "staging";
    const parsed = trusted(workerConfig(desiredOf(input), verified, inputs()));
    expect(parsed.deployments.find((d) => d.service === shop)).toMatchObject({ environment: "staging" });
    expect(parsed.deployments.find((d) => d.service === blog)).toMatchObject({ environment: "prod" });
    input.droplets.find((d) => d.file.name === blog)!.file.env = "internal";
    const live = trusted(workerConfig(desiredOf(input), verified, inputs())).deployments.find((d) => d.service === blog);
    expect(live).toMatchObject({ environment: "internal" });
  });

  it("keeps the reviewed environment from builder through Worker activation and exported pilot evidence", async () => {
    const harness = fileURLToPath(new URL("../../monitoring-worker/test/runtime.ts", import.meta.url));
    const { runtime, root, start, min, read, fixture } = await import(harness);
    // Minutes newer than the Worker's settling margin are never judged.
    const { SETTLE_MINUTES } = await import(fileURLToPath(new URL("../../monitoring-worker/src/edge.ts", import.meta.url))) as { SETTLE_MINUTES: number };
    const config = infra();
    const site = config.droplets.find((d) => d.file.name === blog)!;
    config.droplets = [site];
    site.file.name = root;
    site.file.env = "staging";
    site.file.monitoring = { profile: "edge", mode: "shadow" };
    config.account.cloudflare.zones = ["example.test"];
    config.monitoringProfiles.edge!.checks.http_unavailable!.duration_minutes = 1;
    const built = workerConfig(desiredOf(config), verified, inputs({ generations: new Map([[root, 1]]), zones: [{ name: "example.test", id: zone.com }] }));
    const bindings = { ...fixture([]), MONITORING_CONFIG: workerConfigJson(built) };
    await runtime({ bindings }, async (c: {
      activate(generation: number, names: string[]): Promise<void>;
      control(action: string, at: number, args: unknown[]): Promise<unknown>;
      send(path: string, method: string, token: string): Promise<{ json(): Promise<unknown> }>;
      calls: unknown[];
    }) => {
      await c.activate(1, []);
      const failure = { v: 1, kind: "edge", id: "edge:1", service: root, node: root, at: start + min,
        payload: { minute: start, quality: "complete", hosts: [
          { name: root, ok: 0, failed: 10, app4xx: 0, blocked: 0, rateLimited: 0, aborted: 0, topRoutes: [] },
        ] } };
      await c.control("edge", start + (1 + SETTLE_MINUTES) * min, [1, 1, { recent: [failure], baseline: [], issues: [] }]);
      const result = await (await c.send(`/v1/shadow?service=${root}`, "GET", read)).json();
      expect(result).toMatchObject({ coverage: { service: root, environment: "staging", from: start, through: start + min },
        records: [{ service: root, environment: "staging", pages: 1 }] });
      expect(c.calls).toEqual([]);
    });
  });

  it("config_contains_only_live_and_shadow_targets", () => {
    const desired = desiredOf();
    // A future or invalid mode is never published.
    const paused = structuredClone(desired);
    (paused.droplets.find((d) => d.name === blog)!.monitoring as { mode: string }).mode = "paused";
    const seen: string[] = [];
    const config = workerConfig(paused, { monitoringIds: (id) => { seen.push(id); return verified.monitoringIds(id); } }, inputs());
    expect(config.services.map((s) => s.service)).toEqual([shop]);
    // Shadow never asks for or carries routing, even when verified ids exist.
    expect(seen).toEqual([]);
    expect(config.services[0]).not.toHaveProperty("routing");

    const full = workerConfig(desired, verified, inputs());
    expect(full.services.map((s) => [s.service, s.mode, s.generation])).toEqual([[blog, "live", 4], [shop, "shadow", 7]]);
    expect(full.services.flatMap((s) => s.nodes.map((n) => n.node))).not.toContain("plain.example.com");
    expect(full.services[0]!.routing).toEqual(routing);
  });

  it("lets the root own hosts, edge settings and routing; linked nodes carry their own host settings", () => {
    const desired = desiredOf();
    const service = workerConfig(desired, verified, inputs()).services.find((s) => s.service === shop)!;
    // Root first, then the other approved hostnames; zone tags only from observed account zones, longest suffix wins.
    expect(service.hosts).toEqual([
      { name: shop, zoneTag: zone.com }, { name: "example.org", zoneTag: zone.org }, { name: "shop.eu.example.com", zoneTag: zone.eu },
    ]);
    expect(service.nodes.map((n) => n.node)).toEqual([shop, worker]);
    const linked = desired.droplets.find((d) => d.name === worker)!.monitoring!;
    expect(service.nodes[1]).toEqual({
      node: worker, version: "1.2.3", workloads: ["shop/tasks"], settings: linked.settings,
      configHash: configHash({ ...linked, v: 1, credentialGeneration: 2 }),
    });
    expect(service.nodes[1]!.settings.checks).not.toHaveProperty("http_unavailable");
    expect(service.nodes[1]!.settings.checks.flapping).toEqual(golden.settings.checks.flapping);

    // An edge-only root has no agent: no version, and its informational hash uses credential generation 0.
    const edge = workerConfig(desired, verified, inputs({ credentialGenerations: new Map([[shop, 0], [worker, 2], [blog, 9]]) }))
      .services.find((s) => s.service === blog)!;
    expect(edge.nodes).toEqual([{ node: blog, workloads: [], settings: edgeSettings,
      configHash: configHash({ v: 1, mode: "live", service: blog, node: blog, credentialGeneration: 0, workloads: [], settings: edgeSettings }) }]);
  });

  it("passes the Worker's own deployment validator", () => {
    const config = workerConfig(desiredOf(), verified, inputs({ tombstones: [{ service: "old.example.com", generation: 3 }] }));
    const result = trusted(config);
    expect(result.deployments.map(({ verifiers: _, ...d }) => d)).toEqual(config.services);
    expect(result.deployments.find((d) => d.service === shop)!.verifiers).toHaveProperty(worker);
    expect([...result.names].sort()).toEqual([blog, "old.example.com", shop]);
    expect(result.tombstones).toEqual([{ service: "old.example.com", generation: 3 }]);
    // And the Worker still rejects what this builder refuses to produce, so the check is meaningful.
    const broken = structuredClone(config);
    delete broken.services[0]!.routing;
    expect(() => trusted(broken)).toThrow();
  });

  it("fails instead of publishing unresolved routing for a live service", () => {
    const desired = desiredOf();
    expect(codes(() => workerConfig(desired, { monitoringIds: () => undefined }, inputs()))).toEqual(["monitoring-worker-routing"]);
    const shared = { ...routing, minor: { ...routing.minor, policyId: routing.major.policyId } };
    expect(codes(() => workerConfig(desired, { monitoringIds: () => shared }, inputs()))).toEqual(["monitoring-worker-routing"]);
    const spaced = { ...routing, minor: { ...routing.minor, severityId: "not an id" } };
    expect(codes(() => workerConfig(desired, { monitoringIds: () => spaced }, inputs()))).toEqual(["monitoring-worker-routing"]);
    try { workerConfig(desired, { monitoringIds: () => undefined }, inputs()); } catch (e) {
      // Counts only in the message; names stay in the private diagnostic.
      expect((e as Error).message).not.toContain("example");
      expect((e as WorkerConfigError).diagnostics[0]).toMatchObject({ level: "error", droplet: blog, file: `droplets/${blog}.yaml` });
    }
  });

  it("requires nine distinct URL-safe routing IDs at the builder and Worker boundary", () => {
    const desired = desiredOf();
    const config = workerConfig(desired, verified, inputs());
    for (const key of ["alertSeverityId", "severityId", "policyId"] as const) {
      for (const invalid of [undefined, "a:b", "a.b", "a".repeat(65), "ALERT-CRITICAL", routing.critical.policyId, routing.critical.severityId]) {
        const ids = { ...routing, minor: { ...routing.minor, [key]: invalid } };
        expect(codes(() => workerConfig(desired, { monitoringIds: () => ids }, inputs()))).toEqual(["monitoring-worker-routing"]);
        config.services[0]!.routing = ids;
        expect(() => trusted(config)).toThrow();
      }
    }
    config.services[0]!.routing = routing;
    expect(trusted(config).deployments[0]!.routing).toEqual(routing);
    config.services[1]!.routing = routing;
    expect(() => trusted(config)).toThrow(); // no routing on shadow
  });

  it("publishes a live service's owners in a stable order, and never fails to publish it for want of them", () => {
    const desired = desiredOf();
    const own = (ownerUserIds?: (setId: string) => readonly string[] | undefined) =>
      workerConfig(desired, { ...verified, ...(ownerUserIds ? { ownerUserIds } : {}) }, inputs());
    const asked: string[] = [];
    const config = own((setId) => { asked.push(setId); return ["user-2", "user-1"]; });
    expect(config.services.map((s) => [s.service, s.owners])).toEqual([[blog, ["user-1", "user-2"]], [shop, undefined]]);
    expect(asked).toEqual([ownerSetId]); // never for shadow
    expect(trusted(config).deployments[0]!.owners).toEqual(["user-1", "user-2"]);
    const without = own();
    for (const ids of [undefined, [], ["user-1", "USER-1"], ["a b"], Array.from({ length: 33 }, (_, i) => `user-${i}`)]) {
      expect(own(() => ids)).toEqual(without);
    }
    expect(without.services[0]).not.toHaveProperty("owners");
    // The Worker refuses what this builder never writes.
    for (const owners of [[], ["user-1", "user-1"], ["../x"], "user-1"]) {
      expect(() => trusted({ ...config, services: [{ ...config.services[0]!, owners: owners as string[] }] }, [])).toThrow();
    }
    const shadow = structuredClone(config);
    shadow.services[1]!.owners = ["user-1"];
    expect(() => trusted(shadow)).toThrow();
  });

  it("requires an observed 32-hex zone tag for every approved host, never a guess", () => {
    const desired = desiredOf();
    expect(codes(() => workerConfig(desired, verified, inputs({ zones: zones.filter((z) => z.name !== "example.org") }))))
      .toEqual(["monitoring-worker-zone"]);
    expect(codes(() => workerConfig(desired, verified, inputs({ zones: zones.map((z) => z.name === "example.org" ? { ...z, id: "ORG" } : z) }))))
      .toEqual(["monitoring-worker-zone"]);
    // The closest observed zone must also be reviewed in account.yaml: never fall back to a parent zone.
    const unlisted = structuredClone(desired);
    unlisted.account.cloudflare.zones = unlisted.account.cloudflare.zones.filter((z) => z !== "eu.example.com");
    expect(codes(() => workerConfig(unlisted, verified, inputs()))).toEqual(["monitoring-worker-zone"]);
    // Two observed zones with one name are ambiguous.
    expect(codes(() => workerConfig(desired, verified, inputs({ zones: [...zones, { id: "f".repeat(32), name: "Example.org" }] }))))
      .toEqual(["monitoring-worker-zone"]);
  });

  it("requires explicit service and credential generations", () => {
    const desired = desiredOf();
    expect(codes(() => workerConfig(desired, verified, inputs({ generations: new Map([[shop, 7]]) })))).toEqual(["monitoring-worker-generation"]);
    expect(codes(() => workerConfig(desired, verified, inputs({ generations: new Map([[shop, 0], [blog, 1.5]]) }))))
      .toEqual(["monitoring-worker-generation", "monitoring-worker-generation"]);
    expect(codes(() => workerConfig(desired, verified, inputs({ credentialGenerations: new Map([[shop, 0]]) })))).toEqual(["monitoring-worker-credential"]);
    expect(codes(() => workerConfig(desired, verified, inputs({ credentialGenerations: new Map([[shop, -1], [worker, 2]]) }))))
      .toEqual(["monitoring-worker-credential"]);
  });

  it("validates tombstones and orders them deterministically", () => {
    const desired = desiredOf();
    const tombstones = [{ service: "z.example.com", generation: 2 }, { service: "a.example.com", generation: 5 }, { service: "a.example.com", generation: 1 }];
    expect(workerConfig(desired, verified, inputs({ tombstones })).tombstones).toEqual([
      { service: "a.example.com", generation: 1 }, { service: "a.example.com", generation: 5 }, { service: "z.example.com", generation: 2 },
    ]);
    expect(codes(() => workerConfig(desired, verified, inputs({ tombstones: [{ service: shop, generation: 7 }] })))).toEqual(["monitoring-worker-tombstone"]);
    expect(codes(() => workerConfig(desired, verified, inputs({ tombstones: [{ service: "Bad Name", generation: 1 }, { service: "x.example.com", generation: 0 }] }))))
      .toEqual(["monitoring-worker-tombstone", "monitoring-worker-tombstone"]);
    expect(codes(() => workerConfig(desired, verified, inputs({ tombstones: [{ service: "x.example.com", generation: 1 }, { service: "x.example.com", generation: 1 }] }))))
      .toEqual(["monitoring-worker-tombstone"]);
  });

  it("estimates edge history exactly as the Worker does and rejects a service over its budget", () => {
    expect(HISTORY_BUDGET).toBe(storage.HISTORY_BUDGET);
    const service = workerConfig(desiredOf(), verified, inputs()).services.find((s) => s.service === shop)!;
    const variants: ServiceConfig[] = [service, { ...service, hosts: [] }, { ...service, nodes: service.nodes.slice(1) }];
    const wide = structuredClone(service);
    wide.hosts = Array.from({ length: 40 }, (_, i) => ({ name: `brand-${i}.example.com`, zoneTag: zone.com,
      ...(i % 3 ? { failurePaths: Array.from({ length: i % 8 }, (_, j) => `/path${"x".repeat(j * 3)}`) } : {}) }));
    wide.nodes[0]!.settings.checks.http_5xx!.window_minutes = 90;
    variants.push(wide);
    for (const v of variants) expect(historyBytes(v)).toBe(storage.historyBytes(v));

    const config = infra();
    config.droplets[0]!.file.web!.hostnames = Array.from({ length: 12 }, (_, i) => `brand-${i}.example.com`);
    config.monitoringProfiles.web!.checks.http_unavailable!.duration_minutes = 1440;
    const failure = codes(() => workerConfig(desiredOf(config), verified, inputs()));
    expect(failure).toEqual(["monitoring-worker-history"]);
  });

  it("never publishes settings outside the closed v1 contract", () => {
    const desired = desiredOf();
    (desired.droplets.find((d) => d.name === worker)!.monitoring!.settings.checks as Record<string, unknown>)["shell"] = "whoami";
    expect(codes(() => workerConfig(desired, verified, inputs()))).toEqual(["monitoring-worker-settings"]);
  });

  it("rejects a name claimed by two services before the Worker would reject the whole deployment", () => {
    const config = infra();
    config.droplets[2]!.file.web!.hostnames = ["shop.eu.example.com"];
    expect(codes(() => workerConfig(desiredOf(config), verified, inputs()))).toEqual(["monitoring-worker-ownership"]);
  });
});

describe("serviceContent: a slot's reviewed config, independent of zones, routing and generation (the read-only plan comparison)", () => {
  const nodesOf = (config: InfraConfig, service: string) => [...resolveMonitoring(config).nodes.values()].filter((n) => n.service === service);
  const slot = (config = infra(), over: Partial<WorkerConfigInputs> = {}) =>
    workerConfig(desiredOf(config), verified, inputs(over)).services.find((x) => x.service === blog)!;

  it("computes from desired, with no zone or routing, exactly what the published edge-only slot carries", () => {
    expect(desiredEdgeContent(blog, nodesOf(infra(), blog))).toBe(serviceContent(slot()));
    // Generations, zone tags and routing are not content.
    const other = slot(infra(), { generations: new Map([[shop, 7], [blog, 9]]) });
    expect(serviceContent(other)).toBe(serviceContent(slot()));
    expect(serviceContent({ ...slot(), hosts: slot().hosts.map((h) => ({ ...h, zoneTag: zone.org })), routing: undefined } as ServiceConfig))
      .toBe(serviceContent(slot()));
  });

  it("differs when a reviewed setting, mode or host changes", () => {
    const changed = infra();
    (changed.monitoringProfiles["edge"] as unknown as { checks: Record<string, unknown> }).checks["http_5xx"] = { min_errors: 9 };
    expect(desiredEdgeContent(blog, nodesOf(changed, blog))).not.toBe(serviceContent(slot()));
    const shadow = infra();
    (shadow.droplets[2]!.file.monitoring as { mode: string }).mode = "shadow";
    expect(desiredEdgeContent(blog, nodesOf(shadow, blog))).not.toBe(serviceContent(slot()));
    const hosted = infra();
    hosted.droplets[2]!.file.web!.hostnames = ["blog.eu.example.com"];
    expect(desiredEdgeContent(blog, nodesOf(hosted, blog))).not.toBe(serviceContent(slot()));
  });

  it("has no desired content for a service with an agent, or one not published", () => {
    expect(desiredEdgeContent(shop, nodesOf(infra(), shop))).toBeUndefined();
    const off = infra();
    (off.droplets[2]!.file.monitoring as { mode: string }).mode = "off";
    expect(desiredEdgeContent(blog, nodesOf(off, blog))).toBeUndefined();
  });
});
