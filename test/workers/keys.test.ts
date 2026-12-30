// The keys of staging Workers: worker:<name> in a who-list. Everything here is fake.

import { beforeEach, describe, expect, it } from "vitest";
import type { WorkerFile } from "../../src/core/model.js";
import type { PlanOp, RunMode } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import { applyWorkers } from "../../src/workers/apply.js";
import { parseTokenName, tokenName, wantedKeys } from "../../src/workers/keys.js";
import { workerDriftNotes } from "../../src/workers/drift.js";
import { observeWorkers } from "../../src/workers/observe.js";
import { planWorkers } from "../../src/workers/plan.js";
import { settleKeys } from "../../src/workers/settle.js";
import { addsOnlyTokens, waitsForKeys } from "../../src/workers/waiting-logins.js";
import { CF_TOKEN } from "../cloudflare/fake.js";
import { type Call, ctxFor, desiredWith, FakeWorkers, worker, WORKERS_TOKEN } from "./fake.js";

const STAGING = "site-web-staging", WWW = "www.example.com", API = "api.example.net";
/** site-web, and api whose list names the staging Worker on one path only. */
const siteFile = worker({ hostname: WWW });
const api = (who: string[] = ["staff", `worker:${STAGING}`], hostnames = [API]): WorkerFile =>
  worker({ name: "api", hostnames, access: [{ pattern: "*", rules: [{ path: "/", who: ["staff"] }, { path: "/v1", who }] }] });

let f: FakeWorkers;
beforeEach(() => {
  f = new FakeWorkers();
  for (const name of ["site-web", "api"]) f.addWorker(name);
});

async function run(head: WorkerFile[], opts: { base?: WorkerFile[]; mode?: RunMode; now?: string; apply?: boolean } = {}) {
  const mode = opts.mode ?? "apply";
  const secrets = new Secrets({ CF_API_TOKEN: CF_TOKEN, CF_WORKERS_TOKEN: WORKERS_TOKEN });
  const ctx = { ...ctxFor(f, mode), secrets, ...(opts.now ? { now: () => new Date(opts.now!) } : {}) };
  const files = desiredWith({ workers: head, base: opts.base ?? head });
  const observed = await observeWorkers(ctx, files);
  const desired = settleKeys(files, observed, mode);
  const plan = planWorkers(desired, observed, mode);
  const keyOps = plan.ops.filter((o) => o.kind === "worker-key");
  const result = mode === "apply" && opts.apply !== false ? await applyWorkers(ctx, plan.ops.filter((o) => !o.pending)) : undefined;
  return { plan, waiting: plan.ops.filter((o) => waitsForKeys(o).length), keyOps, result, secrets, codes: plan.diagnostics.map((d) => d.code), text: JSON.stringify([plan, result]) };
}
/** Until nothing changes, as the engine does after a new key. */
const settle = async (head: WorkerFile[]) => {
  await run(head);
  await run(head);
  f.calls.length = 0;
};
const live = () => f.workers.find((w) => w.name === STAGING)!;
const secretOf = () => f.serviceTokens[0]!.secret;
const loginTokens = () => JSON.stringify(f.apps.find((a) => a.domain === `${API}/v1`)?.policies ?? []).match(/svc-\w+/g) ?? [];
const line = (o: PlanOp) => `${o.action} ${o.key}`;
const isKeyWrite = (c: Call) => /service_tokens|\/secrets|\/workers\/workers\/[^/]+$/.test(c.path) && c.method !== "GET";
/** Both places hold exactly this token's key for these hosts. */
const expectKey = (hosts: string[]) => {
  expect(f.serviceTokens).toHaveLength(1);
  const t = f.serviceTokens[0]!;
  const want = { STAGING_KEY_ID: t.client_id, STAGING_KEY_SECRET: t.secret, STAGING_KEY_HOSTS: JSON.stringify(hosts) };
  expect(live().secrets).toEqual(want);
  expect(live().previewEnv).toEqual(Object.fromEntries(Object.entries(want).map(([k, text]) => [k, { type: "secret_text", text }])));
  expect(parseTokenName(t.name)).toEqual({ worker: STAGING, hosts: expect.any(String) });
};

