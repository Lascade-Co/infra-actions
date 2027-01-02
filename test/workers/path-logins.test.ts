// Paths of an address with one who-list share one login, planned and applied against the fake. What
// order the writes come in is tested in shared-logins.test.ts. Everything here is fake.

import { beforeEach, describe, expect, it } from "vitest";
import type { AccessApp, AccessPolicy } from "../../src/cloudflare/types.js";
import type { WorkerFile } from "../../src/core/model.js";
import type { RunMode } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import { applyWorkers } from "../../src/workers/apply.js";
import { observeWorkers } from "../../src/workers/observe.js";
import { planWorkers } from "../../src/workers/plan.js";
import { CF_TOKEN, ETL_TOKEN, testAccount } from "../cloudflare/fake.js";
import { ctxFor, desiredWith, FakeWorkers, worker, WORKERS_TOKEN } from "./fake.js";

const WWW = "www.example.com", BARE = "example.com";
const account = testAccount();
account.groups = { ...account.groups, editors: ["ana@example.com", "ben@example.com", "cleo@example.com", "dev@example.com"], ops: ["ana@example.com", "omar@example.com"] };
type Rules = Record<string, string[]>;
const EDIT = ["editors"], OPS = ["ops"], ALL = ["everyone"];
const file = (rules: Rules, over: Partial<WorkerFile> = {}) => worker({ hostname: WWW, access: [{ pattern: "*", rules: Object.entries({ "/": ALL, ...rules }).map(([path, who]) => ({ path, who })) }], ...over });
const FIVE = ["/admin", "/api/admin", "/reports/all", "/reports/lost", "/tools"];
const five = (who = EDIT): Rules => Object.fromEntries(FIVE.map((p) => [p, who]));

let f: FakeWorkers;
const fresh = () => {
  f = new FakeWorkers();
  f.audiences = true;
  f.addWorker("site-web");
  f.attach("site-web", WWW);
  // The bare name is someone else's, but where a test frees it.
  f.addDns({ id: "bare", zone_id: f.zones.find((z) => z.name === BARE)!.id, name: BARE, type: "A", content: "198.51.100.1", proxied: true });
};
beforeEach(fresh);

async function run(head: WorkerFile[], opts: { base?: WorkerFile[]; mode?: RunMode } = {}) {
  const mode = opts.mode ?? "apply";
  const ctx = { ...ctxFor(f, mode, account), secrets: new Secrets({ CF_API_TOKEN: CF_TOKEN, CF_WORKERS_TOKEN: WORKERS_TOKEN }) };
  const desired = desiredWith({ workers: head, account, base: opts.base ?? head });
  const plan = planWorkers(desired, await observeWorkers(ctx, desired), mode);
  const result = mode === "apply" ? await applyWorkers(ctx, plan.ops) : undefined;
  const logins = plan.ops.filter((o) => o.kind === "access-app" && o.key.startsWith(WWW));
  return { plan, result, logins, ops: logins.map((o) => `${o.action} ${o.key}`), codes: plan.diagnostics.filter((d) => d.level !== "info").map((d) => `${d.level} ${d.code}`), text: plan.diagnostics.map((d) => d.message).join("\n") };
}
const pathsOf = (a: AccessApp, host = WWW) => [...new Set([a.domain ?? "", ...(a.destinations ?? []).map((d) => d.uri ?? "")])].filter((d) => d.startsWith(`${host}/`)).map((d) => d.slice(host.length)).sort();
const on = (host = WWW) => f.apps.filter((a) => pathsOf(a, host).length && !a.name!.includes("staging"));
const appFor = (path: string) => on().filter((a) => pathsOf(a).includes(path));
/** Changes the file and expects the run to settle. */
async function change(from: Rules, to: Rules) {
  const r = await run([file(to)], { base: [file(from)] });
  expect(r.result!.failed).toEqual([]);
  expect((await run([file(to)])).plan.ops).toEqual([]);
  return r;
}

