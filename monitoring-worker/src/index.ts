import { bearer, heartbeatTarget, isCommand, matches, observation, permits, readBody, sha256, trust } from "./auth.js";
import type { OneUptimeEnv } from "./delivery.js";
import { describeFailures } from "./edge-details.js";
import { collectEdge, isDataQuality } from "./edge.js";
import { AGENT, brokenLinks, linksDue } from "./links.js";
import { findMissingPages } from "./missing-pages.js";
import { collectRuns, type RunsCollection, type RunsTarget } from "./runs-collect.js";
import { SHADOW_PAGE_SIZE } from "./storage.js";
import { sendTraffic, type TrafficEnv } from "./traffic.js";
import type { EdgeCollection, EdgeIssue, QueryGraphQL } from "./types.js";
export { Coordinator } from "./coordinator.js";

const reply = (status: number, data?: unknown) => Response.json(data ?? { ok: status === 200 }, {
  status, headers: { "cache-control": "no-store" },
});

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  if (url.protocol !== "https:") return reply(400);
  const event = url.pathname === "/v1/events" && req.method === "POST";
  const status = url.pathname === "/v1/status" && req.method === "GET";
  const shadow = url.pathname === "/v1/shadow" && req.method === "GET";
  const config = url.pathname === "/v1/config" && req.method === "PUT";
  if (!event && !status && !shadow && !config) return reply(404);
  const trusted = trust(env);
  const proof = await bearer(req);
  if (!proof || (!event && !matches(proof, config ? env.OPERATOR_WRITE_SHA256 : env.OPERATOR_READ_SHA256))) return reply(403);
  if (shadow) {
    const params = url.searchParams;
    const service = params.get("service"), cursor = params.get("cursor"), limit = params.get("limit");
    if (!service || params.size !== 1 + Number(cursor !== null) + Number(limit !== null) ||
        (cursor !== null && !/^\d{1,16}(?:\.\d{1,16}){3}$/.test(cursor)) ||
        (limit !== null && (!/^[1-9]\d?$/.test(limit) || Number(limit) > SHADOW_PAGE_SIZE))) return reply(400);
    if (!trusted.names.has(service)) return reply(404);
    const page = await env.COORDINATORS.getByName(service).shadow(Number(limit ?? SHADOW_PAGE_SIZE), cursor);
    return typeof page === "number" ? reply(page) : reply(200, page);
  }
  if (status) {
    const service = url.searchParams.get("service");
    if (url.searchParams.size !== 1 || !service || !trusted.names.has(service)) return reply(404);
    return reply(200, await env.COORDINATORS.getByName(service).status());
  }
  if (url.search) return reply(400);
  const body = await readBody(req);
  if ("error" in body) return reply(body.error);
  const input = body.value;
  if (event) {
    if (!observation(input, Date.now())) return reply(400);
    // Only an authenticated, scoped service may select an object. Its durable state, not
    // the order of version bindings, decides which generation(s) may accept the event.
    if (!trusted.deployments.some((d) => permits(d, input, proof))) return reply(403);
    const receipt = await env.COORDINATORS.getByName(input.service).ingest(input, proof);
    return typeof receipt === "number" ? reply(receipt) : reply(200, receipt);
  }
  if (!isCommand(input)) return reply(400);
  const allowed = (input.action === "revoke" ? trusted.tombstones : trusted.deployments)
    .find((s) => s.service === input.service && s.generation === input.generation);
  if (!allowed) return reply(409);
  const code = await env.COORDINATORS.getByName(allowed.service).configure(input);
  return code === "closing-out" ? reply(409, { ok: false, reason: code }) : reply(code);
}

async function pingHeartbeat(env: Env & OneUptimeEnv): Promise<boolean> {
  const { WORKER_HEARTBEAT_URL: raw, WORKER_HEARTBEAT_ORIGIN: origin, WORKER_HEARTBEAT_SECRET: secret } = env;
  // The shared rule set (src/monitoring/worker-contract.ts), also applied by the bootstrap before it stores values.
  const target = heartbeatTarget(raw, origin, secret);
  if ("problem" in target || typeof secret !== "string") return false;
  const { url, pathSecret } = target;
  // Both heartbeat credentials must be generated independently, not copied from another binding.
  const operatorProofs = [env.OPERATOR_READ_SHA256, env.OPERATOR_WRITE_SHA256];
  if ([env.ANALYTICS_TOKEN, env.ONEUPTIME_API_KEY, env.ONEUPTIME_ACCESS_CLIENT_ID, env.ONEUPTIME_ACCESS_CLIENT_SECRET,
    ...operatorProofs].some((value) => value === secret || value === pathSecret)) return false;
  const candidateProofs = await Promise.all([sha256(secret), sha256(pathSecret)]);
  if (operatorProofs.some((proof) => candidateProofs.some((candidate) => matches(candidate, proof)))) return false;
  const response = await fetch(url, {
    // Not X-OneUptime-Secret: OneUptime strips that name (its project incoming-request secret) before criteria see it.
    headers: { "X-Lascade-Heartbeat-Secret": secret }, signal: AbortSignal.timeout(4000), redirect: "manual",
  });
  await response.body?.cancel();
  return response.ok;
}

const API = "https://api.cloudflare.com/client/v4";

