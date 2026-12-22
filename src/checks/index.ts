// B2: checks beyond the schema. See README.md in this folder.
//
// The loader (src/core/loader.ts) already did the single-file rules. These are the
// cross-file and account-dependent ones. All functions are pure and return diagnostics
// (code + file + path + droplet), never throw for a rule violation.

import { CI_TOKEN_PREFIX, HEALTH_BYPASS_PATH, RESERVED_GROUP_NAMES } from "../core/constants.js";
import { desiredMonitors, desiredWeb, hasMonitor, monitorPathProblem, pathUnder, type DesiredDroplet, type DesiredState } from "../core/desired.js";
import type { Diagnostic, Level } from "../core/diagnostics.js";
import { ACCOUNT_FILE, DROPLETS_DIR } from "../core/loader.js";
import type { DropletEntry, DropletFile, InfraConfig, WhoEntry, WorkerEntry } from "../core/model.js";
import { flattenName, isOneLevel } from "../core/naming.js";
import { dottedPath } from "../core/schema.js";
import { formatPort, formatWho, normPath, parseWhoEntry, ValueError } from "../core/values.js";
import { checkWorkers } from "./workers.js";

const fileOf = (name: string): string => `${DROPLETS_DIR}/${name}.yaml`;


/** A Worker file entry, or a droplet file entry, a desired droplet or a removed file (those three have a droplet name). */
type At = DropletEntry | DesiredDroplet | WorkerEntry | { source: string; name: string };

const isWorker = (at: At): at is WorkerEntry => "file" in at && "hostnames" in at.file;

function diag(level: Level, code: string, at: At, path: string | undefined, message: string): Diagnostic {
  const droplet = isWorker(at) ? undefined : "file" in at ? at.file.name : at.name;
  return { level, code, file: at.source, ...(path ? { path } : {}), ...(droplet !== undefined ? { droplet } : {}), message };
}

const listNames = (names: readonly string[]): string => names.join(", ");

// ---------------------------------------------------------------------------------------------
// checkConfig: offline
// ---------------------------------------------------------------------------------------------

/**
 * Offline checks (no API): run on every PR, before anything is observed.
 *  - naming: name is in an account zone (flattenName), flattened names don't collide;
 *  - site hostnames and tunnel routes are One-level names in an account zone; no hostname
 *    claimed by two files (or equal to another droplet's name);
 *  - references: profile exists; allow.droplet.from names a droplet file; service-token
 *    names (allow.tunnel who) exist in account.cloudflare.service_tokens;
 *  - allow.tunnel: /udp only without service tokens (tokens are TCP only; people use WARP);
 *  - allow.tunnel who (decision 38): groups exist, emails are in email_domain, no external_people
 *    (they can't enroll WARP); everyone, ip: and token: are refused by the loader;
 *  - swarm: at least one manager per cluster; members agree on encrypted_overlay;
 *  - who-lists (ssh: and web.access, decisions 18 and 19): every group is in account.yaml groups,
 *    every token in cloudflare.service_tokens, every email (also in groups) in email_domain; no
 *    empty list or group (the schema rejects those first; checked again for configs built in
 *    code); everyone stands alone; everyone, ip: and droplet: are web only; a droplet: caller names
 *    a droplet file (decision 39); no group is named staff or everyone;
 *  - web.access: an ssh: token named ci-* (CI deploys) with no /healthcheck/ in web.access
 *    (warning: CI's post-deploy check would get the login); a path open without a login under one
 *    that answers 404 on the extra hostnames (warning).
 *  - owners: (decision 26): groups and emails only (staff, everyone, token:, ip: and droplet: are errors),
 *    checked like the other who-lists;
 *  - monitors (decisions 26 and 29): a droplet with a monitor and no owners, and a site monitor whose
 *    path needs a login (or is open only to tokens or IP ranges, or is the tunnel's 404): errors
 *    when account.yaml has a oneuptime section, warnings until then;
 *  - Worker files: hostnames and access patterns (workers.ts); owners and access who-lists as above.
 */
