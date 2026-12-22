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
import type { WorkerDomain, WorkersObserved } from "./observe.js";
import { PHASE } from "./phase.js";

interface LoginInput {
  desired: DesiredState;
  observed: WorkersObserved;
  /** Hostnames this plan detaches (a worker-domain delete op), lowercase. */
  detaching: ReadonlySet<string>;
  /** "error" when the pull request introduces it and the Worker isn't frozen, else "warning". */
  level(worker: string, hostname?: string): "error" | "warning";
}

interface LoginPlan {
  ops: PlanOp[];
  unchanged: number;
  diagnostics: Diagnostic[];
  /** Workers with a login problem: planWorkers drops every op of theirs, logins and hostnames alike. */
  held: ReadonlySet<string>;
  /** Hostname -> "access-app <key>" of every login op planned for it this run (what its attach op must wait for). */
  waitFor: ReadonlyMap<string, string[]>;
}

export const noLogins = (_: LoginInput): LoginPlan => ({ ops: [], unchanged: 0, diagnostics: [], held: new Set(), waitFor: new Map() });

/** Record types that send a name's traffic somewhere; MX, TXT and the rest live beside a custom domain. */
const ADDRESS_TYPES = new Set(["A", "AAAA", "CNAME"]);

/** The host part of a route pattern (scheme and path ignored) covers the hostname; "*" matches any characters. */
function routeServes(pattern: string, hostname: string): boolean {
  const host = lc(pattern).replace(/^[^/]*:\/\//, "").split("/")[0]!;
  const parts = host.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${parts.join(".*")}$`).test(hostname);
}

const refOf = (op: PlanOp) => `${op.kind} ${op.key}`;
const depsOf = (op: PlanOp): string[] => (op.ids?.deps ? (JSON.parse(op.ids.deps) as string[]) : []);

export function planWorkers(desired: DesiredState, observed: WorkersObserved, mode: RunMode, logins: (i: LoginInput) => LoginPlan = noLogins): ModulePlan {
  const head = new Map(desired.workers.map((w) => [w.name, w]));
  const base = new Map((desired.baseWorkers ?? []).map((w) => [w.file.name, w]));
  const live = new Set(observed.workers.map((w) => w.name));
  const domains = new Map(observed.domains.map((d) => [lc(d.hostname), d]));
  /** Every hostname a Worker file lists now. */
  const listed = new Set(desired.workers.flatMap((w) => w.hosts.map((h) => lc(h.hostname))));

  const headLists = (worker: string, hostname: string) => !!head.get(worker)?.hosts.some((h) => lc(h.hostname) === hostname);
  const baseLists = (worker: string, hostname: string) => !!base.get(worker)?.file.hostnames.some((h) => lc(h) === hostname);
  /** By its file, or by its base file when it has none any more (as the engine freezes). */
  const isFrozen = (worker: string) => head.get(worker)?.frozen ?? base.get(worker)?.file.frozen ?? false;
  /** New to the tool: the base has no file for it, or a frozen one. Never without a base. */
  const isNew = (worker: string) => !!desired.baseWorkers && (base.get(worker)?.file.frozen ?? true);
  const level = (worker: string, hostname?: string): "error" | "warning" => {
    const h = lc(hostname);
    const introduced = isNew(worker) || (!!desired.baseWorkers && h !== "" && headLists(worker, h) && !baseLists(worker, h));
    return introduced && !isFrozen(worker) ? "error" : "warning";
  };

  const ops: PlanOp[] = [];
  const diagnostics: Diagnostic[] = [];
  const held = new Set<string>();
  let unchanged = 0;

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

    w.hosts.forEach(({ hostname, zone }, i) => {
      const h = lc(hostname);
      const problem = (code: string, message: string) => hold(w.name, { level: level(w.name, h), code, file: w.source, path: `hostnames[${i}]`, message });
      const domain = domains.get(h);

      const patterns = [...new Set(observed.workers.flatMap((x) => x.routes).filter((p) => routeServes(p, h)))];
      if (patterns.length) {
        problem("worker-hostname-route", `${h} is served by a Worker route (${patterns.join(", ")}); remove the route first, so that only the custom domain serves it`);
      }

      const body = (zoneId: string) => ({ hostname: h, service: w.name, zone_id: zoneId, environment: "production", enabled: true, previews_enabled: false });
      if (!domain) {
        const zoneId = observed.zones.find((z) => lc(z.name) === zone)?.id;
        const records = observed.records[hostname];
        if (!zoneId || !records) throw new Error(`the zone or DNS records of ${h} were not read; refusing to plan`);
        const taken = records.filter((r) => ADDRESS_TYPES.has(r.type.toUpperCase()) && !r.meta?.origin_worker_id);
        if (taken.length) {
          problem(
            "hostname-taken",
            `${h} is already used in Cloudflare by something the tool didn't create (${taken.map((r) => `DNS record ${r.type} ${h} -> ${r.content}`).join("; ")}). Pick another name, or remove that record first.`,
          );
        }
        // No override_existing_origin: Cloudflare then refuses a name attached after this plan.
        add({ key: h, action: "create", after: body(zoneId), reason: `attach ${h} to Worker ${w.name}`, worker: w.name }, PHASE.attach);
      } else if (domain.service !== w.name) {
        const from = domain.service;
        if (!baseLists(from, h) || headLists(from, h) || base.get(from)?.file.frozen || isFrozen(from)) {
          problem(
            "worker-hostname-elsewhere",
            `${h} is attached to Worker ${from}; detach it there first, or move it by removing it from workers/${from}.yaml in the same pull request (neither version of that file may be frozen)`,
          );
          return;
        }
        const after = { ...body(domain.zone_id), override_existing_origin: true };
        add({ key: h, action: "update", after, reason: `move ${h} from Worker ${from} to ${w.name}`, worker: w.name }, PHASE.attach, domain);
      } else if (domain.previews_enabled) {
        return; // a problem of the Worker, below
      } else if (!domain.enabled) {
        add({ key: h, action: "update", after: body(domain.zone_id), reason: `${h} is attached to Worker ${w.name} but switched off`, worker: w.name }, PHASE.attach, domain);
      } else {
        unchanged++;
      }
    });

    // 2. What is attached to the Worker, in its file or not.
    for (const [h, domain] of domains) {
      if (domain.service !== w.name) continue;
      const i = w.hosts.findIndex((x) => lc(x.hostname) === h);
      if (domain.previews_enabled) {
        hold(w.name, {
          level: level(w.name, h),
          code: "worker-preview-domain",
          file: w.source,
          ...(i < 0 ? {} : { path: `hostnames[${i}]` }),
          message: `${h} serves previews of Worker ${w.name}; preview domains are not supported, so remove it in Cloudflare first`,
        });
      }
      const previewOnly = domain.previews_enabled && !domain.enabled;
      if (i >= 0 || previewOnly) continue;
      const unlisted: Omit<Diagnostic, "level"> = {
        code: "worker-hostname-unlisted",
        file: w.source,
        message: `${h} is attached to Worker ${w.name} but is not in its file; add it to hostnames, or detach it in Cloudflare`,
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
    for (const h of file.hostnames.map(lc)) {
      const domain = domains.get(h);
      if (listed.has(h) || domain?.service !== file.name) continue;
      add({ key: h, action: "delete", after: null, reason: `${h} was removed from ${source}`, worker: file.name }, PHASE.detach, domain);
    }
  }

  // 4. The logins, then what each op waits for.
  const detaching = new Set(ops.filter((op) => op.action === "delete" && !held.has(op.worker!)).map((op) => op.key));
  const login = logins({ desired, observed, detaching, level });
  diagnostics.push(...login.diagnostics);
  for (const worker of login.held) held.add(worker);
  const loginRefs = new Map(login.ops.map((op) => [refOf(op), op]));
  for (const op of ops) {
    const waits = op.action === "delete" ? [] : (login.waitFor.get(op.key) ?? []);
    if (!waits.length) continue;
    op.ids = { ...op.ids, deps: JSON.stringify(waits) };
    // Apply gets no pending op and takes a dep it wasn't given as done: the attach must wait too.
    if (waits.some((ref) => loginRefs.get(ref)?.pending)) op.pending = true;
  }

  // 5. A held Worker's ops go, and with them any op that waits for one: apply would take the
  // missing dep as done, and so delete the login of a hostname that is still attached.
  const all = [...login.ops, ...ops];
  const isHeld = (op: PlanOp) => !!op.worker && held.has(op.worker);
  const dropped = new Set(all.filter(isHeld).map(refOf));
  const kept = all.filter((op) => !isHeld(op) && !depsOf(op).some((ref) => dropped.has(ref)));

  // 6. The delete guard. A frozen Worker's deletes don't count: apply skips them.
  const max = desired.account.cloudflare.guards.max_worker_deletes;
  const deletes = kept.filter((op) => op.action === "delete" && !(op.worker && isFrozen(op.worker))).length;
  if (deletes > max) {
    diagnostics.push({
      level: "error",
      code: "worker-delete-guard",
      message: `this run would detach hostnames and delete logins of Workers ${deletes} times in all (more than guards.max_worker_deletes=${max}); nothing is applied. If this is intended, raise cloudflare.guards.max_worker_deletes in account.yaml in its own pull request`,
    });
  }

  const phaseOf = (op: PlanOp) => Number(op.ids?.phase ?? 0);
  return { module: "workers", ops: kept.sort((a, b) => phaseOf(a) - phaseOf(b)), unchanged: unchanged + login.unchanged, diagnostics };
}
