// OneUptime REST API: every endpoint, header and wire shape this module uses, in one file,
// so a OneUptime version that differs is fixed here after the first live read-only run.
//
// Written for OneUptime 11.6.2 (commit fe4214db, the version that runs), read from its source
// (2026-11-30). Paths below are relative to that source tree.
//   - CRUD routes per model under /api (Common/Server/API/BaseAPI.ts):
//       POST   /api/<model>/get-list?skip=&limit=   body { query, select, sort }   (a read)
//       POST   /api/<model>                         body { data, miscDataProps? } (create)
//       PUT    /api/<model>/:id                     body { data }                 (update)
//       DELETE /api/<model>/:id                                                   (delete)
//     List answers { count, skip, limit, data: [{ _id, ... }] }. Default limit 10, at most 10000.
//     An empty `select` returns only `_id`.
//   - Auth (Common/Server/Middleware/ProjectAuthorization.ts): header `ApiKey`. With an API key the
//     project is the key's own (tenantId = the key's projectId); the `ProjectID` header the client
//     still sends is ignored for API keys.
//   - Monitor (Common/Models/DatabaseModels/Monitor.ts): name, description, monitorType (create
//     only: its update permission is empty), monitoringInterval (cron), monitorSteps.
//   - monitorSteps is nested { _type, value } objects (MonitorSteps -> MonitorStep -> MonitorCriteria
//     -> MonitorCriteriaInstance). Criteria are judged in order and the first match decides. The
//     tool always sends step and criteria ids.
//   - Only the first step is judged: 11.6.2 accepts several steps but the server evaluates step 1
//     (the dashboard's "Add Step" is commented out). So the tool writes exactly one step per monitor
//     and one monitor per name (decision 24 as amended).
//   - Criteria need a non-empty `description`, incidents a title, description and severity
//     (MonitorCriteriaInstance.getValidationError): without them the dashboard refuses to save an
//     edit of the monitor.
//   - Website monitors probe with HEAD unless a criteria reads the response body, then GET
//     (Probe/Utils/Monitors/Monitor.ts isHeadRequest); a HEAD that fails or answers outside
//     2xx/3xx is retried as GET. Seen live (2026-12-01): any answer outside 2xx (a 302, a 404) is
//     recorded with isOnline: false, together with its status code and body, so "Is Online" means
//     "answered 2xx", not "answered". Healthy criteria therefore judge the status code alone.
//   - Port monitors (MonitorType "Port"): `monitorDestination` { _type: "IP", value } (or a
//     Hostname), `monitorDestinationPort` { _type: "Port", value: <number> }; a TCP connect
//     (Probe/Utils/Monitors/MonitorTypes/PortMonitor.ts). They record "Is Online" and the response
//     time only: no status code.
//   - "Response Body" filters support only Contains / Not Contains, and match nothing when the body
//     is empty (Common/Server/Utils/Monitor/Criteria/APIRequestCriteria.ts).
//   - A criteria filter can be judged over a window: `evaluateOverTime: true` with
//     `evaluateOverTimeOptions { timeValueInMinutes, evaluateOverTimeType: "All Values" }`
//     (Common/Types/Monitor/CriteriaFilter.ts). "Is Online" is recorded for every probe check
//     (MonitorMetricUtil), "Response Status Code" for checks that got an answer, so both may be
//     windowed. 11.6.2 has NO window-coverage check (EvaluateOverTime.ts returns the samples it
//     finds; newer versions added isWindowCovered): a window with only one sample, as a brand-new
//     monitor has, satisfies "All Values" on its first failing check. Windows are per monitor,
//     across all its probes.
//   - A step's `requestTimeoutInMs` (default and cap 60000) and `retryCount` (retries within one
//     check; default and cap 3) apply to Website and Port monitors. Never send `retryCount: 0`: the
//     probe reads it as `retry || 5` (PortMonitor.ts, WebsiteMonitor.ts), i.e. five retries.
//   - Ungrouped monitors stop at the first matching criteria. When a check matches a different
//     criteria than the one that opened an incident, or none (the monitor then takes the default
//     status), an auto-resolving incident is resolved (MonitorIncident.ts). So the tool adds no
//     "inconclusive" criteria for timeouts: matching one would resolve an open incident mid-outage.
//   - An incident pages on-call policies through `CriteriaIncident.onCallPolicyIds`.
//   - Owners: `/monitor-owner-user` rows (monitorId, userId, isOwnerNotified). A create takes
//     `miscDataProps.ownerUsers` (user ids) and adds the rows itself.
//   - Probes: `/monitor-probe` rows (monitorId, probeId, isEnabled). Creating a second row for the
//     same monitor and probe fails ("Probe is already added to this monitor.").
//   - A monitor create is not atomic (MonitorService.onCreateSuccess): after the response, an
//     un-awaited chain attaches every probe with `shouldAutoEnableProbeOnNewMonitors` and adds the
//     `miscDataProps` owners, logging (not returning) any error. So right after a create the probe
//     and owner rows may not exist yet; the plan compares them on every run and repairs them.
//   - The tenant column (projectId) of a create is filled from the API key's project
//     (DatabaseService), so `data` carries no projectId.

