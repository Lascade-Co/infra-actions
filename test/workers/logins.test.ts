import { beforeEach, describe, expect, it } from "vitest";
import type { AccessApp, AccessPolicy } from "../../src/cloudflare/types.js";
import { KNOWN_AFTER_CREATE } from "../../src/core/constants.js";
import type { DesiredState } from "../../src/core/desired.js";
import type { AccountConfig, WorkerFile } from "../../src/core/model.js";
import type { PlanOp } from "../../src/core/plan.js";
import { applyWorkers } from "../../src/workers/apply.js";
import { workerAppBody } from "../../src/workers/bodies.js";
import { type LoginInput, type LoginPlan, planLogins } from "../../src/workers/logins.js";
import { observeWorkers } from "../../src/workers/observe.js";
import { PHASE } from "../../src/workers/phase.js";
import { desiredFor, FakeCloudflare, STAFF_POLICY, testAccount } from "../cloudflare/fake.js";
import { ctxFor, desiredWith, FakeWorkers, POSTURE, site, worker } from "./fake.js";

const WWW = "www.example.com";
const DEV = "site-web.team.workers.dev";
const protect = testAccount({ protect_worker_previews: true });

type Opts = { head: WorkerFile[]; base?: WorkerFile[]; account?: AccountConfig; detaching?: string[]; level?: LoginInput["level"]; mode?: LoginInput["mode"]; desired?: DesiredState };

async function plan(f: FakeWorkers, o: Opts): Promise<LoginPlan> {
  const desired = o.desired ?? desiredWith({ workers: o.head, ...(o.base ? { base: o.base } : {}), ...(o.account ? { account: o.account } : {}) });
  const observed = await observeWorkers(ctxFor(f), desired);
  return planLogins({ desired, observed, detaching: new Set(o.detaching ?? []), level: o.level ?? (() => "warning"), ...(o.mode ? { mode: o.mode } : {}) });
}

/** Does what the ops say, as apply will, in phase order. */
async function perform(f: FakeWorkers, p: LoginPlan) {
  const { fetch, account } = ctxFor(f);
  const url = `https://api.cloudflare.com/client/v4/accounts/${account.cloudflare.account_id}/access/apps`;
  const headers = { Authorization: "Bearer cf-test-token-value" };
  const method = { create: "POST", update: "PUT", delete: "DELETE", report: "" };
  for (const op of [...p.ops].sort((a, b) => Number(a.ids!.phase) - Number(b.ids!.phase))) {
    if (op.action === "report") continue;
    const r = await fetch(op.action === "create" ? url : `${url}/${op.ids!.id}`, { method: method[op.action], headers, ...(op.after ? { body: JSON.stringify(op.after) } : {}) });
    expect(r.status).toBe(200);
  }
}

const opKeys = (p: LoginPlan) => p.ops.map((o) => `${o.action} ${o.kind} ${o.key}`);
const op = (p: LoginPlan, action: string, key: string): PlanOp => {
  const found = p.ops.filter((o) => o.action === action && o.key === key);
  expect(found).toHaveLength(1);
  return found[0]!;
};
const deps = (o: PlanOp): string[] => JSON.parse(o.ids?.deps ?? "[]");
const phase = (o: PlanOp) => Number(o.ids!.phase);
const diag = (p: LoginPlan) => p.diagnostics.map((d) => `${d.level} ${d.code}`);
const handMade = (over: Partial<AccessApp>): AccessApp => ({ id: "hand-1", name: "By hand", type: "self_hosted", policies: [], ...over });

let f: FakeWorkers;
beforeEach(() => {
  f = new FakeWorkers();
  f.addWorker("site-web");
});

