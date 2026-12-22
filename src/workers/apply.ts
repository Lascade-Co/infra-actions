// Apply Worker hostnames and logins, in phase order (phase.ts). An op runs only when every op it
// depends on (ids.deps) that is in this apply succeeded, so a hostname is never attached without its
// login, nor a login removed while its hostname is still attached. Hostnames are written with
// CF_WORKERS_TOKEN, logins with CF_API_TOKEN; `after` is sent as planned.

import { CfClient } from "../cloudflare/client.js";
import { cloudflareClient } from "../cloudflare/index.js";
import type { ApplyResult, OpFailure, PlanOp, RunContext } from "../core/plan.js";
import { WorkersClient } from "./client.js";

const ref = (op: PlanOp) => `${op.kind} ${op.key}`;
const phaseOf = (op: PlanOp) => Number(op.ids?.phase ?? 0);
const depsOf = (op: PlanOp): string[] => (op.ids?.deps ? (JSON.parse(op.ids.deps) as string[]) : []);
const performed = (op: PlanOp) => op.action !== "report" && !op.pending;

/** Throws for an op this module can't perform, before anything is written. */
function checkOp(op: PlanOp): void {
  if (op.kind !== "worker-domain" && op.kind !== "access-app") throw new Error(`workers apply does not handle ${op.kind}`);
  // A domain's PUT names the hostname; every other change of an existing object names its id.
  const needsId = op.action === "delete" || (op.kind === "access-app" && op.action === "update");
  if (needsId && !op.ids?.id) throw new Error(`workers apply: ${op.action} ${ref(op)} has no id`);
}

function domainsClient(ctx: RunContext): WorkersClient {
  const accountId = ctx.account.cloudflare.account_id;
  const cf = CfClient.create({ token: ctx.secrets.require("CF_WORKERS_TOKEN"), accountId, fetch: ctx.fetch, allowWrites: ctx.allowWrites });
  return new WorkersClient(cf, accountId);
}

export async function applyWorkers(ctx: RunContext, ops: PlanOp[]): Promise<ApplyResult> {
  const applied: PlanOp[] = [];
  const failed: OpFailure[] = [];
  const skipped: Array<{ op: PlanOp; reason: string }> = [];

  const run = ops.filter(performed);
  run.forEach(checkOp);
  // Both tokens are asked for before the first write, so a missing one leaves nothing half done.
  const domains = run.some((op) => op.kind === "worker-domain") ? domainsClient(ctx) : undefined;
  const logins = run.some((op) => op.kind === "access-app") ? cloudflareClient(ctx) : undefined;

  const perform = async (op: PlanOp): Promise<void> => {
    const id = op.ids?.id ?? "";
    if (op.kind === "worker-domain") {
      if (op.action === "delete") await domains!.deleteDomain(id);
      else await domains!.putDomain(op.after);
    } else if (op.action === "create") await logins!.createApp(op.after);
    else if (op.action === "update") await logins!.updateApp(id, op.after);
    else await logins!.deleteApp(id);
  };

  // A dependency in this apply blocks until it has succeeded: a report or pending one never does.
  const inApply = new Set(ops.map(ref));
  const done = new Set<string>();
  for (const op of ops.filter((o) => !performed(o))) {
    skipped.push({ op, reason: op.action === "report" ? "report-only" : "waiting for a droplet that isn't up yet" });
  }
  for (const op of run.sort((a, b) => phaseOf(a) - phaseOf(b))) {
    const blockedBy = depsOf(op).find((d) => inApply.has(d) && !done.has(d));
    if (blockedBy) {
      skipped.push({ op, reason: `not done: ${blockedBy} did not succeed (fail closed)` });
      continue;
    }
    try {
      await perform(op);
      applied.push(op);
      done.add(ref(op));
    } catch (e) {
      failed.push({ op, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { module: "workers", applied, failed, skipped };
}
