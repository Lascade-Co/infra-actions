// The plan format and the Provider interface every module implements.
//
// A plan is a flat list of operations. Each says which provider and object it touches,
// what happens to it and why. `before`/`after` are the object's relevant fields as plain
// JSON (what the detail file and the PR comment show); they are never logged.

import type { Diagnostic } from "./diagnostics.js";
import type { DesiredState } from "./desired.js";
import type { AccountConfig, InfraConfig } from "./model.js";
import type { Secrets } from "./secrets.js";
import type { FetchFn } from "./http.js";
import type { CredentialStatus } from "./report.js";
import type { MonitoringDelta } from "../monitoring/preview.js";
import type { MonitoringDrift } from "../monitoring/drift.js";
import type { Zone } from "../cloudflare/types.js";
import type { OneUptimeRefs, RoutingIds } from "../oneuptime/refs.js";

export type ProviderName = "digitalocean" | "cloudflare" | "oneuptime" | "github" | "monitoring";

/** Which module produced an op (a provider can be planned by more than one module). */
export type ModuleName = "droplets" | "cloudflare" | "firewall" | "oneuptime" | "sshconfig" | "monitoring" | "workers";

/**
 * Object kinds, per provider. `key` conventions (stable, unique per kind):
 *  digitalocean droplet           droplet name
 *  digitalocean droplet-tags      droplet name
 *  digitalocean firewall          firewall name
 *  digitalocean firewall-rule     "<firewall name> <inbound|outbound> <protocol>/<ports> <source>"
 *  cloudflare   infra-target      target hostname (= droplet name)
 *  cloudflare   infra-app         Access app name
 *  cloudflare   access-app        Access app destination (host or host/path, lowercase)
 *  cloudflare   tunnel-ingress    "<tunnel id> <hostname>[ <path>]"
 *  cloudflare   dns-record        "<type> <name>" (from the workers module: a placeholder on a name a site gave up)
 *  cloudflare   waf-rule          zone name (the zone's one "infra-sync: block encoded slashes" custom rule, decision 21)
 *  cloudflare   gateway-rule      rule name, "infra-sync: warp <droplet> <port>/<protocol>" (decision 38)
 *  cloudflare   worker            Worker name (a staging Worker, made with a placeholder; never changed or deleted)
 *  cloudflare   worker-key        staging Worker name (its service token, and the three secrets that hold it; never a value of them)
 *  cloudflare   worker-domain     hostname (a Worker's custom domain)
 *  cloudflare   warp-include      hostname, in the WARP include list: a staging one (its two entries, <host> and *.<host>), or one
 *                                  whose login people reach over WARP
 *  oneuptime    team-member       the person's email (an invite, sent by the PR check only)
 *  oneuptime    on-call-policy    the owner set id (DesiredDroplet.ownerSetId), plus :major or :minor
 *  github       ssh-config        "<repo>@<branch>:<file>"
 *  monitoring   agent-installation node name (droplet name); the approved agent plan's own change op, or a held report
 *  monitoring   monitoring-worker  service name (its Worker cohort generation); a report, or an update when only the
 *                                  applier's Worker pass has work for it (a pending activation, a Worker-only change)
 *  monitoring   monitoring-worker-code  "monitoring-worker"; this build's Worker code is not the live one (planned by apply only)
 *  monitoring   agent-record      node name; a journal-only change the applier makes with no agent op (forget a
 *                                  retained marker, cancel a tombstone, record a held removal's opt-out)
 */
export type ResourceKind =
  | "droplet"
  | "droplet-tags"
  | "firewall"
  | "firewall-rule"
  | "infra-target"
  | "infra-app"
  | "access-app"
  | "tunnel-ingress"
  | "dns-record"
  | "waf-rule"
  | "gateway-rule"
  | "worker"
  | "worker-key"
  | "worker-domain"
  | "warp-include"
  | "team-member"
  | "on-call-policy"
  | "ssh-config"
  | "agent-installation"
  | "monitoring-worker"
  | "monitoring-worker-code"
  | "agent-record";

/**
 * - create / update / delete: apply performs it.
 * - report: shown in the plan, never performed (firewall rules for droplets that did not opt in,
 *   changes for a frozen droplet or Worker, anything the tool may not touch).
 */
export type Action = "create" | "update" | "delete" | "report";

export type Json = string | number | boolean | null | Json[] | { [k: string]: Json };