describe("logins of a Worker's hostnames", () => {
  it("in cloudflare.warp_zones, a preflight gets past a login on the whole address; the workers.dev login is as ever", async () => {
    const head = [site({ "/": ["staff"], "/hooks": ["token:etl"] })];
    const p = await plan(f, { head, base: [], account: testAccount({ warp_zones: ["example.com"] }) });
    const flag = (key: string) => (op(p, "create", key).after as { options_preflight_bypass?: boolean }).options_preflight_bypass;
    expect([WWW, `${WWW}/hooks`, DEV].map(flag)).toEqual([true, false, undefined]);
    expect(JSON.stringify((await plan(f, { head, base: [] })).ops)).not.toContain("preflight");
  });

  describe("outside cloudflare.login_zones", () => {
    const account = testAccount({ login_zones: ["example.net"] });
    const head = [site({ "/": ["everyone"], "/ops": ["staff"], "/team": ["admins"] })];
    const enrol = (include: AccessPolicy["include"] = [{ email_domain: { domain: "example.com" } }]) => f.apps.push({ id: "enrol", type: "warp", policies: [{ name: "who may enrol", decision: "allow", include }] });

    it("staff get in by their device, without a page; a group keeps it, and so does the workers.dev name", async () => {
      enrol();
      const p = await plan(f, { head, base: [], account });
      expect(op(p, "create", `${WWW}/ops`).after).toMatchObject({ service_auth_401_redirect: true, options_preflight_bypass: true, policies: [{ decision: "non_identity", include: [{ device_posture: { integration_uid: POSTURE } }], precedence: 1 }] });
      expect(op(p, "create", `${WWW}/ops`).after).not.toHaveProperty("allow_authenticate_via_warp");
      expect(op(p, "create", `${WWW}/team`).after).toMatchObject({ service_auth_401_redirect: false, allow_authenticate_via_warp: true });
      expect(op(p, "create", DEV).after).toMatchObject({ policies: [{ id: STAFF_POLICY }] });
      await perform(f, p);
      expect((await plan(f, { head, base: head, account })).ops).toEqual([]);
    });

    const apply = (p: LoginPlan) => applyWorkers(ctxFor(f, "apply"), p.ops);

    it("no login starts without a page, or loses it, while its address isn't on WARP at that moment", async () => {
      enrol();
      const created = await apply(await plan(f, { head, base: [], account }));
      expect(created.failed).toMatchObject([{ op: { key: `${WWW}/ops` }, error: expect.stringContaining("isn't on the WARP include list") }]);
      expect(f.apps.some((a) => a.domain === `${WWW}/ops`)).toBe(false);

      await perform(f, await plan(f, { head, base: [] }));
      const loses = await plan(f, { head, base: head, account });
      await apply(loses);
      const ops = () => f.apps.find((a) => a.domain === `${WWW}/ops`)!;
      expect(ops().policies).toMatchObject([{ id: STAFF_POLICY }]);
      f.include.push({ host: `*.${WWW.split(".").slice(1).join(".")}` });
      expect((await apply(loses)).failed).toEqual([]);
      expect(ops().service_auth_401_redirect).toBe(true);

      // One that has no page already takes other changes, or someone couldn't be taken off the list.
      f.include.pop();
      const more = [site({ "/": ["everyone"], "/ops": ["staff", "token:etl"], "/team": ["admins"] })];
      expect((await apply(await plan(f, { head: more, base: head, account }))).failed).toEqual([]);
    });

    it("names the address that loses its page", async () => {
      enrol();
      await perform(f, await plan(f, { head, base: [] }));
      const p = await plan(f, { head, base: head, account });
      expect(p.diagnostics).toMatchObject([{ level: "warning", code: "web-login-page-gone", message: expect.stringContaining(`${WWW}/ops`) }]);
      expect(p.held.size).toBe(0);
    });

    it("an enrolment known to let in more gives the page back and holds nothing; an unreadable one holds the Worker", async () => {
      enrol();
      f.include.push({ host: WWW });
      await apply(await plan(f, { head, base: [], account }));
      f.apps.find((a) => a.type === "warp")!.policies = [{ name: "anyone", decision: "allow", include: [{ everyone: {} }] }];
      const wide = await plan(f, { head, base: head, account, mode: "apply" });
      expect([diag(wide), opKeys(wide), wide.held.size]).toEqual([["warning web-login-enrolment"], [`update access-app ${WWW}/ops`], 0]);
      await apply(wide);
      expect(f.apps.find((a) => a.domain === `${WWW}/ops`)).toMatchObject({ service_auth_401_redirect: false, policies: [{ id: STAFF_POLICY }] });
      expect(diag(await plan(f, { head, base: [], account }))).toEqual(["error web-login-enrolment"]);

      f.apps = [];
      const unread = await plan(f, { head, base: [], account, mode: "apply" });
      expect([diag(unread), unread.ops, [...unread.held]]).toEqual([["warning web-login-enrolment"], [], ["site-web"]]);
      enrol();
      f.posture = [];
      expect(diag(await plan(f, { head, base: [], account }))).toEqual(["warning web-login-held"]);
      // Nobody looks for a Worker without such a login.
      expect(diag(await plan(f, { head: [site({ "/": ["admins"] })], base: [], account }))).toEqual([]);
    });
  });

  it("a public site with a login path", async () => {
    const p = await plan(f, { head: [site({ "/": ["everyone"], "/hooks": ["token:etl"], "/ops": ["staff"] })], base: [] });
    expect(opKeys(p)).toEqual([`create access-app ${WWW}/hooks`, `create access-app ${WWW}/ops`, `create access-app ${DEV}`]);
    expect([...p.waitFor]).toEqual([[WWW, [`access-app ${WWW}/hooks`, `access-app ${WWW}/ops`]]]);
    expect(p.ops.map(phase)).toEqual([PHASE.gate, PHASE.gate, PHASE.gate]);
    expect(p.ops.every((o) => o.worker === "site-web" && o.provider === "cloudflare" && o.module === "workers" && !o.pending)).toBe(true);
    expect(p.diagnostics).toEqual([]);
    expect(op(p, "create", `${WWW}/ops`).after).toEqual({
      name: `infra-sync: worker ${WWW}/ops`,
      type: "self_hosted",
      domain: `${WWW}/ops`,
      app_launcher_visible: false,
      session_duration: "24h",
      allow_authenticate_via_warp: true,
      policies: [{ id: STAFF_POLICY, precedence: 1 }],
    });
    expect(op(p, "create", DEV).after).toMatchObject({ name: `infra-sync: worker ${DEV}`, domain: DEV, policies: [{ id: STAFF_POLICY, precedence: 1 }] });
  });

  it("names every kind of app with the Worker prefix", () => {
    const who = { everyone: false, staff: true, emails: [], ips: [], tokenIds: [] };
    expect(workerAppBody("site", WWW, "/", who, STAFF_POLICY).name).toBe(`infra-sync: worker ${WWW}`);
    expect(workerAppBody("admin", WWW, "/Ops/", who, STAFF_POLICY)).toMatchObject({ name: `infra-sync: worker ${WWW}/Ops/`, domain: `${WWW}/Ops/` });
    expect(workerAppBody("exception", WWW, "/x", { ...who, staff: false, everyone: true }, STAFF_POLICY).name).toBe(`infra-sync: worker ${WWW}/x`);
  });

  it("plans the devHost login while the workers.dev address is off", async () => {
    f.workers[0]!.devOn = false;
    expect(opKeys(await plan(f, { head: [worker()] }))).toEqual([`create access-app ${DEV}`]);
  });

  it("plans no devHost login for a Worker that doesn't exist", async () => {
    f.workers = [];
    expect(opKeys(await plan(f, { head: [site({ "/": ["staff"] })] }))).toEqual([`create access-app ${WWW}`]);
  });

  it("has nothing to do once its ops are applied", async () => {
    const head = [site({ "/": ["staff", "token:etl", "admins"], "/hooks": ["everyone"], "/Api/": ["ip:192.0.2.0/24"] })];
    await perform(f, await plan(f, { head, account: protect }));
    const p = await plan(f, { head, account: protect });
    expect(p).toMatchObject({ ops: [], unchanged: 5, diagnostics: [] });
    expect(p.waitFor.size).toBe(0);
  });

  it("repairs a login edited by hand, keeping its inline policies' ids", async () => {
    const head = [site({ "/": ["token:etl", "staff"] })];
    await perform(f, await plan(f, { head }));
    const app = f.apps.find((a) => a.domain === WWW)!;
    const inline = app.policies!.find((x) => !x.reusable)!;
    inline.include = [{ everyone: {} }];
    Object.assign(inline, { created_at: "2026-12-23T00:00:00Z" });
    const p = await plan(f, { head });
    const o = op(p, "update", WWW);
    expect(p.ops).toHaveLength(1);
    expect(o.ids).toMatchObject({ id: app.id, phase: String(PHASE.gate) });
    const policies = (o.after as any).policies;
    expect(policies[0].id).toBe(inline.id);
    expect((o.before as any).policies[0]).toEqual({ id: inline.id, name: inline.name, decision: "non_identity", include: [{ everyone: {} }], precedence: 1 });
    expect(policies[1]).toEqual({ id: STAFF_POLICY, precedence: 2 });
    expect(p.waitFor.get(WWW)).toEqual([`access-app ${WWW}`]);
  });

  it.each<[string, Partial<AccessApp>]>([
    ["session", { session_duration: "720h" }],
    ["launcher setting", { app_launcher_visible: true }],
  ])("repairs a login whose %s was edited", async (_what, over) => {
    const head = [site({ "/": ["staff"] })];
    f.ownLogin(DEV);
    Object.assign(f.ownLogin(WWW), over);
    expect(opKeys(await plan(f, { head }))).toEqual([`update access-app ${WWW}`]);
  });

  it("treats /Ops/ and /ops as one place", async () => {
    f.attach("site-web", WWW);
    f.ownLogin(`${WWW}/ops`);
    f.ownLogin(DEV);
    const p = await plan(f, { head: [site({ "/": ["everyone"], "/Ops/": ["staff"] })] });
    expect(p.ops.filter((o) => o.action === "create" || o.action === "delete")).toEqual([]);
  });

  it("is pending, deletes included, while a droplet caller is about to be created", async () => {
    const cf = new FakeCloudflare();
    cf.toCreate["caller.example.com"] = { env: "prod" };
    const withDroplet = desiredFor(cf);
    const desired = desiredWith({ workers: [site({ "/": ["everyone"], "/api": ["droplet:caller.example.com"], "/ops": ["staff"] })] });
    desired.droplets = withDroplet.droplets;
    f.ownLogin(`${WWW}/old`);
    const p = await plan(f, { head: [], desired });
    const onHost = p.ops.filter((o) => o.key.startsWith(WWW));
    expect(onHost.map((o) => [o.action, o.key, o.pending])).toEqual([
      ["create", `${WWW}/api`, true],
      ["create", `${WWW}/ops`, true],
      ["delete", `${WWW}/old`, true],
    ]);
    expect(JSON.stringify(op(p, "create", `${WWW}/api`).after)).toContain(KNOWN_AFTER_CREATE);
    expect(op(p, "create", DEV).pending).toBeUndefined();
  });

  it("holds a Worker with a who-list that can't be resolved, and keeps the login there", async () => {
    f.addWorker("other");
    f.attach("site-web", WWW);
    f.ownLogin(`${WWW}/api`);
    f.ownLogin(`${WWW}/old`);
    const p = await plan(f, { head: [site({ "/": ["staff"], "/api": ["token:nope"] }), worker({ name: "other" })], level: () => "error" });
    expect(diag(p)).toEqual(["warning worker-access-unresolved"]);
    expect(p.diagnostics[0]).toMatchObject({ file: "workers/site-web.yaml", message: expect.stringContaining("nope") });
    expect([...p.held]).toEqual(["site-web"]);
    expect(opKeys(p)).toEqual(["create access-app other.team.workers.dev"]);
    expect(p.waitFor.size).toBe(0);
  });
});

