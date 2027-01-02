// The order of login changes (logins.ts), planned and applied together: whichever call fails, and
// after every single write, no path lets in more than its old file or its new one does, and none is
// opened to everyone while the hostname is still on the Worker it moves from.

import { describe, expect, it } from "vitest";
import type { AccessApp } from "../../src/cloudflare/types.js";
import type { WorkerFile } from "../../src/core/model.js";
import type { ModulePlan } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import { applyWorkers } from "../../src/workers/apply.js";
import { observeWorkers } from "../../src/workers/observe.js";
import { planWorkers } from "../../src/workers/plan.js";
import { CF_TOKEN, ETL_TOKEN } from "../cloudflare/fake.js";
import { type Call, ctxFor, desiredWith, FakeWorkers, site, worker, WORKERS_TOKEN } from "./fake.js";

const WWW = "www.example.com";
const IP = "ip:203.0.113.0/24";
/** The share of the larger set of changes that is tried. */
const SAMPLE = 0.25;
type Rules = Record<string, string[]>;
type Fails = (c: Call) => boolean;

const contains = (base: string, path: string) => base === "" || path === base || path.startsWith(`${base}/`);
/** What the most specific of these places says about the path. */
const nearest = <T>(places: Array<[string, T]>, path: string): T | undefined =>
  places.filter(([p]) => contains(p, path)).sort((a, b) => b[0].length - a[0].length)[0]?.[1];

const allowedBy = (rules: Rules, path: string): string[] => nearest(Object.entries(rules).map(([p, who]) => [p.replace(/\/$/, ""), who]), path)!;

/** Who gets in, in a who-list's words. */
const lets = (a: AccessApp): string[] =>
  (a.policies ?? []).flatMap((p) => {
    if (p.reusable) return ["staff"];
    if (p.decision === "deny") return [];
    return p.include.map((r) => {
      if ("everyone" in r) return "everyone";
      if ("ip" in r) return `ip:${(r.ip as { ip: string }).ip}`;
      return JSON.stringify(r) === JSON.stringify({ service_token: { token_id: ETL_TOKEN } }) ? "token:etl" : JSON.stringify(r);
    });
  });

function liveAccess(f: FakeWorkers, path: string): string[] {
  if (!f.domains.some((d) => d.hostname === WWW && d.enabled)) return [];
  const places = f.apps.filter((a) => a.domain === WWW || a.domain?.startsWith(`${WWW}/`)).map((a): [string, string[]] => [a.domain!.slice(WWW.length), lets(a)]);
  return nearest(places, path) ?? ["everyone"];
}

const within = (who: string[], limit: string[]) => limit.includes("everyone") || who.every((w) => limit.includes(w));

async function run(f: FakeWorkers, head: WorkerFile[], base: WorkerFile[]) {
  const ctx = { ...ctxFor(f, "apply"), secrets: new Secrets({ CF_API_TOKEN: CF_TOKEN, CF_WORKERS_TOKEN: WORKERS_TOKEN }) };
  const desired = desiredWith({ workers: head, base });
  const plan: ModulePlan = planWorkers(desired, await observeWorkers(ctx, desired), "apply");
  return { plan, result: await applyWorkers(ctx, plan.ops) };
}

interface Change {
  from: Rules;
  to: Rules;
  /** The pull request also moves the hostname from site-web to other. */
  move?: boolean;
}

/** Puts `from` live, then applies `to` with the calls `fails` picks failing, checking the access after every call. */
async function change({ from, to, move }: Change, fails: Fails = () => false) {
  const f = new FakeWorkers();
  f.addWorker("site-web");
  f.addWorker("other");
  const old = [worker({ name: "other" }), site(from)];
  expect((await run(f, old, [])).result.failed).toEqual([]);
  f.calls = [];
  f.failWhen((c) => c.method !== "GET" && fails(c));

  const paths = ["", ...new Set([...Object.keys(from), ...Object.keys(to)].filter((p) => p !== "/"))].flatMap((p) => [p, `${p}/page`]);
  const { fetch } = f;
  f.fetch = async (input, init) => {
    const res = await fetch(input, init);
    for (const p of paths) {
      const who = liveAccess(f, p);
      // Until a move is done the old Worker answers: the new file must not have opened it to everyone.
      const early = f.domains[0]?.service === "site-web" && move && who.includes("everyone");
      if (!within(who, allowedBy(from, p)) && (early || !within(who, allowedBy(to, p)))) {
        const calls = f.writes().map((c) => `${c.method} ${c.body?.domain ?? c.path}`);
        throw new Error(`EXPOSED ${p || "/"} to ${who} (${JSON.stringify({ from, to, move })}) after ${calls.join(", ")}`);
      }
    }
    return res;
  };
  const head = move ? [site(to, { name: "other" }), worker()] : [worker({ name: "other" }), site(to)];
  const r = await run(f, head, old);
  // A failed check is thrown into apply, which records it as a failed op.
  expect(r.result.failed.filter((x) => x.error.includes("EXPOSED")).map((x) => x.error)).toEqual([]);
  const refs = r.plan.ops.map((o) => `${o.kind} ${o.key}`);
  for (const o of r.plan.ops) {
    for (const d of JSON.parse(o.ids?.deps ?? "[]") as string[]) {
      const waited = r.plan.ops.filter((_, i) => refs[i] === d);
      expect(waited.length, `${o.key} waits for ${d}`).toBeGreaterThan(0);
      expect(waited.every((w) => w !== o && Number(w.ids!.phase) <= Number(o.ids!.phase))).toBe(true);
    }
  }
  return { f, head, ...r, access: (p: string) => liveAccess(f, p) };
}

