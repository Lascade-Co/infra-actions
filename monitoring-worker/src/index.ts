import { bearer, isCommand, matches, observation, permits, readBody, sha256, trust } from "./auth.js";
import type { OneUptimeEnv } from "./delivery.js";
import { collectEdge, isDataQuality } from "./edge.js";
import { SHADOW_PAGE_SIZE } from "./storage.js";
import type { EdgeCollection } from "./types.js";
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

// Reject obviously weak or header-unsafe values; independent random generation is a deploy requirement.
function heartbeatCredential(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{32,256}$/.test(value) && new Set(value.toLowerCase()).size >= 8;
}

async function pingHeartbeat(env: Env & OneUptimeEnv): Promise<boolean> {
  const { WORKER_HEARTBEAT_URL: raw, WORKER_HEARTBEAT_ORIGIN: origin, WORKER_HEARTBEAT_SECRET: secret } = env;
  if (!heartbeatCredential(secret) || typeof raw !== "string" || raw.length > 2048 ||
      !raw.startsWith("https://") || /[^\x21-\x7e]|[%@?#\\]/.test(raw)) return false;
  const url = URL.parse(raw);
  if (!url || url.port || url.origin !== origin) return false;
  // Compare the bare canonical origin above and reject path aliases before the fetch can normalize them.
  const startOfPath = raw.indexOf("/", "https://".length);
  if (startOfPath <= "https://".length) return false;
  const path = raw.slice(startOfPath);
  if (url.pathname !== path || !/^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]+$/.test(path)) return false;
  const pathSecret = path.slice(path.lastIndexOf("/") + 1);
  if (!heartbeatCredential(pathSecret) || url.href.toLowerCase().includes(secret.toLowerCase()) ||
      secret.toLowerCase().includes(pathSecret.toLowerCase())) return false;
  // Both heartbeat credentials must be generated independently, not copied from another binding.
  const operatorProofs = [env.OPERATOR_READ_SHA256, env.OPERATOR_WRITE_SHA256];
  if ([env.ANALYTICS_TOKEN, env.ONEUPTIME_API_KEY, env.ONEUPTIME_ACCESS_CLIENT_ID, env.ONEUPTIME_ACCESS_CLIENT_SECRET,
    ...operatorProofs].some((value) => value === secret || value === pathSecret)) return false;
  const candidateProofs = await Promise.all([sha256(secret), sha256(pathSecret)]);
  if (operatorProofs.some((proof) => candidateProofs.some((candidate) => matches(candidate, proof)))) return false;
  const response = await fetch(url, {
    headers: { "X-OneUptime-Secret": secret }, signal: AbortSignal.timeout(4000), redirect: "manual",
  });
  await response.body?.cancel();
  return response.ok;
}

async function evaluate(env: Env, at: number): Promise<boolean> {
  // Tombstones are configuration fences, not monitoring targets.
  const services = [...new Set(trust(env).deployments.map((d) => d.service))];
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
  let collection: EdgeCollection = { recent: [], baseline: [], issues: [] };
  if (targets.length) {
    if (cooldown > Date.now()) collection.issues.push("rate_limited");
    else if (!env.ANALYTICS_TOKEN) collection.issues.push("transport");
    else collection = await collectEdge(targets, at, (query, signal) => fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST", headers: { authorization: `Bearer ${env.ANALYTICS_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(query), signal, redirect: "manual",
    }));
  }
  const retryAt = collection.retryAfterMs === undefined ? cooldown : Math.max(cooldown, Date.now() + collection.retryAfterMs);
  // Sampled analytics is a data-quality state of the services it affected, not a pipeline fault.
  const faults = collection.issues.filter((issue) => !isDataQuality(issue));
  const recorded = await Promise.allSettled(inputs.map(({ stub, generation, revision, target }) => stub.edge(generation, revision, {
    recent: collection.recent.filter((e) => e.service === target?.root),
    baseline: collection.baseline.filter((e) => e.service === target?.root),
    issues: target && collection.sampled?.includes(target.root) ? [...faults, "sampled"] : faults,
  }, at, retryAt)));
  if (inputs.length < services.length || faults.length ||
      recorded.some((r) => r.status !== "fulfilled" || !r.value)) return false;
  // Independent, deployment-secret heartbeat only; never probe sites.
  return pingHeartbeat(env);
}

export default {
  async fetch(req, env) {
    try { return await route(req, env); }
    catch { console.error({ event: "coordinator_unavailable" }); return reply(503); }
  },
  async scheduled(controller, env) {
    const healthy = await evaluate(env, controller.scheduledTime).catch(() => false);
    if (!healthy) console.warn({ event: "monitoring_pipeline_degraded" });
  },
} satisfies ExportedHandler<Env>;
