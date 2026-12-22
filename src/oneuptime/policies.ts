// Legacy monitors and Critical share one policy per owner set (decisions 27, 30).
// Opted-in services also need non-repeating Major and Minor policies, with distinct
// ownership markers. Only owned policies, rules and rule users are reconciled;
// unused policies are reported, never deleted. Wire shapes live in ./api-people.ts.

import { DNS_COMMENT_MARKER } from "../core/constants.js";
import type { DesiredState } from "../core/desired.js";
import type { Diagnostic } from "../core/diagnostics.js";
import type { ApiClient } from "../core/http.js";
import type { ApplyResult, Json, ModulePlan, OpFailure, PlanOp, ResourceKind, RunContext } from "../core/plan.js";
import {
  createdId,
  listRows,
  ONCALL_POLICY_SELECT,
  PEOPLE_PATHS,
  peopleClient,
  policyData,
  type PolicyRow,
  readPolicy,
  readRule,
  readRuleUser,
  RULE_SELECT,
  RULE_USER_SELECT,
  ruleData,
  type RuleRow,
  type RuleUserRow,
  ruleUserData,
} from "./api-people.js";
import { adminEmails, isMonitored, type MembersObserved, userIdsByEmail } from "./members.js";
import type { EffectiveNode } from "../monitoring/resolve.js";
import type { Severity } from "../monitoring/types.js";
import type { NamedSeverity } from "./api.js";
import { monitoringLookup, policyKeys, type OneUptimeRefs } from "./refs.js";

const MODULE = "oneuptime" as const;
/** Plan op kind of a policy (key: the owner set id, plus a suffix for Major/Minor). */
export const POLICY_KIND = "on-call-policy" satisfies ResourceKind;

/**
 * Each rule's escalateAfterInMinutes: OneUptime waits this long after running a rule before it
 * runs the next one, and after the last rule before it repeats the chain. So rule 1 hands over to
 * admins after 15 minutes, and the chain repeats 15 minutes after its last rule ran.
 */
export const ESCALATE_AFTER_MINUTES = 15;
/** Passes after the first one (repeatPolicyIfNoOneAcknowledgesNoOfTimes). */
export const REPEAT_TIMES = 3;
export const RULE_NAMES = { owners: "Owners", admins: "Admins" } as const;

export function monitoringPolicySet(node: EffectiveNode): Record<Severity, string> {
  return policyKeys(node.ownerSetId);
}

const escalationMinutes = (severity: Severity) => severity === "major" ? 30 : ESCALATE_AFTER_MINUTES;
export const policyName = (key: string): string => `infra-sync: owners ${key}`;

export function policyDescription(setId: string, owners: readonly string[], withAdmins: boolean, severity: Severity = "critical"): string {
  const marker = severity === "critical" ? DNS_COMMENT_MARKER : `${DNS_COMMENT_MARKER}:${severity}`;
  const then = withAdmins ? `; then admins after ${escalationMinutes(severity)} min` : "";
  return `${marker} ${setId} pages ${owners.join(", ")}${then} (edits made here are overwritten)`;
}

// ---------- ownership ----------

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The marker as the description's first word ("managed-by:infra-sync2" is not ours), as monitors. */
const OWNED_RE = new RegExp(`^${escapeRe(DNS_COMMENT_MARKER)}(?::(major|minor))?(?:\\s+(\\S+))?(?:\\s|$)`);
const SET_ID_RE = /^[0-9a-f]{12}$/;
const NAME_RE = /^infra-sync: owners ([0-9a-f]{12})$/;

/**
 * undefined for a foreign policy, "" for a missing id, otherwise its managed key.
 * Only the original marker can fall back to the legacy name.
 */
export function ownedSetId(description: string | undefined, name: string): string | undefined {
  const m = OWNED_RE.exec(description ?? "");
  if (!m) return undefined;
  const [, variant, id] = m;
  if (id && SET_ID_RE.test(id)) return variant === "major" || variant === "minor" ? policyKeys(id)[variant] : id;
  return variant ? "" : NAME_RE.exec(name)?.[1] ?? "";
}

// ---------- observe ----------

export interface OwnedPolicy extends PolicyRow {
  /** Managed key (legacy set id or a severity variant); "" when none. */
  setId: string;
  rules: RuleRow[];
  ruleUsers: RuleUserRow[];
}

export interface PoliciesObserved {
  owned: OwnedPolicy[];
  /** Policies the tool does not own (never touched). */
  foreignCount: number;
}