const writesTo = (path: string): Fails => (c) => c.body?.domain === WWW + path;
const order = (f: FakeWorkers) => f.writes().map((c) => c.body?.domain ?? c.body?.hostname ?? c.method);

describe("opening a path above one that needs a login", () => {
  const added: Change = { from: { "/": ["staff"] }, to: { "/": ["staff"], "/api": ["everyone"], "/api/admin": ["staff"] } };
  const opened: Change = { from: { "/": ["staff"], "/hooks": ["staff"] }, to: { "/": ["staff"], "/hooks": ["everyone"], "/hooks/admin": ["staff"] } };

  it.each([[added, "/api", "/api/admin"], [opened, "/hooks", "/hooks/admin"]] as const)("builds the deeper login first, and opens nothing without it (%#)", async (c, open, deep) => {
    const ok = await change(c);
    expect(order(ok.f)).toEqual([WWW + deep, WWW + open]);
    expect([ok.access(open), ok.access(deep)]).toEqual([["everyone"], ["staff"]]);

    const bad = await change(c, writesTo(deep));
    expect(bad.result.failed.map((x) => x.op.key)).toEqual([WWW + deep]);
    expect(bad.result.skipped.map((x) => x.op.key)).toEqual([WWW + open]);
    expect([bad.access(open), bad.access(deep)]).toEqual([["staff"], ["staff"]]);
  });
});

it("lets more people in at the root only once a stricter path has its login", async () => {
  const c: Change = { from: { "/": ["staff"] }, to: { "/": ["staff", IP], "/ops": ["staff"] } };
  const ok = await change(c);
  expect(order(ok.f)).toEqual([`${WWW}/ops`, WWW]);
  const bad = await change(c, writesTo("/ops"));
  expect(bad.result.skipped.map((x) => x.op.key)).toEqual([WWW]);
  expect([bad.access(""), bad.access("/ops")]).toEqual([["staff"], ["staff"]]);
});

it("puts an open path up before the login above it, but doesn't hold the login for it", async () => {
  const c: Change = { from: { "/": ["everyone"] }, to: { "/": ["staff"], "/hooks": ["everyone"] } };
  expect(order((await change(c)).f)).toEqual([`${WWW}/hooks`, WWW]);
  expect((await change(c, writesTo("/hooks"))).access("")).toEqual(["staff"]);
});

describe("moving a hostname to another Worker", () => {
  const fails: Fails = (c) => c.method === "PUT" && c.body?.hostname === WWW;

  it("deletes the login only after the move", async () => {
    const c: Change = { from: { "/": ["staff"] }, to: { "/": ["everyone"] }, move: true };
    const ok = await change(c);
    expect(ok.f.domains[0]!.service).toBe("other");
    expect(ok.access("")).toEqual(["everyone"]);
    const bad = await change(c, fails);
    expect(bad.f.domains[0]!.service).toBe("site-web");
    expect(bad.access("")).toEqual(["staff"]);
  });

  it("opens a path only after the move, and puts new logins up before it", async () => {
    const c: Change = { from: { "/": ["staff"] }, to: { "/": ["staff"], "/api": ["everyone"], "/api/admin": ["staff"] }, move: true };
    const ok = await change(c);
    expect(order(ok.f)).toEqual([`${WWW}/api/admin`, WWW, `${WWW}/api`]);
    const domainOp = ok.plan.ops.find((o) => o.kind === "worker-domain")!;
    expect(JSON.parse(domainOp.ids!.deps!)).toEqual([`access-app ${WWW}/api/admin`]);
    expect((await change(c, fails)).access("/api")).toEqual(["staff"]);
    const bad = await change(c, writesTo("/api/admin"));
    expect(bad.f.domains[0]!.service).toBe("site-web");
    expect(bad.access("/api/admin")).toEqual(["staff"]);
  });
});

/** Numbers from 0 up to 1, the same on every run. */
function seeded(seed: number): () => number {
  let x = seed;
  return () => (x = (x * 48271) % 2147483647) / 2147483647;
}

it("holds for changes of three nested paths, whichever call fails, and a second run has nothing to do", async () => {
  // [] lets nobody in. Every pair of files is too slow, so the ones with more than staff and everyone are sampled.
  const lists = [undefined, ["staff"], ["everyone"], [IP], ["token:etl"], []];
  const files: Rules[] = [["staff"], ["everyone"]].flatMap((root) =>
    lists.flatMap((api) => lists.map((admin) => ({ "/": root, ...(api ? { "/api": api } : {}), ...(admin ? { "/api/admin": admin } : {}) }))),
  );
  const isPlain = (rules: Rules) => Object.values(rules).every((who) => who[0] === "staff" || who[0] === "everyone");
  const random = seeded(20261223);
  for (const move of [false, true]) {
    for (const from of files) {
      for (const to of files) {
        if (!(isPlain(from) && isPlain(to)) && random() > SAMPLE) continue;
        const { f, plan, result, head } = await change({ from, to, move });
        expect(result.failed).toEqual([]);
        if (plan.diagnostics.some((d) => d.code === "worker-login-order")) {
          // Two paths share a login, one of them opens and the other changes its list, all while the address moves: that
          // would take a second login, so nothing changes, the move included.
          expect([move, from["/api"]], JSON.stringify([from, to])).toEqual([true, from["/api/admin"]]);
          expect([f.writes(), f.domains.map((d) => d.service)]).toEqual([[], ["site-web"]]);
          continue;
        }
        for (const p of ["", "/api", "/api/admin"]) expect(liveAccess(f, p)).toEqual(allowedBy(to, p));
        const writes = f.writes().length;
        expect((await run(f, head, head)).plan.ops).toEqual([]);
        for (let n = 1; n <= writes; n++) {
          let i = 0;
          await change({ from, to, move }, () => ++i === n);
        }
      }
    }
  }
}, 60_000);
