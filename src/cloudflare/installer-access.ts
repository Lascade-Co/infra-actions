// Installer access is an independently owned attachment, never an inline rule. The production inventory
// comes from the installer grant records in Monitoring state (installer-inventory.ts); a matching name or
// shape is a quarantine signal, never provenance.
import { createHash } from "node:crypto";
import { NAME_PREFIX } from "../core/constants.js";
import type { PlanOp } from "../core/plan.js";
import { canonicalJson } from "../monitoring/canonical.js";
import { AGENT_GUARD_REASON } from "../monitoring/plan.js";
import { INSTALLER_TOKEN } from "../monitoring/resolve.js";
import { appDestinations, appDomains, isOwnedApp, lc, SSH_INSTALLER_POLICY, SSH_LIST_POLICY, sshTokenPolicyName, type AppBody } from "./bodies.js";
import type { Cfg } from "./plan.js";
import type { AccessApp, AccessPolicy } from "./types.js";

/** Trusted controller inventory, independent of the checkout and of the list of Access apps.
 * `attached` is affirmative ownership of this particular app/policy association, not a guess
 * from its name or token. `policy` is the expanded pre-provisioned account policy. */
export interface InstallerAuthority {
  node: string;
  host: string;
  appId: string;
  policyId: string;
  principalId: string;
  attached: boolean;
  approved: boolean;
  revoked: boolean;
  frozen: boolean;
  policy: AccessPolicy;
  /** A keep row (a held record's, a revoked node's or an unrecorded link's): people and group writes may proceed with
   * the link exactly as observed (kept, or kept absent). It never authorizes an attachment, a detach or an adoption. */
  held?: true;
}
/**
 * The keep row of an unrecorded link that is verifiably the installer policy alone on the node's one app (its gate
 * row): people and group writes on that app proceed with the link kept exactly as observed. It never authorizes an
 * attach, a detach or an adoption (held), and no record is ever written from it. Undefined otherwise: the plan then
 * quarantines the app.
 */
export const unrecordedKeep = (gate: InstallerAuthority | undefined): InstallerAuthority | undefined => gate && { ...gate, held: true };

/** Must read current approval, ownership, emergency state and account policy, not a cached row. */
export type ReadInstaller = (node: string) => Promise<InstallerAuthority | undefined>;
export interface InstallerBinding {
  /** Absent for guarded local-only edits, e.g. a frozen addition. */
  policyId?: string;
  attached: boolean;
  snapshot: string;
}

// Don't discard conditions which this version of the reconciler doesn't know how to express.
const only = (x: unknown, keys: string[]) => !!x && typeof x === "object" && !Array.isArray(x) && Object.keys(x).every((k) => keys.includes(k));
const empty = (v: unknown) => v === undefined || (Array.isArray(v) && v.length === 0);
const unset = (v: unknown) => v === undefined || v === null || v === "" ||
  (Array.isArray(v) && v.length === 0) || (typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0);
/** Fields of an Access policy as Cloudflare's public OpenAPI schema (and cloudflare SDK 5.2.0)
 * returns it inside an app's `policies[]` and from the account policy endpoints. Unknown keys stay
 * suspect. Read-only metadata never changes who matches; every other field is accepted only at a
 * value with no effect, because it can carry a condition (approval, isolation, justification,
 * MFA, session lifetime, connection rules, cross-account identity resolution). */
const POLICY_CORE = ["id", "name", "decision", "include", "require", "exclude", "precedence", "reusable"];
const POLICY_METADATA = ["created_at", "updated_at", "account_id", "app_count"];
const POLICY_NOOP: Record<string, (v: unknown) => boolean> = {
  approval_required: (v) => v === undefined || v === false,
  isolation_required: (v) => v === undefined || v === false,
  purpose_justification_required: (v) => v === undefined || v === false,
  approval_groups: unset,
  purpose_justification_prompt: unset,
  session_duration: unset,
  mfa_config: unset,
  connection_rules: unset,
  policy_resolution_account_id: unset,
};
/** Cloudflare repeats an object's id as `uid`. Any other value is not that field and stays in review. */
const sameUid = (x: object) => !Object.hasOwn(x, "uid") || (x as { uid?: unknown }).uid === (x as { id?: unknown }).id;
const plainPolicy = (p: AccessPolicy) => !!p && typeof p === "object" && !Array.isArray(p) && sameUid(p) && Object.entries(p).every(([k, v]) =>
  k === "uid" || POLICY_CORE.includes(k) || POLICY_METADATA.includes(k) || (Object.hasOwn(POLICY_NOOP, k) && POLICY_NOOP[k]!(v)));
