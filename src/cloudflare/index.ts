// B1: Cloudflare reconcile (ported from the infra-sync Worker). See README.md in this folder.

import type { DesiredState } from "../core/desired.js";
import type { Diagnostic } from "../core/diagnostics.js";
import type { ApplyResult, ModulePlan, PlanOp, Provider, RunContext } from "../core/plan.js";
import { applyOps } from "./apply.js";
import { CfClient } from "./client.js";
import { toOps } from "./ops.js";
import { PHASE } from "./ops.js";
import { adaptDroplets, buildPlan, cfgFrom, snapshotFrom } from "./plan.js";
import type { TakenHostname } from "./taken.js";
import { planWaf } from "./waf.js";
import { planWarp, warpSessionReport } from "./warp.js";
import type { CloudflareObserved } from "./types.js";

export type * from "./types.js";

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function cloudflareClient(ctx: RunContext): CfClient {
  return CfClient.create({
    token: ctx.secrets.require("CF_API_TOKEN"),
    accountId: ctx.account.cloudflare.account_id,
    fetch: ctx.fetch,
    allowWrites: ctx.allowWrites,
  });
}

/**
 * Read-only: zones (account), infrastructure targets, Access apps, the configuration of every
 * tunnel in account.cloudflare.tunnels, every DNS record of every zone, each zone's WAF custom
 * rules (decision 21) and the account's Gateway rules (decision 38; a failed read is kept the same way). A failed tunnel or zone read is kept as { error } so the plan can fail
 * closed (no deletes), as in the Worker; a failed WAF read is kept the same way and becomes an
 * error in the plan (the rest of the plan is still shown). A failed zone, target or app listing
 * (or no zones at all) throws: nothing is planned.
 */
export async function observeCloudflare(ctx: RunContext): Promise<CloudflareObserved> {
  const cf = cloudflareClient(ctx);
  const zones = await cf.listZones();
  if (!zones.length) throw new Error("Cloudflare returned zero zones; refusing to plan");
  const targets = await cf.listTargets();
  const apps = await cf.listAccessApps();
  const tunnels: CloudflareObserved["tunnels"] = {};
  for (const tid of new Set(Object.values(ctx.account.cloudflare.tunnels))) {
    try {
      tunnels[tid] = await cf.getTunnelConfig(tid);
    } catch (e) {
      tunnels[tid] = { error: errText(e) };
    }
  }
  const dns: CloudflareObserved["dns"] = {};
  for (const z of zones) {
    try {
      dns[z.id] = await cf.listDnsRecords(z.id);
    } catch (e) {
      dns[z.id] = { error: errText(e) };
    }
  }
  const waf: CloudflareObserved["waf"] = {};
  for (const z of zones) {
    try {
      waf[z.id] = await cf.getWafEntrypoint(z.id);
    } catch (e) {
      waf[z.id] = { error: errText(e) };
    }
  }
  let gateway: CloudflareObserved["gateway"];
  try {
    gateway = await cf.listGatewayRules();
  } catch (e) {
    gateway = { error: errText(e) };
  }
  return { zones, targets, apps, tunnels, dns, waf, gateway };
}

/**
 * Pure: the Worker's buildPlan/planWeb, with droplet files as input instead of tags +
 * web-config.json, plus allow.tunnel routes and service-token exceptions. Only objects carrying
 * the infra-sync marker are ever updated or deleted. Refuses to plan (one error, no ops) when the
 * account's zones differ from account.cloudflare.zones, because names flatten against the zones.
 */