describe("one login for paths with one list", () => {
  it("has every path as a destination, one audience id, and a name with its first path; other lists have their own", async () => {
    const rules = { ...five(), "/audit": OPS, "/admin/help": ALL };
    const r = await run([file(rules)], { base: [] });
    expect(on()).toHaveLength(3);
    const [a] = appFor("/admin");
    expect(a).toMatchObject({ name: `infra-sync: worker ${WWW} paths /admin`, domain: `${WWW}/admin`, destinations: FIVE.map((p) => ({ type: "public", uri: WWW + p })), session_duration: "24h" });
    expect(appFor("/tools")).toEqual([a]);
    expect(appFor("/audit")[0]).toMatchObject({ name: `infra-sync: worker ${WWW}/audit`, domain: `${WWW}/audit` });
    expect(appFor("/admin/help")[0]!.policies).toMatchObject([{ decision: "bypass" }]);
    expect(r.logins.find((o) => o.key === `${WWW}/admin`)!.reason).toContain("/admin, /api/admin, /reports/all, /reports/lost, /tools on www.example.com have the same list, so they share one login with one audience id");
    expect((await run([file(rules)])).plan.ops).toEqual([]);
  });

  it("stays the same app while one of its paths stays, whatever else changes", async () => {
    await run([file(five())], { base: [] });
    const { id, aud } = appFor("/tools")[0]!;
    let now: Rules = five();
    const steps: Array<[Rules, string[]]> = [
      [{ ...five(), "/new": EDIT }, [...FIVE, "/new"].sort()],
      [{ ...five(OPS), "/new": OPS }, [...FIVE, "/new"].sort()],
      [{ "/tools": OPS, "/new": OPS }, ["/new", "/tools"]],
      [{ "/tools": OPS }, ["/tools"]],
      [{ "/tools": OPS, "/a": OPS }, ["/a", "/tools"]],
    ];
    for (const [next, paths] of steps) {
      await change(now, next);
      now = next;
      expect(appFor("/tools")).toMatchObject([{ id, aud }]);
      expect(pathsOf(appFor("/tools")[0]!)).toEqual(paths);
      expect(on()).toHaveLength(1);
    }
    await change(now, {});
    expect(on()).toEqual([]);
  });

  it("a path that gets another list moves there, and is in both for a moment rather than in none", async () => {
    const from = { ...five(), "/audit": OPS }, to = { ...five(), "/tools": OPS, "/audit": OPS };
    await run([file(from)], { base: [] });
    const five_ = appFor("/admin")[0]!.id, audit = appFor("/audit")[0]!.id;
    const answer = f.fetch;
    f.fetch = async (input, init) => {
      const r = await answer(input, init);
      for (const p of [...FIVE, "/audit"]) expect(appFor(p).length, `${init?.method} ${p}`).toBeGreaterThan(0);
      return r;
    };
    const r = await change(from, to);
    expect(r.ops).toEqual([`update ${WWW}/audit`, `update ${WWW}/admin`]);
    expect(r.logins.map((o) => o.reason)).toEqual([expect.stringContaining("; /tools comes to it"), expect.stringContaining("; /tools leaves it")]);
    expect([appFor("/tools").map((a) => a.id), appFor("/admin").map((a) => a.id)]).toEqual([[audit], [five_]]);
  });

  it("two lists trade paths: all of them, or one each", async () => {
    const from = { "/a": EDIT, "/b": EDIT, "/c": OPS, "/d": OPS };
    await run([file(from)], { base: [] });
    const [ab, cd] = [appFor("/a")[0]!.id, appFor("/c")[0]!.id];
    await change(from, { "/a": OPS, "/b": OPS, "/c": EDIT, "/d": EDIT });
    expect([appFor("/b")[0]!.id, appFor("/d")[0]!.id]).toEqual([ab, cd]);
    const r = await change({ "/a": OPS, "/b": OPS, "/c": EDIT, "/d": EDIT }, { "/a": OPS, "/c": OPS, "/b": EDIT, "/d": EDIT });
    expect(r.ops).toHaveLength(3);
    expect(r.logins[0]!.reason).toContain("for a moment this login covers");
    expect(on().map((a) => a.id).sort()).toEqual([ab, cd].sort());
  });

  describe("a change that no order makes safe: paths trade lists while the lists change", () => {
    const from = { "/a": EDIT, "/b": EDIT, "/c": OPS, "/d": OPS }, to = { "/a": ["staff"], "/c": ["staff"], "/e": ["staff"], "/b": ["editors", "ops"], "/d": ["editors", "ops"] };
    const shutOnly = { name: `infra-sync: worker ${WWW} paths /e (for now)`, domain: `${WWW}/e` };

    it("fails its pull request, and says the way forward; merged all the same, every login stays in every run, and only the open path is shut", async () => {
      await run([file(from)], { base: [] });
      const before = structuredClone(f.apps), old = on().map((a) => a.id);
      const check = await run([file(to)], { base: [file(from)], mode: "check" });
      expect(check.codes).toEqual(["error worker-login-order"]);
      expect(check.text).toContain("first a pull request that only moves the paths to another list, with everyone in each list as now, then one that changes who is in them");
      expect(check.text).toContain("Only /e, open to everyone now, gets a login");
      for (const [i, opts] of [{ base: [file(from)] }, {}, {}, { base: [file(to, { description: "another change" })] }].entries()) {
        const r = await run([file(to)], opts);
        expect(r.codes).toEqual(["warning worker-login-order"]);
        expect(r.result!.failed).toEqual([]);
        expect(r.ops).toEqual(i ? [] : [`create ${WWW}/e`]);
        expect(f.apps.filter((a) => old.includes(a.id))).toEqual(before.filter((a) => old.includes(a.id)));
        expect(on().filter((a) => !old.includes(a.id))).toMatchObject([shutOnly]);
      }
      expect((await run([file(to)], { mode: "drift" })).codes).toEqual(["warning worker-login-order"]);
    });

    it("goes through as it says: the paths first, then the lists, and the logins keep their ids", async () => {
      await run([file(from)], { base: [] });
      const ids = [appFor("/a")[0]!.id, appFor("/d")[0]!.id];
      await run([file(to)], { base: [file(from)] });
      const moved = { "/a": EDIT, "/c": EDIT, "/e": EDIT, "/b": OPS, "/d": OPS };
      expect((await run([file(moved)], { base: [file(to)], mode: "check" })).codes).toEqual([]);
      await change(to, moved);
      await change(moved, to);
      expect([appFor("/a")[0]!.id, appFor("/d")[0]!.id]).toEqual(ids);
      expect(on()).toHaveLength(2);
    });

    it("holds the address back too while it isn't up, but not another Worker", async () => {
      await run([file(from)], { base: [] });
      f.domains = [];
      f.addWorker("other");
      const other = worker({ name: "other", hostname: "other.example.net" });
      const r = await run([file(to), other], { base: [file(from)] });
      expect(f.domains.map((d) => d.hostname)).toContain("other.example.net");
      expect(f.domains.map((d) => d.hostname)).not.toContain(WWW);
      expect(r.codes).toContain("warning worker-login-order");
    });
  });

  it("takes in the logins per path that the tool made before, without a gap, and puts an edited one back", async () => {
    for (const p of FIVE) f.ownLogin(WWW + p);
    const rules = five(["staff"]), first = f.apps[0]!.id;
    const r = await run([file(rules)], { base: [] });
    expect(r.ops).toEqual([`update ${WWW}/admin`, ...FIVE.slice(1).map((p) => `delete ${WWW}${p}`)]);
    expect(on().map((a) => a.id)).toEqual([first]);
    on()[0]!.destinations!.push({ type: "public", uri: `${WWW}/more` });
    on()[0]!.session_duration = "720h";
    expect((await run([file(rules)], { mode: "drift" })).ops).toEqual([`update ${WWW}/admin`]);
    await run([file(rules)]);
    expect(pathsOf(on()[0]!)).toEqual(FIVE);
    expect(on()[0]!.session_duration).toBe("24h");
  });

  it("deletes that the guard holds back keep neither the address nor the other logins waiting", async () => {
    for (const p of FIVE) f.ownLogin(WWW + p);
    f.domains = [];
    const was = account.cloudflare.guards;
    account.cloudflare.guards = { ...was, max_worker_deletes: 1 };
    try {
      const rules = { ...five(["staff"]), "/audit": OPS };
      const r = await run([file(rules)], { base: [] });
      expect(r.codes).toEqual(["warning worker-leftover-logins"]);
      expect(r.result!.failed).toEqual([]);
      expect(f.domains.map((d) => d.hostname)).toContain(WWW);
      expect(pathsOf(on()[0]!)).toEqual(FIVE);
      expect(appFor("/audit")).toHaveLength(1);
    } finally {
      account.cloudflare.guards = was;
    }
  });

  it("where Cloudflare refuses a path in two apps, or a write fails, every path keeps its login and the next run finishes", async () => {
    const from = { ...five(), "/audit": OPS }, to = { ...five(), "/tools": OPS, "/audit": OPS };
    await run([file(from)], { base: [] });
    const before = structuredClone(on());
    let down = true;
    f.failWhen((c) => (down && c.method === "PUT" && c.path.includes("/access/apps/") ? { status: 409 } : undefined));
    const r = await run([file(to)], { base: [file(from)] });
    expect([r.result!.failed.length, r.result!.skipped.length]).toEqual([1, 1]);
    expect(on()).toEqual(before);
    down = false;
    await run([file(to)]);
    expect((await run([file(to)])).plan.ops).toEqual([]);
  });

  it("goes after its address when that leaves the file", async () => {
    await run([file(five())], { base: [] });
    const r = await run([worker({ hostname: "other.example.net" })], { base: [file(five())] });
    expect(r.result!.failed).toEqual([]);
    expect(r.plan.ops.map((o) => `${o.action} ${o.kind} ${o.key}`).filter((x) => x.startsWith("delete") && x.includes(WWW))).toEqual([`delete worker-domain ${WWW}`, `delete access-app ${WWW}/admin`]);
    expect(on()).toEqual([]);
  });
});

