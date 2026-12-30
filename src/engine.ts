// The engine: runs validate / check / apply / drift over the modules in the registry.
//
//   load -> offline checks -> observe droplets -> desired state -> checks against base (--base)
//        -> checks on desired
//        -> plan every module (observe + diff)
//   apply only (all-or-nothing, decision 16): stop before writing anything if any stage failed
//        or any error was found (checks, plan diagnostics); apply droplets; if droplets changed,
//        re-observe them and re-plan the rest (new droplets now have IPs), stopping if that plan
//        has errors; apply each module's changes in registry order. The first module that fails
//        stops the run: the modules after it are skipped and reported as skipped, except that a failed
//        oneuptime, sshconfig or monitoring doesn't stop workers (INDEPENDENT_OF), nor the logins that
//        wait for a key workers made. The run still fails.
//        The one exception: a deferred error (Diagnostic.deferred, a failure contained to one node)
//        blocks no write. It fails the run, whether found by the plan or raised by a module's apply
//        (ApplyResult.diagnostics, added to the report), and the modules after it still apply. It
//        stops neither the snapshot write nor a check's OneUptime invites.
//   apply only: ctx.run names the dispatched commit and its head and base checkouts; ctx.results
//        carries what the OneUptime and Cloudflare providers verified in their own apply, for the
//        monitoring module (after them) to read. check and drift get neither; given a full --commit they
//        get ctx.proposed instead (the commit and its checkouts, for read-only planning only).
//   apply and drift: write the droplet snapshot (snapshot.json on the snapshot branch) from the
//        last observed droplets: drift whenever the droplets were observed, apply only when nothing
//        blocked the run (a deferred-only failure still writes it), check never. A failed write is a warning; it never fails the run.
//   apply and drift: always end with the Telegram summary (also when apply was blocked).
//   check with account.oneuptime.mode apply: after the plan, send the planned OneUptime invites
//        through the invite-only client (decision 23), only when nothing but deferred errors failed the check.
//
// OneUptime writes are gated here, not in the module (F1.3). With `oneuptime.mode: observe` every
// OneUptime change becomes a report op (observeModeOps), the module's apply is never called and no
// invite is sent. Whatever the mode, the run's fetch refuses every write to the OneUptime origin
// except inside the oneuptime apply stage of an apply run in mode apply, or the invite step of a
// check in mode apply (only POST /api/team-member there); reads are POST .../get-list only. See
// guardOneUptimeFetch.
//
// Each stage is recorded in the report (ok / failed / not-implemented / skipped). Error text
// is redacted of secret values and only ever reaches the detail file, except a failed snapshot
// write's, which is also the message of its snapshot-not-written warning.

import { pagelessPlaces } from "./cloudflare/login-form.js";
import { introducedHostnames } from "./checks/index.js";
import { buildDesired, desiredWeb, type DesiredState } from "./core/desired.js";
import { hasBlockingErrors, NotImplementedError } from "./core/diagnostics.js";
import type { FetchFn } from "./core/http.js";
import { traceFetch } from "./core/trace.js";
import { loadInfraDir } from "./core/loader.js";
import type { AccountConfig, InfraConfig } from "./core/model.js";
import type { ObservedDroplet } from "./core/observed.js";
import { isChange, RunResults, type ModuleName, type ModulePlan, type PlanOp, type Provider, type RunContext, type RunMode, type RunResultsWriter } from "./core/plan.js";
import { newReport, PublicCodeError, reportUnblocked, type ReportNames, type RunReport } from "./core/report.js";
import { Secrets } from "./core/secrets.js";
import { previewMonitoring } from "./monitoring/preview.js";
import { monitoringWorkerOrigin } from "./monitoring/resolve.js";
import { inDomain } from "./oneuptime/api-people.js";
import { createModules, type Modules } from "./registry.js";
import { buildSnapshot } from "./snapshot/index.js";
import { desiredWorkers, frozenWorkerNames } from "./workers/desired.js";
import { mainHostname } from "./workers/names.js";
import { addsOnlyTokens, waitsForKeys } from "./workers/waiting-logins.js";
import { lenientChatId, renderLoadFailure, sendLoadFailure } from "./output/load-alert.js";

export interface EngineOptions {
  mode: RunMode | "validate";
  infraDir: string;
  /**
   * check and apply: a checkout to compare against, for checkChange. check gets the PR's base;
   * apply gets the commit main was at before the push (so a removed file whose droplet still
   * exists stops the apply too, decision 15, even when a PR was merged with a failed check).
   */
  baseDir?: string;
  infraCommit?: string;
  env: Record<string, string | undefined>;
  fetch: FetchFn;
  /** Keep the run's diagnostic lines in the report (RunReport.trace), for the sealed log. */
  trace?: boolean;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Injectable for tests; defaults to the registry. results: the run's results writer (apply only). */
  modules?: (ctx: RunContext, results?: RunResultsWriter) => Modules;
  /**
   * validate only: the run this validation guards (the workflows validate without the API
   * tokens first). When the checkout doesn't load, send the load-failure alert to Telegram as
   * that run would. apply and drift send it themselves.
   */
  notifyLoadFailure?: "apply" | "drift";
}

const FULL_SHA = /^[0-9a-f]{40}$/;
const errText = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

