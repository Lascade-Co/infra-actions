// A site's staging, from its file to the (fake) account and back: the order of the four steps, what
// stops them, what is never touched, and how it is taken down. Everything is fake.

import { beforeEach, describe, expect, it } from "vitest";
import type { WorkerFile } from "../../src/core/model.js";
import { type ApplyResult, isChange, type ModulePlan, type RunMode } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import { freezeOps } from "../../src/engine.js";
import { frozenWorkerNames } from "../../src/workers/desired.js";
import { createWorkersProvider } from "../../src/workers/index.js";
import { PLACEHOLDER_TEXT, PLACEHOLDER_VERSION } from "../../src/workers/staging.js";
import { CF_TOKEN, testAccount, Z_COM } from "../cloudflare/fake.js";
import { ctxFor, desiredWith, FakeWorkers, POSTURE, worker, WORKERS_TOKEN } from "./fake.js";

const HOST = "staging.example.com";
const UNDER = `*.${HOST}`;
const STAGING = "site-web-staging";
const LOCK = `infra-sync: staging ${HOST}`;
const OURS = "infra-sync: staging";
const ACCOUNT = testAccount();
ACCOUNT.cloudflare.guards.max_worker_deletes = 20;
const [TOKEN_NAME, TOKEN_ID] = Object.entries(ACCOUNT.cloudflare.service_tokens)[0]!;

const SITE = worker({ hostname: "www.example.com" });
const PATH = "/.well-known/oauth-protected-resource";
const PLUGIN = worker({ hostname: "www.example.com", staging: { tokens: [TOKEN_NAME], public_paths: [PATH] } });

let f: FakeWorkers;
beforeEach(() => {
  f = new FakeWorkers();
  f.addWorker("site-web", { devOn: false });
});

interface Files {
  head: WorkerFile[];
  base?: WorkerFile[];
}

function provider(files: Files, mode: RunMode) {
  const desired = desiredWith({ workers: files.head, ...(files.base ? { base: files.base } : {}), account: ACCOUNT });
  const ctx = { ...ctxFor(f, mode, ACCOUNT), secrets: new Secrets({ CF_API_TOKEN: CF_TOKEN, CF_WORKERS_TOKEN: WORKERS_TOKEN }) };
  return { desired, p: createWorkersProvider(ctx) };
}

async function plan(files: Files, mode: RunMode = "check"): Promise<ModulePlan> {
  const { desired, p } = provider(files, mode);
  return p.diff(desired, await p.observe(desired));
}

/** Plans and applies, as the engine does. */
async function apply(files: Files, between: () => void = () => {}): Promise<ApplyResult> {
  const { desired, p } = provider(files, "apply");
  const observed = await p.observe(desired);
  const made = p.diff(desired, observed);
  expect(made.diagnostics.filter((d) => d.level === "error")).toEqual([]);
  between();
  f.calls = [];
  return p.apply(made.ops.filter((op) => isChange(op) && !op.pending), observed);
}

/** The staging part of a plan. */
const parts = (p: ModulePlan) => p.ops.filter((o) => o.kind === "worker" || o.key.includes(HOST)).map((o) => `${o.action} ${o.kind} ${o.key}`);
const problems = (p: ModulePlan) => p.diagnostics.map((d) => `${d.level} ${d.code}`);
const writes = () => f.writes().map((c) => `${c.method} ${c.path.replace(/^.*\/accounts\/[^/]+\//, "")}`);
const lock = () => f.apps.find((a) => a.name === LOCK);
const attached = (host = HOST) => f.domains.find((d) => d.hostname === host);

const ALL = [`create worker ${STAGING}`, `create access-app ${HOST}`, `create warp-include ${HOST}`, `create worker-domain ${HOST}`];

