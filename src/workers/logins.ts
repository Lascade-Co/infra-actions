// Pure: plans the Access apps of Workers: one per hostname and path, a staff login on each Worker's
// workers.dev name, and the account's one previews login. It fails closed: a login is deleted only
// when nothing it protects is served any more, and a Worker with a login problem is held.

import { appDestinations, isLink, isOwnedWorkerApp, lc, samePolicies, sameWebApp, withPolicyIds, type WebAppBody } from "../cloudflare/bodies.js";
import type { AccessApp } from "../cloudflare/types.js";
import type { DesiredAccess, DesiredState } from "../core/desired.js";
import type { Diagnostic } from "../core/diagnostics.js";
import type { Json, PlanOp } from "../core/plan.js";
import { desiredAccess } from "../core/values.js";
import { ALL_PREVIEWS, PREVIEWS_APP_NAME, previewsAppBody, workerAppBody } from "./bodies.js";
import { resolveWorkerWho } from "./desired.js";
import type { LiveWorker, WorkersObserved } from "./observe.js";
import { PHASE } from "./phase.js";

export interface LoginInput {
  desired: DesiredState;
  observed: WorkersObserved;
  /** Hostnames this plan detaches (a worker-domain delete op), lowercase. */
  detaching: ReadonlySet<string>;
  /** "error" when the pull request introduces it and the Worker isn't frozen, else "warning". */
  level(worker: string, hostname?: string): "error" | "warning";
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
  /** The rules that make an app: all but a root open to everyone. */
  rules: DesiredAccess[];
  isDev: boolean;
  /** A droplet caller's address isn't known yet. */
  pending: boolean;
  /** "access-app <key>" of the creates and updates planned for it. */
  building: string[];
}

const PREVIEWS_KEY = "all previews";
const STAFF_ROOT = desiredAccess([{ path: "/", who: ["staff"] }]);

const toJson = (x: unknown): Json => JSON.parse(JSON.stringify(x)) as Json;
const nameOf = (a: AccessApp) => a.name ?? a.id;