class Stages {
  constructor(
    private readonly report: RunReport,
    private readonly secrets: Secrets,
  ) {}

  /** Runs fn as a named stage. Returns undefined when it failed or isn't implemented yet. */
  async run<T>(stage: string, fn: () => Promise<T> | T): Promise<{ ok: true; value: T } | { ok: false }> {
    try {
      const value = await fn();
      this.report.stages.push({ stage, status: "ok" });
      return { ok: true, value };
    } catch (e) {
      const status = e instanceof NotImplementedError ? "not-implemented" : "failed";
      const code = e instanceof PublicCodeError ? this.secrets.redact(e.publicCode) : undefined;
      this.report.stages.push({ stage, status, error: this.secrets.redact(errText(e)), ...(code ? { code } : {}) });
      return { ok: false };
    }
  }

  skip(stage: string, reason: string) {
    this.report.stages.push({ stage, status: "skipped", error: reason });
  }
}

/** Reason prefix of a frozen droplet's SSH access change, which is applied (the PR comment shows it). */
export const FROZEN_SSH_REASON = "frozen: only SSH access changes are applied";

/** A frozen droplet's SSH access change: a cloudflare update of its target's tag or its ssh- app's include list. */
export const isFrozenSshChange = (op: PlanOp): boolean =>
  op.appliesWhenFrozen === true && op.provider === "cloudflare" && op.action === "update" && (op.kind === "infra-target" || op.kind === "access-app");

/**
 * Ops for a frozen droplet or Worker become report ops: shown in the plan, never applied. The one
 * exception is a frozen droplet's SSH access (isFrozenSshChange): applied, with the reason saying
 * so. An op with `worker` set follows the Worker rule only.
 */
export function freezeOps(plan: ModulePlan, frozen: ReadonlySet<string>, frozenWorkers: ReadonlySet<string> = new Set()): ModulePlan {
  if (!frozen.size && !frozenWorkers.size) return plan;
  const report = (op: PlanOp, what: string): PlanOp => ({ ...op, action: "report", reason: `frozen ${what}, would ${op.action}: ${op.reason}` });
  return {
    ...plan,
    ops: plan.ops.map((op) => {
      if (op.action === "report") return op;
      if (op.worker) return frozenWorkers.has(op.worker) ? report(op, "Worker") : op;
      if (!op.droplet || !frozen.has(op.droplet)) return op;
      if (isFrozenSshChange(op)) return { ...op, reason: `${FROZEN_SSH_REASON}: ${op.reason}` };
      return report(op, "droplet");
    }),
  };
}

/** Reason prefix of a OneUptime change shown, but not applied, in `oneuptime.mode: observe`. */
export const OBSERVE_MODE_REASON = "observe mode: nothing will be written";

/** True when account.yaml lets the tool write to OneUptime (a oneuptime section in mode apply). */
export const oneUptimeWritable = (account: AccountConfig): boolean => account.oneuptime?.mode === "apply";

/**
 * In `oneuptime.mode: observe` (anything but apply), every OneUptime change of the plan becomes a
 * report op: shown with the action it would take (heldAction), never applied, not counted as a change.
 */
export function observeModeOps(plan: ModulePlan, account: AccountConfig): ModulePlan {
  if (oneUptimeWritable(account)) return plan;
  return {
    ...plan,
    ops: plan.ops.map((op) => {
      if (op.provider !== "oneuptime" || op.action === "report") return op;
      return { ...op, action: "report" as const, heldAction: op.action, reason: `${OBSERVE_MODE_REASON}, would ${op.action}: ${op.reason}` };
    }),
  };
}

export class OneUptimeWriteRefusedError extends Error {
  constructor(method: string, path: string) {
    super(`${method} ${path} refused: this run may not write to OneUptime here`);
    this.name = "OneUptimeWriteRefusedError";
  }
}

/** What the guarded fetch lets through to OneUptime right now. */
export type OneUptimeWindow = "read" | "invite" | "write";

export class OneUptimeSecretRefusedError extends Error {
  constructor(why: string) {
    super(`request refused: ${why}`);
    this.name = "OneUptimeSecretRefusedError";
  }
}

/** Header names that carry OneUptime credentials (the API key and the Access service token in front of it). */
const ONEUPTIME_SECRET_HEADERS = ["apikey", "cf-access-client-id", "cf-access-client-secret"];

/** The environment variables holding OneUptime credentials. */
export const ONEUPTIME_SECRET_ENV = ["ONEUPTIME_API_KEY", "ONEUP_ACCESS_CLIENT_ID", "ONEUP_ACCESS_CLIENT_SECRET"] as const;

const originOf = (url: string | undefined): string | undefined => {
  if (!url) return undefined;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
};

export interface OneUptimeGuardOptions {
  /**
   * The only origin OneUptime credentials may go to; undefined = none (no OneUptime request at
   * all). A check trusts the url only when the base checkout names the same one. Default: the
   * oneUptimeUrl's origin.
   */
  trustedOrigin?: () => string | undefined;
  /** The credential values: a request carrying one in any header goes to the trusted origin or nowhere. */
  secretValues?: readonly string[];
}

