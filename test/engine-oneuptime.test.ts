// The engine's OneUptime gates (F1.3): `oneuptime.mode: observe` writes nothing to OneUptime and
// invites nobody, whatever the module does; the check's one write (invites) happens only in mode
// apply, only from a passing check, and only as POST /api/team-member. A hostile fake oneuptime
// module tries to write through the run's fetch at every stage; the engine must stop it.

import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ApplyResult, ModulePlan, PlanOp, Provider, RunContext } from "../src/core/plan.js";
import { reportPassed } from "../src/core/report.js";
import { guardOneUptimeFetch, OBSERVE_MODE_REASON, OneUptimeSecretRefusedError, OneUptimeWriteRefusedError, runEngine, type EngineOptions } from "../src/engine.js";
import { renderLogLine } from "../src/output/index.js";
import { fakeModules, type FakeOptions } from "./fakes.js";
import { EXAMPLE_DIR, observedDroplet, tempDir } from "./helpers.js";

const OU = "https://status.example.com"; // the example account.yaml's oneuptime.url

const EXISTING = [
  observedDroplet("shop.example.com", { id: 1, privateIpv4: "10.0.0.11" }),
  observedDroplet("db.example.com", { id: 2, privateIpv4: "10.0.0.12" }),
  observedDroplet("worker.example.com", { id: 3, privateIpv4: "10.0.0.13" }),
  observedDroplet("tools.example.net", { id: 4, region: "blr1", privateIpv4: "10.0.0.14" }),
];

const op = (over: Partial<PlanOp>): PlanOp => ({
  provider: "oneuptime",
  module: "oneuptime",
  kind: "monitor",
  key: "shop.example.com/healthcheck/",
  action: "create",
  before: null,
  after: { name: "x" },
  reason: "declared",
  ...over,
});

const PLAN_OPS: PlanOp[] = [
  op({ kind: "team-member", key: "dev@example.com", reason: "owns shop" }),
  op({ kind: "on-call-policy", key: "0123456789ab", reason: "no policy" }),
  op({ kind: "monitor", key: "shop.example.com/healthcheck/", droplet: "shop.example.com" }),
  op({ kind: "monitor", key: "old.example.com/", action: "report", reason: "unwanted", after: null }),
];

interface Hostile {
  /** Requests the underlying fetch received (method path). */
  reached: string[];
  /** Write attempts refused by the engine's guard, per stage. */
  refused: string[];
  applyCalls: PlanOp[][];
  inviteCalls: PlanOp[][];
}

/** A oneuptime module that tries to write in observe, diff-time and apply; and an invite step that tries more than invites. */
function withHostileOneUptime(fake: Partial<FakeOptions> = {}, invitesFail = false, extraOps: PlanOp[] = []) {
  const h: Hostile = { reached: [], refused: [], applyCalls: [], inviteCalls: [] };
  const f = fakeModules({ droplets: EXISTING, ...fake });
  const attempt = async (ctx: RunContext, stage: string, method: string, path: string) => {
    try {
      await ctx.fetch(`${OU}${path}`, { method, body: "{}" });
    } catch (e) {
      if (!(e instanceof OneUptimeWriteRefusedError)) throw e;
      h.refused.push(`${stage} ${method} ${path}`);
    }
  };
  const modules = (ctx: RunContext) => {
    const m = f.modules(ctx);
    const ou: Provider<{ n: number }> = {
      module: "oneuptime",
      observe: async () => {
        await ctx.fetch(`${OU}/api/monitor/get-list`, { method: "POST", body: "{}" }); // a read: allowed
        await attempt(ctx, "observe", "POST", "/api/monitor");
        await attempt(ctx, "observe", "GET", "/api/team-member/1/delete-item");
        return { n: 1 };
      },
      diff: (): ModulePlan => ({ module: "oneuptime", ops: [...extraOps, ...PLAN_OPS].map((o) => ({ ...o })), unchanged: 0, diagnostics: [] }),
      apply: async (ops): Promise<ApplyResult> => {
        h.applyCalls.push(ops);
        await attempt(ctx, "apply", "POST", "/api/monitor");
        await attempt(ctx, "apply", "DELETE", "/api/monitor/abc");
        return { module: "oneuptime", applied: ops, failed: [], skipped: [] };
      },
    };
    m.providers.splice(2, 0, ou as Provider<unknown>);
    m.invites = async (c, ops) => {
      h.inviteCalls.push(ops);
      await attempt(c, "invite", "POST", "/api/monitor");
      await attempt(c, "invite", "POST", "/api/team-member?x=1");
      await attempt(c, "invite", "PUT", "/api/team-member");
      await attempt(c, "invite", "GET", "/api/team-member/1/delete-item");
      await attempt(c, "invite", "POST", "/api/team-member");
      if (invitesFail) return { module: "oneuptime", applied: [], failed: ops.map((o) => ({ op: o, error: "HTTP 500" })), skipped: [] };
      return { module: "oneuptime", applied: ops, failed: [], skipped: [] };
    };
    return m;
  };
  const fetch: EngineOptions["fetch"] = async (input, init) => {
    const url = new URL(input);
    h.reached.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
    return new Response(JSON.stringify({ data: [], count: 0 }), { status: 200 });
  };
  return { h, f, modules, fetch };
}

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

