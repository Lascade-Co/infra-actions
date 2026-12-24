// planWorkers without real logins: which hostnames are attached, moved and detached, which problems
// stop that (an error on the pull request that introduces them, a warning after), and the delete
// guard. The login planner is a stub here. Everything is fake.

import { beforeEach, describe, expect, it } from "vitest";
import { freezeOps } from "../../src/engine.js";
import type { WorkerFile } from "../../src/core/model.js";
import type { ModulePlan, PlanOp, RunMode } from "../../src/core/plan.js";
import { observeWorkers } from "../../src/workers/observe.js";
import { PHASE } from "../../src/workers/phase.js";
import type { LoginInput, planLogins } from "../../src/workers/logins.js";
import { planWorkers } from "../../src/workers/plan.js";
import { Z_COM, Z_NET } from "../cloudflare/fake.js";
import { ctxFor, desiredWith, FakeWorkers, site, worker } from "./fake.js";

type Logins = typeof planLogins;
const noLogins: Logins = () => ({ ops: [], unchanged: 0, diagnostics: [], held: new Set(), waitFor: new Map() });

const WWW = "www.example.com";
const SITE = worker({ hostnames: [WWW] });
const EMPTY = worker();
const FROZEN = worker({ hostnames: [WWW], frozen: true });

let f: FakeWorkers;
beforeEach(() => {
  f = new FakeWorkers();
  f.addWorker("site-web");
  f.addWorker("other");
});

interface Opts {
  head: WorkerFile[];
  base?: WorkerFile[];
  mode?: RunMode;
  logins?: Logins;
}

async function plan({ head, base, mode = "check", logins = noLogins }: Opts): Promise<ModulePlan> {
  const desired = desiredWith({ workers: head, ...(base ? { base } : {}) });
  const p = planWorkers(desired, await observeWorkers(ctxFor(f, mode), desired), mode, logins);
  // Freezing depends on it: every op of this planner names its Worker, in every case below.
  for (const op of p.ops.filter((o) => o.kind === "worker-domain")) expect(op.worker, op.key).toBeTruthy();
  return p;
}

const opKeys = (p: ModulePlan) => p.ops.map((o) => `${o.action} ${o.kind} ${o.key}`);
const problems = (p: ModulePlan) => p.diagnostics.map((d) => `${d.level} ${d.code}`);
const deps = (op: PlanOp | undefined) => (op?.ids?.deps ? JSON.parse(op.ids.deps) : undefined);
const record = (type: string, name = WWW, content = "x.example.net") => f.addDns({ id: `dns-${type}-${name}`, zone_id: Z_COM, name, type, content });
const body = (hostname: string, service = "site-web", zone_id = Z_COM) => ({ hostname, service, zone_id, environment: "production", enabled: true, previews_enabled: false });

/** A stub login planner that returns this much of a plan. */
const stub = (over: Partial<ReturnType<Logins>>): Logins => (i) => ({ ...noLogins(i), ...over });
const login = (action: "create" | "delete", key: string, over: Partial<PlanOp> = {}): PlanOp => ({
  provider: "cloudflare",
  module: "workers",
  kind: "access-app",
  key,
  action,
  before: null,
  after: null,
  reason: "stub",
  worker: "site-web",
  ids: { phase: String(action === "create" ? PHASE.gate : PHASE.remove) },
  ...over,
});