import { ApiClient, type FetchFn } from "../core/http.js";
import type { Json } from "../core/plan.js";
import type { Secrets } from "../core/secrets.js";
import { distinctRoutingIds } from "./refs.js";

// ---------- endpoints and headers ----------

export const API_PREFIX = "/api";
const enc = encodeURIComponent;
export const PATHS = {
  monitorList: "/monitor/get-list",
  monitorCreate: "/monitor",
  monitorUpdate: (id: string): string => `/monitor/${enc(id)}`,
  monitorDelete: (id: string): string => `/monitor/${enc(id)}`,
  monitorStatusList: "/monitor-status/get-list",
  incidentSeverityList: "/incident-severity/get-list",
  alertSeverityList: "/alert-severity/get-list",
  onCallPolicyList: "/on-call-duty-policy/get-list",
  monitorOwnerUserList: "/monitor-owner-user/get-list",
  monitorOwnerUserCreate: "/monitor-owner-user",
  monitorOwnerUserDelete: (id: string): string => `/monitor-owner-user/${enc(id)}`,
  monitorProbeList: "/monitor-probe/get-list",
  monitorProbeCreate: "/monitor-probe",
  monitorProbeUpdate: (id: string): string => `/monitor-probe/${enc(id)}`,
} as const;
export const PAGE_SIZE = 100;
/** Stop paging after this many rows (a broken `count` must not loop forever). */
export const MAX_ROWS = 10000;

export function oneUptimeClient(opts: { url: string; projectId: string; secrets: Secrets; fetch: FetchFn; allowWrites: boolean }): ApiClient {
  return new ApiClient({
    baseUrl: `${opts.url.replace(/\/+$/, "")}${API_PREFIX}`,
    headers: {
      // Cloudflare Access service token: OneUptime sits behind the staff login.
      "CF-Access-Client-Id": opts.secrets.require("ONEUP_ACCESS_CLIENT_ID"),
      "CF-Access-Client-Secret": opts.secrets.require("ONEUP_ACCESS_CLIENT_SECRET"),
      ApiKey: opts.secrets.require("ONEUPTIME_API_KEY"),
      // Ignored by 11.6.2 for API keys (the project is the key's own); sent for older versions.
      ProjectID: opts.projectId,
    },
    fetch: opts.fetch,
    allowWrites: opts.allowWrites,
    name: "oneuptime",
  });
}

interface ListPage {
  count?: number;
  skip?: number;
  data?: unknown[];
}

interface ListedRows {
  rows: Record<string, unknown>[];
  complete: boolean;
}

/** Every row of a list endpoint (POST get-list is a read), page by page; `query` filters (e.g. { monitorId }). */
export async function listAll(
  client: ApiClient,
  path: string,
  select: Record<string, boolean>,
  query: Record<string, Json> = {},
): Promise<Record<string, unknown>[]> {
  return (await listPages(client, path, select, query)).rows;
}

