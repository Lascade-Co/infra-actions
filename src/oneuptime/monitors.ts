// F1.2a: OneUptime monitors from droplet files (decisions 22-32). See README.md in this folder.
//
// Endpoints, headers and the wire format live in ./api.ts; this file decides what to do. The ids
// of on-call policies and users come from a OneUptimeRefs resolver (./refs.ts): this file never
// builds policies or looks up members.

import { randomUUID } from "node:crypto";
import { DNS_COMMENT_MARKER, KNOWN_AFTER_CREATE } from "../core/constants.js";
import type { DesiredDroplet, DesiredMonitor, DesiredState } from "../core/desired.js";
import type { Diagnostic } from "../core/diagnostics.js";
import { ApiError, type ApiClient } from "../core/http.js";
import type { ApplyResult, Json, ModulePlan, OpFailure, PlanOp, RunContext } from "../core/plan.js";
import {
  CRITERION,
  type CriterionRole,
  listAll,
  listIncidentSeverities,
  MONITOR_PROBE_SELECT,
  MONITOR_SELECT,
  MONITOR_TYPE,
  monitorData,
  type MonitorProbeRow,
  monitorView,
  type MonitorStatusRef,
  type MonitorView,
  type MonitorWant,
  type NamedSeverity,
  type Names,
  oneUptimeClient,
  OWNER_USER_SELECT,
  type OwnerUserRow,
  type PartIds,
  partIds,
  parseTarget,
  PATHS,
  PROBE_SETTLE_MS,
  type ProjectIds,
  readMonitorProbe,
  readOwnerUser,
  readStatus,
  rowId,
  type SeverityRef,
  STATUS_SELECT,
  targetText,
  type ViewExtras,
} from "./api.js";
import type { OneUptimeRefs } from "./refs.js";

/** A monitor as the module reads it from OneUptime (fields it compares). */
export interface OneUptimeMonitor {
  id: string;
  name: string;
  description?: string;
  /** e.g. https://app.example.com/healthcheck/, or tcp://10.0.0.5:5432 for a Port monitor. */
  url?: string;
  /** "<hostname><path>" or "health:<droplet>": from the description after the marker, else the name. */
  key: string;
  /** OneUptime monitor type, e.g. Website. */
  type: string;
  /** Raw API object. */
  raw: unknown;
}

export interface OneUptimeObserved {
  /** Monitors the tool owns (marker DNS_COMMENT_MARKER in their description). */
  owned: OneUptimeMonitor[];
  /** Number of monitors the tool does not own (never touched, counted for the drift report). */
  foreignCount: number;
  /** The project's monitor statuses and incident severities (criteria refer to them by id). */
  statuses: MonitorStatusRef[];
  severities: SeverityRef[];
  /** Only opted-in routing uses this strict view; never fall back to severities. */
  routingSeverities?: NamedSeverity[];
  /** /monitor-owner-user rows of owned monitors (owner teams are never read or touched). */
  ownerUsers: OwnerUserRow[];
  /** /monitor-probe rows of owned monitors. */
  monitorProbes: MonitorProbeRow[];
}

export const EMPTY_OBSERVED: OneUptimeObserved = { owned: [], foreignCount: 0, statuses: [], severities: [], ownerUsers: [], monitorProbes: [] };

const MODULE = "oneuptime" as const;

// ---------- ownership and keys ----------

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The marker as the description's first word ("managed-by:infra-sync2" is not ours). */
const OWNED_RE = new RegExp(`^${escapeRe(DNS_COMMENT_MARKER)}(?:\\s+(\\S+))?(?:\\s|$)`);

/** A key: "<hostname><path>" (a site monitor, e.g. app.example.com/healthcheck/) or "health:<droplet>". */
const KEY_RE = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)+\/\S*|health:[a-z0-9-]+(?:\.[a-z0-9-]+)*)$/;

/**
 * The monitor's key when the tool owns it, else undefined: the word after the marker when it
 * looks like a key (so a renamed monitor keeps its identity), else the monitor's name.
 */
export function ownedKey(description: string | undefined, name: string): string | undefined {
  const m = OWNED_RE.exec(description ?? "");
  if (!m) return undefined;
  return m[1] && KEY_RE.test(m[1]) ? m[1] : name;
}

