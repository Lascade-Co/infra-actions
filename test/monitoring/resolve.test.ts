import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { checkChange, checkConfig } from "../../src/checks/index.js";
import { buildDesired, monitoredMembers } from "../../src/core/desired.js";
import { errorsIn } from "../../src/core/diagnostics.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import type { InfraConfig, WorkerFile } from "../../src/core/model.js";
import { peopleSetId } from "../../src/core/naming.js";
import { resolveMonitoring } from "../../src/monitoring/resolve.js";
import type { MonitoringInput, MonitoringOverrides, MonitoringProfile } from "../../src/monitoring/types.js";
import { desiredEdgeContent, serviceContent, workerConfig, workerConfigJson } from "../../src/monitoring/worker-config.js";
import v1 from "../fixtures/monitoring/v1.json" with { type: "json" };
import { exampleFiles, observedDroplet } from "../helpers.js";

const shop = "shop.example.com";
const worker = "worker.example.com";
const account = (await exampleFiles())["account.yaml"]!;
const { http_unavailable, http_5xx, brand_unreachable, http_4xx_spike, flapping } = v1.settings.checks;
const loaded = loadInfraFiles({
  "account.yaml": account.replace("  service_tokens:", "  service_tokens:\n    infra-monitoring: 00000000-0000-4000-8000-000000000106") + "\nmonitoring: { agent: { version: 1.2.3 } }\n",
  "agent-releases/1.2.3.yaml": stringify({ version: "1.2.3", sha256: { "linux-amd64": "a".repeat(64) } }),
  "monitoring/web.yaml": stringify({
    name: "web", checks: { http_unavailable, http_5xx, brand_unreachable, http_4xx_spike, flapping },
    diagnostics: {}, incident: { recovery_minutes: 30 },
  }),
  "monitoring/docker.yaml": stringify({
    name: "docker", checks: v1.settings.checks, incident: { recovery_minutes: 30 },
    diagnostics: { host_metrics: true, docker_events: true, container_logs: true },
  }),
  "monitoring/django.yaml": stringify({ name: "django", ...v1.settings }),
  [`droplets/${shop}.yaml`]: stringify({
    name: shop, repo: "https://github.com/example-org/app", env: "prod", owners: ["shop-team"], ssh: ["admins", "token:etl"],
    swarm: { cluster: "jobs", role: "manager" }, web: { hostnames: ["brand.example.com"], access: { "/": ["everyone"] } },
    monitoring: "web",
  }),
  [`droplets/${worker}.yaml`]: stringify({
    name: worker, repo: "https://github.com/example-org/app", env: "prod", ssh: ["staff"], swarm: { cluster: "jobs", role: "worker" },
  }),
});
if (!loaded.config) throw new Error(JSON.stringify(loaded.diagnostics));

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const root = (c: InfraConfig) => c.droplets[0]!.file;
const member = (c: InfraConfig) => c.droplets[1]!.file;
function config(input: MonitoringInput = "web"): InfraConfig {
  const c = structuredClone(loaded.config!);
  root(c).monitoring = input;
  return c;
}
function cohort(overrides: MonitoringOverrides = {}) {
  const c = config();
  member(c).monitoring = { profile: "docker", workloads: ["shop/tasks"], service: shop, ...overrides };
  return c;
}
function valid(c: InfraConfig) {
  const result = resolveMonitoring(c);
  expect(errorsIn(result.diagnostics)).toEqual([]);
  return result;
}
function rejected(c: InfraConfig, name: string, path: string) {
  const { diagnostics, nodes } = resolveMonitoring(c);
  expect(nodes.has(name)).toBe(false);
  expect(errorsIn(diagnostics)).toContainEqual(expect.objectContaining({ file: `droplets/${name}.yaml`, droplet: name, path }));
  expect(errorsIn(checkConfig(c))).toEqual(expect.arrayContaining(errorsIn(diagnostics)));
  const desired = buildDesired(c, []).droplets.find((d) => d.name === name)!;
  expect(desired).not.toHaveProperty("monitoring");
  expect(desired).not.toHaveProperty("derivedInstaller");
}

