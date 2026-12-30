// OneUptime REST client for the incident coordinator's delivery adapter (src/delivery.ts).
//
// Request shapes and where each comes from (docs/paging-compatibility.md has the full table):
//   - CRUD routes per model, `POST /api/<model>/get-list?skip=&limit=` with { query, select, sort }, `POST /api/<model>`
//     with { data }, `PUT /api/<model>/<id>` with { data }; list answers { count, data: [...] }; `ApiKey` header (the key's
//     own project wins over `ProjectID`): infra-actions src/oneuptime/api.ts, written from OneUptime 11.6.2 source, and
//     upstream main daaf4a7 (18.8.0) rust/crates/ou-base-api/src/{router,auth}.rs.
//   - Model paths and field names: upstream daaf4a7 packages/SDK/src/generated/DatabaseModels/*.ts.
//   - The installed OneUptime build is unknown. Nothing here is verified against it; delivery refuses live writes
//     until the capability record says otherwise.
//
// Safety properties, all enforced here rather than by callers:
//   - One fixed, validated HTTPS origin from deployment config. Credentials go only there, on every request, and never
//     across a redirect (redirect: "manual"; a 3xx is a refusal, not followed).
//   - Only allowlisted models and operations: no public notes, status pages or subscribers can be addressed. Owners are
//     only named with an incident or alert as it is created.
//   - Every request has a hard timeout, and one client (one deliver/reconcile) a hard total budget, enforced with a race
//     so a fetch that ignores its abort signal cannot hold the coordinator's alarm.
//   - Bodies are size-bounded and never surfaced: results carry only codes, statuses and validated IDs.

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export const API_PREFIX = "/api";
/** Per request. Several requests fit inside one operation budget. */
export const REQUEST_TIMEOUT_MS = 5_000;
/** Per deliver/reconcile: well under the coordinator's 30 s claim lease, including every request inside it. */
export const BUDGET_MS = 20_000;
/** Do not start a request with less time than this left (or the request timeout, if smaller). */
export const MIN_REQUEST_MS = 250;
export const MAX_BYTES = 512 * 1024;
export const MAX_RETRY_AFTER_MS = 3_600_000;
/** A 429 without Retry-After still backs off. */
export const DEFAULT_RATE_LIMIT_MS = 60_000;

/** OneUptime IDs are UUIDs; anything else never reaches a URL or a receipt. */
export const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

type Op = "list" | "create" | "update";
/** The only models and operations the adapter may use. Writes are creates except the incident severity update. */
export const ROUTES = {
  incident: { path: "/incident", ops: ["list", "create", "update"] },
  incidentInternalNote: { path: "/incident-internal-note", ops: ["list", "create"] },
  incidentState: { path: "/incident-state", ops: ["list"] },
  incidentStateTimeline: { path: "/incident-state-timeline", ops: ["list", "create"] },
  alert: { path: "/alert", ops: ["list", "create"] },
  alertState: { path: "/alert-state", ops: ["list"] },
  alertStateTimeline: { path: "/alert-state-timeline", ops: ["list", "create"] },
  incidentAlert: { path: "/incident-alert", ops: ["list", "create"] },
} as const satisfies Record<string, { path: string; ops: readonly Op[] }>;
export type Model = keyof typeof ROUTES;

export interface Endpoint {
  origin: string;
  projectId: string;
  apiKey: string;
  accessClientId: string;
  accessClientSecret: string;
}

export type Failure =
  | "auth" | "rate_limited" | "refused" | "redirect" | "server" | "html" | "invalid" | "too_large" | "timeout" | "transport"
  | "budget" | "forbidden_route";

/**
 * `applied: "no"` certifies OneUptime did not apply the request: it was never sent, or refused before processing
 * (3xx, 401/403, other 4xx, 429). `"unknown"` means it may have been applied (timeout, transport, 5xx, unreadable 2xx).
 * For reads the distinction is irrelevant: every failed read is inconclusive.
 */
export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; applied: "no" | "unknown"; failure: Failure; status?: number; retryAfterMs?: number };

export type Row = Record<string, unknown>;
export interface ListPage { rows: Row[]; count: number }

export interface ClientOptions {
  fetch: Fetch;
  /** The durable claim must still own each individual mutation, including best-effort repairs. */
  canWrite?: () => Promise<boolean>;
  /** Semantic clock (Retry-After dates). Budgets and timeouts use real elapsed time. */
  now?: () => number;
  requestTimeoutMs?: number;
  /** Clamped to BUDGET_MS. */
  budgetMs?: number;
  maxBytes?: number;
}

const SECRET = /^[\x21-\x7e]{1,4096}$/;