export const monitorKey = (m: Pick<DesiredMonitor, "hostname" | "path">): string => `${m.hostname}${m.path}`;
/** The key of a droplet's health: monitor: the droplet, so a changed port or path updates the same monitor. */
export const healthKey = (droplet: string): string => `health:${droplet}`;

export function monitorDescription(key: string, source: string): string {
  return `${DNS_COMMENT_MARKER} ${key} (${source}; edits made here are overwritten)`;
}

export const healthTitle = (droplet: string): string => `${droplet}: health check failed`;

// ---------- observe ----------

const clientFor = (ctx: RunContext): ApiClient | undefined => {
  const cfg = ctx.account.oneuptime;
  return cfg ? oneUptimeClient({ url: cfg.url, projectId: cfg.project_id, secrets: ctx.secrets, fetch: ctx.fetch, allowWrites: ctx.allowWrites }) : undefined;
};

/**
 * Read-only: the project's monitors, monitor statuses, incident severities, and the owner-user and
 * probe rows of the owned monitors. Requests go through Access with the service token
 * (ONEUP_ACCESS_CLIENT_ID / ONEUP_ACCESS_CLIENT_SECRET headers) plus ONEUPTIME_API_KEY.
 */
export async function observeMonitors(ctx: RunContext, routing?: DesiredState): Promise<OneUptimeObserved> {
  const client = clientFor(ctx);
  if (!client) return { ...EMPTY_OBSERVED, owned: [], ownerUsers: [], monitorProbes: [] };

  const owned: OneUptimeMonitor[] = [];
  let foreignCount = 0;
  for (const row of await listAll(client, PATHS.monitorList, MONITOR_SELECT)) {
    const id = rowId(row);
    const name = typeof row["name"] === "string" ? row["name"] : "";
    const description = typeof row["description"] === "string" ? row["description"] : undefined;
    const key = id ? ownedKey(description, name) : undefined;
    if (!id || key === undefined) {
      foreignCount++;
      continue;
    }
    const view = monitorView(row, { statuses: new Map(), severities: new Map() });
    owned.push({
      id,
      name,
      ...(description !== undefined ? { description } : {}),
      ...(view.url ? { url: view.url } : {}),
      key,
      type: view.type,
      raw: row,
    });
  }

  const statuses = (await listAll(client, PATHS.monitorStatusList, STATUS_SELECT)).map(readStatus).filter((s): s is MonitorStatusRef => !!s);
  const incident = await listIncidentSeverities(client, !!routing).catch((error) => {
    // Only a routing-only read can degrade to a warning in shadow. Preserve the
    // legacy failure whenever an existing or desired monitor depends on the list.
    if (!routing || owned.length || routing.droplets.some((d) => d.monitors.length || d.healthMonitor)) throw error;
    return { severities: [], routingSeverities: [] };
  });
  // Project-wide lists (one paged read each), kept only for owned monitors.
  const ownedIds = new Set(owned.map((m) => m.id));
  const ownerUsers = (await listAll(client, PATHS.monitorOwnerUserList, OWNER_USER_SELECT))
    .map(readOwnerUser)
    .filter((r): r is OwnerUserRow => !!r && ownedIds.has(r.monitorId));
  const monitorProbes = (await listAll(client, PATHS.monitorProbeList, MONITOR_PROBE_SELECT))
    .map(readMonitorProbe)
    .filter((r): r is MonitorProbeRow => !!r && ownedIds.has(r.monitorId));

  return { owned, foreignCount, statuses, ...incident, ownerUsers, monitorProbes };
}

// ---------- plan ----------

/**
 * The statuses and severities the monitors' criteria use: operational, offline, the most severe
 * severity (origin and health monitors) and the least severe (brand monitors, decision 34).
 */
export function projectIds(observed: OneUptimeObserved): { ids?: ProjectIds; missing: string[] } {
  const byPriority = (a: MonitorStatusRef, b: MonitorStatusRef) => a.priority - b.priority || a.id.localeCompare(b.id);
  const operational = observed.statuses.filter((s) => s.operational).sort(byPriority)[0];
  const offline = observed.statuses.filter((s) => s.offline).sort(byPriority)[0];
  const severity = [...observed.severities].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))[0];
  const missing = [
    ...(operational ? [] : ["a monitor status marked operational"]),
    ...(offline ? [] : ["a monitor status marked offline"]),
    ...(severity ? [] : ["an incident severity"]),
  ];
  if (!operational || !offline || !severity) return { missing };
  const least = [...observed.severities].sort((a, b) => b.order - a.order || a.id.localeCompare(b.id))[0]!;
  return { ids: { operationalStatusId: operational.id, offlineStatusId: offline.id, incidentSeverityId: severity.id, minorSeverityId: least.id }, missing };
}