describe("attaching", () => {
  it.each([["on the introducing pull request", []], ["without a base", undefined]])("attaches a wanted hostname %s", async (_, base) => {
    const p = await plan({ head: [SITE], base });
    expect(p).toMatchObject({ module: "workers", unchanged: 0, diagnostics: [] });
    expect(p.ops).toEqual([
      {
        provider: "cloudflare",
        module: "workers",
        kind: "worker-domain",
        key: WWW,
        action: "create",
        before: null,
        after: body(WWW),
        reason: expect.any(String),
        worker: "site-web",
        ids: { phase: "30" },
      },
    ]);
  });

  it.each([["on the introducing pull request", []], ["without a base", undefined]])("leaves an attached hostname alone %s", async (_, base) => {
    f.attach("site-web", WWW);
    expect(await plan({ head: [SITE], base })).toEqual({ module: "workers", ops: [], unchanged: 1, diagnostics: [] });
  });

  it("switches on a custom domain that is off", async () => {
    const d = f.attach("site-web", WWW, { enabled: false });
    const p = await plan({ head: [SITE], base: [SITE] });
    expect(p.ops).toMatchObject([{ action: "update", key: WWW, after: body(WWW), before: { enabled: false }, ids: { id: d.id, phase: "30" } }]);
    expect(p.ops[0]!.after).not.toHaveProperty("override_existing_origin");
    expect(p.unchanged).toBe(0);
  });

  it("attaches a bare zone name that has only MX and TXT records", async () => {
    record("MX", "example.com");
    record("TXT", "example.com");
    const p = await plan({ head: [worker({ hostnames: ["example.com"] })], base: [] });
    expect(opKeys(p)).toEqual(["create worker-domain example.com"]);
    expect(p.diagnostics).toEqual([]);
  });

  it("does not count a custom domain's own record as taking the name", async () => {
    f.addDns({ id: "dns-own", zone_id: Z_COM, name: WWW, type: "AAAA", content: "100::", meta: { origin_worker_id: "domain-old" } });
    expect(opKeys(await plan({ head: [SITE], base: [] }))).toEqual([`create worker-domain ${WWW}`]);
  });

  it("sends the id of the hostname's own zone", async () => {
    const p = await plan({ head: [worker({ hostnames: ["www.example.net"] })] });
    expect(p.ops[0]!.after).toEqual(body("www.example.net", "site-web", Z_NET));
  });
});

// Each: an error on the pull request that introduces it, a warning otherwise, and never an op.
describe("problems", () => {
  const cases: Array<[string, () => void, Partial<{ path: string }>]> = [
    ["worker-hostname-elsewhere", () => f.attach("other", WWW), { path: "hostnames[0]" }],
    ["hostname-taken", () => record("CNAME"), { path: "hostnames[0]" }],
    ["worker-hostname-route", () => (f.workers[0]!.routes = [`${WWW}/*`]), { path: "hostnames[0]" }],
    ["worker-not-found", () => f.workers.shift(), { path: "name" }],
    ["worker-preview-domain", () => f.attach("site-web", WWW, { previews_enabled: true }), { path: "hostnames[0]" }],
    ["worker-preview-domain", () => f.attach("site-web", "p.example.com", { enabled: false, previews_enabled: true }), {}],
  ];

  it.each(cases)("%s", async (code, arrange, at) => {
    arrange();
    const introducing = await plan({ head: [SITE], base: [] });
    expect(introducing.diagnostics).toEqual([{ level: "error", code, file: "workers/site-web.yaml", message: expect.any(String), ...at }]);
    expect(introducing.ops).toEqual([]);

    const later = {
      "without a base": await plan({ head: [SITE] }),
      "already on main": await plan({ head: [SITE], base: [SITE] }),
      "a frozen new file": await plan({ head: [FROZEN], base: [] }),
      "frozen on both sides": await plan({ head: [FROZEN], base: [FROZEN] }),
    };
    for (const [when, p] of Object.entries(later)) {
      expect(problems(p), when).toEqual([`warning ${code}`]);
      expect(p.ops, when).toEqual([]);
    }

    expect(problems(await plan({ head: [SITE], base: [FROZEN] })), "unfreezing").toEqual([`error ${code}`]);
  });

  it("is an error for a hostname the pull request adds to a Worker already on main, on that hostname only", async () => {
    record("A", "new.example.com");
    const head = [worker({ hostnames: [WWW, "new.example.com"] })];
    const p = await plan({ head, base: [SITE] });
    expect(p.diagnostics).toMatchObject([{ level: "error", code: "hostname-taken", path: "hostnames[1]" }]);
    expect(p.ops).toEqual([]);
  });

  it("stays a warning for a preview domain added by hand to a Worker already on main", async () => {
    f.attach("site-web", "p.example.com", { enabled: false, previews_enabled: true });
    expect(problems(await plan({ head: [EMPTY], base: [EMPTY] }))).toEqual(["warning worker-preview-domain"]);
  });

  it.each(["A", "AAAA", "CNAME"])("counts an %s record as taking the name", async (type) => {
    record(type);
    expect(problems(await plan({ head: [SITE], base: [] }))).toEqual(["error hostname-taken"]);
  });

  it("holds only the Worker with the problem", async () => {
    f.attach("other", "a.example.com");
    const a = worker({ hostnames: ["a.example.com", "free.example.com"] });
    f.addWorker("third");
    const b = worker({ name: "third", hostnames: ["b.example.com"] });
    const p = await plan({ head: [a, b], base: [a] });
    expect(problems(p)).toEqual(["warning worker-hostname-elsewhere"]);
    expect(p.ops.map((o) => [o.worker, o.key])).toEqual([["third", "b.example.com"]]);
  });

  it.each([
    [`https://${WWW}/*`, true],
    [`${WWW}/api/*`, true],
    [WWW.toUpperCase(), true],
    ["*.example.com/*", true],
    ["*example.com/*", true],
    ["*/*", true],
    ["example.com/*", false],
    ["ww.example.com/*", false],
    ["wwwxexample.com/*", false],
    [`other.example.com/${WWW}`, false],
    [`${WWW}.example.net/*`, false],
  ])("route %s serves the hostname: %s", async (pattern, serves) => {
    f.workers[1]!.routes = [pattern]; // any Worker's route counts
    expect(problems(await plan({ head: [SITE], base: [] }))).toEqual(serves ? ["error worker-hostname-route"] : []);
  });
});