describe("a new key", () => {
  it("is made in the run that makes the staging Worker, and the login takes it only once it is complete", async () => {
    const first = await run([siteFile, api()]);
    expect(first.result!.failed).toEqual([]);
    expect(first.keyOps).toMatchObject([{ action: "create", key: STAGING, worker: "site-web", after: { hosts: [API] } }]);
    expect(first.result!.newKeys).toEqual([STAGING]);
    expectKey([API]);
    expect(loginTokens()).toEqual([]);
    const second = await run([siteFile, api()]);
    expect(second.plan.ops.map((o) => `${o.action} ${o.kind} ${o.key}`)).toEqual([`update access-app ${API}/v1`]);
    expect(loginTokens()).toEqual([f.serviceTokens[0]!.id]);
    expect((await run([siteFile, api()])).plan.ops).toEqual([]);
  });

  it("is written id, secret, hosts, each into the Worker and then for its Previews, and named complete last", async () => {
    await run([siteFile, api()]);
    const writes = f.calls.filter(isKeyWrite).map((c) => `${c.method} ${c.path.split("/").slice(-2).join("/")} ${c.token} ${c.body?.name ?? Object.keys(c.body?.previews_base_config?.env ?? {}).join()}`);
    const id = f.serviceTokens[0]!.id;
    expect(writes).toEqual([
      `POST access/service_tokens access ${tokenName(STAGING, "unfinished")}`,
      ...["ID", "SECRET", "HOSTS"].flatMap((n) => [`PUT ${STAGING}/secrets workers STAGING_KEY_${n}`, `PATCH workers/${STAGING} workers STAGING_KEY_${n}`]),
      `PUT service_tokens/${id} access ${tokenName(STAGING, [API])}`,
    ]);
    expect(f.calls.find((c) => c.method === "POST" && c.path.endsWith("/service_tokens"))!.body.duration).toBe("8760h");
  });

  it("leaves everything else in the Worker and its Preview settings alone", async () => {
    f.addWorker(STAGING, { secrets: { OTHER: "a" }, previewEnv: { THEIRS: { type: "plain_text", text: "b" } } });
    await settle([siteFile, api()]);
    await run([siteFile, api(["staff"])]);
    expect([live().secrets, live().previewEnv]).toEqual([{ OTHER: "a" }, { THEIRS: { type: "plain_text", text: "b" } }]);
  });

  it("never shows its secret: not in the plan, the result or a later run", async () => {
    const r = [await run([siteFile, api()]), await run([siteFile, api()]), await run([siteFile, api()], { mode: "drift" })];
    for (const x of r) expect(x.text).not.toContain(secretOf());
    expect(r[0]!.secrets.redact(`x ${secretOf()} y`)).toBe("x *** y");
  });

  // Every request that writes the key fails once, with an answer that repeats the request.
  it.each(Array.from({ length: 8 }, (_, i) => i).flatMap((at) => [[at, 400], [at, 500]]))("write %i answers %i: no token is left, no login has one, the error repeats nothing, and the next run finishes", async (at, status) => {
    f.addWorker(STAGING);
    const seen: string[] = [];
    let n = 0;
    f.failWhen((c) => {
      if (!isKeyWrite(c) || c.method === "DELETE" || n++ !== at) return undefined;
      seen.push(JSON.stringify(c.body));
      return { status, body: { success: false, errors: [{ code: 10001, message: `bad request ${JSON.stringify(c.body)}` }] } };
    });
    const r = await run([siteFile, api()]);
    expect(seen).toHaveLength(1);
    expect(r.result!.failed.map((x) => x.op.kind)).toEqual(["worker-key"]);
    expect(r.result!.failed[0]!.error).toMatch(new RegExp(`failed \\(HTTP ${status}, codes 10001\\); the new token was deleted`));
    expect(r.text).not.toContain("bad request");
    expect(r.text).not.toMatch(/secret-of/);
    expect([f.serviceTokens, live().secrets ?? {}, live().previewEnv ?? {}, loginTokens(), r.result!.newKeys]).toEqual([[], {}, {}, [], undefined]);
    await settle([siteFile, api()]);
    expectKey([API]);
    expect(loginTokens()).toEqual([f.serviceTokens[0]!.id]);
  });

  it("a token whose answer never came is found by its name and deleted", async () => {
    f.addWorker(STAGING);
    const answer = f.fetch;
    let once = true;
    f.fetch = async (input, init) => {
      const r = await answer(input, init);
      if (once && init?.method === "POST" && input.includes("service_tokens")) { once = false; throw new TypeError("connection lost"); }
      return r;
    };
    const r = await run([siteFile, api()]);
    expect(r.result!.failed[0]!.error).toContain("no clear answer");
    expect(f.serviceTokens).toEqual([]);
  });

  it("a crash after any write leaves a token the next run replaces", async () => {
    for (let at = 0; at < 8; at++) {
      f = new FakeWorkers();
      for (const name of ["site-web", "api", STAGING]) f.addWorker(name);
      const answer = f.fetch;
      let n = 0, dead = false;
      f.fetch = async (input, init) => {
        if (dead) throw new TypeError("the process is gone");
        const r = await answer(input, init);
        if (isKeyWrite(f.calls.at(-1)!) && n++ === at) { dead = true; throw new TypeError("the process is gone"); }
        return r;
      };
      await run([siteFile, api()]);
      const left = f.serviceTokens.map((t) => t.id);
      expect(left).toHaveLength(1);
      f.fetch = answer;
      const next = await run([siteFile, api()]);
      expect(next.result!.failed).toEqual([]);
      expectKey([API]);
      // Only the very last write had finished it.
      expect(f.serviceTokens[0]!.id === left[0]).toBe(at === 7);
    }
  });

  it("says so when the new token can't be deleted either", async () => {
    f.addWorker(STAGING);
    f.failWhen((c) => (c.path.endsWith("/secrets") && c.method === "PUT") || (c.path.includes("/service_tokens/") && c.method === "DELETE"));
    const r = await run([siteFile, api()]);
    expect(r.result!.failed[0]!.error).toContain(`could not be deleted (HTTP 500, codes 10000): no login has it and nobody holds its secret`);
    expect(loginTokens()).toEqual([]);
  });

  it("waits while the staging Worker can't be made, and the login is built without it", async () => {
    f.posture = [];
    const r = await run([siteFile, api()]);
    expect([r.keyOps, r.codes.filter((c) => c.startsWith("worker-key"))]).toEqual([[], ["worker-key-waits"]]);
    expect(f.apps.some((a) => a.domain === `${API}/v1`)).toBe(true);
  });

  it("a list with nobody else in it stays closed until then", async () => {
    await run([siteFile, api([`worker:${STAGING}`])]);
    expect(f.apps.find((a) => a.domain === `${API}/v1`)!.policies).toMatchObject([{ decision: "deny", include: [{ everyone: {} }] }]);
  });
});

