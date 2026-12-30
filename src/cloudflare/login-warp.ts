// Pure: the addresses people reach over WARP (login-form.ts), on the include list of the default device
// profile. One entry per address that no entry covers yet, with the tool's description; it goes when the
// address goes or its zone leaves the setting, once no login there asks for a device on WARP any more. Entries of anyone else, and those of staging addresses
// (workers/staging.ts), are never touched.

import { LOGIN_WARP_DESCRIPTION } from "../core/constants.js";
import type { DesiredState } from "../core/desired.js";
import type { Diagnostic } from "../core/diagnostics.js";
import { zoneOf } from "../core/naming.js";
import type { PlanOp } from "../core/plan.js";
import { lc } from "./bodies.js";
import { covered, type IncludeEntry } from "./devices.js";
import { asksForDevice, hasLoginZones, warpAddress } from "./login-form.js";
import { wildcardsOver } from "../workers/hosts.js";
import { answersElsewhere, onlyPlaceholder, recordsBehind } from "../workers/observe.js";
import type { WebSitePlan } from "./plan.js";
import type { CloudflareObserved } from "./types.js";

type Owner = Pick<PlanOp, "droplet" | "worker">;

/** `changing`: the ids of the apps this plan updates or deletes, which may stop asking for a device. */
export function planLoginWarp(desired: DesiredState, observed: CloudflareObserved, sites: readonly WebSitePlan[], phases: { add: number; remove: number }, changing: ReadonlySet<string> = new Set()): { ops: PlanOp[]; unchanged: number; diagnostics: Diagnostic[] } {
  const { account } = desired;
  const none = { ops: [], unchanged: 0, diagnostics: [] };
  if (!hasLoginZones(account)) return none;
  const include = observed.devices?.include;
  if (!include || "error" in include) {
    const message = `the WARP include list can't be read, so no address of cloudflare.warp_zones is added or removed: ${include ? include.error : "not read"}`;
    return { ...none, diagnostics: [{ level: "warning", code: "web-login-warp-unread", file: "account.yaml", path: "cloudflare.warp_zones", message }] };
  }

  const wanted = new Map<string, Owner>();
  /** Names in a file whose site can't be managed now: an entry they have stays. */
  const kept = new Set<string>();
  const webOf = new Map(desired.droplets.map((d) => [d.name, d.web]));
  for (const s of sites) {
    const web = webOf.get(s.name);
    // On an extra hostname of an open site a path's login is a 404, so only the apps say whether there is one.
    if (!web || !warpAddress(account, s.zone, web) || (s.rootOpen && !s.apps.some((a) => a.body.service_auth_401_redirect))) continue;
    if (s.pending) kept.add(s.hostname);
    else wanted.set(s.hostname, { droplet: s.name });
  }
  for (const d of desired.droplets) {
    for (const h of d.web?.hostnames ?? []) {
      const zone = zoneOf(h, account.cloudflare.zones);
      if (zone && warpAddress(account, zone, d.web!) && (!d.web!.rootOpen || h === d.name)) kept.add(lc(h));
    }
  }
  // A name a file only implies counts once the Worker has it, or when nothing answers there: then this run attaches it.
  const workerRecords = new Set(Object.values(observed.dns).flatMap((r) => ("error" in r ? [] : r.filter((x) => x.meta?.origin_worker_id).map((x) => lc(x.name)))));
  const isFree = (host: string, zone: string): boolean => {
    const id = observed.zones.find((z) => lc(z.name) === zone)?.id;
    const all = id === undefined ? undefined : observed.dns[id];
    if (!all || "error" in all) return false;
    const behind = recordsBehind(Object.fromEntries([host, ...wildcardsOver(host)].map((name) => [name, all.filter((r) => lc(r.name) === name)])), host);
    return !!behind && ((behind.name === host && !!onlyPlaceholder(behind.records)) || !behind.records.some(answersElsewhere));
  };
  for (const w of desired.workers) {
    for (const h of w.hosts) {
      if (!warpAddress(account, h.zone, h)) continue;
      if (h.implied && !workerRecords.has(lc(h.hostname)) && !isFree(lc(h.hostname), h.zone)) kept.add(lc(h.hostname));
      else wanted.set(lc(h.hostname), { worker: w.name });
    }
  }

  const op = (host: string, action: PlanOp["action"], entries: IncludeEntry[], reason: string, owner: Owner): PlanOp => {
    const list = entries.map((e) => ({ host: e.host!, description: LOGIN_WARP_DESCRIPTION }));
    const add = action === "create";
    return {
      provider: "cloudflare", module: "cloudflare", kind: "warp-include", key: host, action, before: add ? null : list, after: add ? list : null, reason, ...owner,
      ids: { phase: String(add ? phases.add : phases.remove) },
    };
  };
  const ops: PlanOp[] = [];
  const diagnostics: Diagnostic[] = [];
  let unchanged = 0;
  for (const [host, owner] of [...wanted].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (covered(include, host)) unchanged++;
    else ops.push(op(host, "create", [{ host }], `people reach ${host} with their WARP device: its requests go through WARP`, owner));
  }

  let left = include.length;
  const ownerOf = (host: string): Owner => {
    const worker = desired.baseWorkers?.find((b) => [b.file.hostname, ...b.file.hostnames, ...b.file.proxies].includes(host))?.file.name;
    const droplet = desired.droplets.find((d) => d.web?.hostnames.some((h) => lc(h) === host))?.name;
    return droplet ? { droplet } : worker ? { worker } : {};
  };
  for (const e of include) {
    const host = lc(e.host);
    if (e.description !== LOGIN_WARP_DESCRIPTION || !host || wanted.has(host) || kept.has(host)) continue;
    // Without it that login would refuse our own devices. Apply looks again, right before the write.
    if (observed.apps.some((a) => !changing.has(a.id) && asksForDevice(a, host))) continue;
    const why = `no login on ${host} is reached over WARP any more`;
    if (--left > 0) {
      ops.push(op(host, "delete", [e], why, ownerOf(host)));
      continue;
    }
    const reason = `${why}, but nothing else is in the WARP include list, and the tool never empties it; remove the entry by hand if that is right`;
    ops.push(op(host, "report", [e], reason, ownerOf(host)));
    diagnostics.push({ level: "warning", code: "web-login-warp-last", message: reason });
  }
  return { ops, unchanged, diagnostics };
}
