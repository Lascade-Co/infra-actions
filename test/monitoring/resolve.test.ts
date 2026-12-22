import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { checkChange, checkConfig } from "../../src/checks/index.js";
import { buildDesired } from "../../src/core/desired.js";
import { errorsIn } from "../../src/core/diagnostics.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import type { InfraConfig } from "../../src/core/model.js";
import { peopleSetId } from "../../src/core/naming.js";
import { resolveMonitoring } from "../../src/monitoring/resolve.js";
import type { MonitoringInput, MonitoringOverrides } from "../../src/monitoring/types.js";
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
    name: shop, env: "prod", owners: ["shop-team"], ssh: ["admins", "token:etl"],
    swarm: { cluster: "jobs", role: "manager" }, web: { hostnames: ["brand.example.com"], access: { "/": ["everyone"] } },
    monitors: [], monitoring: "web",
  }),
  [`droplets/${worker}.yaml`]: stringify({
    name: worker, env: "prod", ssh: ["staff"], swarm: { cluster: "jobs", role: "worker" },
  }),
});
if (!loaded.config) throw new Error(JSON.stringify(loaded.diagnostics));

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
    expect(node).toMatchObject({ mode: "shadow", needsAgent: true, version: "1.2.3", workloads: ["shop/web", "shop/tasks"] });
    node.settings.checks.agent_silent!.minutes++;
    node.settings.diagnostics.traces!.slow_request_seconds++;
    node.workloads.pop();
    expect(c).toEqual(original);
    root(c).monitoring = { profile: "django", workloads: ["shop/tasks"] };
    const replaced = valid(c).nodes.get(shop)!;
    expect(replaced.workloads).toEqual(["shop/tasks"]);
    expect(replaced.settings).toEqual(v1.settings);
  });

  it("uses web targets, not legacy monitor selections; no pin, token or enrollment needed for web", () => {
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
    root(c).monitors = [{ type: "http", hostname: "brand.example.com" }];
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

  it("rejects an extra hostname with a numeric final label even if legacy monitors omit it", () => {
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
  it("links a selected worker to the web root without inheriting edge evaluation, host settings or legacy owners", () => {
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

  describe("interim guard: live needs an agent node in the service", () => {
    const why = "mode: live needs an agent node in the service: apply cannot yet retire an edge-only service from the Worker, so once opted out it would keep paging. Use mode: shadow";
    it("refuses a live edge-only service, in resolution and in check, and keeps the node resolved", () => {
      const c = config({ profile: "web", mode: "live" });
      const { nodes, diagnostics } = resolveMonitoring(c);
      expect(errorsIn(diagnostics)).toEqual([{ level: "error", code: "monitoring-live-edge-only", file: `droplets/${shop}.yaml`, droplet: shop,
        path: "monitoring.mode", message: why }]);
      expect(nodes.get(shop)).toMatchObject({ mode: "live", needsAgent: false });
      expect(errorsIn(checkConfig(c)).map((d) => [d.code, d.message])).toEqual([["monitoring-live-edge-only", why]]);
    });
    it("allows a shadow edge-only service", () => {
      for (const input of ["web", { profile: "web", mode: "shadow" }] as const) {
        const c = config(input);
        expect(valid(c).nodes.get(shop)).toMatchObject({ mode: "shadow", needsAgent: false });
        expect(errorsIn(checkConfig(c))).toEqual([]);
      }
    });
    it("allows a live service with an agent node: a linked member's, or the root's own", () => {
      const linked = cohort({ mode: "live" });
      root(linked).monitoring = { profile: "web", mode: "live" };
      expect(valid(linked).nodes.get(shop)).toMatchObject({ mode: "live", needsAgent: false });
      expect(errorsIn(checkConfig(linked))).toEqual([]);
      const own = config({ profile: "docker", mode: "live" });
      expect(valid(own).nodes.get(shop)).toMatchObject({ mode: "live", needsAgent: true });
      expect(errorsIn(checkConfig(own))).toEqual([]);
    });
  });

  it("rejects_bad_links", () => {
    rejected(cohort({ service: "brand.example.com" }), worker, "monitoring.service");
    rejected(cohort({ service: worker }), worker, "monitoring.service");
    rejected(cohort({ workloads: [] }), worker, "monitoring.workloads");
    rejected(cohort({ mode: "live" }), worker, "monitoring.mode");
    rejected(cohort({ incident: { recovery_minutes: 15 } }), worker, "monitoring.incident.recovery_minutes");
    const invalid: Array<(c: InfraConfig) => void> = [
      (c) => { delete root(c).monitoring; }, (c) => { delete root(c).web; },
      (c) => { member(c).swarm!.cluster = "other"; }, (c) => { delete root(c).swarm; },
      (c) => { member(c).env = "staging"; }, (c) => { delete member(c).env; delete root(c).env; },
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

  it("requires valid owner mappings without legacy monitoring or OneUptime and surfaces changes to the expanded audience", () => {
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

  it("exposes installer intent separately, even when frozen, without affecting explicit grants or legacy monitoring", () => {
    const c = cohort();
    member(c).frozen = true;
    const observed = [observedDroplet(shop), observedDroplet(worker)];
    const [site, host] = buildDesired(c, observed).droplets;
    expect(site).toMatchObject({ derivedInstaller: false, monitoring: { needsAgent: false }, sshTokens: ["etl"], monitors: [] });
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