describe("the plan names every login that waits for the key", () => {
  it("as an op that waits, beside what changes at once, and nothing once the key is there", async () => {
    const head = [siteFile, api(undefined, [API, "api2.example.net"])];
    const check = await run(head, { mode: "check" });
    expect(check.waiting.map((o) => [o.action, o.key, o.pending, waitsForKeys(o)])).toEqual([API, "api2.example.net"].map((h) => ["update", `${h}/v1`, true, [STAGING]]));
    expect(check.waiting[0]!.reason).toContain(`Worker ${STAGING} can get in`);
    await run(head);
    const next = await run(head, { apply: false });
    expect(next.waiting).toEqual([]);
    // What is applied then is what was announced: the token, and nothing else.
    const id = f.serviceTokens[0]!.id;
    expect(next.plan.ops.map((o) => addsOnlyTokens(o, [id]))).toEqual([true, true]);
    expect(next.plan.ops.map((o) => addsOnlyTokens(o, ["svc-other"]))).toEqual([false, false]);
    const more = structuredClone(next.plan.ops[0]!);
    (more.after as any).policies.push({ name: "x", decision: "allow", include: [{ everyone: {} }] });
    expect(addsOnlyTokens(more, [id])).toBe(false);
    const elsewhere = structuredClone(next.plan.ops[0]!);
    (elsewhere.after as any).options_preflight_bypass = true;
    (elsewhere.before as any).options_preflight_bypass = false;
    expect(addsOnlyTokens(elsewhere, [id])).toBe(false);
  });

  it("not while the site is frozen, since its key isn't made then", async () => {
    f.addWorker(STAGING);
    expect((await run([{ ...siteFile, frozen: true }, api()], { mode: "check" })).waiting).toEqual([]);
  });
});