/** Read-only: the project's on-call policies, and the escalation rules and rule users of the owned ones. */
export async function observePolicies(ctx: RunContext, client?: ApiClient): Promise<PoliciesObserved> {
  if (!ctx.account.oneuptime) return { owned: [], foreignCount: 0 };
  const c = client ?? peopleClient(ctx);
  const policies = await listRows(c, PEOPLE_PATHS.policyList, ONCALL_POLICY_SELECT);
  const rules = await listRows(c, PEOPLE_PATHS.ruleList, RULE_SELECT);
  const users = await listRows(c, PEOPLE_PATHS.ruleUserList, RULE_USER_SELECT);
  return readPolicies(policies, rules, users);
}

export function readPolicies(policies: Record<string, unknown>[], rules: Record<string, unknown>[], users: Record<string, unknown>[]): PoliciesObserved {
  const owned: OwnedPolicy[] = [];
  let foreignCount = 0;
  const ruleRows = rules.map(readRule).filter((r): r is RuleRow => !!r);
  const userRows = users.map(readRuleUser).filter((r): r is RuleUserRow => !!r);
  for (const raw of policies) {
    const p = readPolicy(raw);
    const setId = p ? ownedSetId(p.description, p.name) : undefined;
    if (!p || setId === undefined) {
      foreignCount++;
      continue;
    }
    owned.push({
      ...p,
      setId,
      rules: ruleRows.filter((r) => r.policyId === p.id).sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id)),
      ruleUsers: userRows.filter((u) => u.policyId === p.id).sort((a, b) => a.id.localeCompare(b.id)),
    });
  }
  owned.sort((a, b) => a.id.localeCompare(b.id));
  return { owned, foreignCount };
}

// ---------- refs (for monitors) ----------

export interface MutableOneUptimeRefs extends OneUptimeRefs {
  /** Records a policy apply just created (applyPolicies calls it). */
  recordPolicy(key: string, policyId: string): void;
}

/** Legacy monitors keep the first owned policy (by id); coordinator routes reject duplicates. */
export function buildRefs(
  members: MembersObserved, policies: PoliciesObserved,
  severities: readonly NamedSeverity[] = [], alertSeverities: readonly NamedSeverity[] = [],
): MutableOneUptimeRefs {
  const users = userIdsByEmail(members);
  const bySet = new Map<string, string>();
  const ambiguous = new Set<string>();
  const recordPolicy = (key: string, id: string) => {
    if (bySet.has(key)) ambiguous.add(key);
    else bySet.set(key, id);
  };
  for (const p of policies.owned) if (p.setId) recordPolicy(p.setId, p.id);
  return {
    policyIdForSet: (setId) => bySet.get(setId),
    userIdForEmail: (email) => users.get(email.trim().toLowerCase()),
    monitoringIds: monitoringLookup(severities, (key) => ambiguous.has(key) ? undefined : bySet.get(key), alertSeverities),
    recordPolicy,
  };
}

// ---------- the comparable view ----------

export interface RuleView {
  order: number | null;
  name: string;
  escalateAfterInMinutes: number | null;
  /** Emails, sorted; a user who is no project member shows as "user <id>". */
  users: string[];
}

export interface PolicyView {
  name: string;
  description: string;
  repeat: boolean;
  repeatTimes: number | null;
  rules: RuleView[];
}

const userToken = (id: string): string => `user ${id}`;

export function policyView(p: OwnedPolicy, emailsByUserId: ReadonlyMap<string, string>): PolicyView {
  return {
    name: p.name,
    description: p.description,
    repeat: p.repeat,
    repeatTimes: p.repeatTimes,
    rules: p.rules.map((r) => ({
      order: r.order,
      name: r.name,
      escalateAfterInMinutes: r.escalateAfterInMinutes,
      users: [...new Set(p.ruleUsers.filter((u) => u.ruleId === r.id).map((u) => emailsByUserId.get(u.userId) ?? userToken(u.userId)))].sort(),
    })),
  };
}

/** Rules numbered 1..k, each order once: the only shape the tool repairs (OneUptime renumbers on create/delete). */
const cleanRules = (rules: readonly RuleRow[]): boolean => rules.every((r, i) => r.order === i + 1);

const viewJson = (v: PolicyView): Json => v as unknown as Json;

