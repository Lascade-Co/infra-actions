// B1: Cloudflare reconcile (ported from the infra-sync Worker). See README.md in this folder.

import type { DesiredDroplet, DesiredState } from "../core/desired.js";
import { DEFERRABLE_CODES, type Diagnostic } from "../core/diagnostics.js";
import { isChange, type ApplyResult, type ModulePlan, type PlanOp, type Provider, type RunContext, type RunMode, type RunResultsWriter } from "../core/plan.js";
import { monitoringRelevant, TRANSPORT_CLOSED_HOLD } from "../monitoring/index.js";
import { installerFile, parseInstallerRecord, putAttachedRecord, putRevokedRecord, readInstallerRecords, type InstallerRecord } from "../monitoring/installer-records.js";
import { INSTALLER_TOKEN } from "../monitoring/resolve.js";
import { StateBranchError, type StateBranch } from "../monitoring/state-branch.js";
import { applyOps } from "./apply.js";
import { CfClient } from "./client.js";
import { DevicesClient } from "./devices.js";
import { dropletSites, hasLoginZones, keepsLoginPage, needsPosture, staffDevices } from "./login-form.js";
import { planLoginWarp } from "./login-warp.js";
import { unrecordedKeep, type ReadInstaller } from "./installer-access.js";
import { attachmentGone, installerView, RECORD_HOLDS, type InstallerReadShare } from "./installer-inventory.js";
import { toOps } from "./ops.js";
import { PHASE } from "./ops.js";
import { adaptDroplets, buildPlan, cfgFrom, snapshotFrom, type Cfg } from "./plan.js";
import type { TakenHostname } from "./taken.js";
import { anyComing, waitingLogins, withComingKeys } from "../workers/waiting-logins.js";
import { planWaf } from "./waf.js";
import { planWarp, warpSessionReport } from "./warp.js";
import type { AccessApp, CloudflareObserved, InstallerObserved, Zone } from "./types.js";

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
export async function observeCloudflare(ctx: RunContext, opts: { desired?: DesiredState; installer?: CloudflareInstallerDeps } = {}): Promise<CloudflareObserved> {
  const cf = cloudflareClient(ctx);
  // A kept error is reported later as it is, and Cloudflare's may repeat a token.
  const kept = (e: unknown) => ({ error: ctx.secrets.redact(errText(e)) });
  const zones = await cf.listZones();
  if (!zones.length) throw new Error("Cloudflare returned zero zones; refusing to plan");
  const targets = await cf.listTargets();
  const apps = await cf.listAccessApps();
  const installer = opts.desired && opts.installer ? await observeInstaller(ctx, cf, opts.desired, apps, zones, opts.installer) : undefined;
  const tunnels: CloudflareObserved["tunnels"] = {};
  for (const tid of new Set(Object.values(ctx.account.cloudflare.tunnels))) {
    try {
      tunnels[tid] = await cf.getTunnelConfig(tid);
    } catch (e) {
      tunnels[tid] = kept(e);
    }
  }
  const dns: CloudflareObserved["dns"] = {};
  for (const z of zones) {
    try {
      dns[z.id] = await cf.listDnsRecords(z.id);
    } catch (e) {
      dns[z.id] = kept(e);
    }
  }
  const waf: CloudflareObserved["waf"] = {};
  for (const z of zones) {
    try {
      waf[z.id] = await cf.getWafEntrypoint(z.id);
    } catch (e) {
      waf[z.id] = kept(e);
    }
  }
  let gateway: CloudflareObserved["gateway"];
  try {
    gateway = await cf.listGatewayRules();
  } catch (e) {
    gateway = kept(e);
  }
  let devices: CloudflareObserved["devices"];
  if (hasLoginZones(ctx.account)) {
    const api = new DevicesClient(cf, ctx.account.cloudflare.account_id);
    devices = { include: await api.listInclude().catch(kept) };
    if (ctx.account.cloudflare.zones.some((z) => !keepsLoginPage(ctx.account, z))) devices.posture = await api.listPostureChecks().catch(kept);
  }
  return { zones, targets, apps, tunnels, dns, waf, gateway, ...(devices ? { devices } : {}), ...(installer ? { installer } : {}) };
}