describe("deleting logins", () => {
  it("builds the new login before it deletes the one it replaces", async () => {
    f.attach("site-web", WWW);
    f.ownLogin(WWW);
    const p = await plan(f, { head: [site({ "/": ["everyone"], "/ops": ["staff"] })] });
    const create = op(p, "create", `${WWW}/ops`);
    const del = op(p, "delete", WWW);
    expect(phase(create)).toBeLessThan(phase(del));
    // A failed create must not leave /ops open.
    expect(deps(del)).toEqual([`access-app ${WWW}/ops`]);
    expect(del).toMatchObject({ worker: "site-web", after: null, ids: { id: f.apps[0]!.id } });
    expect(p.waitFor.get(WWW)).toEqual([`access-app ${WWW}/ops`]);
  });

  it("keeps the login of a hostname that left the file but is still attached", async () => {
    f.attach("site-web", WWW);
    f.ownLogin(WWW);
    const p = await plan(f, { head: [worker()] });
    expect(p.ops.filter((o) => o.key.startsWith(WWW))).toEqual([]);
    expect(diag(p)).toEqual(["warning worker-login-kept"]);
    expect(p.held.size).toBe(0);
  });

  it("keeps it for a preview-only domain, and while a route serves the hostname", async () => {
    f.attach("site-web", WWW, { enabled: false, previews_enabled: true });
    f.addWorker("router", { routes: ["*.example.net/*"] });
    f.ownLogin(WWW);
    f.ownLogin("a.example.net/ops");
    const p = await plan(f, { head: [worker()], detaching: ["a.example.net"] });
    expect(opKeys(p)).toEqual([`create access-app ${DEV}`]);
    expect(diag(p)).toEqual(["warning worker-login-kept", "warning worker-login-kept"]);
  });

  it("deletes the login after the detach of this plan", async () => {
    f.attach("site-web", WWW);
    f.ownLogin(WWW);
    const p = await plan(f, { head: [worker()], base: [site({ "/": ["staff"] })], detaching: [WWW] });
    const del = op(p, "delete", WWW);
    expect(deps(del)).toEqual([`worker-domain ${WWW}`]);
    expect(phase(del)).toBe(PHASE.remove);
    expect(del.worker).toBe("site-web");
    expect(p.diagnostics).toEqual([]);
  });

  it("names the Worker of a deleted login: the base file's, else the attached one, else none", async () => {
    f.attach("other", WWW);
    f.ownLogin(WWW);
    f.ownLogin("gone.example.com");
    const head = [worker()];
    const based = await plan(f, { head, base: [site({ "/": ["staff"] })], detaching: [WWW] });
    expect(op(based, "delete", WWW).worker).toBe("site-web");
    // The base file is there while the records are read, as whenever something is detached.
    const desired = desiredWith({ workers: head, base: [site({ "/": ["staff"] })] });
    const observed = await observeWorkers(ctxFor(f), desired);
    delete desired.baseWorkers;
    const attached = planLogins({ desired, observed, detaching: new Set([WWW]), level: () => "warning" });
    expect(op(attached, "delete", WWW).worker).toBe("other");
    const none = op(attached, "delete", "gone.example.com");
    expect(none).not.toHaveProperty("worker");
    expect(deps(none)).toEqual([]);
  });

  const answer = (type: string, over: object = {}) => f.addDns({ id: `dns-${type}`, zone_id: "zone-com", name: WWW, type, content: "x.example.net", ...over });

  it.each(["A", "AAAA", "CNAME"])("keeps the login of an unattached hostname with an %s record of someone else's", async (type) => {
    f.ownLogin(DEV);
    f.ownLogin(WWW);
    answer(type);
    const p = await plan(f, { head: [worker()], base: [site({ "/": ["staff"] })] });
    expect(p.ops).toEqual([]);
    expect(p.diagnostics).toMatchObject([{ level: "warning", code: "worker-login-kept", file: "workers/site-web.yaml", message: expect.stringContaining("x.example.net") }]);
  });

  describe("a wildcard record", () => {
    const at = (name: string, type = "A", over: object = {}) => f.addDns({ id: `dns-${name}`, zone_id: "zone-com", name, type, content: "192.0.2.9", proxied: true, ...over });
    const base = (hostname: string) => [site({ "/": ["staff"] }, { hostnames: [hostname] })];
    /** The hostname's login is kept once no file lists it; detached first when it is attached. */
    async function kept(hostname: string, attached: boolean) {
      f.ownLogin(DEV);
      f.ownLogin(hostname);
      if (attached) f.attach("site-web", hostname);
      const p = await plan(f, { head: [worker()], base: base(hostname), detaching: attached ? [hostname] : [] });
      if (p.ops.length) expect(opKeys(p)).toEqual([`delete access-app ${hostname}`]);
      else expect(p.diagnostics).toMatchObject([{ code: "worker-login-kept", message: expect.stringMatching(/wildcard.*\*\./) }]);
      return !p.ops.length;
    }

    describe.each([["unattached", false], ["detached in this plan", true]] as const)("and a hostname %s", (_what, attached) => {
      it.each(["A", "AAAA", "CNAME"])("keeps the login when a proxied %s one answers", async (type) => {
        at("*.example.com", type);
        expect(await kept(WWW, attached)).toBe(true);
      });

      it("counts as proxied unless it says otherwise; a DNS-only one lets the login go", async () => {
        at("*.example.com", "A", { proxied: undefined });
        expect(await kept(WWW, attached)).toBe(true);
        f.dns = {};
        f.apps = [];
        f.domains = [];
        at("*.example.com", "A", { proxied: false });
        expect(await kept(WWW, attached)).toBe(false);
      });

      it.each<[string, string, object]>([["TXT", "TXT", {}], ["DNS-only", "A", { proxied: false }]])("goes by the closest one, a %s one too", async (_kind, type, over) => {
        at("*.example.com");
        at("*.b.example.com", type, over);
        expect(await kept("a.b.example.com", attached)).toBe(false);
      });

      it("reaches names several levels down", async () => {
        at("*.example.com");
        expect(await kept("a.b.example.com", attached)).toBe(true);
      });

      it.each<[string, string, object]>([["TXT", "TXT", {}], ["DNS-only A", "A", { proxied: false }]])("is hidden by the name's own %s record", async (_kind, type, over) => {
        at("*.example.com");
        at(WWW, type, over);
        expect(await kept(WWW, attached)).toBe(false);
      });

      it.each<[string, string, string, object]>([
        ["the bare zone name", "example.com", "*.example.com", {}],
        ["a name beside it", WWW, "*.docs.example.com", {}],
        ["a hostname when it is a Worker's", WWW, "*.example.com", { meta: { origin_worker_id: "w" } }],
      ])("doesn't answer for %s", async (_name, hostname, name, over) => {
        at(name, "A", over);
        expect(await kept(hostname, attached)).toBe(false);
      });
    });
  });

  it("deletes it when only mail, text, a DNS-only or a custom domain's own record is left", async () => {
    f.ownLogin(DEV);
    f.ownLogin(WWW);
    answer("A", { proxied: false });
    answer("MX");
    answer("TXT");
    answer("AAAA", { meta: { origin_worker_id: "gone" } });
    expect(opKeys(await plan(f, { head: [worker()] }))).toEqual([`delete access-app ${WWW}`]);
  });

  it("keeps the login of a hostname in no zone of the account", async () => {
    f.ownLogin(DEV);
    f.ownLogin("app.elsewhere.test");
    const p = await plan(f, { head: [worker()] });
    expect(p.ops).toEqual([]);
    expect(diag(p)).toEqual(["warning worker-login-kept"]);
  });

  it("deletes a devHost login only once no Worker has that name", async () => {
    f.ownLogin(DEV);
    const base = [worker()];
    const kept = await plan(f, { head: [], base });
    expect(kept.ops).toEqual([]);
    expect(diag(kept)).toEqual(["warning worker-login-kept"]);
    f.workers = [];
    expect(op(await plan(f, { head: [], base }), "delete", DEV).worker).toBe("site-web");
  });

  it("keeps the first of two logins for one place", async () => {
    f.attach("site-web", WWW);
    f.ownLogin(DEV);
    f.ownLogin(WWW);
    const second = f.ownLogin(WWW);
    const p = await plan(f, { head: [site({ "/": ["staff"] })] });
    expect(opKeys(p)).toEqual([`delete access-app ${WWW}`]);
    expect(p.ops[0]!.ids!.id).toBe(second.id);
    expect(p.waitFor.size).toBe(0);
  });

  it("deletes the second one in the run after the first is repaired", async () => {
    f.ownLogin(WWW).policies = [];
    const second = f.ownLogin(WWW);
    f.ownLogin(DEV);
    const head = [site({ "/": ["staff"] })];
    const p = await plan(f, { head });
    expect(opKeys(p)).toEqual([`update access-app ${WWW}`]);
    expect(p.waitFor.get(WWW)).toEqual([`access-app ${WWW}`]);
    await perform(f, p);
    const next = await plan(f, { head });
    expect(opKeys(next)).toEqual([`delete access-app ${WWW}`]);
    expect(next.ops[0]!.ids!.id).toBe(second.id);
    expect(deps(next.ops[0]!)).toEqual([]);
  });

  it("deletes a login only after the one above it, which its path would fall to", async () => {
    f.attach("site-web", WWW);
    f.ownLogin(`${WWW}/api/admin`);
    f.ownLogin(`${WWW}/api`);
    f.ownLogin(WWW);
    const p = await plan(f, { head: [site({ "/": ["staff"] })] });
    const dels = p.ops.filter((o) => o.action === "delete");
    expect(dels.map((o) => [o.key, deps(o)])).toEqual([
      [`${WWW}/api`, []],
      [`${WWW}/api/admin`, [`access-app ${WWW}/api`]],
    ]);
  });

  it("keeps a login below one that is kept", async () => {
    f.ownLogin(WWW);
    f.ownLogin(DEV);
    f.ownLogin(`${WWW}/api`).name = "infra-sync: worker elsewhere.example.com";
    f.ownLogin(`${WWW}/api/admin`);
    const p = await plan(f, { head: [site({ "/": ["staff"] })] });
    expect(p.ops).toEqual([]);
    expect(diag(p)).toEqual(["warning worker-login-kept", "warning worker-login-kept"]);
  });

  it("keeps a login whose name is another place's, unless a file wants the place it covers", async () => {
    f.ownLogin(DEV);
    const app = f.ownLogin("moved.example.com");
    app.name = `infra-sync: worker ${WWW}`;
    const p = await plan(f, { head: [worker()], detaching: ["moved.example.com"] });
    expect(p.ops).toEqual([]);
    expect(diag(p)).toEqual(["warning worker-login-kept"]);
    const wanted = await plan(f, { head: [site({ "/": ["staff"] }, { hostnames: ["moved.example.com"] })] });
    expect(opKeys(wanted)).toEqual(["update access-app moved.example.com"]);
  });

  it.each<[string, object]>([
    ["a Worker", { type: "worker", worker_id: "worker-x" }],
    ["a Worker's previews", { type: "preview_worker", worker_id: "worker-x" }],
    ["a private host", { type: "private", hostname: "db.internal" }],
  ])("never takes an edited login that also covers %s for its own", async (_what, extra) => {
    f.ownLogin(DEV);
    f.ownLogin(WWW).destinations = [{ type: "public", uri: WWW }, extra];
    const wanted = await plan(f, { head: [site({ "/": ["staff"] })] });
    expect(wanted.ops).toEqual([]);
    expect(diag(wanted)).toEqual(["warning hostname-taken", "warning worker-login-kept"]);
    const left = await plan(f, { head: [worker()] });
    expect(left.ops).toEqual([]);
    expect(diag(left)).toEqual(["warning worker-login-kept"]);
  });

  it("never deletes a login of its own that was edited to cover several places", async () => {
    const app = f.ownLogin("old.example.com");
    app.self_hosted_domains = ["old.example.com", "more.example.com"];
    const p = await plan(f, { head: [worker()] });
    expect(opKeys(p)).toEqual([`create access-app ${DEV}`]);
    expect(diag(p)).toEqual(["warning worker-login-kept"]);
  });
});