describe("effective monitoring settings", () => {
  it("preserves_nested_defaults", () => {
    const c = config({
      profile: "django", workloads: ["shop/web", "shop/tasks"],
      diagnostics: { host_metrics: false, traces: { slow_request_seconds: 130 } },
      checks: { http_5xx: { enabled: false, min_errors: 7 } },
    });
    const original = structuredClone(c);
    const { nodes, diagnostics } = valid(c);
    const node = nodes.get(shop)!;
    expect(node.settings.diagnostics).toMatchObject({
      host_metrics: false, docker_events: true, local_recording: { enabled: true, max_mb: 500 },
      traces: { enabled: true, slow_request_seconds: 130 },
    });
    expect(node.settings.checks.http_5xx).toEqual({ enabled: false, severity: "major", window_minutes: 15, min_ratio: 0.05, min_errors: 7 });
    // Host memory is inactive, but selected workload memory, heartbeats and events are independent.
    expect(node.settings.checks.memory_high?.enabled).toBe(true);
    expect(node.settings.checks.agent_silent?.enabled).toBe(true);
    expect(diagnostics).toContainEqual(expect.objectContaining({ path: "monitoring.diagnostics.host_metrics", message: expect.stringMatching(/host memory/i) }));
    expect(node).toMatchObject({ mode: "live", needsAgent: true, version: "1.2.3", workloads: ["shop/web", "shop/tasks"] });
    node.settings.checks.agent_silent!.minutes++;
    node.settings.diagnostics.traces!.slow_request_seconds++;
    node.workloads.pop();
    expect(c).toEqual(original);
    root(c).monitoring = { profile: "django", workloads: ["shop/tasks"] };
    const replaced = valid(c).nodes.get(shop)!;
    expect(replaced.workloads).toEqual(["shop/tasks"]);
    expect(replaced.settings).toEqual(v1.settings);
  });

  it("uses web targets; no pin, token or enrollment needed for web", () => {
    const c = config();
    delete c.account.monitoring;
    delete c.account.cloudflare.service_tokens["infra-monitoring"];
    c.agentReleases = {};
    const web = valid(c).nodes.get(shop)!;
    expect(web.needsAgent).toBe(false);
    expect(web).not.toHaveProperty("version");
    expect(web.hosts).toEqual([shop, "brand.example.com"]);
    expect(web.settings.checks).toEqual({ http_unavailable, http_5xx, brand_unreachable, http_4xx_spike, flapping });
    root(c).monitoring = { profile: "web" };
    expect(valid(c).nodes.get(shop)).toEqual(web);
    expect(valid(c).nodes.has(worker)).toBe(false);
  });

  it("keeps inherited workload sources inactive and visible without exact selectors", () => {
    const c = config("django");
    const { nodes, diagnostics } = valid(c);
    const node = nodes.get(shop)!;
    expect(node.workloads).toEqual([]);
    expect(node.settings.diagnostics).toMatchObject({
      docker_events: false, container_logs: false, gunicorn_logs: false, traces: { enabled: false },
      host_metrics: true, local_recording: { enabled: true, max_mb: 500 },
    });
    expect(node.settings.checks).toMatchObject({
      container_restart: { enabled: false }, restart_loop: { enabled: false }, memory_high: { enabled: true }, agent_silent: { enabled: true },
    });
    expect(diagnostics).toContainEqual(expect.objectContaining({ level: "warning", path: "monitoring.workloads", message: expect.stringMatching(/inactive.*docker_events/i) }));
    root(c).monitoring = { profile: "django", workloads: [] };
    expect(valid(c).nodes.get(shop)).toEqual(node);
  });

  it("derives only active host inputs, independently of deployment mode or Docker", () => {
    const c = config({ profile: "docker", diagnostics: { host_metrics: false }, checks: { agent_silent: { enabled: false } } });
    delete c.account.monitoring;
    delete c.account.cloudflare.service_tokens["infra-monitoring"];
    expect(valid(c).nodes.get(shop)).toMatchObject({ needsAgent: false, settings: { checks: { memory_high: { enabled: false } } } });
    for (const input of [
      { diagnostics: { host_metrics: true } },
      { diagnostics: { local_recording: { enabled: true, max_mb: 50 } } },
      { checks: { agent_silent: { enabled: true, severity: "minor", minutes: 5 } } },
    ] as const) {
      const node = valid(config({ ...input, incident: { recovery_minutes: 15 } })).nodes.get(shop)!;
      expect(node).toMatchObject({ needsAgent: true, version: "1.2.3", settings: { incident: { recovery_minutes: 15 } } });
    }
  });

  it("validates complete settings, including disabled checks, instead of silently defaulting missing fields or zero", () => {
    rejected(config({ profile: "web", checks: { memory_high: { enabled: false } } }), shop, "monitoring.checks.memory_high");
    rejected(config({ checks: {}, diagnostics: {} }), shop, "monitoring.incident");
    rejected(config({ profile: "web", incident: { recovery_minutes: 0 } }), shop, "monitoring.incident.recovery_minutes");
  });

  it("does not follow inherited profiles or modify prototypes when given untrusted maps", () => {
    const c = config("missing");
    Object.setPrototypeOf(c.monitoringProfiles, { missing: { ...c.monitoringProfiles.web, name: "missing" } });
    rejected(c, shop, "monitoring.profile");
    const circular = config("django");
    Object.assign(circular.monitoringProfiles.django!, { profile: "django" });
    rejected(circular, shop, "monitoring.profile");
    rejected(config(JSON.parse('{"profile":"web","checks":{"__proto__":{"polluted":true}}}')), shop, "monitoring.checks.__proto__");
    expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
  });

  it("rejects explicit unscoped sources, missing dependencies and invalid workload labels", () => {
    rejected(config({ profile: "web", diagnostics: { container_logs: true } }), shop, "monitoring.workloads");
    rejected(config({ profile: "docker", workloads: ["shop/*"] }), shop, "monitoring.workloads[0]");
    rejected(config({ profile: "docker", workloads: ["shop/web", "shop/web"] }), shop, "monitoring.workloads");
    rejected(config({ profile: "docker", checks: { memory_high: { enabled: true } }, diagnostics: { host_metrics: false } }), shop, "monitoring.checks.memory_high");
    rejected(config({ profile: "docker", workloads: ["shop/web"], checks: { restart_loop: { enabled: true } }, diagnostics: { docker_events: false } }), shop, "monitoring.checks.restart_loop");
    const node = valid(config({ profile: "docker", workloads: ["shop/web"], diagnostics: { docker_events: false } })).nodes.get(shop)!;
    expect(node.settings.checks.restart_loop?.enabled).toBe(false);
    expect(node.settings.diagnostics.container_logs).toBe(true);
  });

  it("rejects a tuned restart threshold when Docker events are explicitly disabled", () => {
    const c = config({ profile: "docker", workloads: ["shop/web"], diagnostics: { docker_events: false }, checks: { restart_loop: { restarts: 5 } } });
    rejected(c, shop, "monitoring.checks.restart_loop");
  });

  it("rejects a tuned memory severity with neither host metrics nor workload selectors", () => {
    const c = config({ profile: "docker", diagnostics: { host_metrics: false }, checks: { memory_high: { severity: "major" } } });
    rejected(c, shop, "monitoring.checks.memory_high");
  });

  it("warns rather than failing on inherited checks, including an empty override, and allows explicit disablement", () => {
    const c = config({
      profile: "docker", diagnostics: { docker_events: false, host_metrics: false },
      checks: { restart_loop: {}, container_restart: { enabled: false, severity: "major" } },
    });
    const { diagnostics } = valid(c);
    expect(diagnostics.filter((d) => d.code === "monitoring-dependency").map((d) => [d.level, d.path])).toEqual([
      ["warning", "monitoring.checks.restart_loop"], ["warning", "monitoring.checks.memory_high"],
    ]);
  });

  it("requires the derived token and an exact reviewed pin only for active host features", () => {
    const c = config("docker");
    delete c.account.cloudflare.service_tokens["infra-monitoring"];
    rejected(c, shop, "monitoring");
    const missing = config("docker");
    delete missing.account.monitoring;
    rejected(missing, shop, "monitoring.agent.version");
    const override = config({ profile: "docker", agent: { version: "1.2.4" } });
    rejected(override, shop, "monitoring.agent.version");
    override.agentReleases["1.2.4"] = { version: "1.2.4", sha256: { "linux-arm64": "invalid" } };
    rejected(override, shop, "monitoring.agent.version");
    override.agentReleases["1.2.4"].sha256 = { "linux-arm64": "b".repeat(64) };
    expect(valid(override).nodes.get(shop)!.version).toBe("1.2.4");
  });
});

