// Pure: plans the Access apps of Workers: one per hostname and path, a staff login on each Worker's
// workers.dev name, and the account's one previews login. It fails closed: a login is deleted only
// when nothing it protects is served any more, and a Worker with a login problem is held.
//
// Access applies the most specific path, so a change at one path also reaches every deeper path
// without a login of its own. Hence the order, which must hold whichever call fails:
//  - creates and updates go deepest first, and one waits for every deeper one that isn't [everyone];
//  - on a hostname moving from another Worker, what opens a path to everyone waits for the move;
//  - deletes come last, after all of those and the move, and each after the deletes above it.

import { appDestinations, isLink, isOwnedWorkerApp, lc, type PolicyLink, samePolicies, sameWebApp, withPolicyIds, type WebAppBody } from "../cloudflare/bodies.js";
import { asksForDevice, type LoginForm, loginForm, losesPage, needsPosture, PAGE_GONE, staffDevices, workerSites } from "../cloudflare/login-form.js";
import type { AccessApp, AccessPolicy } from "../cloudflare/types.js";
import { WORKER_APP_PREFIX } from "../core/constants.js";
import { type DesiredAccess, type DesiredState, pathUnder } from "../core/desired.js";
import type { Diagnostic } from "../core/diagnostics.js";
import type { Json, PlanOp, RunMode } from "../core/plan.js";
import { zoneOf } from "../core/naming.js";
import { desiredAccess } from "../core/values.js";
import { ALL_PREVIEWS, PREVIEWS_APP_NAME, previewsAppBody, FOR_NOW, sharedAppBody, sharedName, sharedPrefix, workerAppBody } from "./bodies.js";
import { hasScim, ownSettings, settingNames } from "./app-settings.js";
import { CLAUDE_CONNECTOR, connectorProvider, isConnector, sameConnector } from "./claude-connector.js";
import { asksForLogins, describeTakeOver, fingerprint, takeOverProblem } from "./take-over.js";
import { resolveWorkerWho } from "./desired.js";
import { hostPart, servesHost } from "./hosts.js";
import { type Login, loginGroups, matchLogins, OPEN, orderLogins } from "./shared-logins.js";
import { answersElsewhere, type LiveWorker, recordsBehind, type WorkersObserved } from "./observe.js";
import { fileHosts } from "./names.js";
import { PHASE } from "./phase.js";

export interface LoginInput {
  desired: DesiredState;
  observed: WorkersObserved;
  /** Hostnames this plan detaches (a worker-domain delete op), lowercase. */
  detaching: ReadonlySet<string>;
  /** "error" when the pull request introduces it and the Worker isn't frozen, else "warning". */
  level(worker: string, hostname?: string): "error" | "warning";
  mode?: RunMode;
}

export interface LoginPlan {
  ops: PlanOp[];
  unchanged: number;
  diagnostics: Diagnostic[];
  /** Workers with a login problem: planWorkers drops every op of theirs, logins and hostnames alike. */
  held: ReadonlySet<string>;
  /** Hostname -> "access-app <key>" of every login op planned for it this run (what its attach op must wait for). */
  waitFor: ReadonlyMap<string, string[]>;
}

/** A hostname whose logins the files decide: one of a Worker file's, or its Worker's devHost. */
interface Site {
  worker: string;
  host: string;
  /** Every rule of the hostname. */
  access: DesiredAccess[];
  /** The rules that make an app (all but a root open to everyone), the deepest path first. */
  rules: DesiredAccess[];
  isDev: boolean;
  /** A droplet caller's address isn't known yet. */
  pending: boolean;
  /** It is attached to another Worker now, and moves in this plan. */
  moving: boolean;
  /** The main address of a Worker whose login is a sign-in for Claude too. */
  connector: boolean;
  /** "access-app <key>" of the creates and updates planned for it. */
  building: string[];
  /** Those its attach or move waits for: all but the ones that wait for a move. */
  first: string[];
}

const PREVIEWS_KEY = "all previews";
const STAFF_ROOT = desiredAccess([{ path: "/", who: ["staff"] }]);

const toJson = (x: unknown): Json => JSON.parse(JSON.stringify(x)) as Json;
const nameOf = (a: AccessApp) => a.name ?? a.id;

const hasDestination = (a: AccessApp, type: string, workerId?: string): boolean =>
  (a.destinations ?? []).some((d) => d.type === type && (!workerId || d.worker_id === workerId));

const PREVIEW_TYPES = new Set([ALL_PREVIEWS, "preview_worker"]);

/** The previews login, also after an edit; not one edited to cover anything but previews. */
export const isPreviewsApp = (a: AccessApp): boolean =>
  isOwnedWorkerApp(a) &&
  (a.name === PREVIEWS_APP_NAME || hasDestination(a, ALL_PREVIEWS)) &&
  !appDestinations(a).length &&
  (a.destinations ?? []).every((d) => PREVIEW_TYPES.has(d.type ?? ""));

/** The one host or host/path a login of the tool's is for; undefined when it was edited to cover anything else. */
function placeOf(a: AccessApp): string | undefined {
  const all = appDestinations(a);
  const onlyPublic = (a.destinations ?? []).every((d) => d.uri && (d.type ?? "public") === "public");
  return a.name !== PREVIEWS_APP_NAME && onlyPublic && all.length === 1 && !hostPart(all[0]!).includes("*") ? all[0] : undefined;
}

/** The address whose paths share this login of the tool's; undefined when it was edited to cover anything else. */
function sharedHost(a: AccessApp): string | undefined {
  const all = appDestinations(a), host = hostPart(all[0] ?? "");
  const isForPaths = all.length > 1 && all.every((d) => hostPart(d) === host && d !== host) && (a.destinations ?? []).every((d) => (d.type ?? "public") === "public" && !d.overrides?.length);
  return isForPaths && !all.some((d) => d.includes("*")) && lc(a.name).startsWith(sharedPrefix(host)) ? host : undefined;
}

