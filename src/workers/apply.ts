// Apply Worker hostnames and logins, in phase order (phase.ts). An op runs only when every
// dependency it names (ids.deps) ran and succeeded in this apply: one that failed, was skipped or is
// not in the list (the engine filters out pending and report ops) blocks it, and a kind and key that
// several ops share needs all of them. Only what ids.deps names is waited for: the planners name the
// logins an attach needs and the detaches a login removal needs. Hostnames are written with
// CF_WORKERS_TOKEN, logins with CF_API_TOKEN; `after` is sent as planned.

import { CfClient } from "../cloudflare/client.js";
import { cloudflareClient } from "../cloudflare/index.js";
import type { ApplyResult, OpFailure, PlanOp, RunContext } from "../core/plan.js";
import { WorkersClient } from "./client.js";

const ref = (op: PlanOp) => `${op.kind} ${op.key}`;
const phaseOf = (op: PlanOp) => Number(op.ids?.phase ?? 0);
const performed = (op: PlanOp) => op.action !== "report" && !op.pending;

function depsOf(op: PlanOp): string[] {
  if (!op.ids?.deps) return [];
  let deps: unknown;
  try {
    deps = JSON.parse(op.ids.deps);
  } catch {
    // Reported below with the op's name.
  }
  if (!Array.isArray(deps) || !deps.every((d) => typeof d === "string")) throw new Error(`workers apply: ${ref(op)} has malformed deps`);
  return deps;
}

/** The op's dependencies; throws for an op this module can't perform. Run on every op before anything is written. */
function checkOp(op: PlanOp): string[] {
  if (op.kind !== "worker-domain" && op.kind !== "access-app") throw new Error(`workers apply does not handle ${op.kind}`);
  if (op.action !== "create" && !op.ids?.id) throw new Error(`workers apply: ${op.action} ${ref(op)} has no id`);
  return depsOf(op);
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

  const run = ops
    .filter(performed)
    .map((op) => ({ op, deps: checkOp(op) }))
    .sort((a, b) => phaseOf(a.op) - phaseOf(b.op));
  // Both tokens are asked for before the first write, so a missing one leaves nothing half done.
  const domains = run.some(({ op }) => op.kind === "worker-domain") ? domainsClient(ctx) : undefined;
  const logins = run.some(({ op }) => op.kind === "access-app") ? cloudflareClient(ctx) : undefined;

  const perform = async (op: PlanOp): Promise<void> => {
    const id = op.ids?.id ?? "";
    if (op.kind === "worker-domain") {
      if (op.action === "delete") await domains!.deleteDomain(id);
      else await domains!.putDomain(op.after);
    } else if (op.action === "create") await logins!.createApp(op.after);
    else if (op.action === "update") await logins!.updateApp(id, op.after);
    else await logins!.deleteApp(id);
  };

  // Per kind and key, the ops that have not succeeded (yet): a dependency is done at 0.
  const left = new Map<string, number>();
  for (const op of ops) left.set(ref(op), (left.get(ref(op)) ?? 0) + 1);
  for (const op of ops.filter((o) => !performed(o))) {
    skipped.push({ op, reason: op.action === "report" ? "report-only" : "waiting for a droplet that isn't up yet" });
  }
  for (const { op, deps } of run) {
    const blockedBy = deps.find((d) => left.get(d) !== 0);
    if (blockedBy) {
      const why = left.has(blockedBy) ? "did not succeed" : "is not part of this apply";
      skipped.push({ op, reason: `not done: ${blockedBy} ${why} (fail closed)` });
      continue;
    }
    try {
      await perform(op);
      applied.push(op);
      left.set(ref(op), left.get(ref(op))! - 1);
    } catch (e) {
      failed.push({ op, error: ctx.secrets.redact(e instanceof Error ? e.message : String(e)) });
    }
  }
  return { module: "workers", applied, failed, skipped };
}