describe("hand-made apps", () => {
  it.each<[string, Partial<AccessApp>]>([
    ["the hostname", { domain: "WWW.example.com/" }],
    ["a path under it", { self_hosted_domains: [`${WWW}/Admin/`] }],
    ["a public destination", { destinations: [{ type: "public", uri: `${WWW}/x` }] }],
    ["a wildcard", { destinations: [{ type: "public", uri: "*.example.com" }] }],
    ["the devHost", { domain: DEV }],
    ["every devHost", { domain: "*.team.workers.dev" }],
    ["a site login of the droplet planner's", { name: `infra-sync: web ${WWW}`, domain: WWW }],
  ])("%s is hostname-taken", async (_what, over) => {
    f.apps.push(handMade(over));
    const p = await plan(f, { head: [site({ "/": ["everyone"], "/ops": ["staff"] })], level: () => "error" });
    expect(diag(p)).toEqual(["error hostname-taken"]);
    expect([...p.held]).toEqual(["site-web"]);
    expect(p.ops).toEqual([]);
    expect(p.waitFor.size).toBe(0);
  });

  it("asks for the level of the hostname, or of the Worker for its devHost", async () => {
    f.apps.push(handMade({ self_hosted_domains: [WWW, DEV] }));
    const p = await plan(f, { head: [site({ "/": ["staff"] })], level: (w, h) => (w === "site-web" && h === WWW ? "error" : "warning") });
    expect(p.diagnostics.map((d) => [d.level, d.message.split(" ")[0]])).toEqual([["error", WWW], ["warning", DEV]]);
  });

  it("a worker destination takes that Worker's hostnames; a preview_worker one takes nothing", async () => {
    const other = f.addWorker("other");
    const dest = (type: string, id: string) => {
      const d = { type, worker_id: id };
      return [d];
    };
    const head = [site({ "/": ["staff"] })];
    f.apps = [handMade({ destinations: dest("preview_worker", f.workers[0]!.id) }), handMade({ id: "hand-2", destinations: dest("worker", other.id) })];
    expect((await plan(f, { head })).diagnostics).toEqual([]);
    f.apps = [handMade({ destinations: dest("worker", f.workers[0]!.id) })];
    const p = await plan(f, { head });
    expect(diag(p)).toEqual(["warning hostname-taken", "warning hostname-taken"]);
    expect(p.ops).toEqual([]);
  });

  it("leaves a similar name alone", async () => {
    f.apps.push(handMade({ self_hosted_domains: ["example.com", "xwww.example.com", "*.www.example.com"] }));
    expect((await plan(f, { head: [site({ "/": ["staff"] })] })).diagnostics).toEqual([]);
  });
});