/** What the provider needs for installer grants (production: registry.ts). */
export interface CloudflareInstallerDeps {
  /** Monitoring state, opened on first use: writable in apply, read-only otherwise. Undefined only when the
   * branch does not exist yet (nothing was ever recorded). Rejects when it cannot be opened. */
  state: () => Promise<StateBranch | undefined>;
  /** Exactly MONITORING_AGENTS_ENABLED === "true", read once per run. */
  rolloutEnabled: boolean;
  /** Exactly AGENT_TRANSPORT_AVAILABLE in production (createProductionInstallerDeps). Absent or false: every new
   * installer grant attach is held (TRANSPORT_CLOSED_HOLD), whatever the switch says. */
  transportAvailable?: boolean;
  /** An input the state needs is absent (its name, e.g. INFRA_GH_TOKEN): the inventory is unread, never empty. */
  missing?: string;
  /** Where observe publishes its installer read for the monitoring inventory of the same plan round (registry.ts). */
  share?: InstallerReadShare;
}

const stateCode = (e: unknown) => (e instanceof StateBranchError ? e.code : "unexpected error");
const principalOf = (ctx: RunContext) => ctx.account.cloudflare.service_tokens[INSTALLER_TOKEN] || undefined;

/**
 * The installer inventory: every installer grant record in Monitoring state and the account's reusable Access
 * policies, classified against the apps just read. Only when monitoring is on either side: a legacy run reads
 * nothing more. Never throws: a failed read leaves no trusted row (every installer change held) and names why.
 */
async function observeInstaller(ctx: RunContext, cf: CfClient, desired: DesiredState, apps: AccessApp[], zones: Zone[], deps: CloudflareInstallerDeps): Promise<InstallerObserved | undefined> {
  if (!monitoringRelevant(desired, ctx.monitoringReview?.())) return undefined;
  const holds: string[] = [];
  const rollout = deps.rolloutEnabled;
  const held = (why: string) => {
    deps.share?.publish({ unread: why });
    return { rollout, hold: [...holds, why].join("; ") };
  };
  if (ctx.mode === "apply" && !ctx.run) holds.push("no approved run (apply was not given the dispatched infra commit)");
  // Without the token the records are unknown, not absent: reading them as none could drop a recorded link.
  if (deps.missing) return held(`Monitoring state could not be read (${deps.missing} is not set)`);
  let state: StateBranch | undefined;
  try {
    state = await deps.state();
  } catch (e) {
    return held(`Monitoring state could not be read (${stateCode(e)})`);
  }
  if (!state) holds.push("Monitoring state is unavailable (no monitoring-state branch yet)");
  else if (ctx.mode === "apply" && !state.writable) holds.push("Monitoring state is read-only");
  let records: ReadonlyMap<string, InstallerRecord> = new Map();
  if (state) {
    try {
      records = (await readInstallerRecords(state)).records;
    } catch (e) {
      return held(`installer grant records could not be read (${stateCode(e)})`);
    }
  }
  let policies;
  try {
    policies = await cf.listAccessPolicies();
  } catch {
    return held("the account's Access policies could not be read");
  }
  deps.share?.publish({ records, apps, policies });
  const view = installerView({ records, apps, policies, principalId: principalOf(ctx), zoneNames: zones.map((z) => z.name), droplets: desired.droplets });
  // No grant for an agent this build cannot install: the switch alone never widens SSH access. Added only here: an
  // unread inventory (the returns above) holds every attach anyway, and its cause text stays about the read.
  if (deps.transportAvailable !== true) holds.push(TRANSPORT_CLOSED_HOLD);
  return { rollout, view, ...(holds.length ? { hold: holds.join("; ") } : {}) };
}

/** The plan's installer inputs from what observe read. Nothing on a legacy run. */
function installerCfg(inst: InstallerObserved | undefined): Partial<Cfg> {
  if (!inst) return {};
  return {
    ...(inst.rollout ? { installerRollout: "approved" as const } : {}),
    ...(inst.hold ? { installerHold: inst.hold } : {}),
    ...(inst.view ? { installerInventory: inst.view.inventory, installerRevoked: inst.view.revoked, installerRevokedKeep: inst.view.revokedKeep, installerUnrecorded: inst.view.unrecorded,
      installerHeldRecords: new Map(Array.from(inst.view.heldRecords, ([node, h]) => [node, { reason: RECORD_HOLDS[h.why], ...(h.gate ? { gate: h.gate } : {}), ...(h.keep ? { keep: h.keep } : {}) }])) }
      : { installerUnread: inst.hold ?? "unknown" }),
  };
}