describe("moving a hostname between Workers", () => {
  const to = worker({ name: "other", hostnames: [WWW] });

  it("is one update when the pull request takes it off the other file", async () => {
    const d = f.attach("site-web", WWW);
    const p = await plan({ head: [to, EMPTY], base: [SITE] });
    expect(p.diagnostics).toEqual([]);
    expect(p.ops).toMatchObject([{ action: "update", key: WWW, worker: "other", before: { service: "site-web" }, ids: { id: d.id, phase: "30" } }]);
    expect(p.ops[0]!.after).toEqual({ ...body(WWW, "other"), override_existing_origin: true });
  });

  // Another problem of the source doesn't stop it: the op is the destination's.
  it("goes ahead off a held source Worker, after the destination's logins", async () => {
    f.attach("site-web", WWW);
    f.attach("site-web", "p.example.com", { enabled: false, previews_enabled: true });
    const logins = stub({ ops: [login("create", WWW, { worker: "other" })], waitFor: new Map([[WWW, [`access-app ${WWW}`]]]) });
    const p = await plan({ head: [to, EMPTY], base: [SITE, worker({ name: "other" })], logins });
    expect(problems(p)).toEqual(["warning worker-preview-domain"]);
    expect(opKeys(p)).toEqual([`create access-app ${WWW}`, `update worker-domain ${WWW}`]);
    expect(deps(p.ops[1])).toEqual([`access-app ${WWW}`]);
  });

  it.each([true, false])("never turns a preview domain into a production one (enabled: %s)", async (enabled) => {
    f.attach("site-web", WWW, { enabled, previews_enabled: true });
    const p = await plan({ head: [to, EMPTY], base: [SITE, worker({ name: "other" })] });
    expect(p.diagnostics).toContainEqual({ level: "error", code: "worker-preview-domain", file: "workers/other.yaml", path: "hostnames[0]", message: expect.any(String) });
    expect(p.ops).toEqual([]);
  });

  it("names the other Worker's file only when that file lists the hostname", async () => {
    f.attach("site-web", WWW);
    const message = async (head: WorkerFile[]) => (await plan({ head, base: [] })).diagnostics.find((d) => d.code === "worker-hostname-elsewhere")!.message;
    expect(await message([to, SITE])).toContain("workers/site-web.yaml");
    expect(await message([to])).not.toContain("workers/site-web.yaml");
    expect(await message([to, EMPTY])).not.toContain("workers/site-web.yaml");
  });

  it("is refused while the other file still lists it or is frozen, before or after", async () => {
    f.attach("site-web", WWW);
    const refused = { "still listed": [SITE, SITE], "frozen before": [EMPTY, FROZEN], "frozen by this pull request": [worker({ frozen: true }), SITE] };
    for (const [when, [head, base]] of Object.entries(refused)) {
      const p = await plan({ head: [to, head!], base: [base!] });
      expect(problems(p), when).toContain("error worker-hostname-elsewhere");
      expect(p.ops, when).toEqual([]);
    }
  });
});

