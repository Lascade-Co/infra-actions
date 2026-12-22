// In-memory fake of the Cloudflare endpoints the workers module uses (a mocked fetch: no request
// ever leaves the process), and the Worker files its tests are built from. It answers as the live
// API did on 2026-12-23: what is paged, the domain PUT's 409 and the DNS record a domain brings.
//
// Everything here is fake: example.com/.net/.org and placeholder ids.

import { webAccessAppBody } from "../../src/cloudflare/bodies.js";
import type { AccessApp, DnsRecord, Zone } from "../../src/cloudflare/types.js";
import { WORKER_APP_PREFIX } from "../../src/core/constants.js";
import { buildDesired, type DesiredState } from "../../src/core/desired.js";
import type { AccountConfig, WorkerEntry, WorkerFile } from "../../src/core/model.js";
import type { RunContext, RunMode } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import type { WorkerDomain } from "../../src/workers/observe.js";
import { ACCOUNT, CF_TOKEN, STAFF_POLICY, testAccount, Z_COM, Z_NET, Z_ORG } from "../cloudflare/fake.js";

/** The token of the custom-domain writes; CF_TOKEN is everything else's. */
export const WORKERS_TOKEN = "cf-workers-test-token-value";

export interface Call {
  method: string;
  path: string;
  body?: any;
  /** Which token the request carried; absent for one the fake doesn't know (it answers 403). */
  token?: "access" | "workers";
}

/** true: the call fails with a 500. */
type Failer = (c: Call) => { status: number; body?: unknown } | boolean | undefined;

export interface FakeWorker {
  id: string;
  name: string;
  devOn: boolean;
  previewsOn: boolean;
  /** Route patterns. */
  routes: string[];
}

export class FakeWorkers {
  zones: Zone[] = [
    { id: Z_COM, name: "example.com" },
    { id: Z_NET, name: "example.net" },
    { id: Z_ORG, name: "example.org" },
  ];
  workers: FakeWorker[] = [];
  domains: WorkerDomain[] = [];
  apps: AccessApp[] = [];
  /** Every zone's records; zone_id says whose. */
  dns: DnsRecord[] = [];
  /** Pages project names. */
  pages: string[] = [];
  calls: Call[] = [];
  private failers: Failer[] = [];
  private seq = 0;
  private reusablePolicies: Record<string, object> = {
    [STAFF_POLICY]: { id: STAFF_POLICY, name: "staff", decision: "allow", include: [{ email_domain: { domain: "example.com" } }], reusable: true },
  };

  private newId(prefix: string): string {
    return `${prefix}-${(++this.seq).toString().padStart(4, "0")}`;
  }

  addWorker(name: string, over: Partial<Omit<FakeWorker, "name">> = {}): FakeWorker {
    const w: FakeWorker = { id: this.newId("worker"), name, devOn: true, previewsOn: false, routes: [], ...over };
    this.workers.push(w);
    return w;
  }

  /** A custom domain as an attach leaves it: the domain and its read-only AAAA record. */
  attach(service: string, hostname: string, over: Partial<Pick<WorkerDomain, "enabled" | "previews_enabled">> = {}): WorkerDomain {
    const zone = this.zones.find((z) => hostname === z.name || hostname.endsWith(`.${z.name}`));
    if (!zone) throw new Error(`${hostname} is in no zone of the fake`);
    const d: WorkerDomain = { id: this.newId("domain"), hostname, zone_id: zone.id, service, enabled: true, previews_enabled: false, ...over };
    this.domains.push(d);
    // read_only is not in DnsRecord's meta: the tool only reads origin_worker_id.
    const meta = { origin_worker_id: d.id, read_only: true };
    this.dns.push({ id: this.newId("dns"), zone_id: zone.id, name: hostname, type: "AAAA", content: "100::", proxied: true, meta });
    return d;
  }