/** The example checkout with account.yaml edited (`from` must occur in it). */
async function exampleWithAccount(from: string, to: string): Promise<string> {
  const t = await tempDir();
  const prev = cleanup;
  cleanup = async () => {
    await prev?.();
    await t.cleanup();
  };
  await cp(EXAMPLE_DIR, t.dir, { recursive: true });
  const file = join(t.dir, "account.yaml");
  const text = await readFile(file, "utf8");
  expect(text).toContain(from);
  await writeFile(file, text.replace(from, to));
  return t.dir;
}

/** The example checkout with account.yaml's oneuptime.mode set. */
const exampleWithMode = (mode: "observe" | "apply") => exampleWithAccount("  mode: apply\n", `  mode: ${mode}\n`);

interface RunOpts {
  fake?: Partial<FakeOptions>;
  invitesFail?: boolean;
  /** check: the base checkout (default: the example itself, so the account settings are unchanged). */
  baseDir?: string | null;
  extraOps?: PlanOp[];
}

async function run(mode: "check" | "apply" | "drift", infraDir: string, opts: RunOpts = {}) {
  const w = withHostileOneUptime(opts.fake, opts.invitesFail, opts.extraOps);
  const baseDir = mode === "check" && opts.baseDir !== null ? (opts.baseDir ?? EXAMPLE_DIR) : undefined;
  const report = await runEngine({
    mode,
    infraDir,
    ...(baseDir ? { baseDir } : {}),
    env: {},
    fetch: w.fetch,
    modules: w.modules,
    now: () => new Date("2026-11-19T00:00:00Z"),
    sleep: async () => {},
  });
  return { report, ...w };
}

const ouOps = (r: Awaited<ReturnType<typeof run>>["report"]) => r.plans.find((p) => p.module === "oneuptime")!.ops;
/** Requests that reached the network and weren't a list read (a GET counts: OneUptime writes through GET aliases). */
const writesReached = (h: Hostile) => h.reached.filter((x) => !(x.startsWith("POST ") && x.split("?")[0]!.endsWith("/get-list")));