/** The deferred security finding of a revoked installer grant re-added by hand (InstallerView.readded). */
export const INSTALLER_READDED = "security finding: its revoked installer grant was re-added by hand in Cloudflare Access. Apply leaves the link as it is and never uses it: the node stays revoked (no SSH, no agent changes) and people and group changes on its app proceed. Remove the link in Cloudflare Access, then find out who re-added it";
export const INSTALLER_READDED_CODE = DEFERRABLE_CODES.installerReadded;

function installerDiagnostics(inst: InstallerObserved | undefined, sourceOf: ReadonlyMap<string, string>): Diagnostic[] {
  if (!inst) return [];
  const out: Diagnostic[] = [];
  for (const node of [...inst.view?.readded ?? []].sort()) {
    out.push({ level: "error", deferred: true, code: INSTALLER_READDED_CODE, droplet: node, ...(sourceOf.has(node) ? { file: sourceOf.get(node)! } : {}),
      message: `${node}: ${INSTALLER_READDED}` });
  }
  if (!inst.view) {
    out.push({ level: "warning", code: "cloudflare-installer-held", message: `installer inventory unavailable: ${inst.hold ?? "not read"}; every installer grant is held` });
  }
  for (const node of [...inst.view?.unmapped ?? []].sort()) {
    out.push({ level: "warning", code: "cloudflare-installer-held", droplet: node, message: `${node}: an installer grant record names a node with no SSH hostname under the account's zones; pending manual cleanup` });
  }
  return out;
}

/**
 * The trusted row a protected write is checked against (checkInstallerWrite), rebuilt from a fresh read: the
 * node's record, every Access app and the account's reusable policies, classified exactly as the plan was.
 * Undefined for a node with no row; a revoked, unrecorded or held-record node gets its keep row (or none).
 */
export function createReadInstaller(
  state: Pick<StateBranch, "read"> | undefined,
  cf: Pick<CfClient, "listAccessApps" | "listAccessPolicies">,
  scope: { principalId: string | undefined; zoneNames: readonly string[]; droplets: readonly DesiredDroplet[] },
): ReadInstaller {
  return async (node) => {
    const record = state ? parseInstallerRecord(await state.read(installerFile(node)), node) : undefined;
    const apps = await cf.listAccessApps();
    const policies = await cf.listAccessPolicies();
    const view = installerView({ records: new Map(record ? [[node, record]] : []), apps, policies, principalId: scope.principalId,
      zoneNames: scope.zoneNames, droplets: scope.droplets.filter((d) => d.name === node) });
    // A revoked node authorizes only a people write that keeps the link absent (its keep row, never an attach).
    if (view.revoked.has(node)) return view.revokedKeep.get(node);
    // An unrecorded link authorizes only a people write that keeps it exactly as observed (its keep row, never an attach).
    if (view.unrecorded.has(node)) return unrecordedKeep(view.unrecorded.get(node));
    // A held record authorizes only a people write that keeps the link as observed (its keep row, never an attach).
    if (view.heldRecords.has(node)) return view.heldRecords.get(node)!.keep;
    return view.inventory.get(node);
  };
}

/** The deferred error of a node whose emergency revocation could not be recorded: only that node is held. */
export const REVOCATION_UNRECORDED = "emergency revocation of installer access not yet recorded in Monitoring state; recorded on the next run";
export const REVOCATION_UNRECORDED_CODE = DEFERRABLE_CODES.revocationUnrecorded;

/**
 * Marks each attachment the plan found gone as revoked, in one transaction, before any other write. The apps are
 * read again, completely, right before: only a record that is unchanged and whose attachment is still gone is marked.
 * Returns the nodes it could not record (every one of them when the read or the transaction fails); never throws.
 */
async function recordRevocations(cf: CfClient, state: StateBranch | undefined, seen: ReadonlyMap<string, InstallerRecord>): Promise<ReadonlySet<string>> {
  try {
    if (!state?.writable) throw new Error("no writable Monitoring state");
    const apps = await cf.listAccessApps();
    await state.transaction(async (tx) => {
      for (const r of seen.values()) if (attachmentGone(r, apps)) await putRevokedRecord(tx, r);
    });
    return new Set();
  } catch {
    return new Set(seen.keys());
  }
}