describe("unlisted hostnames", () => {
  const drop = worker({ hostnames: ["b.example.com"] });

  it("is an error in a new or unfrozen file, a warning in a frozen one, and holds the Worker", async () => {
    f.attach("site-web", WWW);
    const expected: Array<[WorkerFile, WorkerFile[], string]> = [
      [drop, [], "error"],
      [drop, [FROZEN], "error"],
      [{ ...drop, frozen: true }, [], "warning"],
    ];
    for (const [head, base, level] of expected) {
      const p = await plan({ head: [head], base });
      expect(p.diagnostics).toMatchObject([{ level, code: "worker-hostname-unlisted", file: "workers/site-web.yaml", message: expect.stringContaining(WWW) }]);
      expect(p.ops).toEqual([]);
    }
  });

  it("is only reported by drift once the file is on main, and holds nothing", async () => {
    f.attach("site-web", WWW);
    const drift = await plan({ head: [drop], mode: "drift" });
    expect(problems(drift)).toEqual(["warning worker-hostname-unlisted"]);
    expect(opKeys(drift)).toEqual(["create worker-domain b.example.com"]);
    for (const mode of ["check", "apply"] as const) {
      expect((await plan({ head: [drop], mode })).diagnostics, mode).toEqual([]);
      expect((await plan({ head: [drop], base: [drop], mode })).diagnostics, mode).toEqual([]);
    }
  });
});

describe("detaching", () => {
  it("detaches a hostname the pull request removes from the file", async () => {
    const d = f.attach("site-web", WWW);
    const p = await plan({ head: [EMPTY], base: [SITE] });
    expect(p.diagnostics).toEqual([]);
    expect(p.ops).toMatchObject([{ action: "delete", kind: "worker-domain", key: WWW, after: null, worker: "site-web", ids: { id: d.id, phase: "40" } }]);
  });

  it("detaches nothing without a base, or when another Worker has the hostname", async () => {
    f.attach("site-web", WWW);
    expect((await plan({ head: [EMPTY] })).ops).toEqual([]);
    f.domains[0]!.service = "other";
    expect((await plan({ head: [EMPTY], base: [SITE] })).ops).toEqual([]);
  });

  // In drift, where an unlisted hostname holds nothing, so the frozen base alone decides.
  it("detaches nothing a frozen base file listed", async () => {
    f.attach("site-web", WWW);
    expect((await plan({ head: [EMPTY], base: [FROZEN], mode: "drift" })).ops).toEqual([]);
  });

  it("only reports it when the pull request also freezes the file", async () => {
    f.attach("site-web", WWW);
    const p = await plan({ head: [worker({ frozen: true })], base: [SITE] });
    expect(freezeOps(p, new Set(), new Set(["site-web"])).ops.map((o) => o.action)).toEqual(["report"]);
  });

  it("refuses to drop the file of a Worker that still exists", async () => {
    f.attach("site-web", WWW);
    const logins = stub({ ops: [login("delete", WWW)] });
    const p = await plan({ head: [], base: [SITE], logins });
    expect(p.diagnostics).toEqual([{ level: "error", code: "removed-worker-exists", file: "workers/site-web.yaml", message: expect.any(String) }]);
    expect(p.ops).toEqual([]);
    const frozen = await plan({ head: [], base: [FROZEN], logins });
    expect(problems(frozen)).toEqual(["warning removed-worker-exists"]);
    expect(frozen.ops).toEqual([]);
  });

  it("lets the file go once the Worker is gone", async () => {
    f.workers.shift();
    expect(await plan({ head: [], base: [SITE] })).toMatchObject({ ops: [], diagnostics: [] });
  });
});