/** Stands in for the id of an owner set's policy that the policies step creates in this apply. */
export const pendingPolicyId = (ownerSetId: string): string => `(policy for owners ${ownerSetId})`;
export const policyLabel = (ownerSetId: string): string => `owners ${ownerSetId}`;
export const pendingPolicyLabel = (ownerSetId: string): string => `owners ${ownerSetId} (policy created in this apply)`;

const viewJson = (v: MonitorView): Json => v as unknown as Json;

const MANAGED_EXTRAS = ["owners", "probes"] as const;
type Change = "monitor" | "owners" | "probes";

/** Which parts differ: the monitor itself (one PUT), its owner rows, its probe rows. */
function changes(before: MonitorView, after: MonitorView): { fields: string[]; parts: Change[] } {
  const fields = (Object.keys(after) as Array<keyof MonitorView>).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
  const parts: Change[] = [];
  if (fields.some((f) => !(MANAGED_EXTRAS as readonly string[]).includes(f))) parts.push("monitor");
  if (fields.includes("owners")) parts.push("owners");
  if (fields.includes("probes")) parts.push("probes");
  return { fields, parts };
}

function idsFor(project: ProjectIds, monitorId?: string, parts?: PartIds): Record<string, string> {
  const { minorSeverityId: _minor, ...chosen } = project;
  const ids: Record<string, string> = { ...chosen };
  if (monitorId) ids["monitorId"] = monitorId;
  if (parts?.step) ids["stepId"] = parts.step;
  if (parts?.incident) ids["incidentId"] = parts.incident;
  for (const [role, id] of Object.entries(parts?.criteria ?? {})) if (id) ids[`criterion.${role}`] = id;
  return ids;
}

const OWNER_ROW = "ownerRow:";
const PROBE_ROW = "probeRow:";

/** One monitor a droplet file asks for. */
interface Wanted {
  key: string;
  droplet: DesiredDroplet;
  want: MonitorWant;
  /** health monitors: the region's probe, the only one left enabled. */
  probeId?: string;
  /** The droplet is created in this apply: its private IP is not known yet. */
  pending: boolean;
  /** A brand hostname: its incidents get the least severe severity (decision 34). */
  minor?: boolean;
}

function siteWant(d: DesiredDroplet, m: DesiredMonitor): Wanted {
  const key = monitorKey(m);
  return {
    key,
    droplet: d,
    pending: false,
    want: {
      name: m.title,
      description: monitorDescription(key, d.source),
      type: MONITOR_TYPE.website,
      target: { kind: "url", url: `https://${key}` },
      acceptApp404: m.acceptApp404,
      incidentTitle: m.title,
      onCallPolicyIds: [],
    },
    ...(m.role === "brand" ? { minor: true } : {}),
  };
}

/** The health: monitor (decision 25), or why there is none this run. */
function healthWant(d: DesiredDroplet): Wanted | { skip: "no-probe" | "no-ip" } {
  const h = d.healthMonitor!;
  if (!h.probeId) return { skip: "no-probe" }; // src/checks reports health: in a region without a probe
  const pending = !h.privateIpv4 && d.status === "create";
  if (!h.privateIpv4 && !pending) return { skip: "no-ip" };
  const ip = h.privateIpv4 ?? KNOWN_AFTER_CREATE;
  const key = healthKey(d.name);
  const title = healthTitle(d.name);
  return {
    key,
    droplet: d,
    probeId: h.probeId,
    pending,
    want: {
      name: title,
      description: monitorDescription(key, d.source),
      type: h.type === "tcp" ? MONITOR_TYPE.port : MONITOR_TYPE.website,
      target: h.type === "tcp" ? { kind: "tcp", ip, port: h.port } : { kind: "url", url: `http://${ip}:${h.port}${h.path ?? "/"}` },
      acceptApp404: false,
      incidentTitle: title,
      onCallPolicyIds: [],
    },
  };
}