/**
 * Wraps the run's fetch.
 *
 * Credentials: a request that carries a OneUptime credential (by header name or value) is refused
 * unless it goes to the trusted origin; and while no origin is trusted (a check whose pull request
 * adds or moves the oneuptime url), no request reaches the account.yaml OneUptime origin at all.
 *
 * Writes: requests to the OneUptime origin (account.oneuptime.url) pass only when they read (a
 * POST to a `.../get-list` endpoint: the module reads nothing else, and OneUptime also writes
 * through GET `/:id/update-item` and `/:id/delete-item`), or when `window()` says so: "invite"
 * lets through exactly `POST <url>/api/team-member` without a query (the check's invite step);
 * "write" lets everything through (the oneuptime apply stage, apply run, mode apply).
 *
 * Every other request is untouched. A refused request never reaches the network.
 */
export function guardOneUptimeFetch(fetch: FetchFn, oneUptimeUrl: string | undefined, window: () => OneUptimeWindow, opts: OneUptimeGuardOptions = {}): FetchFn {
  const secrets = (opts.secretValues ?? []).filter((v) => v.length > 0);
  if (!oneUptimeUrl && !secrets.length) return fetch;
  const base = oneUptimeUrl ? new URL(oneUptimeUrl) : undefined;
  const trusted = opts.trustedOrigin ?? (() => base?.origin);
  const invitePath = base ? `${base.pathname.replace(/\/+$/, "")}/api/team-member` : "";
  return async (input, init) => {
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    let carries = false;
    headers.forEach((value, name) => {
      if (ONEUPTIME_SECRET_HEADERS.includes(name.toLowerCase()) || secrets.some((s) => value.includes(s))) carries = true;
    });
    const ok = trusted();
    if (carries && url.origin !== ok) throw new OneUptimeSecretRefusedError("OneUptime credentials go only to the trusted OneUptime url");
    if (!base || url.origin !== base.origin) return fetch(input, init);
    if (url.origin !== ok) throw new OneUptimeSecretRefusedError("the OneUptime url is not trusted in this run");
    const method = (init?.method ?? "GET").toUpperCase();
    const read = method === "POST" && url.pathname.endsWith("/get-list");
    const w = window();
    const allowed = read || w === "write" || (w === "invite" && method === "POST" && url.pathname === invitePath && url.search === "");
    if (!allowed) throw new OneUptimeWriteRefusedError(method, url.pathname);
    return fetch(input, init);
  };
}

/**
 * check only: why the pull request's OneUptime url can't be trusted with the credentials, or
 * undefined when it can (the base checkout names the same url and project). Apply and drift run on
 * main, so they trust main's account.yaml.
 */
export function oneUptimeUrlUntrusted(base: AccountConfig | undefined, head: AccountConfig): string | undefined {
  if (!head.oneuptime) return undefined;
  if (!base) return "no base checkout to compare with";
  if (!base.oneuptime) return "the base has no oneuptime section";
  if (base.oneuptime.url !== head.oneuptime.url) return "oneuptime.url changed";
  if (base.oneuptime.project_id !== head.oneuptime.project_id) return "oneuptime.project_id changed";
  return undefined;
}

/** Warning code when a check makes no OneUptime request because the url isn't trusted yet. */
export const ONEUPTIME_NOT_CHECKED = "oneuptime-not-checked";

/**
 * Why the check may not invite with the pull request's account.yaml: no base checkout, or the pull
 * request changes oneuptime mode, team_id, url, project_id or email_domain. undefined = same.
 */
export function inviteSettingsChange(base: AccountConfig | undefined, head: AccountConfig): string | undefined {
  if (!base) return "no base checkout to compare with";
  if (!base.oneuptime) return "the base has no oneuptime section";
  const changed = [
    base.oneuptime.mode !== head.oneuptime?.mode ? "oneuptime.mode" : "",
    base.oneuptime.team_id !== head.oneuptime?.team_id ? "oneuptime.team_id" : "",
    base.oneuptime.url !== head.oneuptime?.url ? "oneuptime.url" : "",
    base.oneuptime.project_id !== head.oneuptime?.project_id ? "oneuptime.project_id" : "",
    base.email_domain !== head.email_domain ? "email_domain" : "",
  ].filter(Boolean);
  return changed.length ? `${changed.join(", ")} changed` : undefined;
}

/**
 * A module that still applies after one of the named earlier modules failed, because it needs nothing from them.
 * One stuck server agent must not hold up every Worker's logins and hostnames.
 */
const INDEPENDENT_OF: Partial<Record<ModuleName, readonly ModuleName[]>> = { workers: ["oneuptime", "sshconfig", "monitoring"] };

/** The modules that write logins: all that adding a new key's token needs. */
const LOGIN_MODULES: readonly ModuleName[] = ["cloudflare", "workers"];

interface Planned {
  provider: Provider<unknown>;
  observed?: unknown;
  plan?: ModulePlan;
}

/** Trace lines kept per run. */
const MAX_TRACE = 5000;