describe("the delete guard", () => {
  const names = (n: number) => Array.from({ length: n }, (_, i) => `h${i}.example.com`);
  const attached = (n: number) => {
    for (const h of names(n)) f.attach("site-web", h);
    return [site({ "/": ["staff"] }, { hostnames: names(n) })];
  };

  it("is an error above max_worker_deletes, naming the count, the limit and the setting", async () => {
    const p = await plan({ head: [EMPTY], base: attached(6) });
    expect(problems(p)).toEqual(["error worker-delete-guard"]);
    expect(p.diagnostics[0]!.message).toMatch(/\b6\b.*max_worker_deletes=5.*cloudflare\.guards\.max_worker_deletes in account\.yaml/);
  });

  it("allows as many as the limit", async () => {
    const p = await plan({ head: [EMPTY], base: attached(5) });
    expect(p.diagnostics).toEqual([]);
    expect(p.ops).toHaveLength(5);
  });

  /** Login deletes at these places, as the stub login planner returns them. */
  const deletes = (keys: string[], over: Partial<PlanOp> = {}) => stub({ ops: keys.map((k) => login("delete", k, over)) });
  const leftovers = (n: number) => Array.from({ length: n }, (_, i) => `old${i}.example.com`);
  const actions = (p: ModulePlan) => ({ delete: p.ops.filter((o) => o.action === "delete").length, report: p.ops.filter((o) => o.action === "report").length });

  it("counts the logins a pull request makes unneeded together with its detaches", async () => {
    const base = attached(3);
    const p = await plan({ head: [EMPTY], base, logins: deletes(names(3)) });
    expect(problems(p)).toEqual(["error worker-delete-guard"]);
  });

  it.each<[string, WorkerFile[], WorkerFile[], string[]]>([
    ["path rules that went", [site({ "/": ["staff"] })], [site({ "/": ["staff"], "/A/": ["staff"], "/b": ["staff"], "/c": ["everyone"] })], ["/a", "/b", "/c"].map((x) => WWW + x)],
    ["a root that became open", [site({ "/": ["everyone"] })], [site({ "/": ["staff"] })], [WWW]],
    ["a hostname that left the files", [EMPTY], [site({ "/": ["staff"], "/a": ["staff"] })], [WWW, `${WWW}/a`]],
    ["a Worker's file that was removed", [], [EMPTY], ["site-web.team.workers.dev"]],
  ])("counts %s as caused by the pull request", async (_, head, base, keys) => {
    if (!head.length) f.workers.shift();
    f.addWorker("filler");
    const more = Array.from({ length: 6 - keys.length }, (_x, i) => `h${i}.example.com`);
    const filler = (hostnames: string[]) => worker({ name: "filler", hostnames, access: [{ pattern: "*", rules: [{ path: "/", who: ["staff"] }] }] });
    const p = await plan({ head: [...head, filler([])], base: [...base, filler(more)], logins: deletes([...keys, ...more]) });
    expect(problems(p)).toEqual(["error worker-delete-guard"]);
  });

  it("never fails on leftover logins: it reports them and asks an admin", async () => {
    f.attach("site-web", WWW);
    for (const base of [[SITE], undefined, [FROZEN]]) {
      const p = await plan({ head: [SITE], base, logins: deletes(leftovers(6)) });
      expect(p.diagnostics).toEqual([{ level: "warning", code: "worker-leftover-logins", message: expect.stringMatching(/\b6\b.*max_worker_deletes=5/) }]);
      expect(actions(p)).toEqual({ delete: 0, report: 6 });
      expect(p.ops[0]).toMatchObject({ heldAction: "delete", reason: expect.stringContaining("stub") });
    }
  });

  it("still makes the caused removals when only the leftovers go over the limit", async () => {
    const p = await plan({ head: [EMPTY], base: attached(2), logins: deletes(leftovers(5), { worker: undefined }) });
    expect(problems(p)).toEqual(["warning worker-leftover-logins"]);
    expect(actions(p)).toEqual({ delete: 2, report: 5 });
    expect(p.ops.filter((o) => o.action === "delete").map((o) => o.key)).toEqual(names(2));
  });

  it("deletes leftovers as usual within the limit", async () => {
    const p = await plan({ head: [EMPTY], base: [EMPTY], logins: deletes(leftovers(5)) });
    expect(p.diagnostics).toEqual([]);
    expect(actions(p)).toEqual({ delete: 5, report: 0 });
  });

  it("counts a second login of a place the head still wants as a leftover", async () => {
    f.attach("site-web", WWW);
    const file = site({ "/": ["staff"] });
    const p = await plan({ head: [file], base: [file], logins: deletes(Array(6).fill(WWW)) });
    expect(problems(p)).toEqual(["warning worker-leftover-logins"]);
  });

  it("does not count a frozen Worker's, which apply skips", async () => {
    expect((await plan({ head: [worker({ frozen: true })], base: attached(6) })).diagnostics).toEqual([]);
  });
});

