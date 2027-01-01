// In-memory fake of the Cloudflare endpoints the workers module uses (a mocked fetch: no request
// ever leaves the process), and the Worker files its tests are built from. It answers as the live
// API did on 2026-12-23: what is paged, the domain PUT's 409 and the DNS record a domain brings.
//
// Everything here is fake: example.com/.net/.org and placeholder ids.

import type { AccessApp, DnsRecord, Zone } from "../../src/cloudflare/types.js";
import { buildDesired, type DesiredState } from "../../src/core/desired.js";
import type { AccountConfig, InfraConfig, WorkerEntry, WorkerFile } from "../../src/core/model.js";
import type { RunContext, RunMode } from "../../src/core/plan.js";
import { workerAppBody } from "../../src/workers/bodies.js";
import type { WorkerDomain } from "../../src/workers/observe.js";
import { ACCOUNT, CF_TOKEN, expandPolicies, type FakeCloudflare, json, newId, STAFF_POLICY, testAccount, testContext, testReusablePolicies, testZones } from "../cloudflare/fake.js";

/** The id of the fake's posture check of type gateway. */
export const POSTURE = "00000000-0000-4000-8000-0000000000aa";

/** The token of the custom-domain writes; CF_TOKEN is everything else's. */
export const WORKERS_TOKEN = "cf-workers-test-token-value";

export interface Call {
  method: string;
  path: string;
  body?: any;
  type?: string;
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
  /** Its secrets, and those its Previews start with, by name: the values, which the API never gives back. */
  secrets?: Record<string, string>;
  previewEnv?: Record<string, { type: string; text: string }>;
  /** The body of its first version, once this fake got one; null for a Worker that was never deployed. */
  version?: any;
}

export class FakeWorkers {
  zones: Zone[] = testZones();
  workers: FakeWorker[] = [];
  domains: WorkerDomain[] = [];
  apps: AccessApp[] = [];
  /** By zone id, as FakeCloudflare's. */
  dns: Record<string, DnsRecord[]> = {};
  posture: any[] = [{ id: POSTURE, type: "gateway", name: "On our WARP" }, { id: "posture-os", type: "os_version", name: "macOS" }];
  /** The WARP include list, with entries made by hand. */
  include: any[] = [{ address: "10.0.0.0/8", description: "private" }, { host: "*.tools.example.net" }];
  /** What a domain PUT with override_existing_dns_record does to a record on the name. Not known for the live API. */
  overrideRecord: "refuses" | "replaces" | "leaves beside" = "refuses";
  /** Access service tokens, with the secret each was made with. */
  serviceTokens: Array<{ id: string; name: string; client_id: string; secret: string; expires_at: string; enabled?: boolean }> = [];
  /** Identity providers. */
  providers: any[] = [{ id: "idp-google", type: "google-apps", name: "Google Workspace", config: { client_secret: "never read" } }, { id: "idp-pin", type: "onetimepin", name: "" }];
  /** Set: each new app gets an audience id, as the live API gives one. */
  audiences = false;
  /** Pages project names. */
  pages: string[] = [];
  calls: Call[] = [];
  private failers: Failer[] = [];
  private reusablePolicies = testReusablePolicies();

  /**
   * The rest of the same account is `cf`: its zones, Access apps and DNS records become this fake's
   * too, so each module sees what the other wrote. Give this fake the requests it `serves`.
   */
  joinAccount(cf: FakeCloudflare): void {
    this.zones = cf.zones;
    this.apps = cf.apps;
    this.dns = cf.dns;
  }

  /** The endpoints FakeCloudflare doesn't have. */
  static serves(input: string): boolean {
    return /\/accounts\/[^/]+\/(workers|pages|devices|access\/service_tokens|access\/identity_providers)(\/|$)/.test(new URL(input).pathname);
  }

  /** Adds records to the zone their zone_id names. */
  addDns(...records: Array<DnsRecord & { zone_id: string }>): void {
    for (const r of records) (this.dns[r.zone_id] ??= []).push(r);
  }

  allDns(): DnsRecord[] {
    return Object.values(this.dns).flat();
  }

  addWorker(name: string, over: Partial<Omit<FakeWorker, "name">> = {}): FakeWorker {
    const w: FakeWorker = { id: newId("worker"), name, devOn: true, previewsOn: false, routes: [], ...over };
    this.workers.push(w);
    return w;
  }

