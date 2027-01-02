// Offline checks of the Worker files' hostnames and access patterns. Their who-lists (owners,
// access) are checked with the droplets' in index.ts.

import { RESERVED_PREFIXES } from "../core/constants.js";
import type { Diagnostic } from "../core/diagnostics.js";
import type { DropletEntry, InfraConfig, WorkerEntry, WorkerFile } from "../core/model.js";
import { pathUnder } from "../core/desired.js";
import { zoneOf } from "../core/naming.js";
import { dottedPath } from "../core/schema.js";
import { MONITORING_WORKER } from "../monitoring/resolve.js";
import { keepsLoginPage } from "../cloudflare/login-form.js";
import { bestPattern, desiredWorkers, type DesiredWorker } from "../workers/desired.js";
import { loginGroups, MAX_PATHS } from "../workers/shared-logins.js";
import { fileHosts, mainHostname, stagingHost, stagingWorkerName } from "../workers/names.js";
import { dropletClaims, monitoringClaim } from "./claims.js";

/** Cloudflare's limit for a Worker's name. */
const MAX_WORKER_NAME = 63;

const isUnder = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

/** Claimed name -> where. A droplet's own name is set last, so it is the claim reported. */
function claimedBy(droplets: readonly DropletEntry[]): Map<string, string> {
  const all = [...dropletClaims(droplets)];
  const namesLast = [...all.filter((c) => c.what !== "droplet name"), ...all.filter((c) => c.what === "droplet name")];
  return new Map(namesLast.map((c) => [c.host, `${c.entry.source} (${c.path})`]));
}