describe("a site's staging", () => {
  it("is made in order: the Worker, the lock, WARP, the address", async () => {
    const result = await apply({ head: [SITE], base: [] });
    expect(result.failed).toEqual([]);
    expect(result.skipped).toEqual([]);
    const id = f.workers.find((w) => w.name === STAGING)!.id;
    const staging = writes().filter((_, i) => JSON.stringify(f.writes()[i]!.body).includes("staging") || f.writes()[i]!.path.includes(id));
    expect(staging).toEqual(["POST workers/workers", `POST workers/workers/${id}/versions`, "POST access/apps", "PUT devices/policy/include", "PUT workers/domains"]);
    // Nothing is left to do, also without a base and with the merged one.
    for (const base of [undefined, [SITE]]) expect(await plan({ head: [SITE], ...(base ? { base } : {}) })).toMatchObject({ ops: [], diagnostics: [] });
  });

  it("each write takes its own token", async () => {
    await apply({ head: [SITE], base: [] });
    for (const c of f.writes()) expect(c.token, c.path).toBe(/\/workers\//.test(c.path) ? "workers" : "access");
  });

  it("has a lock without any login page: WARP devices only, 401 for the rest", async () => {
    await apply({ head: [SITE], base: [] });
    expect(lock()).toMatchObject({
      type: "self_hosted",
      destinations: [{ type: "public", uri: HOST }, { type: "public", uri: UNDER }],
      app_launcher_visible: false,
      service_auth_401_redirect: true,
      policies: [{ decision: "non_identity", include: [{ device_posture: { integration_uid: POSTURE } }], precedence: 1 }],
    });
    expect(lock()!.policies).toHaveLength(1);
  });

  it("serves production and previews on its address, and the live address keeps previews off", async () => {
    await apply({ head: [SITE], base: [] });
    expect(attached()).toMatchObject({ service: STAGING, enabled: true, previews_enabled: true, zone_id: Z_COM });
    expect(attached("www.example.com")).toMatchObject({ service: "site-web", previews_enabled: false });
  });

  it("tokens get a policy of their own with its own precedence, and a public path an app of its own", async () => {
    expect((await apply({ head: [PLUGIN], base: [] })).failed).toEqual([]);
    expect(lock()!.policies!.map((p) => [p.decision, p.include, p.precedence])).toEqual([
      ["non_identity", [{ device_posture: { integration_uid: POSTURE } }], 1],
      ["non_identity", [{ service_token: { token_id: TOKEN_ID } }], 2],
    ]);
    const open = f.apps.find((a) => a.name === `${LOCK}${PATH}`)!;
    expect(open.destinations!.map((d) => d.uri)).toEqual([HOST + PATH, UNDER + PATH]);
    expect(open.policies).toMatchObject([{ decision: "bypass", include: [{ everyone: {} }] }]);
    expect(await plan({ head: [PLUGIN], base: [PLUGIN] })).toMatchObject({ ops: [], diagnostics: [] });
  });

  it("a public path that leaves the file is closed again, and nothing else changes", async () => {
    await apply({ head: [PLUGIN], base: [] });
    const without = worker({ ...SITE, staging: { tokens: [TOKEN_NAME], public_paths: [] } });
    expect(parts(await plan({ head: [without], base: [PLUGIN] }))).toEqual([`delete access-app ${HOST}${PATH}`]);
  });

  it("goes with the old hostnames never: no op, and only the WARP list is read, for entries of the tool's left in it", async () => {
    const old = worker({ hostnames: ["www.example.com"] });
    const p = await plan({ head: [old], base: [old] }, "drift");
    expect(parts(p)).toEqual([]);
    expect(f.calls.map((c) => c.path).filter((x) => x.includes("/devices/")).map((x) => x.split("/devices/")[1])).toEqual(["policy/include"]);
    expect(problems(p)).toEqual([]);
    // That it can't be read is no news to a repo without staging.
    f.failWhen((c) => c.path.includes("/devices/"));
    expect(problems(await plan({ head: [old], base: [old] }, "drift"))).toEqual([]);
  });

  it("is only shown, not applied, for a frozen Worker", async () => {
    const frozen = { ...SITE, frozen: true };
    const { desired, p } = provider({ head: [frozen], base: [frozen] }, "apply");
    const names = frozenWorkerNames({ workers: desired.baseWorkers! } as never, undefined);
    const shown = freezeOps(p.diff(desired, await p.observe(desired)), new Set(), names);
    expect(parts(shown)).toEqual(ALL.map((x) => x.replace("create", "report")));
  });

  it("waits for a live Worker that doesn't exist yet", async () => {
    f.workers = [];
    const p = await plan({ head: [SITE], base: [] });
    expect(p.ops).toEqual([]);
    expect(problems(p)).toEqual(["error worker-not-found"]);
  });
});

describe("the staging Worker", () => {
  it("is a placeholder the deploy runner recognises: no bindings, no message, no schedule", async () => {
    await apply({ head: [SITE], base: [] });
    const made = f.workers.find((w) => w.name === STAGING)!;
    expect(made).toMatchObject({ devOn: false, previewsOn: false });
    expect(Object.keys(made.version).sort()).toEqual(["compatibility_date", "main_module", "modules"]);
    expect(made.version).not.toHaveProperty("bindings");
    expect(made.version).not.toHaveProperty("env");
    expect(made.version).not.toHaveProperty("annotations");
    expect(f.calls.filter((c) => c.path.includes("schedule"))).toEqual([]);
    expect(f.calls.find((c) => c.path.endsWith("/workers/workers") && c.method === "POST")!.body).toEqual({ name: STAGING, subdomain: { enabled: false, previews_enabled: false } });
  });

  it("answers 404 with a plain sentence", async () => {
    const [module] = PLACEHOLDER_VERSION.modules;
    const { default: placeholder } = await import(/* @vite-ignore */ `data:text/javascript;base64,${module!.content_base64}`);
    const r: Response = placeholder.fetch();
    expect(r.status).toBe(404);
    expect(await r.text()).toBe(PLACEHOLDER_TEXT);
  });

  it("is never written once it exists", async () => {
    f.addWorker(STAGING, { version: "someone's code" });
    const result = await apply({ head: [SITE], base: [] });
    expect(result.failed).toEqual([]);
    expect(writes().filter((w) => w.includes("workers/workers"))).toEqual([]);
    expect(f.workers.find((w) => w.name === STAGING)!.version).toBe("someone's code");
    expect(attached()).toMatchObject({ service: STAGING });
  });

  it("is not replaced when it was made between the plan and the apply, and the address waits", async () => {
    const result = await apply({ head: [SITE], base: [] }, () => f.addWorker(STAGING, { version: "someone's code" }));
    expect(result.failed.map((x) => x.op.kind)).toEqual(["worker"]);
    expect(f.workers.find((w) => w.name === STAGING)!.version).toBe("someone's code");
    expect(attached()).toBeUndefined();
  });

  it("is not uploaded to when Cloudflare answers the create with a Worker that has code", async () => {
    const existing = { id: "worker-existing", name: STAGING, deployed_on: "2026-12-01T00:00:00Z" };
    f.failWhen((c) => (c.method === "POST" && c.path.endsWith("/workers/workers") ? { status: 200, body: { success: true, result: existing } } : false));
    const result = await apply({ head: [SITE], base: [] });
    expect(result.failed.map((x) => x.error)).toEqual([expect.stringContaining("not replaced")]);
    expect(writes().filter((w) => w.endsWith("/versions"))).toEqual([]);
    expect(attached()).toBeUndefined();
  });

  it("gets its placeholder in the next run when the upload failed, unless it was deployed since", async () => {
    let failing = true;
    f.failWhen((c) => failing && c.path.endsWith("/versions"));
    const first = await apply({ head: [SITE], base: [] });
    expect(first.failed.map((x) => x.op.kind)).toEqual(["worker"]);
    expect([lock(), attached()]).toEqual([undefined, undefined]);
    failing = false;
    expect(parts(await plan({ head: [SITE], base: [SITE] }))[0]).toBe(`update worker ${STAGING}`);
    const made = f.workers.find((w) => w.name === STAGING)!;
    const raced = await apply({ head: [SITE], base: [SITE] }, () => (made.version = "someone's code"));
    expect(raced.failed.map((x) => x.error)).toEqual([expect.stringContaining("deployed since the plan")]);
    expect(made.version).toBe("someone's code");
    made.version = null;
    expect((await apply({ head: [SITE], base: [SITE] })).failed).toEqual([]);
    expect(made.version).toEqual(PLACEHOLDER_VERSION);
    expect(attached()).toBeTruthy();
  });
});

describe("the lock comes first", () => {
  it.each([
    ["the Worker", (c: { method: string; path: string }) => c.method === "POST" && c.path.endsWith("/workers/workers")],
    ["the lock", (c: { method: string; path: string; body?: any }) => c.method === "POST" && c.body?.name === LOCK],
    ["a public path", (c: { method: string; path: string; body?: any }) => c.method === "POST" && c.body?.name === `${LOCK}${PATH}`],
    ["WARP", (c: { method: string; path: string }) => c.method === "PUT" && c.path.endsWith("/include")],
  ])("%s failing stops the address, and the live site goes ahead", async (_, fails) => {
    f.failWhen((c) => fails(c));
    const result = await apply({ head: [PLUGIN], base: [] });
    expect(result.failed).toHaveLength(1);
    expect(attached()).toBeUndefined();
    expect(result.skipped.map((s) => `${s.op.kind} ${s.op.key}`)).toContain(`worker-domain ${HOST}`);
    expect(attached("www.example.com")).toMatchObject({ service: "site-web" });
  });

  it("a lock that failed opens no public path", async () => {
    f.failWhen((c) => c.method === "POST" && c.body?.name === LOCK);
    await apply({ head: [PLUGIN], base: [] });
    expect(f.apps.filter((a) => a.name!.startsWith(OURS))).toEqual([]);
  });

  it.each([["none", []], ["two", [{ id: "a", type: "gateway" }, { id: "b", type: "gateway" }]]])("%s gateway posture checks is an error for a new site and a warning after, and touches nothing of staging", async (_, posture) => {
    f.posture = [...posture, { id: "os", type: "os_version" }];
    const p = await plan({ head: [SITE], base: [] });
    expect(problems(p)).toEqual(["error staging-no-posture"]);
    expect(parts(p)).toEqual([]);
    expect(p.ops.map((o) => o.key)).toContain("www.example.com");
    expect(problems(await plan({ head: [SITE], base: [SITE] }))).toEqual(["warning staging-no-posture"]);
    expect(problems(await plan({ head: [SITE], base: [worker({ hostnames: ["www.example.com"] })] }))).toEqual(["error staging-no-posture"]);
  });
});

describe("the lock is repaired when it was edited", () => {
  beforeEach(async () => {
    await apply({ head: [PLUGIN], base: [] });
  });

  it.each<[string, (a: any) => void]>([
    ["an Allow policy, which would bring the login page back", (a) => a.policies.push({ id: "x", name: "me", decision: "allow", include: [{ email: { email: "a@example.com" } }], precedence: 3 })],
    ["the redirect switched on", (a) => (a.service_auth_401_redirect = false)],
    ["the names under it left out", (a) => (a.destinations = [{ type: "public", uri: HOST }])],
    ["another posture check", (a) => (a.policies[0].include = [{ device_posture: { integration_uid: "other" } }])],
    ["the token's policy gone", (a) => a.policies.pop()],
    ["shown in the launcher", (a) => (a.app_launcher_visible = true)],
    ["another name of the tool's", (a) => (a.name = `${LOCK}.old`)],
  ])("%s", async (_, edit) => {
    const before = structuredClone(lock()!);
    edit(lock()!);
    expect(parts(await plan({ head: [PLUGIN], base: [PLUGIN] }))).toEqual([`update access-app ${HOST}`]);
    expect((await apply({ head: [PLUGIN], base: [PLUGIN] })).failed).toEqual([]);
    expect(lock()!.id).toBe(before.id);
    expect(lock()).toMatchObject({ destinations: before.destinations, service_auth_401_redirect: true, app_launcher_visible: false });
    expect(lock()!.policies!.map((p) => p.decision)).toEqual(["non_identity", "non_identity"]);
    expect((await plan({ head: [PLUGIN], base: [PLUGIN] })).ops).toEqual([]);
  });

  it("a deleted one is made again", async () => {
    f.apps = f.apps.filter((a) => a.name !== LOCK);
    expect(parts(await plan({ head: [PLUGIN], base: [PLUGIN] }))).toEqual([`create access-app ${HOST}`]);
  });

  it("a second one goes once the first is right", async () => {
    f.apps.push({ ...structuredClone(lock()!), id: "second" });
    const p = await plan({ head: [PLUGIN], base: [PLUGIN] });
    expect(parts(p)).toEqual([`delete access-app ${HOST} (duplicate second)`]);
    expect((await apply({ head: [PLUGIN], base: [PLUGIN] })).failed).toEqual([]);
    expect(f.apps.filter((a) => a.name === LOCK)).toHaveLength(1);
  });
});

describe("an address waits for every other app that could answer for it", () => {
  const open = [{ id: "p", name: "open", decision: "bypass" as const, include: [{ everyone: {} }], precedence: 1 }];
  /** Everything but the address, which failed. */
  const almost = async (file: WorkerFile) => {
    let failing = true;
    f.failWhen((c) => failing && c.method === "PUT" && c.path.endsWith("/workers/domains") && c.body.hostname === HOST);
    await apply({ head: [file], base: [] });
    failing = false;
    expect(attached()).toBeUndefined();
  };

  it("a public path that left the file closes first, and when that fails the address stays down", async () => {
    await almost(PLUGIN);
    let failing = true;
    f.failWhen((c) => failing && c.method === "DELETE" && c.path.includes("/access/apps/"));
    const result = await apply({ head: [SITE], base: [PLUGIN] });
    expect(result.failed.map((x) => x.op.key)).toEqual([HOST + PATH]);
    expect(attached()).toBeUndefined();
    failing = false;
    expect((await apply({ head: [SITE], base: [SITE] })).failed).toEqual([]);
    expect(attached()).toBeTruthy();
    expect(f.apps.some((a) => a.name === LOCK + PATH)).toBe(false);
  });

  it("two edited locks: one is repaired, the other goes, and only then the address goes up", async () => {
    await almost(SITE);
    lock()!.policies = structuredClone(open);
    f.apps.push({ ...structuredClone(lock()!), id: "second" });
    expect((await apply({ head: [SITE], base: [SITE] })).failed).toEqual([]);
    const order = f.writes().map((c) => `${c.method} ${c.path.split("/").slice(-2).join("/")}`);
    expect(order.indexOf("DELETE apps/second")).toBeLessThan(order.lastIndexOf("PUT workers/domains"));
    expect(f.apps.filter((a) => a.name === LOCK)).toHaveLength(1);
    expect(attached()).toBeTruthy();
  });

  it("one of the tool's apps for another place, edited to cover it, holds the address with a warning", async () => {
    await almost(SITE);
    f.apps.push({ id: "stray", name: "infra-sync: staging staging.other.example.net", type: "self_hosted", destinations: [{ type: "public", uri: `${HOST}/a` }], policies: open });
    const p = await plan({ head: [SITE], base: [SITE] });
    expect(parts(p)).toEqual([]);
    expect(problems(p)).toContain("warning hostname-taken");
    // Also once the address is up: someone has to look.
    f.apps.pop();
    await apply({ head: [SITE], base: [SITE] });
    f.apps.push({ id: "stray", name: "infra-sync: staging staging.other.example.net", type: "self_hosted", destinations: [{ type: "public", uri: `${HOST}/a` }], policies: open });
    expect((await plan({ head: [SITE], base: [SITE] })).diagnostics.map((d) => d.message).join()).toContain("may be open to the wrong people");
  });

  it("another site's edited lock is repaired first in the same run", async () => {
    f.addWorker("toys", { devOn: false });
    const TOYS = worker({ name: "toys", hostname: "toys.example.net" });
    await apply({ head: [TOYS], base: [] });
    f.apps.find((a) => a.name === "infra-sync: staging staging.toys.example.net")!.destinations!.push({ type: "public", uri: HOST });
    const result = await apply({ head: [TOYS, SITE], base: [TOYS] });
    expect(result.failed).toEqual([]);
    expect(attached()).toBeTruthy();
    expect((await plan({ head: [TOYS, SITE], base: [TOYS, SITE] })).ops).toEqual([]);
  });

  it.each<[string, () => void]>([
    ["deleted", () => (f.apps = f.apps.filter((a) => a.name !== LOCK))],
    ["opened", () => (lock()!.policies = structuredClone(open))],
    ["joined by another app on it", () => f.apps.push({ id: "hand", name: "by hand", type: "self_hosted", domain: `${HOST}/x`, policies: open })],
  ])("the lock is read again right before: one %s since the plan stops it", async (_, change) => {
    await almost(SITE);
    const result = await apply({ head: [SITE], base: [SITE] }, change);
    expect(result.failed.map((x) => x.error)).toEqual([expect.stringContaining("not attached")]);
    expect(attached()).toBeUndefined();
  });
});

describe("a lock that is wrong but can't be repaired", () => {
  const spoil = () => (lock()!.policies = [{ id: "p", name: "open", decision: "bypass", include: [{ everyone: {} }], precedence: 1 }]);
  beforeEach(async () => {
    await apply({ head: [SITE], base: [] });
  });

  it("is a warning while the live Worker is held", async () => {
    f.apps.push({ id: "hand", name: "by hand", type: "self_hosted", domain: "www.example.com/x", policies: [] });
    expect(problems(await plan({ head: [SITE], base: [SITE] }))).not.toContain("warning staging-lock-wrong");
    spoil();
    const p = await plan({ head: [SITE], base: [SITE] });
    expect(parts(p)).toEqual([]);
    expect(problems(p)).toContain("warning staging-lock-wrong");
  });

  it("is a warning while staging itself is held", async () => {
    f.posture = [];
    expect(problems(await plan({ head: [SITE], base: [SITE] }))).toEqual(["warning staging-no-posture"]);
    spoil();
    expect(problems(await plan({ head: [SITE], base: [SITE] })).sort()).toEqual(["warning staging-lock-wrong", "warning staging-no-posture"]);
  });
});

describe("the posture checks or the WARP list can't be read", () => {
  it.each([["/devices/posture"], ["/devices/policy/include"]])("%s refused: only staging is held, an error in the pull request's check alone", async (path) => {
    f.failWhen((c) => (c.path.endsWith(path) ? { status: 403 } : false));
    const p = await plan({ head: [SITE], base: [] });
    expect(problems(p)).toEqual(["error staging-unread"]);
    expect(parts(p)).toEqual([]);
    expect(p.ops.map((o) => o.key)).toContain("www.example.com");
    // Merged all the same: the apply does everything else.
    expect(problems(await plan({ head: [SITE], base: [] }, "apply"))).toEqual(["warning staging-unread"]);
    expect((await apply({ head: [SITE], base: [] })).failed).toEqual([]);
    expect(attached("www.example.com")).toBeTruthy();
    expect(problems(await plan({ head: [SITE], base: [SITE] }))).toEqual(["warning staging-unread"]);
  });

  it("a revert still detaches the address, and keeps the lock until the list can be read", async () => {
    await apply({ head: [SITE], base: [] });
    let refused = true;
    f.failWhen((c) => (refused && c.path.includes("/devices/") ? { status: 403 } : false));
    const old = worker({ hostnames: ["www.example.com", "example.com"] });
    const result = await apply({ head: [old], base: [SITE] });
    expect(result.failed).toEqual([]);
    expect(attached()).toBeUndefined();
    expect(lock()).toBeTruthy();
    refused = false;
    expect((await apply({ head: [old], base: [old] })).failed).toEqual([]);
    expect(lock()).toBeUndefined();
    expect(f.include.some((e) => e.description === OURS)).toBe(false);
  });

  it("a list that comes in pages is not taken for the whole one", async () => {
    for (const info of [{ total_count: 40 }, { total_pages: 2 }, { per_page: 2 }]) {
      f.failWhen((c) => (c.method === "GET" && c.path.endsWith("/include") ? { status: 200, body: { success: true, result: f.include.slice(0, 2), result_info: info } } : false));
      expect(problems(await plan({ head: [SITE], base: [SITE] })), JSON.stringify(info)).toEqual(["warning staging-unread"]);
      f = Object.assign(new FakeWorkers(), { workers: f.workers });
    }
  });
});

describe("the WARP include list", () => {
  const hand = (host: string, description?: string) => ({ host, ...(description === undefined ? {} : { description }) });

  it("gets the two names at its end, and every entry made by hand stays in its place", async () => {
    const before = structuredClone(f.include);
    await apply({ head: [SITE], base: [] });
    expect(f.include).toEqual([...before, { host: HOST, description: OURS }, { host: UNDER, description: OURS }]);
  });

  it("keeps an entry added by hand after the plan, in its place: the list is read again right before the write", async () => {
    const added = { address: "192.0.2.0/24", description: "added a second ago", extra: true };
    const [first, second] = structuredClone(f.include);
    await apply({ head: [SITE], base: [] }, () => f.include.splice(1, 0, added));
    expect(f.include.slice(0, 3)).toEqual([first, added, second]);
    expect(f.include).toHaveLength(5);
    // The last read before the write is of the list, with nothing in between.
    const at = f.calls.findIndex((c) => c.method === "PUT" && c.path.endsWith("/include"));
    expect([f.calls[at - 1]!.method, f.calls[at - 1]!.path]).toEqual(["GET", f.calls[at]!.path]);
    expect(f.calls[at + 1]).toMatchObject({ method: "GET", path: f.calls[at]!.path });
  });

  it("takes an entry for the same host as enough, whoever wrote it, and never removes that one", async () => {
    f.include.push(hand(HOST, "by hand"));
    await apply({ head: [SITE], base: [] });
    expect(f.include.filter((e) => e.host === HOST)).toEqual([hand(HOST, "by hand")]);
    expect(f.include.filter((e) => e.host === UNDER)).toEqual([hand(UNDER, OURS)]);
    f.workers = f.workers.filter((w) => w.name !== "site-web");
    await apply({ head: [], base: [SITE] });
    expect(f.include).toContainEqual(hand(HOST, "by hand"));
    expect(f.include.filter((e) => e.description === OURS)).toEqual([]);
  });

  it("makes no write when both names are there by the time it applies", async () => {
    await apply({ head: [SITE], base: [] }, () => f.include.push(hand(HOST), hand(UNDER)));
    expect(writes().filter((w) => w.includes("include"))).toEqual([]);
    expect(attached()).toBeTruthy();
  });

  it.each<[string, (f: FakeWorkers) => void]>([
    ["what it wrote is not what it reads back", (x) => { const list = structuredClone(x.include); x.failWhen((c) => { if (c.method === "PUT" && c.path.endsWith("/include")) return { status: 200, body: { success: true, result: list } }; return false; }); }],
    ["the list reads as empty, which would wipe it", (x) => { x.include = []; }],
  ])("fails, and stops the address, when %s", async (_, arrange) => {
    const result = await apply({ head: [SITE], base: [] }, () => arrange(f));
    expect(result.failed.map((x) => x.op.kind)).toEqual(["warp-include"]);
    expect(f.include.filter((e) => e.description === OURS)).toEqual([]);
    expect(attached()).toBeUndefined();
  });

  it("puts back an entry of its own that someone removed", async () => {
    await apply({ head: [SITE], base: [] });
    f.include = f.include.filter((e) => e.host !== UNDER);
    const p = await plan({ head: [SITE], base: [SITE] });
    expect(parts(p)).toEqual([`create warp-include ${HOST}`]);
    expect(p.ops[0]!.after).toEqual([{ host: UNDER, description: OURS }]);
  });
});

describe("a staging address something else has", () => {
  const cases: Array<[string, () => void, string]> = [
    ["a hand-made app on it", () => f.apps.push({ id: "hand", name: "by hand", type: "self_hosted", domain: HOST, policies: [] }), "hostname-taken"],
    ["two hand-made apps, one on a path", () => f.apps.push({ id: "h1", name: "one", type: "self_hosted", domain: HOST, policies: [] }, { id: "h2", name: "two", type: "self_hosted", domain: `${HOST}/.well-known/x`, policies: [] }), "hostname-taken"],
    ["a hand-made app under it", () => f.apps.push({ id: "hand", name: "by hand", type: "self_hosted", destinations: [{ type: "public", uri: `pr-1.${HOST}` }], policies: [] }), "hostname-taken"],
    ["a DNS record", () => f.addDns({ id: "r", zone_id: Z_COM, name: HOST, type: "A", content: "192.0.2.1" }), "hostname-taken"],
    ["another Worker", () => { f.addWorker("other"); f.attach("other", HOST); }, "worker-hostname-elsewhere"],
    ["a custom domain of another Worker under it", () => { f.addWorker("other"); f.attach("other", `api.${HOST}`); }, "hostname-taken"],
    ["a record under it", () => f.addDns({ id: "r", zone_id: Z_COM, name: `shop.${HOST}`, type: "CNAME", content: "x.example.net", proxied: false }), "hostname-taken"],
    ["a wildcard record made by hand under it", () => f.addDns({ id: "r", zone_id: Z_COM, name: UNDER, type: "A", content: "198.51.100.1", proxied: true }), "hostname-taken"],
    ["a hand-made app on a path of a wider wildcard", () => f.apps.push({ id: "hand", name: "by hand", type: "self_hosted", domain: "*ging.example.com/x", policies: [] }), "hostname-taken"],
    ["a route of one name under it", () => { f.addWorker("other", { routes: [`api.${HOST}/*`] }); }, "worker-hostname-route"],
    ["a route on the names under it", () => { f.addWorker("other", { routes: [`*.${HOST}/*`] }); }, "worker-hostname-route"],
  ];
  it.each(cases)("%s: a warning that holds only the staging part, also on the pull request that brings it", async (_, arrange, code) => {
    arrange();
    const before = structuredClone(f.apps);
    for (const base of [[], [worker({ hostnames: ["www.example.com"] })], [SITE]]) {
      const p = await plan({ head: [SITE], base });
      expect(problems(p)).toEqual([`warning ${code}`]);
      expect(parts(p)).toEqual([]);
      expect(p.ops.filter((o) => o.kind === "worker-domain").map((o) => o.key)).toEqual(["www.example.com", "example.com"]);
    }
    await apply({ head: [SITE], base: [] });
    expect(attached("www.example.com")).toMatchObject({ service: "site-web" });
    for (const a of before) expect(f.apps).toContainEqual(a);
  });

  it("a live address that still serves previews must have them switched off first, and holds it all", async () => {
    f.attach("site-web", "www.example.com", { previews_enabled: true });
    const p = await plan({ head: [SITE], base: [worker({ hostnames: ["www.example.com"], previews: ["www.example.com"] })] });
    expect(p.diagnostics).toMatchObject([{ level: "error", code: "worker-preview-domain", message: expect.stringContaining("turn Preview off") }]);
    expect(p.diagnostics[0]!.message).not.toContain("under previews");
    expect(p.ops).toEqual([]);
  });

  it("names what is in use under it", async () => {
    f.addWorker("other");
    f.attach("other", `api.${HOST}`);
    f.addDns({ id: "r", zone_id: Z_COM, name: `shop.${HOST}`, type: "A", content: "198.51.100.1" });
    const [d] = (await plan({ head: [SITE], base: [] })).diagnostics;
    expect(d!.message).toContain(`api.${HOST} is a custom domain of Worker other`);
    expect(d!.message).toContain(`A shop.${HOST} -> 198.51.100.1`);
  });

  it("doesn't count Cloudflare's own records of the staging domain, its wildcard included", async () => {
    await apply({ head: [SITE], base: [] });
    expect(f.allDns().map((r) => r.name)).toContain(UNDER);
    expect(await plan({ head: [SITE], base: [SITE] })).toMatchObject({ ops: [], diagnostics: [] });
  });

  it("still attaches, moves and detaches the live names of such a site", async () => {
    f.apps.push({ id: "hand", name: "by hand", type: "self_hosted", domain: HOST, policies: [] });
    f.attach("site-web", "www.example.com");
    f.attach("site-web", "config.example.net");
    const p = await plan({ head: [worker({ hostname: "www.example.com", proxies: ["new.example.net"] })], base: [worker({ hostname: "www.example.com", proxies: ["config.example.net"] })] });
    expect(problems(p)).toEqual(["warning hostname-taken"]);
    expect(p.ops.filter((o) => o.kind === "worker-domain").map((o) => `${o.action} ${o.key}`)).toEqual(["create example.com", "create new.example.net", "delete config.example.net"]);
  });

  it("a wide hand-made app over the whole domain is no conflict: the lock is more specific", async () => {
    f.apps.push({ id: "hand", name: "by hand", type: "self_hosted", domain: "*.example.com", policies: [] });
    const p = await plan({ head: [worker({ hostname: "example.com" })], base: [] });
    expect(problems(p)).toEqual([]);
    expect(parts(p)).toEqual(ALL);
  });

  it("turns previews on for an address its Worker has already", async () => {
    f.addWorker(STAGING);
    const d = f.attach(STAGING, HOST);
    const p = await plan({ head: [SITE], base: [] });
    expect(p.ops.find((o) => o.key === HOST && o.kind === "worker-domain")).toMatchObject({ action: "update", ids: { id: d.id }, after: { service: STAGING, previews_enabled: true } });
  });
});

describe("taking staging down", () => {
  beforeEach(async () => {
    await apply({ head: [PLUGIN], base: [] });
    f.workers = f.workers.filter((w) => w.name !== "site-web"); // a person deletes the live Worker first
    f.domains = f.domains.filter((d) => d.service !== "site-web");
  });

  it("detaches the address, then the WARP entries, then the lock; the Worker is reported, not deleted", async () => {
    const p = await plan({ head: [], base: [PLUGIN] });
    expect(parts(p)).toEqual([`delete worker-domain ${HOST}`, `delete warp-include ${HOST}`, `delete access-app ${HOST}`, `delete access-app ${HOST}${PATH}`]);
    expect(p.diagnostics).toMatchObject([{ level: "warning", code: "worker-staging-left", message: expect.stringContaining(STAGING) }]);
    const result = await apply({ head: [], base: [PLUGIN] });
    expect(result.failed).toEqual([]);
    expect(attached()).toBeUndefined();
    expect(f.apps.filter((a) => a.name!.startsWith(OURS))).toEqual([]);
    expect(f.include.some((e) => e.description === OURS)).toBe(false);
    expect(f.workers.map((w) => w.name)).toEqual([STAGING]);
  });

  it.each([
    ["the detach", (c: any) => c.method === "DELETE" && c.path.includes("/workers/domains/")],
    ["WARP", (c: any) => c.method === "PUT" && c.path.endsWith("/include")],
  ])("%s failing keeps the lock", async (_, fails) => {
    f.failWhen((c) => fails(c));
    const result = await apply({ head: [], base: [PLUGIN] });
    expect(result.failed).toHaveLength(1);
    expect(lock()).toBeTruthy();
  });

  it("finishes in a later run what WARP's failure left, without a base that knows of it", async () => {
    let failing = true;
    f.failWhen((c) => failing && c.method === "PUT" && c.path.endsWith("/include"));
    await apply({ head: [], base: [PLUGIN] });
    failing = false;
    const other = worker({ name: "third" });
    f.addWorker("third");
    expect(parts(await plan({ head: [other], base: [other] }))).toEqual([`delete warp-include ${HOST}`, `delete access-app ${HOST}`, `delete access-app ${HOST}${PATH}`]);
  });

  it("keeps the lock while the address is still attached and no base says to detach it", async () => {
    const other = worker({ name: "third" });
    f.addWorker("third");
    const p = await plan({ head: [other], base: [other] });
    expect(parts(p)).toEqual([]);
    expect(problems(p)).toEqual(["warning worker-login-kept", "warning worker-login-kept"]);
  });

  it.each<[string, () => void]>([
    ["a record on it", () => (f.dns[Z_COM] = [{ id: "r", name: HOST, type: "A", content: "192.0.2.1", proxied: true }])],
    ["a record under it", () => (f.dns[Z_COM] = [{ id: "r", name: `shop.${HOST}`, type: "A", content: "192.0.2.1", proxied: true }])],
    ["another Worker's domain under it", () => { f.addWorker("other"); f.attach("other", `pr-9.${HOST}`); }],
    ["a route under it", () => f.addWorker("other", { routes: [`pr-9.${HOST}/*`] })],
  ])("keeps the lock, and the WARP entries it needs, when %s answers", async (_, arrange) => {
    f.domains = [];
    f.dns[Z_COM] = [];
    arrange();
    const p = await plan({ head: [], base: [PLUGIN] });
    expect(parts(p)).toEqual([]);
    expect(problems(p).filter((x) => x === "warning worker-login-kept")).toHaveLength(2);
  });

  it("never empties the WARP list: that is reported, and the rest goes on", async () => {
    f.include = f.include.filter((e) => e.description === OURS);
    const p = await plan({ head: [], base: [PLUGIN] });
    expect(parts(p)).toContain(`report warp-include ${HOST}`);
    expect(problems(p)).toContain("warning staging-warp-last");
    const result = await apply({ head: [], base: [PLUGIN] });
    expect(result.failed).toEqual([]);
    expect(f.include).toHaveLength(2);
    expect([attached(), lock()]).toEqual([undefined, undefined]);
  });

  it("refuses at the last moment to write an empty list", async () => {
    const result = await apply({ head: [], base: [PLUGIN] }, () => (f.include = f.include.filter((e) => e.description === OURS)));
    expect(result.failed.map((x) => x.error)).toEqual([expect.stringContaining("empty")]);
    expect(f.include).toHaveLength(2);
  });

  it("clears entries of its own that were left when no file has staging and no lock is left", async () => {
    f.domains = [];
    f.apps = [];
    const old = worker({ name: "third", hostnames: [] });
    f.addWorker("third");
    expect(parts(await plan({ head: [old], base: [old] }))).toEqual([`delete warp-include ${HOST}`]);
  });

  it("only shows it when the removed file was frozen: every part stays", async () => {
    f.domains = [];
    f.dns[Z_COM] = [];
    const frozen = { ...PLUGIN, frozen: true };
    const { desired, p } = provider({ head: [], base: [frozen] }, "apply");
    const names = frozenWorkerNames({ workers: [] } as never, { workers: desired.baseWorkers! } as never);
    const shown = freezeOps(p.diff(desired, await p.observe(desired)), new Set(), names);
    expect(parts(shown).filter((x) => !x.startsWith("report"))).toEqual([]);
    expect(parts(shown)).toContain(`report access-app ${HOST}`);
  });

  it("does nothing while the live Worker exists: that is the error removed-worker-exists", async () => {
    f.addWorker("site-web");
    const p = await plan({ head: [], base: [PLUGIN] });
    expect(p.ops).toEqual([]);
    expect(problems(p)).toContain("error removed-worker-exists");
  });
});

describe("the delete guard, at its default of 5", () => {
  const NAMES = ["one", "two"] as const;
  /** Each site with an address (www and bare), staff on /ops of both, staging with a token and a public path. */
  const file = (name: string): WorkerFile => worker({ ...PLUGIN, name, hostname: name === "one" ? "www.example.com" : "www.example.net", access: [{ pattern: "*", rules: [{ path: "/", who: ["everyone"] }, { path: "/ops", who: ["staff"] }] }] });
  const guarded = async (head: WorkerFile[], base: WorkerFile[]) => {
    const account = structuredClone(ACCOUNT);
    account.cloudflare.guards.max_worker_deletes = 5;
    const desired = desiredWith({ workers: head, base, account });
    const p = createWorkersProvider(ctxFor(f, "check", account));
    return p.diff(desired, await p.observe(desired));
  };
  beforeEach(async () => {
    f.workers = [];
    for (const name of NAMES) f.addWorker(name, { devOn: false });
    expect((await apply({ head: NAMES.map(file), base: [] })).failed).toEqual([]);
  });

  it("lets one whole site go: what comes with an address without being listed counts as one", async () => {
    f.workers = f.workers.filter((w) => w.name !== "one");
    const p = await guarded([file("two")], NAMES.map(file));
    expect(problems(p)).toEqual(["warning worker-staging-left"]);
    // Two addresses and staging's, WARP, three staging and path apps, two /ops logins, the workers.dev login.
    expect(p.ops.filter((o) => o.action === "delete").length).toBeGreaterThan(5);
  });

  it("still stops two sites at once, and says how many it counts", async () => {
    f.workers = f.workers.filter((w) => w.name.endsWith("-staging"));
    const p = await guarded([], NAMES.map(file));
    // Each: the address, its /ops login, the workers.dev login, and one for all that comes with it.
    expect(p.diagnostics.find((d) => d.level === "error")).toMatchObject({ code: "worker-delete-guard", message: expect.stringMatching(/\b8\b.*max_worker_deletes=5/) });
  });

  it("counts a site's duplicate locks with the site", async () => {
    const lockOne = f.apps.find((a) => a.name === LOCK)!;
    for (const id of ["d1", "d2", "d3"]) f.apps.push({ ...structuredClone(lockOne), id });
    const account = structuredClone(ACCOUNT);
    account.cloudflare.guards.max_worker_deletes = 1;
    const desired = desiredWith({ workers: NAMES.map(file), base: NAMES.map(file), account });
    const p = createWorkersProvider(ctxFor(f, "check", account));
    const made = p.diff(desired, await p.observe(desired));
    expect(made.ops.map((o) => o.action)).toEqual(["delete", "delete", "delete"]);
    expect(problems(made)).toEqual([]);
  });

  it("counts proxies one by one, as every name a file lists", async () => {
    const proxies = ["a", "b", "c", "d", "e", "g"].map((x) => `${x}.example.org`.replace("example.org", "example.net"));
    const many = worker({ ...file("one"), proxies });
    for (const h of proxies) f.attach("one", h);
    expect(problems(await guarded([file("one"), file("two")], [many, file("two")]))).toContain("error worker-delete-guard");
  });
});

describe("a site that changes", () => {
  it("gets the staging of its new domain, and gives up the old one", async () => {
    await apply({ head: [SITE], base: [] });
    const next = worker({ hostname: "www.example.net" });
    const p = await plan({ head: [next], base: [SITE] });
    const staging = p.ops.filter((o) => o.key.startsWith("staging.")).map((o) => `${o.action} ${o.kind} ${o.key}`);
    expect(staging).toEqual([
      "create access-app staging.example.net", "create warp-include staging.example.net", "create worker-domain staging.example.net",
      `delete worker-domain ${HOST}`, `delete warp-include ${HOST}`, `delete access-app ${HOST}`,
    ]);
    expect((await apply({ head: [next], base: [SITE] })).failed).toEqual([]);
    expect(attached()).toBeUndefined();
    expect(attached("staging.example.net")).toMatchObject({ service: STAGING });
  });

  it("moves its staging address with it to another Worker's file", async () => {
    await apply({ head: [SITE], base: [] });
    f.addWorker("renamed");
    const head = [worker(), worker({ name: "renamed", hostname: "www.example.com" })];
    const p = await plan({ head, base: [SITE] });
    expect(p.ops.find((o) => o.key === HOST)).toMatchObject({ action: "update", worker: "renamed", after: { service: "renamed-staging", override_existing_origin: true } });
    expect((await apply({ head, base: [SITE] })).failed).toEqual([]);
    expect(attached()).toMatchObject({ service: "renamed-staging", previews_enabled: true });
    expect(lock()).toBeTruthy();
  });
});

describe("drift", () => {
  it("takes the staging Worker as the site's own, and warns while the live one's own addresses are on", async () => {
    await apply({ head: [SITE], base: [] });
    expect(problems(await plan({ head: [SITE] }, "drift"))).toEqual([]);
    const live = f.workers.find((w) => w.name === "site-web")!;
    for (const on of [{ devOn: true }, { previewsOn: true }]) {
      Object.assign(live, { devOn: false, previewsOn: false }, on);
      expect((await plan({ head: [SITE] }, "drift")).diagnostics).toMatchObject([{ level: "warning", code: "worker-dev-on", message: expect.stringContaining("site-web") }]);
    }
    // Not before the staging Worker exists, and never for a file with the old hostnames.
    f.workers = f.workers.filter((w) => w.name !== STAGING);
    expect(problems(await plan({ head: [SITE] }, "drift"))).toEqual([]);
  });

  it("reports a Worker named like a staging one whose site has none", async () => {
    f.addWorker(STAGING, { devOn: false });
    expect(problems(await plan({ head: [worker({ hostnames: ["www.example.com"] })] }, "drift"))).toEqual(["warning worker-second-name-lost", "warning worker-no-file"]);
  });
});
