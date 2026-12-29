import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { buildDesired, monitoredMembers } from "../../src/core/desired.js";
import { loadInfraFiles, type InfraFiles } from "../../src/core/loader.js";
import type { DropletFile } from "../../src/core/model.js";
import { peopleSetId } from "../../src/core/naming.js";
import { readiness, type PilotEvidence } from "../../src/monitoring/readiness.js";
import { compare, type ShadowCoverage, type ShadowRecord } from "../../src/monitoring/shadow-report.js";
import type { AgentObservationV1, MonitoringMode, Severity } from "../../src/monitoring/types.js";
import { workerConfig, workerConfigJson, type ServiceConfig } from "../../src/monitoring/worker-config.js";
import { trust } from "../../src/monitoring/worker-contract.js";
import { policyKeys, refsFrom } from "../../src/oneuptime/refs.js";
import { exampleFiles, monitoredExample } from "../helpers.js";

// Use the Worker's Miniflare harness without pulling its Cloudflare types into A's tsconfig.
interface Reply { status: number; json(): Promise<unknown> }
interface RuntimeClient {
  event(body: AgentObservationV1, token: string): Promise<Reply>;
  command(action: string, generation?: number, service?: string, proofs?: { node: string; bootId: string; switchedAt: number }[]): Promise<Reply>;
  control(action: string, at: number, data?: unknown[], service?: string): Promise<number | null>;
  status(service?: string): Promise<unknown>;
  activateWorker(): Promise<void>;
  calls: NonNullable<Delivery["effect"]>[];
  send(path: string, method: string, token: string): Promise<Reply>;
  evict(): Promise<void>;
}
interface Delivery {
  effect?: { id: string; kind: string; at: number; severity?: Severity; callAt?: number; notificationId?: string };
  key?: string;
  context: { incidentId?: string; pageId?: string; routing: ServiceConfig["routing"] };
}
interface Harness {
  runtime(options: { bindings: Record<string, string>; analytics: typeof analytics;
    schedules?: (worker: string) => Response; provider: (req: Delivery) => Promise<unknown> }, run: (client: RuntimeClient) => Promise<void>): Promise<void>;
  fixture(services: ServiceConfig[]): Record<string, string>;
  key(node: string): string;
  heartbeat(node: string): Extract<AgentObservationV1, { kind: "heartbeat" }>;
  start: number;
  min: number;
  root: string;
  node: string;
  red: string;
  blue: string;
  read: string;
  engine: string;
  account: string;
  confirmed: object;
  accountApi(clock: { now: number }): {
    crons: string[];
    status: (minute: number) => string;
    analytics(req: unknown): Promise<Response>;
    schedules(name: string): Response;
  };
}
const harness = fileURLToPath(new URL("../../monitoring-worker/test/runtime.ts", import.meta.url));
const { runtime, fixture, key, heartbeat, start, min, root, node, red, blue, read, engine, account, confirmed, accountApi } =
  await import(harness) as Harness;
const at = (minute: number) => start + minute * min;
// The Worker judges a minute only once it has settled: the cron that first judges the minute
// closing at at(n) runs at settled(n). Agent events and alarms around that cron use the same wall clock.
const { SETTLE_MINUTES } = await import(fileURLToPath(new URL("../../monitoring-worker/src/edge.ts", import.meta.url))) as { SETTLE_MINUTES: number };
const settled = (minute: number) => at(minute + SETTLE_MINUTES);
const zone = "a".repeat(32);
const levels = ["critical", "major", "minor"] as const;