describe("reading back after writing", () => {
  const lagging = (reads: number) => {
    const answer = f.fetch;
    let left = reads;
    f.fetch = async (input, init) => {
      const r = await answer(input, init);
      if ((init?.method ?? "GET") !== "GET" || !input.endsWith(`${STAGING}/secrets`) || !f.workers.find((w) => w.name === STAGING)?.secrets?.STAGING_KEY_HOSTS || left-- <= 0) return r;
      const body = await r.json() as { result: Array<{ name: string }> };
      return Response.json({ ...body, result: body.result.filter((x) => x.name !== "STAGING_KEY_HOSTS") });
    };
  };

  it("looks again for some seconds while a new name isn't listed yet", async () => {
    f.addWorker(STAGING);
    lagging(3);
    expect((await run([siteFile, api()])).result!.failed).toEqual([]);
    expectKey([API]);
  });

  it("gives the key up when it never is, and leaves no token", async () => {
    f.addWorker(STAGING);
    lagging(Infinity);
    const r = await run([siteFile, api()]);
    expect(r.result!.failed[0]!.error).toContain("STAGING_KEY_HOSTS can't be found after writing; the new token was deleted");
    expect(f.serviceTokens).toEqual([]);
  });

  it.each([[503, 5], [403, 1]])("a %i is looked at %i times", async (status, times) => {
    f.addWorker(STAGING);
    let n = 0;
    f.failWhen((c) => (c.method === "GET" && c.path.endsWith(`${STAGING}/secrets`) && live().previewEnv?.STAGING_KEY_HOSTS && f.serviceTokens.length && ++n ? { status } : undefined));
    expect((await run([siteFile, api()])).result!.failed).toHaveLength(1);
    expect(n).toBe(times);
  });
});