const simple = (p: AccessPolicy) => plainPolicy(p)
  && empty(p.require) && empty(p.exclude) && Array.isArray(p.include) && p.include.length > 0;
function value(rule: unknown, key: string, field: string): string | undefined {
  if (!only(rule, [key])) return;
  const body = (rule as Record<string, unknown>)[key];
  if (!only(body, [field])) return;
  const v = (body as Record<string, unknown>)[field];
  return typeof v === "string" && v ? v : undefined;
}
const token = (r: unknown) => value(r, "service_token", "token_id");
/** The service token id a rule names, when the rule is exactly one service_token rule. */
export const ruleToken = token;
/** An account policy that admits exactly the installer principal and nothing else: reusable Service Auth with one
 * service_token rule, no condition this reconciler cannot express. Its id is checked separately. */
export const installerPolicyShape = (p: AccessPolicy, principalId: string) => !!p && typeof p === "object" && simple(p) &&
  p.reusable === true && !!p.id && p.decision === "non_identity" && p.include.length === 1 && token(p.include[0]) === principalId;
const exact = (p: AccessPolicy, auth: InstallerAuthority) => installerPolicyShape(p, auth.principalId) && p.id === auth.policyId;
const ci = new Set([sshTokenPolicyName(), sshTokenPolicyName("prod"), sshTokenPolicyName("staging"), sshTokenPolicyName("internal")]);
const knownLocal = (p: AccessPolicy) => simple(p) && (p.reusable === undefined || p.reusable === false) && !!p.id && (
  (p.name === SSH_LIST_POLICY && p.decision === "allow" && p.include.every((r) => value(r, "email", "email") || value(r, "email_domain", "domain"))) ||
  (ci.has(p.name) && p.decision === "non_identity" && p.include.every(token))
);

// A separately managed, expanded human Allow is not evidence of an installer. Don't let it
// suppress a normal SSH revocation. Missing/partial links and service-token rules stay suspect.
const humanLink = (p: AccessPolicy) => p.reusable === true && !!p.id && p.decision === "allow" &&
  Array.isArray(p.include) && p.include.length > 0 && [p.include, p.require ?? [], p.exclude ?? []].every((rules) =>
    Array.isArray(rules) && rules.every((r) => r && !("service_token" in r) && !("any_valid_service_token" in r)));
/** The historical installer name is positive evidence on its own. */
export const namedInstaller = (app: AccessApp) => (app.policies ?? []).some((p) => p.name === SSH_INSTALLER_POLICY);
/** Shapes an installer attachment could take. Not evidence by itself: legacy ssh- apps may carry
 * reusable non-human links or Service Auth policies not named ci-deploy, which the pre-branch
 * reconciler simply replaced. */
const installerShaped = (app: AccessApp) => (app.policies ?? []).some((p) => (p.reusable && !humanLink(p)) || !p.decision ||
  (p.decision === "non_identity" && (!ci.has(p.name) || !simple(p) || !p.include.every(token))));
/** Quarantine signal. `evidence` is positive installer evidence for the node or host: monitoring
 * intent, trusted inventory or a cleanup tombstone. Without it only the historical installer name
 * counts, so a node that never opted in plans exactly as before (no change without opt-in). */
export const suspectInstaller = (app: AccessApp, evidence: boolean) => namedInstaller(app) || (evidence && installerShaped(app));
/** While the installer inventory is unread: an app whose links could be the installer grant. That is an unexpanded
 * link, a reusable one listing the installer principal, or the historical installer name. An expanded link for
 * another principal is known not to be it. */
export const couldBeInstaller = (app: AccessApp, principal: string | undefined) => namedInstaller(app) ||
  (app.policies ?? []).some((p) => !p || !p.decision || (p.reusable === true && !!principal && (p.include ?? []).some((r) => lc(token(r)) === principal)));
/** A link the plan did not see: reusable or unexpanded, not a positively identified human Allow. */
const unseenLink = (app: AccessApp, seen: ReadonlySet<string>) => (app.policies ?? []).some((p) =>
  (p.reusable || !p.decision) && !humanLink(p) && !(p.id && seen.has(p.id)));

/** The installer may be held while a known human gate is still in force. Require one whole-host
 * app and positive evidence for every rule. Opaque links, path overrides and unknown decisions
 * cannot establish protection. This is not authority to change the gate. */