/** The names the plan is written with (output/names.ts). */
const reportNames = (desired: DesiredState, config: InfraConfig): ReportNames => ({
  droplets: desired.droplets.map((d) => ({
    name: d.name,
    ...(d.observed ? { id: d.observed.id } : {}),
    ...(d.privateIpv4 ? { privateIp: d.privateIpv4 } : {}),
    ...(d.publicIpv4 ? { publicIp: d.publicIpv4 } : {}),
  })),
  tokens: Object.fromEntries(Object.entries(config.account.cloudflare.service_tokens).map(([name, id]) => [id, name])),
  staffPolicy: config.account.cloudflare.staff_policy_id,
  ...(desired.workerKeys ? { workers: Object.fromEntries([...desired.workerKeys.values()].flatMap((k) => (k.tokenId ? [[k.tokenId, k.worker]] : []))) } : {}),
});

/** The Worker this repo's ui/ is deployed as (ui/wrangler.jsonc). Its hostname is only in the infra repo. */
const INFRA_UI_WORKER = "infra-ui";
const infraUiUrl = (config: InfraConfig): string | undefined => {
  const file = config.workers.find(({ file }) => file.name === INFRA_UI_WORKER)?.file;
  const host = file && mainHostname(file);
  return host && `https://${host}/`;
};

