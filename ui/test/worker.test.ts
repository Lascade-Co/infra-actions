import { createPublicKey, createSign, createVerify, generateKeyPairSync } from "crypto";
import { describe, expect, it } from "vitest";
import { signedInEmail } from "../worker/access";
import { cpuPercent, usedPercent } from "../worker/digitalocean";
import type { Env, Outside } from "../worker/env";
import { appJwt, readAsk } from "../worker/github";
import { handleApi, type Store } from "../worker/index";
import { fingerprint, groupLines } from "../worker/oneuptime";
import { shrink, toSeries, windowFor } from "../worker/series";
import { readSite, type Site } from "../worker/site";

const NOW = Date.parse("2026-01-02T12:00:30Z");
const ORIGIN = "https://infra.example.com";
const account = `
cloudflare: { team_domain: "https://example.cloudflareaccess.com", account_id: "0123" }
oneuptime: { url: "https://status.example.com", project_id: "p1" }
github: { infra_repo: example-org/infra }
email_domain: example.com
`;
const site: Site = readSite({
  files: { "account.yaml": account, "droplets/shop.example.com.yaml": "", "workers/site-web.yaml": "" },
  snapshot: { droplets: [{ id: 7, name: "shop.example.com" }, { id: 8, name: "loose.example.com" }] },
});

const access = generateKeyPairSync("rsa", { modulusLength: 2048 });
const b64 = (v: unknown) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
let kidCount = 0;
/** Each test signs with its own key id, because the Worker remembers the team's keys. */
function login(claims: Record<string, unknown> = {}, over: { alg?: string; key?: typeof access.privateKey } = {}) {
  const kid = `k${++kidCount}`;
  const body = `${b64({ alg: over.alg ?? "RS256", kid })}.${b64({ iss: site.teamDomain, aud: ["aud1"], exp: NOW / 1000 + 86_400, email: "dev@example.com", ...claims })}`;
  const sig = createSign("RSA-SHA256").update(body).sign(over.key ?? access.privateKey).toString("base64url");
  const certs = { keys: [{ ...createPublicKey(access.privateKey).export({ format: "jwk" }), kid }] };
  return { token: `${body}.${sig}`, certs };
}