/** Keep the legacy list view even when a catalog is incomplete for routing. */
async function listPages(
  client: ApiClient, path: string, select: Record<string, boolean>, query: Record<string, Json> = {},
  acceptCompletePage?: (rows: Record<string, unknown>[]) => boolean,
): Promise<ListedRows> {
  const out: Record<string, unknown>[] = [];
  let expected: number | undefined;
  let complete = true;
  for (let skip = 0; skip < MAX_ROWS; skip += PAGE_SIZE) {
    const page = await client.request<ListPage>("POST", path, {
      query: { skip, limit: PAGE_SIZE },
      // The sort field must also be selected: OneUptime 11.6.2 pages a list that selects a
      // relation (e.g. team-member's user.email) through a DISTINCT sub-query, and Postgres then
      // fails with "column distinctAlias.<Model>_createdAt does not exist" (HTTP 500).
      body: { query, select: { ...select, createdAt: true }, sort: { createdAt: "ASC" } },
      read: true,
    });
    const rows = Array.isArray(page.data) ? page.data : [];
    for (const r of rows) if (r && typeof r === "object") out.push(r as Record<string, unknown>);
    const count = typeof page.count === "number" ? page.count : undefined;
    if (skip === 0) expected = count;
    if (!Number.isSafeInteger(count) || count !== expected || (page.skip !== undefined && page.skip !== skip)
      || !Array.isArray(page.data) || rows.length > PAGE_SIZE || out.length !== skip + rows.length) complete = false;
    // Alerts have no legacy consumer for a partial list. Once completeness is
    // impossible, discard the prefix instead of reading up to MAX_ROWS.
    if (acceptCompletePage && (!complete || count === undefined || count > MAX_ROWS || count < out.length || !acceptCompletePage(out.slice(skip)))) {
      return { rows: [], complete: false };
    }
    if (rows.length < PAGE_SIZE || (count !== undefined && out.length >= count)) break;
  }
  return { rows: out, complete: complete && out.length === expected };
}

// ---------- reading rows ----------

/** Unwraps OneUptime's { _type, value } serialisation (ObjectID, URL, MonitorSteps...). */
export function unwrap(v: unknown): unknown {
  if (v && typeof v === "object" && !Array.isArray(v) && "_type" in v && "value" in v) return (v as { value: unknown }).value;
  return v;
}

const str = (v: unknown): string | undefined => {
  const u = unwrap(v);
  return typeof u === "string" ? u : typeof u === "number" ? String(u) : undefined;
};
const obj = (v: unknown): Record<string, unknown> => {
  const u = unwrap(v);
  return u && typeof u === "object" && !Array.isArray(u) ? (u as Record<string, unknown>) : {};
};
const arr = (v: unknown): unknown[] => {
  const u = unwrap(v);
  return Array.isArray(u) ? u : [];
};
/** A number, also when sent as a string (the dashboard saves some numbers as strings). */
const num = (v: unknown): number | null => {
  const u = unwrap(v);
  const n = typeof u === "number" ? u : typeof u === "string" && u.trim() !== "" ? Number(u) : NaN;
  return Number.isFinite(n) ? n : null;
};

export const rowId = (r: Record<string, unknown>): string | undefined => str(r["_id"]) ?? str(r["id"]);

export const MONITOR_SELECT = {
  _id: true,
  name: true,
  description: true,
  monitorType: true,
  monitoringInterval: true,
  monitorSteps: true,
} as const;

export interface MonitorStatusRef {
  id: string;
  name: string;
  operational: boolean;
  offline: boolean;
  priority: number;
}
export interface NamedSeverity {
  id: string;
  name: string;
}
export interface SeverityRef extends NamedSeverity {
  order: number;
}
/** A /monitor-owner-user row: one user owning one monitor. */
export interface OwnerUserRow {
  id: string;
  monitorId: string;
  userId: string;
}
/** A /monitor-probe row: one probe attached to one monitor. */
export interface MonitorProbeRow {
  id: string;
  monitorId: string;
  probeId: string;
  enabled: boolean;
}