export async function runEngine(opts: EngineOptions): Promise<RunReport> {
  const now = opts.now ?? (() => new Date());
  const secrets = new Secrets(opts.env);
  const report = newReport(opts.mode, now(), opts.infraCommit);
  const stages = new Stages(report, secrets);
  const lines: string[] | undefined = opts.trace ? (report.trace = []) : undefined;
  const trace = lines && ((line: string) => { if (lines.length < MAX_TRACE) lines.push(secrets.redact(line)); });
  const finish = () => {
    report.finishedAt = now().toISOString();
    return report;
  };

  // 1. Load and validate the checkout. An apply or drift run that can't load it (or a validate
  //    that guards one) says so on Telegram: counts and error codes only, no names.
  const alertRun = opts.mode === "apply" || opts.mode === "drift" ? opts.mode : opts.notifyLoadFailure;
  const loadFailed = async (internalError: boolean) => {
    if (!alertRun) return finish();
    const text = renderLoadFailure(alertRun, report.diagnostics, opts.infraCommit, internalError);
    const chatId = await lenientChatId(opts.infraDir, opts.env);
    if (!chatId || !secrets.has("TELEGRAM_BOT_TOKEN")) {
      stages.skip("notify telegram", "no telegram chat id or no TELEGRAM_BOT_TOKEN");
      return finish();
    }
    await stages.run("notify telegram", () => sendLoadFailure({ fetch: opts.fetch, secrets, chatId, text }));
    return finish();
  };
  const loaded = await stages.run("load", () => loadInfraDir(opts.infraDir));
  if (!loaded.ok) return loadFailed(true);
  report.diagnostics.push(...loaded.value.diagnostics);
  const config = loaded.value.config;
  if (!config) return loadFailed(false);
  report.dropletFiles = config.droplets.length;
  if (opts.mode === "validate") return finish();
  const mode = opts.mode;

  let ouWindow: OneUptimeWindow = "read";
  const ouWritable = oneUptimeWritable(config.account);
  if (config.account.oneuptime) report.oneuptime = { mode: config.account.oneuptime.mode };
  // A check trusts the OneUptime url only once the base checkout is loaded and names the same one
  // (below); apply and drift run on main and trust main's account.yaml.
  let ouTrusted: string | undefined = mode === "check" ? undefined : originOf(config.account.oneuptime?.url);
  let ouUntrusted: string | undefined;
  // Declared before ctx: monitoringReview reads it, and a module may call that while it is created.
  let base: InfraConfig | undefined;
  // apply only. ctx carries its getters; the writer goes to the registry, which hands each publish method to its
  // own provider (Cloudflare, OneUptime) alone.
  const results = mode === "apply" ? new RunResults() : undefined;
  const ctx: RunContext = {
    mode,
    account: config.account,
    secrets,
    fetch: guardOneUptimeFetch(trace ? traceFetch(opts.fetch, trace, now, monitoringWorkerOrigin(config.account)) : opts.fetch,
      config.account.oneuptime?.url, () => ouWindow, {
      trustedOrigin: () => ouTrusted,
      secretValues: ONEUPTIME_SECRET_ENV.map((k) => opts.env[k] ?? ""),
    }),
    allowWrites: mode === "apply",
    now,
    sleep: opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    ...(trace ? { trace } : {}),
    // Reviewed intent only exists against a loaded base whose preview ran (step 2 below).
    monitoringReview: () => (base && report.monitoring) || undefined,
    // Filled only by the providers that verified something in their own apply (core/plan.ts).
    ...(results ? { results } : {}),
  };
  const modules = (opts.modules ?? createModules)(ctx, results);

  // 2. Offline checks.
  const checked = await stages.run("checks", () => modules.checks.checkConfig(config));
  if (checked.ok) report.diagnostics.push(...checked.value);
  if (opts.baseDir) {
    const b = await stages.run("load base", () => loadInfraDir(opts.baseDir!));
    if (b.ok && b.value.config) base = b.value.config;
    else if (b.ok) stages.skip("checks against base", "the base checkout does not load");
  }
  // What this apply was dispatched for: only with the commit's full SHA, after the base is read and
  // before any module observes. check and drift never get it. Without a base it says why: none given,
  // or given but it did not load.
  if (mode === "apply" && typeof opts.infraCommit === "string" && FULL_SHA.test(opts.infraCommit)) {
    ctx.run = Object.freeze({ approvedSha: opts.infraCommit, head: config,
      ...(base ? { base } : { baseUnavailable: opts.baseDir ? "unloadable" as const : "none" as const }) });
  }
  // check and drift: the same commit and checkouts, for read-only planning only (never an approval).
  if (mode !== "apply" && typeof opts.infraCommit === "string" && FULL_SHA.test(opts.infraCommit)) {
    ctx.proposed = Object.freeze({ sha: opts.infraCommit, head: config, ...(base ? { base } : {}) });
  }
  if (mode === "check") {
    // Only what main says: a pull request can't choose where its own link leads.
    if (base) report.infraUi = infraUiUrl(base);
    ouUntrusted = oneUptimeUrlUntrusted(base?.account, config.account);
    if (!ouUntrusted) ouTrusted = originOf(config.account.oneuptime?.url);
  }

  // Compare the complete checkouts once, even if observation fails or apply re-plans.
  const optedIn = (c: InfraConfig) => [...c.droplets, ...c.workers].some(({ file }) => file.monitoring !== undefined);
  if (optedIn(config) || (base && optedIn(base))) {
    const preview = await stages.run("preview monitoring", () => previewMonitoring(base, config));
    if (preview.ok) report.monitoring = preview.value;
  }

  // 3. Observe the droplets and build the desired state.
  /** The droplets of the last successful "observe droplets" (the re-observed ones after a re-plan). */
  let lastObserved: ObservedDroplet[] | undefined;
  /** `only`: read and plan just these modules, and the droplets every plan is made from. */
  const plans = async (only?: readonly ModuleName[]): Promise<{ desired: DesiredState; droplets: Planned; others: Planned[] } | undefined> => {
    const obs = await stages.run("observe droplets", () => modules.droplets.observeDroplets());
    if (!obs.ok) return undefined;
    lastObserved = obs.value.droplets;
    let desired = buildDesired(config, obs.value.droplets);
    if (base) {
      desired.introducedHostnames = introducedHostnames(base, config);
      desired.baseWorkers = base.workers;
      desired.basePageless = pagelessPlaces(base.account, [
        ...base.droplets.flatMap(({ file }) => {
          const web = desiredWeb(file);
          return web ? web.hostnames.map((hostname) => ({ hostname, access: web.access, login: !!web.login })) : [];
        }),
        ...desiredWorkers(base).flatMap((w) => w.hosts),
      ]);
      desired.baseProtectsPreviews = base.account.cloudflare.protect_worker_previews;
    }
    for (const provider of modules.providers) {
      if (!provider.settle) continue;
      // On a failure the state stays as the files say, and the failed stage stops an apply.
      try {
        desired = await provider.settle(desired);
      } catch (e) {
        await stages.run(`settle ${provider.module}`, () => Promise.reject(e));
      }
    }
    const frozen = new Set(desired.droplets.filter((d) => d.frozen).map((d) => d.name));
    const frozenWorkers = frozenWorkerNames(config, base);
    const droplets: Planned = { provider: modules.droplets, observed: obs.value };
    const dp = await stages.run("plan droplets", () => modules.droplets.diff(desired, obs.value));
    if (dp.ok) droplets.plan = observeModeOps(freezeOps(dp.value, frozen, frozenWorkers), config.account);
    const others: Planned[] = [];
    for (const provider of modules.providers.filter((x) => !only || only.includes(x.module))) {
      const p: Planned = { provider };
      if (provider.module === "oneuptime" && ouUntrusted) {
        // The pull request adds or moves the OneUptime url: its credentials go nowhere it names.
        const why = `OneUptime is checked after this account.yaml change is merged (${ouUntrusted}): this check makes no OneUptime request`;
        stages.skip(`observe ${provider.module}`, why);
        p.plan = { module: "oneuptime", ops: [], unchanged: 0, diagnostics: [{ level: "warning", code: ONEUPTIME_NOT_CHECKED, file: "account.yaml", message: why }] };
        others.push(p);
        continue;
      }
      const o = await stages.run(`observe ${provider.module}`, () => provider.observe(desired));
      if (o.ok) {
        p.observed = o.value;
        const d = await stages.run(`plan ${provider.module}`, () => provider.diff(desired, o.value));
        if (d.ok) p.plan = observeModeOps(freezeOps(d.value, frozen, frozenWorkers), config.account);
      } else {
        stages.skip(`plan ${provider.module}`, "observe failed");
      }
      others.push(p);
    }
    return { desired, droplets, others };
  };

  const record = (desired: DesiredState, all: Planned[]) => {
    report.unmanaged = desired.unmanaged.map((d: ObservedDroplet) => ({ id: d.id, name: d.name, region: d.region }));
    report.plans = all.filter((p) => p.plan).map((p) => p.plan!);
    if (mode === "check") report.names = reportNames(desired, config);
    // A measured drift report carries counts, not the check/apply node-by-node intent.
    if (mode === "drift" && report.plans.some((p) => p.monitoringDrift)) delete report.monitoring;
    report.credentials = all.flatMap((p) => (p.provider.credentials && p.observed !== undefined ? p.provider.credentials(p.observed) : []));
  };

  // 4. Plan (all modes), then apply (apply mode only). Every apply outcome, and every drift run,
  //    ends in the Telegram summary: an apply has no PR to comment on, so a blocked or failed
  //    apply must still reach people.
  const planAndApply = async (): Promise<void> => {
    let state = await plans();
    // Against the base: needs the observed droplets (a removed file's droplet must be gone,
    // decision 15). Runs without them when they could not be read; checkChange then fails safe.
    if (base) {
      const b = base;
      const desired = state?.desired;
      const ch = await stages.run("checks against base", () => modules.checks.checkChange(b, config, desired));
      if (ch.ok) report.diagnostics.push(...ch.value);
    }
    if (!state) {
      if (mode === "apply") stages.skip("apply", "the droplets could not be read; nothing applied");
      return;
    }
    report.diagnostics.push(...state.desired.diagnostics);
    const desiredChecks = await stages.run("checks on desired state", () => modules.checks.checkDesired(state!.desired));
    if (desiredChecks.ok) report.diagnostics.push(...desiredChecks.value);
    record(state.desired, [state.droplets, ...state.others]);

    if (mode !== "apply") return;

    // All-or-nothing (decision 16), part 1: nothing is written unless the whole run is clean
    // first: the checkout loads, every check ran without an error (checkConfig, checkDesired,
    // and checkChange when --base is given) and every module observed and planned without an
    // error. The PR check runs the same code, but merging is not blocked by a failed check.
    // A deferred error (contained to one node) is the one error that blocks no write; it still fails the run.
    if (!reportUnblocked(report)) {
      stages.skip("apply", "the plan has errors or failed stages; nothing applied");
      return;
    }

    /** Applies one module's ready ops. false when the module failed (threw, or an op failed). */
    const applyOne = async (p: Planned): Promise<boolean> => {
      if (!p.plan) {
        stages.skip(`apply ${p.provider.module}`, "no plan");
        return true;
      }
      const ready = p.plan.ops.filter((op) => isChange(op) && !op.pending);
      const notReady: PlanOp[] = p.plan.ops.filter((op) => isChange(op) && op.pending);
      const oneuptime = p.provider.module === "oneuptime";
      if (oneuptime && config.account.oneuptime && !ouWritable) {
        // observe mode: its changes are report ops already (observeModeOps); never call its apply.
        stages.skip(`apply ${p.provider.module}`, `${OBSERVE_MODE_REASON} to OneUptime (account.yaml oneuptime.mode is not apply)`);
        return true;
      }
      if (p.provider.module === "monitoring" && !ready.length && !notReady.length) {
        // No agent change op (every row held or a report): the module's apply, which builds the applier, is never
        // called. A legacy run (no op at all) records nothing.
        if (p.plan.ops.length) stages.skip("apply monitoring", "no monitoring agent change to apply: every agent row is held or a report");
        return true;
      }
      if (oneuptime) ouWindow = "write";
      const res = await stages.run(`apply ${p.provider.module}`, () => {
        // A managed firewall must resolve after the droplet re-plan. Skipping it here would
        // let Cloudflare publish routes without a confirmed firewall.
        if (p.provider.module === "firewall" && notReady.some((op) => op.kind === "firewall")) {
          throw new Error("managed firewall still waiting for a droplet after provisioning; routes were not published");
        }
        return p.provider.apply(ready, p.observed);
      }).finally(() => {
        ouWindow = "read";
      });
      if (!res.ok) return false;
      res.value.skipped.push(...notReady.map((op) => ({ op, reason: waitsForKeys(op).length ? `waiting for the key of ${waitsForKeys(op).join(", ")}; the next apply adds it` : "waiting for a droplet that isn't up yet" })));
      report.applied.push(res.value);
      // Deferred errors raised during the apply fail the run, never the module: the modules after it still apply.
      const raised = res.value.diagnostics ?? [];
      report.diagnostics.push(...raised);
      return res.value.failed.length === 0 && !hasBlockingErrors(raised);
    };

    // All-or-nothing, part 2: the first module that fails stops the run. The modules after it
    // are not applied and are reported as skipped (stage "apply" says why), except those INDEPENDENT_OF it.
    const stop = (rest: Planned[], reason: string) => {
      stages.skip("apply", reason);
      for (const p of rest) stages.skip(`apply ${p.provider.module}`, reason);
    };

    const dropletChanges = state.droplets.plan?.ops.filter(isChange).length ?? 0;
    if (!(await applyOne(state.droplets))) {
      stop(state.others, "applying droplets failed; nothing after it was applied");
      return;
    }
    if (dropletChanges > 0) {
      // New droplets now have IPs: plan everything again before applying the rest,
      // and hold the new plan to the same rule as the first one.
      const firstStage = report.stages.length;
      const again = await plans();
      if (!again) {
        stop(state.others, "re-planning after droplet changes failed; nothing else applied");
        return;
      }
      const seen = new Set(report.diagnostics.map((d) => JSON.stringify(d)));
      const fresh = [...again.desired.diagnostics];
      const rechecked = await stages.run("checks on desired state", () => modules.checks.checkDesired(again.desired));
      if (rechecked.ok) fresh.push(...rechecked.value);
      report.diagnostics.push(...fresh.filter((d) => !seen.has(JSON.stringify(d))));
      state = again;
      const all = [state.droplets, ...state.others];
      record(state.desired, all);
      const broken = report.stages.slice(firstStage).some((st) => st.status === "failed" || st.status === "not-implemented");
      if (broken || hasBlockingErrors(fresh) || hasBlockingErrors(all.flatMap((p) => p.plan?.diagnostics ?? []))) {
        stop(state.others, "the plan made again after the droplet changes has errors or failed stages; nothing else applied");
        return;
      }
    }
    /**
     * A staging Worker's key is made last, and a login takes its token only once the Worker has it. So the logins are planned
     * once more, held to the same rules. Of that plan only the updates are applied that let in a new key's token, change
     * nothing else, and were in the first plan as waiting. Anything else it finds is for the next run: nobody has seen it.
     * It needs nothing from oneuptime, sshconfig or monitoring, so it neither waits for them nor reads them again. It comes
     * after them all the same: monitoring uses what the first cloudflare apply published. Returns why a login still waits.
     */
    const applyNewKeys = async (made: ReadonlySet<string>): Promise<string> => {
      const FAILED = "the second look at the logins failed";
      const WHY = "a staging Worker's new key is not in the logins yet; the next apply adds it";
      const announced = new Set(state!.others.flatMap((p) => p.plan?.ops ?? []).filter((op) => isChange(op) && waitsForKeys(op).some((w) => made.has(w))).map((op) => `${op.module} ${op.key}`));
      if (!announced.size) return "";
      const firstStage = report.stages.length;
      const again = await plans(LOGIN_MODULES);
      if (!again) {
        stages.skip("apply", `reading the logins again failed: ${WHY}`);
        return FAILED;
      }
      // The report keeps the first plan, which people reviewed; of this one only what stops it.
      const found = [...again.desired.diagnostics, ...[again.droplets, ...again.others].flatMap((p) => p.plan?.diagnostics ?? [])];
      const broken = report.stages.slice(firstStage).some((st) => st.status === "failed" || st.status === "not-implemented");
      if (broken || hasBlockingErrors(found)) {
        report.diagnostics.push(...found.filter((d) => d.level === "error"));
        stages.skip("apply", `the plan made again after a new key has errors or failed stages: ${WHY}`);
        return FAILED;
      }
      const keys = again.desired.workerKeys;
      const unseen = [...made].filter((w) => !keys?.get(w)?.tokenId);
      if (unseen.length) {
        const why = unseen.map((w) => `${w} (${keys?.get(w)?.unread ?? "its key does not read as complete"})`).join(", ");
        report.diagnostics.push({ level: "error", code: "worker-key-unread", message: `the key just made can't be found again for ${why}, so no login takes it in this run; the next apply adds it` });
        stages.skip("apply", `a key just made can't be read back: ${WHY}`);
        return FAILED;
      }
      const tokens = [...made].map((w) => keys!.get(w)!.tokenId!);
      for (const p of again.others) {
        const ops = (p.plan?.ops ?? []).filter((op) => announced.has(`${op.module} ${op.key}`) && addsOnlyTokens(op, tokens));
        if (!ops.length) continue;
        // Each lets someone in and closes nothing, so none has to wait for another.
        const alone = ops.map((op): PlanOp => ({ ...op, ids: { ...Object.fromEntries(Object.entries(op.ids ?? {}).filter(([k]) => k !== "deps")), newKeys: JSON.stringify([...made]) } }));
        const ok = await applyOne({ ...p, plan: { ...p.plan!, ops: alone } });
        const done = new Set(report.applied.at(-1)!.applied.filter((op) => waitsForKeys(op).length).map((op) => `${op.module} ${op.key}`));
        for (const a of report.applied) a.skipped = a.skipped.filter(({ op }) => !(waitsForKeys(op).length && op.pending && done.has(`${op.module} ${op.key}`)));
        if (!ok) {
          stages.skip("apply", `applying ${p.provider.module} again failed: ${WHY}`);
          return `applying ${p.provider.module} again failed`;
        }
      }
      return "it is not what the plan showed any more";
    };
    /** Applies what waits for a new key, and says of every login that still waits why. */
    const finishKeys = async (tried: boolean): Promise<void> => {
      const made = new Set(report.applied.flatMap((a) => a.newKeys ?? []));
      const why = !made.size ? "" : tried ? await applyNewKeys(made) : "applying workers failed";
      for (const s of report.applied.flatMap((a) => a.skipped)) {
        const keys = s.op.pending ? waitsForKeys(s.op) : [];
        if (keys.length) s.reason += ` (${keys.every((k) => made.has(k)) ? why : "the key was not made in this run"})`;
      }
    };
    for (const [i, p] of state.others.entries()) {
      if (await applyOne(p)) continue;
      const rest = state.others.slice(i + 1);
      const failed = p.provider.module;
      const independent = rest.filter((x) => INDEPENDENT_OF[x.provider.module]?.includes(failed));
      if (!independent.length) {
        stop(rest, `applying ${failed} failed; nothing after it was applied`);
        return finishKeys(false);
      }
      const names = independent.map((x) => x.provider.module).join(", ");
      stop(rest.filter((x) => !independent.includes(x)), `applying ${failed} failed; after it, only ${names} (which doesn't depend on it) was tried`);
      let ok = true;
      for (const x of independent) ok = (await applyOne(x)) && ok;
      return finishKeys(ok);
    }
    await finishKeys(true);
  };
  await planAndApply();

  // 4b. The check's one write (decision 23): invite the owners the plan says are missing, through
  //     the invite-only client, before the merge puts them on call. Only in
  //     oneuptime.mode apply (in observe the invites are report ops), and only when nothing but
  //     deferred errors failed the check: an invitation email can't be taken back.
  //     Where and whom it invites is never up to the pull request: the mode, team, OneUptime
  //     project and email domain come from the base checkout's account.yaml (--base), and the run
  //     invites nobody when the pull request changes any of them (inviteSettingsChange). Owners
  //     may come from the pull request's files, but only addresses in the base email_domain are
  //     ever invited.
  if (mode === "check" && ouWritable && modules.invites) {
    const invites = report.plans
      .filter((p) => p.module === "oneuptime")
      .flatMap((p) => p.ops)
      .filter((op) => op.provider === "oneuptime" && op.kind === "team-member" && op.action === "create");
    if (invites.length) {
      const skipAll = (reason: string, ops: PlanOp[] = invites) => {
        report.oneuptime!.invites = { module: "oneuptime", applied: [], failed: [], skipped: ops.map((op) => ({ op, reason })) };
        stages.skip("invite oneuptime", reason);
      };
      const changed = inviteSettingsChange(base?.account, config.account);
      // A deferred error (contained to its node, a live-state finding) never stops this PR's own invites.
      if (!reportUnblocked(report)) {
        skipAll("the check has errors: nobody is invited until it passes");
      } else if (changed) {
        const reason = `invites wait until this account.yaml change is merged (${changed})`;
        report.diagnostics.push({ level: "warning", code: "oneuptime-invites-wait", file: "account.yaml", message: `${reason}: no OneUptime invite is sent by this check` });
        skipAll(reason);
      } else {
        // From here the settings are the base's (equal to the pull request's, checked above).
        const b = base!.account;
        const outside = invites.filter((op) => !inDomain(op.key, b.email_domain));
        const inside = invites.filter((op) => inDomain(op.key, b.email_domain));
        const baseCtx: RunContext = { ...ctx, account: { ...ctx.account, email_domain: b.email_domain, oneuptime: b.oneuptime! } };
        ouWindow = "invite";
        const sent = await stages.run("invite oneuptime", () => modules.invites!(baseCtx, inside)).finally(() => {
          ouWindow = "read";
        });
        if (sent.ok) {
          report.oneuptime!.invites = sent.value;
          sent.value.skipped.push(...outside.map((op) => ({ op, reason: "outside the base account.yaml email_domain: never invited" })));
          for (const f of sent.value.failed) {
            report.diagnostics.push({
              level: "error",
              code: "oneuptime-invite-failed",
              message: `the invitation to ${f.op.key} could not be sent (${f.error}); run the check again to retry`,
            });
          }
        }
      }
    }
  }

  // 4c. The droplet snapshot for the Infra UI: every observed droplet, written to the snapshot
  //     branch when the droplets changed. check never writes it; apply only when nothing blocked
  //     the run (deferred errors do not); drift whenever the droplets were observed. No observed droplets (a failed observe, or an
  //     empty list) means no write. A failure is a warning and never fails the run (the stage is
  //     skipped, not failed).
  if (modules.snapshot) {
    const stage = "write snapshot";
    if (mode === "check") {
      stages.skip(stage, "check runs never write the snapshot");
    } else if (mode === "apply" && !reportUnblocked(report)) {
      // A deferred error blocks nothing: the snapshot of what was applied is still written; the run still fails.
      stages.skip(stage, "the apply did not pass: snapshot not written");
    } else if (lastObserved?.length === 0) {
      // An empty answer from DigitalOcean must never blank the snapshot.
      stages.skip(stage, "no droplets were observed: snapshot not written");
    } else if (lastObserved) {
      try {
        const fileNames = new Set(config.droplets.map((d) => d.file.name));
        const snapshot = buildSnapshot(lastObserved, fileNames, { takenAt: now().toISOString(), ...(opts.infraCommit ? { infraCommit: opts.infraCommit } : {}) });
        await modules.snapshot(ctx, snapshot);
        report.stages.push({ stage, status: "ok" });
      } catch (e) {
        const error = secrets.redact(errText(e));
        report.diagnostics.push({ level: "warning", code: "snapshot-not-written", message: `the droplet snapshot was not written: ${error}` });
        stages.skip(stage, error);
      }
    }
  }

  // 5. Telegram summary (apply and drift; check results go to the PR comment instead).
  if (mode !== "check") {
    if (config.account.telegram && secrets.has("TELEGRAM_BOT_TOKEN")) {
      await stages.run("notify telegram", async () => {
        // The modules redact the errors they keep; this catches one that doesn't.
        await modules.notifier.sendTelegram(ctx, modules.notifier.renderTelegram(report).map((m) => secrets.redact(m)));
      });
    } else {
      stages.skip("notify telegram", "no telegram chat in account.yaml or no TELEGRAM_BOT_TOKEN");
    }
  }
  return finish();
}