interface Call { url: string; method: string; headers: Headers; body: any }
function world(certs: unknown, answer: (c: Call) => { status?: number; body?: unknown } | undefined = () => undefined) {
  const calls: Call[] = [];
  const held = new Map<string, string>();
  clock += 120_000;
  const at = clock;
  const out: Outside = {
    now: () => at,
    fetch: (async (input: string, init: RequestInit = {}) => {
      if (input.endsWith("/cdn-cgi/access/certs")) return Response.json(certs);
      const call = { url: input, method: init.method ?? "GET", headers: new Headers(init.headers), body: init.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(call);
      const a = answer(call) ?? { status: 404 };
      return new Response(JSON.stringify(a.body ?? {}), { status: a.status ?? 200 });
    }) as typeof fetch,
  };
  const store: Store = { get: async (k) => held.get(k), put: async (k, v) => void held.set(k, v) };
  return { out, store, calls };
}
// Moves on for each test, so that the remembered team keys are refetched.
let clock = NOW - 120_000;

const ask = (path: string, token: string, init: RequestInit = {}) =>
  new Request(ORIGIN + path, { ...init, headers: { "cf-access-jwt-assertion": token, ...(init.headers as Record<string, string>) } });
const env = (over: Partial<Env> = {}): Env => ({ ASSETS: { fetch: async () => new Response("page") }, ACCESS_AUD: "aud1", ...over });

describe("sign-in", () => {
  const want = { teamDomain: site.teamDomain, aud: "aud1", emailDomain: "example.com" };
  const check = async (l: { token: string; certs: unknown }) => {
    const { out } = world(l.certs);
    return signedInEmail(new Request(ORIGIN, { headers: { "cf-access-jwt-assertion": l.token } }), want, out);
  };
  it("takes a person Access signed in", async () => expect(await check(login())).toBe("dev@example.com"));
  it.each([
    ["another app's audience", { aud: ["other"] }],
    ["another team", { iss: "https://evil.cloudflareaccess.com" }],
    ["expired", { exp: NOW / 1000 - 3600 }],
    ["no expiry", { exp: undefined }],
    ["outside the domain", { email: "dev@notexample.com" }],
    ["a service token", { email: undefined, common_name: "ci" }],
  ])("refuses %s", async (_, claims) => expect(await check(login(claims))).toBeNull());
  it("refuses a signature by another key, another algorithm and no token", async () => {
    expect(await check(login({}, { key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey }))).toBeNull();
    expect(await check(login({}, { alg: "none" }))).toBeNull();
    expect(await check({ token: "", certs: {} })).toBeNull();
  });
});

describe("the API", () => {
  it("answers nobody until its audience is set, and nobody who isn't signed in", async () => {
    const l = login();
    const w = world(l.certs);
    expect((await handleApi(ask("/api/status", l.token), env({ ACCESS_AUD: undefined }), site, w.out, w.store)).status).toBe(503);
    expect((await handleApi(ask("/api/overview", "x.y.z"), env(), site, w.out, w.store)).status).toBe(401);
    expect(w.calls).toHaveLength(0);
  });

  it("counts its Cloudflare queries against the account, not the monitoring Worker's token", async () => {
    const l = login();
    const w = world(l.certs, () => ({ body: { data: { viewer: { accounts: [{ rows: [] }] } }, errors: null } }));
    const res = await handleApi(ask("/api/workers", l.token), env({ ANALYTICS_TOKEN: "sekret" }), site, w.out, w.store);
    expect(await res.json()).toMatchObject({ ok: true });
    expect(w.calls.map((c) => c.headers.get("x-rate-limit-type"))).toEqual(["account-based"]);
  });

  it("without a Cloudflare token, takes a Worker's numbers from what the monitoring Worker sent", async () => {
    const l = login();
    const row = (v: number) => ({ value: v, timestamp: new Date(clock - 3_600_000).toISOString(), attributes: { "resource.service.name": "site-web", "site.host": "www.example.com" } });
    const w = world(l.certs, (c) => (c.url.includes("/metrics/aggregate") ? { body: { data: [row(c.body.aggregateBy.query.name === "site.errors" ? 6 : 300)] } } : undefined));
    const on = env({ ONEUPTIME_API_KEY: "sekret" });
    expect(await (await handleApi(ask("/api/workers", l.token), on, site, w.out, w.store)).json()).toMatchObject({ ok: true, data: [{ name: "site-web", perMinute: 20, errors24: 6 }] });
    expect(await (await handleApi(ask("/api/worker?name=site-web&range=24h", l.token), on, site, w.out, w.store)).json()).toMatchObject({ ok: true, data: { runs: null } });
    const quiet = world(l.certs, () => ({ body: { data: [] } }));
    expect(await (await handleApi(ask("/api/workers", l.token), on, site, quiet.out, quiet.store)).json()).toEqual({ ok: true, data: [] });
    expect(await (await handleApi(ask("/api/worker?name=site-web&range=24h", l.token), on, site, quiet.out, quiet.store)).json()).toMatchObject({ ok: false });
  });

  it("says what is connected, never a credential", async () => {
    const l = login();
    const w = world(l.certs);
    const res = await handleApi(ask("/api/status", l.token), env({ ONEUPTIME_API_KEY: "sekret" }), site, w.out, w.store);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ email: "dev@example.com", oneuptime: true, digitalocean: false, cloudflare: false, github: false });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("asks about known names only", async () => {
    const l = login();
    const w = world(l.certs);
    const e = env({ ONEUPTIME_API_KEY: "k", DIGITALOCEAN_TOKEN: "t" });
    for (const p of ["/api/logs?name=other.example.com", "/api/host?name=site-web", "/api/worker?name=shop.example.com", "/api/traffic?name=__proto__", "/api/nope"]) {
      expect((await handleApi(ask(p, l.token), e, site, w.out, w.store)).status, p).toBe(404);
    }
    expect((await handleApi(ask("/api/overview?range=9y", l.token), e, site, w.out, w.store)).status).toBe(400);
    expect(w.calls).toHaveLength(0);
  });

  it("asks GitHub for a pull request by its number only, and only when the App is set", async () => {
    const l = login();
    const w = world(l.certs);
    const e = env({ INFRA_APP_CLIENT_ID: "app", INFRA_APP_PRIVATE_KEY: "k" });
    for (const n of ["", "0", "../1", "1?x", "1e3", "12345678901"]) expect((await handleApi(ask(`/api/plan?number=${encodeURIComponent(n)}`, l.token), e, site, w.out, w.store)).status, n).toBe(400);
    for (const p of ["/api/plan?number=4", "/api/plans"]) expect(await (await handleApi(ask(p, l.token), env(), site, w.out, w.store)).json()).toMatchObject({ ok: false, why: "off" });
    expect((await handleApi(ask("/api/plans", "x.y.z"), e, site, w.out, w.store)).status).toBe(401);
    expect(w.calls).toHaveLength(0);
  });

  it("fails one panel at a time, without the source's own words", async () => {
    const l = login();
    const w = world(l.certs, (c) => (c.url.includes("/logs/") ? { status: 500, body: { message: "secret detail" } } : c.url.includes("/incident-state/") ? { body: { data: [{ _id: "s2", isResolvedState: true }] } } : { body: { data: [] } }));
    const text = await (await handleApi(ask("/api/overview", l.token), env({ ONEUPTIME_API_KEY: "k" }), site, w.out, w.store)).text();
    const o = JSON.parse(text);
    expect(o.traffic.ok && o.incidents.ok).toBe(true);
    expect(o.logs).toEqual({ ok: false, why: "failed", message: "OneUptime answered with an error (HTTP 500)." });
    expect(text).not.toContain("secret detail");
  });

  it("builds the overview from OneUptime's rows, and keeps the answer", async () => {
    const l = login();
    const row = (service: string, value: number, extra = {}) => ({ value, attributes: { "resource.service.name": service, "oneuptime.service.id": `id-${service}` }, ...extra });
    const w = world(l.certs, (c) => {
      const a = c.body?.aggregateBy;
      if (c.url.endsWith("/api/logs/aggregate")) return { body: { data: [{ value: 40, primaryEntityId: { _type: "ObjectID", value: "id-shop.example.com" } }, { value: 2, primaryEntityId: "gone" }] } };
      if (a) {
        const n = { "site.requests": 150, "site.errors": 15, "site.rejected": 30 }[a.query.name as string]!;
        return { body: { data: [row("shop.example.com", n, { timestamp: a.startTimestamp })] } };
      }
      if (c.url.includes("/incident-state/")) return { body: { data: [{ _id: "open", isResolvedState: false }, { _id: "done", isResolvedState: true }] } };
      if (c.url.includes("/incident-severity/")) return { body: { data: [{ _id: "major", name: "Major" }] } };
      return { body: { data: [
        { _id: "i1", title: "shop.example.com: it broke", declaredAt: "2026-01-02T11:00:00.000Z", currentIncidentStateId: { _type: "ObjectID", value: "open" }, incidentSeverityId: "major" },
        { _id: "i2", title: "unknown.example.com: old", declaredAt: "2025-12-10T11:00:00.000Z", currentIncidentStateId: "done" },
      ] } };
    });
    const e = env({ ONEUPTIME_API_KEY: "k", ONEUP_ACCESS_CLIENT_ID: "id", ONEUP_ACCESS_CLIENT_SECRET: "s" });
    const o = await (await handleApi(ask("/api/overview", l.token), e, site, w.out, w.store)).json() as any;
    expect(o.traffic.data.services).toMatchObject([{ name: "shop.example.com", perMinute: 10, errors15: 15, rejectedPerMinute: 2 }]);
    expect(o.traffic.data.requests.values[0]).toBe(150);
    expect(o.logs.data).toEqual({ "shop.example.com": 40, other: 2 });
    expect(o.incidents.data.open).toMatchObject([{ id: "i1", service: "shop.example.com", severity: "Major", url: "https://status.example.com/dashboard/p1/incidents/i1" }]);
    expect(o.incidents.data.recent).toHaveLength(1);
    expect(w.calls.every((c) => c.headers.get("apikey") === "k" && c.headers.get("cf-access-client-id") === "id")).toBe(true);
    const asked = w.calls.length;
    await handleApi(ask("/api/overview", l.token), e, site, w.out, w.store);
    expect(w.calls).toHaveLength(asked);
  });

  it("reads a droplet's graphs by its DigitalOcean id", async () => {
    const l = login();
    const w = world(l.certs, (c) => {
      const t = Number(new URL(c.url).searchParams.get("end")) - 600;
      const line = (metric: object, a: number, b: number) => ({ metric, values: [[t, String(a)], [t + 120, String(b)]] });
      const result = c.url.includes("/cpu?") ? [line({ mode: "idle" }, 100, 190), line({ mode: "user" }, 5, 15)]
        : c.url.includes("memory_available") || c.url.includes("filesystem_free") ? [line({ mountpoint: "/" }, 25, 25)] : [line({ mountpoint: "/" }, 100, 100)];
      return { body: { data: { result } } };
    });
    const { data } = await (await handleApi(ask("/api/host/now?name=loose.example.com", l.token), env({ DIGITALOCEAN_TOKEN: "t" }), site, w.out, w.store)).json() as any;
    expect(data).toEqual({ cpu: 10, memory: 75 });
    expect(w.calls.every((c) => c.url.includes("host_id=8"))).toBe(true);
  });
});

describe("pull requests", () => {
  const app = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } });
  const github = env({ INFRA_APP_CLIENT_ID: "app", INFRA_APP_PRIVATE_KEY: app.privateKey.replace(/\n/g, "\\n") });
  const path = "droplets/shop.example.com.yaml";
  const change = { path, original: "name: é\n", text: "name: shop\n", reason: "more memory, @someone\nfixes #3" };
  const main = (content: string | null, pulls = 201) => (c: Call) => {
    if (c.url.endsWith("/installation")) return { body: { id: 5 } };
    if (c.url.endsWith("/access_tokens")) return { body: { token: "tok" } };
    if (c.url.endsWith("/git/ref/heads/main")) return { body: { object: { sha: "head" } } };
    if (c.method === "GET" && c.url.includes("/contents/")) return content === null ? { status: 404 } : { body: { sha: "blob", content: Buffer.from(content).toString("base64") } };
    if (c.url.endsWith("/pulls")) return { status: pulls, body: { html_url: "https://github.com/example-org/infra/pull/9", number: 9 } };
    return { body: {} };
  };
  const send = async (body: unknown, w: ReturnType<typeof world>, token: string, e = github, headers: Record<string, string> = {}) =>
    handleApi(ask("/api/pull-request", token, { method: "POST", body: JSON.stringify(body), headers: { origin: ORIGIN, "content-type": "application/json", ...headers } }), e, site, w.out, w.store);

  it("signs in with the key GitHub hands out", async () => {
    const [h, b, s] = (await appJwt("app", app.privateKey, NOW)).split(".");
    expect(createVerify("RSA-SHA256").update(`${h}.${b}`).verify(app.publicKey, s!, "base64url")).toBe(true);
  });

  it("puts one file on a new branch and names who asked", async () => {
    const l = login();
    const w = world(l.certs, main("name: é\n"));
    const res = await send(change, w, l.token);
    expect([res.status, await res.json()]).toEqual([201, { url: "https://github.com/example-org/infra/pull/9", number: 9 }]);
    const minted = w.calls.find((c) => c.url.endsWith("/access_tokens"))!;
    expect(minted.body).toEqual({ repositories: ["infra"], permissions: { contents: "write", pull_requests: "write" } });
    const branch = w.calls.find((c) => c.url.endsWith("/git/refs"))!.body.ref.replace("refs/heads/", "");
    expect(branch).toMatch(/^ui\/droplets-shop-example-com-[0-9a-f]{8}$/);
    const writes = w.calls.filter((c) => c.method === "PUT");
    expect(writes).toHaveLength(1);
    expect(writes[0]!.body).toMatchObject({ branch, sha: "blob" });
    expect(Buffer.from(writes[0]!.body.content, "base64").toString()).toBe(change.text);
    const pull = w.calls.at(-1)!.body;
    expect(pull).toMatchObject({ title: `Update ${path}`, head: branch, base: "main" });
    expect(pull.body).toContain("Requested by `dev@example.com`");
    expect(pull.body).not.toMatch(/@someone|#3/);
  });

  it("stops when the file on main is not the one that was edited", async () => {
    const l = login();
    for (const [body, content] of [[change, "name: newer\n"], [change, null], [{ ...change, original: null }, "name: there\n"]] as const) {
      const w = world(l.certs, main(content));
      expect((await send(body, w, l.token)).status).toBe(409);
      expect(w.calls.some((c) => c.method === "PUT" || c.url.endsWith("/git/refs"))).toBe(false);
    }
  });

  it("removes a droplet's file", async () => {
    const l = login();
    const w = world(l.certs, main("name: é\n"));
    expect((await send({ ...change, text: null }, w, l.token)).status).toBe(201);
    expect(w.calls.find((c) => c.method === "DELETE")!.body).toMatchObject({ sha: "blob", branch: expect.stringMatching(/^ui\//) });
  });

  it("takes its branch away again when the pull request can't be made", async () => {
    const l = login();
    const w = world(l.certs, main("name: é\n", 422));
    expect((await send(change, w, l.token)).status).toBe(502);
    expect(w.calls.at(-1)).toMatchObject({ method: "DELETE", url: expect.stringContaining("/git/refs/heads/ui/") });
  });

  it("refuses another site's request and a site with no App", async () => {
    const l = login();
    const w = world(l.certs, main("name: é\n"));
    expect((await send(change, w, l.token, github, { origin: "https://evil.example" })).status).toBe(403);
    expect((await send(change, w, l.token, github, { "content-type": "text/plain" })).status).toBe(403);
    expect((await send(change, w, l.token, env())).status).toBe(503);
    expect((await handleApi(ask("/api/pull-request", l.token), github, site, w.out, w.store)).status).toBe(405);
    expect(w.calls).toHaveLength(0);
  });

  it.each([
    ["a workflow", { ...change, path: ".github/workflows/x.yaml" }],
    ["a parent folder", { ...change, path: "droplets/../account.yaml" }],
    ["a folder deeper", { ...change, path: "profiles/user-data/x.yaml" }],
    ["a Worker's file", { ...change, path: "workers/site-web.yaml" }],
    ["no change", { ...change, text: change.original }],
    ["removing the account file", { ...change, path: "account.yaml", text: null }],
    ["broken YAML", { ...change, text: "a: [" }],
    ["not a mapping", { ...change, text: "hello" }],
    ["a missing original", { path, text: "a: 1" }],
    ["nothing", null],
  ])("refuses %s", (_, body) => expect(() => readAsk(body)).toThrow());
});

describe("numbers", () => {
  it("ends the window before the minutes still being recorded, on whole steps", () => {
    const w = windowFor({ ms: 3_600_000, step: 60_000 }, NOW);
    expect([w.start, w.end].map((t) => new Date(t).toISOString())).toEqual(["2026-01-02T10:57:00.000Z", "2026-01-02T11:57:00.000Z"]);
  });
  it("keeps a gap a gap", () => {
    const s = toSeries([[0, 1], [5, 3], [20, 4], [99, 9]], { start: 0, end: 30, step: 10 }, (v) => v.reduce((a, b) => a + b));
    expect(s.values).toEqual([4, null, 4]);
    expect(shrink([1, 3, null, null], 2)).toEqual([2, null]);
  });
  it("skips a CPU counter that started over", () => {
    const line = (mode: string, v: number[]) => ({ labels: { mode }, points: v.map((x, i) => [i, x] as const) });
    expect(cpuPercent([line("idle", [100, 150, 10, 60]), line("system", [0, 50, 0, 0])])).toEqual([[1, 50], [3, 0]]);
    expect(usedPercent([[1, 25], [2, 50]], [[1, 100]])).toEqual([[1, 75], [2, 50]]);
  });
  it("groups lines that differ only in their numbers and ids", () => {
    expect(fingerprint("took 12.5s for 3fa85f64-5717-4562-b3fc-2c963f66afa6")).toBe(fingerprint("took 9s for 11111111-5717-4562-b3fc-2c963f66afa6"));
    const line = (text: string, at: string) => ({ text, at, workload: null });
    expect(groupLines([line("timeout after 3s", "3"), line("other", "2"), line("timeout after 5s", "1")])).toEqual([
      { text: "timeout after 3s", count: 2, last: "3", workload: null },
      { text: "other", count: 1, last: "2", workload: null },
    ]);
  });
});