async function deployment(mode: MonitoringMode) {
  const { config, diagnostics } = loadInfraFiles(await exampleFiles());
  expect(diagnostics).toEqual([]);
  if (!config) throw new Error("invalid example checkout");
  config.account.cloudflare.zones = ["example.test"];
  config.account.cloudflare.service_tokens["infra-monitoring"] = "00000000-0000-4000-8000-000000000101";
  config.account.monitoring = { agent: { version: "1.2.3" } };
  config.agentReleases = { "1.2.3": { version: "1.2.3", sha256: { "linux-amd64": "c".repeat(64) } } };
  const droplet = (name: string, role: "manager" | "worker", monitoring: DropletFile["monitoring"]): DropletFile => ({
    name, repo: "https://github.com/example-org/app", env: "staging", frozen: false, ssh: ["admins"], owners: ["shop-team"], allow: { ip: [], droplet: [], tunnel: [] },
    swarm: { cluster: "shop", role, encrypted_overlay: false }, monitoring,
  });
  const web = droplet(root, "manager", { mode, incident: { recovery_minutes: 30 }, checks: {
    http_unavailable: { enabled: true, duration_minutes: 1, severity: "critical" },
    brand_unreachable: { enabled: true, severity: "major" },
    flapping: { enabled: true, failures: 3, window_minutes: 30, severity: "critical" },
  } });
  web.web = { hostnames: [red, blue], origin: "https://origin.example.test", health_accept_app_404: false,
    access: [{ path: "/", who: ["everyone"] }] };
  const linked = droplet(node, "worker", { mode, service: root, workloads: ["shop/jobs"], incident: { recovery_minutes: 30 },
    diagnostics: { docker_events: true }, checks: { container_restart: { enabled: true, severity: "minor" } } });
  config.workers = [];
  config.droplets = [web, linked].map((file) => ({ file, source: `droplets/${file.name}.yaml` }));
  const desired = buildDesired(config, []);
  const ownerSet = desired.droplets.find((d) => d.name === root)?.ownerSetId;
  if (!ownerSet) throw new Error("example service has no resolved owners");
  const policies = policyKeys(ownerSet);
  const refs = refsFrom(Object.fromEntries(levels.map((level) => [policies[level], `policy-${level}`])), {},
    levels.map((name) => ({ name, id: `incident-${name}` })), levels.map((name) => ({ name, id: `alert-${name}` })));
  const { services: [service] } = workerConfig(desired, refs, {
    zones: [{ name: "example.test", id: zone }], generations: new Map([[root, 1]]), credentialGenerations: new Map([[node, 1]]),
  });
  if (!service) throw new Error("example service was not built");
  return service;
}

// Fake analytics, not the evaluator. Both brands return failures while the root stays healthy.
async function analytics(req: { json(): Promise<unknown> }) {
  const { variables: { zone0, scope0 } } = await req.json() as { variables: { zone0: string; scope0: {
    datetime_geq: string; datetime_lt: string; requestSource: string; OR: { clientRequestHTTPHost: string }[];
  } } };
  expect(zone0).toBe(zone);
  expect(scope0.requestSource).toBe("eyeball");
  const names = scope0.OR.map((h) => h.clientRequestHTTPHost);
  expect(new Set(names)).toEqual(new Set([root, red, blue]));
  const rows = [];
  for (let t = Math.max(at(0), Date.parse(scope0.datetime_geq)); t < Date.parse(scope0.datetime_lt); t += min) {
    const m = (t - at(0)) / min;
    for (const name of names) {
      const failed = name === red ? [0, 1, 2, 9, 10].includes(m) : name === blue && [1, 2, 3, 19, 20].includes(m);
      const status = failed ? 503 : 200;
      rows.push({ count: name === root ? 100 : 10, avg: { sampleInterval: 1 }, dimensions: {
        clientRequestHTTPHost: name, datetimeMinute: new Date(t).toISOString(), edgeResponseStatus: status, originResponseStatus: status,
      } });
    }
  }
  return Response.json({ data: { viewer: { z0: [{ httpRequestsAdaptiveGroups: rows }] } } });
}

function externalProvider() {
  const incidents: { key: string; id: string }[] = [], requests: Delivery[] = [];
  const receive = async (request: Delivery) => {
    requests.push(request);
    const { effect, key, context } = request;
    if (effect?.kind === "open") {
      incidents.push({ key: effect.id, id: `example-incident-${incidents.length + 1}` });
      return { disposition: "uncertain" }; // Create succeeded remotely; its response was lost.
    }
    const incident = incidents.find((i) => key ? i.key === key : i.id === context.incidentId);
    if (!incident) return null;
    return { disposition: "confirmed", incidentId: incident.id,
      ...(effect?.kind === "page" && { pageId: `page-for-${effect.id}` }) };
  };
  return { incidents, requests, receive };
}