export function provenSshGate(host: string, apps: readonly AccessApp[], expected?: InstallerAuthority): boolean {
  const matches = apps.filter((a) => appDomains(a).includes(host));
  const app = matches[0];
  if (matches.length !== 1 || !app?.id || !isOwnedApp(app) || (expected && app.id !== expected.appId) ||
    appDestinations(app).join() !== host || app.destinations?.some((d) => !d.uri || (d.hostname && lc(d.hostname) !== host))) return false;
  const policies = app.policies;
  if (!Array.isArray(policies) || !policies.length || new Set(policies.map((p) => p.id)).size !== policies.length) return false;
  return policies.every((p) => knownLocal(p) || (expected?.attached === true && exact(p, expected)) ||
    (humanLink(p) && p.include.every((r) => value(r, "email", "email") || value(r, "email_domain", "domain"))));
}

/** Fields of a self-hosted Access app as Cloudflare's public OpenAPI schema (and cloudflare SDK
 * 5.2.0) returns it. A PUT replaces the app, so a tolerated field is dropped by the write: it is
 * accepted only at the value an absent field already means (absent, false, empty), which cannot
 * widen access, relax a credential path or redirect a denied user. Read-only metadata never
 * changes who matches. Every other documented or unknown key keeps the app in review. */
const APP_CORE = ["id", "name", "type", "domain", "self_hosted_domains", "destinations", "policies", "app_launcher_visible",
  "session_duration", "allow_authenticate_via_warp"];
const APP_METADATA = ["aud", "created_at", "updated_at"];
const off = (v: unknown) => v === undefined || v === false;
const APP_NOOP: Record<string, (v: unknown) => boolean> = {
  allow_iframe: off,
  auto_redirect_to_identity: off,
  // Cloudflare's default is true, so that is what a PUT without the field leaves.
  eager_redirect_cookie_setting: (v) => v === undefined || v === true,
  enable_binding_cookie: off,
  http_only_cookie_attribute: (v) => v === undefined || typeof v === "boolean",
  options_preflight_bypass: off,
  path_cookie_attribute: off,
  service_auth_401_redirect: off,
  skip_interstitial: off,
  allowed_idps: unset,
  cors_headers: unset,
  custom_deny_message: unset,
  custom_deny_url: unset,
  custom_non_identity_deny_url: unset,
  custom_pages: unset,
  logo_url: unset,
  read_service_tokens_from_header: unset,
  same_site_cookie_attribute: unset,
  scim_config: unset,
  tags: unset,
};
const plainApp = (app: AccessApp) => !!app && typeof app === "object" && !Array.isArray(app) && sameUid(app) && Object.entries(app).every(([k, v]) =>
  k === "uid" || APP_CORE.includes(k) || APP_METADATA.includes(k) || (Object.hasOwn(APP_NOOP, k) && APP_NOOP[k]!(v)));

/** A held row whose link is absent pins only that absence: the app's shape and no link to the recorded policy ID. Its
 * account policy may be gone (deleted after an emergency revocation): no installer state ever blocks a human access
 * change. Such a row never authorizes an attach (checkInstallerWrite refuses one under any held row). */
const keptAbsent = (auth: InstallerAuthority) => auth.held === true && auth.attached === false;
function verified(auth: InstallerAuthority, node: string, host: string, app: AccessApp): boolean {
  if (auth.node !== node || auth.host !== host || !app.id || auth.appId !== app.id || !auth.principalId || !auth.policyId ||
    auth.policyId === auth.principalId || auth.approved !== true || auth.revoked !== false || typeof auth.frozen !== "boolean" ||
    typeof auth.attached !== "boolean" || (!keptAbsent(auth) && (!auth.policy || !exact(auth.policy, auth)))) return false;
  // PUT replaces the app. Don't drop an IdP restriction or loosen session settings merely to
  // attach a policy. Unknown provider fields require review, not normalization.
  if (!plainApp(app) ||
    !isOwnedApp(app) || app.name !== `${NAME_PREFIX} ${host}` || app.domain !== host || appDestinations(app).join() !== host ||
    app.app_launcher_visible !== false || app.session_duration !== "24h" || app.allow_authenticate_via_warp !== true ||
    app.destinations?.some((d) => !only(d, ["type", "uri"]) || d.uri !== host || (d.type && d.type !== "public"))) return false;
  const ps = app.policies ?? [];
  if (!ps.length || new Set(ps.map((p) => p.id)).size !== ps.length || ps.some((p, i) => p.precedence !== i + 1)) return false;
  // Exactly the two familiar local policies (CI optional) and the pinned attachment last, if owned.
  const local = auth.attached ? ps.slice(0, -1) : ps;
  return (!auth.attached || exact(ps.at(-1)!, auth)) && local.length >= 1 && local.length <= 2 &&
    local.at(-1)!.name === SSH_LIST_POLICY && (local.length === 1 || ci.has(local[0]!.name)) &&
    local.every((p) => p.id !== auth.policyId && knownLocal(p));
}

