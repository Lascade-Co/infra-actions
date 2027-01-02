// Pure planning of the Workers' hostnames: what to attach, move and detach, and the problems that
// stop it. The logins come from the login planner, passed in; planWorkers joins the two.
//
// A custom domain can't carry an ownership marker, so nothing is guessed: a hostname is detached
// only when the base file listed it, no Worker file lists it now and it is attached to that same
// Worker. A problem is an error on the pull request that introduces it and a warning after, since an
// error on main would block every other change. Either way its Worker is held: it gets no op this run.

import { lc } from "../cloudflare/bodies.js";
import type { DesiredState } from "../core/desired.js";
import type { Diagnostic } from "../core/diagnostics.js";
import type { Json, ModulePlan, PlanOp, RunMode } from "../core/plan.js";
import { desiredWorkers, type DesiredWorker } from "./desired.js";
import { depsOf, refOf } from "./deps.js";
import { hostPart, servesHost } from "./hosts.js";
import { planKeys } from "./keys.js";
import { loginGroups } from "./shared-logins.js";
import { asksForLogins } from "./take-over.js";
import { planLogins } from "./logins.js";
import { fileHosts, stagingHostOf, stagingWorkerName } from "./names.js";
import { appsOverPreviews } from "./previews.js";
import { answersElsewhere, onlyPlaceholder, recordsBehind, type WorkerDomain, type WorkersObserved } from "./observe.js";
import { PHASE } from "./phase.js";
import { givenUpSecondNames, placeholderBody } from "./second-names.js";
import { anyComing, waitingLogins, withComingKeys } from "./waiting-logins.js";
import { lockWrong, planStaging, stagingPlaces } from "./staging.js";
import { givesUp, withoutTakenSiblings } from "./siblings.js";

/** Warnings about a Worker's file that don't hold the Worker. */
const NOT_HOLDING = new Set(["worker-login-kept", "web-login-page-gone", "worker-previews-off", "worker-second-name-lost", "worker-login-taken-over", "worker-login-audience", "claude-connector-off", "worker-login-second-audience", "worker-login-second-later", "worker-login-edited"]);

/** Where these files want a login of its own: host or host/path, the key of its op. A root open to everyone has none. */
const loginPlaces = (workers: readonly DesiredWorker[]): Set<string> =>
  new Set(workers.flatMap((w) => w.hosts.flatMap((h) => h.access.filter((a) => a.norm !== "" || !a.everyone).map((a) => lc(h.hostname) + a.norm))));

/**
 * Whether this pull request makes a login unneeded: an unfrozen base file wanted one at that place
 * and the head doesn't, or it is on the workers.dev name of a Worker whose unfrozen file is removed
 * (the Worker is gone by then, so its name is all there is to go by).
 */
function causedLoginDelete(desired: DesiredState): (key: string) => boolean {
  const base = (desired.baseWorkers ?? []).filter((w) => !w.file.frozen);
  const before = loginPlaces(desiredWorkers({ account: desired.account, profiles: {}, monitoringProfiles: {}, agentReleases: {}, droplets: [], workers: base }));
  const now = loginPlaces(desired.workers);
  const inHead = new Set(desired.workers.map((w) => w.name));
  const removed = new Set(base.map((w) => w.file.name).filter((name) => !inHead.has(name)));
  for (const { file } of base) for (const place of file.hostname === undefined ? [] : stagingPlaces({ host: stagingHostOf(file)!, publicPaths: file.staging?.public_paths ?? [] })) before.add(place);
  for (const w of desired.workers) for (const place of w.staging ? stagingPlaces(w.staging) : []) now.add(place);
  return (op) => {
    const key = op.replace(/ \(step \d+\)$/, "");
    return (before.has(key) && !now.has(key)) || (key.endsWith(".workers.dev") && removed.has(key.split(".")[0]!));
  };
}

/**
 * What the delete guard counts as one. What comes with a site without being listed in its file (the other of www and
 * bare, and all of its staging, with their logins and WARP entries) counts once per site; anything else counts by itself.
 */