export interface PlanOp {
  provider: ProviderName;
  module: ModuleName;
  kind: ResourceKind;
  key: string;
  action: Action;
  /** The object's relevant fields now; null for create. */
  before: Json | null;
  /** The object's relevant fields after apply; null for delete. May hold KNOWN_AFTER_CREATE. */
  after: Json | null;
  /** One sentence a reviewer understands: why this op exists. */
  reason: string;
  /** The droplet file this op stems from, if any (grouping in the PR comment, frozen droplets). */
  droplet?: string;
  /** The Worker file this op stems from, if any (grouping in the PR comment, frozen Workers). */
  worker?: string;
  /** Provider ids apply needs (record id, app id...). Not shown to people. */
  ids?: Record<string, string>;
  /** True while a value in `after` is KNOWN_AFTER_CREATE; apply re-plans before performing it. */
  pending?: boolean;
  /**
   * cloudflare infra-target ops whose change alters who may SSH into the droplet (decision 18):
   * the people and usernames before and after. Shown in the PR comment, never sent to an API.
   */
  sshAccess?: { before: SshAccess; after: SshAccess };
  /**
   * The one exception to frozen (Rohit, 2026-11-19, option b): a cloudflare `update` that changes
   * only who may SSH into a frozen droplet (its target's ssh-access tag, or the include list of its
   * ssh- app) is applied anyway. freezeOps (engine.ts) honours it only for those two kinds.
   */
  appliesWhenFrozen?: boolean;
  /**
   * A `report` op that would be a change if it weren't held (OneUptime in `mode: observe`, or a
   * module holding its changes this run): the action apply would otherwise take. Shown, never applied.
   */
  heldAction?: Exclude<Action, "report">;
}

/** Who may SSH into a droplet through the infrastructure apps, and as which users. Sorted. */
export interface SshAccess {
  emails: string[];
  usernames: string[];
}

/** What one module's diff returns. */
export interface ModulePlan {
  module: ModuleName;
  ops: PlanOp[];
  /** Objects already as desired (counted, not listed). */
  unchanged: number;
  /** Conflicts, skipped objects, guard-rail blocks... */
  diagnostics: Diagnostic[];
  /** Read-only monitoring measurements, never a plan op or a record from the operator API. */
  monitoringDrift?: MonitoringDrift;
}

export interface OpFailure {
  op: PlanOp;
  /** Error text without secrets (API errors name method and path only). */
  error: string;
}

export interface ApplyResult {
  module: ModuleName;
  applied: PlanOp[];
  failed: OpFailure[];
  /** Ops not performed: report ops, frozen droplets and Workers, steps after a failure... */
  skipped: Array<{ op: PlanOp; reason: string }>;
  /**
   * Deferred errors raised during apply (Diagnostic.deferred): the engine adds them to the report, so the run fails,
   * while the module still counts as applied (no failed op) and the modules after it apply.
   */
  diagnostics?: Diagnostic[];
  /** Workers whose key this apply completed: the logins that name them can take it now, so the engine plans the logins once more. */
  newKeys?: string[];
}

export type RunMode = "check" | "apply" | "drift";

/** Everything a module may use at run time. Built once per run by the engine. */
export interface RunContext {
  mode: RunMode;
  account: AccountConfig;
  secrets: Secrets;
  fetch: FetchFn;
  /** true only in apply. Every API client built from this context refuses writes otherwise. */
  allowWrites: boolean;
  now: () => Date;
  /** Waits; injectable so tests don't sleep. */
  sleep: (ms: number) => Promise<void>;
  /** Diagnostic lines for the sealed log (cli.ts --sealed-log); absent otherwise. Never a credential. */
  trace?: (line: string) => void;
  /**
   * The offline monitoring preview of this run against its base checkout (previewMonitoring), or
   * undefined when there is no base or the preview failed. Reviewed intent only, never a grant.
   */
  monitoringReview?: () => readonly MonitoringDelta[] | undefined;
  /**
   * apply only, and only when the engine was given the dispatched infra commit (a full 40-hex SHA):
   * what the run was approved for. Set after the base checkout is read and before anything is
   * observed, so read it from observe onwards, never while a module is created. check and drift
   * never get it.
   */
  run?: ApprovedRun;
  /**
   * check and drift only, and only when the engine was given the run's infra commit (a full 40-hex SHA): that commit
   * and its checkouts, for read-only planning (the monitoring module plans the agent changes the head would be
   * approved for). Never an approval: nothing may be written from it. Set like `run`; apply never gets it.
   */
  proposed?: ProposedRun;
  /** apply only: what earlier providers verified in their own apply this run. Getters only: the writer
   * (RunResultsWriter) is handed to the Cloudflare and OneUptime providers alone (registry.ts). */
  results?: RunResultsReader;
}

/** The commit an apply was dispatched for, and the checkouts it planned from. */
export interface ApprovedRun {
  /** The infra commit apply was dispatched for (EngineOptions.infraCommit), never read from the environment here. */
  readonly approvedSha: string;
  /** That commit's checkout. */
  readonly head: InfraConfig;
  /** The commit main was at before the push, when its checkout loaded. */
  readonly base?: InfraConfig;
  /** Why base is absent: "none" (the run was given no base checkout) or "unloadable" (it failed to load). */
  readonly baseUnavailable?: "none" | "unloadable";
}