/**
 * Pure: the Worker's buildPlan/planWeb, with droplet files as input instead of tags +
 * web-config.json, plus allow.tunnel routes and service-token exceptions. Only objects carrying
 * the infra-sync marker are ever updated or deleted. Refuses to plan (one error, no ops) when the
 * account's zones differ from account.cloudflare.zones, because names flatten against the zones.
 */
export function planCloudflare(desired: DesiredState, observed: CloudflareObserved, mode: RunMode = "check"): ModulePlan {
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
  const staff = needsPosture(desired.account, dropletSites(desired)) ? staffDevices(desired, dropletSites(desired), observed.apps, observed.devices, mode) : undefined;
  const cfg = { ...cfgFrom(desired.account), ...(staff && "posture" in staff ? { staffDevices: staff.posture } : staff?.pages ? { keepPages: true as const } : {}), ...(desired.workerKeys ? { workerKeys: desired.workerKeys } : {}), ...installerCfg(observed.installer) };
  const plan = buildPlan(snap, cfg, adaptDroplets(desired));
  const built = toOps(plan, snap, desired);
  // Logins that wait for a key: planned as they will be, and shown as ops of their own.
  if (anyComing(desired.workerKeys)) {
    const later = { ...cfg, workerKeys: withComingKeys(desired.workerKeys) };
    built.ops.push(...waitingLogins(built.ops, toOps(buildPlan(snap, later, adaptDroplets(desired)), snap, desired).ops));
  }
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
  // The addresses people reach over WARP, before the logins on them change.
  const login = planLoginWarp(desired, observed, plan.web, { add: PHASE.loginWarp, remove: PHASE.loginWarpDelete },
    new Set(built.ops.flatMap((op) => (op.kind === "access-app" && isChange(op) && op.ids?.id ? [op.ids.id] : []))));
  // A login that goes up without a page, or loses it, waits for its address to be on WARP, or it would refuse our own devices.
  const added = new Set(login.ops.filter((op) => op.action === "create").map((op) => op.key));
  for (const op of built.ops) {
    const host = op.key.split("/")[0]!;
    if (op.kind !== "access-app" || !["create", "update"].includes(op.action) || !added.has(host) || !(op.after as { service_auth_401_redirect?: boolean }).service_auth_401_redirect) continue;
    op.ids = { ...op.ids, deps: JSON.stringify([...(op.ids?.deps ? (JSON.parse(op.ids.deps) as string[]) : []), `warp-include ${host}`]) };
  }
  const ops = [...built.ops, ...login.ops, ...waf.ops, ...warp.ops];
  const unchanged = built.unchanged + login.unchanged + waf.unchanged + warp.unchanged;
  const sourceOf = new Map(desired.droplets.map((d) => [d.name, d.source]));
  const diagnostics: Diagnostic[] = plan.diagnostics.map((d) => ({
    level: d.level,
    code: d.code,
    message: d.message,
    ...(d.deferred ? { deferred: true as const } : {}),
    ...(d.droplet ? { droplet: d.droplet } : {}),
    ...(d.droplet && sourceOf.has(d.droplet) ? { file: sourceOf.get(d.droplet)! } : {}),
  }));
  diagnostics.push(...waf.diagnostics);
  diagnostics.push(...warp.diagnostics);
  diagnostics.push(...login.diagnostics);
  if (staff && "problem" in staff) diagnostics.push({ ...staff.problem, file: "account.yaml", path: "cloudflare.login_zones" });
  diagnostics.push(...warpSessionReport(observed.apps));
  diagnostics.push(...hostnameTaken(desired, plan.taken));
  diagnostics.push(...installerDiagnostics(observed.installer, sourceOf));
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
  return redactResult(ctx, await applyOps(cloudflareClient(ctx), ops));
}

/** The kept errors are reported later as they are, and Cloudflare's may repeat a token. */
function redactResult(ctx: RunContext, result: ApplyResult): ApplyResult {
  return {
    ...result,
    failed: result.failed.map((f) => ({ ...f, error: ctx.secrets.redact(f.error) })),
    skipped: result.skipped.map((s) => ({ ...s, reason: ctx.secrets.redact(s.reason) })),
  };
}