/**
 * Pure: one Website monitor per name of each site (decision 24 as amended) and one monitor per
 * health: entry (decision 25). Each pages its droplet's owner-set policy and has the owners as
 * monitor owners, resolved through `refs` (the provider in index.ts always passes them). Without
 * refs (tests only) monitors page no policy and owners are left as they are.
 *
 * Create and update owned monitors only; an owned monitor no file wants, a duplicate or one of the
 * wrong type is a `report` op (delete by hand). Foreign monitors never appear.
 */
export function planMonitors(desired: DesiredState, observed: OneUptimeObserved, refs?: OneUptimeRefs): ModulePlan {
  const cfg = desired.account.oneuptime;
  const diagnostics: Diagnostic[] = [];
  if (!cfg) {
    return {
      module: MODULE,
      ops: [],
      unchanged: 0,
      diagnostics: [{ level: "info", code: "oneuptime-not-configured", message: "account.yaml has no oneuptime section: no monitors are planned" }],
    };
  }
  if (!refs) {
    diagnostics.push({
      level: "info",
      code: "oneuptime-owners-not-wired",
      message: "monitor owners and on-call policies were not passed to the monitors: they page no policy and their owners are left as they are",
    });
  }

  // What the files want, by key.
  const wants = new Map<string, Wanted>();
  /** Keys a file still declares but that can't be planned this run: never reported as unwanted. */
  const held = new Set<string>();
  const add = (w: Wanted) => {
    const prev = wants.get(w.key);
    if (prev) {
      diagnostics.push({
        level: "error",
        code: "duplicate-monitor",
        file: w.droplet.source,
        droplet: w.droplet.name,
        message: `monitor ${w.key} is also declared by ${prev.droplet.source}; each monitor may be declared once`,
      });
      return;
    }
    wants.set(w.key, w);
  };
  for (const d of desired.droplets) {
    // A monitored path that needs a login is reported by src/checks (monitor-health-weak).
    for (const m of d.monitors) add(siteWant(d, m));
    if (d.healthMonitor) {
      const h = healthWant(d);
      if ("skip" in h) {
        held.add(healthKey(d.name));
        if (h.skip === "no-ip" && d.status === "exists") {
          diagnostics.push({
            level: "warning",
            code: "health-monitor-no-ip",
            file: d.source,
            droplet: d.name,
            message: `${d.name} has no private IP, so its health: monitor can't be planned; it is planned once the droplet has one`,
          });
        }
      } else {
        add(h);
      }
    }
  }

  // Owners and policies, through refs.
  const users = new Map<string, string>(); // user id -> email
  const policies = new Map<string, string>(); // policy id (or placeholder) -> label
  const ownerIds = new Map<string, string[]>(); // droplet name -> owner user ids
  if (refs) {
    const dropletsWithMonitors = new Set([...wants.values()].map((w) => w.droplet.name));
    for (const d of desired.droplets) {
      if (d.ownerSetId) {
        const pid = refs.policyIdForSet(d.ownerSetId);
        if (pid) policies.set(pid, policyLabel(d.ownerSetId));
        else policies.set(pendingPolicyId(d.ownerSetId), pendingPolicyLabel(d.ownerSetId));
      }
      const ids: string[] = [];
      const missing: string[] = [];
      for (const e of d.ownerEmails) {
        const u = refs.userIdForEmail(e);
        if (u) {
          users.set(u, e);
          ids.push(u);
        } else {
          missing.push(e);
        }
      }
      ownerIds.set(d.name, ids);
      if (missing.length && dropletsWithMonitors.has(d.name)) {
        diagnostics.push({
          level: "warning",
          code: "monitor-owners-not-users",
          file: d.source,
          droplet: d.name,
          message: `${missing.length} of ${d.ownerEmails.length} owner(s) of ${d.name} are not users in the OneUptime project yet (${missing.join(", ")}): its monitors leave them out as owners until they join; the next apply adds them`,
        });
      }
    }
  }
  const policyFor = (d: DesiredDroplet): string[] => {
    if (!refs || !d.ownerSetId) return [];
    return [refs.policyIdForSet(d.ownerSetId) ?? pendingPolicyId(d.ownerSetId)];
  };
  const pagesNote = (d: DesiredDroplet): string =>
    refs && d.ownerSetId && !refs.policyIdForSet(d.ownerSetId) ? `; pages ${pendingPolicyLabel(d.ownerSetId)}` : "";

  // Owned monitors by key; extra ones with the same key are duplicates.
  const byKey = new Map<string, OneUptimeMonitor[]>();
  for (const m of [...observed.owned].sort((a, b) => a.id.localeCompare(b.id))) byKey.set(m.key, [...(byKey.get(m.key) ?? []), m]);
  const ownerRows = (id: string) => observed.ownerUsers.filter((r) => r.monitorId === id);
  const probeRows = (id: string) => observed.monitorProbes.filter((r) => r.monitorId === id);

  const probeNames = new Map(Object.entries(cfg.probes ?? {}).map(([region, id]) => [id, region]));
  const names: Names = {
    statuses: new Map(observed.statuses.map((s) => [s.id, s.name])),
    severities: new Map(observed.severities.map((s) => [s.id, s.name])),
    policies,
    users,
    probes: probeNames,
  };
  const project = projectIds(observed);
  if (!project.ids && wants.size) {
    diagnostics.push({
      level: "error",
      code: "oneuptime-project",
      message: `the OneUptime project has no ${project.missing.join(", no ")}; monitors can't be created or updated until it does`,
    });
  }

  const ops: PlanOp[] = [];
  const reports: PlanOp[] = [];
  let unchanged = 0;
  const currentView = (m: OneUptimeMonitor, managed: { owners: boolean; probes: boolean }): MonitorView => {
    const extras: ViewExtras = {
      ...(managed.owners ? { ownerUserIds: ownerRows(m.id).map((r) => r.userId) } : {}),
      ...(managed.probes ? { probes: probeRows(m.id) } : {}),
    };
    return monitorView(m.raw as Record<string, unknown>, names, extras);
  };
  const deletes: PlanOp[] = [];
  const remove = (m: OneUptimeMonitor, reason: string, droplet?: string) =>
    deletes.push({
      provider: MODULE,
      module: MODULE,
      kind: "monitor",
      key: m.key,
      action: "delete",
      before: viewJson(currentView(m, { owners: !!refs, probes: false })),
      after: null,
      reason,
      ...(droplet ? { droplet } : {}),
      ids: { monitorId: m.id },
    });
  const report = (m: OneUptimeMonitor, reason: string, droplet?: string) =>
    reports.push({
      provider: MODULE,
      module: MODULE,
      kind: "monitor",
      key: m.key,
      action: "report",
      before: viewJson(currentView(m, { owners: !!refs, probes: false })),
      after: null,
      reason,
      ...(droplet ? { droplet } : {}),
      ids: { monitorId: m.id },
    });

  for (const key of [...wants.keys()].sort()) {
    const w = wants.get(key)!;
    const { droplet } = w;
    const found = byKey.get(key) ?? [];
    const current = found.shift();
    if (!project.ids) continue; // error diagnostic above
    if (current && current.type !== w.want.type) {
      report(
        current,
        `monitor type is ${current.type || "unknown"}, not ${w.want.type}, and OneUptime can't change a monitor's type: delete it by hand and the next apply creates it`,
        droplet.name,
      );
      continue;
    }
    const want: MonitorWant = { ...w.want, onCallPolicyIds: policyFor(droplet) };
    // Brand monitors open their incidents at the least severe severity (decision 34): owners'
    // notification rules can then make them Telegram-only. The chosen id travels in the op's ids.
    const ids: ProjectIds = w.minor ? { ...project.ids, incidentSeverityId: project.ids.minorSeverityId ?? project.ids.incidentSeverityId } : project.ids;
    const managed = { owners: !!refs, probes: w.probeId !== undefined };
    const extras: ViewExtras = {
      ...(managed.owners ? { ownerUserIds: ownerIds.get(droplet.name) ?? [] } : {}),
      ...(w.probeId ? { probes: [{ probeId: w.probeId, enabled: true }] } : {}),
    };
    // Ids of parts don't show in the view, so placeholders do here.
    const after = monitorView(monitorData(want, ids, {}, () => "", true), names, extras);
    const opIds = (base: Record<string, string>): Record<string, string> => ({
      ...base,
      ...(refs && droplet.ownerSetId ? { ownerSetId: droplet.ownerSetId } : {}),
      ...(w.probeId ? { probeId: w.probeId } : {}),
    });
    if (!current) {
      ops.push({
        provider: MODULE,
        module: MODULE,
        kind: "monitor",
        key,
        action: "create",
        before: null,
        after: viewJson(after),
        reason: `${droplet.source} declares a monitor for ${targetText(want.target)}${pagesNote(droplet)}`,
        droplet: droplet.name,
        ids: opIds(idsFor(ids)),
        ...(w.pending ? { pending: true } : {}),
      });
      continue;
    }
    const before = currentView(current, managed);
    const diff = changes(before, after);
    if (!diff.fields.length) {
      unchanged++;
      continue;
    }
    const rowIds: Record<string, string> = {};
    if (managed.owners) for (const r of ownerRows(current.id)) rowIds[`${OWNER_ROW}${r.id}`] = r.userId;
    if (managed.probes) for (const r of probeRows(current.id)) rowIds[`${PROBE_ROW}${r.id}`] = `${r.probeId} ${r.enabled ? "on" : "off"}`;
    ops.push({
      provider: MODULE,
      module: MODULE,
      kind: "monitor",
      key,
      action: "update",
      before: viewJson(before),
      after: viewJson(after),
      reason: `${diff.fields.join(", ")} differ${diff.fields.length === 1 ? "s" : ""} from ${droplet.source}${pagesNote(droplet)}`,
      droplet: droplet.name,
      ids: { ...opIds(idsFor(ids, current.id, partIds(current.raw as Record<string, unknown>))), ...rowIds, changes: diff.parts.join(",") },
      ...(w.pending ? { pending: true } : {}),
    });
  }

  for (const [key, left] of byKey) {
    if (held.has(key) && !wants.has(key)) continue; // declared, just not plannable this run
    const wanted = wants.get(key);
    // The first of a wanted key was taken above (shift); what is left is duplicates or unwanted.
    for (const m of left) {
      remove(
        m,
        wanted ? `another owned monitor already checks ${key}: this duplicate is deleted` : `no droplet file declares ${key} any more`,
        wanted?.droplet.name,
      );
    }
  }

  // Delete guard (decision 33), the same rails as Cloudflare's (account.cloudflare.guards): a bug
  // that drops every monitor from the desired state must not delete them all. Blocked deletes
  // become report ops that say what would have been deleted.
  if (deletes.length) {
    const g = desired.account.cloudflare.guards;
    const owned = observed.owned.length;
    const fraction = owned ? deletes.length / owned : 1;
    const block =
      deletes.length > g.max_deletes
        ? `refusing to delete ${deletes.length} monitors (> guards.max_deletes=${g.max_deletes}); raise account.cloudflare.guards in its own pull request if this is intended`
        : deletes.length > 6 && fraction > g.max_delete_fraction
          ? `refusing to delete ${deletes.length} of ${owned} owned monitors (${Math.round(fraction * 100)}% > ${Math.round(g.max_delete_fraction * 100)}%); raise account.cloudflare.guards in its own pull request if this is intended`
          : undefined;
    if (block) {
      diagnostics.push({ level: "warning", code: "oneuptime-guard", message: block });
      for (const d of deletes) reports.push({ ...d, action: "report", heldAction: "delete", reason: `${d.reason}; not deleted: ${block}` });
    } else {
      reports.push(...deletes);
    }
  }

  reports.sort((a, b) => a.key.localeCompare(b.key) || String(a.ids?.["monitorId"]).localeCompare(String(b.ids?.["monitorId"])));
  return { module: MODULE, ops: [...ops, ...reports], unchanged, diagnostics };
}

