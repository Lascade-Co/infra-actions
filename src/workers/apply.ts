// Apply Worker hostnames, logins and staging, in phase order (phase.ts). An op runs only when every
// dependency it names (ids.deps) ran and succeeded in this apply: one that failed, was skipped or is
// not in the list (the engine filters out pending and report ops) blocks it, and a kind and key that
// several ops share needs all of them. Only what ids.deps names is waited for: the planners name the
// logins an attach needs and the detaches a login removal needs. Hostnames and staging Workers are
// written with CF_WORKERS_TOKEN, logins and WARP entries with CF_API_TOKEN; `after` is sent as
// planned, but for the WARP include list (cloudflare/devices.ts) and a staging Worker's placeholder.

import { CfClient } from "../cloudflare/client.js";
import { DevicesClient, withHosts, withoutHosts } from "../cloudflare/devices.js";
import { cloudflareClient } from "../cloudflare/index.js";
import { STAGING_WARP_DESCRIPTION } from "../core/constants.js";
import type { DnsRecord } from "../cloudflare/types.js";
import type { Diagnostic } from "../core/diagnostics.js";
import { ApiError } from "../core/http.js";
import type { ApplyResult, OpFailure, PlanOp, RunContext } from "../core/plan.js";
import { WorkersClient } from "./client.js";
import { depsOf, refOf } from "./deps.js";
import { answersElsewhere, onlyPlaceholder } from "./observe.js";
import { lockProblem, PLACEHOLDER_VERSION, type StagingAppBody } from "./staging.js";

const phaseOf = (op: PlanOp) => Number(op.ids?.phase ?? 0);
const performed = (op: PlanOp) => op.action !== "report" && !op.pending;

/** Hostnames and staging Workers take CF_WORKERS_TOKEN, the rest CF_API_TOKEN. */
const WORKER_KINDS = new Set<PlanOp["kind"]>(["worker-domain", "worker"]);
const KINDS = new Set<PlanOp["kind"]>([...WORKER_KINDS, "access-app", "warp-include"]);

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Cloudflare's codes for an attach that a DNS record, or another Worker's custom domain, is in the way of. */
const RECORD_EXISTS = 100117, OTHER_WORKER = 100116;
const recordInTheWay = (e: unknown): boolean => e instanceof ApiError && (e.codes.includes(RECORD_EXISTS) || (e.status === 409 && !e.codes.includes(OTHER_WORKER)));

/** The hosts of a WARP op's entries. */
const warpHosts = (entries: PlanOp["after"]): string[] => (entries as Array<{ host: string }>).map((e) => e.host);