describe("lists that take turns down a path", () => {
  const NESTED: Rules = { "/a": OPS, "/a/x": ["staff"], "/a/x/y": OPS, "/d": ["staff"] };
  const whole = () => on().map((a) => [pathsOf(a), a.policies!.length]).sort();
  const settled = async () => expect((await run([file(NESTED)])).plan.ops).toEqual([]);

  it("come up on a new site that isn't attached yet, before its address does", async () => {
    f.domains = [];
    const r = await run([file(NESTED)], { base: [] });
    expect([r.codes, r.result!.failed, r.result!.skipped]).toEqual([[], [], []]);
    expect(r.ops).toEqual([`create ${WWW}/a`, `create ${WWW}/a/x`, `update ${WWW}/a (step 2)`]);
    const order = f.writes().map((c) => (c.path.includes("/access/apps") ? "login" : c.path.includes("/workers/domains") ? c.body.hostname : ""));
    expect(order.lastIndexOf("login")).toBeLessThan(order.indexOf(WWW));
    expect(whole().map(([p]) => p)).toEqual([["/a", "/a/x/y"], ["/a/x", "/d"]]);
    await settled();
  });

  it.each<[string, () => void]>([
    ["all of them", () => (f.apps = f.apps.filter((a) => !on().includes(a)))],
    ["the first", () => f.apps.splice(f.apps.indexOf(on()[0]!), 1)],
    ["the second", () => f.apps.splice(f.apps.indexOf(on()[1]!), 1)],
    ["a path of each", () => { for (const a of on()) { a.destinations = a.destinations!.slice(1); a.domain = a.destinations[0]!.uri!; } }],
  ])("come back after someone deletes %s by hand, in the next run of an unchanged file", async (_, damage) => {
    await run([file(NESTED)], { base: [] });
    const want = whole();
    damage();
    const drift = await run([file(NESTED)], { mode: "drift" });
    expect(drift.codes).toEqual([]);
    expect(drift.ops.length).toBeGreaterThan(0);
    const r = await run([file(NESTED)]);
    expect([r.codes, r.result!.failed]).toEqual([[], []]);
    expect(whole()).toEqual(want);
    await settled();
  });

  it.each([1, 2, 3])("write %i fails, or the run stops there: what is up stays, nothing later is written, and the next run finishes", async (at) => {
    f.domains = [];
    let n = 0;
    f.failWhen((c) => (c.method !== "GET" && c.path.includes("/access/apps") && (c.body?.domain as string | undefined)?.startsWith(`${WWW}/`) && ++n === at ? { status: 500 } : undefined));
    const r = await run([file(NESTED)], { base: [] });
    expect(r.result!.failed).toHaveLength(1);
    expect(f.domains.map((d) => d.hostname)).not.toContain(WWW);
    await run([file(NESTED)]);
    expect(whole().map(([p]) => p)).toEqual([["/a", "/a/x/y"], ["/a/x", "/d"]]);
    await settled();
  });

  it("any nesting comes up from nothing and comes back from any damage, and after each write nobody new gets in anywhere", async () => {
    let seed = 5;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    let stuck = 0;
    const all = ["/a", "/a/x", "/a/x/y", "/a/x/y/z", "/a/w", "/b", "/b/x"], lists = [EDIT, OPS, ["staff"], ALL];
    const who_ = (p: string): string => {
      const over = on().concat(f.apps.filter((a) => a.domain === WWW)).flatMap((a) => (a.domain === WWW ? [""] : pathsOf(a)).filter((q) => q === "" || p === q || p.startsWith(`${q}/`)).map((q) => [q.length, a.policies!.some((x) => x.decision === "bypass") ? "open" : JSON.stringify(a.policies!.map((x) => x.include))] as const));
      const deepest = Math.max(-1, ...over.map(([n]) => n));
      return deepest < 0 ? "open" : [...new Set(over.filter(([n]) => n === deepest).map(([, x]) => x))].sort().join(" or ");
    };
    for (let i = 0; i < 50; i++) {
      fresh();
      const rules: Rules = { "/": random(3) ? ALL : ["staff"], ...Object.fromEntries(all.filter(() => random(4)).map((p) => [p, lists[random(4)]!])) };
      const runs = async (base: WorkerFile[]) => {
        const first = new Map(all.map((p) => [p, who_(p)])), seen = new Map(all.map((p) => [p, [] as string[]]));
        const answer = f.fetch;
        f.fetch = async (input, init) => {
          const r = await answer(input, init);
          for (const p of all) seen.get(p)!.push(who_(p));
          return r;
        };
        const r = await run([file(rules)], { base });
        f.fetch = answer;
        expect(r.result!.failed).toEqual([]);
        const open = Object.entries(rules).filter(([p, who]) => p !== "/" && who !== ALL && who_(p) === "open");
        expect(open, JSON.stringify(rules)).toEqual([]);
        for (const p of all) for (const x of seen.get(p)!.flatMap((y) => y.split(" or "))) expect([...first.get(p)!.split(" or "), ...who_(p).split(" or ")], `${p} of ${JSON.stringify(rules)}`).toContain(x);
        expect((await run([file(rules)])).plan.ops, JSON.stringify(rules)).toEqual([]);
        if (r.codes.length) { stuck++; expect(r.codes).toEqual(["warning worker-login-order"]); }
      };
      await runs([]);
      f.apps = f.apps.filter(() => random(2));
      for (const a of on().filter((x) => (x.destinations?.length ?? 0) > 1 && random(2))) { a.destinations = a.destinations!.slice(1); a.domain = a.destinations[0]!.uri!; }
      for (const a of on().filter(() => !random(4))) a.policies = [{ id: "x", name: "by hand", decision: "allow", include: [{ email: { email: `hand${random(9)}@example.net` } }] }];
      await runs([file(rules)]);
    }
    expect(stuck).toBeLessThan(5);
  }, 30_000);

  it("over many runs with edits, failed writes and changed files, no login is exchanged for another", async () => {
    let seed = 3, stuck = 0;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const all = ["/a", "/a/x", "/a/x/y", "/b", "/c"], lists = [EDIT, OPS, ["staff"], ALL];
    const any = (): Rules => Object.fromEntries(all.filter(() => random(4)).map((p) => [p, lists[random(4)]!]));
    for (let i = 0; i < 60; i++) {
      fresh();
      let now = any();
      await run([file(now)], { base: [] });
      for (let n = 0; n < 5; n++) {
        const next = random(2) ? any() : now, mine = on(), edited = mine[random(mine.length || 1)];
        if (edited && !random(3)) edited.policies = [{ id: "x", name: "by hand", decision: "allow", include: [{ email: { email: "hand@example.net" } }] }];
        if (edited && !random(4)) Object.assign(edited, { domain: `${WWW}/else`, destinations: [] });
        const before = new Map(on().map((a) => [a.id, pathsOf(a)]));
        let down = random(3) ? 0 : 1 + random(3);
        f.failWhen((c) => c.method !== "GET" && c.path.includes("/access/apps") && down > 0 && --down === 0);
        const r = await run([file(next)], { base: [file(now)] });
        down = 0;
        const gone = [...before].filter(([id]) => !f.apps.some((a) => a.id === id)), made = on().filter((a) => !before.has(a.id)).flatMap((a) => pathsOf(a));
        for (const [, paths] of gone) expect(paths.filter((p) => made.includes(p)), JSON.stringify([now, next])).toEqual([]);
        if (r.codes.includes("warning worker-login-order")) stuck++;
        now = next;
      }
      await run([file(now)]);
      expect((await run([file(now)])).plan.ops, JSON.stringify(now)).toEqual([]);
    }
    expect(stuck).toBeLessThan(40);
  }, 30_000);

  it("a login that someone took all its paths off is put back, by its name; renamed as well, it is kept and named", async () => {
    await run([file(five())], { base: [] });
    const a = on()[0]!, { id } = a;
    const elsewhere = () => Object.assign(a, { domain: `${WWW}/else`, destinations: [{ type: "public", uri: `${WWW}/else` }, { type: "public", uri: `${WWW}/more` }] });
    elsewhere();
    expect((await run([file(five())])).codes).toEqual([]);
    expect(on()).toMatchObject([{ id }]);
    expect(pathsOf(on()[0]!)).toEqual(FIVE);

    Object.assign(f.apps.find((x) => x.id === id)!, { domain: `${WWW}/else`, destinations: [{ type: "public", uri: `${WWW}/else` }, { type: "public", uri: `${WWW}/more` }], name: `infra-sync: worker ${WWW} paths of Ana` });
    const r = await run([file(five())]);
    expect(r.codes).toEqual(["warning worker-login-edited"]);
    expect(r.text).toMatch(/paths of ana|paths of Ana/);
    expect(r.text).toContain("put those back by hand first to keep its id");
    expect(f.apps.some((x) => x.id === id)).toBe(true);
    expect(appFor("/tools")).toHaveLength(1);
  });
});