// ---------- apply ----------

interface ApplyWant {
  want: Omit<MonitorWant, "onCallPolicyIds">;
  /** Owner emails (only when owners are managed). */
  owners?: string[];
  /** Probes are managed (health monitors). */
  pinned: boolean;
}

function wantFromView(v: Json | null): ApplyWant {
  const o = (v ?? {}) as Record<string, Json>;
  const s = (k: string) => (typeof o[k] === "string" ? (o[k] as string) : undefined);
  const name = s("name");
  const description = s("description");
  const type = s("type");
  const target = type !== undefined ? parseTarget(type, s("url") ?? "") : undefined;
  const incidentTitle = s("incidentTitle");
  if (!name || description === undefined || !target || incidentTitle === undefined || typeof o["acceptApp404"] !== "boolean") {
    throw new Error("monitor op has no usable `after`");
  }
  if (targetText(target).includes(KNOWN_AFTER_CREATE)) throw new Error("monitor op still waits for the droplet's private IP");
  const owners = o["owners"];
  return {
    want: { name, description, type: type as MonitorWant["type"], target, acceptApp404: o["acceptApp404"], incidentTitle },
    ...(Array.isArray(owners) ? { owners: owners.filter((x): x is string => typeof x === "string") } : {}),
    pinned: Array.isArray(o["probes"]),
  };
}