export const STATUS_SELECT = { _id: true, name: true, isOperationalState: true, isOfflineState: true, priority: true } as const;
export const SEVERITY_SELECT = { _id: true, name: true, order: true } as const;
export const POLICY_SELECT = { _id: true, name: true } as const;
export const OWNER_USER_SELECT = { _id: true, monitorId: true, userId: true } as const;
export const MONITOR_PROBE_SELECT = { _id: true, monitorId: true, probeId: true, isEnabled: true } as const;

export function readStatus(r: Record<string, unknown>): MonitorStatusRef | undefined {
  const id = rowId(r);
  if (!id) return undefined;
  return {
    id,
    name: str(r["name"]) ?? id,
    operational: r["isOperationalState"] === true,
    offline: r["isOfflineState"] === true,
    priority: typeof r["priority"] === "number" ? r["priority"] : Number.MAX_SAFE_INTEGER,
  };
}

export function readSeverity(r: Record<string, unknown>): SeverityRef | undefined {
  const id = rowId(r);
  if (!id) return undefined;
  return { id, name: str(r["name"]) ?? id, order: typeof r["order"] === "number" ? r["order"] : Number.MAX_SAFE_INTEGER };
}

/** Never authorize routing from a truncated catalog, coerced ids, fallback
 * names or a list that drops unreadable rows (possibly duplicate labels). */
function routingCatalog({ rows, complete }: ListedRows): NamedSeverity[] {
  if (!complete) return [];
  const out: NamedSeverity[] = [];
  for (const row of rows) {
    const id = unwrap(row["_id"]);
    const name = unwrap(row["name"]);
    if (typeof id !== "string" || typeof name !== "string" || !name.trim()) return [];
    out.push({ id, name });
  }
  return out;
}

export async function listAlertSeverities(client: ApiClient): Promise<NamedSeverity[]> {
  const catalog: NamedSeverity[] = [];
  const seenIds = new Set<string>();
  const seenLevels = new Set<string>();
  const { complete } = await listPages(client, PATHS.alertSeverityList, { _id: true, name: true }, {}, (rows) => {
    const page = routingCatalog({ rows, complete: true });
    if (page.length !== rows.length || !distinctRoutingIds(page.map((row) => row.id))) return false;
    for (const row of page) {
      const id = row.id.toLowerCase();
      // Only labels used by refs.ts are ambiguous across pages; unrelated
      // labels may repeat. Whole-catalog routing validation still runs there.
      const level = /^(critical|major|minor)(?: alert)?$/.exec(row.name.trim().toLowerCase())?.[1];
      if (seenIds.has(id) || (level && seenLevels.has(level))) return false;
      seenIds.add(id);
      if (level) seenLevels.add(level);
    }
    catalog.push(...page);
    return true;
  });
  return complete ? catalog : [];
}

/** One read supplies both the strict paging catalog and the legacy monitor view. */
export async function listIncidentSeverities(client: ApiClient, forRouting: boolean) {
  const listed = await listPages(client, PATHS.incidentSeverityList, SEVERITY_SELECT);
  const routingSeverities = forRouting ? routingCatalog(listed) : undefined;
  const severities = listed.rows.map(readSeverity).filter((s): s is SeverityRef => !!s);
  return { severities, ...(routingSeverities ? { routingSeverities } : {}) };
}

export function readOwnerUser(r: Record<string, unknown>): OwnerUserRow | undefined {
  const id = rowId(r);
  const monitorId = str(r["monitorId"]);
  const userId = str(r["userId"]);
  return id && monitorId && userId ? { id, monitorId, userId } : undefined;
}

export function readMonitorProbe(r: Record<string, unknown>): MonitorProbeRow | undefined {
  const id = rowId(r);
  const monitorId = str(r["monitorId"]);
  const probeId = str(r["probeId"]);
  // isEnabled defaults to true (MonitorProbe.ts).
  return id && monitorId && probeId ? { id, monitorId, probeId, enabled: r["isEnabled"] !== false } : undefined;
}

// ---------- what the tool writes ----------