it.each<MonitoringMode>(["live", "shadow"])("one_timeline (%s)", async (mode) => {
  const service = await deployment(mode);
  const reporter = service.nodes.find((n) => n.node === node)!;
  for (const level of levels) expect(service.routing?.[level]).toEqual(mode === "live"
    ? { policyId: `policy-${level}`, severityId: `incident-${level}`, alertSeverityId: `alert-${level}` } : undefined);
  const provider = externalProvider();
  // runtime installs an outboundService intercept, never passes requests through, and checks unexpected traffic.
  await runtime({ bindings: fixture([service]), analytics, provider: provider.receive }, async (c: RuntimeClient) => {
    const effects = () => provider.requests.flatMap(({ effect }) => effect ? [effect] : []);
    const pages = () => effects().filter((e) => e.kind === "page");
    async function drain(now: number) {
      let wake = await c.control("wake", now);
      for (let i = 0; wake !== null && wake <= now && i < 12; i++) wake = await c.control("alarm", now);
      expect(wake === null || wake > now).toBe(true);
    }
    let through = 0;
    async function collect(until: number) {
      while (through < until) {
        const now = settled(++through);
        await c.control("cron", now);
        await drain(now);
      }
      expect(await c.status()).toMatchObject({ lastProcessedMinute: at(until - 1), pipeline: { healthy: true } });
    }
    async function episode(severity: Severity | null, pageCount: number, recoveredAt?: number) {
      expect(await c.status()).toMatchObject({ incidentGeneration: 1, activeSeverity: severity, pendingSeverity: severity, queued: 0,
        ...(recoveredAt !== undefined && { recoveredAt }),
        ...(mode === "live" ? { outboundPages: pageCount } : { outboundPages: 0, shadow: { open: 1, page: pageCount } }),
      });
    }
    const accept = async (event: AgentObservationV1) => {
      const response = await c.event(event, key(node));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ accepted: true });
    };

    await c.control("advance", start - 1);
    expect((await c.command("prepare")).status).toBe(200);
    await c.control("advance", start);
    const beat = heartbeat(node);
    await accept({ ...beat, payload: { ...beat.payload, version: reporter.version!, configHash: reporter.configHash, features: ["docker_events"] } });
    expect((await c.command("activate", 1, root, [{ node, bootId: beat.payload.bootId, switchedAt: start - 1 }])).status).toBe(200);
    await collect(2); // First Major: two failing red minutes, enough healthy root traffic.
    if (mode === "live") {
      expect(effects()).toMatchObject([{ kind: "open", severity: "major", at: at(2) }]);
      const retry = await c.control("wake", settled(2));
      expect(retry).toBeGreaterThan(settled(2));
      expect(retry).toBeLessThan(settled(3));
      await c.evict();
      await c.control("alarm", settled(2)); // stale delivery before the persisted retry is due
      expect(provider.requests).toHaveLength(1);
      await drain(retry!);
      expect(provider.requests.filter((r) => r.key).map((r) => r.key)).toEqual([effects()[0]!.id]);
    }
    await episode("major", 1);

    await collect(3); // Blue now also fails, within the same episode.
    // The loss keeps its time inside the failing minutes; the agent delivers it at the settled cron's wall
    // time. Its replay after collect(6) is then exactly at the inclusive 5-minute freshness bound.
    const oom: AgentObservationV1 = { v: 1, kind: "host", service: root, node, id: "loss:job-1", at: at(3),
      payload: { signal: "container_restart", workload: "shop/jobs", taskId: "job-1", active: false, oom: true, exitCode: 137 } };
    await accept(oom);
    await drain(settled(3));
    await collect(4); // Red has recovered, but the remaining blue failure must hold the incident active.
    await episode("major", 1);
    await collect(5);
    await episode(null, 1, at(5));
    await collect(6);
    const firstRecovery = provider.requests.length;
    const recovered = await c.status();
    await c.evict();
    await accept(oom); // Still in the replay window, but arrived after confirmed recovery.
    await c.control("alarm", settled(6));
    expect(provider.requests).toHaveLength(firstRecovery);
    expect(await c.status()).toEqual(recovered);

    await collect(11);
    await episode("major", 2); // Counting overlap/replay as new starts would promote too early.
    await collect(12);
    await episode(null, 2, at(12));
    await collect(21); // Also crosses the first canceled Major's original call time.
    await episode("critical", 3);
    await collect(22);
    await episode(null, 3, at(22));
    const afterThirdRecovery = provider.requests.length;
    await c.evict();
    await collect(51); // Cross the second canceled call and stop just before 30 healthy minutes.
    await episode(null, 3, at(22));
    expect(provider.requests).toHaveLength(afterThirdRecovery);
    await collect(52);
    await c.evict();
    await c.control("alarm", settled(52)); // duplicate close alarm, after eviction
    expect(await c.status()).toMatchObject({ incidentGeneration: 1, activeSeverity: null, pendingSeverity: null, queued: 0 });

    if (mode === "shadow") {
      expect(provider.requests).toEqual([]);
      const response = await c.send(`/v1/shadow?service=${root}`, "GET", read);
      expect(response.status).toBe(200);
      const { records, coverage, nextCursor } = await response.json() as { records: ShadowRecord[]; coverage: ShadowCoverage; nextCursor: string | null };
      expect(nextCursor).toBeNull();
      // Analytics covered every minute. A returning brand's first failed minute still
      // has no check verdict until the second sample, so the incident is partial.
      expect(records).toMatchObject([{ start: at(2), end: at(52), severity: "critical", pages: 3, evidenceQuality: "partial",
        checks: ["brand_unreachable", "container_restart"] }]);
      const legacy = [red, blue].map((brand, i) => ({ id: `legacy-${i}`, service: root, environment: "staging", monitor: brand,
        start: at(2 + i), end: at(5) }));
      const report = compare(records, legacy, { coverage: [coverage], window: { from: at(0), to: at(52) } });
      expect(report).toMatchObject({ matched: 1, extra: 0, unmatchedLegacy: 0, partial: 1, unknownMinutes: 0, coveredMinutes: 52 });
      expect(report.detail.incidents[0]?.legacyIncidentIds).toEqual(["legacy-0", "legacy-1"]);

      // Feed measured coverage over a full proposed pilot window. Deliberately omit
      // unmeasured operational checks: this simulation cannot certify a rollout.
      const measured = {
        expectedServices: [{ service: root, environment: "staging" }],
        comparisonWindow: { from: at(52 - 7 * 24 * 60), to: at(52), reviewed: true },
        services: [{ service: root, days: 0, ownerReviewedDifferences: null,
          coverage: { ...coverage, gaps: records.filter((r) => r.evidenceQuality === "unknown") } }],
      } satisfies Pick<PilotEvidence, "expectedServices" | "comparisonWindow" | "services">;
      const gate = readiness(measured as unknown as PilotEvidence);
      expect(gate.ready).toBe(false);
      expect(gate.blockers.some((blocker) => blocker.startsWith(`services.${root}.coverage:`))).toBe(true);
      return;
    }

    expect(provider.incidents).toHaveLength(1);
    const writes = effects();
    expect(new Set(writes.map((e) => e.id)).size).toBe(writes.length);
    const followups = provider.requests.filter((r) => r.effect && r.effect.kind !== "open");
    const [incident] = provider.incidents;
    expect(provider.requests.flatMap(({ key }) => key === undefined ? [] : [key])).toEqual([incident!.key]);
    expect(new Set(followups.map((r) => r.context.incidentId))).toEqual(new Set([incident!.id]));
    expect(writes).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "open", signals: expect.arrayContaining([expect.objectContaining({ evidence: expect.objectContaining({ hosts: [red] }) })]) }),
      expect.objectContaining({ kind: "note", signals: expect.arrayContaining([expect.objectContaining({ active: true, evidence: expect.objectContaining({ hosts: [blue] }) })]) }),
      expect.objectContaining({ kind: "note", signals: expect.arrayContaining([expect.objectContaining({ check: "container_restart", evidence: expect.objectContaining({ node, oom: true, exitCode: 137 }) })]) }),
    ]));
    expect(pages().map(({ severity, at, callAt }) => [severity, at, callAt])).toEqual([
      ["major", at(2), at(17)], ["major", at(11), at(26)], ["critical", at(21), at(21)],
    ]);
    expect(followups.filter(({ effect }) => effect?.kind === "page").map(({ effect, context }) =>
      context.routing?.[effect!.severity!].policyId)).toEqual(["policy-major", "policy-major", "policy-critical"]);
    expect(followups.filter(({ effect }) => effect?.kind === "cancel").map(({ effect, context }) =>
      [effect!.at, effect!.notificationId, context.pageId])).toEqual(pages().map((page, i) =>
      [at([5, 12, 22][i]!), page.id, `page-for-${page.id}`]));
    expect(writes.filter((e) => e.kind === "resolve")).toMatchObject([{ at: at(52), reason: "healthy" }]);
  });
});