describe("monitoring target limits", () => {
  const extras = (count: number) => Array.from({ length: count }, (_, i) => `brand-${i}.example.com`);
  const numeric = "api.example.123";

  it("allows 128 total edge hosts, but never enrolls a 129th or links a worker to an invalid root", () => {
    const c = cohort();
    root(c).monitoring = { profile: "docker", workloads: ["shop/web"] };
    root(c).web!.hostnames = extras(127);
    expect(valid(c).nodes.get(shop)!.hosts).toHaveLength(128);
    root(c).web!.hostnames.push("more.example.com");
    rejected(c, shop, "web.hostnames");
    rejected(c, worker, "monitoring.service");
  });

  it("rejects an extra hostname with a numeric final label", () => {
    const c = config({ profile: "docker", workloads: ["shop/web"] });
    c.account.cloudflare.zones.push("example.123");
    root(c).web!.hostnames.push(numeric);
    rejected(c, shop, "web.hostnames[1]");
  });

  it("checks non-web node identity independently of a valid explicit service", () => {
    const c = cohort();
    c.account.cloudflare.zones.push("example.123");
    member(c).name = numeric;
    c.droplets[1]!.source = `droplets/${numeric}.yaml`;
    rejected(c, numeric, "name");
    expect(resolveMonitoring(c).nodes.has(shop)).toBe(true);
    rejected(cohort({ service: numeric }), worker, "monitoring.service");
  });

  it("does not apply monitoring domain or host count restrictions to legacy files", () => {
    const c = config();
    delete root(c).monitoring;
    c.account.cloudflare.zones.push("example.123");
    root(c).name = numeric;
    c.droplets[0]!.source = `droplets/${numeric}.yaml`;
    root(c).web!.hostnames = [...extras(127), "brand.example.123"];
    expect(checkConfig(c)).toEqual([]);
    expect(resolveMonitoring(c).nodes.size).toBe(0);
    const legacy = buildDesired(c, []).droplets[0]!;
    expect(legacy.web?.hostnames).toHaveLength(129);
    expect(legacy).not.toHaveProperty("derivedInstaller");
  });
});