/** The two monitor types the tool makes: sites and http health checks are Website, tcp health checks Port. */
export const MONITOR_TYPE = { website: "Website", port: "Port" } as const;
export type MonitorTypeName = (typeof MONITOR_TYPE)[keyof typeof MONITOR_TYPE];
/** Every minute (CronTime.EVERY_MINUTE; the fastest a probe can do). */
export const MONITORING_INTERVAL = "* * * * *";
/**
 * Paging noise (as the Worker's FAILS_TO_ALERT): a monitor is marked offline, and the incident
 * opens, only when every check of the last DOWN_AFTER_MINUTES minutes failed. Recovery is
 * immediate. 11.6.2 has no window-coverage check, so a brand-new monitor can page on its first
 * failing check (accepted for now; see README).
 */
export const DOWN_AFTER_MINUTES = 3;
/** As the Worker's probe: give up on one attempt after this long (its PROBE_TIMEOUT_MS was 8 s). */
export const REQUEST_TIMEOUT_MS = 10000;
/**
 * As the Worker's re-probe of a failed check (RETRY_DELAY_MS): retries after the first attempt
 * within one check, so one dropped request or timeout doesn't count as a failed minute.
 * 3 attempts x REQUEST_TIMEOUT_MS stays inside the one-minute interval. Never 0: the probe reads
 * `retry || 5`, so 0 means five retries.
 */
export const RETRY_COUNT = 2;
/** After creating a monitor, wait this long for OneUptime to attach its default probes before pinning one. */
export const PROBE_SETTLE_MS = 5000;
/** Criteria names: they identify the tool's criteria on an update (their ids are carried over). */
export const CRITERION = {
  app404: "infra-sync: app 404 counts as up",
  offline: "infra-sync: offline",
  online: "infra-sync: online",
} as const;
export type CriterionRole = keyof typeof CRITERION;
/** Criteria descriptions: 11.6.2 requires them non-empty, or a dashboard edit of the monitor fails. */
export const CRITERION_DESCRIPTION: Record<CriterionRole, string> = {
  app404: "Up: the app answered its own 404 (with a body that is not a Cloudflare error).",
  online: "Up: the check got an answer (2xx/3xx for a site, a TCP connection for a port).",
  offline: `Down: every check of the last ${DOWN_AFTER_MINUTES} minutes failed. Opens an incident that pages the owners' on-call policy.`,
};
/** Text of a Cloudflare 1xxx error body ("error code: 1033"); an app 404 carrying it is not accepted. */
export const CLOUDFLARE_ERROR_TEXT = "error code: 1";

/** What a monitor checks: a URL (Website) or a TCP port on an IP (Port). */
export type MonitorTarget = { kind: "url"; url: string } | { kind: "tcp"; ip: string; port: number };

export const targetText = (t: MonitorTarget): string => (t.kind === "url" ? t.url : `tcp://${t.ip}:${t.port}`);

/** The inverse of targetText (apply rebuilds the monitor from the plan's `after`). */
export function parseTarget(type: string, text: string): MonitorTarget | undefined {
  if (type === MONITOR_TYPE.website) return text ? { kind: "url", url: text } : undefined;
  const m = /^tcp:\/\/(.+):(\d{1,5})$/.exec(text);
  return type === MONITOR_TYPE.port && m ? { kind: "tcp", ip: m[1]!, port: Number(m[2]) } : undefined;
}

/** One monitor as the tool wants it, in OneUptime-neutral terms. */
export interface MonitorWant {
  /** The monitor's name: its incident title ("<droplet>: origin down"). */
  name: string;
  description: string;
  type: MonitorTypeName;
  target: MonitorTarget;
  /** Website only. */
  acceptApp404: boolean;
  incidentTitle: string;
  onCallPolicyIds: string[];
}

/** The project's ids every monitor refers to. */
export interface ProjectIds {
  operationalStatusId: string;
  offlineStatusId: string;
  /** The severity this monitor's incidents get (most severe; brand monitors: least severe). */
  incidentSeverityId: string;
  /** The project's least severe severity (plan only; ops carry the chosen one above). */
  minorSeverityId?: string;
}