function guardUnits(desired: DesiredState, staging: readonly PlanOp[]): (ops: readonly PlanOp[]) => number {
  const site = new Map<string, string>();
  for (const { file } of desired.baseWorkers ?? []) {
    for (const h of fileHosts(file, desired.account.cloudflare.zones)) if (h.implied) site.set(lc(h.hostname), file.name);
    const host = stagingHostOf(file);
    if (host) site.set(host, file.name);
  }
  const ofStaging = new Set(staging);
  return (ops) => new Set(ops.map((op) => {
    const host = hostPart(op.key.replace(/ \(duplicate .*\)$/, ""));
    return site.get(host) ?? (ofStaging.has(op) ? host : op);
  })).size;
}

export function planWorkers(wanted: DesiredState, observed: WorkersObserved, mode: RunMode, logins: typeof planLogins = planLogins): ModulePlan {
  const { desired, left, notes } = withoutTakenSiblings(wanted, observed);
  const head = new Map(desired.workers.map((w) => [w.name, w]));
  const base = new Map((desired.baseWorkers ?? []).map((w) => [w.file.name, w]));
  const live = new Set(observed.workers.map((w) => w.name));
  const domains = new Map(observed.domains.map((d) => [lc(d.hostname), d]));
  /** Every hostname a Worker file stands for now, those left alone too: none of them is detached. */
  const listed = new Set(wanted.workers.flatMap((w) => w.hosts.map((h) => lc(h.hostname))));

  const baseNames = (worker: string): string[] => {
    const file = base.get(worker)?.file;
    return file ? fileHosts(file, desired.account.cloudflare.zones).map((h) => lc(h.hostname)) : [];
  };
  const headLists = (worker: string, hostname: string) => !!head.get(worker)?.hosts.some((h) => lc(h.hostname) === hostname);
  const baseLists = (worker: string, hostname: string) => !!baseNames(worker).includes(hostname);
  /** By its file, or by its base file when it has none any more (as the engine freezes). */
  const isFrozen = (worker: string) => head.get(worker)?.frozen ?? base.get(worker)?.file.frozen ?? false;
  /** New to the tool: the base has no file for it, or a frozen one. Never without a base. */
  const isNew = (worker: string) => !!desired.baseWorkers && (base.get(worker)?.file.frozen ?? true);
  const level = (worker: string, hostname?: string): "error" | "warning" => {
    const h = lc(hostname);
    const introduced = isNew(worker) || (!!desired.baseWorkers && h !== "" && headLists(worker, h) && !baseLists(worker, h));
    return introduced && !isFrozen(worker) ? "error" : "warning";
  };

  /** For a problem with the hostname's previews: also introduced by adding it to `previews`, or taking it out. */
  const previewsLevel = (worker: string, h: string): "error" | "warning" => {
    const before = base.get(worker);
    const was = !!before?.file.previews?.some((p) => lc(p) === h);
    const is = !!head.get(worker)?.hosts.some((x) => x.previews && lc(x.hostname) === h);
    return before && was !== is && !isFrozen(worker) ? "error" : level(worker, h);
  };

  const ops: PlanOp[] = [];
  const diagnostics: Diagnostic[] = mode === "drift" ? [...notes] : [];
  const held = new Set<string>();
  let unchanged = 0;

  // A second name that something else has gets its login only once it is free, maybe long after this change.
  for (const w of mode === "drift" ? [] : wanted.workers.filter((x) => asksForLogins(wanted, x))) {
    for (const h of w.hosts.filter((x) => left.has(lc(x.hostname)) && loginGroups(x.access).some((g) => g.length > 1))) {
      diagnostics.push({
        level: "info", code: "worker-login-second-later", file: w.source, path: h.path,
        message: `${h.hostname} is taken (${left.get(lc(h.hostname))}); when it is free, infra adds a second login there for the same paths, with another audience id. A service that checks the id has to accept both by then`,
      });
    }
  }

  const hold = (worker: string, d: Diagnostic) => {
    diagnostics.push(d);
    held.add(worker);
  };
  const add = (op: Pick<PlanOp, "key" | "action" | "after" | "reason"> & { worker: string }, phase: number, domain?: WorkerDomain) => {
    const before: Json = domain
      ? { hostname: domain.hostname, service: domain.service, zone_id: domain.zone_id, enabled: domain.enabled, previews_enabled: domain.previews_enabled }
      : null;
    ops.push({ provider: "cloudflare", module: "workers", kind: "worker-domain", ...op, before, ids: { ...(domain ? { id: domain.id } : {}), phase: String(phase) } });
  };

  const previewDomain = (d: WorkerDomain, worker: string) =>
    `${lc(d.hostname)} serves previews of Worker ${d.service}, which ${
      d.enabled && d.service === worker
        ? head.get(worker)?.staging
          ? "belong on its staging address instead: turn Preview off for the domain in Cloudflare first"
          : "its file doesn't ask for: list the hostname under previews, or turn Preview off for it in Cloudflare first"
        : "is supported only beside production, on a hostname of the same Worker's file; remove it in Cloudflare first"
    }`;

  // 1. What the files ask for.
  for (const w of desired.workers) {
    if (!live.has(w.name)) {
      hold(w.name, {
        level: level(w.name),
        code: "worker-not-found",
        file: w.source,
        path: "name",
        message: `no Worker named ${w.name} exists in Cloudflare; deploy it first, or correct the name`,
      });
      continue;
    }

    if (!observed.workers.find((x) => x.name === w.name)?.devHost) {
      hold(w.name, {
        level: level(w.name),
        code: "worker-no-dev-name",
        file: w.source,
        path: "name",
        message: `Cloudflare doesn't say what the workers.dev name of Worker ${w.name} is, so its login can't be planned; nothing changes for this Worker`,
      });
    }

    w.hosts.forEach(({ hostname, zone, previews, path, implied }) => {
      const h = lc(hostname);
      const problem = (code: string, message: string) => hold(w.name, { level: level(w.name, h), code, file: w.source, path, message });
      const domain = domains.get(h);
      if (implied && domain?.service === w.name) {
        unchanged++;
        return;
      }
      // First of all: a move or an update would turn the preview domain into a production one.
      if (domain?.previews_enabled && !(previews && domain.enabled && domain.service === w.name)) {
        hold(w.name, { level: previewsLevel(w.name, h), code: "worker-preview-domain", file: w.source, path, message: previewDomain(domain, w.name) });
        return;
      }
      if (previews) {
        const over = appsOverPreviews(observed, w.name, h);
        if (over.length) {
          hold(w.name, {
            level: previewsLevel(w.name, h),
            code: "worker-previews-open",
            file: w.source,
            path: "previews",
            message: `previews under ${h} may not get the staff login: ${over.map((a) => `Access app "${a.name ?? a.id}"`).join(", ")} can decide who reaches them instead. Remove or narrow that app, or take ${h} out of previews`,
          });
        }
        // Never switched on from here: that would write to a domain that serves production.
        if (domain?.service === w.name && domain.enabled && !domain.previews_enabled) {
          diagnostics.push({
            level: "warning",
            code: "worker-previews-off",
            file: w.source,
            path: "previews",
            message: `${h} is listed under previews but its custom domain has them off; turn Preview on for it in Cloudflare (Worker ${w.name}, Domains), or take it out of previews`,
          });
        }
      }

      const patterns = [...new Set(observed.workers.flatMap((x) => x.routes).filter((p) => servesHost(p, h)))];
      if (patterns.length) {
        problem("worker-hostname-route", `${h} is served by a Worker route (${patterns.join(", ")}); remove the route first, so that only the custom domain serves it`);
      }

      const body = (zoneId: string) => ({ hostname: h, service: w.name, zone_id: zoneId, environment: "production", enabled: true, previews_enabled: false });
      if (!domain) {
        const zoneId = observed.zones.find((z) => lc(z.name) === zone)?.id;
        const records = observed.records[hostname];
        if (!zoneId || !records) throw new Error(`the zone or DNS records of ${h} were not read; refusing to plan`);
        // Only for a name the file doesn't list: a record that only the zone's rules can answer for, which the attach replaces.
        const placeholder = implied && onlyPlaceholder(records);
        const taken = placeholder ? [] : records.filter(answersElsewhere);
        if (taken.length) {
          problem(
            "hostname-taken",
            `${h} is already used in Cloudflare by something the tool didn't create (${taken.map((r) => `DNS record ${r.type} ${h} -> ${r.content}`).join("; ")}). Pick another name, or remove that record first.`,
          );
        }
        // No override_existing_origin: Cloudflare then refuses a name attached after this plan.
        const instead = placeholder
          ? ` in place of its proxied placeholder record (${placeholder.type} ${h} -> ${placeholder.content}). Check the zone's rules for this name, which the tool neither reads nor changes. Make sure the site redirects this name to its main address itself`
          : "";
        // The field is Wrangler's, and not in the published schema of this request: apply.ts says what if it isn't honoured.
        const after = { ...body(zoneId), ...(placeholder ? { override_existing_dns_record: true } : {}) };
        add({ key: h, action: "create", after, reason: `attach ${h} to Worker ${w.name}${instead}`, worker: w.name }, PHASE.attach);
        if (placeholder) ops.at(-1)!.ids!.placeholder = placeholder.id;
      } else if (domain.service !== w.name) {
        const from = domain.service;
        if (!givesUp(desired, from, h)) {
          const inItsFile = head.has(from) && (headLists(from, h) || baseLists(from, h));
          problem(
            "worker-hostname-elsewhere",
            `${h} is attached to Worker ${from}; detach it there in Cloudflare first${inItsFile ? `, or move it by removing it from workers/${from}.yaml in the same pull request (neither version of that file may be frozen)` : ""}`,
          );
          return;
        }
        const after = { ...body(domain.zone_id), override_existing_origin: true };
        add({ key: h, action: "update", after, reason: `move ${h} from Worker ${from} to ${w.name}`, worker: w.name }, PHASE.attach, domain);
      } else if (!domain.enabled) {
        add({ key: h, action: "update", after: body(domain.zone_id), reason: `${h} is attached to Worker ${w.name} but switched off`, worker: w.name }, PHASE.attach, domain);
      } else {
        unchanged++;
      }
    });

    // 2. What is attached to the Worker but not in its file.
    for (const [h, domain] of domains) {
      if (domain.service !== w.name || headLists(w.name, h) || left.has(h)) continue;
      if (domain.previews_enabled) hold(w.name, { level: level(w.name, h), code: "worker-preview-domain", file: w.source, message: previewDomain(domain, w.name) });
      if (domain.previews_enabled && !domain.enabled) continue;
      const unlisted: Omit<Diagnostic, "level"> = {
        code: "worker-hostname-unlisted",
        file: w.source,
        message: `${h} is attached to Worker ${w.name} but is not in its file; add it to ${w.staging ? "proxies" : "hostnames"}, or detach it in Cloudflare`,
      };
      if (mode === "drift") diagnostics.push({ level: "warning", ...unlisted });
      else if (isNew(w.name)) hold(w.name, { level: level(w.name), ...unlisted });
    }
  }

  // 3. What the pull request removes.
  for (const { file, source } of base.values()) {
    if (!head.has(file.name) && live.has(file.name)) {
      hold(file.name, {
        level: file.frozen ? "warning" : "error",
        code: "removed-worker-exists",
        file: source,
        message: `the file is removed but Worker ${file.name} still exists; delete the Worker in Cloudflare first, or keep the file`,
      });
    }
    if (file.frozen) continue;
    for (const h of baseNames(file.name)) {
      const domain = domains.get(h);
      if (listed.has(h) || domain?.service !== file.name) continue;
      add({ key: h, action: "delete", after: null, reason: `${h} was removed from ${source}${h === lc(file.hostname) && head.has(file.name) ? "; it has no record of its own then, so no rule of the zone works there" : ""}`, worker: file.name }, PHASE.detach, domain);
    }
  }

  // Nor may a second name end without a record while its site stays (second-names.ts).
  for (const { host, zone, worker, earlier } of givenUpSecondNames(wanted, live)) {
    const domain = domains.get(host);
    const detach = ops.find((op) => op.action === "delete" && op.key === host);
    const behind = recordsBehind(observed.records, host);
    const zoneId = observed.zones.find((z) => lc(z.name) === zone)?.id;
    if ((domain && !detach) || !zoneId || !behind || behind.records.some(answersElsewhere)) continue;
    const after = placeholderBody(host);
    if (earlier) {
      diagnostics.push({
        level: "warning", code: "worker-second-name-lost", file: head.get(worker)!.source,
        message: `Worker ${stagingWorkerName(worker)} exists, though the file has no hostname, and ${host} has no record. If the site gave ${host} up and a rule of the zone, such as a redirect, should work there, add a proxied ${after.type} record ${host} -> ${after.content} by hand. If not, delete Worker ${stagingWorkerName(worker)}, if nothing else uses it`,
      });
      continue;
    }
    if (detach) detach.reason += `; a proxied placeholder record (${after.type} ${host} -> ${after.content}) takes its place, so that a rule of the zone, such as a redirect, still works there`;
    ops.push({
      provider: "cloudflare", module: "workers", kind: "dns-record", key: `${after.type} ${host}`, action: "create", before: null, after, worker,
      reason: `${host} has no record ${detach ? "once" : "now that"} it is detached: a proxied placeholder keeps the zone's rules, such as a redirect, working there`,
      ids: { phase: String(PHASE.keep), zone: zoneId, ...(detach ? { deps: JSON.stringify([refOf(detach)]) } : {}) },
    });
  }

  // 4. The logins, then what each op waits for.
  const detaching = new Set(ops.filter((op) => op.action === "delete" && !held.has(op.worker!)).map((op) => op.key));
  const login = logins({ desired, observed, detaching, level, mode });
  diagnostics.push(...login.diagnostics);
  for (const worker of login.held) held.add(worker);
  const staging = planStaging(desired, observed, mode);
  const loginRefs = new Map(login.ops.map((op) => [refOf(op), op]));
  for (const op of ops) {
    if (op.kind === "dns-record") continue;
    const waits = op.action === "delete" ? [] : (login.waitFor.get(op.key) ?? []);
    if (!waits.length) continue;
    op.ids = { ...op.ids, deps: JSON.stringify(waits) };
    // Apply is given no pending op and would block the attach for the missing dep: it waits as well.
    if (waits.some((ref) => loginRefs.get(ref)?.pending)) op.pending = true;
  }

  // 5. A held Worker's ops go, and with them any op that waits for one: apply would block it for the
  // missing dep, so the plan shouldn't show it.
  const all = [...login.ops, ...ops, ...staging.ops];
  // A login that only shuts what is open to everyone goes up all the same.
  const isHeld = (op: PlanOp) => !!op.worker && held.has(op.worker) && !op.ids?.protects;
  const dropped = new Set(all.filter(isHeld).map(refOf));
  const changesHeld: Diagnostic[] = [];
  // An older problem is a warning, so without this the pull request would pass and its change not happen.
  for (const op of [...ops.filter((o) => o.kind !== "dns-record"), ...staging.ops.filter((o) => o.kind === "worker-domain" && o.action === "delete")]) {
    const worker = op.worker!;
    // Detaches are planned only from the base, so one is always this pull request's.
    const asked = op.action === "delete" ? !isFrozen(worker) : level(worker, op.key) === "error";
    if (!asked || !isHeld(op)) continue;
    const source = head.get(worker)?.source ?? base.get(worker)!.source;
    const holding = diagnostics.filter((d) => d.file === source && !NOT_HOLDING.has(d.code));
    if (holding.some((d) => d.level === "error")) continue; // it fails the pull request already
    const verb = op.action === "delete" ? "detached" : op.action === "create" ? "attached" : domains.get(op.key)?.service === worker ? "switched on" : "moved";
    // In an apply, a sign-in without its provider is this Worker's own business. An attach is planned again in every run.
    const ownBusiness = mode !== "check" && holding.every((d) => d.code === "claude-connector-provider");
    if (ownBusiness && op.action !== "delete" && verb !== "moved") continue;
    changesHeld.push({
      level: ownBusiness ? "warning" : "error",
      code: "worker-change-held",
      file: source,
      message: `${op.key} can't be ${verb}: nothing of Worker ${worker} changes until this is fixed: ${[...new Set(holding.map((d) => `${d.code} (${d.message})`))].join("; ")}. Fix it first${op.action === "delete" || verb === "moved" ? ": once this is merged, no later run makes this change" : ""}`,
    });
  }
  diagnostics.push(...changesHeld, ...staging.diagnostics);
  // Staging that is up behind a lock that is wrong or gone, which the held Worker keeps from being repaired.
  for (const op of staging.ops) {
    const wrong = isHeld(op) && op.kind === "access-app" && (op.action === "update" || (op.action === "create" && domains.get(hostPart(op.key))?.service === head.get(op.worker!)?.staging?.worker));
    if (wrong) diagnostics.push(lockWrong(op.key, `nothing of Worker ${op.worker} changes until its problems above are fixed`, head.get(op.worker!)?.source));
  }
  let kept = all.filter((op) => !isHeld(op) && !depsOf(op).some((ref) => dropped.has(ref)));

  // 6. The delete guard. Only what this pull request causes can fail it: any other login delete is a
  // leftover, planned again on every run, and an error would block every later pull request. A
  // frozen Worker's deletes don't count: apply skips them.
  const max = desired.account.cloudflare.guards.max_worker_deletes;
  const isCaused = causedLoginDelete(wanted);
  const deletes = kept.filter((op) => op.action === "delete" && !(op.worker && isFrozen(op.worker)));
  const leftovers = new Set(deletes.filter((op) => (op.kind === "access-app" || op.kind === "warp-include") && !isCaused(op.key)));
  const count = guardUnits(desired, staging.ops);
  const causing = deletes.filter((op) => !leftovers.has(op));
  const caused = count(causing);
  if (caused > max) {
    diagnostics.push({
      level: "error",
      code: "worker-delete-guard",
      message: `this pull request would detach hostnames and delete logins of Workers ${caused} times in all (more than guards.max_worker_deletes=${max}${caused < causing.length ? "; what comes with a site's hostname, such as its staging, counts once" : ""}); nothing is applied. If this is intended, raise cloudflare.guards.max_worker_deletes in account.yaml in its own pull request`,
    });
  } else if (count(deletes) > max) {
    kept = kept.map((op) =>
      leftovers.has(op) ? { ...op, action: "report", heldAction: "delete", reason: `${op.reason}; not deleted: over guards.max_worker_deletes=${max}` } : op,
    );
    diagnostics.push({
      level: "warning",
      code: "worker-leftover-logins",
      message: `${leftovers.size} Worker logins are no longer needed, but deleting them would go over guards.max_worker_deletes=${max}, so they are kept. An admin should delete them in Cloudflare, or raise cloudflare.guards.max_worker_deletes in account.yaml`,
    });
  }

  // 7. The keys. No problem of a live site holds them, and the guard doesn't count one that goes: no list needs it.
  const keys = planKeys(desired, observed, new Map(kept.flatMap((op) => (op.kind === "worker" ? [[op.key, refOf(op)] as const] : []))));
  kept.push(...keys.ops);
  if (anyComing(desired.workerKeys)) {
    const later = logins({ desired: { ...desired, workerKeys: withComingKeys(desired.workerKeys) }, observed, detaching, level, mode });
    kept.push(...waitingLogins(login.ops, later.ops).filter((op) => !isHeld(op)));
  }
  diagnostics.push(...keys.diagnostics);

  const phaseOf = (op: PlanOp) => Number(op.ids?.phase ?? 0);
  return { module: "workers", ops: kept.sort((a, b) => phaseOf(a) - phaseOf(b)), unchanged: unchanged + login.unchanged + staging.unchanged + keys.unchanged, diagnostics };
}
