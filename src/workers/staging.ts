// Pure: plans each site's staging: a Worker of its own (<name>-staging) on staging.<domain>, with a
// pull request each one label under it, that only devices on our WARP reach.
//
// Four steps, each waiting for the ones before it (ids.deps), so whichever call fails nothing is
// open to strangers:
//   1. the staging Worker, with a placeholder; one that exists is never written;
//   2. the lock, an Access app on the address and everything under it, and the public paths' apps;
//   3. the address in the WARP include list, so that a device's request comes from WARP;
//   4. the custom domain, serving the Worker and its previews.
// It goes the other way round: domain, WARP entries, lock. The Worker itself is left for a person.
//
// The lock has only Service Auth policies. An Allow policy would send strangers to a login page that
// names the company; without one, and with service_auth_401_redirect, they get a bare 401.
//
// Staging never gets in the way of the live site: a conflict is a warning that holds only this part.

import { appDestinations, isOwnedStagingApp, lc, samePolicies, stagingPlaceOf, withPolicyIds } from "../cloudflare/bodies.js";
import { hasHost, type IncludeEntry } from "../cloudflare/devices.js";
import type { AccessApp, AccessPolicy } from "../cloudflare/types.js";
import { NAME_PREFIX, STAGING_APP_PREFIX, STAGING_WARP_DESCRIPTION } from "../core/constants.js";
import type { DesiredState } from "../core/desired.js";
import type { Diagnostic } from "../core/diagnostics.js";
import type { Json, PlanOp, RunMode } from "../core/plan.js";
import { depsOf, refOf } from "./deps.js";
import type { DesiredStaging, DesiredWorker } from "./desired.js";
import { coversHost, hostPart, servesHost } from "./hosts.js";
import { stagingHostOf, stagingWorkerName } from "./names.js";
import { answersElsewhere, recordsBehind, type WorkersObserved } from "./observe.js";
import { PHASE } from "./phase.js";

export type StagingObserved = WorkersObserved;

export interface StagingAppBody {
  name: string;
  type: "self_hosted";
  destinations: Array<{ type: "public"; uri: string }>;
  app_launcher_visible: false;
  service_auth_401_redirect?: true;
  policies: AccessPolicy[];
}

/** What one site's staging is made of. */
export interface StagingBody {
  worker: string;
  host: string;
  app: StagingAppBody;
  /** One bypass app per public path, by "<host><path>". */
  open: Map<string, StagingAppBody>;
  warp: [string, string];
}

export const PLACEHOLDER_TEXT = "Nothing is on staging yet.";
/**
 * The first version of a staging Worker. The deploy runner takes a Worker over only when it is clearly this one: it
 * binds nothing, carries no message and has no schedule. So don't add any of these. A staging Worker that a who-list names
 * gets the three secrets of its key (keys.ts) all the same, so the runner has to accept those.
 */
export const PLACEHOLDER_VERSION = {
  main_module: "index.js",
  compatibility_date: "2026-12-01",
  modules: [
    {
      name: "index.js",
      content_type: "application/javascript+module",
      content_base64: btoa(
        `export default { fetch: () => new Response(${JSON.stringify(PLACEHOLDER_TEXT)}, { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" } }) };\n`,
      ),
    },
  ],
};

const warpHosts = (host: string): [string, string] => [host, `*.${host}`];

function appBody(host: string, path: string, policies: AccessPolicy[]): StagingAppBody {
  return {
    name: `${STAGING_APP_PREFIX}${host}${path}`,
    type: "self_hosted",
    destinations: warpHosts(host).map((h) => ({ type: "public", uri: `${h}${path}` })),
    app_launcher_visible: false,
    ...(path ? {} : { service_auth_401_redirect: true as const }),
    policies,
  };
}

