// Pure: taking over a login that someone made by hand on the address of a Worker. The app is updated
// under its id, in one request, so the address is never without a login and its audience id stays.
//
// Only the pull request that brings the Worker's file, or changes its address or access, may ask for it
// (the base proves that), and only when there is no doubt: one app, for that one address and nothing
// else. Any other app stays someone else's, and the address stays a conflict.

import { appDestinations, type WebAppBody } from "../cloudflare/bodies.js";
import type { AccessApp } from "../cloudflare/types.js";
import { NAME_PREFIX } from "../core/constants.js";
import type { DesiredState } from "../core/desired.js";
import type { AccountConfig } from "../core/model.js";
import { digest } from "../core/naming.js";
import { editable, hasScim, ownSettings, settingNames, unknownSettings } from "./app-settings.js";
import { isConnector } from "./claude-connector.js";
import { desiredWorkers, type DesiredWorker } from "./desired.js";
import { restrictions, staffRules, staffWrittenOut, unsayable, whoGetsIn } from "./login-words.js";

/** This change brings the Worker's file, or changes an address, who may reach it or how. Never without a base. */
export function asksForLogins(desired: DesiredState, w: DesiredWorker): boolean {
  if (!desired.baseWorkers || w.frozen) return false;
  const before = desired.baseWorkers.find((b) => b.file.name === w.name);
  if (!before || before.file.frozen) return true;
  const [was] = desiredWorkers({ account: desired.account, profiles: {}, monitoringProfiles: {}, agentReleases: {}, droplets: [], workers: [before] });
  // A name the file only implies says nothing: whether it counts depends on the other files.
  const asked = (x: DesiredWorker | undefined) => JSON.stringify([x?.connector, x?.hosts.filter((h) => !h.implied).map((h) => [h.hostname, h.access])]);
  return asked(was) !== asked(w);
}

/** Why the app can't be taken over for this address; undefined when it can. `covering`: every app of anyone else on some part of it. */
export function takeOverProblem(app: AccessApp, covering: readonly AccessApp[], host: string, account: AccountConfig): string | undefined {
  if (covering.length > 1) return `${covering.length} apps have a say on the address`;
  if (app.type !== "self_hosted") return `it is of type ${app.type ?? "unknown"}, not self-hosted`;
  if ((app.name ?? "").startsWith(NAME_PREFIX)) return "its name says it is a login the tool made for something else";
  const all = appDestinations(app);
  if (all.length !== 1 || (app.destinations ?? []).length > 1 || (app.destinations ?? []).some((d) => (d.type ?? "public") !== "public")) return "it is for more than this address";
  if (all[0] !== host) return `it is for ${all[0]}, not for just the whole of ${host}`;
  if (app.destinations?.some((d) => d.overrides?.length)) return "it opens some paths by itself, which a file can't describe";
  if (hasScim(app)) return "it has SCIM settings, which may hold a password and which this tool neither reads nor keeps. Take them off by hand first";
  return unsayable(app.policies, account);
}

/** Of a policy, what Cloudflare itself changes. */
const MOVING = new Set(["created_at", "updated_at", "uid", "app_count"]);

/** What people can edit of the app, for the look right before the write. Cloudflare's own dates and counts are left out. */
export const fingerprint = (a: AccessApp): string => {
  const pick = (x: object, keep: (k: string) => boolean) => Object.fromEntries(Object.entries(x).filter(([k]) => keep(k)));
  const sorted = (x: unknown): unknown =>
    Array.isArray(x) ? x.map(sorted) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).sort(([p], [q]) => (p < q ? -1 : 1)).map(([k, v]) => [k, sorted(v)])) : x;
  return digest(JSON.stringify(sorted({ ...pick(a, editable), scim: hasScim(a), policies: a.policies?.map((p) => pick(p, (k) => !MOVING.has(k))) })));
};

/** One setting, as it was and as it will be. */
export type Change = [what: string, was: string, now: string];

const yesNo = (v: unknown): string => (v ? "yes" : "no");
const list = (v: unknown): string => (Array.isArray(v) && v.length ? v.join(", ") : "none");