/** Ids of an existing monitor's parts, carried into an update so OneUptime keeps its history. */
export interface PartIds {
  step?: string;
  criteria?: Partial<Record<CriterionRole, string>>;
  incident?: string;
}

const filter = (checkOn: string, filterType: string, value?: number | string): Json =>
  value === undefined ? { checkOn, filterType } : { checkOn, filterType, value };

/** A filter that matches only when every check of the last DOWN_AFTER_MINUTES minutes matched. */
const sustained = (checkOn: string, filterType: string, value?: number | string): Json => ({
  ...(filter(checkOn, filterType, value) as Record<string, Json>),
  evaluateOverTime: true,
  evaluateOverTimeOptions: { timeValueInMinutes: DOWN_AFTER_MINUTES, evaluateOverTimeType: "All Values" },
});

/** The `data` of a create (with monitorType) or update (without: it can't change). */
export function monitorData(want: MonitorWant, project: ProjectIds, ids: PartIds, newId: () => string, forCreate: boolean): Record<string, Json> {
  const website = want.type === MONITOR_TYPE.website;
  const cid = (role: CriterionRole): string => ids.criteria?.[role] ?? newId();
  const criterion = (role: CriterionRole, filterCondition: "All" | "Any", filters: Json[], statusId: string, incident?: Json): Json => ({
    _type: "MonitorCriteriaInstance",
    value: {
      id: cid(role),
      name: CRITERION[role],
      description: CRITERION_DESCRIPTION[role],
      filterCondition,
      filters,
      changeMonitorStatus: true,
      monitorStatusId: statusId,
      createIncidents: incident !== undefined,
      incidents: incident !== undefined ? [incident] : [],
      createAlerts: false,
      alerts: [],
    },
  });
  const criteria: Json[] = [];
  if (website && want.acceptApp404) {
    // First: "offline", which comes later, would match its 404 (criteria are judged in order).
    criteria.push(
      criterion(
        "app404",
        "All",
        [
          // No "Is Online": 11.6.2 records a 404 as not online.
          filter("Response Status Code", "Equal To", 404),
          // Matches nothing on an empty body, so the tunnel's empty 404 stays a failure.
          filter("Response Body", "Not Contains", CLOUDFLARE_ERROR_TEXT),
        ],
        project.operationalStatusId,
      ),
    );
  }
  // Healthy before offline: criteria are judged in order and the first match decides, and offline
  // is judged from its stored windows. So a check that is healthy now is never marked down,
  // whether or not the server has stored it in the window yet; recovery is immediate.
  const target = targetText(want.target);
  criteria.push(
    criterion(
      "online",
      "All",
      website
        ? // No "Is Online": 11.6.2 records a 3xx as not online; any answer 200-399 is healthy.
          [filter("Response Status Code", "Greater Than Or Equal To", 200), filter("Response Status Code", "Less Than", 400)]
        : [filter("Is Online", "True")],
      project.operationalStatusId,
    ),
    criterion(
      "offline",
      "Any",
      // Each filter is judged over its own window: down after DOWN_AFTER_MINUTES minutes of no
      // answer, or of error answers. Timeouts count as "not online" (OneUptime has no
      // "inconclusive"), but the status-code window skips them, as the Worker did. A Port monitor
      // has no status code: only "not online".
      website
        ? [
            sustained("Is Online", "False"),
            sustained("Response Status Code", "Greater Than Or Equal To", 400),
            sustained("Response Status Code", "Less Than", 200),
          ]
        : [sustained("Is Online", "False")],
      project.offlineStatusId,
      {
        id: ids.incident ?? newId(),
        title: want.incidentTitle,
        description: website
          ? `${target} did not answer with 2xx/3xx${want.acceptApp404 ? " or the app's own 404" : ""} for ${DOWN_AFTER_MINUTES} minutes.`
          : `${target} refused or dropped TCP connections for ${DOWN_AFTER_MINUTES} minutes.`,
        incidentSeverityId: project.incidentSeverityId,
        autoResolveIncident: true,
        onCallPolicyIds: [...want.onCallPolicyIds],
      },
    ),
  );
  const destination: Record<string, Json> =
    want.target.kind === "url"
      ? {
          monitorDestination: { _type: "URL", value: want.target.url },
          // As the Worker's probe (redirect: "manual"): a 3xx, such as the staff login's 302, is up.
          doNotFollowRedirects: true,
        }
      : { monitorDestination: { _type: "IP", value: want.target.ip }, monitorDestinationPort: { _type: "Port", value: want.target.port } };
  // One step only: 11.6.2 accepts more but judges only the first (see the header).
  const monitorSteps: Json = {
    _type: "MonitorSteps",
    value: {
      monitorStepsInstanceArray: [
        {
          _type: "MonitorStep",
          value: {
            id: ids.step ?? newId(),
            ...destination,
            requestType: "GET",
            requestTimeoutInMs: REQUEST_TIMEOUT_MS,
            retryCount: RETRY_COUNT,
            monitorCriteria: { _type: "MonitorCriteria", value: { monitorCriteriaInstanceArray: criteria } },
          },
        },
      ],
      defaultMonitorStatusId: project.operationalStatusId,
    },
  };
  return {
    name: want.name,
    description: want.description,
    ...(forCreate ? { monitorType: want.type } : {}),
    monitoringInterval: MONITORING_INTERVAL,
    monitorSteps,
  };
}