/** The op's dependencies; throws for an op this module can't perform. Run on every op before anything is written. */
function checkOp(op: PlanOp): string[] {
  if (!KINDS.has(op.kind)) throw new Error(`workers apply does not handle ${op.kind}`);
  if (op.kind === "worker" && op.action === "delete") throw new Error("workers apply never deletes a Worker");
  // WARP entries have no id: apply finds them by host and description.
  if (op.action !== "create" && op.kind !== "warp-include" && !op.ids?.id) throw new Error(`workers apply: ${op.action} ${refOf(op)} has no id`);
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
  const diagnostics: Diagnostic[] = [];

  const run = ops
    .filter(performed)
    .map((op) => ({ op, deps: checkOp(op) }))
    .sort((a, b) => phaseOf(a.op) - phaseOf(b.op));
  // Both tokens are asked for before the first write, so a missing one leaves nothing half done.
  const domains = run.some(({ op }) => WORKER_KINDS.has(op.kind)) ? domainsClient(ctx) : undefined;
  const logins = run.some(({ op }) => !WORKER_KINDS.has(op.kind) || op.ids?.lock || op.ids?.placeholder) ? cloudflareClient(ctx) : undefined;
  const devices = logins && new DevicesClient(logins, ctx.account.cloudflare.account_id);

  /**
   * Attaches a name whose only record is a placeholder. First one request that asks Cloudflare to replace the record, so
   * that the name is never without one. Only if it answers that the record is in the way does the record go first, and
   * come back if the attach then fails. Any other error leaves everything as it is.
   */
  const attachOverPlaceholder = async (op: PlanOp): Promise<void> => {
    const { override_existing_dns_record: _, ...plain } = op.after as { zone_id: string; override_existing_dns_record?: boolean };
    const zone = plain.zone_id;
    const reads = new WorkersClient(logins!, ctx.account.cloudflare.account_id);
    const attached = async () => (await reads.listDomains()).some((d) => d.hostname.toLowerCase() === op.key && d.service === op.worker && d.enabled);
    const records = await reads.listRecords(zone, op.key);
    const record = onlyPlaceholder(records);
    if (record?.id !== op.ids!.placeholder && records.some(answersElsewhere)) throw new Error(`the DNS record of ${op.key} has changed since the plan; nothing was touched`);
    if (!record) return domains!.putDomain(plain);
    try {
      await domains!.putDomain(op.after);
    } catch (e) {
      if (!recordInTheWay(e)) throw e;
      await logins!.deleteDns(zone, record.id);
      try {
        await domains!.putDomain(plain);
      } catch (again) {
        // An unclear answer: it may be attached after all.
        if (!(await attached().catch(() => false))) await putBack(zone, record, again);
      }
    }

    // What the first request does with the record isn't documented, so look.
    const note = (code: string, message: string) => diagnostics.push({ level: "warning", code, message });
    let isAttached: boolean, left: DnsRecord | undefined;
    try {
      [isAttached, left] = await Promise.all([attached(), reads.listRecords(zone, op.key).then((all) => all.find(answersElsewhere))]);
    } catch (e) {
      note("worker-placeholder-unchecked", ctx.secrets.redact(`${op.key} was attached to Worker ${op.worker}, but reading it back failed (${messageOf(e)}); check in Cloudflare that its placeholder record is gone`));
      return;
    }
    if (!isAttached) throw new Error(`Cloudflare accepted the request, but ${op.key} isn't attached to Worker ${op.worker}`);
    if (left) note("worker-placeholder-left", `${op.key} is attached to Worker ${op.worker}, but its old record is still there beside Cloudflare's own: delete ${left.type} ${left.name} -> ${left.content} by hand`);
  };

  /** Always throws: `cause`, and what became of the record. */
  const putBack = async (zone: string, record: DnsRecord, cause: unknown): Promise<never> => {
    const { type, name, content, proxied, ttl, comment, tags, settings } = record;
    try {
      await logins!.createDns(zone, { type, name, content, proxied, ttl: ttl ?? 1, ...(comment ? { comment } : {}), ...(tags?.length ? { tags } : {}), ...(settings ? { settings } : {}) });
    } catch (e) {
      throw new Error(`${messageOf(cause)}; and its placeholder record could not be put back (${messageOf(e)}): add a proxied ${type} record ${name} -> ${content} by hand now, or the name answers nothing`);
    }
    throw new Error(`${messageOf(cause)}; its placeholder record was put back`);
  };

  const perform = async (op: PlanOp): Promise<void> => {
    const id = op.ids?.id ?? "";
    if (op.kind === "worker-domain") {
      if (op.action === "delete") return domains!.deleteDomain(id);
      if (op.ids?.lock) {
        // The last look: someone may have edited the lock since the plan.
        const problem = lockProblem(await logins!.listAccessApps(true), op.key, JSON.parse(op.ids.lock) as StagingAppBody[]);
        if (problem) throw new Error(`not attached: ${problem}`);
      }
      if (op.ids?.placeholder) await attachOverPlaceholder(op);
      else await domains!.putDomain(op.after);
    } else if (op.kind === "worker") {
      if (op.action !== "create") await domains!.assertNeverDeployed(id);
      await domains!.deployVersion(op.action === "create" ? await domains!.createWorker(op.after as { name: string }) : id, PLACEHOLDER_VERSION);
    } else if (op.kind === "warp-include") {
      // From the list as it is now, not as it was planned: a write replaces all of it.
      if (op.action === "delete") await devices!.changeInclude((list) => withoutHosts(list, warpHosts(op.before), STAGING_WARP_DESCRIPTION));
      else await devices!.changeInclude((list) => withHosts(list, warpHosts(op.after), STAGING_WARP_DESCRIPTION));
    } else if (op.action === "create") await logins!.createApp(op.after);
    else if (op.action === "update") await logins!.updateApp(id, op.after);
    else await logins!.deleteApp(id);
  };

  // Per kind and key, the ops that have not succeeded (yet): a dependency is done at 0.
  const left = new Map<string, number>();
  for (const op of ops) left.set(refOf(op), (left.get(refOf(op)) ?? 0) + 1);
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
      left.set(refOf(op), left.get(refOf(op))! - 1);
    } catch (e) {
      failed.push({ op, error: ctx.secrets.redact(e instanceof Error ? e.message : String(e)) });
    }
  }
  return { module: "workers", applied, failed, skipped, ...(diagnostics.length ? { diagnostics } : {}) };
}