function changedFields(before: PolicyView, after: PolicyView): string[] {
  const out: string[] = [];
  for (const k of ["name", "description", "repeat", "repeatTimes"] as const) if (before[k] !== after[k]) out.push(k);
  const n = Math.max(before.rules.length, after.rules.length);
  for (let i = 0; i < n; i++) {
    const b = before.rules[i];
    const a = after.rules[i];
    if (!b) out.push(`rule ${i + 1} (missing)`);
    else if (!a) out.push(`rule ${i + 1} (not wanted)`);
    else if (JSON.stringify(b) !== JSON.stringify(a)) out.push(`rule ${i + 1}`);
  }
  return out;
}

// ---------- plan ----------

interface SetWant {
  setId: string;
  severity?: Severity;
  owners: string[];
  droplets: string[];
}

/** One policy per managed key, even when multiple roots share an audience. */
export function wantedSets(desired: DesiredState): Map<string, SetWant> {
  const out = new Map<string, SetWant>();
  for (const d of desired.droplets) {
    if (!isMonitored(d) || !d.ownerSetId) continue;
    const root = d.monitoring?.service === d.name ? d.monitoring : undefined;
    const setId = root?.ownerSetId ?? d.ownerSetId;
    const keys = policyKeys(setId);
    const levels: Severity[] = root ? ["critical", "major", "minor"] : ["critical"];
    for (const severity of levels) {
      const key = keys[severity];
      const s = out.get(key);
      if (s) s.droplets.push(d.name);
      else out.set(key, { setId, severity, owners: [...d.ownerEmails], droplets: [d.name] });
    }
  }
  return out;
}

/** The policy as the tool wants it, with the people who are no project member yet left out. */
export function wantedPolicy(set: SetWant, admins: readonly string[], users: ReadonlyMap<string, string>): { view: PolicyView; missing: string[] } {
  const severity = set.severity ?? "critical";
  const escalation = severity === "major" ? admins.filter((a) => !set.owners.includes(a)) : admins;
  const withAdmins = severity !== "minor" && escalation.some((a) => !set.owners.includes(a));
  const delay = escalationMinutes(severity);
  const missing = new Set<string>();
  const known = (emails: readonly string[]) =>
    [...emails].sort().filter((e) => {
      if (users.has(e)) return true;
      missing.add(e);
      return false;
    });
  const rules: RuleView[] = [{ order: 1, name: RULE_NAMES.owners, escalateAfterInMinutes: delay, users: known(set.owners) }];
  if (withAdmins) rules.push({ order: 2, name: RULE_NAMES.admins, escalateAfterInMinutes: delay, users: known(escalation) });
  return {
    view: {
      name: policyName(policyKeys(set.setId)[severity]),
      description: policyDescription(set.setId, set.owners, withAdmins, severity),
      repeat: severity === "critical",
      repeatTimes: severity === "critical" ? REPEAT_TIMES : 0,
      rules,
    },
    missing: [...missing].sort(),
  };
}

/** Ids apply needs: the policy, its rules by order, wanted users, and the rule-user rows by order and user. */
function idsFor(after: PolicyView, users: ReadonlyMap<string, string>, current?: OwnedPolicy): Record<string, string> {
  const ids: Record<string, string> = {};
  for (const r of after.rules) for (const e of r.users) ids[`user:${e}`] = users.get(e)!;
  if (!current) return ids;
  ids["policyId"] = current.id;
  for (const r of current.rules) {
    ids[`rule:${r.order}`] = r.id;
    for (const u of current.ruleUsers.filter((x) => x.ruleId === r.id)) {
      const k = `row:${r.order}:${u.userId}`;
      if (ids[k]) ids[`duplicate-row:${u.id}`] = u.id;
      else ids[k] = u.id;
    }
  }
  return ids;
}

/**
 * Pure: one policy per managed key (legacy/Critical, Major and Minor). Creates and updates
 * owned policies; reports owned policies no droplet needs, owned duplicates and owned policies
 * whose rules were renumbered by hand. Foreign policies never appear. Owners and admins who are
 * no project member yet are left out of the rules (warning); a later apply adds them. Nothing is
 * created or changed while some member's email can't be read (only reports).
 */