export interface CloudflareProviderDeps {
  /** The run's results writer, Cloudflare's entry only (apply runs). */
  results?: Pick<RunResultsWriter, "publishCloudflare">;
  /** Installer grants (Monitoring state). Absent: no installer inventory, every installer change held, as before. */
  installer?: CloudflareInstallerDeps;
}

/**
 * The `cloudflare` provider. After an apply with no failed op it publishes the zones it observed (id
 * and name only) to the run's results for the monitoring Worker config; any new observe, plan or apply
 * withdraws them first, so a failed or later step never leaves an earlier answer behind.
 *
 * With installer deps, observe also reads the installer inventory (only when monitoring is on), and apply
 * first records the emergency revocations the plan found, then checks every protected write against a fresh
 * trusted row, and records each attachment it makes right after Cloudflare confirms it. A revocation it cannot
 * record holds only its node and is a deferred error (ApplyResult.diagnostics): the rest of the apply proceeds.
 */
export function createCloudflareProvider(ctx: RunContext, deps: CloudflareProviderDeps = {}): Provider<CloudflareObserved> {
  const { results, installer } = deps;
  let planned: DesiredState | undefined;
  return {
    module: "cloudflare",
    observe: (desired) => {
      results?.publishCloudflare(undefined);
      installer?.share?.begin();
      return observeCloudflare(ctx, { desired, ...(installer ? { installer } : {}) });
    },
    diff: (desired, observed) => {
      results?.publishCloudflare(undefined);
      planned = desired;
      const plan = planCloudflare(desired, observed, ctx.mode);
      // The monitoring plan of this round predicts a first install on a node whose grant this plan attaches (U1).
      installer?.share?.planAttach(plan.ops.flatMap((op) =>
        isChange(op) && op.ids?.["installerAttach"] !== undefined && op.droplet ? [op.droplet] : []));
      return plan;
    },
    apply: async (ops, observed) => {
      results?.publishCloudflare(undefined);
      const view = observed.installer?.view;
      let result: ApplyResult;
      if (!installer || !view || !planned) result = await applyCloudflare(ctx, ops, observed);
      else {
        const cf = cloudflareClient(ctx);
        // State that cannot be opened here is not contained like a failed record write: with no fresh record read there is
        // no trusted row for any node (the plan-time rows are never trusted for a protected write), so every protected
        // write is refused (a blocking failed op) and nothing attaches; the newly revoked nodes are deferred errors as
        // below. In production this cannot happen once observe opened the branch: the opener returns that same branch.
        const state = await installer.state().catch(() => undefined);
        // Q1: a revocation that cannot be recorded holds only its node. None of its installer link or record writes
        // is made (the plan treats it as revoked already, so none attaches); every other op, people and group
        // changes on its app included, applies. The next run finds the revocation again and records it.
        const unrecorded = view.newlyRevoked.size ? await recordRevocations(cf, state, view.newlyRevoked) : new Set<string>();
        const heldOp = (op: PlanOp) => !!op.droplet && unrecorded.has(op.droplet) && op.ids?.["installerAttach"] !== undefined;
        const read = createReadInstaller(state, cf, { principalId: principalOf(ctx), zoneNames: observed.zones.map((z) => z.name), droplets: planned.droplets });
        const record = state?.writable ? (auth: { node: string; appId: string; policyId: string; principalId: string }) =>
          unrecorded.has(auth.node) ? Promise.reject(new Error(REVOCATION_UNRECORDED)) : state.transaction((tx) => putAttachedRecord(tx, auth)) : undefined;
        result = redactResult(ctx, await applyOps(cf, ops.filter((op) => !heldOp(op)), read, { ...(record ? { record } : {}) }));
        result.skipped.push(...ops.filter(heldOp).map((op) => ({ op, reason: `held: ${REVOCATION_UNRECORDED}` })));
        if (unrecorded.size) {
          const sourceOf = new Map(planned.droplets.map((d) => [d.name, d.source]));
          result.diagnostics = [...unrecorded].sort().map((node): Diagnostic => ({ level: "error", deferred: true, code: REVOCATION_UNRECORDED_CODE,
            droplet: node, ...(sourceOf.has(node) ? { file: sourceOf.get(node)! } : {}), message: `${node}: ${REVOCATION_UNRECORDED}` }));
        }
      }
      if (!result.failed.length) results?.publishCloudflare(observed.zones);
      return result;
    },
  };
}