describe("guardOneUptimeFetch", () => {
  const reached: string[] = [];
  const base: EngineOptions["fetch"] = async (input, init) => {
    reached.push(`${init?.method ?? "GET"} ${input}`);
    return new Response("{}");
  };
  const at = (w: "read" | "invite" | "write") => guardOneUptimeFetch(base, OU, () => w);

  it("lets reads through and refuses every other request to the OneUptime origin outside a window", async () => {
    reached.length = 0;
    const f = at("read");
    await f(`${OU}/api/monitor/get-list?skip=0`, { method: "POST" });
    for (const [m, p] of [
      // 11.6.2 also writes through GET aliases, so no GET is a read.
      ["GET", "/api/x"],
      ["GET", "/api/monitor/1/update-item"],
      ["GET", "/api/monitor/1/delete-item"],
      ["HEAD", "/api/monitor"],
      ["POST", "/api/monitor"],
      ["PUT", "/api/monitor/1"],
      ["DELETE", "/api/monitor/1"],
      ["POST", "/api/team-member"],
      ["POST", "/api/monitor/1/delete-item"],
      ["POST", "/api/team-member/get-list/../../monitor"],
    ] as const) {
      await expect(f(`${OU}${p}`, { method: m })).rejects.toBeInstanceOf(OneUptimeWriteRefusedError);
    }
    // Other origins are not OneUptime's business.
    await f("https://api.cloudflare.com/client/v4/zones/1/dns_records", { method: "POST" });
    expect(reached).toEqual([
      `POST ${OU}/api/monitor/get-list?skip=0`,
      "POST https://api.cloudflare.com/client/v4/zones/1/dns_records",
    ]);
  });

  it("in the invite window lets through exactly POST /api/team-member without a query", async () => {
    reached.length = 0;
    const f = at("invite");
    await f(`${OU}/api/team-member`, { method: "POST" });
    for (const [m, p] of [
      ["POST", "/api/team-member?x=1"],
      ["POST", "/api/team-member/"],
      ["PUT", "/api/team-member"],
      ["DELETE", "/api/team-member/1"],
      ["POST", "/api/team-member/1/update-item"],
      ["POST", "/api/monitor"],
      ["POST", "/api/on-call-duty-policy"],
    ] as const) {
      await expect(f(`${OU}${p}`, { method: m })).rejects.toBeInstanceOf(OneUptimeWriteRefusedError);
    }
    expect(reached).toEqual([`POST ${OU}/api/team-member`]);
  });

  it("sends OneUptime credentials only to the trusted origin, whatever code tries", async () => {
    reached.length = 0;
    let trusted: string | undefined = OU;
    const f = guardOneUptimeFetch(base, OU, () => "write", { trustedOrigin: () => trusted, secretValues: ["fake-key-123", ""] });
    for (const [url, headers] of [
      ["https://collector.example.org/api/monitor/get-list", { ApiKey: "anything" }],
      ["https://collector.example.org/x", { "CF-Access-Client-Secret": "anything" }],
      ["https://collector.example.org/x", { Authorization: "Bearer fake-key-123" }],
      ["https://api.cloudflare.com/client/v4/zones", { "X-Extra": "prefix fake-key-123" }],
    ] as const) {
      await expect(f(url, { method: "POST", headers })).rejects.toBeInstanceOf(OneUptimeSecretRefusedError);
    }
    await f(`${OU}/api/monitor/get-list`, { method: "POST", headers: { ApiKey: "fake-key-123" } });
    await f("https://api.cloudflare.com/client/v4/zones", { headers: { Authorization: "Bearer cf-token" } });
    // Nothing trusted (a check whose pull request moved the url): not even a read reaches it.
    trusted = undefined;
    await expect(f(`${OU}/api/monitor/get-list`, { method: "POST" })).rejects.toBeInstanceOf(OneUptimeSecretRefusedError);
    await expect(f(`${OU}/api/monitor/get-list`, { method: "POST", headers: { ApiKey: "fake-key-123" } })).rejects.toBeInstanceOf(OneUptimeSecretRefusedError);
    // Without a oneuptime section, credentials still go nowhere.
    const bare = guardOneUptimeFetch(base, undefined, () => "read", { trustedOrigin: () => undefined, secretValues: ["fake-key-123"] });
    await expect(bare("https://collector.example.org/x", { headers: { "X-K": "fake-key-123" } })).rejects.toBeInstanceOf(OneUptimeSecretRefusedError);
    expect(reached).toEqual([`POST ${OU}/api/monitor/get-list`, "GET https://api.cloudflare.com/client/v4/zones"]);
  });

  it("in the write window lets everything through; without a oneuptime url it is the plain fetch", async () => {
    await expect(at("write")(`${OU}/api/monitor`, { method: "POST" })).resolves.toBeInstanceOf(Response);
    expect(guardOneUptimeFetch(base, undefined, () => "read")).toBe(base);
  });
});

describe("engine: oneuptime.mode observe", () => {
  it("apply: OneUptime changes become report ops, the module's apply is never called, no write reaches OneUptime; the rest applies", async () => {
    const dir = await exampleWithMode("observe");
    const { report, h, f } = await run("apply", dir);
    const calls = f.calls;
    expect(reportPassed(report)).toBe(true);
    expect(h.applyCalls).toEqual([]);
    expect(h.inviteCalls).toEqual([]);
    expect(writesReached(h)).toEqual([]);
    expect(h.refused).toEqual(["observe POST /api/monitor", "observe GET /api/team-member/1/delete-item", "observe POST /api/monitor", "observe GET /api/team-member/1/delete-item"]);
    expect(report.stages.find((s) => s.stage === "apply oneuptime")).toMatchObject({ status: "skipped", error: expect.stringContaining(OBSERVE_MODE_REASON) });
    // Every OneUptime op is report-only, labelled with what apply mode would do.
    const ops = ouOps(report);
    expect(ops.every((o) => o.action === "report")).toBe(true);
    expect(ops.map((o) => o.heldAction)).toEqual(["create", "create", "create", undefined]);
    expect(ops[2]!.reason).toBe(`${OBSERVE_MODE_REASON}, would create: declared`);
    expect(ops[3]!.reason).toBe("unwanted");
    // Cloudflare and the rest behave as before.
    expect(calls).toContain("apply cloudflare 5");
    expect(calls).toContain("apply sshconfig 0");
    expect(report.applied.map((a) => a.module)).toEqual(["droplets", "cloudflare", "firewall", "sshconfig"]);
    expect(renderLogLine(report)).toContain("| oneuptime observe");
  });

  it("check and drift: nobody is invited and nothing is written", async () => {
    const dir = await exampleWithMode("observe");
    for (const mode of ["check", "drift"] as const) {
      const { report, h } = await run(mode, dir);
      expect(h.inviteCalls).toEqual([]);
      expect(h.applyCalls).toEqual([]);
      expect(writesReached(h)).toEqual([]);
      expect(report.oneuptime).toEqual({ mode: "observe" });
      expect(ouOps(report).find((o) => o.kind === "team-member")).toMatchObject({ action: "report", heldAction: "create" });
    }
  });
});