export function planPolicies(desired: DesiredState, observed: PoliciesObserved, members: MembersObserved): ModulePlan {
  const diagnostics: Diagnostic[] = [];
  if (!desired.account.oneuptime) return { module: MODULE, ops: [], unchanged: 0, diagnostics };
  const users = userIdsByEmail(members);
  const emailsByUserId = new Map([...users].map(([e, id]) => [id, e]));
  const admins = adminEmails(desired);
  const sets = wantedSets(desired);

  const bySet = new Map<string, OwnedPolicy[]>();
  for (const p of observed.owned) bySet.set(p.setId, [...(bySet.get(p.setId) ?? []), p]);

  const ops: PlanOp[] = [];
  const reports: PlanOp[] = [];
  let unchanged = 0;
  const report = (p: OwnedPolicy, reason: string) =>
    reports.push({
      provider: MODULE,
      module: MODULE,
      kind: POLICY_KIND,
      key: p.setId || p.name,
      action: "report",
      before: viewJson(policyView(p, emailsByUserId)),
      after: null,
      reason,
      ids: { policyId: p.id },
    });

  // A member whose email can't be read would look like a stranger on a rule and be removed from it.
  const blind = members.unreadable > 0;
  if (blind && sets.size) {
    diagnostics.push({
      level: "warning",
      code: "oneuptime-policies-blocked",
      message: `${members.unreadable} OneUptime team member row(s) have no readable email: no on-call policy is created or changed until every member can be read`,
    });
  }

  for (const setId of [...sets.keys()].sort()) {
    const set = sets.get(setId)!;
    const { view: after, missing } = wantedPolicy(set, admins, users);
    const found = bySet.get(setId) ?? [];
    const current = found.shift();
    if (blind) continue;
    for (const email of missing) {
      diagnostics.push({
        level: "warning",
        code: "oneuptime-policy-user-missing",
        message: `${email} is not in the OneUptime project yet: left out of on-call policy "${after.name}" (${set.droplets.join(", ")}) until they are invited; the next apply adds them`,
      });
    }
    const base = { provider: MODULE, module: MODULE, kind: POLICY_KIND, key: setId } as const;
    const droplets = set.droplets.join(", ");
    if (!current) {
      ops.push({ ...base, action: "create", before: null, after: viewJson(after), reason: `owner set of ${droplets} has no on-call policy`, ids: idsFor(after, users) });
      continue;
    }
    if (!cleanRules(current.rules)) {
      report(
        current,
        `its escalation rules were renumbered by hand (orders ${current.rules.map((r) => r.order ?? "none").join(", ")}); fix them to 1, 2 by hand or delete the policy (the next apply recreates it)`,
      );
      continue;
    }
    const before = policyView(current, emailsByUserId);
    const ids = idsFor(after, users, current);
    const diff = changedFields(before, after);
    if (Object.keys(ids).some((k) => k.startsWith("duplicate-row:"))) diff.push("duplicate rule users");
    if (!diff.length) {
      unchanged++;
      continue;
    }
    ops.push({ ...base, action: "update", before: viewJson(before), after: viewJson(after), reason: `${diff.join(", ")} differ from the owner set of ${droplets}`, ids });
  }

  for (const [setId, left] of bySet) {
    const wanted = sets.has(setId);
    for (const p of left) {
      report(
        p,
        !setId
          ? `owned (marker in its description) but carries no owner set id; delete it by hand once no monitor pages it`
          : wanted
            ? `another owned policy already pages this owner set; delete this duplicate by hand once no monitor pages it`
            : `no monitored droplet has this owner set any more; delete it by hand once no monitor pages it (the tool never deletes policies)`,
      );
    }
  }

  reports.sort((a, b) => a.key.localeCompare(b.key) || String(a.ids?.["policyId"]).localeCompare(String(b.ids?.["policyId"])));
  return { module: MODULE, ops: [...ops, ...reports], unchanged, diagnostics };
}

// ---------- apply ----------

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function viewOf(v: Json | null): PolicyView | undefined {
  const o = v as unknown as PolicyView | null;
  if (!o || typeof o !== "object" || typeof o.name !== "string" || !Array.isArray(o.rules)) return undefined;
  return o;
}

