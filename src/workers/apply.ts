// Apply Worker hostnames, logins and staging, in phase order (phase.ts). An op runs only when every
// dependency it names (ids.deps) ran and succeeded in this apply: one that failed, was skipped or is
// not in the list (the engine filters out pending and report ops) blocks it, and a kind and key that
// several ops share needs all of them. Only what ids.deps names is waited for: the planners name the
// logins an attach needs and the detaches a login removal needs. Hostnames and staging Workers are
// written with CF_WORKERS_TOKEN, a key with both (key-store.ts), logins and WARP entries with CF_API_TOKEN; `after` is sent as
// planned, but for the WARP include list (cloudflare/devices.ts) and a staging Worker's placeholder.

import { CfClient } from "../cloudflare/client.js";
import { covered, DevicesClient, withHosts, withoutHosts } from "../cloudflare/devices.js";
import { cloudflareClient } from "../cloudflare/index.js";
import { STAGING_WARP_DESCRIPTION } from "../core/constants.js";
import { appDestinations } from "../cloudflare/bodies.js";
import type { AccessApp, DnsRecord } from "../cloudflare/types.js";
import type { Diagnostic } from "../core/diagnostics.js";
import { ApiError } from "../core/http.js";
import type { ApplyResult, OpFailure, PlanOp, RunContext } from "../core/plan.js";
import { WorkersClient } from "./client.js";
import { depsOf, refOf } from "./deps.js";
import { hostPart, servesHost } from "./hosts.js";
import { isOwnLogin } from "./logins.js";
import { fingerprint } from "./take-over.js";
import { KeptError, KeyStore } from "./key-store.js";
import { answersElsewhere, onlyPlaceholder } from "./observe.js";
import { lockProblem, PLACEHOLDER_VERSION, type StagingAppBody } from "./staging.js";

const phaseOf = (op: PlanOp) => Number(op.ids?.phase ?? 0);
const performed = (op: PlanOp) => op.action !== "report" && !op.pending;

/** Hostnames, staging Workers and their keys take CF_WORKERS_TOKEN, the rest CF_API_TOKEN. */
const WORKER_KINDS = new Set<PlanOp["kind"]>(["worker-domain", "worker", "worker-key"]);
const KINDS = new Set<PlanOp["kind"]>([...WORKER_KINDS, "access-app", "warp-include", "dns-record"]);

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Cloudflare's code for an attach that a DNS record is in the way of. Nothing else means that, not even another 409. */
const RECORD_EXISTS = 100117;
const recordInTheWay = (e: unknown): boolean => e instanceof ApiError && e.codes.includes(RECORD_EXISTS);

/** Waits between the tries of a record that must not be missing, in ms. Only a 5xx is tried again. */
const RECORD_WAITS = [1_000, 2_000, 4_000];

/** The hosts of a WARP op's entries. */
const warpHosts = (entries: PlanOp["after"]): string[] => (entries as Array<{ host: string }>).map((e) => e.host);

/** The op's dependencies; throws for an op this module can't perform. Run on every op before anything is written. */
function checkOp(op: PlanOp): string[] {
  if (!KINDS.has(op.kind)) throw new Error(`workers apply does not handle ${op.kind}`);
  if (op.kind === "worker" && op.action === "delete") throw new Error("workers apply never deletes a Worker");
  if (op.kind === "dns-record" && (op.action !== "create" || !op.ids?.zone)) throw new Error("workers apply only adds a placeholder record, in a zone it was given");
  // WARP entries have no id: apply finds them by host and description.
  if (op.action !== "create" && op.kind !== "warp-include" && !op.ids?.id && !op.ids?.madeBy) throw new Error(`workers apply: ${op.action} ${refOf(op)} has no id`);
  return depsOf(op);
}