describe("www and the bare name", () => {
  it("have a login each, and the plan says that the audience ids differ", async () => {
    f.dns = {};
    const r = await run([file(five())], { base: [] });
    expect(r.codes).toEqual(["warning worker-login-second-audience"]);
    expect(r.text).toMatch(new RegExp(`on ${WWW} have a login of their own on ${BARE}, with another audience id`));
    const [a] = on(), [b] = on(BARE);
    expect(pathsOf(b!, BARE)).toEqual(FIVE);
    expect(a!.aud).not.toBe(b!.aud);
    // Said once: the next change that leaves it alone says nothing.
    expect((await run([file(five())])).codes).toEqual([]);
    for (const x of [a!, b!]) expect(new Set([x.domain!, ...x.destinations!.map((d) => d.uri!)].map((d) => d.split("/")[0])).size).toBe(1);
  });
});

describe("a second name that something else has", () => {
  const notes = (r: Awaited<ReturnType<typeof run>>) => r.plan.diagnostics.filter((d) => d.code === "worker-login-second-later").map((d) => `${d.level} ${d.message}`);
  it("is noted where a reader sees it, and warned about in the run that adds its login, though no file changes then", async () => {
    const check = await run([file(five())], { base: [], mode: "check" });
    expect(notes(check)).toEqual([expect.stringMatching(new RegExp(`^info ${BARE} is taken .*when it is free, infra adds a second login .*another audience id`))]);
    await run([file(five())], { base: [] });
    expect([notes(await run([file(five())], { mode: "check" })), on(BARE)]).toEqual([[], []]);
    f.dns = {};
    const later = await run([file(five())]);
    expect(later.codes).toEqual(["warning worker-login-second-audience"]);
    expect(on(BARE)).toHaveLength(1);
    expect((await run([file(five())])).codes).toEqual([]);
  });
  it("isn't mentioned where no paths share a login", async () => {
    expect(notes(await run([file({ "/a": OPS })], { base: [], mode: "check" }))).toEqual([]);
  });
});