/** Validates deployment config. Returns null for anything but a bare HTTPS origin and header-safe credentials. */
export function parseEndpoint(input: {
  origin?: string | undefined; projectId?: string | undefined; apiKey?: string | undefined;
  accessClientId?: string | undefined; accessClientSecret?: string | undefined;
}): Endpoint | null {
  const { origin, projectId, apiKey, accessClientId, accessClientSecret } = input;
  if (!origin || !projectId || !ID.test(projectId)) return null;
  if (![apiKey, accessClientId, accessClientSecret].every((s) => typeof s === "string" && SECRET.test(s))) return null;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    return null;
  }
  if (/[?#]/.test(origin)) return null;
  return { origin: url.origin, projectId, apiKey: apiKey!, accessClientId: accessClientId!, accessClientSecret: accessClientSecret! };
}

/** Retry-After as delta-seconds or an HTTP date, clamped to [0, 1 h]. */
export function retryAfterMs(header: string | null, now: number): number | undefined {
  if (!header) return undefined;
  const value = header.trim();
  let ms: number;
  if (/^\d{1,12}$/.test(value)) ms = Number(value) * 1000;
  else {
    const at = Date.parse(value);
    if (!Number.isFinite(at)) return undefined;
    ms = at - now;
  }
  return Math.min(Math.max(0, ms), MAX_RETRY_AFTER_MS);
}

/** Unwraps OneUptime's { _type, value } serialisation. */
export function unwrap(v: unknown): unknown {
  return v && typeof v === "object" && !Array.isArray(v) && "_type" in v && "value" in v ? (v as { value: unknown }).value : v;
}
export const str = (v: unknown): string | undefined => {
  const u = unwrap(v);
  return typeof u === "string" ? u : undefined;
};
/** A row's ID, only if it is safe to put in a URL or a receipt. */
export const rowId = (r: Row): string | undefined => {
  const id = str(r["_id"]);
  return id && ID.test(id) ? id : undefined;
};

async function discard(response: Response) {
  try {
    await response.body?.cancel();
  } catch { /* nothing to release */ }
}

async function readBounded(response: Response, max: number): Promise<string | null> {
  const declared = Number(response.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > max) {
    await discard(response);
    return null;
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      try {
        await reader.cancel();
      } catch { /* already closed */ }
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** One client per deliver/reconcile: its budget covers every request it sends. */
export class OneUptimeClient {
  private readonly fetchFn: Fetch;
  private readonly canWrite?: ClientOptions["canWrite"];
  private readonly now: () => number;
  private readonly requestTimeoutMs: number;
  private readonly budgetMs: number;
  private readonly maxBytes: number;
  private readonly started = Date.now();
  private applied = false;

  constructor(private readonly endpoint: Endpoint, options: ClientOptions) {
    this.fetchFn = options.fetch;
    this.canWrite = options.canWrite;
    this.now = options.now ?? Date.now;
    this.budgetMs = Math.min(options.budgetMs ?? BUDGET_MS, BUDGET_MS);
    this.requestTimeoutMs = Math.min(options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, this.budgetMs);
    this.maxBytes = options.maxBytes ?? MAX_BYTES;
  }

  /** True once a write from this client was, or may have been, applied. */
  get maybeApplied(): boolean { return this.applied; }

  async list(model: Model, query: Record<string, unknown>, select: Record<string, boolean>, limit: number): Promise<Result<ListPage>> {
    if (!this.allowed(model, "list")) return { ok: false, applied: "no", failure: "forbidden_route" };
    const n = Math.max(1, Math.min(1000, Math.floor(limit)));
    // The sort field is selected too: 11.6.2 fails some sorted lists otherwise (infra-actions api.ts).
    const body = { query, select: { ...select, createdAt: true }, sort: { createdAt: "ASC" } };
    const result = await this.request("POST", model, `/get-list?skip=0&limit=${n}`, body, false);
    if (!result.ok) return result;
    const value = result.value as { count?: unknown; data?: unknown } | null;
    const count = value?.count;
    if (!value || !Array.isArray(value.data) || typeof count !== "number" || !Number.isInteger(count) || count < 0) {
      return { ok: false, applied: "no", failure: "invalid", status: 200 };
    }
    if (!value.data.every((r) => r && typeof r === "object" && !Array.isArray(r))) return { ok: false, applied: "no", failure: "invalid", status: 200 };
    return { ok: true, value: { rows: value.data as Row[], count } };
  }

  /** `owners`: user ids OneUptime makes owners of the new row, quietly. Without the permission it refuses the whole create. */
  async create(model: Model, data: Record<string, unknown>, owners?: readonly string[]): Promise<Result<{ id: string }>> {
    if (!this.allowed(model, "create")) return { ok: false, applied: "no", failure: "forbidden_route" };
    const result = await this.request("POST", model, "", { data, ...(owners && { miscDataProps: { ownerUsers: owners } }) }, true);
    if (!result.ok) return result;
    const value = result.value;
    const id = value && typeof value === "object" && !Array.isArray(value) ? rowId(value as Row) : undefined;
    // Applied, but without a usable ID only a correlated lookup can tell which row it was.
    return id ? { ok: true, value: { id } } : { ok: false, applied: "unknown", failure: "invalid", status: 200 };
  }

  async update(model: Model, id: string, data: Record<string, unknown>): Promise<Result<null>> {
    if (!this.allowed(model, "update") || !ID.test(id)) return { ok: false, applied: "no", failure: "forbidden_route" };
    const result = await this.request("PUT", model, `/${encodeURIComponent(id)}`, { data }, true);
    return result.ok ? { ok: true, value: null } : result;
  }

  private allowed(model: Model, op: Op): boolean {
    const route = Object.hasOwn(ROUTES, model) ? ROUTES[model] : undefined;
    return !!route && (route.ops as readonly Op[]).includes(op);
  }

  private async request(method: "POST" | "PUT", model: Model, suffix: string, body: unknown, write: boolean): Promise<Result<unknown>> {
    // Check after the adapter's reads, before marking this request as possibly applied.
    // A timed-out ownership check cannot dispatch a delayed write when it eventually returns.
    if (write && this.canWrite) {
      const available = this.budgetMs - (Date.now() - this.started) - this.requestTimeoutMs;
      if (available < 0) return { ok: false, applied: "no", failure: "budget" };
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const granted = await Promise.race([this.canWrite(), new Promise<"timeout">((resolve) => {
          timeout = setTimeout(() => resolve("timeout"), available);
        })]);
        if (granted !== true) return { ok: false, applied: "no", failure: granted === "timeout" ? "budget" : "refused" };
      } catch {
        return { ok: false, applied: "no", failure: "refused" };
      } finally { clearTimeout(timeout); }
    }
    const remaining = this.budgetMs - (Date.now() - this.started);
    const limit = Math.min(this.requestTimeoutMs, remaining);
    // A write never starts short of its full timeout, so it is not cut off by the budget mid-flight.
    if (limit < (write ? this.requestTimeoutMs : Math.min(MIN_REQUEST_MS, this.requestTimeoutMs))) {
      return { ok: false, applied: "no", failure: "budget" };
    }
    const url = `${this.endpoint.origin}${API_PREFIX}${ROUTES[model].path}${suffix}`;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve("timeout");
      }, limit);
    });
    const init: RequestInit = {
      method,
      redirect: "manual",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ApiKey: this.endpoint.apiKey,
        // Ignored for API keys (the key's own project wins); sent for builds that still read it.
        ProjectID: this.endpoint.projectId,
        // Cloudflare Access service token: OneUptime sits behind Access.
        "CF-Access-Client-Id": this.endpoint.accessClientId,
        "CF-Access-Client-Secret": this.endpoint.accessClientSecret,
      },
      body: JSON.stringify(body),
    };
    // Assume a write applied from the moment it is sent; only a certain refusal restores the earlier value.
    const before = this.applied;
    if (write) this.applied = true;
    let result: Result<unknown>;
    try {
      const outcome = await Promise.race([this.exchange(url, init, write), expired]);
      result = outcome === "timeout" ? { ok: false, applied: write ? "unknown" : "no", failure: "timeout" } : outcome;
    } catch {
      result = { ok: false, applied: write ? "unknown" : "no", failure: "transport" };
    } finally {
      clearTimeout(timer);
    }
    if (write && !result.ok && result.applied === "no") this.applied = before;
    return result;
  }

  private async exchange(url: string, init: RequestInit, write: boolean): Promise<Result<unknown>> {
    const unknown = write ? "unknown" as const : "no" as const;
    let response: Response;
    try {
      response = await this.fetchFn(url, init);
    } catch {
      return { ok: false, applied: unknown, failure: "transport" };
    }
    const status = response.status;
    const retry = retryAfterMs(response.headers.get("retry-after"), this.now());
    const after = retry === undefined ? {} : { retryAfterMs: retry };
    if (status < 200 || status >= 300) {
      await discard(response);
      // A redirect is Access (or anything else) refusing before OneUptime: never followed, so credentials never move.
      // Status 0 is an opaque redirect where the runtime hides it.
      if (status === 0 || (status >= 300 && status < 400)) {
        return { ok: false, applied: "no", failure: "redirect", status, ...after };
      }
      if (status === 401 || status === 403) return { ok: false, applied: "no", failure: "auth", status, ...after };
      if (status === 429) return { ok: false, applied: "no", failure: "rate_limited", status, retryAfterMs: retry ?? DEFAULT_RATE_LIMIT_MS };
      if (status >= 400 && status < 500) return { ok: false, applied: "no", failure: "refused", status, ...after };
      // 5xx: the origin, or a proxy in front of it, may have failed after applying the write.
      return { ok: false, applied: unknown, failure: "server", status, ...after };
    }
    const type = (response.headers.get("content-type") ?? "").toLowerCase();
    if (!type.includes("json")) {
      await discard(response);
      return { ok: false, applied: unknown, failure: type.includes("html") ? "html" : "invalid", status };
    }
    let text: string | null;
    try {
      text = await readBounded(response, this.maxBytes);
    } catch {
      // The headers said 2xx: a write applied even if its body was lost mid-stream.
      return { ok: false, applied: unknown, failure: "transport", status };
    }
    if (text === null) return { ok: false, applied: unknown, failure: "too_large", status };
    if (text.trim() === "") return { ok: true, value: null };
    try {
      return { ok: true, value: JSON.parse(text) as unknown };
    } catch {
      return { ok: false, applied: unknown, failure: "invalid", status };
    }
  }
}
