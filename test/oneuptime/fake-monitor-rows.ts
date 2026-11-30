// The monitor-side rows of the in-memory OneUptime (fake-oneuptime.ts hooks this in): owner-user
// rows (/monitor-owner-user) and probe rows (/monitor-probe), and what a monitor create does to
// them as OneUptime 11.6.2 does (MonitorService.onCreateSuccess): attaches every auto-enabled
// probe and adds the miscDataProps.ownerUsers owners. Fake data only.

import type { FakeOneUptime } from "./fake-oneuptime.js";

type Row = Record<string, unknown>;

export interface FakeMonitorRows {
  ownerUsers: Row[];
  monitorProbes: Row[];
  /** Probes OneUptime attaches to every new monitor (shouldAutoEnableProbeOnNewMonitors). */
  autoProbes: string[];
  /** Answer get-list queries unfiltered (a server that ignores `query`). */
  ignoreQuery: boolean;
}

let counter = 0;
const newId = () => `00000000-0000-4000-b000-${String(++counter).padStart(12, "0")}`;
const oid = (v: unknown) => (typeof v === "string" ? { _type: "ObjectID", value: v } : v);
const plain = (v: unknown) => (v && typeof v === "object" && "value" in v ? (v as { value: unknown }).value : v);

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function list(rows: Row[], q: Record<string, string>, body: { select?: Record<string, boolean>; query?: Record<string, unknown> } | undefined, ignoreQuery = false) {
  const match = ignoreQuery ? rows : rows.filter((r) => Object.entries(body?.query ?? {}).every(([k, v]) => plain(r[k]) === v));
  const skip = Number(q["skip"] ?? 0);
  const limit = Number(q["limit"] ?? 10);
  const fields = Object.keys(body?.select ?? { _id: true });
  const data = match.slice(skip, skip + limit).map((r) => Object.fromEntries(fields.filter((f) => f in r).map((f) => [f, r[f]])));
  return json(200, { count: match.length, skip, limit, data });
}

/** Adds the owner-user and probe routes to the fake; its own routes, auth and failures come first. */
export function withMonitorRows<T extends FakeOneUptime>(f: T): T & FakeMonitorRows {
  const state = f as T & FakeMonitorRows;
  state.ownerUsers = [];
  state.monitorProbes = [];
  state.autoProbes = [];
  state.ignoreQuery = false;
  const base = f.fetch;
  state.fetch = async (input, init) => {
    const res = await base(input, init);
    const url = new URL(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const path = url.pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const q = Object.fromEntries(url.searchParams);

    if (method === "POST" && path === "/api/monitor" && res.status === 200) {
      const created = (await res.clone().json()) as Row;
      const monitorId = created["_id"] as string;
      for (const probeId of state.autoProbes) state.monitorProbes.push({ _id: newId(), monitorId: oid(monitorId), probeId: oid(probeId), isEnabled: true });
      for (const userId of (body?.miscDataProps?.ownerUsers as string[] | undefined) ?? []) {
        state.ownerUsers.push({ _id: newId(), monitorId: oid(monitorId), userId: oid(userId), isOwnerNotified: true });
      }
      return res;
    }
    if (res.status !== 404 || !String(((await res.clone().json()) as Row)["message"]).startsWith("no route")) return res;

    if (method === "POST" && path === "/api/monitor-owner-user/get-list") return list(state.ownerUsers, q, body, state.ignoreQuery);
    if (method === "POST" && path === "/api/monitor-probe/get-list") return list(state.monitorProbes, q, body, state.ignoreQuery);
    if (method === "POST" && path === "/api/monitor-owner-user") {
      const row = { _id: newId(), monitorId: oid(body.data.monitorId), userId: oid(body.data.userId), isOwnerNotified: body.data.isOwnerNotified ?? false };
      state.ownerUsers.push(row);
      return json(200, row);
    }
    if (method === "POST" && path === "/api/monitor-probe") {
      const dup = state.monitorProbes.some((r) => plain(r["monitorId"]) === body.data.monitorId && plain(r["probeId"]) === body.data.probeId);
      if (dup) return json(400, { message: "Probe is already added to this monitor." });
      const row = { _id: newId(), monitorId: oid(body.data.monitorId), probeId: oid(body.data.probeId), isEnabled: body.data.isEnabled ?? true };
      state.monitorProbes.push(row);
      return json(200, row);
    }
    const owner = /^\/api\/monitor-owner-user\/([^/]+)$/.exec(path);
    if (method === "DELETE" && owner) {
      const i = state.ownerUsers.findIndex((r) => r["_id"] === owner[1]);
      if (i < 0) return json(404, { message: "not found" });
      state.ownerUsers.splice(i, 1);
      return json(200, {});
    }
    const probe = /^\/api\/monitor-probe\/([^/]+)$/.exec(path);
    if (method === "PUT" && probe) {
      const row = state.monitorProbes.find((r) => r["_id"] === probe[1]);
      if (!row) return json(404, { message: "not found" });
      Object.assign(row, body.data);
      return json(200, {});
    }
    return res;
  };
  return state;
}