/**
 * A login of the tool's that is still for just one place, or for paths of one address. Any other app is someone else's wherever
 * it covers a wanted name.
 */
export const isOwnLogin = (a: AccessApp): boolean => isOwnedWorkerApp(a) && !isPreviewsApp(a) && (placeOf(a) !== undefined || sharedHost(a) !== undefined);

const pathsIn = (a: AccessApp, host: string): string[] => appDestinations(a).map((d) => d.slice(host.length)).sort();

/** Who policies let in, as one comparable text; their names and ids say nothing. */
function whoText(policies: ReadonlyArray<AccessPolicy | PolicyLink>): string {
  const rules = (xs: readonly object[] | undefined) => (xs ?? []).map((x) => JSON.stringify(x)).sort();
  if (policies.some((p) => !isLink(p) && p.decision === "bypass" && p.include?.some((r) => "everyone" in r))) return OPEN;
  return JSON.stringify(policies.map((p) => (isLink(p) || p.reusable ? `link ${lc(p.id)}` : [p.decision, rules(p.include), rules(p.exclude), rules(p.require)])).map((x) => JSON.stringify(x)).sort());
}

const isNamedFor = (a: AccessApp, place: string): boolean => lc(a.name).slice(WORKER_APP_PREFIX.length).replace(/\/+$/, "") === place;

/** The settings sameWebApp leaves out. */
const sameSettings = (a: AccessApp, body: { session_duration: string; app_launcher_visible: boolean }): boolean =>
  a.session_duration === body.session_duration && a.app_launcher_visible === body.app_launcher_visible;

/** The settings on a login that are nobody's but a person's: a sign-in for Claude brings two of its own. */
export const handMade = (a: AccessApp): string[] =>
  Object.keys(ownSettings(a)).filter((k) => !(isConnector(a) && ["allowed_idps", "auto_redirect_to_identity"].includes(k)));

/** An app as the plan shows it: the fields of the body that replaces it. */
const appView = (a: AccessApp): Json =>
  toJson({
    name: a.name,
    type: a.type,
    ...(appDestinations(a).length ? { domain: appDestinations(a).join(", ") } : { destinations: a.destinations ?? [] }),
    app_launcher_visible: a.app_launcher_visible,
    session_duration: a.session_duration,
    ...(a.service_auth_401_redirect !== undefined ? { service_auth_401_redirect: a.service_auth_401_redirect } : {}),
    ...(a.options_preflight_bypass !== undefined ? { options_preflight_bypass: a.options_preflight_bypass } : {}),
    ...(isConnector(a) ? { oauth_configuration: a.oauth_configuration } : {}),
    ...ownSettings(a),
    ...(a.allow_authenticate_via_warp !== undefined ? { allow_authenticate_via_warp: a.allow_authenticate_via_warp } : {}),
    policies: (a.policies ?? []).map((p) =>
      p.reusable
        ? { id: p.id, precedence: p.precedence }
        : {
            id: p.id,
            name: p.name,
            decision: p.decision,
            include: p.include,
            ...(p.exclude?.length ? { exclude: p.exclude } : {}),
            ...(p.require?.length ? { require: p.require } : {}),
            precedence: p.precedence,
          },
    ),
  });

/**
 * The body with what makes it a sign-in for Claude (`provider`), or takes that away, and with every setting of the app there
 * is that the tool doesn't decide: an update replaces the whole app.
 */
function settled(body: WebAppBody, existing: AccessApp | undefined, provider: string | undefined): WebAppBody {
  const kept = existing ? ownSettings(existing) : {};
  // Cloudflare refuses the two together.
  if (body.options_preflight_bypass) delete kept["cors_headers"];
  if (provider === undefined) {
    if (!isConnector(existing)) return { ...body, ...kept };
    // What came with the sign-in goes with it. Said outright: leaving the field out isn't documented to turn it off.
    for (const k of ["allowed_idps", "auto_redirect_to_identity"]) delete kept[k];
    return { ...body, ...kept, oauth_configuration: { enabled: false } };
  }
  // Whether a WARP session is enough stays as it is: in the OAuth window of Claude's app it is the person's browser that signs in.
  const { allow_authenticate_via_warp: _, ...rest } = body;
  const warp = existing?.allow_authenticate_via_warp;
  return {
    ...rest, ...kept, ...(typeof warp === "boolean" ? { allow_authenticate_via_warp: warp } : {}),
    ...(structuredClone(CLAUDE_CONNECTOR) as unknown as Pick<WebAppBody, "session_duration" | "oauth_configuration" | "auto_redirect_to_identity">), allowed_idps: [provider],
  };
}

/** The app is as the body says, its paths in any order. */
function sameLogin(a: AccessApp, body: WebAppBody, provider: string | undefined): boolean {
  const { destinations, ...rest } = body, paths = destinations?.map((d) => lc(d.uri).replace(/\/+$/, "")) ?? [appDestinations({ id: "", domain: body.domain })[0]!];
  const isThere = JSON.stringify([...appDestinations(a)].sort()) === JSON.stringify([...paths].sort());
  return isThere && sameWebApp({ ...a, domain: body.domain, self_hosted_domains: [], destinations: [] }, rest, appDestinations({ id: "", domain: body.domain })[0]!) &&
    sameSettings(a, body) && sameConnector(a, body.auto_redirect_to_identity ? provider : undefined);
}