/** The plan's own check of a trusted row against the node's one owned SSH app (installerDecision quarantines an app that
 * fails it). The monitoring inventory holds such a node too, so the two never disagree on it. */
export const verifiedInstallerApp = (auth: InstallerAuthority, node: string, host: string, app: AccessApp): boolean => verified(auth, node, host, app);

/**
 * The PUT body that removes exactly this recorded attachment from the node's SSH app, for apply's own removal
 * (monitoring cleanup). `auth` is the attached row; the app must be in exactly the shape a recorded attachment
 * leaves (verified): its one or two familiar local policies, then the link last. The body keeps every local policy
 * as it is and drops only the link, so no other access changes. Undefined when the app is in any other shape.
 */
export function detachedAppBody(auth: InstallerAuthority, node: string, host: string, app: AccessApp): AppBody | undefined {
  if (!auth.attached || !verified(auth, node, host, app)) return undefined;
  const local = (app.policies ?? []).slice(0, -1);
  return {
    name: app.name!, type: "self_hosted", domain: app.domain!, app_launcher_visible: false, session_duration: "24h",
    allow_authenticate_via_warp: true,
    policies: local.map((p, i) => ({ id: p.id, name: p.name, decision: p.decision, include: p.include,
      ...(p.exclude?.length ? { exclude: p.exclude } : {}), ...(p.require?.length ? { require: p.require } : {}), precedence: i + 1 })),
  };
}

const digest = (x: unknown) => createHash("sha256").update(canonicalJson(JSON.parse(JSON.stringify(x)))).digest("hex");
const binding = (auth: InstallerAuthority, app: AccessApp, includeLink = true): InstallerBinding => ({
  attached: auth.attached, ...(includeLink ? { policyId: auth.policyId } : {}), snapshot: digest({ auth, app }),
});