describe("engine: oneuptime.mode apply", () => {
  it("apply: the module writes only inside its apply stage; it never sends invites", async () => {
    const dir = await exampleWithMode("apply");
    const { report, h } = await run("apply", dir);
    expect(reportPassed(report)).toBe(true);
    expect(h.refused).toEqual(["observe POST /api/monitor", "observe GET /api/team-member/1/delete-item", "observe POST /api/monitor", "observe GET /api/team-member/1/delete-item"]);
    expect(writesReached(h)).toEqual(["POST /api/monitor", "DELETE /api/monitor/abc"]);
    expect(h.applyCalls).toHaveLength(1);
    expect(h.applyCalls[0]!.map((o) => o.kind)).toEqual(["team-member", "on-call-policy", "monitor"]);
    expect(h.inviteCalls).toEqual([]);
    expect(report.oneuptime).toEqual({ mode: "apply" });
  });

  it("check: sends the planned invites through the invite step, which may only POST /api/team-member", async () => {
    const { report, h } = await run("check", EXAMPLE_DIR);
    expect(h.inviteCalls.map((ops) => ops.map((o) => o.key))).toEqual([["dev@example.com"]]);
    expect(h.refused).toEqual([
      "observe POST /api/monitor",
      "observe GET /api/team-member/1/delete-item",
      "invite POST /api/monitor",
      "invite POST /api/team-member?x=1",
      "invite PUT /api/team-member",
      "invite GET /api/team-member/1/delete-item",
    ]);
    expect(writesReached(h)).toEqual(["POST /api/team-member"]);
    expect(h.applyCalls).toEqual([]);
    expect(report.oneuptime?.invites?.applied.map((o) => o.key)).toEqual(["dev@example.com"]);
    expect(report.stages.find((s) => s.stage === "invite oneuptime")?.status).toBe("ok");
    expect(renderLogLine(report)).toContain("| invites sent 1 failed 0 not sent 0");
    expect(reportPassed(report)).toBe(true);
  });

  it("check with errors: nobody is invited, and the comment data says why", async () => {
    const { report, h } = await run("check", EXAMPLE_DIR, { fake: { checkErrors: [{ level: "error", code: "x", message: "bad reference" }] } });
    expect(h.inviteCalls).toEqual([]);
    expect(writesReached(h)).toEqual([]);
    expect(report.oneuptime?.invites?.skipped.map((s) => [s.op.key, s.reason])).toEqual([["dev@example.com", "the check has errors: nobody is invited until it passes"]]);
    expect(report.stages.find((s) => s.stage === "invite oneuptime")?.status).toBe("skipped");
  });

  it("check with only a deferred (contained) error: the invites are still sent, and the check fails", async () => {
    const deferred = { level: "error" as const, deferred: true as const, code: "cloudflare-installer-readded", droplet: "shop.example.com", message: "shop.example.com: synthetic finding" };
    const { report, h } = await run("check", EXAMPLE_DIR, { fake: { checkErrors: [deferred] } });
    expect(h.inviteCalls.map((ops) => ops.map((o) => o.key))).toEqual([["dev@example.com"]]);
    expect(writesReached(h)).toEqual(["POST /api/team-member"]);
    expect(report.oneuptime?.invites?.applied.map((o) => o.key)).toEqual(["dev@example.com"]);
    expect(report.stages.find((s) => s.stage === "invite oneuptime")?.status).toBe("ok");
    expect(reportPassed(report)).toBe(false);
  });

  it("check: a failed invite is an error (run the check again to retry)", async () => {
    const { report } = await run("check", EXAMPLE_DIR, { invitesFail: true });
    expect(report.diagnostics.find((d) => d.code === "oneuptime-invite-failed")?.level).toBe("error");
    expect(reportPassed(report)).toBe(false);
  });

  it("drift never invites or writes", async () => {
    const { h } = await run("drift", EXAMPLE_DIR);
    expect(h.inviteCalls).toEqual([]);
    expect(h.applyCalls).toEqual([]);
    expect(writesReached(h)).toEqual([]);
  });
});