function opParts(ids: Record<string, string>): { project: ProjectIds; parts: PartIds } {
  const need = (k: string) => {
    const v = ids[k];
    if (!v) throw new Error(`monitor op is missing ids.${k}`);
    return v;
  };
  const criteria: Partial<Record<CriterionRole, string>> = {};
  for (const role of Object.keys(CRITERION) as CriterionRole[]) if (ids[`criterion.${role}`]) criteria[role] = ids[`criterion.${role}`]!;
  return {
    project: { operationalStatusId: need("operationalStatusId"), offlineStatusId: need("offlineStatusId"), incidentSeverityId: need("incidentSeverityId") },
    parts: { ...(ids["stepId"] ? { step: ids["stepId"] } : {}), ...(ids["incidentId"] ? { incident: ids["incidentId"] } : {}), criteria },
  };
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The owner set's policy, resolved now (the policies step has run before the monitors). */
function policyIds(ids: Record<string, string>, refs: OneUptimeRefs | undefined): string[] {
  const set = ids["ownerSetId"];
  if (!set) return [];
  const pid = refs?.policyIdForSet(set);
  if (!pid) throw new Error(`the on-call policy of owners ${set} does not exist; the policies must be applied before the monitors`);
  return [pid];
}

/**
 * The planned owners' user ids. One that resolved at plan time but not now fails the op: syncing
 * without it would delete that owner's row (e.g. if apply were handed refs without the users).
 */
function ownerUserIds(emails: readonly string[], refs: OneUptimeRefs | undefined): string[] {
  const missing = emails.filter((e) => !refs?.userIdForEmail(e));
  if (missing.length) throw new Error(`${missing.length} planned owner(s) are not OneUptime users at apply (${missing.join(", ")}); the refs must include the members`);
  return [...new Set(emails.map((e) => refs!.userIdForEmail(e)!))];
}

/** Pins a monitor to one probe: that probe's row enabled (created when missing) first, then every other row disabled. */
async function pinProbe(client: ApiClient, monitorId: string, probeId: string, rows: readonly MonitorProbeRow[]): Promise<void> {
  const pin = rows.find((r) => r.probeId === probeId);
  if (!pin) {
    try {
      await client.request("POST", PATHS.monitorProbeCreate, { body: { data: { monitorId, probeId, isEnabled: true } } });
    } catch (e) {
      // Attached meanwhile by OneUptime's own create chain: it is enabled by default.
      if (!/already added/i.test(errText(e))) throw e;
    }
  } else if (!pin.enabled) {
    await client.request("PUT", PATHS.monitorProbeUpdate(pin.id), { body: { data: { isEnabled: true } } });
  }
  for (const r of rows) {
    if (r.probeId !== probeId && r.enabled) await client.request("PUT", PATHS.monitorProbeUpdate(r.id), { body: { data: { isEnabled: false } } });
  }
}

/** Adds the missing owner-user rows and removes the ones of users who aren't owners. Owner teams are never touched. */
async function syncOwners(client: ApiClient, monitorId: string, want: readonly string[], rows: ReadonlyArray<{ id: string; userId: string }>): Promise<void> {
  const have = new Set(rows.map((r) => r.userId));
  for (const userId of want) {
    // isOwnerNotified: as a create with miscDataProps.ownerUsers, no "you are an owner" email.
    if (!have.has(userId)) await client.request("POST", PATHS.monitorOwnerUserCreate, { body: { data: { monitorId, userId, isOwnerNotified: true } } });
  }
  const keep = new Set(want);
  for (const r of rows) if (!keep.has(r.userId)) await client.request("DELETE", PATHS.monitorOwnerUserDelete(r.id));
}

const rowsFromIds = <T>(ids: Record<string, string>, prefix: string, read: (id: string, v: string) => T | undefined): T[] =>
  Object.entries(ids).flatMap(([k, v]) => {
    if (!k.startsWith(prefix)) return [];
    const r = read(k.slice(prefix.length), v);
    return r ? [r] : [];
  });

/**
 * Creates, updates and deletes owned monitors (and their owner and probe rows) through the API, in
 * plan order (deletes come last: the plan puts them after the creates and updates). Deletes are
 * only planned for monitors carrying the marker, behind the delete guard (decision 33). `refs` must be fresh: the engine refreshes it after the policies (and
 * members) were applied, so a policy created in this apply resolves here. Without refs (tests only)
 * an op that pages an owner set fails. Stops at the first failure: the ops after it are skipped.
 * `report` ops are skipped.
 */
export async function applyMonitors(
  ctx: RunContext,
  ops: PlanOp[],
  refs: OneUptimeRefs | undefined,
  newId: () => string = randomUUID,
): Promise<ApplyResult> {
  const result: ApplyResult = { module: MODULE, applied: [], failed: [], skipped: [] };
  const mine = ops.filter((op) => op.module === MODULE);
  let stopped: OpFailure | undefined;
  const client = mine.some((op) => op.action !== "report") ? clientFor(ctx) : undefined;

  for (const op of mine) {
    if (op.action === "report") {
      result.skipped.push({ op, reason: "report only" });
      continue;
    }
    if (stopped) {
      result.skipped.push({ op, reason: "an earlier monitor change failed" });
      continue;
    }
    if (op.action === "delete") {
      try {
        if (!client) throw new Error("account.yaml has no oneuptime section");
        const id = op.ids?.["monitorId"];
        if (!id) throw new Error("delete op is missing ids.monitorId");
        try {
          await client.request("DELETE", PATHS.monitorDelete(id));
        } catch (e) {
          // Already gone (deleted by hand since the plan): the goal is reached.
          if (!(e instanceof ApiError && e.status === 404)) throw e;
        }
        result.applied.push(op);
      } catch (e) {
        stopped = { op, error: ctx.secrets.redact(errText(e)) };
        result.failed.push(stopped);
      }
      continue;
    }
    try {
      if (!client) throw new Error("account.yaml has no oneuptime section");
      const ids = op.ids ?? {};
      const { want, owners, pinned } = wantFromView(op.after);
      const { project, parts } = opParts(ids);
      const full: MonitorWant = { ...want, onCallPolicyIds: policyIds(ids, refs) };
      const userIds = owners ? ownerUserIds(owners, refs) : undefined;
      const probeId = ids["probeId"];
      if (pinned && !probeId) throw new Error("monitor op is missing ids.probeId");
      if (op.action === "create") {
        const created = await client.request<Record<string, unknown>>("POST", PATHS.monitorCreate, {
          body: { data: monitorData(full, project, {}, newId, true), ...(userIds?.length ? { miscDataProps: { ownerUsers: userIds } } : {}) },
        });
        if (pinned) {
          const monitorId = created && typeof created === "object" ? rowId(created) : undefined;
          if (!monitorId) throw new Error("the monitor create answered no id; pin its probe by hand or let the next apply do it");
          // OneUptime attaches its default probes after answering (un-awaited): let it, then pin.
          await ctx.sleep(PROBE_SETTLE_MS);
          // Filtered again here: a server that ignored the query must not let this touch other monitors' rows.
          const rows = (await listAll(client, PATHS.monitorProbeList, MONITOR_PROBE_SELECT, { monitorId }))
            .map(readMonitorProbe)
            .filter((r): r is MonitorProbeRow => !!r && r.monitorId === monitorId);
          await pinProbe(client, monitorId, probeId!, rows);
        }
      } else {
        const monitorId = ids["monitorId"];
        if (!monitorId) throw new Error("monitor op is missing ids.monitorId");
        const what = new Set((ids["changes"] ?? "monitor").split(","));
        if (what.has("monitor")) await client.request("PUT", PATHS.monitorUpdate(monitorId), { body: { data: monitorData(full, project, parts, newId, false) } });
        if (what.has("owners") && userIds) {
          await syncOwners(client, monitorId, userIds, rowsFromIds(ids, OWNER_ROW, (id, userId) => ({ id, userId })));
        }
        if (what.has("probes") && pinned) {
          const rows = rowsFromIds(ids, PROBE_ROW, (id, v): MonitorProbeRow | undefined => {
            const [pid, state] = v.split(" ");
            return pid ? { id, monitorId, probeId: pid, enabled: state === "on" } : undefined;
          });
          await pinProbe(client, monitorId, probeId!, rows);
        }
      }
      result.applied.push(op);
    } catch (e) {
      stopped = { op, error: ctx.secrets.redact(errText(e)) };
      result.failed.push(stopped);
    }
  }
  return result;
}