// ---------- the comparable view (plan before/after) ----------

/**
 * The fields the tool sets, normalised so the same monitor reads the same whether it was built
 * here or read back from the API (ids, `_type` wrappers and number-vs-string values dropped).
 * Status, severity, policy, user and probe ids show as names where they are known.
 */
export type MonitorView = {
  name: string;
  description: string;
  type: string;
  interval: string;
  /** The URL, or tcp://<ip>:<port> for a Port monitor. */
  url: string;
  method: string;
  followRedirects: boolean;
  /** null when the API returns none (OneUptime's defaults then apply: 60 s, 3 retries). */
  requestTimeoutMs: number | null;
  retryCount: number | null;
  acceptApp404: boolean;
  /** The offline criteria's incident title ("" when there is none). */
  incidentTitle: string;
  /** The on-call policies its incidents page, as "owners <set id>" where known. */
  onCall: string[];
  /** Owner users, as emails where known (only when owners are managed). */
  owners?: string[];
  /** Enabled probes, by region where known (health monitors only, which are pinned to one). */
  probes?: string[];
  defaultStatus: string;
  steps: number;
  criteria: string[];
};

export interface Names {
  statuses: ReadonlyMap<string, string>;
  severities: ReadonlyMap<string, string>;
  policies?: ReadonlyMap<string, string>;
  users?: ReadonlyMap<string, string>;
  probes?: ReadonlyMap<string, string>;
}

/** What the monitor row doesn't hold: its owner rows and probe rows. */
export interface ViewExtras {
  ownerUserIds?: readonly string[];
  probes?: ReadonlyArray<{ probeId: string; enabled: boolean }>;
}

const named = (m: ReadonlyMap<string, string> | undefined, id: string | undefined): string => (id ? (m?.get(id) ?? id) : "none");

function criterionText(c: Record<string, unknown>, names: Names): string {
  const filters = arr(c["filters"]).map((f) => {
    const o = obj(f);
    const v = str(o["value"]);
    const base = `${str(o["checkOn"]) ?? "?"} ${str(o["filterType"]) ?? "?"}${v !== undefined && v !== "" ? ` ${v}` : ""}`;
    if (o["evaluateOverTime"] !== true) return base;
    const opts = obj(o["evaluateOverTimeOptions"]);
    return `${base} (${str(opts["evaluateOverTimeType"]) ?? "?"} over ${str(opts["timeValueInMinutes"]) ?? "?"} min)`;
  });
  const parts = [`${str(c["name"]) ?? ""} [${str(c["filterCondition"]) ?? "?"}]: ${filters.join("; ")}`];
  parts.push(c["changeMonitorStatus"] === true ? `status ${named(names.statuses, str(c["monitorStatusId"]))}` : "no status change");
  if (c["createIncidents"] === true) {
    for (const i of arr(c["incidents"])) {
      const o = obj(i);
      const policies = arr(o["onCallPolicyIds"])
        .map(str)
        .filter((x): x is string => !!x)
        .map((p) => named(names.policies, p))
        .sort();
      parts.push(
        `incident "${str(o["title"]) ?? ""}" (${named(names.severities, str(o["incidentSeverityId"]))}${o["autoResolveIncident"] === true ? ", auto-resolve" : ""}, on-call ${policies.join(",") || "none"})`,
      );
    }
  }
  if (c["createAlerts"] === true) parts.push(`${arr(c["alerts"]).length} alert(s)`);
  if (!str(c["description"])) parts.push("no description");
  return parts.join(" -> ");
}