describe("service membership", () => {
  it("links a selected worker to the web root without inheriting edge evaluation, host settings or its own owners", () => {
    const c = cohort();
    c.droplets.reverse(); // not dependent on traversal order
    const { nodes } = valid(c);
    const linked = nodes.get(worker)!;
    expect(linked.service).toBe("shop.example.com");
    expect(linked).toMatchObject({ ownerSetId: peopleSetId(["dev@example.com"]), hosts: [], needsAgent: true, workloads: ["shop/tasks"] });
    expect(linked.settings.checks.http_unavailable?.enabled).not.toBe(true);
    expect(linked.settings.checks.container_restart?.enabled).toBe(true);
    expect(nodes.get(shop)!.needsAgent).toBe(false);
    expect(buildDesired(c, []).droplets[0]!.ownerEmails).toEqual([]);
  });

  it("keeps unlinked node signals under their own owners and never evaluates the edge on a non-web node", () => {
    const c = config();
    member(c).monitoring = "docker";
    member(c).owners = ["admins"];
    const node = valid(c).nodes.get(worker)!;
    expect(node).toMatchObject({ node: worker, service: worker, hosts: [], ownerSetId: peopleSetId(["admin@example.com", "ops@example.com"]) });
    expect(node.settings.checks.http_5xx?.enabled).not.toBe(true);
    member(c).monitoring = { profile: "docker", checks: { http_5xx: { enabled: true } } };
    rejected(c, worker, "monitoring.checks.http_5xx");
  });

  it("respects a single service policy without silently accepting worker overrides for root-only checks", () => {
    const c = cohort({ mode: "live", incident: { recovery_minutes: 45 } });
    root(c).monitoring = { profile: "web", mode: "live", incident: { recovery_minutes: 45 }, checks: { flapping: { failures: 4 } } };
    const { nodes } = valid(c);
    const task = nodes.get(worker)!;
    expect(task.mode).toBe("live");
    expect(task.settings.incident.recovery_minutes).toBe(45);
    expect(task.settings.checks.flapping?.failures).toBe(4);
    task.settings.checks.flapping!.failures++;
    expect(nodes.get(shop)!.settings.checks.flapping?.failures).toBe(4);
    rejected(cohort({ checks: { http_5xx: { min_errors: 7 } } }), worker, "monitoring.checks.http_5xx");
    rejected(cohort({ checks: { flapping: { enabled: false } } }), worker, "monitoring.checks.flapping");
  });

  it("rejects_bad_links", () => {
    rejected(cohort({ service: "brand.example.com" }), worker, "monitoring.service");
    rejected(cohort({ service: worker }), worker, "monitoring.service");
    rejected(cohort({ workloads: [] }), worker, "monitoring.workloads");
    rejected(cohort({ mode: "shadow" }), worker, "monitoring.mode"); // The root has no mode: live.
    rejected(cohort({ incident: { recovery_minutes: 15 } }), worker, "monitoring.incident.recovery_minutes");
    const invalid: Array<(c: InfraConfig) => void> = [
      (c) => { delete root(c).monitoring; }, (c) => { delete root(c).web; },
      (c) => { member(c).swarm!.cluster = "other"; }, (c) => { delete root(c).swarm; },
      (c) => { member(c).env = "staging"; },
      (c) => { root(c).monitoring = { profile: "web", service: "other.example.com" }; },
      (c) => { root(c).monitoring = { profile: "web", service: worker }; },
    ];
    for (const mutate of invalid) {
      const c = cohort();
      mutate(c);
      rejected(c, worker, "monitoring.service");
    }
    const conflict = cohort();
    member(conflict).owners = ["admins"];
    rejected(conflict, worker, "owners");
    member(conflict).owners = ["Dev@example.com"];
    expect(valid(conflict).nodes.get(worker)!.ownerSetId).toBe(peopleSetId(["dev@example.com"]));
  });

  it("requires valid owner mappings even without OneUptime and surfaces changes to the expanded audience", () => {
    const c = config();
    delete c.account.oneuptime;
    delete root(c).owners;
    rejected(c, shop, "owners");
    root(c).owners = ["admins", "unknown"];
    rejected(c, shop, "owners");
    root(c).owners = ["outside@example.net"];
    rejected(c, shop, "owners");
    const base = cohort();
    const head = cohort();
    head.account.groups["shop-team"] = ["new@example.com"];
    expect(checkChange(base, head).filter((d) => d.code === "monitoring-audience").map((d) => d.droplet)).toEqual([shop, worker]);
    root(head).owners = ["dev@example.com"];
    expect(checkChange(base, head)).toEqual([]);
  });

  it("exposes installer intent separately, even when frozen, without affecting explicit grants", () => {
    const c = cohort();
    member(c).frozen = true;
    const observed = [observedDroplet(shop), observedDroplet(worker)];
    const [site, host] = buildDesired(c, observed).droplets;
    expect(site).toMatchObject({ derivedInstaller: false, monitoring: { needsAgent: false }, sshTokens: ["etl"] });
    expect(host).toMatchObject({ derivedInstaller: true, monitoring: { needsAgent: true }, frozen: true, sshTokens: [], sshEmails: [], sshStaff: true });
    expect(member(c).ssh).toEqual(["staff"]);
    member(c).ssh.push("token:infra-monitoring");
    delete member(c).monitoring;
    const legacy = buildDesired(c, observed).droplets[1]!;
    expect(legacy).not.toHaveProperty("monitoring");
    expect(legacy).not.toHaveProperty("derivedInstaller");
    expect(legacy.sshTokens).toEqual(["infra-monitoring"]);
  });
});