/** `posture`: the id of the "is on our WARP" check. Cloudflare refuses two policies with one precedence. */
export function stagingBody(s: DesiredStaging, posture: string, serviceTokens: Readonly<Record<string, string>>): StagingBody {
  const ids = s.tokens.flatMap((name) => serviceTokens[name] ?? []);
  const policies: AccessPolicy[] = [{ name: `${NAME_PREFIX} staging devices`, decision: "non_identity", include: [{ device_posture: { integration_uid: posture } }], precedence: 1 }];
  if (ids.length) policies.push({ name: `${NAME_PREFIX} staging service tokens`, decision: "non_identity", include: ids.map((id) => ({ service_token: { token_id: id } })), precedence: 2 });
  const everyone: AccessPolicy = { name: `${NAME_PREFIX} staging public path`, decision: "bypass", include: [{ everyone: {} }], precedence: 1 };
  return {
    worker: s.worker,
    host: s.host,
    app: appBody(s.host, "", policies),
    open: new Map(s.publicPaths.map((path) => [s.host + path, appBody(s.host, path, [everyone])])),
    warp: warpHosts(s.host),
  };
}

/** Every place with a login or a WARP entry of a site's staging: the keys of those ops. */
export const stagingPlaces = (s: Pick<DesiredStaging, "host" | "publicPaths">): string[] => [s.host, ...s.publicPaths.map((p) => s.host + p)];

const isUnder = (name: string, host: string): boolean => name === host || name.endsWith(`.${host}`);

/**
 * The app can decide who reaches the staging address or a name under it. A wider app on whole hosts can't: Access goes by
 * the most specific one, which is the lock. One on a path of a wider host might, so it counts.
 */
function reachesStaging(a: AccessApp, host: string): boolean {
  return appDestinations(a).some((d) => {
    const at = hostPart(d);
    return isUnder(at, host) || (d.includes("/") && at.includes("*") && (coversHost(at, host) || coversHost(at, `pr-1.${host}`)));
  });
}

/** Why the address must not be attached now, from the apps as they are: the plan's own rule, checked again by apply. */
export function lockProblem(apps: readonly AccessApp[], host: string, bodies: readonly StagingAppBody[]): string | undefined {
  const right = bodies.map((b) => apps.find((a) => sameApp(a, b)));
  const missing = bodies.find((_, i) => !right[i]);
  if (missing) return `Access app "${missing.name}" is not as planned any more`;
  const other = apps.find((a) => !right.includes(a) && reachesStaging(a, host));
  return other && `Access app "${other.name ?? other.id}" covers it too`;
}

export const lockWrong = (place: string, why: string, file?: string): Diagnostic => ({
  level: "warning", code: "staging-lock-wrong", ...(file ? { file } : {}),
  message: `the Access app on ${place} is missing or not as it should be, so staging may be open or closed to the wrong people, and it can't be repaired: ${why}`,
});

const destinationsOf = (a: AccessApp): string => appDestinations(a).sort().join();
const wantedDestinations = (b: StagingAppBody): string => b.destinations.map((d) => lc(d.uri)).sort().join();

/** Any policy more is a difference: an Allow policy, above all, would bring the login page back. */
function sameApp(a: AccessApp, b: StagingAppBody): boolean {
  return (
    a.name === b.name &&
    destinationsOf(a) === wantedDestinations(b) &&
    (a.destinations ?? []).every((d) => d.uri && (d.type ?? "public") === "public") &&
    a.app_launcher_visible === b.app_launcher_visible &&
    !a.options_preflight_bypass &&
    (a.service_auth_401_redirect ?? false) === (b.service_auth_401_redirect ?? false) &&
    samePolicies(a.policies, b.policies)
  );
}

const toJson = (x: unknown): Json => JSON.parse(JSON.stringify(x)) as Json;