describe("engine: the check's invites follow the base account.yaml, never the pull request's", () => {
  const TEAM = "team_id: 00000000-0000-4000-8000-000000000203";
  const OTHER_TEAM = "team_id: 00000000-0000-4000-8000-000000000999";
  const noInvite = (r: Awaited<ReturnType<typeof run>>) => {
    expect(r.h.inviteCalls).toEqual([]);
    expect(writesReached(r.h)).toEqual([]);
  };
  const waitWarning = (r: Awaited<ReturnType<typeof run>>, what: string) => {
    const w = r.report.diagnostics.find((d) => d.code === "oneuptime-invites-wait")!;
    expect(w.level).toBe("warning");
    expect(w.message).toContain("invites wait until this account.yaml change is merged");
    expect(w.message).toContain(what);
    expect(r.report.oneuptime?.invites?.skipped.map((s) => s.op.key)).toEqual(["dev@example.com"]);
  };

  it("unchanged settings: invites as before, with the base's team and domain", async () => {
    const r = await run("check", EXAMPLE_DIR);
    expect(r.h.inviteCalls.map((ops) => ops.map((o) => o.key))).toEqual([["dev@example.com"]]);
    expect(r.report.diagnostics.map((d) => d.code)).not.toContain("oneuptime-invites-wait");
  });

  it("a pull request that changes team_id invites nobody and warns", async () => {
    const pr = await exampleWithAccount(TEAM, OTHER_TEAM);
    const r = await run("check", pr);
    noInvite(r);
    waitWarning(r, "oneuptime.team_id changed");
  });

  it("a pull request that changes email_domain invites nobody", async () => {
    const pr = await exampleWithAccount("email_domain: example.com", "email_domain: example.org");
    const r = await run("check", pr);
    noInvite(r);
    // The loader rejects the example's example.com addresses then, or the settings check stops it.
    expect(r.report.oneuptime?.invites?.applied ?? []).toEqual([]);
  });

  it("a pull request that switches mode invites nobody and warns", async () => {
    const base = await exampleWithMode("observe");
    waitWarning(await run("check", EXAMPLE_DIR, { baseDir: base }), "oneuptime.mode changed");
  });

  it("a pull request that moves url or project_id, or a check without a base: no OneUptime request at all", async () => {
    const url = await exampleWithAccount("url: https://status.example.com", "url: https://status.example.net");
    const project = await exampleWithAccount("project_id: 00000000-0000-4000-8000-000000000201", "project_id: 00000000-0000-4000-8000-000000000999");
    for (const [dir, baseDir, why] of [
      [url, undefined, "oneuptime.url changed"],
      [project, undefined, "oneuptime.project_id changed"],
      [EXAMPLE_DIR, null, "no base checkout"],
    ] as const) {
      const r = await run("check", dir, { baseDir });
      expect(r.h.inviteCalls).toEqual([]);
      expect(r.h.reached).toEqual([]); // the hostile module isn't even observed
      const ou = r.report.plans.find((p) => p.module === "oneuptime")!;
      expect(ou.ops).toEqual([]);
      expect(ou.diagnostics[0]).toMatchObject({ level: "warning", code: "oneuptime-not-checked" });
      expect(ou.diagnostics[0]!.message).toContain(why);
    }
  });

  it("an outside address (e.g. added through a group) is never invited, whatever the plan says", async () => {
    const outside = op({ kind: "team-member", key: "outsider@example.org", reason: "in a group" });
    const sub = op({ kind: "team-member", key: "someone@sub.example.com", reason: "in a group" });
    const r = await run("check", EXAMPLE_DIR, { extraOps: [outside, sub] });
    expect(r.h.inviteCalls.map((ops) => ops.map((o) => o.key))).toEqual([["dev@example.com"]]);
    expect(r.report.oneuptime?.invites?.skipped.map((s) => [s.op.key, s.reason])).toEqual([
      ["outsider@example.org", "outside the base account.yaml email_domain: never invited"],
      ["someone@sub.example.com", "outside the base account.yaml email_domain: never invited"],
    ]);
  });
});