describe("existing services do not change", () => {
  // Pinned before Worker files could be monitored: a checkout without a monitored Worker must publish exactly this,
  // or the next apply would restart every live service.
  it("nodes, configHash and workerConfigJson of a checkout without a monitored Worker are the same as before", () => {
    const c = cohort();
    const { nodes } = valid(c);
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const route = (n: number) => ({ severityId: id(n), alertSeverityId: id(n + 1), policyId: id(n + 2) });
    const published = workerConfig(buildDesired(c, []), { monitoringIds: () => ({ critical: route(301), major: route(311), minor: route(321) }) }, {
      zones: [{ id: "0123456789abcdef0123456789abcdef", name: "example.com" }],
      generations: new Map([[shop, 7]]), credentialGenerations: new Map([[worker, 2]]),
    });
    expect(sha256(JSON.stringify([...nodes]))).toBe("46aeddcefb0e92dffc114dc64c15b2eda4ba5c609dfc5ec435d604835cb48a02");
    expect(published.services.flatMap((s) => s.nodes.map((n) => [n.node, n.configHash]))).toEqual([
      ["shop.example.com", "272ac5f1d18fb99816131e487b120297bb7ffbe16d2085076097d9954fc735e8"],
      ["worker.example.com", "b99c3f757bf34c38e60e0fb36c8a8d78c8d5908f3455d8541425699b4b819534"],
    ]);
    expect(sha256(workerConfigJson(published))).toBe("9d38b5c08283ac9a6772e24c2e4bf3ebab845e5bbb3513cac85da15e41bde656");
    expect(published.services.map(serviceContent)).toEqual(["3b2c0a121b3f14a5d2f3fa66128577770d8788bd2957a8217106bbe6345a8903"]);
    expect(desiredEdgeContent(shop, [...valid(config()).nodes.values()])).toBe("686b2b0cbedc6c75f3422b852c1643879206ac8820c8baf1df56838573ad80c7");
  });
});