export function checkConfig(config: InfraConfig): Diagnostic[] {
  const out: Diagnostic[] = [];
  const { account } = config;
  const zones = account.cloudflare.zones;
  const names = new Set(config.droplets.map((d) => d.file.name));

  // ---------- naming ----------
  const bySsh = new Map<string, string>();
  for (const e of config.droplets) {
    const f = flattenName(e.file.name, zones);
    if (!f.ok) {
      out.push(diag("error", "naming", e, "name", `${e.file.name}: ${f.reason} (zones: ${listNames(zones)}); the droplet gets no generated names`));
      continue;
    }
    const other = bySsh.get(f.sshHostname);
    if (other) {
      out.push(
        diag("error", "name-collision", e, "name", `${e.file.name} and ${other} both flatten to ${f.sshHostname} (and ${f.vpcHostname}); rename one of them`),
      );
    } else bySsh.set(f.sshHostname, e.file.name);
  }

  // ---------- hostnames and tunnel routes ----------
  // Every name a file claims: its own droplet name, its extra site hostnames, its tunnel routes.
  interface Claim {
    entry: DropletEntry;
    path: string;
    what: string;
  }
  const claims = new Map<string, Claim[]>();
  for (const e of config.droplets) claims.set(e.file.name, [{ entry: e, path: "name", what: "droplet name" }]);
  const claim = (host: string, c: Claim) => claims.set(host, [...(claims.get(host) ?? []), c]);
  const oneLevel = (e: DropletEntry, host: string, path: string, what: string) => {
    const f = flattenName(host, zones);
    if (!f.ok) {
      out.push(diag("error", "not-in-zone", e, path, `${what} ${host}: ${f.reason} (zones: ${listNames(zones)})`));
    } else if (!isOneLevel(host, zones)) {
      out.push(
        diag(
          "error",
          "not-one-level",
          e,
          path,
          `${what} ${host} is not a One-level name (directly under ${f.zone}); Cloudflare's free certificate covers only those. Use ${f.label}.${f.zone}`,
        ),
      );
    }
  };
  for (const e of config.droplets) {
    const spec = e.file;
    if (spec.web) {
      // The droplet's own name is a site hostname only when it has a web section; a naming error was reported above.
      if (flattenName(spec.name, zones).ok) oneLevel(e, spec.name, "name", "site hostname");
      spec.web.hostnames.forEach((h, i) => {
        const path = `web.hostnames[${i}]`;
        oneLevel(e, h, path, "site hostname");
        claim(h, { entry: e, path, what: "a site hostname" });
      });
    }
    spec.allow.tunnel.forEach((t, i) => {
      if (t.route === undefined) return;
      const path = `allow.tunnel[${i}].route`;
      oneLevel(e, t.route, path, "tunnel route");
      claim(t.route, { entry: e, path, what: "a tunnel route" });
    });
  }

  const where = (c: Claim) => `${c.entry.source} (${c.path})`;
  for (const [host, cs] of [...claims.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (cs.length < 2) continue;
    const owner = cs.find((c) => c.path === "name");
    for (const c of cs) {
      if (c === owner) continue; // a droplet's own name always wins
      const others = cs.filter((o) => o !== c);
      const msg = owner
        ? `${host} is the name of droplet ${owner.entry.file.name}; it can't also be ${c.what} here`
        : `${host} is claimed more than once (${others.map((o) => `${o.what} in ${where(o)}`).join(", ")}); a name can be served by one droplet only`;
      out.push(diag("error", "hostname-claimed", c.entry, c.path, msg));
    }
  }

  // ---------- references ----------
  const tokens = account.cloudflare.service_tokens;
  const known = Object.keys(tokens).sort();
  const tokenHint = known.length ? `known: ${listNames(known)}` : "account.yaml lists none";
  for (const e of config.droplets) {
    const spec = e.file;
    if (spec.profile !== undefined && !config.profiles[spec.profile]) {
      const have = Object.keys(config.profiles).sort();
      out.push(
        diag("error", "unknown-profile", e, "profile", `profile "${spec.profile}" does not exist in profiles/ (${have.length ? `available: ${listNames(have)}` : "there are none"})`),
      );
    }
    spec.allow.droplet.forEach((d, i) => {
      if (!names.has(d.from)) {
        out.push(
          diag(
            "error",
            "unknown-droplet",
            e,
            `allow.droplet[${i}].from`,
            `${d.from} has no droplet file (${fileOf(d.from)}); a caller must be a managed droplet (use allow.ip for an outside address)`,
          ),
        );
      }
    });
    spec.allow.tunnel.forEach((t, i) => {
      t.who.forEach((w, j) => {
        if (w.kind === "service-token" && !(w.name in tokens)) {
          out.push(
            diag("error", "unknown-service-token", e, `allow.tunnel[${i}].who[${j}]`, `service token "${w.name}" is not in account.yaml cloudflare.service_tokens (${tokenHint})`),
          );
        }
      });
    });
    // ---------- tunnel UDP ----------
    spec.allow.tunnel.forEach((t, i) => {
      if (t.port.protocol !== "udp") return;
      if (!t.who.some((w) => w.kind === "service-token")) return;
      out.push(
        diag(
          "error",
          "udp-with-service-token",
          e,
          `allow.tunnel[${i}].port`,
          `${formatPort(t.port)} is UDP, which service tokens can't use (got [${t.who.map(formatWho).join(", ")}]). ` +
            "Service tokens are TCP only (cloudflared access tcp, through the route); people reach a UDP port over WARP. List the tokens' TCP port as its own entry",
        ),
      );
    });
  }

  // ---------- Worker hostnames and access patterns ----------
  out.push(...checkWorkers(config));

  // ---------- who-lists (ssh:, web.access, owners:, a Worker's access) ----------
  out.push(...checkWho(config));

  // ---------- monitors: owners and monitored paths ----------
  out.push(...checkMonitoring(config));

  // ---------- swarm ----------
  for (const [cluster, members] of swarmClusters(config.droplets.map((e) => ({ entry: e, spec: e.file })))) {
    const entries = members.map((m) => m.entry);
    if (!members.some((m) => m.spec.swarm!.role === "manager")) {
      for (const e of entries) {
        out.push(
          diag(
            "error",
            "swarm-no-manager",
            e,
            "swarm.role",
            `swarm cluster "${cluster}" has no manager (members: ${listNames(entries.map((x) => x.file.name))}); set role: manager on at least one`,
          ),
        );
      }
    }
    const on = entries.filter((e) => e.file.swarm!.encrypted_overlay);
    const off = entries.filter((e) => !e.file.swarm!.encrypted_overlay);
    if (on.length && off.length) {
      const msg = `swarm cluster "${cluster}" members disagree on encrypted_overlay: true in ${listNames(on.map((x) => x.file.name))}; false in ${listNames(off.map((x) => x.file.name))}. All members must set the same value`;
      // Reported on the minority side (on a tie, on the files that say true).
      for (const e of on.length <= off.length ? on : off) out.push(diag("error", "swarm-overlay-mismatch", e, "swarm.encrypted_overlay", msg));
    }
  }

  return out;
}

/** The part after the last @, lowercase. */
const domainOf = (email: string): string => email.slice(email.lastIndexOf("@") + 1).toLowerCase();

function checkWho(config: InfraConfig): Diagnostic[] {
  const out: Diagnostic[] = [];
  const { account } = config;
  const domain = account.email_domain.toLowerCase();
  const groups = account.groups;
  const known = Object.keys(groups).sort();
  const groupHint = known.length ? `known: ${listNames(known)}` : "account.yaml has no groups";
  const tokens = account.cloudflare.service_tokens;
  const knownTokens = Object.keys(tokens).sort();
  const tokenHint = knownTokens.length ? `known: ${listNames(knownTokens)}` : "account.yaml lists none";
  const names = new Set(config.droplets.map((d) => d.file.name));
  const outside = (email: string) => `${email} is not an @${domain} address: only ${domain} addresses (account.yaml email_domain) may be listed`;
  const external = new Set(account.external_people);
  account.external_people.forEach((x, i) => {
    if (domainOf(x) === domain) {
      out.push({ level: "error", code: "external-in-domain", file: ACCOUNT_FILE, path: `external_people[${i}]`, message: `${x} is an @${domain} address: external_people is only for addresses outside email_domain` });
    }
  });

  for (const name of known) {
    const emails = groups[name]!;
    if (RESERVED_GROUP_NAMES.includes(name)) {
      out.push({
        level: "error",
        code: "group-reserved-name",
        file: ACCOUNT_FILE,
        path: `groups.${name}`,
        message: `a group can't be named "${name}": it is a built-in who-list entry (${RESERVED_GROUP_NAMES.join(", ")})`,
      });
    }
    if (!emails.length) {
      out.push({ level: "error", code: "group-empty", file: ACCOUNT_FILE, path: `groups.${name}`, message: `group "${name}" lists no one; list at least one email or remove the group` });
    }
    emails.forEach((e, i) => {
      if (domainOf(e) !== domain) out.push({ level: "error", code: "email-domain", file: ACCOUNT_FILE, path: `groups.${name}[${i}]`, message: outside(e) });
    });
  }

  /** Checks one who-list; `where` is "ssh" or "web" (everyone, ip: and droplet: are web only) or "owners" (groups and emails only). */
  const checkList = (e: DropletEntry | WorkerEntry, list: readonly string[], segs: Array<string | number>, where: "ssh" | "web" | "owners") => {
    const path = dottedPath(segs);
    if (!list.length) {
      out.push(
        diag(
          "error",
          where === "ssh" ? "ssh-missing" : "who-list-empty",
          e,
          path,
          where === "ssh" ? "ssh lists no one: every droplet needs at least one group, email or staff allowed to SSH in as ubuntu" : "the who-list is empty: list who may reach this path",
        ),
      );
      return;
    }
    const parsed: Array<WhoEntry | undefined> = list.map((v) => {
      try {
        return parseWhoEntry(v);
      } catch (err) {
        if (err instanceof ValueError) return undefined; // the loader reports it
        throw err;
      }
    });
    parsed.forEach((w, i) => {
      if (!w) return;
      const p = dottedPath([...segs, i]);
      if (w.kind === "group" && !Object.hasOwn(groups, w.name)) {
        out.push(diag("error", "unknown-group", e, p, `group "${w.name}" is not in account.yaml groups (${groupHint})`));
      } else if (w.kind === "email" && domainOf(w.email) !== domain && !(where === "web" && external.has(w.email.toLowerCase()))) {
        out.push(
          diag(
            "error",
            "email-domain",
            e,
            p,
            where === "web"
              ? `${outside(w.email)}; an outside address in ${isWorker(e) ? "access" : "web.access"} must also be in account.yaml external_people`
              : outside(w.email),
          ),
        );
      } else if (where === "owners" && !(w.kind === "group" || w.kind === "email")) {
        out.push(
          diag(
            "error",
            "owners-not-person",
            e,
            p,
            `${list[i]} can't own ${isWorker(e) ? "a Worker: owners are the people responsible for it" : "a droplet: owners are the people paged when its monitors fail"}, so list groups from account.yaml groups or @${domain} emails (not staff, everyone, token:, ip: or droplet:)`,
          ),
        );
      } else if (w.kind === "token" && !(w.name in tokens)) {
        out.push(diag("error", "unknown-service-token", e, p, `service token "${w.name}" is not in account.yaml cloudflare.service_tokens (${tokenHint})`));
      } else if (where === "ssh" && (w.kind === "everyone" || w.kind === "ip" || w.kind === "droplet")) {
        out.push(
          diag(
            "error",
            "ssh-web-only",
            e,
            p,
            w.kind === "everyone"
              ? "everyone is web only: SSH always needs a login (a group, an email or staff) or a service token"
              : w.kind === "ip"
                ? `${list[i]}: an IP range is web only; SSH goes through Cloudflare, which can't see the caller's own address. Use a service token (token:<name>) for a machine`
                : `${list[i]}: a droplet caller is web only; SSH goes through Cloudflare, which can't see the caller's own address. Use a service token (token:<name>) for a machine`,
          ),
        );
      } else if (where === "web" && w.kind === "droplet" && !names.has(w.name)) {
        out.push(
          diag(
            "error",
            "unknown-droplet",
            e,
            p,
            `${w.name} has no droplet file (${fileOf(w.name)}); a droplet caller must be a managed droplet (use ip:<address> for an outside address)`,
          ),
        );
      }
    });
    if (where !== "owners" && parsed.some((w) => w?.kind === "everyone") && list.length > 1) {
      out.push(diag("error", "everyone-mixed", e, path, `everyone already lets anyone in without a login; list it alone (got [${list.join(", ")}])`));
    }
  };

  for (const e of config.droplets) {
    // allow.tunnel (decision 38): people come in over WARP, so groups and emails are checked as in
    // the other lists, and an external person (who can't enroll WARP) is refused.
    e.file.allow.tunnel.forEach((t, i) => {
      if (!t.who.length) {
        out.push(diag("error", "who-list-empty", e, `allow.tunnel[${i}].who`, "the who-list is empty: list who may reach this port"));
      }
      t.who.forEach((w, j) => {
        const p = `allow.tunnel[${i}].who[${j}]`;
        if (w.kind === "group" && !Object.hasOwn(groups, w.name)) {
          out.push(diag("error", "unknown-group", e, p, `group "${w.name}" is not in account.yaml groups (${groupHint})`));
        } else if (w.kind === "email" && domainOf(w.email) !== domain) {
          out.push(
            diag(
              "error",
              external.has(w.email) ? "tunnel-external-person" : "email-domain",
              e,
              p,
              external.has(w.email)
                ? `${w.email} is in account.yaml external_people, but people reach allow.tunnel ports over WARP, and only @${domain} accounts can enroll it. Use a service token (service-token:<name>, with route:) for an outside caller`
                : outside(w.email),
            ),
          );
        }
      });
    });
    checkList(e, e.file.ssh ?? [], ["ssh"], "ssh");
    if (e.file.owners) checkList(e, e.file.owners, ["owners"], "owners");
    const web = e.file.web;
    for (const r of web?.access ?? []) checkList(e, r.who, ["web", "access", r.path], "web");

    // CI deploys over SSH with a ci-* token, then checks /healthcheck/; behind a login that check fails.
    const ciTokens = (e.file.ssh ?? []).filter((v) => v.startsWith(`token:${CI_TOKEN_PREFIX}`));
    const health = `/${HEALTH_BYPASS_PATH}`;
    if (web && ciTokens.length && !web.access.some((r) => normPath(r.path) === health)) {
      const suggested = `${health}/`;
      out.push(
        diag(
          "warning",
          "ci-token-no-healthcheck",
          e,
          "web.access",
          `ssh lets CI in (${ciTokens.join(", ")}) but web.access has no ${suggested}: CI's post-deploy check gets the login. Add "${suggested}": [everyone] if CI checks this droplet`,
        ),
      );
    }

    // A path open without a login under one that answers 404 on the extra hostnames: the tunnel's
    // 404 rule covers everything under its path, so the open path is 404 there too.
    const dw = web ? desiredWeb(e.file) : undefined;
    if (dw && dw.rootOpen && dw.extraHostnames.length) {
      const login = dw.access.filter((a) => a.norm !== "" && a.needsLogin);
      for (const a of dw.access) {
        if (a.needsLogin || a.norm === "") continue;
        const parent = login.find((l) => l.norm !== a.norm && pathUnder(a.norm, l.norm));
        if (!parent) continue;
        out.push(
          diag(
            "warning",
            "web-access-under-404",
            e,
            dottedPath(["web", "access", a.path]),
            `${a.path} is under ${parent.path}, which needs a login and so answers 404 on the extra hostnames (${listNames(dw.extraHostnames)}); ${a.path} is 404 there too, and open only on ${e.file.name}`,
          ),
        );
      }
    }
  }
  for (const e of config.workers) {
    checkList(e, e.file.owners, ["owners"], "owners");
    for (const b of e.file.access) {
      for (const r of b.rules) checkList(e, r.who, ["access", b.pattern, r.path], "web");
    }
  }
  return out;
}

/**
 * Decisions 26 and 29, gated on account.yaml's oneuptime section: errors once it is there (monitors
 * are about to be made), warnings before, so a repo with no owners: yet keeps passing until the
 * owners pull request has merged and the section is added.
 */
function checkMonitoring(config: InfraConfig): Diagnostic[] {
  const out: Diagnostic[] = [];
  const gated = config.account.oneuptime !== undefined;
  const level: Level = gated ? "error" : "warning";
  const until = gated ? "" : " (a warning until then: an error once account.yaml has a oneuptime section)";

  for (const e of config.droplets) {
    const spec = e.file;
    if (hasMonitor(spec) && !spec.owners?.length) {
      out.push(
        diag(
          level,
          "owners-missing",
          e,
          "owners",
          `${spec.name} gets a monitor but has no owners: list who is paged when it fails (owners: [<group or email>]), or set monitors: [] for none${until}`,
        ),
      );
    }

    const web = desiredWeb(spec);
    if (!web) continue;
    desiredMonitors(spec, web).forEach((m, i) => {
      const problem = monitorPathProblem(spec.name, web, m);
      if (!problem) return;
      out.push(
        diag(
          level,
          "monitor-health-weak",
          e,
          spec.monitors ? `monitors[${i}]` : "web.health_path",
          `${problem}. Open a health path to everyone in web.access (e.g. "/healthz": [everyone]) and point web.health_path at it, or set monitors: [] until there is one${until}`,
        ),
      );
    });
  }
  return out;
}

function swarmClusters<T extends { spec: DropletFile }>(items: readonly T[]): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const it of items) {
    if (!it.spec.swarm) continue;
    m.set(it.spec.swarm.cluster, [...(m.get(it.spec.swarm.cluster) ?? []), it]);
  }
  return new Map([...m.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

// ---------------------------------------------------------------------------------------------
// checkDesired: needs the observed droplets
// ---------------------------------------------------------------------------------------------

const placed = (d: DesiredDroplet): boolean => d.status === "exists" || d.status === "create";

/**
 * Checks that need the observed droplets (after the join in core/desired.ts):
 *  - swarm members are in one region (error);
 *  - allow.droplet across regions: warning (the caller's PUBLIC IP will be allowed, no VPC peering);
 *  - a droplet with a profile that already exists: info (profile ignored: create-only);
 *  - a region with no tunnel: warning (no Cloudflare side);
 *  - health: in a region with no OneUptime probe (error; only with account.yaml's oneuptime section).
 * A swarm member's advertise address can't be seen through the API, so it isn't checked here.
 */
export function checkDesired(desired: DesiredState): Diagnostic[] {
  const out: Diagnostic[] = [];
  const byName = new Map(desired.droplets.map((d) => [d.name, d]));

  for (const d of desired.droplets) {
    // ---------- profile on an existing droplet ----------
    if (d.status === "exists" && d.spec.profile) {
      out.push(
        diag(
          "info",
          "profile-ignored",
          d,
          "profile",
          `${d.name} already exists, so profile "${d.spec.profile}" is ignored: droplets are create-only (never resized or rebuilt)`,
        ),
      );
    }

    // ---------- region without a tunnel ----------
    if (placed(d) && d.region && !d.tunnelId) {
      out.push(
        diag(
          "warning",
          "region-without-tunnel",
          d,
          d.status === "create" ? "env" : undefined,
          `${d.name} is in region ${d.region}, which has no tunnel in account.yaml cloudflare.tunnels: it gets no Cloudflare side (no SSH route, site or tunnel routes)`,
        ),
      );
    }

    // ---------- health: needs its region's probe ----------
    const probes = desired.account.oneuptime?.probes;
    if (probes && d.healthMonitor && placed(d) && d.region && !d.healthMonitor.probeId) {
      const have = Object.keys(probes).sort();
      out.push(
        diag(
          "error",
          "health-no-probe",
          d,
          "health",
          `${d.name} is in region ${d.region}, and ${d.region} has no OneUptime probe in account.yaml oneuptime.probes (${have.length ? `probes: ${listNames(have)}` : "it lists none"}): ` +
            "its health check can't reach the private IP. Install a probe in the region first (decision 28), or remove health",
        ),
      );
    }

    // ---------- allow.droplet across regions ----------
    if (!placed(d) || !d.region) continue;
    d.spec.allow.droplet.forEach((a, i) => {
      const caller = byName.get(a.from);
      if (!caller || !placed(caller) || !caller.region || caller.region === d.region) return;
      const ip = caller.publicIpv4 ?? (caller.status === "create" ? "known after create" : "not known yet");
      out.push(
        diag(
          "warning",
          "cross-region-caller",
          d,
          `allow.droplet[${i}].from`,
          `${a.from} is in ${caller.region} and ${d.name} is in ${d.region}: there is no VPC peering, so the firewall rule will allow ${a.from}'s PUBLIC IP (${ip}) ` +
            `on ${a.ports.map(formatPort).join(", ")}, and the traffic crosses the internet`,
        ),
      );
    });
  }

  // ---------- swarm: one region ----------
  for (const [cluster, members] of swarmClusters(desired.droplets.filter((d) => placed(d) && d.region))) {
    const regions = new Map<string, string[]>();
    for (const m of members) regions.set(m.region!, [...(regions.get(m.region!) ?? []), m.name]);
    if (regions.size < 2) continue;
    const sorted = [...regions.entries()].sort(([ra, a], [rb, b]) => b.length - a.length || ra.localeCompare(rb));
    const summary = sorted.map(([r, ns]) => `${r} (${listNames(ns)})`).join("; ");
    const main = sorted[0]![0];
    for (const m of members) {
      if (m.region === main) continue;
      out.push(
        diag(
          "error",
          "swarm-region",
          m,
          "swarm.cluster",
          `swarm cluster "${cluster}" spans regions ${summary}; all members must share one region (swarm traffic uses private IPs, and there is no VPC peering)`,
        ),
      );
    }
  }

  return out;
}

// ---------------------------------------------------------------------------------------------
// checkChange: head vs base (check --base)
// ---------------------------------------------------------------------------------------------

/** Every droplet name and site hostname of a checkout, lowercased. */
function claimedHostnames(config: InfraConfig): Set<string> {
  const out = new Set<string>();
  for (const d of config.droplets) {
    out.add(d.file.name.toLowerCase());
    for (const h of d.file.web?.hostnames ?? []) out.add(h.toLowerCase());
  }
  return out;
}

/** The hostnames the head claims (droplet names and web.hostnames) that the base did not, lowercased. */
export function introducedHostnames(base: InfraConfig, head: InfraConfig): Set<string> {
  const before = claimedHostnames(base);
  return new Set([...claimedHostnames(head)].filter((h) => !before.has(h)));
}

/** A who-list entry that is droplet:<name>; an entry that doesn't parse is the loader's to report. */
function whoNamesDroplet(v: string, name: string): boolean {
  try {
    const w = parseWhoEntry(v);
    return w.kind === "droplet" && w.name === name;
  } catch (err) {
    if (err instanceof ValueError) return false;
    throw err;
  }
}

/**
 * Checks that compare the PR's head with its base (the current main), when the CLI gets --base.
 * `desired` is the head's desired state (it holds the observed droplets); undefined when the
 * droplets could not be read.
 *  - a removed droplet file whose droplet still exists in DigitalOcean (error, decision 15:
 *    delete the droplet by hand first, then remove its file); without observed droplets the
 *    removal can't be confirmed (error);
 *  - a removed droplet file that another file still lists in allow.droplet or as a web.access
 *    droplet: caller (error);
 *  - a removed droplet file whose droplet is gone: warning that its Cloudflare side (SSH route,
 *    private name, site, tunnel routes), monitors and ssh config entry will be deleted;
 *  - a changed profile on an existing droplet: info (create-only; nothing happens).
 */
export function checkChange(base: InfraConfig, head: InfraConfig, desired?: DesiredState): Diagnostic[] {
  const out: Diagnostic[] = [];
  const headByName = new Map(head.droplets.map((e) => [e.file.name, e]));

  for (const b of base.droplets) {
    const name = b.file.name;
    const h = headByName.get(name);
    if (h) {
      // ---------- changed profile ----------
      if (b.file.profile !== h.file.profile && desired) {
        const d = desired.droplets.find((x) => x.name === name);
        if (d?.status === "exists") {
          out.push(
            diag(
              "info",
              "profile-changed",
              h,
              "profile",
              `profile changed from ${b.file.profile ?? "(none)"} to ${h.file.profile ?? "(none)"}, but ${name} already exists: droplets are create-only, so nothing changes`,
            ),
          );
        }
      }
      continue;
    }

    // ---------- removed file ----------
    const removed = { source: b.source, name };
    const referrers: string[] = [];
    for (const e of head.droplets) {
      e.file.allow.droplet.forEach((a, i) => {
        if (a.from === name) referrers.push(`${e.source} allow.droplet[${i}].from`);
      });
      // web.access droplet callers (decision 39).
      for (const r of e.file.web?.access ?? []) {
        r.who.forEach((v, i) => {
          if (whoNamesDroplet(v, name)) referrers.push(`${e.source} ${dottedPath(["web", "access", r.path, i])}`);
        });
      }
    }
    if (referrers.length) {
      out.push(
        diag(
          "error",
          "removed-droplet-referenced",
          removed,
          undefined,
          `${b.source} is removed, but other files still list ${name} as a caller: ${listNames(referrers)}. Remove those entries in the same pull request`,
        ),
      );
    }

    if (!desired) {
      out.push(
        diag(
          "error",
          "removed-droplet-unverified",
          removed,
          undefined,
          `${b.source} is removed, but the droplets could not be read to confirm that ${name} no longer exists. A droplet file may only be removed after its droplet is deleted`,
        ),
      );
      continue;
    }
    const live = desired.unmanaged.filter((d) => d.name === name);
    if (live.length) {
      out.push(
        diag(
          "error",
          "removed-droplet-exists",
          removed,
          undefined,
          `${b.source} is removed, but droplet ${name} (${live.map((d) => `id ${d.id}, ${d.region}`).join("; ")}) still exists in DigitalOcean. ` +
            "The tool never deletes droplets: to retire it, delete the droplet by hand first, then remove its file. " +
            "To keep it, restore the file",
        ),
      );
    } else {
      out.push(
        diag(
          "warning",
          "droplet-file-removed",
          removed,
          undefined,
          `${b.source} is removed and droplet ${name} no longer exists: merging deletes its Cloudflare side (SSH route, private name, site, tunnel routes, Access apps), ` +
            "its ssh config entry and the OneUptime monitors the tool owns for it (behind the delete guard, decision 33)",
        ),
      );
    }
  }
  return out;
}