describe("taking over a hand-made login of several paths", () => {
  const email = (who: string) => ({ email: { email: `${who}@example.com` } });
  const team: AccessPolicy = { id: "team-policy", name: "Team", decision: "allow", include: ["ana", "ben", "cleo"].map(email), reusable: true, precedence: 1 };
  const hand = (paths = FIVE, over: Partial<AccessApp> = {}): AccessApp => ({
    id: "hand", aud: "aud-of-hand", name: "Admin pages", type: "self_hosted", domain: WWW + paths[0], destinations: paths.map((p) => ({ type: "public", uri: WWW + p })), self_hosted_domains: paths.map((p) => WWW + p),
    session_duration: "24h", app_launcher_visible: false, allow_authenticate_via_warp: true, policies: [structuredClone(team)], ...over,
  });
  const mine = () => f.apps.find((a) => a.id === "hand")!;

  it("keeps its id and audience id, and says exactly who is new", async () => {
    f.apps.push(hand([...FIVE].reverse()));
    const check = await run([file(five())], { base: [], mode: "check" });
    expect(check.codes).toEqual(["warning worker-login-taken-over"]);
    expect(check.text).toContain(`takes over the login "Admin pages" of ${FIVE.join(", ")} on ${WWW} and keeps its id`);
    expect(check.text).toContain("New: dev@example.com.");
    expect(check.text).not.toMatch(/No longer:|the same people/);
    expect(check.text).toContain('The shared policy "Team" is only unlinked from this app');
    const r = await run([file(five())], { base: [] });
    expect(r.result!.failed).toEqual([]);
    expect(mine()).toMatchObject({ id: "hand", aud: "aud-of-hand", name: `infra-sync: worker ${WWW} paths /admin` });
    expect(pathsOf(mine())).toEqual(FIVE);
    expect(on()).toHaveLength(1);
    expect(f.writes().some((c) => c.path.includes("/access/policies"))).toBe(false);
    expect((await run([file(five())])).plan.ops).toEqual([]);
  });

  it("the same people in another form are the same people", async () => {
    f.apps.push(hand(FIVE, { policies: [{ ...team, include: ["dev", "cleo", "ben", "ana"].map(email) }] }));
    expect((await run([file(five())], { base: [], mode: "check" })).text).toContain("the same people");
  });

  it("also for one path, and beside other logins of the file", async () => {
    f.apps.push(hand(["/tools"]));
    const rules = { "/tools": EDIT, "/audit": OPS, "/a": ["staff"], "/b": ["staff"] };
    const r = await run([file(rules)], { base: [] });
    expect(r.result!.failed).toEqual([]);
    expect(mine().name).toBe(`infra-sync: worker ${WWW}/tools`);
    expect(on()).toHaveLength(3);
  });

  it.each<[string, () => AccessApp, RegExp]>([
    ["a path the file lacks", () => hand([...FIVE, "/more"]), /also has \/more\. Change its paths in Cloudflare, or the list in access/],
    ["a path less than the file", () => hand(FIVE.slice(1)), /lacks \/admin/],
    ["one more and one less", () => hand([...FIVE.slice(1), "/more"]), /also has \/more, and it lacks \/admin/],
    ["another address", () => hand(FIVE, { destinations: [...FIVE.map((p) => ({ type: "public", uri: WWW + p })), { type: "public", uri: `old.example.com/x` }] }), /also for old\.example\.com\/x.*Take that off it in Cloudflare first/],
    ["a block", () => hand(FIVE, { policies: [team, { id: "d", name: "Not Sam", decision: "deny", include: [email("sam")], precedence: 2 }] }), /"Not Sam" keeps out sam@example\.com/],
    ["a condition", () => hand(FIVE, { policies: [{ ...team, require: [email("ana")] }] }), /has a condition/],
    ["a token the file doesn't name", () => hand(FIVE, { policies: [team, { id: "t", name: "Job", decision: "non_identity", include: [{ service_token: { token_id: ETL_TOKEN } }], precedence: 2 }] }), /service token gets in there that access doesn't name \(etl\)\. Add token:<name>.*or take the token off/],
  ])("%s: refused, with what to do first", async (_, app, message) => {
    f.apps.push(app());
    const before = structuredClone(f.apps);
    const r = await run([file(five())], { base: [], mode: "check" });
    expect(r.codes).toContain("error hostname-taken");
    expect(r.text).toMatch(message);
    await run([file(five())], { base: [] });
    expect(f.apps).toEqual(before);
  });

  it("a token the file names too is no reason", async () => {
    f.apps.push(hand(FIVE, { policies: [team, { id: "t", name: "Job", decision: "non_identity", include: [{ service_token: { token_id: ETL_TOKEN } }], precedence: 2 }] }));
    const r = await run([file(five([...EDIT, "token:etl"]))], { base: [], mode: "check" });
    expect(r.codes).toEqual(["warning worker-login-taken-over"]);
  });

  it("not where the tool has a login on one of the paths", async () => {
    f.ownLogin(`${WWW}/tools`);
    f.apps.push(hand());
    expect((await run([file(five())], { base: [], mode: "check" })).text).toContain("the tool has a login of its own there already");
  });

  it("edited since the plan, or joined by another app on the address: held", async () => {
    f.apps.push(hand());
    const answer = f.fetch;
    let reads = 0;
    f.fetch = async (input, init) => {
      if ((init?.method ?? "GET") === "GET" && input.includes("/access/apps") && ++reads === 2) f.apps.push({ id: "h2", name: "Second", type: "self_hosted", domain: `${WWW}/x`, policies: [] });
      return answer(input, init);
    };
    expect((await run([file(five())], { base: [] })).result!.failed[0]!.error).toContain('"Second" covers');
    expect(mine().name).toBe("Admin pages");
  });
});