// ---------- from a Worker's file to its page ----------

// The titles that the OneUptime adapter gives a delivered effect; the provider double stands in for the adapter.
const { incidentTitle, alertTitle } = await import(fileURLToPath(new URL("../../monitoring-worker/src/delivery-text.ts", import.meta.url))) as {
  incidentTitle(effect: object): string; alertTitle(effect: object): string;
};
const owners = { admins: ["admin@example.com", "ops@example.com"], "shop-team": ["dev@example.com"] };

/** What workerConfig publishes for a checkout, and the bindings that carry exactly that text to the monitoring Worker. */
function publish(files: InfraFiles) {
  const { config, diagnostics } = loadInfraFiles(files);
  expect(diagnostics).toEqual([]);
  if (!config) throw new Error("invalid example checkout");
  const desired = buildDesired(config, []);
  // Each group pages through policies of its own, so a route taken from the wrong owners shows.
  const policies = Object.fromEntries(Object.entries(owners).flatMap(([group, emails]) => {
    const keys = policyKeys(peopleSetId(emails));
    return levels.map((level) => [keys[level], `${group}-${level}`]);
  }));
  const refs = refsFrom(policies, {}, levels.map((name) => ({ name, id: `incident-${name}` })), levels.map((name) => ({ name, id: `alert-${name}` })));
  const published = workerConfig(desired, refs, {
    zones: [{ name: "example.com", id: zone }, { name: "example.net", id: "b".repeat(32) }],
    generations: new Map(monitoredMembers(desired).map((m) => [m.monitoring.service, 1])), credentialGenerations: new Map(),
  });
  const bindings = { ...fixture([]), MONITORING_CONFIG: workerConfigJson(published), MONITORING_VERIFIERS: "[]" };
  return { published, bindings };
}

