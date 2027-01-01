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

/**
 * The policy lets in just who `staff` does: the staff policy itself, its rules written out, or the one rule "email of the
 * company's domain".
 */
function isStaff(p: AccessPolicy, account: AccountConfig, staff: readonly object[]): boolean {
  if (lc(p.id) === lc(account.cloudflare.staff_policy_id)) return true;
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

/** Written out, though the same people as staff. */
export const staffWrittenOut = (policies: readonly unknown[] | undefined, account: AccountConfig, staff: readonly object[]): boolean =>
  !!(policies as AccessPolicy[] | undefined)?.some((p) => lc(p.id) !== lc(account.cloudflare.staff_policy_id) && isStaff(p, account, staff));