/** Brings one policy to `after`: fields, then rules 1..n (create, update), extra rules (delete, highest first), then rule users. */
async function reconcile(client: ApiClient, op: PlanOp): Promise<string> {
  const after = viewOf(op.after);
  if (!after) throw new Error("policy op has no usable `after`");
  const before = viewOf(op.before);
  const ids = op.ids ?? {};
  const userId = (email: string): string => {
    const id = ids[`user:${email}`];
    if (!id) throw new Error(`policy op is missing the user id of ${email}`);
    return id;
  };
  const fields = { name: after.name, description: after.description, repeatTimes: after.repeatTimes ?? REPEAT_TIMES };

  let policyId = ids["policyId"];
  if (!policyId) {
    policyId = createdId(await client.request("POST", PEOPLE_PATHS.policyCreate, { body: { data: policyData(fields) } }), "on-call policy create");
  } else if (!before || before.name !== after.name || before.description !== after.description || before.repeat !== after.repeat || before.repeatTimes !== after.repeatTimes) {
    await client.request("PUT", PEOPLE_PATHS.policyUpdate(policyId), { body: { data: policyData(fields) } });
  }

  // Extra rules first, highest order first (deleting renumbers the rules above it).
  const existingOrders = Object.keys(ids)
    .filter((k) => k.startsWith("rule:"))
    .map((k) => Number(k.slice(5)))
    .filter((n) => Number.isInteger(n))
    .sort((a, b) => b - a);
  for (const order of existingOrders) {
    if (order > after.rules.length) await client.request("DELETE", PEOPLE_PATHS.ruleDelete(ids[`rule:${order}`]!));
  }

  for (const want of after.rules) {
    const order = want.order ?? 0;
    const spec = { name: want.name, order, escalateAfterInMinutes: want.escalateAfterInMinutes ?? ESCALATE_AFTER_MINUTES };
    let ruleId = ids[`rule:${order}`];
    const was = before?.rules.find((r) => r.order === order);
    if (!ruleId) {
      ruleId = createdId(await client.request("POST", PEOPLE_PATHS.ruleCreate, { body: { data: ruleData(policyId, spec, true) } }), "escalation rule create");
    } else if (!was || was.name !== want.name || was.escalateAfterInMinutes !== want.escalateAfterInMinutes) {
      await client.request("PUT", PEOPLE_PATHS.ruleUpdate(ruleId), { body: { data: ruleData(policyId, spec, false) } });
    }

    // Users: add the missing, delete rows of people no longer wanted; leave the rest alone (each change notifies the user).
    const prefix = `row:${order}:`;
    const rows = new Map(
      Object.keys(ids)
        .filter((k) => k.startsWith(prefix))
        .map((k) => [k.slice(prefix.length), ids[k]!]),
    );
    const wanted = new Set(want.users.map(userId));
    for (const uid of [...wanted].sort()) {
      if (!rows.has(uid)) await client.request("POST", PEOPLE_PATHS.ruleUserCreate, { body: { data: ruleUserData(policyId, ruleId, uid) } });
    }
    for (const [uid, rowId] of [...rows].sort()) if (!wanted.has(uid)) await client.request("DELETE", PEOPLE_PATHS.ruleUserDelete(rowId));
  }
  for (const k of Object.keys(ids).sort()) if (k.startsWith("duplicate-row:")) await client.request("DELETE", PEOPLE_PATHS.ruleUserDelete(ids[k]!));
  return policyId;
}

/**
 * Creates and updates owned policies in plan order; never deletes a policy. Nothing is written in
 * `mode: observe`. Stops at the first failure (the policies after it are skipped). A created
 * policy is recorded in `refs`, so the monitors planned after it can page it.
 */
export async function applyPolicies(ctx: RunContext, ops: PlanOp[], opts: { refs?: MutableOneUptimeRefs; client?: ApiClient } = {}): Promise<ApplyResult> {
  const result: ApplyResult = { module: MODULE, applied: [], failed: [], skipped: [] };
  const mine = ops.filter((op) => op.module === MODULE && op.kind === POLICY_KIND);
  const cfg = ctx.account.oneuptime;
  let stopped: OpFailure | undefined;
  let client = opts.client;
  for (const op of mine) {
    if (op.action === "report") {
      result.skipped.push({ op, reason: "report only" });
      continue;
    }
    if (op.action === "delete") {
      result.skipped.push({ op, reason: "policies are never deleted by the tool" });
      continue;
    }
    if (!cfg) {
      result.skipped.push({ op, reason: "account.yaml has no oneuptime section" });
      continue;
    }
    if (cfg.mode !== "apply") {
      result.skipped.push({ op, reason: "oneuptime mode is observe: nothing is written" });
      continue;
    }
    if (stopped) {
      result.skipped.push({ op, reason: "an earlier policy change failed" });
      continue;
    }
    try {
      client ??= peopleClient(ctx);
      const id = await reconcile(client, op);
      if (op.action === "create") opts.refs?.recordPolicy(op.key, id);
      result.applied.push(op);
    } catch (e) {
      stopped = { op, error: ctx.secrets.redact(errText(e)) };
      result.failed.push(stopped);
    }
  }
  return result;
}
