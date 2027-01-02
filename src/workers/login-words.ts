// Pure: who an Access app lets in, in the words of the person who reads the plan.

import { lc } from "../cloudflare/bodies.js";
import type { AccessApp, AccessPolicy } from "../cloudflare/types.js";
import type { AccountConfig } from "../core/model.js";

type Rule = Record<string, unknown>;
const and = (xs: readonly string[]): string => (xs.length < 2 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

/** One rule of a policy, as a person would say it. */
function ruleWords(r: Rule, account: AccountConfig, bypass: boolean): string {
  const at = (key: string, field: string) => String((r[key] as Rule | undefined)?.[field] ?? "?");
  if ("everyone" in r) return bypass ? "everyone" : "anyone who signs in";
  if ("email" in r) return at("email", "email");
  if ("email_domain" in r) return `everyone at ${at("email_domain", "domain")}`;
  if ("ip" in r) return `addresses in ${at("ip", "ip")}`;
  if ("service_token" in r) {
    const id = lc(at("service_token", "token_id"));
    const name = Object.entries(account.cloudflare.service_tokens).find(([, x]) => lc(x) === id)?.[0];
    return name ? `the service token ${name}` : "a service token that account.yaml doesn't name";
  }
  if ("any_valid_service_token" in r) return "any service token of the account";
  if ("device_posture" in r) return "devices that pass a device check, such as being on our WARP";
  if ("login_method" in r) return "anyone who signs in with one identity provider";
  if ("group" in r) {
    const name = (r["group"] as Rule | undefined)?.["name"];
    return typeof name === "string" && name ? `the Access group ${name}` : "an Access group";
  }
  return `whoever matches "${Object.keys(r).join(", ").replace(/_/g, " ")}"`;
}

/** What the account's staff policy asks, as far as some app shows it. */
export const staffRules = (apps: readonly AccessApp[], account: AccountConfig): readonly object[] =>
  apps.flatMap((a) => a.policies ?? []).find((p) => lc(p.id) === lc(account.cloudflare.staff_policy_id) && p.include?.length)?.include ?? [];

/** What a file can say of a policy, and Cloudflare's own bookkeeping. */
const PLAIN = new Set(["id", "uid", "name", "decision", "include", "exclude", "require", "reusable", "precedence", "created_at", "updated_at", "app_count"]);
const LIMITS: Record<string, (v: unknown) => string> = {
  approval_required: () => "somebody has to approve each sign-in",
  approval_groups: () => "",
  purpose_justification_required: () => "people have to say why they sign in",
  purpose_justification_prompt: () => "",
  isolation_required: () => "it opens in an isolated browser",
  session_duration: (v) => `its own sign-in length (${String(v)})`,
  connection_rules: () => "its own connection rules",
  mfa_config: () => "its own rule for a second factor",
};

const isAccountStaff = (p: AccessPolicy, account: AccountConfig): boolean => lc(p.id) === lc(account.cloudflare.staff_policy_id);

const rulesOf = (rules: readonly object[], account: AccountConfig): string => and(rules.map((r) => ruleWords(r as Rule, account, false)));

/**
 * Each policy's restrictions beside its rules, by its name: a who-list has none of them. `after`: the policies that come.
 * The account's staff policy loses nothing while it stays linked; once it isn't, what it asks for beside its rules goes too.
 */
export function restrictions(policies: readonly AccessPolicy[] | undefined, account: AccountConfig, after: readonly { id?: string }[]): Array<[policy: string, limits: string[]]> {
  return (policies ?? []).flatMap((p): Array<[string, string[]]> => {
    const isStaffPolicy = isAccountStaff(p, account);
    if (isStaffPolicy && after.some((x) => lc(x.id) === lc(p.id))) return [];
    const set = Object.entries(p).filter(([k, v]) => !PLAIN.has(k) && v !== undefined && v !== null && v !== false && !["\"\"", "[]", "{}"].includes(JSON.stringify(v)));
    const limits = [
      // Of any other policy these two stop the take-over (unsayable).
      ...(isStaffPolicy && p.exclude?.length ? [`an exception (${rulesOf(p.exclude, account)})`] : []),
      ...(isStaffPolicy && p.require?.length ? [`a condition (${rulesOf(p.require, account)})`] : []),
      ...set.map(([k, v]) => (LIMITS[k] ? LIMITS[k](v) : `a setting this tool doesn't know (${k.replace(/_/g, " ")})`)).filter(Boolean),
    ];
    return limits.length ? [[p.name ?? "without a name", limits]] : [];
  });
}

/** Why a who-list can't stand for these policies, and what to do by hand: one keeps people out, or asks for more than it says. */
export function unsayable(policies: readonly AccessPolicy[] | undefined, account: AccountConfig): string | undefined {
  const unread = "couldn't be read, and may keep people out. Look at it in Cloudflare, and if all is well there, run this again";
  if (!policies) return `its policies ${unread}`;
  for (const p of policies) {
    if (isAccountStaff(p, account)) continue;
    if (!p.decision || !Array.isArray(p.include)) return `its policy "${p.name ?? p.id}" ${unread}`;
    const found = p.decision === "deny" ? `keeps out ${rulesOf(p.include ?? [], account) || "someone"}`
      : p.exclude?.length ? `has an exception (${rulesOf(p.exclude, account)})`
      : p.require?.length ? `has a condition (${rulesOf(p.require, account)})` : undefined;
    if (found) return `its policy "${p.name ?? p.id}" ${found}, which access can't say, so it would be lost. In Cloudflare, ${p.decision === "deny" ? "remove that policy by hand first" : "take that off the policy by hand first"}, if it isn't needed any more; if it is, list the people who may get in one by one or as a group there and in access`;
  }
  return undefined;
}

/**
 * The policy lets in just who `staff` does: the staff policy itself, its rules written out, or the one rule "email of the
 * company's domain".
 */
function isStaff(p: AccessPolicy, account: AccountConfig, staff: readonly object[]): boolean {
  if (isAccountStaff(p, account)) return true;
  if (p.decision !== "allow" || p.require?.length || p.exclude?.length || !p.include?.length) return false;
  const [only] = p.include as Array<{ email_domain?: { domain?: string } }>;
  return (p.include.length === 1 && lc(only!.email_domain?.domain) === lc(account.email_domain)) || (staff.length > 0 && JSON.stringify(p.include) === JSON.stringify(staff));
}

function policyWords(p: AccessPolicy, account: AccountConfig, staff: readonly object[]): string[] {
  if (p.decision === "deny") return [];
  if (isStaff(p, account, staff)) return ["staff"];
  const bypass = p.decision === "bypass";
  // Not read is not nobody.
  const unread = !Array.isArray(p.include) || !p.decision;
  const who = unread ? "people Cloudflare doesn't name here" : and(p.include.map((r) => ruleWords(r as Rule, account, bypass)));
  if (!who) return [];
  const limits = [...(bypass ? ["without a login"] : []), ...(p.require?.length ? ["with more conditions"] : []), ...(p.exclude?.length ? ["with exceptions"] : [])];
  return [who + (limits.length ? ` (${limits.join(", ")})` : "")];
}

/** Who the policies let in, each once. `staff` is said only for exactly those people. */
export const whoGetsIn = (policies: readonly unknown[] | undefined, account: AccountConfig, staff: readonly object[]): string[] =>
  policies ? [...new Set((policies as AccessPolicy[]).flatMap((p) => policyWords(p, account, staff)))] : ["people Cloudflare doesn't name here"];

/** The same one by one, to compare two logins: who comes in, who no longer does. */
export function eachWho(policies: readonly unknown[] | undefined, account: AccountConfig, staff: readonly object[]): string[] {
  return [...new Set((policies as AccessPolicy[] | undefined ?? []).flatMap((p) => {
    const plain = p.decision !== "deny" && p.decision !== "bypass" && Array.isArray(p.include) && !p.require?.length && !p.exclude?.length && !isStaff(p, account, staff);
    return plain ? p.include.map((r) => ruleWords(r as Rule, account, false)) : policyWords(p, account, staff);
  }))].sort();
}

/** Written out, though the same people as staff. */
export const staffWrittenOut = (policies: readonly unknown[] | undefined, account: AccountConfig, staff: readonly object[]): boolean =>
  !!(policies as AccessPolicy[] | undefined)?.some((p) => lc(p.id) !== lc(account.cloudflare.staff_policy_id) && isStaff(p, account, staff));