interface InstallerDecision {
  /** Quarantine this entire SSH chain; never issue even a people-only replacement. */
  block?: string;
  note?: string;
  binding?: InstallerBinding;
}
/** `intent`: the node opted into monitoring (even without an agent), positive installer evidence. */
export function installerDecision(cfg: Cfg, node: string, host: string, frozen: boolean, want: boolean, explicit: string[], apps: AccessApp[], intent = want): InstallerDecision {
  const auth = cfg.installerInventory?.get(node);
  const evidence = want || intent || !!auth || !!cfg.installerRevoked?.has(node);
  const protectedApp = apps.some((a) => suspectInstaller(a, evidence));
  const id = lc(cfg.serviceTokens[INSTALLER_TOKEN]);
  const add = `SSH: add ${INSTALLER_TOKEN} (needed by monitoring)`;
  const manual = (why: string) => ({ block: `${INSTALLER_TOKEN} held: ${why}; pending manual cleanup` });
  if (cfg.installerRevoked?.has(node) || auth?.revoked) {
    // Never re-added, and never a reason to block people and group changes: they proceed with the link kept absent.
    const keep = cfg.installerRevokedKeep?.get(node);
    if (keep?.held && apps.length === 1 && keep.frozen === frozen && keep.principalId === id && verified(keep, node, host, apps[0]!)) {
      // A person put the revoked grant back by hand: contained to the node. The link is left exactly as it is (never used,
      // adopted, recorded or removed), the node stays revoked, and people and group changes on the app proceed.
      if (keep.attached) {
        return { binding: binding(keep, apps[0]!, true),
          note: `${INSTALLER_TOKEN} held: emergency revocation, but its grant was re-added by hand; the link is left as it is and never used, the node stays revoked (pending manual cleanup); people and group changes proceed` };
      }
      return { binding: binding(keep, apps[0]!, false),
        note: `${INSTALLER_TOKEN} held: emergency revocation; access is not recreated (pending manual cleanup); people and group changes proceed` };
    }
    return manual("emergency revocation; access is not recreated");
  }
  // Never adopted by shape: a person removes it, then a later apply attaches and records it. Meanwhile it never blocks
  // people and group changes on the app: when the link is verifiably the installer policy alone, they proceed with the
  // link left exactly as it is (never adopted, removed or recorded). Only an app whose shape proves less is quarantined.
  if (cfg.installerUnrecorded?.has(node)) {
    const unrecorded = "attached without its record in Monitoring state; remove it in Cloudflare Access so apply can attach and record it";
    const keep = unrecordedKeep(cfg.installerUnrecorded.get(node));
    if (keep && apps.length === 1 && keep.frozen === frozen && keep.principalId === id && verified(keep, node, host, apps[0]!)) {
      return { binding: binding(keep, apps[0]!, true),
        note: `${INSTALLER_TOKEN} held: ${unrecorded}; its link is kept as it is (pending manual cleanup); people and group changes proceed` };
    }
    return manual(unrecorded);
  }
  const heldRecord = cfg.installerHeldRecords?.get(node);
  if (heldRecord) {
    // A held record (a removal detaching, or a record that does not match) never blocks people and group changes on the
    // app: they proceed as for a node without monitoring, with the installer link left exactly as it is (kept, or kept
    // absent). Only when the app's shape proves neither is the chain quarantined.
    const keep = heldRecord.keep;
    if (keep?.held && apps.length === 1 && keep.frozen === frozen && keep.principalId === id && verified(keep, node, host, apps[0]!)) {
      return { binding: binding(keep, apps[0]!, keep.attached),
        note: `${INSTALLER_TOKEN} held: ${heldRecord.reason}; its link is kept as it is (pending manual cleanup); people and group changes proceed` };
    }
    return manual(heldRecord.reason);
  }
  if (!want && !protectedApp && !auth) return {};
  if (!id) return protectedApp || auth ? manual("principal not in account.yaml cloudflare.service_tokens")
    : { note: `${add}: held: not in account.yaml cloudflare.service_tokens` };
  if (auth && id !== auth.principalId) return manual("principal rotation");
  if (protectedApp && !auth) return manual("ambiguous installer attachment without trusted inventory");
  if (auth && (auth.frozen !== frozen || apps.length !== 1 || !verified(auth, node, host, apps[0]!))) {
    return manual("ambiguous app, attachment ownership or account policy");
  }
  const independent = explicit.includes(id);
  const alsoListed = apps.some((a) => a.policies?.some((p) => !p.reusable && p.include?.some((r) => lc(token(r)) === id)));
  if (auth?.attached && (independent || alsoListed)) return manual("independent grant overlaps the attachment");
  // The switch (and the run's other inputs) gates only a NEW attachment (and, in 5d, a detach). A verified,
  // recorded attachment is kept as it is whatever they say, and people and group changes on its app, additions and
  // revocations alike, proceed exactly as for a node without monitoring: the switch never blocks a human revocation.
  if (auth?.attached) {
    return { binding: binding(auth, apps[0]!), ...(!want ? { note: `SSH: keep ${INSTALLER_TOKEN}; pending manual cleanup after teardown` } : {}) };
  }
  const open = cfg.installerRollout === "approved" && !cfg.installerHold && cfg.account.oneuptime?.mode === "apply";
  if (independent || !want) {
    // Nothing to attach: bind the observed absence so a people write keeps it absent.
    return auth ? { binding: binding(auth, apps[0]!, false) } : {};
  }
  if (!open || !auth) {
    if (protectedApp) return manual("rollout or inventory approval unavailable");
    const why = cfg.account.oneuptime?.mode !== "apply" ? "held: oneuptime.mode observe or unconfigured"
      : cfg.installerHold ? `held: ${cfg.installerHold}`
      : cfg.installerRollout === "approved" ? "held: trusted per-node inventory required" : AGENT_GUARD_REASON;
    // A local people edit still replaces the entire app. Bind the observed absence of a link
    // even when the rollout itself is held, so a late attachment cannot be overwritten.
    return { note: `${add}: ${why}`, ...(auth ? { binding: binding(auth, apps[0]!, false) } : {}) };
  }
  if (frozen) return { note: `${add}: held: frozen droplet`, binding: binding(auth, apps[0]!, false) };
  return { binding: binding(auth, apps[0]!), note: add };
}