it.each([["the example checkout", exampleFiles], ["with droplets monitored too", monitoredExample]] as const)(
  "the monitoring Worker trusts what a Worker file publishes (%s)", async (_, checkout) => {
    const files = await checkout();
    const trusted = trust(publish(files).bindings);
    expect(trusted.account).toBe("0123456789abcdef0123456789abcdef");
    const [service, ...others] = trusted.deployments.filter((d) => d.service === engine);
    expect(others).toEqual([]);
    expect(service?.nodes.map((n) => n.node)).toEqual([engine]);
    expect(service?.nodes[0]).not.toHaveProperty("version");

    const { "workers/mail-engine.yaml": removed, ...rest } = files;
    expect(removed).toBeDefined();
    const without = publish(rest);
    expect(without.published).not.toHaveProperty("account");
    expect(trust(without.bindings).account).toBeUndefined();
  });

it.each<MonitoringMode>(["live", "shadow"])("a Worker file's hourly job fails and recovers (%s)", async (mode) => {
  const files = await exampleFiles();
  // The account id that the harness's fake account API answers for.
  files["account.yaml"] = files["account.yaml"]!.replace("0123456789abcdef0123456789abcdef", account);
  files["workers/mail-engine.yaml"] = files["workers/mail-engine.yaml"]!
    .replace("owners: [admins]", "owners: [shop-team]")
    .replace(/^monitoring: worker$/m, mode === "live" ? "monitoring: worker" : "monitoring: { profile: worker, mode: shadow }");
  const { published, bindings } = publish(files);
  expect(published.services).toMatchObject([{ service: engine, mode, hosts: [] }]);

  const clock = { now: start }, api = accountApi(clock), requests: Delivery[] = [];
  api.crons = ["0 * * * *"];
  api.status = (minute) => minute === 60 ? "scriptThrewException" : "success";
  const provider = async (request: Delivery) => {
    requests.push(request);
    return { ...confirmed, ...(request.effect?.kind === "page" && { pageId: `page-for-${request.effect.id}` }) };
  };
  await runtime({ bindings, analytics: (req) => api.analytics(req), schedules: (name) => api.schedules(name), provider }, async (c) => {
    let through = 0;
    async function run(until: number) {
      while (through < until) {
        clock.now = at(++through);
        await c.control("cron", clock.now);
        let wake = await c.control("wake", clock.now, undefined, engine);
        for (let i = 0; wake !== null && wake <= clock.now && i < 12; i++) wake = await c.control("alarm", clock.now, undefined, engine);
        expect(wake === null || wake > clock.now).toBe(true);
      }
    }
    await c.activateWorker();
    await run(59);
    expect(await c.status(engine)).toMatchObject({ openIncident: false, pipeline: { healthy: true, issues: [] } });
    expect(requests).toEqual([]);

    await run(75);
    if (mode === "shadow") {
      expect(await c.status(engine)).toMatchObject({ activeSeverity: "major", outboundPages: 0, shadow: { open: 1, page: 1 } });
    } else {
      expect(c.calls.map((e) => e.kind)).toEqual(["open", "page"]);
      const [open, page] = c.calls;
      expect(open).toMatchObject({ severity: "major", service: engine, signals: [{ check: "scheduled_job", active: true,
        evidence: { worker: "mail-engine", cron: "0 * * * *", failed: 1, status: "scriptThrewException" } }] });
      expect(incidentTitle(open!)).toBe("mail-engine: job 0 * * * * failed");
      expect(page).toMatchObject({ severity: "major" });
      expect(alertTitle(page!)).toBe("mail-engine (major): job 0 * * * * failed");
      expect(requests.find((r) => r.effect?.kind === "page")?.context.routing?.major).toEqual(
        { policyId: "shop-team-major", severityId: "incident-major", alertSeverityId: "alert-major" });
    }

    // The job runs again at minute 120 and succeeds.
    await run(119);
    expect(await c.status(engine)).toMatchObject({ activeSeverity: "major" });
    expect(c.calls.filter((e) => e.kind === "cancel")).toEqual([]);
    await run(125);
    expect(await c.status(engine)).toMatchObject({ activeSeverity: null });
    if (mode === "live") {
      expect(c.calls.map((e) => e.kind)).toEqual(["open", "page", "cancel", "note"]);
      expect(requests.find((r) => r.effect?.kind === "cancel")).toMatchObject(
        { effect: { notificationId: c.calls[1]!.id }, context: { pageId: `page-for-${c.calls[1]!.id}` } });
      return;
    }
    expect(requests).toEqual([]);
    const { records } = await (await c.send(`/v1/shadow?service=${engine}`, "GET", read)).json() as { records: ShadowRecord[] };
    expect(records.filter((r) => r.wouldPage)).toMatchObject([{ service: engine, severity: "major", pages: 1, checks: ["scheduled_job"] }]);
  });
}, 30_000);