describe("the previews login", () => {
  const NAME = "infra-sync: worker previews";
  const body = {
    name: NAME,
    type: "self_hosted",
    destinations: [{ type: "all_preview_workers" }],
    app_launcher_visible: false,
    session_duration: "24h",
    policies: [{ id: STAFF_POLICY, precedence: 1 }],
  };
  const on = { head: [], account: protect };

  it("is created, then unchanged", async () => {
    const p = await plan(f, on);
    expect(opKeys(p)).toEqual(["create access-app all previews"]);
    expect(p.ops[0]!.after).toEqual(body);
    expect(p.ops[0]).not.toHaveProperty("worker");
    await perform(f, p);
    expect(await plan(f, on)).toMatchObject({ ops: [], unchanged: 1, diagnostics: [] });
  });

  it.each<[string, (a: AccessApp) => void]>([
    ["name", (a) => (a.name = "infra-sync: worker all of them")],
    ["policies", (a) => (a.policies = [{ id: "p", name: "open", decision: "bypass", include: [{ everyone: {} }] }])],
    ["destinations", (a) => (a.destinations = [{ type: "preview_worker" }])],
    ["session", (a) => (a.session_duration = "720h")],
    ["launcher setting", (a) => (a.app_launcher_visible = true)],
  ])("is repaired after its %s was edited", async (_what, edit) => {
    await perform(f, await plan(f, on));
    edit(f.apps[0]!);
    const p = await plan(f, on);
    expect(opKeys(p)).toEqual(["update access-app all previews"]);
    expect(p.ops[0]).toMatchObject({ after: body, ids: { id: f.apps[0]!.id } });
    expect(p.diagnostics).toEqual([]);
  });

  it("deletes a second one in the run after the first is repaired", async () => {
    await perform(f, await plan(f, on));
    f.apps[0]!.policies = [];
    f.apps.push({ ...structuredClone(f.apps[0]!), id: "second" });
    const p = await plan(f, on);
    expect(opKeys(p)).toEqual(["update access-app all previews"]);
    await perform(f, p);
    const next = await plan(f, on);
    expect(opKeys(next)).toEqual(["delete access-app all previews"]);
    expect(next.ops[0]!.ids!.id).toBe("second");
  });

  it("keeps the one that is right when there are several", async () => {
    await perform(f, await plan(f, on));
    f.apps.unshift({ ...structuredClone(f.apps[0]!), id: "edited", policies: [] });
    const p = await plan(f, on);
    expect(opKeys(p)).toEqual(["delete access-app all previews"]);
    expect(p.ops[0]!.ids!.id).toBe("edited");
  });

  it.each<[string, object]>([
    ["a hostname", { type: "public", uri: "www.example.net" }],
    ["a Worker", { type: "worker", worker_id: "worker-x" }],
  ])("neither changes nor deletes an app with its name that covers %s", async (_what, dest) => {
    f.apps.push({ ...body, id: "edited", destinations: [dest], policies: [] } as AccessApp);
    const alone = await plan(f, on);
    expect(opKeys(alone)).toEqual(["create access-app all previews"]);
    expect(diag(alone)).toEqual(["warning worker-login-kept"]);
    await perform(f, alone);
    const beside = await plan(f, on);
    expect(beside.ops).toEqual([]);
    expect(diag(beside)).toEqual(["warning worker-login-kept"]);
  });

  it("is reported, not deleted, when the flag is off", async () => {
    await perform(f, await plan(f, on));
    const p = await plan(f, { head: [worker()] });
    expect(opKeys(p)).toEqual([`create access-app ${DEV}`, "report access-app all previews"]);
    expect(p.diagnostics).toEqual([]);
  });

  it("is taken when someone else's app covers all previews: an error only where the flag is turned on", async () => {
    f.apps.push(handMade({ destinations: [{ type: "all_preview_workers" }] }));
    for (const [before, level] of [[false, "error"], [true, "warning"], [undefined, "warning"]] as const) {
      const desired = desiredWith({ workers: [], account: protect });
      if (before !== undefined) desired.baseProtectsPreviews = before;
      const p = await plan(f, { head: [], desired });
      expect(p.ops).toEqual([]);
      expect(diag(p)).toEqual([`${level} worker-previews-taken`]);
    }
    expect((await plan(f, { head: [worker()] })).diagnostics).toEqual([]);
  });
});
