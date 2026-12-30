// Pure: the logins that take a staging Worker's token only after its key is made (keys.ts). The plan
// shows each as an op of its own that waits, so that a pull request says what will change; after the
// key, the engine plans again and applies of that second plan only what these ops announced.

import { lc } from "../cloudflare/bodies.js";
import type { Json, PlanOp } from "../core/plan.js";
import { comingWorker, type WorkerKey, comingToken } from "../core/who.js";

type Obj = Record<string, Json | undefined>;
const list = (v: unknown): Obj[] => (Array.isArray(v) ? (v as Obj[]) : []);
const tokenOf = (rule: Obj): string => lc((rule.service_token as { token_id?: string } | undefined)?.token_id);
const isLogin = (op: PlanOp): boolean => op.kind === "access-app" && (op.action === "create" || op.action === "update");

/** The keys as they will be once those that are about to be made are there, with a stand-in for the token's id. */
export const withComingKeys = (keys: ReadonlyMap<string, WorkerKey>): Map<string, WorkerKey> =>
  new Map([...keys].map(([name, k]) => [name, k.coming ? { ...k, tokenId: comingToken(name) } : k]));

export const anyComing = (keys: ReadonlyMap<string, WorkerKey> | undefined): keys is ReadonlyMap<string, WorkerKey> => [...(keys?.values() ?? [])].some((k) => k.coming);

/** The Workers this op waits for; none for any other op. */
export const waitsForKeys = (op: PlanOp): string[] => (op.ids?.newKeys ? (JSON.parse(op.ids.newKeys) as string[]) : []);

/** `now`: the login ops of the plan. `later`: the same with withComingKeys. */
export function waitingLogins(now: readonly PlanOp[], later: readonly PlanOp[]): PlanOp[] {
  const first = new Map(now.filter(isLogin).map((op) => [op.key, op]));
  return later.filter(isLogin).flatMap((op) => {
    const rules = list((op.after as Obj).policies).flatMap((p) => list(p.include));
    const workers = [...new Set(rules.flatMap((r) => comingWorker(tokenOf(r)) ?? []))].sort();
    if (!workers.length) return [];
    const who = workers.map((w) => `Worker ${w}`).join(" and ");
    return [{
      ...op, action: "update" as const, before: first.get(op.key)?.after ?? op.before, pending: true,
      reason: `${who} can get in to ${op.key} once it has its key: the same apply adds it last`,
      ids: { phase: op.ids?.phase ?? "0", newKeys: JSON.stringify(workers) },
    }];
  });
}

/** An app without these tokens' rules, in a form that two views of one app share. */
function without(app: Json | null, ids: ReadonlySet<string>, like: Obj): string {
  const a = (app ?? {}) as Obj;
  const policies = list(a.policies).flatMap((p) => {
    const link = p.reusable_policy ?? (p.decision === undefined ? p.id : undefined);
    if (link !== undefined) return [`link ${lc(link as string)}`];
    const include = list(p.include).filter((r) => !ids.has(tokenOf(r))).map((r) => JSON.stringify(r)).sort();
    // "Block everyone" stands only for a list with nobody in it.
    if (!include.length || p.decision === "deny") return [];
    return [JSON.stringify([p.name, p.decision, include, p.exclude ?? [], p.require ?? []])];
  });
  const flags = ["allow_authenticate_via_warp", "service_auth_401_redirect", "options_preflight_bypass", "session_duration", "app_launcher_visible"].filter((k) => like[k] !== undefined && a[k] !== undefined);
  const places = [a.domain, ...(Array.isArray(a.destinations) ? a.destinations : []).map((d) => (typeof d === "string" ? d : (d as { uri?: string }).uri))];
  const place = [...new Set(places.flatMap((d) => (typeof d === "string" ? [lc(d).replace(/\/+$/, "")] : [])))].sort();
  return JSON.stringify([a.name, place, policies.sort(), flags.map((k) => [k, a[k]])]);
}

/** The op changes nothing about a login but to let in these tokens. */
export function addsOnlyTokens(op: PlanOp, tokenIds: readonly string[]): boolean {
  if (op.kind !== "access-app" || op.action !== "update" || op.pending) return false;
  const ids = new Set(tokenIds.map(lc)), before = (op.before ?? {}) as Obj, after = (op.after ?? {}) as Obj;
  const names = (app: Obj) => list(app.policies).flatMap((p) => list(p.include)).filter((r) => ids.has(tokenOf(r))).length;
  return names(after) > names(before) && without(op.before, ids, after) === without(op.after, ids, before);
}