describe("joining the login planner", () => {
  it("tells it what is being detached and the level of a problem", async () => {
    f.attach("site-web", WWW);
    let seen: LoginInput | undefined;
    const head = [worker({ hostnames: ["new.example.com"] }), worker({ name: "other" }), worker({ name: "third", frozen: true })];
    f.addWorker("third");
    await plan({ head, base: [SITE], logins: (i) => ((seen = i), noLogins(i)) });
    expect([...seen!.detaching]).toEqual([WWW]);
    expect(seen!.level("site-web")).toBe("warning");
    expect(seen!.level("site-web", "new.example.com")).toBe("error");
    expect(seen!.level("site-web", "NEW.example.com")).toBe("error");
    // Not a hostname this pull request adds (the Worker's workers.dev name, say).
    expect(seen!.level("site-web", "site-web.team.workers.dev")).toBe("warning");
    expect(seen!.level("other")).toBe("error");
    expect(seen!.level("third")).toBe("warning");
  });

  it("makes the attach wait for the hostname's logins, and orders by phase", async () => {
    const create = login("create", WWW);
    const p = await plan({ head: [SITE], logins: stub({ ops: [login("delete", "old.example.com"), create], unchanged: 2, waitFor: new Map([[WWW, [`access-app ${WWW}`]]]) }) });
    expect(opKeys(p)).toEqual([`create access-app ${WWW}`, `create worker-domain ${WWW}`, "delete access-app old.example.com"]);
    expect(deps(p.ops[1])).toEqual([`access-app ${WWW}`]);
    expect(p.unchanged).toBe(2);
    expect(p.ops[1]!.pending).toBeUndefined();
  });

  it("makes a move wait too", async () => {
    f.attach("site-web", WWW);
    const logins = stub({ ops: [login("create", WWW, { worker: "other" })], waitFor: new Map([[WWW, [`access-app ${WWW}`]]]) });
    const p = await plan({ head: [worker({ name: "other", hostnames: [WWW] }), EMPTY], base: [SITE], logins });
    expect(deps(p.ops.find((o) => o.kind === "worker-domain"))).toEqual([`access-app ${WWW}`]);
  });

  // The engine leaves pending ops out of the apply, and apply blocks an op whose dep it wasn't given.
  it("leaves the attach pending while one of its logins is", async () => {
    const logins = stub({ ops: [login("create", WWW, { pending: true })], waitFor: new Map([[WWW, [`access-app ${WWW}`]]]) });
    const p = await plan({ head: [SITE], logins });
    expect(p.ops.map((o) => o.pending)).toEqual([true, true]);
  });

  it("drops every op of a Worker either planner holds", async () => {
    const problem = { level: "warning", code: "worker-access-unresolved", message: "stub" } as const;
    const own = login("create", WWW);
    const { worker: _, ...previews } = login("create", "all previews");
    const byLogins = await plan({ head: [SITE], logins: stub({ ops: [own, previews], held: new Set(["site-web"]), diagnostics: [problem] }) });
    expect(opKeys(byLogins)).toEqual(["create access-app all previews"]);
    expect(byLogins.diagnostics).toEqual([problem]);

    record("A");
    const byHostnames = await plan({ head: [SITE], logins: stub({ ops: [own, previews] }) });
    expect(opKeys(byHostnames)).toEqual(["create access-app all previews"]);
  });

  it("never deletes a login whose detach was dropped, whichever Worker the login names", async () => {
    f.attach("site-web", WWW);
    const ids = { phase: String(PHASE.remove), deps: JSON.stringify([`worker-domain ${WWW}`]) };
    const logins = stub({ ops: [login("delete", WWW, { worker: "other", ids })], held: new Set(["site-web"]) });
    expect((await plan({ head: [EMPTY], base: [SITE], logins })).ops).toEqual([]);
  });

  it("does not call a held Worker's hostname detached", async () => {
    f.attach("site-web", WWW);
    f.attach("site-web", "p.example.com", { enabled: false, previews_enabled: true });
    let seen: LoginInput | undefined;
    const p = await plan({ head: [EMPTY], base: [SITE], logins: (i) => ((seen = i), noLogins(i)) });
    expect(seen!.detaching.size).toBe(0);
    expect(p.ops).toEqual([]);
  });
});