/** The host of a destination or a route pattern, which may start with a scheme. */
const hostOf = (s: string) => lc(s).replace(/^[a-z*]+:\/\//, "").split("/")[0]!;

/** `pattern` is the host, or a wildcard that covers it (`*` stands for any characters, dots too). */
const coversHost = (pattern: string, host: string): boolean =>
  new RegExp(`^${pattern.split("*").map((s) => s.replace(/[^a-z0-9-]/g, "\\$&")).join(".*")}$`).test(host);

const hasDestination = (a: AccessApp, type: string, workerId?: string): boolean =>
  // Cloudflare's worker destinations carry a worker_id, which AccessApp leaves out.
  (a.destinations ?? []).some((d) => d.type === type && (!workerId || (d as { worker_id?: string }).worker_id === workerId));

const isPreviewsApp = (a: AccessApp): boolean =>
  isOwnedWorkerApp(a) && (a.name === PREVIEWS_APP_NAME || (hasDestination(a, ALL_PREVIEWS) && !appDestinations(a).length));

/** The one host or host/path a login of the tool's is for; undefined when it was edited to cover anything else. */
function placeOf(a: AccessApp): string | undefined {
  const all = appDestinations(a);
  return all.length === 1 && !hostOf(all[0]!).includes("*") ? all[0] : undefined;
}

/** An app as the plan shows it: the fields of the body that replaces it. */
const appView = (a: AccessApp): Json =>
  toJson({
    name: a.name,
    type: a.type,
    ...(appDestinations(a).length ? { domain: appDestinations(a).join(", ") } : { destinations: a.destinations ?? [] }),
    app_launcher_visible: a.app_launcher_visible,
    session_duration: a.session_duration,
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
  body?: object;
  worker?: string;
  pending?: boolean;
  deps?: string[];
}): PlanOp {
  return {
    provider: "cloudflare",
    module: "workers",
    kind: "access-app",
    key: o.key,
    action: o.action,
    before: o.existing ? appView(o.existing) : null,
    after: o.body ? toJson(o.body) : null,
    reason: o.reason,
    ...(o.worker ? { worker: o.worker } : {}),
    ...(o.pending ? { pending: true } : {}),
    ids: {
      phase: String(o.phase),
      ...(o.existing ? { id: o.existing.id } : {}),
      ...(o.deps?.length ? { deps: JSON.stringify(o.deps) } : {}),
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

  const files = [...desired.workers, ...(desired.baseWorkers ?? []).map((b) => ({ name: b.file.name, source: b.source }))];
  const report = (level: Diagnostic["level"], code: string, message: string, worker?: string) => {
    const file = files.find((w) => w.name === worker)?.source;
    diagnostics.push({ level, code, message, ...(file ? { file } : {}) });
  };

  // The tool's logins by place. Every other app is a conflict wherever it covers a wanted hostname,
  // also one of the tool's that was edited to cover more than one place.
  const own = new Map<string, AccessApp[]>();
  const foreign: AccessApp[] = [];
  for (const a of observed.apps) {
    const place = isOwnedWorkerApp(a) && !isPreviewsApp(a) ? placeOf(a) : undefined;
    if (place) own.set(place, [...(own.get(place) ?? []), a]);
    else foreign.push(a);
  }

  const sites = new Map<string, Site>();
  for (const w of desired.workers) {
    const live = observed.workers.find((x) => x.name === w.name);
    const add = (host: string, access: DesiredAccess[], isDev: boolean) => {
      const site: Site = { worker: w.name, host, rules: access.filter((a) => a.norm !== "" || !a.everyone), isDev, pending: false, building: [] };
      sites.set(host, site);
      planSite(site, live);
    };
    for (const h of w.hosts) add(lc(h.hostname), h.access, false);
    // A Worker that doesn't exist is the hostname planner's to report.
    if (live) add(lc(live.devHost), STAFF_ROOT, true);
  }

  function planSite(site: Site, live: LiveWorker | undefined) {
    const { worker, host } = site;
    const taken = foreign.filter((a) => appDestinations(a).some((d) => coversHost(hostOf(d), host)) || (live && hasDestination(a, "worker", live.id)));
    if (taken.length) {
      held.add(worker);
      report(
        site.isDev ? input.level(worker) : input.level(worker, host),
        "hostname-taken",
        `${host} is already covered by ${taken.map((a) => `Access app "${nameOf(a)}"`).join(", ")}, which this tool didn't create for it. Nothing changes for Worker ${worker} until that app is removed${site.isDev ? "" : " or the hostname is taken out of the file"}.`,
        worker,
      );
      return;
    }

    const builds: Array<Parameters<typeof appOp>[0]> = [];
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
      const body = workerAppBody(kind, host, rule.path, resolved.who, staffPolicyId);
      const existing = own.get(key)?.[0];
      if (existing && sameWebApp(existing, body, key)) {
        unchanged++;
        continue;
      }
      site.building.push(`access-app ${key}`);
      builds.push({
        action: existing ? "update" : "create",
        key,
        // Paths open without a login come first, so that a login on "/" never covers them in between.
        phase: kind === "exception" ? PHASE.open : PHASE.gate,
        reason: site.isDev
          ? `staff login on the workers.dev name of Worker ${worker}`
          : kind === "site"
            ? `access "/": who may reach the whole of ${host}`
            : kind === "admin"
              ? `access: the path ${key} needs a login`
              : `access: the path ${key} is open without a login (everyone, service tokens, IP ranges or droplet callers)`,
        ...(existing ? { existing } : {}),
        body: existing ? keepPolicyIds(body, existing) : body,
        worker,
      });
    }
    ops.push(...builds.map((b) => appOp({ ...b, pending: site.pending })));
  }

  // ---------- logins no file asks for ----------

  const devHosts = new Map(observed.workers.map((w) => [lc(w.devHost), w.name]));
  const domains = new Map(observed.domains.map((d) => [lc(d.hostname), d.service]));
  /** The Worker that still answers on `host` after this plan. */
  const servedBy = (host: string): string | undefined =>
    devHosts.get(host) ??
    (detaching.has(host) ? undefined : domains.get(host)) ??
    observed.workers.find((w) => w.routes.some((r) => coversHost(hostOf(r), host)))?.name;
  /** The Worker of a hostname no file lists: the base file's, else the one it is attached to. A devHost starts with its Worker's name. */
  const workerOf = (host: string): string | undefined =>
    desired.baseWorkers?.find((b) => b.file.hostnames.some((h) => lc(h) === host))?.file.name ??
    domains.get(host) ??
    (host.endsWith(".workers.dev") ? files.find((w) => w.name === host.split(".")[0])?.name : undefined);

  for (const [key, apps] of own) {
    const host = hostOf(key);
    const site = sites.get(host);
    if (site) {
      const wanted = site.rules.some((r) => host + r.norm === key);
      // A second login goes only once the first is right, in a later run: ops that share a key count
      // as one dependency, so its delete would block itself and the hostname's attach.
      if (wanted && site.building.includes(`access-app ${key}`)) continue;
      for (const existing of wanted ? apps.slice(1) : apps) {
        const reason = wanted ? `a second login for ${key}; the first one stays` : `no access rule asks for a login of its own on ${key} any more`;
        // After the hostname's new logins: if one of them fails, this one still protects its path.
        ops.push(appOp({ action: "delete", key, phase: PHASE.remove, reason, existing, worker: site.worker, pending: site.pending, deps: site.building }));
      }
      continue;
    }
    const server = servedBy(host);
    if (server) {
      const fix = devHosts.has(host) ? "Give the Worker a file, or delete the Worker" : "List the hostname in a Worker file, or detach it by hand";
      report("warning", "worker-login-kept", `the login on ${key} is kept: no file asks for it, but Worker ${server} still has ${host}. ${fix}.`, server);
      continue;
    }
    const detached = detaching.has(host);
    const worker = workerOf(host);
    const reason = detached ? `${host} is detached from its Worker, so its login on ${key} goes after it` : `no Worker answers on ${host} any more, so its login on ${key} is not needed`;
    for (const existing of apps) {
      ops.push(appOp({ action: "delete", key, phase: PHASE.remove, reason, existing, ...(worker ? { worker } : {}), ...(detached ? { deps: [`worker-domain ${host}`] } : {}) }));
    }
  }
  for (const a of foreign) {
    if (!isOwnedWorkerApp(a) || isPreviewsApp(a)) continue;
    report("warning", "worker-login-kept", `Access app "${nameOf(a)}" is kept: it was edited and no longer covers exactly one hostname or path. Fix or delete it by hand.`);
  }

  planPreviews();

  function planPreviews() {
    const [existing, ...extra] = observed.apps.filter(isPreviewsApp);
    if (!desired.account.cloudflare.protect_worker_previews) {
      if (existing) {
        const reason = "protect_worker_previews is off, but the login on all Worker previews is kept; delete the app by hand to open them";
        ops.push(appOp({ action: "report", key: PREVIEWS_KEY, phase: PHASE.remove, reason, existing }));
      }
      return;
    }
    const other = observed.apps.find((a) => !isPreviewsApp(a) && hasDestination(a, ALL_PREVIEWS));
    if (other) {
      diagnostics.push({
        level: "error",
        code: "worker-previews-taken",
        file: "account.yaml",
        path: "cloudflare.protect_worker_previews",
        message: `Access app "${nameOf(other)}" already covers all Worker previews and this tool didn't create it for that; remove that destination from it, or turn protect_worker_previews off`,
      });
      return;
    }
    const body = previewsAppBody(staffPolicyId);
    const same =
      existing?.name === body.name &&
      !appDestinations(existing).length &&
      existing.destinations?.length === 1 &&
      hasDestination(existing, ALL_PREVIEWS) &&
      samePolicies(existing.policies, body.policies);
    if (same) unchanged++;
    else {
      const reason = "protect_worker_previews: one staff login on every Worker preview in the account";
      ops.push(appOp({ action: existing ? "update" : "create", key: PREVIEWS_KEY, phase: PHASE.gate, reason, ...(existing ? { existing } : {}), body }));
    }
    // As for a hostname's: a second one goes only once the first is right.
    for (const e of same ? extra : []) {
      ops.push(appOp({ action: "delete", key: PREVIEWS_KEY, phase: PHASE.remove, reason: "a second login for all previews; the first one stays", existing: e }));
    }
  }

  const waitFor = new Map([...sites.values()].filter((s) => !s.isDev && s.building.length && !held.has(s.worker)).map((s) => [s.host, s.building]));
  return { ops: ops.filter((o) => !o.worker || !held.has(o.worker)), unchanged, diagnostics, held, waitFor };
}
