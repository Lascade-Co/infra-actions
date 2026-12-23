// An in-memory OneUptime for the tests: the routes, headers and list format of OneUptime's REST
// API for severities, and the project's monitors, which the tool must never read or write (the
// tests check `calls`). People and policies: fake-policies-members.ts. Fake data only.

import type { FetchFn } from "../../src/core/http.js";

export const BASE = "https://status.example.com";
export const PROJECT_ID = "00000000-0000-4000-8000-000000000201";
export const SEVERITY_CRITICAL = "00000000-0000-4000-8000-000000000401";
export const SEVERITY_MINOR = "00000000-0000-4000-8000-000000000402";

export const SECRETS_ENV = {
  ONEUPTIME_API_KEY: "fake-oneuptime-key-0001",
  ONEUP_ACCESS_CLIENT_ID: "fake-access-id.access",
  ONEUP_ACCESS_CLIENT_SECRET: "fake-access-secret-0002",
};

type Row = Record<string, unknown>;

export interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: any;
}

export interface FakeOneUptime {
  fetch: FetchFn;
  calls: Call[];
  monitors: Row[];
  severities: Row[];
  alertSeverities: Row[];
  /** Status to answer for a path (e.g. 403 on a severity list). */
  failures: Map<string, number>;
}

export function fakeOneUptime(): FakeOneUptime {
  const state: FakeOneUptime = {
    fetch: undefined as unknown as FetchFn,
    calls: [],
    monitors: [],
    severities: [
      { _id: SEVERITY_MINOR, name: "Minor Incident", order: 3 },
      { _id: SEVERITY_CRITICAL, name: "Critical Incident", order: 1 },
    ],
    alertSeverities: [
      { _id: "alert-minor", name: "Minor Alert" },
      { _id: { _type: "ObjectID", value: "alert-major" }, name: "mAjOr" },
      { _id: "alert-critical", name: "Critical Alert" },
    ],
    failures: new Map(),
  };

  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  const list = (rows: Row[], q: Record<string, string>, select: Record<string, boolean> | undefined) => {
    const skip = Number(q["skip"] ?? 0);
    const limit = Number(q["limit"] ?? 10);
    const fields = Object.keys(select ?? { _id: true });
    const data = rows.slice(skip, skip + limit).map((r) => Object.fromEntries(fields.filter((f) => f in r).map((f) => [f, r[f]])));
    return json(200, { count: rows.length, skip, limit, data });
  };

  state.fetch = async (input, init) => {
    const url = new URL(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const path = url.pathname;
    state.calls.push({ method, path, query: Object.fromEntries(url.searchParams), headers, body });

    if (url.origin !== BASE) return json(404, { message: "unknown host" });
    if (headers["cf-access-client-id"] !== SECRETS_ENV.ONEUP_ACCESS_CLIENT_ID || headers["cf-access-client-secret"] !== SECRETS_ENV.ONEUP_ACCESS_CLIENT_SECRET) {
      return new Response("<html>Sign in</html>", { status: 403 });
    }
    if (headers["apikey"] !== SECRETS_ENV.ONEUPTIME_API_KEY) return json(400, { message: "Invalid API Key" });
    const fail = state.failures.get(`${method} ${path}`);
    if (fail) return json(fail, { message: "You do not have permission to do this" });

    const q = Object.fromEntries(url.searchParams);
    if (method === "POST" && path === "/api/monitor/get-list") return list(state.monitors, q, body?.select);
    if (method === "POST" && path === "/api/incident-severity/get-list") return list(state.severities, q, body?.select);
    if (method === "POST" && path === "/api/alert-severity/get-list") return list(state.alertSeverities, q, body?.select);
    return json(404, { message: `no route ${method} ${path}` });
  };
  return state;
}