describe("a change its Worker's problem holds back", () => {
  const taken = () => record("CNAME", "new.example.com");
  const withNew = (over: Partial<WorkerFile> = {}) => worker({ hostnames: ["new.example.com"], ...over });

  it("is an error naming the warning to fix, on the pull request only", async () => {
    f.attach("site-web", WWW);
    taken();
    const base = [withNew({ hostnames: ["new.example.com", WWW] })];
    const p = await plan({ head: [withNew()], base });
    expect(problems(p)).toEqual(["warning hostname-taken", "error worker-change-held"]);
    expect(p.diagnostics[1]).toMatchObject({ file: "workers/site-web.yaml", message: expect.stringMatching(/www\.example\.com.*hostname-taken/) });
    expect(p.ops).toEqual([]);
    // Merged, and without a base.
    for (const later of [[withNew()], undefined]) expect(problems(await plan({ head: [withNew()], base: later }))).toEqual(["warning hostname-taken"]);
  });

  it.each<[string, () => void]>([
    ["an attach", () => {}],
    ["a move", () => f.attach("other", WWW)],
  ])("is an error for %s too, only on the pull request that asks for it", async (_what, set) => {
    set();
    taken();
    const other = (hostnames: string[]) => worker({ name: "other", hostnames });
    const head = [withNew({ hostnames: ["new.example.com", WWW] }), other([])];
    const base = [withNew(), other(f.domains.length ? [WWW] : [])];
    const p = await plan({ head, base });
    expect(problems(p)).toEqual(["warning hostname-taken", "error worker-change-held"]);
    expect(p.diagnostics[1]!.message).toMatch(/www\.example\.com.*hostname-taken/);
    expect(p.ops.filter((o) => o.worker === "site-web")).toEqual([]);
    for (const later of [head, undefined]) expect(problems(await plan({ head, base: later })).filter((x) => x.startsWith("error"))).toEqual([]);
    const frozen = [withNew({ hostnames: ["new.example.com", WWW], frozen: true }), other([])];
    expect(problems(await plan({ head: frozen, base })).filter((x) => x.startsWith("error"))).toEqual([]);
  });

  it("names a login problem too", async () => {
    f.attach("site-web", WWW);
    const problem = { level: "warning", code: "worker-access-unresolved", message: "stub", file: "workers/site-web.yaml" } as const;
    const logins = stub({ held: new Set(["site-web"]), diagnostics: [{ ...problem, code: "worker-login-kept" }, problem] });
    const held = (await plan({ head: [EMPTY], base: [SITE], logins })).diagnostics.find((d) => d.code === "worker-change-held")!;
    expect(held.message).toContain("worker-access-unresolved");
    expect(held.message).not.toContain("worker-login-kept");
  });

  it("adds nothing to an error, or to a file that is frozen now", async () => {
    f.attach("site-web", WWW);
    expect(problems(await plan({ head: [], base: [SITE] }))).toEqual(["error removed-worker-exists"]);
    taken();
    const base = [withNew({ hostnames: ["new.example.com", WWW] })];
    expect(problems(await plan({ head: [withNew({ frozen: true })], base }))).toEqual(["warning hostname-taken"]);
  });
});

describe("a Worker whose workers.dev name Cloudflare doesn't say", () => {
  const without = async (head: WorkerFile[], base?: WorkerFile[]) => {
    const desired = desiredWith({ workers: head, ...(base ? { base } : {}) });
    const observed = await observeWorkers(ctxFor(f), desired);
    delete observed.workers[0]!.devHost;
    return planWorkers(desired, observed, "check");
  };

  it("holds only itself, and keeps a login that may be on its name", async () => {
    f.ownLogin("site-web.team.workers.dev");
    const head = [SITE, worker({ name: "other", hostnames: ["o.example.com"] })];
    const p = await without(head);
    expect(problems(p)).toEqual(["warning worker-no-dev-name"]);
    expect(p.ops.map((o) => [o.worker, o.key])).toEqual([["other", "other.team.workers.dev"], ["other", "o.example.com"]]);
    expect(problems(await without(head, []))).toContain("error worker-no-dev-name");
  });

  it("is skipped without a file, and its login is kept", async () => {
    f.ownLogin("site-web.team.workers.dev");
    f.ownLogin("other.team.workers.dev");
    const p = await without([worker({ name: "other" })]);
    expect(problems(p)).toEqual(["warning worker-login-kept"]);
    expect(p.ops).toEqual([]);
  });
});