describe("a broken key whose token a login still names", () => {
  // The login can't change now: its update fails, as for a login that is frozen or held.
  it("gets a new one first; the old token stays until the login has moved, then it goes", async () => {
    await settle([siteFile, api()]);
    const old = f.serviceTokens[0]!.id;
    delete live().previewEnv!.STAGING_KEY_SECRET;
    let stuck = true;
    f.failWhen((c) => stuck && c.method === "PUT" && c.path.includes("/access/apps/"));
    const r = await run([siteFile, api()]);
    expect(r.result!.failed.map((x) => x.op.kind)).toEqual(["access-app"]);
    expect(f.calls.some((c) => c.method === "DELETE" && c.path.endsWith(old))).toBe(false);
    expect(loginTokens()).toEqual([old]);
    expect(f.serviceTokens.map((t) => t.name).sort()).toEqual([tokenName(STAGING, [API]), tokenName(STAGING, "replaced")]);
    const fresh = f.serviceTokens.find((t) => t.id !== old)!;
    expect(live().secrets!.STAGING_KEY_SECRET).toBe(fresh.secret);

    // Still stuck: the old one is shown, not taken.
    expect((await run([siteFile, api()])).keyOps.map(line)).toEqual([`report ${STAGING} (old token ${old})`]);
    expect(f.serviceTokens).toHaveLength(2);
    stuck = false;
    await run([siteFile, api()]);
    expect(loginTokens()).toEqual([fresh.id]);
    expect((await run([siteFile, api()])).keyOps.map(line)).toEqual([`delete ${STAGING} (old token ${old})`]);
    expectKey([API]);
    expect(f.serviceTokens[0]!.id).toBe(fresh.id);
    expect((await run([siteFile, api()])).plan.ops).toEqual([]);
  });

  it("a refused or failed new key leaves the old token to the login that names it", async () => {
    await settle([siteFile, api()]);
    const old = f.serviceTokens[0]!.id;
    delete live().previewEnv!.STAGING_KEY_SECRET;
    f.failWhen((c) => (c.method === "PUT" && c.path.includes("/access/apps/")) || (c.method === "PATCH" && !!c.body.previews_base_config.env.STAGING_KEY_SECRET));
    await run([siteFile, api()]);
    expect(f.serviceTokens.map((t) => [t.id, t.name])).toEqual([[old, tokenName(STAGING, "replaced")]]);
    expect(loginTokens()).toEqual([old]);
  });
});