export function planCloudflare(desired: DesiredState, observed: CloudflareObserved): ModulePlan {
  const want = [...new Set(desired.account.cloudflare.zones.map((z) => z.toLowerCase()))].sort();
  const have = [...new Set(observed.zones.map((z) => z.name.toLowerCase()))].sort();
  if (want.join() !== have.join()) {
    const missing = want.filter((z) => !have.includes(z));
    const extra = have.filter((z) => !want.includes(z));
    return {
      module: "cloudflare",
      ops: [],
      unchanged: 0,
      diagnostics: [
        {
          level: "error",
          code: "cloudflare-zones",
          file: "account.yaml",
          path: "cloudflare.zones",
          message: `the account's zones differ from account.yaml (${[missing.length ? `not in the account: ${missing.join(", ")}` : "", extra.length ? `not in account.yaml: ${extra.join(", ")}` : ""].filter(Boolean).join("; ")}); names flatten against the zones, so nothing is planned until they match`,
        },
      ],
    };
  }
  const snap = snapshotFrom(observed);
  const plan = buildPlan(snap, cfgFrom(desired.account), adaptDroplets(desired));
  const built = toOps(plan, snap, desired);
  // Decision 21: one WAF custom rule per zone, after every other step. A failed WAF read is its own
  // error; it does not count as a read failure of the rest (which would hold every delete back).
  const waf = planWaf(desired, observed, plan.web, {
    phase: PHASE.waf,
    deletionsAllowed: plan.deletionsAllowed,
    ...(plan.deletionBlockReason ? { deletionBlockReason: plan.deletionBlockReason } : {}),
  });
  // Decision 38: the Gateway WARP rules for allow.tunnel people, independent of the rest.
  const warp = planWarp(desired, observed, {
    phase: PHASE.gateway,
    deletionsAllowed: plan.deletionsAllowed,
    ...(plan.deletionBlockReason ? { deletionBlockReason: plan.deletionBlockReason } : {}),
  });
  const ops = [...built.ops, ...waf.ops, ...warp.ops];
  const unchanged = built.unchanged + waf.unchanged + warp.unchanged;
  const sourceOf = new Map(desired.droplets.map((d) => [d.name, d.source]));
  const diagnostics: Diagnostic[] = plan.diagnostics.map((d) => ({
    level: d.level,
    code: d.code,
    message: d.message,
    ...(d.droplet ? { droplet: d.droplet } : {}),
    ...(d.droplet && sourceOf.has(d.droplet) ? { file: sourceOf.get(d.droplet)! } : {}),
  }));
  diagnostics.push(...waf.diagnostics);
  diagnostics.push(...warp.diagnostics);
  diagnostics.push(...warpSessionReport(observed.apps));
  diagnostics.push(...hostnameTaken(desired, plan.taken));
  return { module: "cloudflare", ops, unchanged, diagnostics };
}

/**
 * A name the PR introduces (desired.introducedHostnames) that something the tool didn't create holds:
 * an error on the droplet file's name or web.hostnames entry. Without a base nothing is introduced.
 */
function hostnameTaken(desired: DesiredState, taken: readonly TakenHostname[]): Diagnostic[] {
  const introduced = desired.introducedHostnames;
  if (!introduced?.size) return [];
  const byName = new Map(desired.droplets.map((d) => [d.name, d]));
  const out: Diagnostic[] = [];
  for (const t of taken) {
    const dd = byName.get(t.droplet);
    if (!dd || !introduced.has(t.hostname)) continue;
    const i = (dd.web?.extraHostnames ?? []).findIndex((h) => h.toLowerCase() === t.hostname);
    out.push({
      level: "error",
      code: "hostname-taken",
      file: dd.source,
      path: t.hostname === dd.name.toLowerCase() || i < 0 ? "name" : `web.hostnames[${i}]`,
      droplet: dd.name,
      message: `${t.hostname} is already used in Cloudflare by something the tool didn't create (${t.reasons.join("; ")}). Pick another name, or remove or rename that object first. If this pull request didn't add the name, update its branch from main.`,
    });
  }
  return out;
}

/** Performs the ops in the Worker's fail-closed order (create: target -> app -> ingress -> DNS; delete: DNS -> ingress -> app -> target), then the WAF rules. */
export async function applyCloudflare(ctx: RunContext, ops: PlanOp[], _observed: CloudflareObserved): Promise<ApplyResult> {
  return applyOps(cloudflareClient(ctx), ops);
}

/**
 * The `cloudflare` provider. After an apply with no failed op it publishes the zones it observed (id
 * and name only) to the run's results for the monitoring Worker config; any new observe, plan or apply
 * withdraws them first, so a failed or later step never leaves an earlier answer behind.
 */
export function createCloudflareProvider(ctx: RunContext): Provider<CloudflareObserved> {
  return {
    module: "cloudflare",
    observe: () => {
      ctx.results?.publishCloudflare(undefined);
      return observeCloudflare(ctx);
    },
    diff: (desired, observed) => {
      ctx.results?.publishCloudflare(undefined);
      return planCloudflare(desired, observed);
    },
    apply: async (ops, observed) => {
      ctx.results?.publishCloudflare(undefined);
      const result = await applyCloudflare(ctx, ops, observed);
      if (!result.failed.length) ctx.results?.publishCloudflare(observed.zones);
      return result;
    },
  };
}