/** The app written back as it is. */
const asItIs = (a: AccessApp): WebAppBody => ({
  name: a.name ?? "", type: "self_hosted", domain: a.domain ?? "", app_launcher_visible: a.app_launcher_visible ?? true, session_duration: a.session_duration ?? "24h",
  ...(a.allow_authenticate_via_warp !== undefined ? { allow_authenticate_via_warp: a.allow_authenticate_via_warp } : {}),
  ...(a.options_preflight_bypass !== undefined ? { options_preflight_bypass: a.options_preflight_bypass } : {}),
  ...(a.service_auth_401_redirect !== undefined ? { service_auth_401_redirect: a.service_auth_401_redirect } : {}),
  ...ownSettings(a),
  policies: (a.policies ?? []).map((p) => (p.reusable ? { id: p.id!, precedence: p.precedence! } : p)),
});

/** Inline policies keep their app-scoped ids (matched by name); a reusable one's id is never carried over. */
function keepPolicyIds(body: WebAppBody, existing: AccessApp): WebAppBody {
  const inline = (existing.policies ?? []).filter((p) => !p.reusable);
  return { ...body, policies: body.policies.map((p) => (isLink(p) ? p : withPolicyIds([p], inline)[0]!)) };
}

function appOp(o: {
  action: PlanOp["action"];
  key: string;
  phase: number;
  reason: string;
  existing?: AccessApp;
  /** What it is by then, when an earlier op of this plan changes it. */
  before?: object;
  body?: object;
  worker?: string;
  ids?: Record<string, string>;
  pending?: boolean;
  deps?: string[];
  /** Apply builds it only while this address is on the WARP include list. */
  warp?: string;
}): PlanOp {
  return {
    provider: "cloudflare",
    module: "workers",
    kind: "access-app",
    key: o.key,
    action: o.action,
    before: o.before ? toJson(o.before) : o.existing ? appView(o.existing) : null,
    after: o.body ? toJson(o.body) : null,
    reason: o.reason,
    ...(o.worker ? { worker: o.worker } : {}),
    ...(o.pending ? { pending: true } : {}),
    ids: {
      phase: String(o.phase),
      ...(o.existing ? { id: o.existing.id } : {}),
      ...(o.deps?.length ? { deps: JSON.stringify(o.deps) } : {}),
      ...(o.warp ? { warp: o.warp } : {}),
      ...o.ids,
    },
  };
}