/** The Workers' runs. Whatever goes wrong here concerns them alone, so it ends as an issue and never as an error. */
async function readRuns(env: Env, account: string | undefined, targets: readonly RunsTarget[], at: number, limited: boolean,
    send: QueryGraphQL): Promise<RunsCollection> {
  const failed = (issue: EdgeIssue): RunsCollection =>
    ({ payloads: new Map(), issues: [issue], byService: new Map(targets.map((t) => [t.service, [issue]])) });
  if (limited) return failed("rate_limited");
  if (!env.ANALYTICS_TOKEN || !account) return failed("runs");
  return collectRuns(targets, at, account, send, (worker, signal) => fetch(`${API}/accounts/${account}/workers/scripts/${worker}/schedules`, {
    headers: { authorization: `Bearer ${env.ANALYTICS_TOKEN}` }, signal, redirect: "manual",
  })).catch(() => failed("runs"));
}

async function evaluate(env: Env & TrafficEnv, at: number, background: (work: Promise<unknown>) => void): Promise<boolean> {
  // Tombstones are configuration fences, not monitoring targets.
  const { deployments, account } = trust(env);
  const services = [...new Set(deployments.map((d) => d.service))];
  if (!services.length) return true;
  // One unavailable coordinator must not stop the others; it still withholds the pipeline heartbeat.
  const settled = await Promise.allSettled(services.map(async (name) => {
    const stub = env.COORDINATORS.getByName(name);
    return { stub, ...(await stub.collection()) };
  }));
  const inputs = settled.flatMap((r) => r.status === "fulfilled" ? [r.value] : []);
  // Before the first activation there is nothing to collect: every coordinator answering is the whole check.
  if (!inputs.some(({ generation }) => generation !== null)) return inputs.length === services.length && pingHeartbeat(env);
  const targets = inputs.flatMap(({ target }) => target ? [target] : []);
  const cooldown = Math.max(0, ...inputs.map((i) => i.cooldown));
  const graphql = (headers: Record<string, string> = {}): QueryGraphQL => (query, signal) => fetch(`${API}/graphql`, {
    method: "POST", headers: { authorization: `Bearer ${env.ANALYTICS_TOKEN}`, "content-type": "application/json", ...headers },
    body: JSON.stringify(query), signal, redirect: "manual",
  });
  const send = graphql();
  let collection: EdgeCollection = { recent: [], baseline: [], issues: [] };
  if (targets.length) {
    if (cooldown > Date.now()) collection.issues.push("rate_limited");
    else if (!env.ANALYTICS_TOKEN) collection.issues.push("transport");
    else {
      collection = await collectEdge(targets, at, send);
      if (!collection.issues.includes("rate_limited")) await Promise.all([
        describeFailures(collection.recent, targets, send, collection.baseline),
        // Counted against each zone's own limit: the totals use most of the token's.
        findMissingPages(collection.recent, targets, at, graphql({ "X-Rate-Limit-Type": "account-based" })),
      ]);
    }
  }
  const retryAt = collection.retryAfterMs === undefined ? cooldown : Math.max(cooldown, Date.now() + collection.retryAfterMs);
  // Sampled analytics is a data-quality state of the services it affected, not a pipeline fault.
  const faults = collection.issues.filter((issue) => !isDataQuality(issue));
  // Both use one token, so a limit on the traffic queries holds for the runs too.
  const jobs = inputs.flatMap(({ runs }) => runs ? [runs] : []);
  const reading = jobs.length ? readRuns(env, account, jobs, at, cooldown > Date.now() || faults.includes("rate_limited"), send) : undefined;
  const recorded = await Promise.allSettled(inputs.map(async ({ stub, generation, revision, target, runs }) => {
    // Only a Worker's service waits for the runs, and only it carries their faults.
    const read = runs ? await reading : undefined;
    const issues = [...new Set([...faults, ...(runs && read?.byService.get(runs.service) || [])])];
    return stub.edge(generation, revision, {
      recent: collection.recent.filter((e) => e.service === target?.root),
      baseline: collection.baseline.filter((e) => e.service === target?.root),
      issues: target && collection.sampled?.includes(target.root) ? [...issues, "sampled"] : issues,
    }, at, read?.retryAfterMs === undefined ? retryAt : Math.max(retryAt, Date.now() + read.retryAfterMs), runs ? read?.payloads.get(runs.service) : undefined);
  }));
  // After every check has its minute, and beside what is left of this run: a slow or failed send delays nothing.
  background(sendTraffic(env, collection.recent, at).then((sent) => { if (!sent) console.warn({ event: "traffic_metrics_not_sent" }); }));
  const due = linksDue(targets, at), site = inputs.find(({ target }) => target && target === due);
  if (due && site) background(brokenLinks(due, at, (url, signal) => fetch(url, { headers: { "user-agent": AGENT, accept: "text/html" }, redirect: "manual", signal }))
    .then((broken) => broken && site.stub.links(site.generation, broken)).catch(() => console.warn({ event: "links_unchecked", service: due.root })));
  const unread = (await reading)?.issues.some((issue) => !isDataQuality(issue));
  if (inputs.length < services.length || faults.length || unread ||
      recorded.some((r) => r.status !== "fulfilled" || !r.value)) return false;
  // Independent, deployment-secret heartbeat only. It says nothing about any site.
  return pingHeartbeat(env);
}

export default {
  async fetch(req, env) {
    try { return await route(req, env); }
    catch { console.error({ event: "coordinator_unavailable" }); return reply(503); }
  },
  async scheduled(controller, env, ctx) {
    const healthy = await evaluate(env, controller.scheduledTime, (work) => ctx.waitUntil(work)).catch(() => false);
    if (!healthy) console.warn({ event: "monitoring_pipeline_degraded" });
  },
} satisfies ExportedHandler<Env>;