export function checkWorkers(config: InfraConfig): Diagnostic[] {
  const out: Diagnostic[] = [];
  const zones = config.account.cloudflare.zones;
  const claims = claimedBy(config.droplets);
  /** The names a file lists. One that only its hostname implies is no claim: the tool takes it only when nothing else has it. */
  const listed = (e: WorkerEntry) => fileHosts(e.file, zones).filter((h) => !h.implied);
  /** The name is staging.<domain> of that file's site, or under it. An old file has no staging yet, but will. */
  const isStagingName = (host: string, e: WorkerEntry) => {
    const main = mainHostname(e.file);
    return main !== undefined && isUnder(host, stagingHost(main));
  };
  /** Every name some file claims, for the ones previews would be served on. */
  const names = [...claims.keys(), ...config.workers.flatMap((w) => listed(w).map((h) => h.hostname))];
  const files = new Map(config.workers.map((w) => [w.file.name, w]));
  // Workers are sorted by name, so a hostname in two files is reported on the later name.
  for (const e of config.workers) {
    const patterns = e.file.access.map((b) => b.pattern);
    const used = new Set<string>();
    const errAt = (code: string, path: string, message: string) => out.push({ level: "error", code, file: e.source, path, message });
    const err = (code: string, segs: Array<string | number>, message: string) => errAt(code, dottedPath(segs), message);

    if (e.file.name === MONITORING_WORKER) {
      err("worker-reserved", ["name"], `${MONITORING_WORKER} is the monitoring Worker: monitoring manages it, its hostname and its versions, so it has no Worker file; remove this one`);
    }
    for (const { hostname: host, role, path: at } of listed(e)) {
      if (!zoneOf(host, zones)) {
        errAt("not-in-zone", at, `${host} is not in an account zone (zones: ${zones.join(", ")}); use a name in one of them`);
      }
      if (RESERVED_PREFIXES.some((p) => host.startsWith(p))) {
        errAt("reserved-name", at, `${host}: names starting with ${RESERVED_PREFIXES.join(" or ")} are generated for droplets; use another name`);
      }
      const reserved = monitoringClaim(config.account, host);
      if (reserved) errAt("hostname-claimed", at, reserved);
      const other = claims.get(host);
      if (other) errAt("hostname-claimed", at, `${host} is already claimed by ${other}; a name can be served by one thing only, so remove it from one`);
      else claims.set(host, `${e.source} (${at})`);

      const best = bestPattern(patterns, host);
      if (best !== undefined) used.add(best);
      else errAt("worker-hostname-no-access", at, `no access pattern matches ${host}: add one for it (the name, *.<suffix> or "*")`);

      if (e.file.hostname === undefined || role !== "proxy") continue;
      const rules = e.file.access.find((b) => b.pattern === best)?.rules ?? [];
      if (rules.some((r) => r.who.some((w) => w !== "everyone"))) {
        errAt("worker-proxy-login", at, `${host} is a proxy, so every path on it must be [everyone]: a login there would name the company to its visitors. Give it an access pattern of its own`);
      }
      // A proxy lies on another site's domain by design. Only the names that site has are out of bounds.
      const second = config.workers.find((w) => w !== e && fileHosts(w.file, zones).some((h) => h.implied && h.hostname === host));
      if (second) errAt("hostname-claimed", at, `${host} comes with the hostname in ${second.source} (the other of www and bare); a name can be served by one thing only, so use another one`);
      const site = config.workers.find((w) => isStagingName(host, w));
      if (site) errAt("worker-proxy-staging", at, `${host} is one of the staging addresses of the site in ${site.source}; use another name`);
    }

    // An implied name takes the main address's rules, or those of a pattern that is exactly that name.
    const implied = fileHosts(e.file, zones).find((h) => h.implied)?.hostname;
    if (implied !== undefined && patterns.includes(implied)) used.add(implied);

    if (e.file.name.length + "-staging".length > MAX_WORKER_NAME && e.file.hostname !== undefined) {
      err("worker-staging-name", ["name"], `the staging Worker's name, ${stagingWorkerName(e.file.name)}, would be over ${MAX_WORKER_NAME} characters; use a shorter name`);
    }
    e.file.staging?.tokens.forEach((name, i) => {
      if (!Object.hasOwn(config.account.cloudflare.service_tokens, name)) {
        err("unknown-service-token", ["staging", "tokens", i], `"${name}" is not in account.yaml cloudflare.service_tokens; add it there, or correct the name`);
      }
    });

    if (e.file.previews && !config.account.cloudflare.protect_worker_previews) {
      err("worker-previews-no-login", ["previews"], "previews needs cloudflare.protect_worker_previews: true in account.yaml: without the staff login on every preview, anyone could open them");
    }
    e.file.previews?.forEach((host, i) => {
      if (!e.file.hostnames.includes(host)) err("worker-previews-unlisted", ["previews", i], `${host} is not one of this file's hostnames; list it there too, or take it out of previews`);
      const taken = names.filter((n) => n.endsWith(`.${host}`) && !n.slice(0, -host.length - 1).includes("."));
      if (taken.length) err("worker-previews-clash", ["previews", i], `previews of ${host} are served one label under it, where ${taken.join(", ")} is claimed too; rename that, or take ${host} out of previews`);
    });

    for (const p of patterns) {
      if (!used.has(p)) {
        err("worker-pattern-unused", ["access", p], `access "${p}" applies to no hostname (only the most specific matching pattern does); remove it, or list a hostname it should cover`);
      }
    }
  }
  checkStaging();
  for (const w of desiredWorkers(config)) {
    checkConnector(w);
    for (const h of w.hosts) {
      for (const g of loginGroups(h.access).filter((x) => x.length > MAX_PATHS)) {
        out.push({ level: "error", code: "worker-login-paths", file: w.source, path: "access", message: `${g.length} paths on ${h.hostname} have the same list and so share one login, and Cloudflare takes at most ${MAX_PATHS} in one app. List a path above them instead: a path covers everything under it` });
      }
    }
  }
  return out;

  /** What a sign-in for Claude needs of the file. The schema has seen to hostname and proxies. */
  function checkConnector(w: DesiredWorker) {
    const main = w.connector ? w.hosts.find((h) => h.role === "main") : undefined;
    if (!main) return;
    const err = (path: string, message: string) => out.push({ level: "error", code: "claude-connector", file: w.source, path, message });
    if (!keepsLoginPage(config.account, main.zone)) err("claude_connector", `a sign-in for Claude shows the login page, and ${main.zone} has none: use a name in one of cloudflare.login_zones`);
    for (const a of main.access) {
      if (a.norm === "" && !a.needsLogin) err("access", `a sign-in for Claude is for people, so access needs staff, groups or people on "/"`);
      if (a.norm === "") continue;
      if (pathUnder(a.norm, "/.well-known")) err("access", `${a.path}: with claude_connector no rule may stand under /.well-known, where a client looks up the sign-in that Cloudflare answers for the whole address`);
      else if (a.needsLogin) err("access", `${a.path} would be a login of its own, and Claude's sign-in is for the one on "/" only, so a connector couldn't get in there. Take the path out, or open it without a login (token:, ip:, everyone)`);
    }
  }

  /** staging.<domain> and every name under it belong to the site whose file has `hostname`. */
  function checkStaging() {
    const owners = new Map<string, WorkerEntry>();
    for (const e of config.workers) {
      if (e.file.hostname === undefined) continue;
      const host = stagingHost(e.file.hostname);
      const err = (code: string, message: string, at = e) => out.push({ level: "error", code, file: at.source, path: "hostname", message });
      const first = owners.get(host);
      if (first) err("worker-staging-claimed", `${host} would be the staging address of ${first.source} too: two files can't share one domain. List this name under proxies there, or use another name`);
      else owners.set(host, e);
      // A proxy there is reported at the proxy.
      const proxies = new Set(config.workers.flatMap((w) => w.file.proxies));
      const taken = [...claims].filter(([name]) => isUnder(name, host) && !proxies.has(name));
      const reserved = config.account.monitoring?.worker?.hostname;
      if (reserved !== undefined && isUnder(reserved, host)) taken.push([reserved, "account.yaml (monitoring.worker.hostname)"]);
      if (taken.length) {
        err("worker-staging-claimed", `${host} and the names under it are this site's staging addresses, but ${taken.map(([name, where]) => `${name} is claimed by ${where}`).join(", ")}; rename ${taken.length === 1 ? "that" : "those"}`);
      }
      const own = files.get(stagingWorkerName(e.file.name));
      if (own) {
        out.push({ level: "error", code: "worker-staging-reserved", file: own.source, path: "name", message: `${own.file.name} is the staging Worker of ${e.source}: the tool manages it, so it has no Worker file; remove this one` });
      }
    }
  }
}