/** Every setting that is different after the update, the name first. */
export function settingChanges(a: AccessApp, body: WebAppBody, account: AccountConfig): Change[] {
  const own = ownSettings(a), sent = body as unknown as Record<string, unknown>;
  const all: Change[] = [
    ["name", a.name ?? "none", body.name],
    ["shown in the app launcher", yesNo(a.app_launcher_visible ?? true), yesNo(body.app_launcher_visible)],
    ["how long a sign-in lasts", a.session_duration ?? "24h", body.session_duration],
    ...(body.allow_authenticate_via_warp === undefined ? [] : [["a device on our WARP needs no sign-in", yesNo(a.allow_authenticate_via_warp), yesNo(body.allow_authenticate_via_warp)] as Change]),
    ...(body.options_preflight_bypass === undefined ? [] : [["a browser's preflight gets past it", yesNo(a.options_preflight_bypass), yesNo(body.options_preflight_bypass)] as Change]),
    ...(body.service_auth_401_redirect === undefined ? [] : [["a 401 instead of the login page", yesNo(a.service_auth_401_redirect), yesNo(body.service_auth_401_redirect)] as Change]),
    ["sign-in for Claude", isConnector(a) ? "on" : "off", body.oauth_configuration && body.oauth_configuration.enabled !== false ? "on" : "off"],
    ["straight to the identity provider", yesNo(a.auto_redirect_to_identity), yesNo(body.auto_redirect_to_identity)],
    ["identity providers", list(a.allowed_idps), list(body.allowed_idps)],
  ];
  const changed = all.filter(([, was, now]) => was !== now);
  if (isConnector(a) && body.oauth_configuration?.enabled && connectorDiffers(a, body)) {
    changed.push(["details of the sign-in for Claude", "set by hand", "as for every connector"]);
  }
  for (const k of Object.keys(own)) if (!(k in sent) && !["allowed_idps", "auto_redirect_to_identity"].includes(k)) changed.push([k.replace(/_/g, " "), "set", "not set"]);
  for (const [policy, limits] of restrictions(a.policies, account, body.policies)) changed.push([`restrictions of policy "${policy}"`, limits.join(", "), "none"]);
  return changed;
}

const connectorDiffers = (a: AccessApp, body: WebAppBody): boolean => {
  const flat = (x: unknown): unknown => (Array.isArray(x) ? [...x].sort() : x && typeof x === "object" ? Object.entries(x).filter(([, v]) => JSON.stringify(v) !== '{"enabled":false}').sort(([p], [q]) => (p < q ? -1 : 1)).map(([k, v]) => [k, flat(v)]) : x);
  return JSON.stringify(flat(a.oauth_configuration)) !== JSON.stringify(flat(body.oauth_configuration));
};

export interface TakeOver {
  /** One sentence for the card's title and the warning. */
  title: string;
  before: string;
  after: string;
  changes: Change[];
  /** The rest of what a reviewer has to know. */
  say: string;
}

export function describeTakeOver(a: AccessApp, body: WebAppBody, host: string, account: AccountConfig, apps: readonly AccessApp[]): TakeOver {
  const staff = staffRules(apps, account);
  const before = whoGetsIn(a.policies, account, staff), after = whoGetsIn(body.policies, account, staff);
  const dropped = restrictions(a.policies, account, body.policies);
  const same = !dropped.length && JSON.stringify([...before].sort()) === JSON.stringify([...after].sort());
  const changes = settingChanges(a, body, account), unknown = unknownSettings(a), kept = Object.keys(ownSettings(a)).filter((k) => k in (body as object) && !changes.some(([w]) => w === "identity providers" || w === "straight to the identity provider"));
  const people = (xs: readonly string[]) => xs.join("; ") || "nobody";
  const say = [
    `Gets in today: ${people(before)}. After: ${people(after)}${same ? ", the same people" : ""}.`,
    ...(same && staffWrittenOut(a.policies, account, staff) ? [`Today that is a rule of the app's own (everyone at ${account.email_domain}), after it the account's staff policy: the same people.`] : []),
    ...dropped.map(([policy, limits]) => `Goes with policy "${policy}", since access can't say it: ${limits.join(", ")}.`),
    `Settings that change: ${changes.map(([w, x, y]) => `${w}: ${x} -> ${y}`).join("; ") || "none"}.`,
    ...(kept.length ? [`Kept as set by hand: ${settingNames(kept)}.`] : []),
    ...(unknown.length ? [`It also has settings this tool doesn't know and may reset: ${unknown.join(", ")}.`] : []),
    `The app keeps its id and its audience id, and is replaced in one request: if that fails, it stays as it is.`,
  ].join(" ");
  return { title: `takes over the login "${a.name ?? a.id}" of ${host} and keeps its id`, before: people(before), after: people(after), changes, say };
}