/** Reads a monitor's `data` (as built above) or an API row, plus its owner and probe rows, into the comparable view. */
export function monitorView(row: Record<string, unknown>, names: Names, extras: ViewExtras = {}): MonitorView {
  const steps = arr(obj(row["monitorSteps"])["monitorStepsInstanceArray"]).map(obj);
  const step = steps[0] ?? {};
  const criteria = arr(obj(step["monitorCriteria"])["monitorCriteriaInstanceArray"]).map(obj);
  const policies = new Set<string>();
  let incidentTitle = "";
  for (const c of criteria) {
    if (c["createIncidents"] !== true) continue;
    for (const i of arr(c["incidents"])) {
      for (const p of arr(obj(i)["onCallPolicyIds"])) if (str(p)) policies.add(named(names.policies, str(p)));
      if (str(c["name"]) === CRITERION.offline && !incidentTitle) incidentTitle = str(obj(i)["title"]) ?? "";
    }
  }
  const destination = str(step["monitorDestination"]) ?? "";
  const port = num(step["monitorDestinationPort"]);
  const view: MonitorView = {
    name: str(row["name"]) ?? "",
    description: str(row["description"]) ?? "",
    type: str(row["monitorType"]) ?? "",
    interval: str(row["monitoringInterval"]) ?? "",
    url: port !== null ? `tcp://${destination}:${port}` : destination,
    method: str(step["requestType"]) ?? "GET",
    followRedirects: step["doNotFollowRedirects"] !== true,
    requestTimeoutMs: num(step["requestTimeoutInMs"]),
    retryCount: num(step["retryCount"]),
    acceptApp404: criteria.some((c) => str(c["name"]) === CRITERION.app404),
    incidentTitle,
    onCall: [...policies].sort(),
    defaultStatus: named(names.statuses, str(obj(row["monitorSteps"])["defaultMonitorStatusId"])),
    steps: steps.length,
    criteria: criteria.map((c) => criterionText(c, names)),
  };
  if (extras.ownerUserIds) view.owners = [...new Set(extras.ownerUserIds.map((u) => names.users?.get(u) ?? `user ${u}`))].sort();
  if (extras.probes) view.probes = [...new Set(extras.probes.filter((p) => p.enabled).map((p) => named(names.probes, p.probeId)))].sort();
  return view;
}

/** Ids of the parts of an existing monitor the tool recognises (for an update). */
export function partIds(row: Record<string, unknown>): PartIds {
  const step = obj(arr(obj(row["monitorSteps"])["monitorStepsInstanceArray"])[0]);
  const ids: PartIds = { criteria: {} };
  const stepId = str(step["id"]);
  if (stepId) ids.step = stepId;
  for (const c of arr(obj(step["monitorCriteria"])["monitorCriteriaInstanceArray"]).map(obj)) {
    const role = (Object.keys(CRITERION) as CriterionRole[]).find((r) => CRITERION[r] === str(c["name"]));
    const id = str(c["id"]);
    if (!role || !id || ids.criteria![role]) continue;
    ids.criteria![role] = id;
    if (role === "offline") {
      const inc = str(obj(arr(c["incidents"])[0])["id"]);
      if (inc) ids.incident = inc;
    }
  }
  return ids;
}