const appView = (a: AccessApp): Json =>
  toJson({
    name: a.name,
    type: a.type,
    destinations: a.destinations ?? appDestinations(a),
    app_launcher_visible: a.app_launcher_visible,
    service_auth_401_redirect: a.service_auth_401_redirect,
    policies: (a.policies ?? []).map(({ id, name, decision, include, exclude, require, precedence }) => ({ id, name, decision, include, ...(exclude?.length ? { exclude } : {}), ...(require?.length ? { require } : {}), precedence })),
  });

export function planStaging(desired: DesiredState, observed: StagingObserved, mode: RunMode = "check"): { ops: PlanOp[]; unchanged: number; diagnostics: Diagnostic[] } {
  const ops: PlanOp[] = [];
  const diagnostics: Diagnostic[] = [];
  let unchanged = 0;

  const op = (o: Pick<PlanOp, "kind" | "key" | "action" | "before" | "after" | "reason"> & { worker?: string | undefined; id?: string | undefined; phase: number; deps?: readonly string[]; lock?: string }): string => {
    const { worker, id, phase, deps, lock, ...rest } = o;
    const made: PlanOp = {
      provider: "cloudflare", module: "workers", ...rest, ...(worker ? { worker } : {}),
      ids: { phase: String(phase), ...(id ? { id } : {}), ...(deps?.length ? { deps: JSON.stringify(deps) } : {}), ...(lock ? { lock } : {}) },
    };
    ops.push(made);
    return refOf(made);
  };

  const wanted = new Map(desired.workers.flatMap((w) => (w.staging ? [[lc(w.staging.host), w] as const] : [])));
  const base = (desired.baseWorkers ?? []).filter((b) => !b.file.frozen);
  const domains = new Map(observed.domains.map((d) => [lc(d.hostname), d]));
  const own = observed.apps.filter(isOwnedStagingApp);
  const usedApps = new Set<AccessApp>();
  /** host -> the ref of its attach. */
  const attaches = new Map<string, string>();
  /** Hosts whose apps are left as they are this run. */
  const blocked = new Set<string>();

  // ---------- what the files ask for ----------
  if (wanted.size && !observed.devices?.posture) throw new Error("the posture checks and the WARP include list were not read; refusing to plan");
  const unread = [observed.devices?.posture, observed.devices?.include].flatMap((x) => (x && "error" in x ? [x.error] : []));
  const include = observed.devices && !("error" in observed.devices.include) ? observed.devices.include : undefined;
  const checks = observed.devices?.posture;
  const gateway = checks && !("error" in checks) ? checks.filter((p) => p.type === "gateway") : [];
  const posture = !unread.length && gateway.length === 1 ? gateway[0]!.id : undefined;
  // An error only where it can stop nothing but its own pull request: staging holds up no apply.
  const isNew = (w: DesiredWorker) => !!desired.baseWorkers && !w.frozen && !base.some((b) => b.file.name === w.name && stagingHostOf(b.file) === lc(w.staging!.host));
  const level = mode === "check" && [...wanted.values()].some(isNew) ? "error" : "warning";
  if (unread.length && (wanted.size || own.length || base.some((b) => stagingHostOf(b.file)))) {
    diagnostics.push({ level, code: "staging-unread", message: `the device posture checks or the WARP include list can't be read, so nothing of any staging address changes (one that a file no longer has is still detached): ${unread.join("; ")}. Everything else goes on` });
  } else if (wanted.size && !posture) {
    diagnostics.push({
      level,
      code: "staging-no-posture",
      message: `staging needs exactly one device posture check of type gateway (is the device on our WARP?), and Cloudflare has ${gateway.length}; nothing of any staging address changes until that is fixed`,
    });
  }

  for (const [host, w] of wanted) {
    const problem = posture ? conflict(host, w) : undefined;
    if (problem) {
      diagnostics.push({ level: "warning", code: problem.code, file: w.source, path: "hostname", message: `${problem.message}. Nothing changes for the staging of Worker ${w.name} until then; its live site isn't held` });
    }
    // Not repaired this run, so at least said. Without a posture check there is nothing to compare its rule with.
    if ((!posture || problem) && domains.get(host)?.service === w.staging!.worker) {
      const lock = own.find((a) => stagingPlaceOf(a) === host);
      const want = posture && stagingBody(w.staging!, posture, desired.account.cloudflare.service_tokens).app;
      const strange = !lock || (want ? !sameApp(lock, want) : !lock.service_auth_401_redirect || lock.policies?.some((p) => p.decision !== "non_identity"));
      if (strange) diagnostics.push(lockWrong(host, "staging is held for the reason above", w.source));
    }
    // A Worker that doesn't exist is the hostname planner's to report.
    if (!posture || problem || !observed.workers.some((x) => x.name === w.name)) blocked.add(host);
    else build(w, include!, stagingBody(w.staging!, posture, desired.account.cloudflare.service_tokens));
  }

  /** What holds the staging of a site. */
  function conflict(host: string, w: DesiredWorker): { code: string; message: string } | undefined {
    const apps = observed.apps.filter((a) => !isOwnedStagingApp(a) && reachesStaging(a, host));
    if (apps.length) return { code: "hostname-taken", message: `${host} or a name under it is already covered by ${apps.map((a) => `Access app "${a.name ?? a.id}"`).join(", ")}, which this tool didn't create for it; remove that first` };
    const routes = [...new Set(observed.workers.flatMap((x) => x.routes).filter((r) => routeReaches(r, host)))];
    if (routes.length) return { code: "worker-hostname-route", message: `${host} is served by a Worker route (${routes.join(", ")}); remove the route first` };
    // The lock closes every name under the address, so one that something answers on is not ours to close.
    const beneath = answersUnder(host);
    if (beneath.length) return { code: "hostname-taken", message: `names under ${host} are in use, and its lock would close them: ${beneath.join("; ")}. Move or remove them first` };
    const domain = domains.get(host);
    if (!domain) {
      const records = observed.records[host];
      if (!records) throw new Error(`the DNS records of ${host} were not read; refusing to plan`);
      const taken = records.filter(answersElsewhere);
      return taken.length ? { code: "hostname-taken", message: `${host} is already used by ${taken.map((r) => `DNS record ${r.type} ${host} -> ${r.content}`).join("; ")}; remove that first` } : undefined;
    }
    if (domain.service === w.staging!.worker || movesFrom(domain.service, host)) return undefined;
    return { code: "worker-hostname-elsewhere", message: `${host} is attached to Worker ${domain.service}; detach it there in Cloudflare first` };
  }

  /** Custom domains of any Worker and address records under the host, but for Cloudflare's own of its domain there. */
  function answersUnder(host: string): string[] {
    const found = [...domains].filter(([name]) => name !== host && isUnder(name, host)).map(([name, d]) => `${name} is a custom domain of Worker ${d.service}`);
    const ofWorkers = new Set([...domains.keys()]);
    for (const r of observed.under?.[host] ?? []) {
      const name = lc(r.name);
      // A custom domain with previews has a wildcard record of its own; a domain's record is told by the domain.
      const cloudflares = name === `*.${host}` ? domains.has(host) && (!!r.meta?.origin_worker_id || /^0*100:[0:]*$/.test(r.content)) : ofWorkers.has(name);
      if (["A", "AAAA", "CNAME"].includes(r.type.toUpperCase()) && !cloudflares) found.push(`DNS record ${r.type} ${name} -> ${r.content}`);
    }
    return found;
  }

  /** The base had the address on that staging Worker, and its site's file no longer does (nor is it frozen). */
  function movesFrom(service: string, host: string): boolean {
    const from = base.find((b) => stagingWorkerName(b.file.name) === service && stagingHostOf(b.file) === host)?.file.name;
    const now = desired.workers.find((w) => w.name === from);
    return from !== undefined && !now?.frozen && lc(now?.staging?.host) !== host;
  }

  function build(w: DesiredWorker, include: readonly IncludeEntry[], body: StagingBody) {
    const { host, worker } = body;
    const on = { worker: w.name };

    // 1. The Worker.
    const live = observed.workers.find((x) => x.name === worker);
    const made: string[] = [];
    if (!live) {
      const after = { name: worker, subdomain: { enabled: false, previews_enabled: false } };
      made.push(op({ ...on, kind: "worker", key: worker, action: "create", before: null, after, reason: `the staging Worker of ${w.name}, with a page that says "${PLACEHOLDER_TEXT}"; its project's pull requests are deployed to it`, phase: PHASE.make }));
    } else if (live.deployed === false) {
      made.push(op({ ...on, id: live.id, kind: "worker", key: worker, action: "update", before: { deployed: false }, after: { deployed: true }, reason: `the staging Worker of ${w.name} was made but has no code yet: it gets the page that says "${PLACEHOLDER_TEXT}"`, phase: PHASE.make }));
    } else unchanged++;

    // 2. The lock, then the public paths: they open something, so the lock comes first.
    const lock = app(host, body.app, `only devices on our WARP${body.app.policies.length > 1 ? " and the file's staging tokens" : ""} reach ${host} and the pull requests under it`, made);
    const gates = [...lock];
    for (const [key, open] of body.open) gates.push(...app(key, open, `staging.public_paths: ${key.slice(host.length)} is open to everyone on ${host} and the names under it`, [...made, ...lock]));

    // What left the file closes again before the address goes up.
    for (const a of own.filter((x) => !usedApps.has(x) && hostPart(stagingPlaceOf(x)) === host && coversOnly(x, host))) {
      usedApps.add(a);
      gates.push(remove(a, stagingPlaceOf(a), w.name, `staging.public_paths no longer has ${stagingPlaceOf(a).slice(host.length)}`, lock, PHASE.gate));
    }

    // 3. WARP. An entry someone else wrote for the same host does as well.
    const missing = body.warp.filter((h) => !hasHost(include, h));
    const reached: string[] = [];
    if (missing.length) {
      const after = missing.map((h) => ({ host: h, description: STAGING_WARP_DESCRIPTION }));
      reached.push(op({ ...on, kind: "warp-include", key: host, action: "create", before: null, after, reason: `requests to ${host} and the names under it go through WARP, or the lock would refuse our own devices`, phase: PHASE.reach, deps: [...made, ...gates] }));
    } else unchanged++;

    // 4. The address.
    const domain = domains.get(host);
    if (domain?.service === worker && domain.enabled && domain.previews_enabled) {
      unchanged++;
      return;
    }
    const zoneId = domain?.zone_id ?? observed.zones.find((z) => lc(z.name) === w.staging!.zone)?.id;
    if (!zoneId) throw new Error(`the zone of ${host} was not read; refusing to plan`);
    const moving = !!domain && domain.service !== worker;
    attaches.set(host, op({
      ...on,
      id: domain?.id,
      kind: "worker-domain",
      key: host,
      action: domain ? "update" : "create",
      before: domain ? { hostname: domain.hostname, service: domain.service, zone_id: domain.zone_id, enabled: domain.enabled, previews_enabled: domain.previews_enabled } : null,
      after: { hostname: host, service: worker, zone_id: zoneId, environment: "production", enabled: true, previews_enabled: true, ...(moving ? { override_existing_origin: true } : {}) },
      reason: moving ? `move ${host} from Worker ${domain.service} to ${worker}` : domain ? `${host} must serve Worker ${worker} and its previews` : `attach ${host} to Worker ${worker}, with a pull request each one label under it`,
      phase: PHASE.attach,
      deps: [...made, ...gates, ...reached],
      lock: JSON.stringify([body.app, ...body.open.values()]),
    }));

    /** The refs of what is planned for it: none when it is right already. */
    function app(key: string, want: StagingAppBody, reason: string, deps: readonly string[]): string[] {
      const byName = own.filter((a) => stagingPlaceOf(a) === key);
      const byPlace = own.filter((a) => !byName.includes(a) && !usedApps.has(a) && destinationsOf(a) === wantedDestinations(want));
      const found = [...byName, ...byPlace];
      const existing = found.find((a) => sameApp(a, want)) ?? found[0];
      for (const a of found) usedApps.add(a);
      const refs: string[] = [];
      if (existing && sameApp(existing, want)) unchanged++;
      else {
        const after = existing ? { ...want, policies: withPolicyIds(want.policies, (existing.policies ?? []).filter((p) => !p.reusable)) } : want;
        refs.push(op({ ...on, id: existing?.id, kind: "access-app", key, action: existing ? "update" : "create", before: existing ? appView(existing) : null, after: toJson(after), reason, phase: PHASE.gate, deps }));
      }
      // A second one goes once the first is right. Its key is its own, so that others can wait for each.
      for (const a of found) if (a !== existing) refs.push(remove(a, `${key} (duplicate ${a.id})`, w.name, `a second app for ${key}; the first one stays`, [...deps, ...refs], PHASE.gate));
      return refs;
    }
  }

  function remove(a: AccessApp, key: string, worker: string | undefined, reason: string, deps: readonly string[] = [], phase: number = PHASE.remove): string {
    return op({ worker, id: a.id, kind: "access-app", key, action: "delete", before: appView(a), after: null, reason, phase, deps });
  }

  // ---------- what no file asks for any more ----------
  /** host -> the ref of its detach. As for any hostname, only what the base file had is detached. */
  const detached = new Map<string, string>();
  for (const { file, source } of base) {
    const host = stagingHostOf(file);
    if (host === undefined) continue;
    const worker = stagingWorkerName(file.name);
    const domain = domains.get(host);
    if (!wanted.has(host) && domain?.service === worker) {
      const before = { hostname: domain.hostname, service: domain.service, zone_id: domain.zone_id, enabled: domain.enabled, previews_enabled: domain.previews_enabled };
      detached.set(host, op({ worker: file.name, id: domain.id, kind: "worker-domain", key: host, action: "delete", before, after: null, reason: `${source} no longer has the site ${host} is the staging of`, phase: PHASE.detach }));
    }
    if (!desired.workers.find((w) => w.name === file.name)?.staging && observed.workers.some((w) => w.name === worker)) {
      diagnostics.push({ level: "warning", code: "worker-staging-left", file: source, message: `Worker ${worker}, the staging of ${file.name}, is no longer needed. The tool deletes no Worker: delete it in Cloudflare` });
    }
  }

  // Frozen files too: their op then carries the Worker's name, and the engine only shows it.
  const workerOf = (host: string): string | undefined => desired.baseWorkers?.find((b) => stagingHostOf(b.file) === host)?.file.name;
  /** Why the lock of an address no file has must stay: what still answers there. */
  const answers = (host: string): string | undefined => {
    const domain = domains.get(host);
    if (domain && !detached.has(host)) return `Worker ${domain.service} still has ${host}`;
    const route = observed.workers.find((w) => w.routes.some((r) => routeReaches(r, host)));
    if (route) return `a route of Worker ${route.name} serves ${host} or a name under it`;
    const [beneath] = answersUnder(host);
    if (beneath) return beneath;
    const behind = recordsBehind(observed.records, host);
    if (!behind) return `${host} is in no zone of the account, so what answers there can't be checked`;
    const record = behind.records.find((r) => answersElsewhere(r) && r.proxied !== false);
    return record && `DNS record ${record.type} ${behind.name} -> ${record.content} answers there`;
  };

  /** host -> the ref of the removal of its WARP entries. */
  const unreached = new Map<string, string>();
  let entries = include?.length ?? 0;
  const ours = (include ?? []).filter((e): e is IncludeEntry & { host: string } => e.description === STAGING_WARP_DESCRIPTION && !!e.host);
  for (const host of new Set(ours.map((e) => lc(e.host).replace(/^\*\./, "")))) {
    if (wanted.has(host) || (domains.has(host) && !detached.has(host))) continue;
    // A lock that stays needs them: without, it would refuse our own devices as well.
    if (own.some((a) => hostPart(stagingPlaceOf(a)) === host) && answers(host)) continue;
    const before = ours.filter((e) => warpHosts(host).includes(lc(e.host))).map(({ host: h, description }) => ({ host: h, description: description! }));
    const deps = detached.has(host) ? [detached.get(host)!] : [];
    const gone = { worker: workerOf(host), kind: "warp-include" as const, key: host, before, after: null, phase: PHASE.unreach, deps };
    if (entries - before.length < 1) {
      // The list may never be left empty: that would take every device's private access away.
      const reason = `no file has ${host} any more, but nothing else is in the WARP include list, and the tool never empties it; remove the entries by hand if that is right`;
      op({ ...gone, action: "report", reason });
      diagnostics.push({ level: "warning", code: "staging-warp-last", message: reason });
      continue;
    }
    entries -= before.length;
    unreached.set(host, op({ ...gone, action: "delete", reason: `no file has ${host} any more, so WARP needn't carry it` }));
  }

  for (const a of own.filter((x) => !usedApps.has(x))) {
    const key = stagingPlaceOf(a);
    const host = hostPart(key);
    const keep = (why: string) =>
      diagnostics.push({ level: "warning", code: "worker-login-kept", message: `Access app "${a.name}" is kept: ${why}. If nothing needs it, delete it in Cloudflare` });
    if (!coversOnly(a, host)) {
      keep("it was edited and now covers more than its staging address");
      continue;
    }
    // The app of a site whose staging is held, or an address that waits for the WARP list to be readable.
    if (wanted.has(host) || !include) continue;
    const why = answers(host);
    if (why) keep(`no file asks for it, but ${why}`);
    else remove(a, key, workerOf(host), `no file has ${host} any more`, [...(detached.has(host) ? [detached.get(host)!] : []), ...(unreached.has(host) ? [unreached.get(host)!] : [])]);
  }

  // ---------- an address waits for every other app that could answer for it ----------
  for (const [host, w] of wanted) {
    if (blocked.has(host)) continue;
    const bodies = stagingBody(w.staging!, posture!, desired.account.cloudflare.service_tokens);
    const attach = ops.find((o) => refOf(o) === attaches.get(host));
    const inTheWay: string[] = [];
    for (const a of own.filter((x) => reachesStaging(x, host) && ![bodies.app, ...bodies.open.values()].some((b) => sameApp(x, b)))) {
      const fix = ops.find((o) => o.kind === "access-app" && o.ids!.id === a.id);
      if (!fix || Number(fix.ids!.phase) >= PHASE.attach) inTheWay.push(a.name ?? a.id);
      else if (attach) attach.ids!.deps = JSON.stringify([...new Set([...depsOf(attach), refOf(fix)])]);
    }
    if (!inTheWay.length) continue;
    if (attach) ops.splice(ops.indexOf(attach), 1);
    diagnostics.push({
      level: "warning", code: "hostname-taken", file: w.source, path: "hostname",
      message: `${inTheWay.map((n) => `Access app "${n}"`).join(", ")} was edited and can decide who reaches ${host}; ${attach ? "the address isn't attached" : "staging may be open to the wrong people"} until that is fixed or deleted in Cloudflare`,
    });
  }

  return { ops, unchanged, diagnostics };
}

/** A route that serves the address, or some name under it. */
const routeReaches = (route: string, host: string): boolean => servesHost(route, host) || servesHost(route, `pr-1.${host}`) || isUnder(hostPart(route), host);

/** Nothing but the staging address and names under it. */
const coversOnly = (a: AccessApp, host: string): boolean => appDestinations(a).every((d) => isUnder(hostPart(d), host));