describe("Worker files", () => {
  const name = "mail-engine", service = "mail-engine.worker.internal", source = "workers/mail-engine.yaml";
  const scheduled_job = { enabled: true, severity: "major" } as const;
  const worker_crash = { enabled: true, severity: "major", window_minutes: 15, min_ratio: 0.05, min_errors: 3 } as const;
  const schedule_removed = { enabled: true, severity: "minor" } as const;
  const runs = { scheduled_job, worker_crash, schedule_removed };
  const profile = { name: "jobs", checks: { http_unavailable, http_5xx, brand_unreachable, http_4xx_spike, flapping, ...runs }, diagnostics: {}, incident: { recovery_minutes: 30 } } as MonitoringProfile;

  function withWorker(over: Partial<WorkerFile> = {}): InfraConfig {
    const c = structuredClone(loaded.config!);
    delete root(c).monitoring;
    c.monitoringProfiles.jobs = structuredClone(profile);
    const hostnames = over.hostnames ?? ["www.example.com", "example.net"];
    c.workers = [{ source: `workers/${over.name ?? name}.yaml`, file: {
      name, repo: "https://github.com/example-org/app", owners: ["shop-team"], proxies: [], hostnames, frozen: false, monitoring: "jobs",
      access: hostnames.length ? [{ pattern: "*", rules: [{ path: "/", who: ["everyone"] }] }] : [], ...over,
    } }];
    return c;
  }
  /** The errors a Worker's file gives, which checkConfig passes on; nothing of it is monitored then. */
  function refused(c: InfraConfig): Array<[string, string | undefined]> {
    const { workers, diagnostics } = resolveMonitoring(c);
    const errors = errorsIn(diagnostics);
    expect(errors.length).toBeGreaterThan(0);
    expect(workers.size).toBe(0);
    for (const d of errors) {
      expect(d.file).toBe(c.workers[0]!.source);
      expect(d).not.toHaveProperty("droplet");
    }
    expect(errorsIn(checkConfig(c))).toEqual(expect.arrayContaining(errors));
    expect(buildDesired(c, []).workers[0]).not.toHaveProperty("monitoring");
    return errors.map((d) => [d.code, d.path]);
  }

  it("resolves a Worker file to <name>.worker.internal, live, without an agent, with its hostnames as hosts", () => {
    const c = withWorker();
    const original = structuredClone(c);
    const { nodes, workers, diagnostics } = resolveMonitoring(c);
    expect(diagnostics).toEqual([]);
    expect(nodes.size).toBe(0);
    expect([...workers]).toEqual([[service, {
      node: service, service, mode: "live", needsAgent: false, workloads: [], hosts: ["www.example.com", "example.net"],
      ownerSetId: peopleSetId(["dev@example.com"]), settings: { checks: profile.checks, diagnostics: {}, incident: { recovery_minutes: 30 } },
    }]]);
    expect(workers.get(service)).not.toHaveProperty("version");
    expect(checkConfig(c)).toEqual([]);
    workers.get(service)!.settings.checks.scheduled_job!.severity = "critical";
    workers.get(service)!.hosts.pop();
    expect(c).toEqual(original);
  });

  it("takes the long form, and needs no agent pin or installer token", () => {
    const c = withWorker({ monitoring: { profile: "jobs", mode: "shadow", checks: { scheduled_job: { severity: "critical", failures: 1 } }, incident: { recovery_minutes: 10 } } });
    delete c.account.monitoring;
    delete c.account.cloudflare.service_tokens["infra-monitoring"];
    expect(valid(c).workers.get(service)).toMatchObject({
      mode: "shadow", settings: { checks: { scheduled_job: { enabled: true, severity: "critical", failures: 1 } }, incident: { recovery_minutes: 10 } },
    });
  });

  it("previews on a hostname change nothing: only the hostnames are the site", () => {
    const withPreviews = (previews?: string[]) => {
      const c = withWorker(previews ? { previews } : {});
      c.account.cloudflare.protect_worker_previews = true;
      expect(checkConfig(c)).toEqual([]);
      return [...valid(c).workers];
    };
    expect(withPreviews(["www.example.com"])).toEqual(withPreviews());
  });

  it("without monitoring, a Worker is not a service", () => {
    const c = withWorker();
    delete c.workers[0]!.file.monitoring;
    expect(resolveMonitoring(c)).toEqual({ nodes: new Map(), workers: new Map(), diagnostics: [] });
    expect(monitoredMembers(buildDesired(c, []))).toEqual([]);
  });

  it("a Worker without hostnames keeps only the crash, job and flapping checks, without a warning", () => {
    const { workers, diagnostics } = resolveMonitoring(withWorker({ hostnames: [] }));
    expect(diagnostics).toEqual([]);
    expect(workers.get(service)).toMatchObject({ hosts: [] });
    expect(workers.get(service)!.settings.checks).toEqual({ flapping, ...runs });
  });

  it("naming an http check on a Worker without hostnames is an error", () => {
    const monitoring = { profile: "jobs", checks: { http_5xx: { min_errors: 7 } } };
    expect(refused(withWorker({ hostnames: [], monitoring }))).toEqual([["monitoring-edge", "monitoring.checks.http_5xx"]]);
    expect(valid(withWorker({ monitoring })).workers.get(service)!.settings.checks.http_5xx?.min_errors).toBe(7);
  });

  it("a profile that needs an agent is an error on a Worker: monitoring-worker-profile", () => {
    // docker brings checks and diagnostics; the other two bring only one of them.
    expect(refused(withWorker({ monitoring: "docker" }))).toEqual([["monitoring-worker-profile", "monitoring.profile"]]);
    expect(resolveMonitoring(withWorker({ monitoring: "docker" })).diagnostics[0]!.message).toContain("{ enabled: false }");
    const checks = withWorker();
    checks.monitoringProfiles.jobs!.checks.agent_silent = { enabled: true, severity: "minor", minutes: 5 };
    expect(refused(checks)).toEqual([["monitoring-worker-profile", "monitoring.profile"]]);
    const recording = withWorker();
    recording.monitoringProfiles.jobs!.diagnostics = { local_recording: { enabled: true, max_mb: 50 } };
    expect(refused(recording)).toEqual([["monitoring-worker-profile", "monitoring.profile"]]);
    // What a profile has switched off asks for nothing, and is left out.
    const off = withWorker();
    off.monitoringProfiles.jobs!.checks.memory_high = { enabled: false, severity: "minor" };
    off.monitoringProfiles.jobs!.diagnostics = { host_metrics: false, traces: { enabled: false, slow_request_seconds: 5 } };
    expect(valid(off).workers).toEqual(valid(withWorker()).workers);
  });

  it.each(["container_restart", "restart_loop", "memory_high", "agent_silent"] as const)("overriding %s on a Worker is an error, even half written", (check) => {
    for (const over of [{ severity: "minor" }, { enabled: true }] as const) {
      expect(refused(withWorker({ monitoring: { profile: "jobs", checks: { [check]: over } } }))).toEqual([["monitoring-worker-check", `monitoring.checks.${check}`]]);
    }
    const { diagnostics } = resolveMonitoring(withWorker({ monitoring: { profile: "jobs", checks: { [check]: { severity: "minor" } } } }));
    expect(diagnostics[0]!.message).toContain("remove it from this file");
    // Tuning a check the profile has switched off asks for nothing.
    const off = withWorker({ monitoring: { profile: "jobs", checks: { [check]: { severity: "major" } } } });
    Object.assign(off.monitoringProfiles.jobs!.checks, { [check]: { ...v1.settings.checks[check], enabled: false } });
    expect(valid(off).workers.get(service)!.settings.checks).toEqual(profile.checks);
    // Switching it off is how a file uses a shared profile that has it.
    const shared = withWorker({ monitoring: { profile: "jobs", checks: { [check]: { enabled: false } } } });
    Object.assign(shared.monitoringProfiles.jobs!.checks, { [check]: v1.settings.checks[check] });
    expect(valid(shared).workers.get(service)!.settings.checks).toEqual(profile.checks);
  });

  it("overriding scheduled_job, worker_crash or schedule_removed on a droplet is an error; inherited ones are dropped", () => {
    const c = config("jobs");
    c.monitoringProfiles.jobs = structuredClone(profile);
    const { nodes, diagnostics } = resolveMonitoring(c);
    expect(diagnostics).toEqual([]);
    expect(nodes).toEqual(valid(config("web")).nodes);
    for (const [check, over] of [["scheduled_job", { failures: 3 }], ["worker_crash", { enabled: true }], ["schedule_removed", { severity: "major" }]] as const) {
      root(c).monitoring = { profile: "jobs", checks: { [check]: over } };
      rejected(c, shop, `monitoring.checks.${check}`);
      const errors = errorsIn(resolveMonitoring(c).diagnostics);
      expect(errors.map((d) => d.code)).toEqual(["monitoring-worker-check"]);
      expect(errors[0]!.message).toContain("remove it from this file");
      root(c).monitoring = { profile: "jobs", checks: { [check]: { enabled: false } } };
      expect(valid(c).nodes).toEqual(nodes);
    }
    // Tuning a check the profile has switched off asks for nothing.
    c.monitoringProfiles.jobs!.checks.scheduled_job = { enabled: false, severity: "major" };
    root(c).monitoring = { profile: "jobs", checks: { scheduled_job: { severity: "critical" } } };
    expect(valid(c).nodes).toEqual(nodes);
  });

  it("a monitored droplet can't take a name kept for Workers' services", () => {
    const c = config("web"), taken = "mail-engine.worker.internal";
    root(c).name = taken;
    member(c).monitoring = undefined;
    const errors = errorsIn(resolveMonitoring(c).diagnostics);
    expect(errors).toMatchObject([{ code: "monitoring-domain", path: "name", droplet: taken }]);
    expect(resolveMonitoring(c).nodes.has(taken)).toBe(false);
    // Unmonitored, its name is nobody's service.
    delete root(c).monitoring;
    expect(errorsIn(resolveMonitoring(c).diagnostics)).toEqual([]);
  });

  it("owners must resolve, as for a droplet", () => {
    for (const owners of [["shop-team", "unknown"], ["outside@example.net"], ["staff"]]) {
      expect(refused(withWorker({ owners }))).toEqual([["monitoring-owners", "owners"]]);
    }
  });

  it("a Worker name that is no valid label, such as one ending in a dash, is monitoring-domain", () => {
    const bad = withWorker({ name: "mail-" });
    expect(refused(bad)).toEqual([["monitoring-domain", "name"]]);
    delete bad.workers[0]!.file.monitoring;
    expect(checkConfig(bad)).toEqual([]);
    const long = "m".repeat(63);
    expect(valid(withWorker({ name: long })).workers.has(`${long}.worker.internal`)).toBe(true);
  });

  it("a hostname with a numeric final label is monitoring-domain", () => {
    expect(refused(withWorker({ hostnames: ["www.example.com", "api.example.123"] }))).toEqual([["monitoring-domain", "hostnames[1]"]]);
  });

  it("more than 128 hostnames is monitoring-host-limit", () => {
    const hostnames = Array.from({ length: 128 }, (_, i) => `site-${i}.example.com`);
    expect(valid(withWorker({ hostnames })).workers.get(service)!.hosts).toHaveLength(128);
    expect(refused(withWorker({ hostnames: [...hostnames, "more.example.com"] }))).toEqual([["monitoring-host-limit", "hostnames"]]);
  });

  it("refuses what describes a server, and an unknown or incomplete profile", () => {
    for (const bad of [{ workloads: ["shop/web"] }, { service: shop }, { agent: { version: "1.2.3" } }, { diagnostics: { host_metrics: true } }]) {
      expect(refused(withWorker({ monitoring: { profile: "jobs", ...bad } }))).toEqual([["monitoring-input", `monitoring.${Object.keys(bad)[0]}`]]);
    }
    expect(refused(withWorker({ monitoring: "missing" }))).toEqual([["monitoring-profile", "monitoring.profile"]]);
    expect(refused(withWorker({ monitoring: { checks: { scheduled_job } } }))).toEqual([["monitoring-settings", "monitoring.incident"]]);
  });

  it("no droplet can link to a Worker's service", () => {
    const c = withWorker();
    member(c).monitoring = { profile: "docker", workloads: ["shop/tasks"], service };
    rejected(c, worker, "monitoring.service");
  });

  it("counts the address and the proxies, keeps the other of www and bare apart, and never counts staging", () => {
    const c = withWorker({ hostname: "www.example.com", hostnames: [], proxies: ["config.example.net"], staging: { tokens: ["etl"], public_paths: [] } });
    expect([...resolveMonitoring(c).workers.values()]).toMatchObject([{ hosts: ["www.example.com", "config.example.net"], impliedHost: "example.com" }]);
    const old = withWorker({ hostnames: ["www.example.com", "example.com"] });
    expect([...resolveMonitoring(old).workers.values()][0]).toMatchObject({ hosts: ["www.example.com", "example.com"] });
    expect([...resolveMonitoring(old).workers.values()][0]).not.toHaveProperty("impliedHost");
  });

  it("changing a Worker's owners between base and head gives the monitoring-audience warning", () => {
    // hostnames: a changed file may keep only its address there (worker-hostnames-many).
    const hostnames = ["www.example.com"];
    const base = withWorker({ hostnames }), head = withWorker({ hostnames, owners: ["admins"] });
    const [warning, ...rest] = checkChange(base, head);
    expect(rest).toEqual([]);
    expect(warning).toMatchObject({ level: "warning", code: "monitoring-audience", file: source, path: "owners" });
    expect(warning).not.toHaveProperty("droplet");
    expect(warning!.message).toContain(name);
    expect(warning!.message).not.toContain("worker.internal");
    expect(checkChange(base, withWorker({ hostnames, owners: ["dev@example.com"] }))).toEqual([]);
    head.account.groups["shop-team"] = ["new@example.com"];
    head.workers = structuredClone(base.workers);
    expect(checkChange(base, head).map((d) => d.code)).toEqual(["monitoring-audience"]);
  });

  describe("a hostname that moves between monitored services", () => {
    const two = (mine: string[], theirs: string[] | undefined) => {
      const c = withWorker({ hostnames: mine });
      if (theirs) c.workers.push({ source: "workers/site-web.yaml", file: { ...structuredClone(c.workers[0]!.file), name: "site-web", hostnames: theirs } });
      return c;
    };
    const moves = (base: InfraConfig, next: InfraConfig) => checkChange(base, next).filter((d) => d.code.startsWith("hostname-")).map((d) => [d.level, d.code, d.file, d.message]);

    it("is a warning: the new owner's monitoring starts one apply later", () => {
      expect(moves(two(["www.example.com"], []), two([], ["www.example.com"]))).toEqual([["warning", "hostname-moves", "workers/site-web.yaml",
        "www.example.com moves here from mail-engine: site-web's monitoring takes it over once mail-engine has let go of it, with the apply after this one at the earliest"]]);
      expect(moves(two(["www.example.com"], []), two(["www.example.com"], []))).toEqual([]);
      // A droplet's service gives one up; the same between two droplets says nothing while no Worker is monitored.
      const droplet = withWorker({ hostnames: [] });
      root(droplet).monitoring = "web";
      expect(moves(droplet, withWorker({ hostnames: ["brand.example.com"] })).map((d) => d.slice(0, 3))).toEqual([["warning", "hostname-moves", source]]);
    });

    it("both ways at once is an error: neither could go first", () => {
      const message = (from: string, to: string) => `${to} takes a hostname from ${from} while giving one up in the same change, in a circle, so none of them could go first: split it, and first remove one of the hostnames from its old owner`;
      expect(moves(two(["www.example.com"], ["example.net"]), two(["example.net"], ["www.example.com"]))).toEqual([
        ["error", "hostname-swap", source, message("site-web", "mail-engine")], ["error", "hostname-swap", "workers/site-web.yaml", message("mail-engine", "site-web")]]);
      // One that retires lets go of its names whatever it is waited on for.
      expect(moves(two(["www.example.com"], ["example.net"]), two(["example.net"], undefined)).map((d) => d[1])).toEqual(["hostname-moves"]);
    });
  });

  it("joins the desired state apart from the droplets, which monitoredMembers lists first", () => {
    const c = withWorker({ frozen: true });
    root(c).monitoring = "web";
    c.workers.unshift({ source: "workers/api.yaml", file: { name: "api", repo: "https://github.com/example-org/app", owners: ["admins"], proxies: [], hostnames: [], access: [], frozen: false } });
    const desired = buildDesired(c, []);
    const [plain, monitored] = desired.workers;
    expect(plain).toMatchObject({ name: "api", ownerEmails: ["admin@example.com", "ops@example.com"] });
    expect(plain).not.toHaveProperty("monitoring");
    expect(monitored).toMatchObject({ name, ownerEmails: ["dev@example.com"], monitoring: { service } });
    expect(monitored!.ownerSetId).toBe(monitored!.monitoring!.ownerSetId);
    expect(monitoredMembers(desired)).toEqual([
      { kind: "droplet", name: shop, label: shop, source: `droplets/${shop}.yaml`, monitoring: desired.droplets[0]!.monitoring,
        ownerEmails: ["dev@example.com"], ownerSetId: peopleSetId(["dev@example.com"]), env: "prod", frozen: false },
      { kind: "worker", name: service, label: name, source, monitoring: monitored!.monitoring,
        ownerEmails: ["dev@example.com"], ownerSetId: peopleSetId(["dev@example.com"]), frozen: true },
    ]);
  });
});