describe("a key that is there", () => {
  beforeEach(() => settle([siteFile, api()]));

  it("only its hosts are written when the lists change", async () => {
    const [token] = structuredClone(f.serviceTokens);
    const r = await run([siteFile, api(undefined, [API, "api2.example.net"])]);
    expect(r.keyOps).toMatchObject([{ action: "update", after: { hosts: [API, "api2.example.net"], does: ["hosts"] } }]);
    expect(f.calls.filter(isKeyWrite).map((c) => c.body.name ?? Object.keys(c.body.previews_base_config.env)[0])).toEqual(["STAGING_KEY_HOSTS", "STAGING_KEY_HOSTS", tokenName(STAGING, [API, "api2.example.net"])]);
    expectKey([API, "api2.example.net"]);
    expect(f.serviceTokens[0]).toMatchObject({ id: token!.id, secret: token!.secret });
    expect((await run([siteFile, api(undefined, [API, "api2.example.net"])])).keyOps).toEqual([]);
  });

  it("a hosts write that fails keeps the key, and is made again", async () => {
    let down = true;
    f.failWhen((c) => down && c.method === "PATCH");
    const files = [siteFile, api(undefined, [API, "api2.example.net"])];
    expect((await run(files)).result!.failed.map((x) => line(x.op))).toEqual([`update ${STAGING}`]);
    expect(f.serviceTokens).toHaveLength(1);
    down = false;
    await run(files);
    expectKey([API, "api2.example.net"]);
  });

  it.each([["2027-10-30T00:00:00Z", 0], ["2027-11-01T00:00:00Z", 1], ["2028-01-05T00:00:00Z", 1]])("is renewed 60 days before its end, with the same secret (%s)", async (now, count) => {
    const { id, secret } = f.serviceTokens[0]!;
    const r = await run([siteFile, api()], { now });
    expect(r.keyOps).toHaveLength(count);
    expect(f.calls.filter(isKeyWrite).map((c) => c.path.split("/").at(-1))).toEqual(Array(count).fill("refresh"));
    expect(f.serviceTokens[0]).toMatchObject({ id, secret });
  });

  it("a missing id or host list is written again, a missing secret means a new key", async () => {
    const id = f.serviceTokens[0]!.id;
    delete live().secrets!.STAGING_KEY_ID;
    delete live().previewEnv!.STAGING_KEY_HOSTS;
    expect((await run([siteFile, api()])).keyOps).toMatchObject([{ action: "update", after: { does: ["id", "hosts"] } }]);
    expectKey([API]);
    expect(f.serviceTokens[0]!.id).toBe(id);

    delete live().previewEnv!.STAGING_KEY_SECRET;
    const r = await run([siteFile, api()]);
    // The old token leaves the login first, and is gone before there is another.
    expect(r.plan.ops.map((o) => `${o.action} ${o.kind}${o.pending ? " waits" : ""}`)).toEqual(["update access-app", "update access-app waits", "create worker-key"]);
    expectKey([API]);
    expect(f.serviceTokens[0]!.id).not.toBe(id);
    expect(loginTokens()).toEqual([]);
    await run([siteFile, api()]);
    expect(loginTokens()).toEqual([f.serviceTokens[0]!.id]);
  });

  it("whatever is left of an old key is taken out before a new token is made", async () => {
    f.serviceTokens = [];
    await run([siteFile, api()]);
    const first = f.writes().filter((c) => c.path.includes("/secrets/") || c.path.includes("service_tokens"));
    expect(first.slice(0, 4).map((c) => `${c.method} ${c.path.split("/").at(-1)}`)).toEqual(["DELETE STAGING_KEY_HOSTS", "DELETE STAGING_KEY_SECRET", "DELETE STAGING_KEY_ID", "POST service_tokens"]);
    expectKey([API]);
  });

  it("goes when no list names the Worker: the login first, then the hosts, the rest, the token", async () => {
    const id = f.serviceTokens[0]!.id;
    const r = await run([siteFile, api(["staff"])]);
    expect(r.result!.failed).toEqual([]);
    expect([f.serviceTokens, live().secrets, live().previewEnv, loginTokens()]).toEqual([[], {}, {}, []]);
    const writes = f.writes().map((c) => (c.path.includes("/access/apps/") ? "login" : c.path.includes("service_tokens") ? "token" : c.path.includes("/secrets/") ? c.path.split("/").at(-1) : Object.keys(c.body.previews_base_config.env)[0]));
    expect(writes).toEqual(["login", ...["HOSTS", "SECRET", "ID"].flatMap((n) => [`STAGING_KEY_${n}`, `STAGING_KEY_${n}`]), "token"]);
    expect(f.writes().at(-1)!.path).toContain(id);
  });

  it("stays while a login still has its token, and goes in the run after", async () => {
    let down = true;
    f.failWhen((c) => down && c.method === "PUT" && c.path.includes("/access/apps/"));
    const r = await run([siteFile, api(["staff"])]);
    expect(r.result!.skipped).toMatchObject([{ op: { kind: "worker-key", action: "delete" }, reason: expect.stringContaining("still lets it in") }]);
    expectKey([API]);
    down = false;
    // main's files don't name it any more by then.
    await run([siteFile, api(["staff"])]);
    expect(f.serviceTokens).toEqual([]);
  });

  it("goes in a later run too when its removal stops half way", async () => {
    let down = true;
    f.failWhen((c) => down && c.method === "DELETE" && c.path.includes("/service_tokens/"));
    expect((await run([siteFile, api(["staff"])])).result!.failed).toHaveLength(1);
    expect(live().secrets).toEqual({});
    down = false;
    await run([siteFile, api(["staff"])]);
    expect(f.serviceTokens).toEqual([]);
  });

  it("is only shown while the site's file is frozen", async () => {
    const { freezeOps } = await import("../../src/engine.js");
    const r = await run([{ ...siteFile, frozen: true }, api(["staff"])], { apply: false });
    expect(freezeOps(r.plan, new Set(), new Set(["site-web"])).ops.find((o) => o.kind === "worker-key")!.action).toBe("report");
  });

  it("a read that fails changes neither the key nor the login", async () => {
    f.failWhen((c) => (c.path.endsWith("/service_tokens") ? { status: 403 } : undefined));
    const r = await run([siteFile, api()]);
    expect(r.plan.diagnostics.map((d) => `${d.level} ${d.code}`)).toEqual(["warning worker-access-unresolved", "warning worker-key-unread"]);
    expect(r.plan.ops).toEqual([]);
    expect(loginTokens()).toHaveLength(1);
  });

  it("a token switched off by hand is not replaced: that is said", async () => {
    f.serviceTokens[0]!.enabled = false;
    const r = await run([siteFile, api()]);
    expect([r.keyOps, r.codes]).toEqual([[], ["worker-key-off"]]);
    expect(f.serviceTokens).toHaveLength(1);
  });

  it("drift shows a key that lost a part, and a token nobody uses, also without a file with staging", async () => {
    delete live().secrets!.STAGING_KEY_SECRET;
    expect((await run([siteFile, api()], { mode: "drift" })).keyOps.map(line)).toEqual([`create ${STAGING}`]);
    expect((await run([api(["staff"])], { mode: "drift", base: [] })).keyOps.map(line)).toEqual([`delete ${STAGING}`]);
  });

  it("a second token of the same name is not kept beside the first", async () => {
    f.serviceTokens.push({ ...f.serviceTokens[0]!, id: "svc-other" });
    await settle([siteFile, api()]);
    expectKey([API]);
  });
});