/**
 * A file with the old `hostnames` keeps working as it is. Once it changes (or is new), names that are not its
 * address or the www or bare form of it have to move to `proxies`.
 */
export function checkWorkerChange(base: InfraConfig, head: InfraConfig): Diagnostic[] {
  const before = new Map(base.workers.map((w) => [w.file.name, JSON.stringify(w.file)]));
  return head.workers.flatMap(({ file, source }): Diagnostic[] => {
    if (file.hostname !== undefined || before.get(file.name) === JSON.stringify(file)) return [];
    const other = fileHosts(file, head.account.cloudflare.zones).filter((h) => h.role === "proxy");
    if (!other.length) return [];
    return [{
      level: "error", code: "worker-hostnames-many", file: source, path: "hostnames",
      message: `this file changes, so it must use hostname for the site's main address; ${other.map((h) => h.hostname).join(", ")} can only stay under proxies, or go`,
    }];
  });
}

/** Why worker:<name> can't stand in a who-list, and what to write instead; undefined for the staging Worker of a site. */
export function workerCallerProblem(config: InfraConfig, name: string): string | undefined {
  const files = config.workers.map((w) => w.file);
  const hasStaging = (f: WorkerFile) => f.hostname !== undefined && zoneOf(f.hostname, config.account.cloudflare.zones) !== undefined;
  const none = (f: WorkerFile) => `Worker ${f.name} has no staging Worker, since workers/${f.name}.yaml has no hostname in a zone of the account. Give it one, or use a service token (token:<name>)`;
  const site = files.find((f) => stagingWorkerName(f.name) === name);
  if (site) return hasStaging(site) ? undefined : none(site);
  const live = files.find((f) => f.name === name);
  if (live) return `this is the live Worker, and only a staging Worker can be a caller; ${hasStaging(live) ? `write worker:${stagingWorkerName(name)}` : none(live)}`;
  const base = name.endsWith("-staging") ? name.slice(0, -"-staging".length) : name;
  return `there is no Worker file workers/${base}.yaml. Write worker:<name>-staging, with the name of a Worker file that has a hostname, or use a service token (token:<name>)`;
}