  /** A custom domain as an attach leaves it: the domain and its read-only AAAA record. */
  attach(service: string, hostname: string, over: Partial<Pick<WorkerDomain, "enabled" | "previews_enabled">> = {}): WorkerDomain {
    const zone = this.zones.find((z) => hostname === z.name || hostname.endsWith(`.${z.name}`));
    if (!zone) throw new Error(`${hostname} is in no zone of the fake`);
    const d: WorkerDomain = { id: newId("domain"), hostname, zone_id: zone.id, service, enabled: true, previews_enabled: false, ...over };
    this.domains.push(d);
    // read_only is not in DnsRecord's meta: the tool only reads origin_worker_id.
    const meta = { origin_worker_id: d.id, read_only: true };
    this.addDns({ id: newId("dns"), zone_id: zone.id, name: hostname, type: "AAAA", content: "100::", proxied: true, meta });
    this.previewRecord(d);
    return d;
  }

  /** A domain with previews also has a wildcard record of Cloudflare's. */
  private previewRecord(d: WorkerDomain): void {
    const records = (this.dns[d.zone_id] ??= []);
    const at = records.findIndex((r) => r.name === `*.${d.hostname}` && r.meta?.origin_worker_id === d.id);
    if (at >= 0) records.splice(at, 1);
    if (d.previews_enabled) this.addDns({ id: newId("dns"), zone_id: d.zone_id, name: `*.${d.hostname}`, type: "AAAA", content: "100::", proxied: true, meta: { origin_worker_id: d.id } });
  }

  /** A login the tool already built for a [staff] rule at `dest` (a host, or host/path). */
  ownLogin(dest: string): AccessApp {
    const slash = dest.indexOf("/");
    const host = slash < 0 ? dest : dest.slice(0, slash);
    const path = slash < 0 ? "/" : dest.slice(slash);
    const staff = { everyone: false, staff: true, emails: [], ips: [], tokenIds: [] };
    const body = workerAppBody(slash < 0 ? "site" : "admin", host, path, staff, STAFF_POLICY);
    const app = { ...body, id: newId("app"), policies: this.expand(body.policies) };
    this.apps.push(app);
    return app;
  }

  writes(): Call[] {
    return this.calls.filter((c) => c.method !== "GET");
  }

  failWhen(f: Failer) {
    this.failers.push(f);
  }

  private expand(policies: any[] | undefined): any[] {
    return expandPolicies(policies, this.reusablePolicies, () => newId("pol"));
  }

  fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const auth = new Headers(init?.headers).get("Authorization");
    const token = auth === `Bearer ${CF_TOKEN}` ? "access" : auth === `Bearer ${WORKERS_TOKEN}` ? "workers" : undefined;
    const type = new Headers(init?.headers).get("Content-Type") ?? undefined;
    const call: Call = { method, path: u.pathname, body, ...(type ? { type } : {}), ...(token ? { token } : {}) };
    this.calls.push(call);
    if (!token) return fail(403, 10000, "Authentication error");
    for (const f of this.failers) {
      const r = f(call);
      if (r === true) return fail(500, 10000, "injected failure");
      if (r) return r.body === undefined ? fail(r.status, 10000, "injected failure") : json(r.body, r.status);
    }
    if (u.hostname !== "api.cloudflare.com") return json({ error: `unexpected host ${u.hostname}` }, 599);
    return this.route(method, u, body, type);
  };

  private route(method: string, u: URL, body: any, type?: string): Response {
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
        return page(this.workers.map(workerView), 100, false);
      }
      if ((m = p.match(new RegExp(`^${acct}/workers/workers/([^/]+)$`)))) {
        const w = this.workers.find((x) => x.id === m![1] || x.name === m![1]);
        return w ? ok(workerView(w)) : fail(404, 10007, "no such Worker");
      }
      if (p === `${acct}/access/identity_providers`) return page(this.providers, 50, true);
      if (p === `${acct}/devices/posture`) return all(this.posture);
      if (p === `${acct}/devices/policy/include`) return all(this.include);
      if (p === `${acct}/workers/scripts`) {
        return ok(this.workers.map((w) => ({ id: w.name, tag: w.id, routes: w.routes.length ? w.routes.map((pattern, i) => ({ id: `${w.id}-route-${i}`, pattern, script: w.name })) : null })));
      }
      if (p === `${acct}/workers/domains`) return ok(this.domains.map((d) => ({ ...d, zone_name: this.zones.find((z) => z.id === d.zone_id)?.name, environment: "production" })));
      if (p === `${acct}/pages/projects`) return page(this.pages.map((name) => ({ name })), 10, true);
      if ((m = p.match(/^\/zones\/([^/]+)\/dns_records$/))) {
        const exact = u.searchParams.get("name.exact"), end = u.searchParams.get("name.endswith");
        return all((this.dns[m[1]!] ?? []).filter((r) => (exact === null || r.name === exact) && (end === null || r.name.endsWith(end))));
      }
    }

    if (p === `${acct}/devices/policy/include` && method === "PUT") {
      if (!Array.isArray(body) || body.some((e) => !!e.address === !!e.host)) return fail(400, 10001, "an entry has an address or a host");
      this.include = body;
      return ok(this.include);
    }
    if ((m = p.match(/^\/zones\/([^/]+)\/dns_records(?:\/([^/]+))?$/)) && method !== "GET") {
      const records = (this.dns[m[1]!] ??= []);
      if (method === "POST") {
        if (records.some((r) => r.name === body.name && r.meta?.origin_worker_id)) return fail(400, 81053, "a Worker's record holds the name");
        const r = { ...body, id: newId("dns") };
        records.push(r);
        return ok(r);
      }
      const at = records.findIndex((r) => r.id === m![2]);
      if (at < 0) return fail(404, 81044, "record not found");
      if (method === "DELETE") {
        records.splice(at, 1);
        return ok({ id: m[2] });
      }
    }
    // Service tokens, secrets and Preview settings: from the API's published schema, not observed live.
    const tokens = `${acct}/access/service_tokens`;
    if (p === tokens && method === "GET") return page(this.serviceTokens.map(({ secret: _, ...t }) => t), 50, true);
    if (p === tokens && method === "POST") {
      const id = newId("svc"), secret = `secret-of-${id}-0123456789`;
      const t = { id, name: body.name, client_id: `${id}.access`, secret, expires_at: "2027-12-30T00:00:00Z" };
      this.serviceTokens.push(t);
      return ok({ id, name: t.name, client_id: t.client_id, client_secret: secret, duration: body.duration });
    }
    if ((m = p.match(new RegExp(`^${tokens}/([^/]+)(/refresh)?$`)))) {
      const at = this.serviceTokens.findIndex((t) => t.id === m![1]);
      if (at < 0) return fail(404, 12130, "service token not found");
      if (method === "DELETE") this.serviceTokens.splice(at, 1);
      else if (method === "POST" && m[2]) this.serviceTokens[at]!.expires_at = "2027-12-30T00:00:00Z";
      else if (method === "PUT") Object.assign(this.serviceTokens[at]!, body);
      return ok({ id: m[1] });
    }
    if ((m = p.match(new RegExp(`^${acct}/workers/scripts/([^/]+)/secrets(?:/([^/]+))?$`)))) {
      const w = this.workers.find((x) => x.name === m![1]);
      if (!w) return fail(404, 10007, "no such Worker");
      const secrets = (w.secrets ??= {});
      if (method === "GET") return ok(Object.keys(secrets).map((name) => ({ name, type: "secret_text" })));
      if (method === "PUT") secrets[body.name] = body.text;
      else if (m[2]! in secrets) delete secrets[m[2]!];
      else return fail(404, 10056, "no such secret");
      return ok({});
    }
    if ((m = p.match(new RegExp(`^${acct}/workers/workers/([^/]+)$`))) && method === "PATCH") {
      const w = this.workers.find((x) => x.id === m![1] || x.name === m![1]);
      if (!w) return fail(404, 10007, "no such Worker");
      if (type !== "application/merge-patch+json") return fail(415, 10001, "a merge patch is needed");
      for (const [name, value] of Object.entries(body.previews_base_config.env as Record<string, any>)) {
        if (value === null) delete w.previewEnv?.[name];
        else (w.previewEnv ??= {})[name] = value;
      }
      return ok(workerView(w));
    }
    // Create and first version: from the API's published schema, not observed live.
    if (p === `${acct}/workers/workers` && method === "POST") {
      if (this.workers.some((w) => w.name === body.name)) return fail(409, 10040, "a Worker with this name exists");
      const w = this.addWorker(body.name, { devOn: body.subdomain?.enabled ?? true, previewsOn: body.subdomain?.previews_enabled ?? true, version: null });
      return ok(workerView(w));
    }
    if ((m = p.match(new RegExp(`^${acct}/workers/workers/([^/]+)/versions$`))) && method === "POST") {
      const w = this.workers.find((x) => x.id === m![1]);
      if (!w) return fail(404, 10007, "no such Worker");
      if (u.searchParams.get("deploy") === "true") w.version = body;
      return ok({ id: newId("version"), number: 1, urls: [], created_on: "2026-12-30T00:00:00Z" });
    }
    if (p === `${acct}/workers/domains` && method === "PUT") {
      const { hostname, service, zone_id, enabled, previews_enabled } = body;
      if (!hostname || !service || !zone_id) return fail(400, 10001, "hostname, service and zone_id are required");
      // Not observed live: the next three fail on purpose, so that a wrong request can't pass a test.
      const zone = this.zones.find((z) => z.id === zone_id);
      if (!zone || (hostname !== zone.name && !hostname.endsWith(`.${zone.name}`))) return fail(400, 10001, `${hostname} is not in zone ${zone_id}`);
      if (!this.workers.some((w) => w.name === service)) return fail(404, 10007, `no Worker ${service}`);
      if (this.workers.find((w) => w.name === service)!.version === null) return fail(400, 10001, `Worker ${service} was never deployed`);
      const holds = (r: DnsRecord) => r.name === hostname && ["A", "AAAA", "CNAME"].includes(r.type) && !r.meta?.origin_worker_id;
      if (this.allDns().some(holds)) {
        if (body.override_existing_dns_record !== true || this.overrideRecord === "refuses") return fail(409, 100117, `${hostname} already has externally managed DNS records`);
        if (this.overrideRecord === "replaces") this.dns[zone_id] = this.dns[zone_id]!.filter((r) => !holds(r));
      }
      const d = this.domains.find((x) => x.hostname === hostname);
      if (!d) return ok(this.attach(service, hostname, { enabled, previews_enabled }));
      if (d.service !== service && body.override_existing_origin !== true) return fail(409, 100116, "the hostname is attached to another Worker");
      Object.assign(d, { service, enabled, previews_enabled });
      this.previewRecord(d);
      return ok(d);
    }
    if ((m = p.match(new RegExp(`^${acct}/workers/domains/([^/]+)$`))) && method === "DELETE") {
      const i = this.domains.findIndex((d) => d.id === m![1]);
      if (i < 0) return fail(404, 404, "domain not found");
      this.domains.splice(i, 1);
      for (const records of Object.values(this.dns)) {
        for (let at; (at = records.findIndex((r) => r.meta?.origin_worker_id === m![1])) >= 0; ) records.splice(at, 1);
      }
      return ok({ id: m[1] });
    }

    // Observed on 2026-12-30: two policies with one precedence are refused.
    if (p.startsWith(`${acct}/access/apps`) && body?.policies) {
      const order = body.policies.map((x: any) => x.precedence).filter((x: unknown) => x !== undefined);
      if (new Set(order).size !== order.length) return fail(400, 12130, "policy precedence must be unique");
    }
    if (p === `${acct}/access/apps`) {
      if (method === "GET") return all(this.apps);
      if (method === "POST") {
        const a = { id: newId("app"), ...(this.audiences ? { aud: newId("aud") } : {}), ...body, policies: this.expand(body.policies) };
        this.apps.push(a);
        return ok(a);
      }
    }
    if ((m = p.match(new RegExp(`^${acct}/access/apps/([^/]+)$`)))) {
      const i = this.apps.findIndex((a) => a.id === m![1]);
      if (i < 0) return fail(404, 404, "app not found");
      if (method === "PUT") {
        this.apps[i] = { id: m[1]!, ...(this.apps[i]!.aud ? { aud: this.apps[i]!.aud } : {}), ...body, policies: this.expand(body.policies) };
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

const workerView = (w: FakeWorker) => ({
  id: w.id,
  name: w.name,
  deployed_on: w.version === null ? null : "2026-12-01T00:00:00Z",
  ...(w.previewEnv ? { previews_base_config: { env: Object.fromEntries(Object.entries(w.previewEnv).map(([name, { type }]) => [name, { type }])) } } : {}),
  subdomain: { enabled: w.devOn, previews_enabled: w.previewsOn, url: `https://${w.name}.team.workers.dev`, preview_url_suffix: `-${w.name}.team.workers.dev` },
});

const fail = (status: number, code: number, message: string) => json({ success: false, errors: [{ code, message }] }, status);

// ---------- Worker files ----------

/** A Worker file with no hostnames; give them in `over`. */
export const worker = (over: Partial<WorkerFile> = {}): WorkerFile => ({
  name: "site-web",
  repo: "https://github.com/example-org/app",
  owners: ["admins"],
  proxies: [],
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
export function desiredWith(opts: { workers: WorkerFile[]; base?: WorkerFile[]; account?: AccountConfig; monitoringProfiles?: InfraConfig["monitoringProfiles"]; droplets?: InfraConfig["droplets"] }): DesiredState {
  const desired = buildDesired({ account: opts.account ?? testAccount(), profiles: {}, monitoringProfiles: opts.monitoringProfiles ?? {}, agentReleases: {}, droplets: opts.droplets ?? [], workers: entries(opts.workers) }, []);
  if (opts.base) desired.baseWorkers = entries(opts.base);
  return desired;
}

/** Holds only CF_API_TOKEN. `account`: the one given to desiredWith, when it isn't the default. */
export function ctxFor(f: FakeWorkers, mode: RunMode = "check", account: AccountConfig = testAccount()): RunContext {
  return { ...testContext(f, account, mode === "apply"), mode };
}