export function planLogins(input: LoginInput): LoginPlan {
  const { desired, observed, detaching } = input;
  const staffPolicyId = desired.account.cloudflare.staff_policy_id;
  const ops: PlanOp[] = [];
  const diagnostics: Diagnostic[] = [];
  const held = new Set<string>();
  let unchanged = 0;

  /** The Workers this change brings, or changes a login of. */
  const changedFiles = new Set(desired.workers.filter((w) => asksForLogins(desired, w)).map((w) => w.name));
  const files = [...desired.workers, ...(desired.baseWorkers ?? []).map((b) => ({ name: b.file.name, source: b.source }))];
  const report = (level: Diagnostic["level"], code: string, message: string, worker?: string) => {
    const file = files.find((w) => w.name === worker)?.source;
    diagnostics.push({ level, code, message, ...(file ? { file } : {}) });
  };

  // The tool's logins by place. Every other app is a conflict wherever it covers a wanted hostname,
  // also one of the tool's that was edited to cover anything but one place.
  const own = new Map<string, AccessApp[]>();
  /** By address: the logins that several of its paths share. */
  const shared = new Map<string, AccessApp[]>();
  /** Addresses whose logins are all planned together (planShared). */
  const together = new Set<string>();
  const foreign: AccessApp[] = [];
  for (const a of observed.apps) {
    const place = isOwnLogin(a) ? placeOf(a) : undefined;
    const ofPaths = place === undefined && isOwnLogin(a) ? sharedHost(a) : undefined;
    if (ofPaths) shared.set(ofPaths, [...(shared.get(ofPaths) ?? []), a]);
    else if (place) own.set(place, [...(own.get(place) ?? []), a]);
    else foreign.push(a);
  }

  const domains = new Map(observed.domains.map((d) => [lc(d.hostname), d.service]));
  const sites = new Map<string, Site>();
  const staff = needsPosture(desired.account, workerSites(desired)) ? staffDevices(desired, workerSites(desired), observed.apps, observed.devices, input.mode ?? "check") : undefined;
  if (staff && "problem" in staff && staff.pages) diagnostics.push({ ...staff.problem, file: "account.yaml", path: "cloudflare.login_zones" });
  for (const w of desired.workers) {
    const live = observed.workers.find((x) => x.name === w.name);
    const add = (host: string, access: DesiredAccess[], isDev: boolean, connector = false) => {
      const rules = access.filter((a) => a.norm !== "" || !a.everyone).sort((a, b) => b.norm.length - a.norm.length);
      const moving = (domains.get(host) ?? w.name) !== w.name;
      const site: Site = { worker: w.name, host, access, rules, isDev, connector, pending: false, moving, building: [], first: [] };
      sites.set(host, site);
      planSite(site, live);
    };
    for (const h of w.hosts) add(lc(h.hostname), h.access, false, !!w.connector && h.role === "main");
    // A login is for one address, so the same paths on a second name have one of their own.
    const several = w.hosts.filter((h) => loginGroups(h.access).some((g) => g.length > 1));
    const isMade = (h: string) => ops.some((o) => o.worker === w.name && o.action === "create" && loginGroups(w.hosts.find((x) => x.hostname === h)!.access).some((g) => g.length > 1 && o.key === lc(h) + g[0]!.norm));
    for (const h of several.slice(1).filter((x) => changedFiles.has(w.name) || isMade(x.hostname))) {
      report("warning", "worker-login-second-audience", `the paths that share a login on ${several[0]!.hostname} have a login of their own on ${h.hostname}, with another audience id. A service that checks one id refuses people who come by the other name: let it accept both, or send ${h.hostname} to ${several[0]!.hostname}`, w.name);
    }
    // A Worker that doesn't exist is the hostname planner's to report.
    if (live?.devHost) add(lc(live.devHost), STAFF_ROOT, true);
  }

  /** The provider of every sign-in for Claude in the account. */
  function providerOf(): { id: string } | { problem: string } {
    const all = observed.providers;
    if (!all || "error" in all) return { problem: `the account's identity providers can't be read (${all ? all.error : "not read"})` };
    return connectorProvider(all);
  }

  function planSite(site: Site, live: LiveWorker | undefined) {
    const { worker, host } = site;
    const taken = foreign.filter((a) => appDestinations(a).some((d) => servesHost(d, host)) || (live && hasDestination(a, "worker", live.id)));
    // One made by hand for just this address can become the tool's, if this change asks for a login here.
    const asked = !site.isDev && taken.length > 0 && asksForLogins(desired, desired.workers.find((w) => w.name === worker)!);
    const groups = loginGroups(site.rules);
    const askedLogins = groups.filter((g) => !g[0]!.everyone).map((g) => ({ paths: g.map((r) => r.norm), tokenIds: tokensOf(g[0]!) }));
    const forRoot = taken.length > 0 && appDestinations(taken[0]!).join() === host;
    /** The tool has a login already on some place the app is for. */
    const isOwned = taken.length > 0 && appDestinations(taken[0]!).some((d) => own.has(d) || shared.get(host)?.some((a) => appDestinations(a).includes(d)));
    const refused = !asked ? undefined
      : isOwned ? "the tool has a login of its own there already"
      : site.moving ? "the address still has to move to this Worker"
      : forRoot && !site.rules.some((r) => r.norm === "") ? 'access has "/" open to everyone, so there would be no login to make of it'
      : takeOverProblem(taken[0]!, taken, host, askedLogins, desired.account);
    const takeOver = asked && !refused ? taken[0]! : undefined;
    if (taken.length && !takeOver) {
      held.add(worker);
      report(
        // A change that asks for a login here hears that it gets none, also where the address is old.
        refused && (input.mode ?? "check") === "check" ? "error" : site.isDev ? input.level(worker) : input.level(worker, host),
        "hostname-taken",
        `${host} is already covered by ${taken.map((a) => `Access app "${nameOf(a)}"`).join(", ")}, which this tool didn't create for it. Nothing changes for Worker ${worker} until that app is removed${site.isDev ? "" : " or the hostname is taken out of the file"}.${refused ? ` It can't be taken over: ${refused}.` : ""}`,
        worker,
      );
      return;
    }

    const zone = site.isDev ? undefined : zoneOf(host, desired.account.cloudflare.zones);
    const formOf = (rule: DesiredAccess): LoginForm => (zone ? { ...loginForm(desired.account, zone, staff && "problem" in staff && staff.pages ? { ...site, login: true } : site, rule), ...(staff && "posture" in staff ? { posture: staff.posture } : {}) } : {});
    if (staff && "problem" in staff && site.rules.some((r) => formOf(r).page === false)) {
      held.add(worker);
      report(staff.problem.level, staff.problem.code, `${host}: its login should go without a page, but ${staff.problem.message}. Nothing changes for Worker ${worker} until then`, worker);
      return;
    }

    const provider = site.connector ? providerOf() : undefined;
    if (provider && "problem" in provider) {
      held.add(worker);
      const changed = (input.mode ?? "check") === "check" && asksForLogins(desired, desired.workers.find((w) => w.name === worker)!);
      report(changed ? "error" : "warning", "claude-connector-provider", `${host}: a sign-in for Claude needs the one identity provider to sign in with, and ${provider.problem}. Nothing changes for Worker ${worker} until then`, worker);
      return;
    }

    const isOfPaths = [...own].some(([place, xs]) => hostPart(place) === host && xs.some((a) => lc(a.name).startsWith(sharedPrefix(host))));
    if (shared.has(host) || isOfPaths || groups.some((g) => g.length > 1) || (takeOver && !forRoot)) {
      planShared(site, groups, takeOver, formOf, provider?.id);
      return;
    }

    const builds: Array<Parameters<typeof appOp>[0] & { rule: DesiredAccess }> = [];
    for (const rule of site.rules) {
      const key = host + rule.norm;
      const resolved = resolveWorkerWho(desired, rule);
      if ("problem" in resolved) {
        held.add(worker);
        report("warning", "worker-access-unresolved", `${key}: ${resolved.problem}; nothing changes for Worker ${worker} until that is fixed`, worker);
        continue;
      }
      site.pending ||= resolved.pending;
      const kind = rule.norm === "" ? "site" : rule.needsLogin ? "admin" : "exception";
      const existing = own.get(key)?.[0] ?? (kind === "site" ? takeOver : undefined);
      const forClaude = kind === "site" ? provider?.id : undefined;
      const body = settled(workerAppBody(kind, host, rule.path, resolved.who, staffPolicyId, formOf(rule)), existing, forClaude);
      if (existing?.aud && !site.isDev && changedFiles.has(worker)) report("info", "worker-login-audience", `audience id of the login on ${key}, for the service's config: ${existing.aud}`, worker);
      if (existing && sameWebApp(existing, body, key) && sameSettings(existing, body) && sameConnector(existing, forClaude)) {
        unchanged++;
        continue;
      }
      if (losesPage(existing, body)) report("warning", "web-login-page-gone", `${key} ${PAGE_GONE}`, worker);
      if (isConnector(existing) && forClaude === undefined) {
        report("warning", "claude-connector-off", `${key} is no sign-in for Claude any more: its file has no claude_connector, so everyone who connected it in Claude loses access there`, worker);
      }
      const taking = existing && existing === takeOver ? describeTakeOver(existing, body, host, desired.account, observed.apps) : undefined;
      if (taking) report("warning", "worker-login-taken-over", `The tool ${taking.title}. ${taking.say}`, worker);
      const afterMove = site.moving && rule.everyone;
      // The rules go deepest first, so every deeper build is already here. An open one is not waited
      // for: that it failed must not keep a login from going up.
      const deps = builds.filter((b) => !b.rule.everyone && pathUnder(b.rule.norm, rule.norm)).map((b) => `access-app ${b.key}`);
      if (afterMove) deps.push(`worker-domain ${host}`);
      site.building.push(`access-app ${key}`);
      if (!afterMove) site.first.push(`access-app ${key}`);
      builds.push({
        rule,
        action: existing ? "update" : "create",
        key,
        phase: afterMove ? PHASE.detach : PHASE.gate,
        deps,
        ...(taking ? { ids: { takeOver: fingerprint(existing!), aud: existing!.aud ?? "", about: JSON.stringify(taking) } } : {}),
        reason: taking ? `${taking.title}. ${taking.say}` : (site.isDev
          ? `staff login on the workers.dev name of Worker ${worker}`
          : kind === "site"
            ? `access "/": who may reach the whole of ${host}`
            : kind === "admin"
              ? `access: the path ${key} needs a login`
              : `access: the path ${key} is open without a login (everyone, service tokens, IP ranges or droplet callers)`)
          + (body.service_auth_401_redirect ? "; staff get in with a device on our WARP, without a login page" : "")
          + (forClaude === undefined ? "" : "; it is also the sign-in for Claude")
          + (existing && handMade(existing).length ? `; keeps what was set by hand: ${settingNames(handMade(existing))}` : "")
          + (existing && hasScim(existing) ? "; its SCIM settings go, since this tool neither reads nor keeps them" : "")
          + (!existing && !site.isDev && changedFiles.has(worker) ? "; the summary of the apply that makes it shows its audience id, for the service's config" : ""),
        // One that asks for a device already takes any change: someone may have to leave the list.
        ...(body.service_auth_401_redirect && !(existing && asksForDevice(existing, host)) ? { warp: host } : {}),
        ...(existing ? { existing } : {}),
        body: existing ? keepPolicyIds(body, existing) : body,
        worker,
      });
    }
    ops.push(...builds.map((b) => appOp({ ...b, pending: site.pending })));
  }

  /** The ids of the tokens a rule names, its staging Workers' too. */
  function tokensOf(rule: DesiredAccess): string[] {
    const resolved = resolveWorkerWho(desired, rule);
    return "problem" in resolved ? [] : resolved.who.tokenIds;
  }

  /**
   * All logins of an address where paths share one, in the order that keeps every path behind its login (shared-logins.ts).
   * Each write waits for the one before it.
   */
  function planShared(site: Site, groups: DesiredAccess[][], takeOver: AccessApp | undefined, formOf: (r: DesiredAccess) => LoginForm, provider: string | undefined) {
    const { worker, host } = site;
    together.add(host);
    const named = (paths: readonly string[]) => paths.map((p) => p || "/").join(", ");

    const wanted: Array<Login & { rule: DesiredAccess; key: string; group: DesiredAccess[]; name: string; body: (to?: AccessApp, paths?: readonly string[]) => WebAppBody }> = [];
    for (const group of groups) {
      const rule = group[0]!, key = host + rule.norm;
      const resolved = resolveWorkerWho(desired, rule);
      if ("problem" in resolved) {
        held.add(worker);
        report("warning", "worker-access-unresolved", `${key}: ${resolved.problem}; nothing changes for Worker ${worker} until that is fixed`, worker);
        return;
      }
      site.pending ||= resolved.pending;
      const kind = rule.norm === "" ? "site" : rule.needsLogin ? "admin" : "exception";
      const alone = workerAppBody(kind, host, rule.path, resolved.who, staffPolicyId, formOf(rule));
      const plain = (paths: readonly string[]): WebAppBody => (paths.length > 1 || paths[0] !== rule.norm ? sharedAppBody(alone, host, group.filter((r) => paths.includes(r.norm)).map((r) => r.path)) : alone);
      const all = group.map((r) => r.norm);
      wanted.push({ rule, key, group, paths: all, name: lc(plain(all).name), who: whoText(alone.policies), body: (app, paths = all) => settled(plain(paths), app, kind === "site" ? provider : undefined) });
    }

    const apps = [...[...own].filter(([place]) => hostPart(place) === host).flatMap(([, xs]) => xs), ...(shared.get(host) ?? []), ...(takeOver ? [takeOver] : [])];
    const isForNow = (a: AccessApp) => lc(a.name).endsWith(FOR_NOW);
    const login = (a: AccessApp): Login => ({ paths: pathsIn(a, host), name: lc(a.name), ...(isForNow(a) ? { forNow: true as const } : {}), who: wanted.find((w) => samePolicies(a.policies, w.body().policies))?.who ?? whoText(a.policies ?? []) });
    // The tool names a login by its paths. One whose name says something else, and that no list asks for, was edited: it isn't
    // the tool's to change or delete.
    const isAsNamed = (a: AccessApp) => a === takeOver || (placeOf(a) !== undefined && isNamedFor(a, placeOf(a)!)) || lc(a.name).replace(FOR_NOW, "") === lc(sharedName(host, pathsIn(a, host)));
    const asked = new Set(matchLogins(apps.map(login), wanted)), isEdited = (a: AccessApp) => !isAsNamed(a) && !asked.has(apps.indexOf(a));
    const fixed = apps.filter(isEdited), there = apps.filter((a) => !isEdited(a));
    for (const a of fixed) {
      report("warning", "worker-login-edited", `Access app "${nameOf(a)}" was edited by hand and now covers ${named(pathsIn(a, host))} on ${host}, which no list asks for, so it is kept as it is. If it was the login of other paths, put those back by hand first to keep its id: until then they have a new login with another audience id`, worker);
    }

    const now = there.map(login), order = orderLogins(now, wanted, { fixed: fixed.map(login), moving: site.moving });
    const { steps, match, stuck } = order;
    if (stuck) {
      held.add(worker);
      const level = (input.mode ?? "check") === "check" && changedFiles.has(worker) ? "error" : "warning";
      const shut = [...new Set(steps.flatMap((x) => (x.to && x.to.who !== OPEN ? x.to.paths : [])))].sort();
      report(level, "worker-login-order", `the logins on ${host} can't become what access asks for: paths trade lists while the lists change${site.moving ? " or the address moves" : ""}, and every order of writes lets in the wrong people for a moment. They stay as they are, in every run, until someone acts: first a pull request that only ${site.moving ? "moves the address, or only moves paths" : "moves the paths"} to another list, with everyone in each list as now, then one that changes who is in them. If no file changed, a login there was edited in Cloudflare: put it back by hand. ${shut.length ? `Only ${named(shut)}, open to everyone now, ${shut.length === 1 ? "gets" : "get"} a login. ` : ""}Nothing else changes for Worker ${worker} until then`, worker);
    }

    /** By wanted login: the op that makes it, for a later one of the same plan that changes it. */
    const made = new Map<number, { key: string; body: object }>();
    /** By app: what it is after the ops so far. */
    const sofar = new Map<AccessApp, object>();
    const used = new Set<string>();
    let previous: string | undefined;
    const add = (o: { existing?: AccessApp; body?: WebAppBody; key: string; paths: readonly string[]; reason: string; ids?: Record<string, string>; warp?: string; afterMove?: boolean; of?: number }) => {
      const { existing, key: name, paths, ids, afterMove, of, ...rest } = o;
      const earlier = existing || of === undefined ? undefined : made.get(of);
      const key = used.has(name) ? `${name} (step ${[...used].filter((k) => k === name || k.startsWith(`${name} (step `)).length + 1})` : name;
      used.add(key);
      const before = existing ? sofar.get(existing) : earlier?.body;
      if (stuck && !existing && o.body && paths.join() !== "") o.body = { ...o.body, name: `${sharedName(host, paths)}${FOR_NOW}` };
      if (!existing && of !== undefined) made.set(of, { key: earlier?.key ?? key, body: o.body! });
      if (existing && o.body) sofar.set(existing, o.body);
      ops.push(appOp({
        ...rest, ...(o.body ? { body: o.body } : {}), key, action: !o.body ? "delete" : existing || earlier ? "update" : "create", phase: afterMove ? PHASE.detach : PHASE.gate, worker, pending: site.pending,
        ...(existing ? { existing } : {}), ...(before ? { before } : {}), deps: [...(previous ? [previous] : []), ...(afterMove ? [`worker-domain ${host}`] : [])],
        ids: { ...(paths.length > 1 ? { paths: JSON.stringify(paths) } : {}), ...(earlier ? { madeBy: earlier.key } : {}), ...(stuck ? { protects: "1" } : {}), ...ids },
      }));
      previous = `access-app ${key}`;
      site.building.push(previous);
      // A delete the guard holds back must not keep the address from going up.
      if (!afterMove && o.body) site.first.push(previous);
    };
    const finish = (i: number, afterMove = false) => {
      const w = { ...wanted[i]!, ...(stuck ? { paths: stuck[i]!.paths, key: host + stuck[i]!.paths[0]! } : {}) }, existing = match[i] === undefined ? undefined : there[match[i]!]!;
      const body = w.body(existing, w.paths);
      if (existing && sameLogin(existing, body, provider) && !sofar.has(existing)) {
        unchanged++;
        return;
      }
      if (losesPage(existing, body)) report("warning", "web-login-page-gone", `${named(w.paths)} on ${host} ${PAGE_GONE}`, worker);
      const taking = existing && existing === takeOver ? describeTakeOver(existing, body, host, desired.account, observed.apps) : undefined;
      if (taking) report("warning", "worker-login-taken-over", `The tool ${taking.title}. ${taking.say}`, worker);
      const isLater = !existing && made.has(i);
      const gone = existing ? pathsIn(existing, host).filter((p) => !w.paths.includes(p)) : [], come = existing ? w.paths.filter((p) => !pathsIn(existing, host).includes(p)) : [];
      add({
        ...(existing ? { existing } : {}), body: existing ? keepPolicyIds(body, existing) : body, key: w.key, paths: w.paths, afterMove, of: i,
        ids: taking ? { takeOver: fingerprint(existing!), aud: existing!.aud ?? "", about: JSON.stringify(taking) } : {},
        ...(body.service_auth_401_redirect && !(existing && asksForDevice(existing, host)) ? { warp: host } : {}),
        reason: taking ? `${taking.title}. ${taking.say}` : (w.rule.norm === "" ? `access "/": who may reach the whole of ${host}`
          : w.paths.length > 1 ? `access: ${named(w.paths)} on ${host} have the same list, so they share one login with one audience id`
          : w.rule.needsLogin ? `access: the path ${w.key} needs a login` : `access: the path ${w.key} is open without a login (everyone, service tokens, IP ranges or droplet callers)`)
          + (come.length ? `; ${named(come)} ${come.length === 1 ? "comes" : "come"} to it` : "") + (gone.length ? `; ${named(gone)} ${gone.length === 1 ? "leaves" : "leave"} it` : "")
          + (body.service_auth_401_redirect ? "; staff get in with a device on our WARP, without a login page" : "")
          + (existing && handMade(existing).length ? `; keeps what was set by hand: ${settingNames(handMade(existing))}` : "")
          + (existing && hasScim(existing) ? "; its SCIM settings go, since this tool neither reads nor keeps them" : "")
          + (!existing && !isLater && changedFiles.has(worker) ? "; the summary of the apply that makes it shows its audience id, for the service's config" : ""),
      });
    };

    for (const a of changedFiles.has(worker) ? there : []) {
      const i = match.indexOf(there.indexOf(a));
      if (a.aud && i >= 0) report("info", "worker-login-audience", `audience id of the login on ${named(wanted[i]!.paths)} of ${host}, for the service's config: ${a.aud}`, worker);
    }
    for (const s of steps) {
      if (s.last && s.wanted !== undefined) finish(s.wanted, s.afterMove);
      else if (!s.to) {
        const a = there[s.app!]!, paths = pathsIn(a, host);
        add({ existing: a, key: host + paths[0]!, paths, afterMove: !!s.afterMove, reason: `no list asks for this login any more: ${named(paths)} on ${host} ${paths.length === 1 ? "has its" : "have their"} rule elsewhere by now` });
      } else {
        // On its way: with the list it has, or the one it gets, for more or fewer paths than in the end.
        const a = s.app === undefined ? undefined : there[s.app]!, w = s.wanted === undefined ? undefined : wanted[s.wanted];
        const body = !a ? w!.body() : w && s.to.who === w.who ? keepPolicyIds(w.body(a), a) : asItIs(a);
        const paths = [...s.to.paths].sort();
        add({ ...(a ? { existing: a } : {}), body: sharedAppBody(body, host, paths), key: w ? host + (stuck?.[s.wanted!]?.paths[0] ?? w.rule.norm) : host + pathsIn(a!, host)[0]!, afterMove: !!s.afterMove, paths, ...(s.wanted === undefined ? {} : { of: s.wanted }), reason: !a || !w || s.to.paths.every((p) => w.paths.includes(p))
          ? `first ${named(paths)} on ${host}: lists take turns down these paths, so each path gets its own before the one above it` : `for a moment this login covers ${named([...s.to.paths].sort())} on ${host}, so that no path is without one while they change places` });
      }
    }
    if (!stuck) for (const i of wanted.keys()) if (!steps.some((s) => s.last && s.wanted === i)) finish(i, steps.some((s) => s.afterMove));
  }

  // ---------- logins no file asks for ----------

  const devHosts = new Map(observed.workers.flatMap((w) => (w.devHost ? [[lc(w.devHost), w.name] as const] : [])));
  const isDevName = (host: string) => host.endsWith(".workers.dev");
  /**
   * Why something other than a Worker may answer on `host`, which no file lists, once it has no
   * custom domain. Only a proxied record counts (or one that doesn't say): DNS-only traffic never
   * passes Access, so a login does nothing for it.
   */
  const elsewhere = (host: string): string | undefined => {
    if (isDevName(host)) return undefined;
    const behind = recordsBehind(observed.records, host);
    if (!behind) return "it is in no zone of the account, so what answers there can't be checked";
    const found = behind.records.filter((r) => answersElsewhere(r) && r.proxied !== false);
    if (!found.length) return undefined;
    const list = found.map((r) => `${r.type} ${behind.name} -> ${r.content}`).join(", ");
    return behind.name === host ? `something other than a Worker answers there (DNS record ${list})` : `a wildcard record answers there without a Worker (${list})`;
  };
  /** The Worker that still answers on `host` after this plan. */
  const servedBy = (host: string): string | undefined =>
    devHosts.get(host) ??
    // A Worker whose workers.dev name Cloudflare doesn't say: this may be it.
    (isDevName(host) ? observed.workers.find((w) => !w.devHost && lc(w.name) === host.split(".")[0])?.name : undefined) ??
    (detaching.has(host) ? undefined : domains.get(host)) ??
    observed.workers.find((w) => w.routes.some((r) => servesHost(r, host)))?.name;
  /** The Worker of a hostname no file lists: the base file's, else the one it is attached to. A devHost starts with its Worker's name. */
  const workerOf = (host: string): string | undefined =>
    desired.baseWorkers?.find((b) => fileHosts(b.file, desired.account.cloudflare.zones).some((h) => lc(h.hostname) === host))?.file.name ??
    domains.get(host) ??
    (isDevName(host) ? files.find((w) => w.name === host.split(".")[0])?.name : undefined);

  const keep = (a: AccessApp, why: string) =>
    report("warning", "worker-login-kept", `Access app "${nameOf(a)}" is kept: ${why}. Fix its name and destination in Cloudflare, or delete it there.`);
  /** Per hostname in a file: the logins this plan deletes, and the edited ones it keeps though no rule asks for them. */
  const deleting = new Map<string, string[]>();
  const keeping = new Map<string, string[]>();
  const above = (places: Map<string, string[]>, host: string, key: string) =>
    (places.get(host) ?? []).filter((p) => p !== key && pathUnder(key.slice(host.length), p.slice(host.length)));
  const note = (places: Map<string, string[]>, host: string, key: string) => places.set(host, [...new Set([...(places.get(host) ?? []), key])]);

  // Shortest first: a deleted login's path falls to the one above it, which must be gone by then.
  const left = [...own, ...[...shared].flatMap(([host, apps]) => apps.map((a): [string, AccessApp[]] => [host + pathsIn(a, host)[0]!, [a]]))];
  for (const [key, found] of left.sort(([a], [b]) => a.length - b.length)) {
    const host = hostPart(key);
    if (together.has(host)) continue;
    const site = sites.get(host);
    const wanted = !!site?.rules.some((r) => host + r.norm === key);
    const apps = wanted ? found : found.filter((a) => isNamedFor(a, key) || sharedHost(a) !== undefined);
    if (!wanted) {
      for (const a of found.filter((x) => !apps.includes(x))) {
        keep(a, `it was edited and now covers ${key}, which no file asks for`);
        note(keeping, host, key);
      }
    }
    if (site) {
      // A second login goes only once the first is right, in a later run: ops that share a key count
      // as one dependency, so its delete would block itself and the hostname's attach.
      if (wanted && site.building.includes(`access-app ${key}`)) continue;
      const cover = above(keeping, host, key)[0];
      for (const existing of wanted ? apps.slice(1) : apps) {
        if (cover) {
          keep(existing, `without it, ${key} would fall to the edited login on ${cover}`);
          continue;
        }
        const reason = wanted ? `a second login for ${key}; the first one stays` : `no access rule asks for a login of its own on ${key} any more`;
        const deps = [...site.building, ...(site.moving ? [`worker-domain ${host}`] : []), ...above(deleting, host, key).map((k) => `access-app ${k}`)];
        ops.push(appOp({ action: "delete", key, phase: PHASE.remove, reason, existing, worker: site.worker, pending: site.pending, deps }));
        note(deleting, host, key);
      }
      continue;
    }
    if (!apps.length) continue;
    const server = servedBy(host);
    if (server) {
      // It has a file, and the hostname planner reports that its workers.dev name isn't known.
      if (isDevName(host) && !devHosts.has(host) && desired.workers.some((w) => w.name === server)) continue;
      const fix = isDevName(host) ? "Give the Worker a file, or delete the Worker" : "List the hostname in a Worker file, or detach it by hand";
      report("warning", "worker-login-kept", `the login on ${key} is kept: no file asks for it, but Worker ${server} still has ${host}. ${fix}.`, server);
      continue;
    }
    const detached = detaching.has(host);
    const worker = workerOf(host);
    const other = elsewhere(host);
    if (other) {
      report("warning", "worker-login-kept", `the login on ${key} is kept: no file asks for it, but ${other}. If nothing needs the login, delete it in Cloudflare.`, worker);
      continue;
    }
    const reason = detached ? `${host} is detached from its Worker, so its login on ${key} goes after it` : `no Worker answers on ${host} any more, so its login on ${key} is not needed`;
    for (const existing of apps) {
      ops.push(appOp({ action: "delete", key, phase: PHASE.remove, reason, existing, ...(worker ? { worker } : {}), ...(detached ? { deps: [`worker-domain ${host}`] } : {}) }));
    }
  }
  for (const a of foreign) {
    if (!isOwnedWorkerApp(a) || isPreviewsApp(a)) continue;
    const from = [...sites.keys()].find((h) => lc(a.name).startsWith(sharedPrefix(h)));
    keep(a, `it was edited and no longer covers just the one place it is for${from ? `. Put the paths of ${from} back on it by hand first to keep its id: a login made for them in the meantime has another audience id` : ""}`);
  }

  planPreviews();

  function planPreviews() {
    const body = previewsAppBody(staffPolicyId);
    const isRight = (a: AccessApp) =>
      a.name === body.name && a.destinations?.length === 1 && hasDestination(a, ALL_PREVIEWS) && samePolicies(a.policies, body.policies) && sameSettings(a, body);
    const mine = observed.apps.filter(isPreviewsApp);
    const right = mine.find(isRight);
    const existing = right ?? mine[0];
    if (!desired.account.cloudflare.protect_worker_previews) {
      if (existing) {
        const reason = "protect_worker_previews is off, but the login on all Worker previews is kept; delete the app by hand to open them";
        ops.push(appOp({ action: "report", key: PREVIEWS_KEY, phase: PHASE.remove, reason, existing }));
      }
      return;
    }
    const other = observed.apps.find((a) => !isPreviewsApp(a) && hasDestination(a, ALL_PREVIEWS));
    if (other) {
      // Once on main, an error would block every other change.
      diagnostics.push({
        level: desired.baseProtectsPreviews === false ? "error" : "warning",
        code: "worker-previews-taken",
        file: "account.yaml",
        path: "cloudflare.protect_worker_previews",
        message: `Access app "${nameOf(other)}" already covers all Worker previews and this tool didn't create it for that; remove that destination from it, or turn protect_worker_previews off`,
      });
      return;
    }
    if (right) unchanged++;
    else {
      const reason = "protect_worker_previews: one staff login on every Worker preview in the account";
      ops.push(appOp({ action: existing ? "update" : "create", key: PREVIEWS_KEY, phase: PHASE.gate, reason, ...(existing ? { existing } : {}), body }));
    }
    // As for a hostname's: a second one goes only once the first is right.
    for (const e of right ? mine.filter((a) => a !== right) : []) {
      ops.push(appOp({ action: "delete", key: PREVIEWS_KEY, phase: PHASE.remove, reason: "a second login for all previews; the first one stays", existing: e }));
    }
  }

  const waitFor = new Map([...sites.values()].filter((s) => !s.isDev && s.first.length && !held.has(s.worker)).map((s) => [s.host, s.first]));
  return { ops: ops.filter((o) => !o.worker || !held.has(o.worker) || o.ids?.protects), unchanged, diagnostics, held, waitFor };
}
