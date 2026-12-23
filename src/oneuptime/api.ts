// OneUptime REST API: the client, the list format, the paging severities, and the few monitor
// endpoints the one-time bootstrap uses for the monitoring Worker's heartbeat monitor
// (src/monitoring/bootstrap.ts). The tool manages no other monitor. People and policies:
// ./api-people.ts.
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
//   - The tenant column (projectId) of a create is filled from the API key's project
//     (DatabaseService), so `data` carries no projectId.

import { ApiClient, type FetchFn } from "../core/http.js";
import type { Json } from "../core/plan.js";
import type { Secrets } from "../core/secrets.js";
import { distinctRoutingIds } from "./refs.js";

// ---------- endpoints and headers ----------

export const API_PREFIX = "/api";
export const PATHS = {
  // The heartbeat monitor (bootstrap only).
  monitorList: "/monitor/get-list",
  monitorCreate: "/monitor",
  monitorStatusList: "/monitor-status/get-list",
  incidentSeverityList: "/incident-severity/get-list",
  alertSeverityList: "/alert-severity/get-list",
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

/** Every row of a list endpoint (POST get-list is a read), page by page; `query` filters by field. */
export async function listAll(
  client: ApiClient,
  path: string,
  select: Record<string, boolean>,
  query: Record<string, Json> = {},
): Promise<Record<string, unknown>[]> {
  return (await listPages(client, path, select, query)).rows;
}

/** The rows, and whether the list was provably complete (a routing catalog must be). */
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
    // Once completeness is impossible, discard the prefix instead of reading up to MAX_ROWS.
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

export const rowId = (r: Record<string, unknown>): string | undefined => str(r["_id"]) ?? str(r["id"]);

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

export const STATUS_SELECT = { _id: true, name: true, isOperationalState: true, isOfflineState: true, priority: true } as const;
const SEVERITY_SELECT = { _id: true, name: true } as const;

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
  const { complete } = await listPages(client, PATHS.alertSeverityList, SEVERITY_SELECT, {}, (rows) => {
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

/** The incident severities, or none when the list is incomplete or any row is unreadable. */
export async function listIncidentSeverities(client: ApiClient): Promise<NamedSeverity[]> {
  return routingCatalog(await listPages(client, PATHS.incidentSeverityList, SEVERITY_SELECT));
}