/** The commit a check or drift run was given, and its checkouts (read-only planning only). */
export interface ProposedRun {
  /** The infra commit the run is pinned to (EngineOptions.infraCommit). */
  readonly sha: string;
  /** That commit's checkout. */
  readonly head: InfraConfig;
  /** The base checkout (check's --base), when it loaded. Drift has none. */
  readonly base?: InfraConfig;
}

/** The verified OneUptime routing getter after its apply (the Worker config's RoutingSource). */
export type VerifiedRouting = Pick<OneUptimeRefs, "monitoringIds" | "ownerUserIds">;
/** The account's zones as the Cloudflare provider observed them (the Worker config's zones input). */
export type VerifiedZones = readonly Pick<Zone, "id" | "name">[];

/** The read side of RunResults: all any module sees through ctx.results. */
export interface RunResultsReader {
  oneuptimeRefs(): VerifiedRouting | undefined;
  cloudflareZones(): VerifiedZones | undefined;
}
/** The write side of RunResults: each method is handed only to the provider it names. */
export interface RunResultsWriter {
  publishOneUptime(routes: ReadonlyMap<string, RoutingIds> | undefined, owners?: ReadonlyMap<string, readonly string[]>): void;
  publishCloudflare(zones: readonly Pick<Zone, "id" | "name">[] | undefined): void;
}

/**
 * Results of earlier providers' apply in this run, for the monitoring module (after them in the registry)
 * to read. Each getter answers undefined ("unavailable") until its provider's apply in this run
 * finished with no failed op, and again as soon as that provider observes, plans or applies anew.
 * Never a value from an earlier plan, a failed apply or a partial one. Only the named provider
 * publishes or withdraws its own entry.
 */
export class RunResults implements RunResultsReader, RunResultsWriter {
  #routes: ReadonlyMap<string, RoutingIds> | undefined;
  #owners: ReadonlyMap<string, readonly string[]> = new Map();
  #zones: VerifiedZones | undefined;

  /** OneUptime's verified routing ids, or undefined when unavailable. An unknown owner set is a separate undefined from monitoringIds. */
  oneuptimeRefs(): VerifiedRouting | undefined {
    const routes = this.#routes, owners = this.#owners;
    if (!routes) return undefined;
    return { monitoringIds: (setId) => {
      const ids = routes.get(setId);
      return ids && structuredClone(ids);
    }, ownerUserIds: (setId) => owners.get(setId)?.slice() };
  }

  /** The observed account zones (id and name only), or undefined when unavailable. */
  cloudflareZones(): VerifiedZones | undefined {
    return this.#zones && this.#zones.map((z) => ({ ...z }));
  }

  /** OneUptime provider only: its verified routes after an apply with no failed op; undefined withdraws them. */
  publishOneUptime(routes: ReadonlyMap<string, RoutingIds> | undefined, owners?: ReadonlyMap<string, readonly string[]>): void {
    this.#routes = routes && new Map([...routes].map(([k, v]) => [k, structuredClone(v)]));
    this.#owners = new Map([...owners ?? []].map(([k, v]) => [k, v.slice()]));
  }

  /** Cloudflare provider only: the zones it observed, after an apply with no failed op; undefined withdraws them. */
  publishCloudflare(zones: readonly Pick<Zone, "id" | "name">[] | undefined): void {
    this.#zones = zones && Object.freeze(zones.map(({ id, name }) => Object.freeze({ id, name })));
  }
}

/**
 * A module that owns one slice of the outside world.
 *  - observe(): read-only API calls; returns the module's own observed type.
 *  - diff(): pure; never does I/O.
 *  - apply(): performs create/update/delete ops of this module, in its own safe order;
 *    never performs `report` ops. Only ever called in mode "apply".
 */
export interface Provider<O> {
  readonly module: ModuleName;
  /**
   * Called before any module observes: fills in what the files leave open and only this module's live state tells, for
   * every module. Makes no request when nothing is open.
   */
  settle?(desired: DesiredState): Promise<DesiredState>;
  observe(desired: DesiredState): Promise<O>;
  diff(desired: DesiredState, observed: O): ModulePlan;
  apply(ops: PlanOp[], observed: O): Promise<ApplyResult>;
  /** Credentials whose expiry this module can see (e.g. the GitHub token), for the drift report. */
  credentials?(observed: O): CredentialStatus[];
}

/** Signature of every module's factory. */
export type ProviderFactory<O> = (ctx: RunContext) => Provider<O>;

export interface OpCounts {
  create: number;
  update: number;
  delete: number;
  report: number;
}

export function countOps(ops: readonly PlanOp[]): OpCounts {
  const c: OpCounts = { create: 0, update: 0, delete: 0, report: 0 };
  for (const op of ops) c[op.action]++;
  return c;
}

/** Changes apply would perform (not report ops). */
export const isChange = (op: PlanOp): boolean => op.action !== "report";