describe("who names what", () => {
  it("several lists can name one Worker, and one list several; a path counts for its host", () => {
    const desired = desiredWith({ workers: [siteFile, worker({ name: "b", hostname: "b.example.org" }), api([`worker:${STAGING}`, "worker:b-staging"], [API, "x.example.net"]), worker({ name: "c", hostnames: ["c.example.net"], access: [{ pattern: "*", rules: [{ path: "/", who: [`worker:${STAGING}`] }] }] })] });
    expect([...wantedKeys(desired)]).toEqual([["b-staging", [API, "x.example.net"]], [STAGING, [API, "c.example.net", "x.example.net"]]]);
  });

  it.each(["check", "apply", "drift"] as const)("%s: without such an entry, a refused list of tokens changes nothing and isn't mentioned", async (mode) => {
    await settle([siteFile, api(["staff"])]);
    const before = await run([siteFile, api(["staff"])], { mode });
    f.failWhen((c) => (c.path.endsWith("/service_tokens") ? { status: 403 } : undefined));
    const r = await run([siteFile, api(["staff"])], { mode });
    expect(r.plan).toEqual(before.plan);
    expect(r.codes.filter((c) => c.startsWith("worker-key"))).toEqual([]);
  });

  it("a token somebody else made is never touched, however alike its name: drift reports it", async () => {
    const names = ["infra-sync: worker site-web", "infra-sync: worker previews", `infra-sync: worker ${STAGING}`, "infra-sync: worker site-web (unfinished)", `infra-sync: worker ${STAGING} (hosts mine)`, `infra-sync: worker ${STAGING} (hosts 0123456789ab) old`];
    const hand = [...names, "infra-sync: something else", "ci"].map((name, i) => ({ id: `svc-hand${i}`, name, client_id: "x", secret: "y", expires_at: "2026-12-01T00:00:00Z" }));
    f.serviceTokens.push(...structuredClone(hand));
    for (const head of [[siteFile, api(["staff"])], [siteFile, api()], [siteFile, api()], [siteFile, api(["staff"])], [api(["staff"])]]) await run(head);
    expect(f.serviceTokens).toEqual(hand);
    const desired = desiredWith({ workers: [siteFile] });
    const note = workerDriftNotes(desired, await observeWorkers(ctxFor(f, "drift"), desired)).find((d) => d.code === "worker-key-foreign")!;
    for (const name of names) expect(note.message).toContain(name);
    expect(note.message).not.toContain("something else");
  });

  it("a token nobody uses goes in any apply, also when no site has staging any more", async () => {
    f.serviceTokens.push({ id: "svc-old", name: tokenName(STAGING, [API]), client_id: "x", secret: "y", expires_at: "2027-12-01T00:00:00Z" });
    const r = await run([api(["staff"])]);
    expect(r.keyOps).toMatchObject([{ action: "delete", key: STAGING }]);
    expect(f.serviceTokens).toEqual([]);
  });
});