const workersClient = (ctx: RunContext): CfClient =>
  CfClient.create({ token: ctx.secrets.require("CF_WORKERS_TOKEN"), accountId: ctx.account.cloudflare.account_id, fetch: ctx.fetch, allowWrites: ctx.allowWrites });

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
  const workers = run.some(({ op }) => WORKER_KINDS.has(op.kind)) ? workersClient(ctx) : undefined;
  const domains = workers && new WorkersClient(workers, workers.accountId);
  const logins = run.some(({ op }) => !WORKER_KINDS.has(op.kind) || op.kind === "worker-key" || op.ids?.lock || op.ids?.placeholder) ? cloudflareClient(ctx) : undefined;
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
    /** The planned placeholder, or undefined when the name has no record any more. */
    const readRecord = async (): Promise<DnsRecord | undefined> => {
      const records = await reads.listRecords(zone, op.key);
      const found = onlyPlaceholder(records);
      if (found?.id !== op.ids!.placeholder && records.some(answersElsewhere)) throw new Error(`the DNS record of ${op.key} has changed since the plan; nothing was touched`);
      return found;
    };
    const record = await readRecord();
    if (!record) return domains!.putDomain(plain);
    try {
      await domains!.putDomain(op.after);
    } catch (e) {
      if (!recordInTheWay(e)) throw e;
      // Once more, right before: it may have been edited meanwhile.
      if (await readRecord()) await logins!.deleteDns(zone, record.id);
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

  const byHand = (r: Pick<DnsRecord, "type" | "name" | "content">) =>
    `look at ${r.name} in Cloudflare first, and if it has no record, add a proxied ${r.type} record ${r.name} -> ${r.content} by hand, or the name answers nothing`;

  /**
   * Adds a record the name must not be without. A 5xx may still have added it, so the name is read before the next try.
   * No other try when that can't be read, or when the name has any other record by then.
   */
  const addRecord = async (zone: string, record: Pick<DnsRecord, "type" | "name" | "content"> & Partial<DnsRecord>): Promise<void> => {
    const reads = new WorkersClient(logins!, ctx.account.cloudflare.account_id);
    for (let i = 0; ; i++) {
      try {
        await logins!.createDns(zone, record);
        return;
      } catch (e) {
        if (!(e instanceof ApiError) || e.status < 500) throw e;
        const found = await reads.listRecords(zone, record.name).then((all) => all.filter(answersElsewhere), () => undefined);
        if (found?.some((r) => r.type === record.type && r.content === record.content)) return;
        const wait = RECORD_WAITS[i];
        if (!found || found.length || wait === undefined) throw e;
        await ctx.sleep(wait);
      }
    }
  };

  /** The placeholder of a name that was given up, unless it has a record by now. */
  const keepRecord = async (op: PlanOp): Promise<void> => {
    const record = op.after as unknown as Pick<DnsRecord, "type" | "name" | "content">;
    const zone = op.ids!.zone!;
    const reads = new WorkersClient(logins!, ctx.account.cloudflare.account_id);
    try {
      // Cloudflare takes its own record away with the custom domain; until it has, another one is refused.
      let records = await reads.listRecords(zone, record.name);
      for (const wait of RECORD_WAITS) {
        if (!records.some((r) => r.meta?.origin_worker_id)) break;
        await ctx.sleep(wait);
        records = await reads.listRecords(zone, record.name);
      }
      if (!records.some(answersElsewhere)) await addRecord(zone, record);
    } catch (e) {
      throw new Error(`${messageOf(e)}: ${byHand(record)}`);
    }
  };

  /** Always throws: `cause`, and what became of the record. */
  const putBack = async (zone: string, record: DnsRecord, cause: unknown): Promise<never> => {
    const { type, name, content, proxied, ttl, comment, tags, settings } = record;
    try {
      await addRecord(zone, { type, name, content, proxied, ttl: ttl ?? 1, ...(comment ? { comment } : {}), ...(tags?.length ? { tags } : {}), ...(settings ? { settings } : {}) });
    } catch (e) {
      throw new Error(`${messageOf(cause)}; and its placeholder record could not be put back (${messageOf(e)}): ${byHand({ type, name, content })}`);
    }
    throw new Error(`${messageOf(cause)}; its placeholder record was put back`);
  };

  /** A service behind the login may check this id. It is known only now for a new login, and isn't a secret. */
  const sayAudience = (op: PlanOp, app: AccessApp | undefined): void => {
    if (app?.aud && !op.key.includes(" (step ") && !op.key.split("/")[0]!.endsWith(".workers.dev")) diagnostics.push({ level: "info", code: "worker-login-audience", message: `audience id of the login on ${op.key}, for the service's config: ${app.aud}` });
  };

  /** The last look before a login made by hand becomes the tool's. */
  const assertAsPlanned = (apps: readonly AccessApp[], op: PlanOp): void => {
    const again = "Nothing was changed. Run the same apply again, or change the Worker's file in a new pull request, to plan it anew";
    const app = apps.find((a) => a.id === op.ids!.id);
    if (!app || fingerprint(app) !== op.ids!.takeOver) throw new Error(`the login on ${op.key} was ${app ? "edited" : "deleted"} since the plan. ${again}`);
    const others = apps.filter((a) => a.id !== app.id && !isOwnLogin(a) && appDestinations(a).some((d) => servesHost(d, hostPart(op.key))));
    if (others.length) throw new Error(`Access app "${others[0]!.name ?? others[0]!.id}" covers ${op.key} too since the plan. ${again}`);
  };

  /** The id of each login made in this run, by its op's key: a later op may give it the rest of its paths. */
  const madeIds = new Map<string, string>();

  const perform = async (op: PlanOp): Promise<void> => {
    const id = (op.ids?.madeBy ? madeIds.get(op.ids.madeBy) : op.ids?.id) ?? "";
    if (!id && op.ids?.madeBy) throw new Error(`the login that ${op.ids.madeBy} made has no id; the next apply finishes it`);
    // The cloudflare module puts the address on the list; without that, this login would refuse our own devices.
    if (op.ids?.warp && !covered(await devices!.listInclude(), op.ids.warp)) throw new Error(`${op.ids.warp} isn't on the WARP include list, so its login can't go without a page yet; the next apply tries again`);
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
    } else if (op.kind === "worker-key") {
      await new KeyStore(logins!, workers!, ctx.secrets, ctx.sleep).perform(op);
    } else if (op.kind === "dns-record") {
      await keepRecord(op);
    } else if (op.kind === "warp-include") {
      // From the list as it is now, not as it was planned: a write replaces all of it.
      if (op.action === "delete") await devices!.changeInclude((list) => withoutHosts(list, warpHosts(op.before), STAGING_WARP_DESCRIPTION));
      else await devices!.changeInclude((list) => withHosts(list, warpHosts(op.after), STAGING_WARP_DESCRIPTION));
    } else if (op.action === "create") {
      const app = await logins!.createApp(op.after);
      if (app?.id) madeIds.set(op.key, app.id);
      sayAudience(op, app);
    }
    else if (op.action === "update") {
      if (op.ids?.takeOver) assertAsPlanned(await logins!.listAccessApps(true), op);
      const app = await logins!.updateApp(id, op.after);
      if (op.ids?.aud && app?.aud && app.aud !== op.ids.aud) {
        diagnostics.push({ level: "warning", code: "worker-login-audience-changed", message: `the login on ${op.key} was taken over, but Cloudflare gave it another audience id: put the new one into the service's config now, or it refuses everyone` });
      }
      sayAudience(op, app);
    }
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
      if (e instanceof KeptError) skipped.push({ op, reason: e.message });
      else failed.push({ op, error: ctx.secrets.redact(e instanceof Error ? e.message : String(e)) });
    }
  }
  const newKeys = applied.filter((op) => op.kind === "worker-key" && op.action === "create").map((op) => op.key);
  return { module: "workers", applied, failed, skipped, ...(newKeys.length ? { newKeys } : {}), ...(diagnostics.length ? { diagnostics } : {}) };
}