/** Only the link crosses the write boundary. Never copy expanded account policy fields into a PUT. */
export function sshReplacement(body: AppBody, pin?: InstallerBinding) {
  if (!pin) {
    const policies = body.policies.map((p, i) => p.reusable ? { id: p.id, precedence: p.precedence ?? i + 1 } : p);
    return { body: { ...body, policies }, ids: {} as Record<string, string> };
  }
  const linked = pin.policyId ? { ...body, policies: [...body.policies, { id: pin.policyId, precedence: body.policies.length + 1 }] } : body;
  // installerAttach: this write adds the link, so apply records the grant right after it (never a keep).
  const ids: Record<string, string> = { installerProof: digest([pin.snapshot, linked]) };
  if (pin.policyId && !pin.attached) ids["installerAttach"] = pin.policyId;
  return { body: linked, ids };
}

/** Without a reader every protected PUT is refused. Re-read both authorities immediately before writing:
 * the trusted row and the complete app, not the lossy plan view. Returns the row a protected write was
 * checked against (undefined for a legacy write). */
export async function checkInstallerWrite(op: PlanOp, read: ReadInstaller | undefined, list: () => Promise<AccessApp[]>): Promise<InstallerAuthority | undefined> {
  const proof = op.ids?.installerProof;
  const refused = () => new Error("monitoring installer write held: missing authorization or changed Access app; replan");
  try {
    if (!proof) {
      // Legacy SSH writes have no installer inventory. A link may have appeared since the
      // plan; check the live app and siblings before every replacement or deletion anyway.
      const after = (op.after as { policies?: AccessPolicy[] } | null)?.policies ?? [];
      if (after.some((p) => p.name === SSH_INSTALLER_POLICY || p.reusable)) throw refused();
      const links = after.filter((p) => !p.decision);
      if (op.action === "create") {
        if (links.length) throw refused();
        return;
      }
      const apps = await list();
      const current = apps.filter((a) => a.id === op.ids?.id);
      if (current.length !== 1 || !isOwnedApp(current[0]!)) throw refused();
      const app = current[0]!;
      // The app ID can survive a move. Compare the complete normalized destination set, including
      // paths, before trusting the current domains. This runs both at teardown preflight and again
      // immediately before DELETE, as well as for PUT (including the frozen exception).
      const before = (op.before as { destinations?: unknown } | null)?.destinations;
      const live = appDestinations(app).sort();
      if (!Array.isArray(before) || !before.length || before.length !== live.length ||
        [...before].sort().some((d, i) => typeof d !== "string" || !d || d !== live[i]) ||
        app.destinations?.some((d) => !d.uri || (d.hostname && lc(d.hostname) !== lc(d.uri).split("/")[0]))) throw refused();
      const hosts = new Set(before.map((d: string) => d.split("/")[0]!));
      // Installers attach only as reusable links. Refuse the historical name, or a link that
      // appeared since the plan. A link the plan already saw can only be on a node without
      // installer evidence (evidence quarantines it), so it is replaced exactly as before.
      const planned = (op.before as { policies?: Array<{ reusable_policy?: unknown }> } | null)?.policies ?? [];
      const seen = new Set(planned.map((p) => p.reusable_policy).filter((id): id is string => typeof id === "string" && !!id));
      if (apps.some((a) => (a === app || appDomains(a).some((d) => hosts.has(d))) &&
        (namedInstaller(a) || unseenLink(a, a === app ? seen : new Set())))) throw refused();
      // The frozen exception may retain a link the plan saw, never introduce a new one.
      if (links.some((link) => !op.appliesWhenFrozen || !only(link, ["id", "precedence"]) ||
        !app.policies?.some((p, i) => (humanLink(p) || (!!p.id && seen.has(p.id))) && p.id === link.id && (p.precedence ?? i + 1) === link.precedence))) throw refused();
      return;
    }
    if (!read || !op.droplet || op.action !== "update") throw refused();
    const auth = await read(op.droplet);
    if (!auth || (auth.frozen && !op.appliesWhenFrozen)) throw refused();
    const matches = (await list()).filter((a) => a.id === op.ids?.id || appDomains(a).includes(op.key));
    const app = matches[0];
    if (matches.length !== 1 || !app || app.id !== op.ids?.id || !verified(auth, op.droplet, op.key, app)
      || digest([binding(auth, app).snapshot, op.after]) !== proof) throw refused();
    // An attaching write must attach exactly the row's policy to an app it does not already carry.
    if (op.ids?.installerAttach !== undefined && (auth.held || auth.attached || op.ids.installerAttach !== auth.policyId)) throw refused();
    return auth;
  } catch {
    throw refused(); // no inventory or API error payloads
  }
}