  /** A login the tool already built for a [staff] rule at `dest` (a host, or host/path). */
  ownLogin(dest: string): AccessApp {
    const slash = dest.indexOf("/");
    const host = slash < 0 ? dest : dest.slice(0, slash);
    const path = slash < 0 ? "/" : dest.slice(slash);
    const staff = { everyone: false, staff: true, emails: [], ips: [], tokenIds: [] };
    const body = webAccessAppBody(slash < 0 ? "site" : "admin", host, path, staff, STAFF_POLICY);
    const app = { ...body, id: this.newId("app"), name: WORKER_APP_PREFIX + dest, policies: this.expand(body.policies) };
    this.apps.push(app);
    return app;
  }

  writes(): Call[] {
    return this.calls.filter((c) => c.method !== "GET");
  }

  failWhen(f: Failer) {
    this.failers.push(f);
  }

  /** Reusable policies attached as {id, precedence} come back expanded, as from the real API. */
  private expand(policies: any[] | undefined): any[] {
    return (policies ?? []).map((p) => {
      const shared = p.id && !("decision" in p) ? this.reusablePolicies[p.id] : undefined;
      return shared ? { ...structuredClone(shared), precedence: p.precedence } : { id: this.newId("pol"), ...p };
    });
  }

  fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const auth = new Headers(init?.headers).get("Authorization");
    const token = auth === `Bearer ${CF_TOKEN}` ? "access" : auth === `Bearer ${WORKERS_TOKEN}` ? "workers" : undefined;
    const call: Call = { method, path: u.pathname, body, ...(token ? { token } : {}) };
    this.calls.push(call);
    if (!token) return fail(403, 10000, "Authentication error");
    for (const f of this.failers) {
      const r = f(call);
      if (r === true) return fail(500, 10000, "injected failure");
      if (r) return r.body === undefined ? fail(r.status, 10000, "injected failure") : json(r.body, r.status);
    }
    if (u.hostname !== "api.cloudflare.com") return json({ error: `unexpected host ${u.hostname}` }, 599);
    return this.route(method, u, body);
  };

  private route(method: string, u: URL, body: any): Response {
    const p = u.pathname.replace(/^\/client\/v4/, "");
    const acct = `/accounts/${ACCOUNT}`;
    const ok = (result: unknown, info?: object) => json({ success: true, errors: [], messages: [], result: structuredClone(result), ...(info ? { result_info: info } : {}) });
    const all = (arr: unknown[]) => ok(arr, { page: 1, per_page: arr.length, count: arr.length, total_count: arr.length, total_pages: 1 });
    const page = (arr: unknown[], max: number, totalPages: boolean) => {
      const per = Number(u.searchParams.get("per_page") ?? max);
      const n = Number(u.searchParams.get("page") ?? 1);
      if (per > max) return fail(400, 10001, `per_page is at most ${max}`);
      const slice = arr.slice((n - 1) * per, n * per);
      return ok(slice, { page: n, per_page: per, count: slice.length, total_count: arr.length, ...(totalPages ? { total_pages: Math.ceil(arr.length / per) } : {}) });
    };
    let m: RegExpMatchArray | null;

    if (method === "GET") {
      if (p === "/zones") return all(this.zones);
      if (p === `${acct}/workers/workers`) {
        const items = this.workers.map((w) => ({
          id: w.id,
          name: w.name,
          subdomain: { enabled: w.devOn, previews_enabled: w.previewsOn, url: `https://${w.name}.team.workers.dev`, preview_url_suffix: `-${w.name}.team.workers.dev` },
        }));
        return page(items, 100, false);
      }
      if (p === `${acct}/workers/scripts`) {
        return ok(this.workers.map((w) => ({ id: w.name, tag: w.id, routes: w.routes.length ? w.routes.map((pattern, i) => ({ id: `${w.id}-route-${i}`, pattern, script: w.name })) : null })));
      }
      if (p === `${acct}/workers/domains`) return ok(this.domains.map((d) => ({ ...d, zone_name: this.zones.find((z) => z.id === d.zone_id)?.name, environment: "production" })));
      if (p === `${acct}/pages/projects`) return page(this.pages.map((name) => ({ name })), 10, true);
      if ((m = p.match(/^\/zones\/([^/]+)\/dns_records$/))) {
        const exact = u.searchParams.get("name.exact");
        return all(this.dns.filter((r) => r.zone_id === m![1] && (exact === null || r.name === exact)));
      }
    }

    if (p === `${acct}/workers/domains` && method === "PUT") {
      const { hostname, service, enabled, previews_enabled } = body;
      const d = this.domains.find((x) => x.hostname === hostname);
      if (!d) return ok(this.attach(service, hostname, { enabled, previews_enabled }));
      if (d.service !== service && body.override_existing_origin !== true) return fail(409, 100116, "the hostname is attached to another Worker");
      Object.assign(d, { service, enabled, previews_enabled });
      return ok(d);
    }
    if ((m = p.match(new RegExp(`^${acct}/workers/domains/([^/]+)$`))) && method === "DELETE") {
      const i = this.domains.findIndex((d) => d.id === m![1]);
      if (i < 0) return fail(404, 404, "domain not found");
      this.domains.splice(i, 1);
      this.dns = this.dns.filter((r) => r.meta?.origin_worker_id !== m![1]);
      return ok({ id: m[1] });
    }

    if (p === `${acct}/access/apps`) {
      if (method === "GET") return all(this.apps);
      if (method === "POST") {
        const a = { id: this.newId("app"), ...body, policies: this.expand(body.policies) };
        this.apps.push(a);
        return ok(a);
      }
    }
    if ((m = p.match(new RegExp(`^${acct}/access/apps/([^/]+)$`)))) {
      const i = this.apps.findIndex((a) => a.id === m![1]);
      if (i < 0) return fail(404, 404, "app not found");
      if (method === "PUT") {
        this.apps[i] = { id: m[1]!, ...body, policies: this.expand(body.policies) };
        return ok(this.apps[i]);
      }
      if (method === "DELETE") {
        this.apps.splice(i, 1);
        return ok({ id: m[1] });
      }
    }
    return fail(400, 7000, `no route ${method} ${p}`);
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const fail = (status: number, code: number, message: string) => json({ success: false, errors: [{ code, message }] }, status);

// ---------- Worker files ----------

/** A Worker file with no hostnames; give them in `over`. */
export const worker = (over: Partial<WorkerFile> = {}): WorkerFile => ({
  name: "site-web",
  owners: ["admins"],
  hostnames: [],
  access: [{ pattern: "*", rules: [{ path: "/", who: ["everyone"] }] }],
  frozen: false,
  ...over,
});

/** site-web on www.example.com with these rules (path: who-list). */
export const site = (rules: Record<string, string[]>, over: Partial<WorkerFile> = {}): WorkerFile =>
  worker({ hostnames: ["www.example.com"], access: [{ pattern: "*", rules: Object.entries(rules).map(([path, who]) => ({ path, who })) }], ...over });

const entries = (files: WorkerFile[]): WorkerEntry[] => files.map((file) => ({ file, source: `workers/${file.name}.yaml` }));

/** The desired state of a checkout with only these Worker files; `base` as the engine sets it from --base. */
export function desiredWith(opts: { workers: WorkerFile[]; base?: WorkerFile[]; account?: AccountConfig }): DesiredState {
  const desired = buildDesired({ account: opts.account ?? testAccount(), profiles: {}, droplets: [], workers: entries(opts.workers) }, []);
  if (opts.base) desired.baseWorkers = entries(opts.base);
  return desired;
}

export function ctxFor(f: FakeWorkers, mode: RunMode = "check"): RunContext {
  return {
    mode,
    account: testAccount(),
    secrets: new Secrets({ CF_API_TOKEN: CF_TOKEN }),
    fetch: f.fetch,
    allowWrites: mode === "apply",
    now: () => new Date("2026-12-23T00:00:00Z"),
    sleep: async () => {},
  };
}
