// cloudflare.login_zones: on any other zone, staff get in by their device on WARP and nobody sees a
// login page. Everything here is fake.

import { describe, expect, it } from "vitest";
import { checkConfig } from "../../src/checks/index.js";
import { planCloudflare } from "../../src/cloudflare/index.js";
import { dropletSites, enrolmentProblem, pagelessPlaces } from "../../src/cloudflare/login-form.js";
import type { AccessPolicy } from "../../src/cloudflare/types.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import { exampleWith } from "../helpers.js";
import { changes, droplet, ETL_TOKEN, FakeCloudflare, opKeys, planOnly, run, STAFF_POLICY, testAccount } from "./fake.js";

const SITE = "staging-shop.example.com", BRAND = "staging-shop.example.net";
const POSTURE = "00000000-0000-4000-8000-0000000000aa";
const ACCOUNT = testAccount({ login_zones: ["example.com", "example.org"] });
const EVERYWHERE = testAccount({ login_zones: ["example.com", "example.net", "example.org"] });
const staffPolicy = { id: STAFF_POLICY, name: "staff", decision: "allow" as const, include: [{ email_domain: { domain: "example.com" } }], reusable: true };
const devices = { name: "infra-sync: web devices", decision: "non_identity", include: [{ device_posture: { integration_uid: POSTURE } }] };

/** One staging site with an address in the company's zone and one in a brand's; the enrolment lets in staff only. */
function site(access: Record<string, string[]>, web: Record<string, unknown> = {}): FakeCloudflare {
  const f = new FakeCloudflare();
  f.droplets = [droplet(41, SITE, "blr1", "10.0.0.41", ["env-staging"])];
  f.web[SITE] = { hostnames: [BRAND], access, ...web };
  f.apps.push({ id: "enrol", name: "Warp Login App", type: "warp", policies: [structuredClone(staffPolicy)] });
  return f;
}
const app = (f: FakeCloudflare, domain: string) => f.apps.find((a) => a.domain === domain)!;
const policies = (f: FakeCloudflare, domain: string) => app(f, domain).policies!.map(({ name, decision, include }) => ({ name, decision, include }));
const code = (r: Awaited<ReturnType<typeof run>>, c: string) => r.plan.diagnostics.filter((d) => d.code === c);

describe("cloudflare.login_zones", () => {
  it("absent, or with every zone in it, keeps every login page: no change to what is there", async () => {
    const f = site({ "/": ["staff", "token:etl"], "/admin": ["admins"] });
    await run(f);
    const before = structuredClone([f.apps, f.include]);
    expect(changes(await planOnly(f, EVERYWHERE))).toEqual([]);
    expect(changes(await planOnly(f))).toEqual([]);
    expect([f.apps, f.include]).toEqual(before);
  });

  it("staff on a brand address get in by their device: no page, a 401, and the rest of the list as before", async () => {
    const f = site({ "/": ["staff", "token:etl", "ip:198.51.100.0/24"] });
    const r = await run(f, { account: ACCOUNT });
    expect(r.result.failed).toEqual([]);
    expect(app(f, BRAND)).toMatchObject({ service_auth_401_redirect: true, options_preflight_bypass: true });
    expect(app(f, BRAND)).not.toHaveProperty("allow_authenticate_via_warp");
    expect(policies(f, BRAND)).toEqual([
      { name: "infra-sync: web exception", decision: "bypass", include: [{ ip: { ip: "198.51.100.0/24" } }] },
      { name: "infra-sync: web exception service tokens", decision: "non_identity", include: [{ service_token: { token_id: ETL_TOKEN } }] },
      devices,
    ]);
    expect(app(f, BRAND).policies!.map((p) => p.precedence)).toEqual([1, 2, 3]);
    expect(f.include).toContainEqual({ host: BRAND, description: "infra-sync: login" });
    // The company's own address keeps the page.
    expect(app(f, SITE)).toMatchObject({ service_auth_401_redirect: false, allow_authenticate_via_warp: true });
    expect(app(f, SITE).policies!.at(-1)).toMatchObject({ id: STAFF_POLICY });
    expect(changes(await planOnly(f, ACCOUNT))).toEqual([]);
  });

  it("says which address loses its page, and gives it back when the zone returns", async () => {
    const f = site({ "/": ["staff"] });
    await run(f);
    const r = await run(f, { account: ACCOUNT });
    expect(code(r, "web-login-page-gone")).toMatchObject([{ level: "warning", droplet: SITE, message: expect.stringContaining(BRAND) }]);
    expect(r.plan.ops.find((o) => o.key === BRAND && o.kind === "access-app")!.reason).toContain("without a login page");
    expect(code(await run(f, { account: ACCOUNT }), "web-login-page-gone")).toEqual([]);
    await run(f, { account: EVERYWHERE });
    expect(app(f, BRAND)).toMatchObject({ service_auth_401_redirect: false, allow_authenticate_via_warp: true });
    expect(app(f, BRAND).policies).toMatchObject([{ id: STAFF_POLICY }]);
    expect(f.include.some((e) => e.host === BRAND)).toBe(false);
  });

  it("the page goes only once the address is on WARP", async () => {
    const f = site({ "/": ["staff"] });
    await run(f);
    f.failWhen((c) => (c.method === "PUT" && c.path.endsWith("/include") ? { status: 500 } : undefined));
    const r = await run(f, { account: ACCOUNT });
    expect(r.result.skipped.map((x) => x.op.key)).toContain(BRAND);
    expect(app(f, BRAND).policies).toMatchObject([{ id: STAFF_POLICY }]);
    // Its route stays up.
    expect(r.result.applied.some((o) => o.kind === "tunnel-ingress")).toBe(false);
  });

  it("a new login without a page waits for its address too", async () => {
    const f = site({ "/": ["staff"] });
    f.failWhen((c) => (c.method === "PUT" && c.path.endsWith("/include") ? { status: 500 } : undefined));
    const r = await run(f, { account: ACCOUNT });
    expect(r.result.skipped.map((x) => `${x.op.kind} ${x.op.key}`)).toContain(`access-app ${BRAND}`);
    expect(app(f, BRAND)).toBeUndefined();
    expect(Object.values(f.tunnels).flatMap((t) => t.config?.ingress ?? []).some((x) => x.hostname === BRAND)).toBe(false);
  });

  it("puts the 401 back when someone takes it off", async () => {
    const f = site({ "/": ["staff"] });
    await run(f, { account: ACCOUNT });
    app(f, BRAND).service_auth_401_redirect = false;
    expect(opKeys(await planOnly(f, ACCOUNT))).toEqual([`update access-app ${BRAND}`]);
  });

  it.each([["a group", "admins"], ["a person", "dev@example.com"]])("%s keeps the page, alone or beside staff", async (_, who) => {
    for (const list of [[who], ["staff", who]]) {
      const f = site({ "/": list });
      await run(f, { account: ACCOUNT });
      expect(app(f, BRAND)).toMatchObject({ service_auth_401_redirect: false, allow_authenticate_via_warp: true });
      expect(app(f, BRAND).policies!.map((p) => p.decision)).toContain("allow");
    }
  });

  it("web.login: true keeps it for a backend that needs to know who the person is; WARP carries the address all the same", async () => {
    const f = site({ "/": ["staff"] }, { login: true });
    const r = await run(f, { account: ACCOUNT });
    expect(app(f, BRAND).policies).toMatchObject([{ id: STAFF_POLICY }]);
    expect(code(r, "web-login-page-gone")).toEqual([]);
    expect(f.include).toContainEqual({ host: BRAND, description: "infra-sync: login" });
  });

  it("a login path on an otherwise open brand address goes over WARP too, or our devices would be refused", async () => {
    const f = site({ "/": ["everyone"], "/admin": ["staff"] });
    f.droplets = [droplet(41, BRAND, "blr1", "10.0.0.41", ["env-staging"])];
    f.web = { [BRAND]: { hostnames: ["staging-other.example.net"], access: { "/": ["everyone"], "/admin": ["staff"] } } };
    await run(f, { account: ACCOUNT });
    expect(app(f, `${BRAND}/admin`)).toMatchObject({ service_auth_401_redirect: true, options_preflight_bypass: true });
    // The other hostname answers 404 on that path: no login there, so nothing to reach over WARP.
    expect(f.include.filter((e) => e.description).map((e) => e.host)).toEqual([undefined, BRAND]);
  });
});

describe("a device on WARP stands for staff only when nobody else can enrol one", () => {
  const p = (over: Partial<AccessPolicy>): AccessPolicy => ({ name: "p", decision: "allow", include: [{ email_domain: { domain: "example.com" } }], ...over });
  const problem = (policies: AccessPolicy[] | undefined, type = "warp") => enrolmentProblem(testAccount(), [{ id: "e", type, ...(policies ? { policies } : {}) }])?.why;

  it.each<[string, AccessPolicy[]]>([
    ["the staff policy itself", [staffPolicy]],
    ["the company's domain", [p({})]],
    ["single people of the company", [p({ include: [{ email: { email: "Dev@Example.com" } }] })]],
    ["with a block beside it", [p({}), p({ decision: "deny", include: [{ everyone: {} }] })]],
  ])("accepts %s", (_, policies) => expect(problem(policies)).toBeUndefined());

  it.each<[string, AccessPolicy[]]>([
    ["everyone", [p({ include: [{ everyone: {} }] })]],
    ["another domain beside it", [p({ include: [{ email_domain: { domain: "example.com" } }, { email_domain: { domain: "example.net" } }] })]],
    ["a person from outside", [p({ include: [{ email: { email: "x@example.net" } }] })]],
    ["a look-alike domain", [p({ include: [{ email: { email: "x@notexample.com" } }] })]],
    ["a second, wider policy", [p({}), p({ name: "guests", include: [{ login_method: { id: "x" } }] })]],
    ["a service token", [p({}), p({ decision: "non_identity", include: [{ service_token: { token_id: "x" } }] })]],
    ["a bypass", [p({ decision: "bypass" })]],
    ["a group whose members aren't said", [p({ include: [{ group: { id: "x" } }] })]],
    ["an empty rule", [p({ include: [] })]],
  ])("refuses %s", (_, policies) => expect(problem(policies)).toContain("more than staff"));

  it("refuses what it can't read", () => {
    expect(problem(undefined)).toContain("can't be read");
    expect(problem([])).toContain("can't be read");
    expect(problem([staffPolicy], "self_hosted")).toContain("can't be read");
  });

  const ANYONE = [{ id: "x", name: "anyone", decision: "allow" as const, include: [{ everyone: {} }] }];
  const enrolment = (f: FakeCloudflare) => f.apps.find((a) => a.type === "warp")!;
  /** The plan of a pull request (or, with "apply", of the run after it) against main's own settings. */
  const planFrom = async (f: FakeCloudflare, base: typeof ACCOUNT, mode: "check" | "apply" = "check") => {
    const { desired, observed } = await run(f, { account: ACCOUNT, apply: false });
    desired.basePageless = pagelessPlaces(base, dropletSites(desired));
    return planCloudflare(desired, observed, mode);
  };

  it("is an error for the pull request that would take a page away, and no login goes without one; without such a zone nobody looks", async () => {
    const f = site({ "/": ["staff"] });
    await run(f);
    enrolment(f).policies = ANYONE;
    const plan = await planFrom(f, EVERYWHERE);
    expect(plan.diagnostics.filter((d) => d.level === "error")).toMatchObject([{ code: "web-login-enrolment", file: "account.yaml", path: "cloudflare.login_zones" }]);
    expect(JSON.stringify(plan.ops)).not.toContain("device_posture");
    // Once merged it stops nothing else, and a later pull request isn't blamed.
    expect((await planFrom(f, EVERYWHERE, "apply")).diagnostics.filter((d) => d.level === "error")).toEqual([]);
    expect((await planFrom(f, ACCOUNT)).diagnostics.filter((d) => d.level === "error")).toEqual([]);
    expect((await planOnly(f, EVERYWHERE)).diagnostics.filter((d) => d.level === "error")).toEqual([]);
  });

  it("logins that went without a page get it back when the enrolment is known to let in more, and the rest goes on", async () => {
    const f = site({ "/": ["staff", "token:etl"], "/ops": ["staff"] });
    await run(f, { account: ACCOUNT });
    enrolment(f).policies = ANYONE;
    const r = await run(f, { account: ACCOUNT });
    expect(r.result.failed).toEqual([]);
    for (const place of [BRAND, `${BRAND}/ops`]) {
      expect(app(f, place)).toMatchObject({ service_auth_401_redirect: false, allow_authenticate_via_warp: true });
      expect(app(f, place).policies!.at(-1)).toMatchObject({ id: STAFF_POLICY });
    }
    const later = await planFrom(f, ACCOUNT, "apply");
    expect(later.diagnostics.filter((d) => d.code === "web-login-enrolment")).toMatchObject([{ level: "warning", message: expect.stringContaining("keeps its page or gets it back") }]);
    expect(changes(later)).toEqual([]);
    // Corrected, they go without it again.
    enrolment(f).policies = [structuredClone(staffPolicy)];
    await run(f, { account: ACCOUNT });
    expect(app(f, BRAND).service_auth_401_redirect).toBe(true);
  });

  it("an enrolment that can't be read holds those logins as they are, and stops nothing else", async () => {
    const f = site({ "/": ["staff"] });
    await run(f, { account: ACCOUNT });
    enrolment(f).policies = [];
    const plan = await planFrom(f, ACCOUNT, "apply");
    expect(plan.diagnostics.map((d) => `${d.level} ${d.code}`)).toEqual(expect.arrayContaining(["warning web-login-enrolment", "warning web-login-held"]));
    expect(plan.diagnostics.some((d) => d.level === "error")).toBe(false);
    expect(plan.ops.filter((o) => o.key === BRAND)).toEqual([]);
    expect((await planFrom(f, EVERYWHERE)).diagnostics.filter((d) => d.level === "error")).toMatchObject([{ code: "web-login-enrolment" }]);
  });

  it.each<[string, (f: FakeCloudflare) => void]>([
    ["no posture check", (f) => (f.posture = [])],
    ["two of them", (f) => f.posture.push({ id: "b", type: "gateway" })],
    ["checks that can't be read", (f) => f.failWhen((c) => (c.path.endsWith("/posture") ? { status: 403 } : undefined))],
    ["a WARP list that can't be read", (f) => f.failWhen((c) => (c.path.endsWith("/include") ? { status: 403 } : undefined))],
  ])("%s holds those addresses with a warning, new ones too, and the rest goes on", async (_, arrange) => {
    const f = site({ "/": ["staff"] });
    arrange(f);
    const r = await run(f, { account: ACCOUNT });
    expect(r.errors).toEqual([]);
    expect(code(r, "web-login-held").length).toBeGreaterThan(0);
    expect(f.apps.some((a) => a.domain === BRAND)).toBe(false);
    expect((f.tunnels[Object.keys(f.tunnels)[1]!]!.config?.ingress ?? []).some((x) => x.hostname === BRAND)).toBe(false);
    expect(app(f, SITE)).toBeTruthy();
  });
});

describe("checks", () => {
  it("warns where a group or a person keeps the page on a zone outside login_zones", async () => {
    const shop = (access: string, extra = "") => `name: shop.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\nweb:\n  hostnames: [shop.example.net]\n${extra}  access:\n${access}`;
    const check = async (files: Record<string, string>, login = "  login_zones: [example.com]\n") => {
      const all = await exampleWith({ "workers/site-web.yaml": null, ...files });
      const { config, diagnostics } = loadInfraFiles({ ...all, "account.yaml": all["account.yaml"]!.replace("cloudflare:\n", `cloudflare:\n${login}`) });
      if (!config) throw new Error(JSON.stringify(diagnostics));
      // The example has another address in example.net.
      return checkConfig(config).filter((d) => d.code === "web-login-names-company" && !d.file?.includes("tools.example.net"));
    };
    const FILE = "droplets/shop.example.com.yaml";
    expect(await check({ [FILE]: shop("    /: [admins]\n") })).toMatchObject([{ level: "warning", file: FILE, path: 'web.access["/"]', message: expect.stringContaining("shop.example.net") }]);
    expect(await check({ [FILE]: shop("    /: [staff]\n    /admin: [admins]\n") })).toHaveLength(1);
    // A 404 there, a page that is meant, staff alone, or no setting: nothing to say.
    expect(await check({ [FILE]: shop("    /: [everyone]\n    /admin: [admins]\n") })).toEqual([]);
    expect(await check({ [FILE]: shop("    /: [admins]\n", "  login: true\n") })).toEqual([]);
    expect(await check({ [FILE]: shop("    /: [staff]\n") })).toEqual([]);
    expect(await check({ [FILE]: shop("    /: [admins]\n") }, "")).toEqual([]);
    const worker = "name: site-web\nrepo: https://github.com/example-org/app\nowners: [admins]\nhostname: app.example.net\naccess:\n  \"*\":\n    /: [admins]\n";
    expect(await check({ [FILE]: shop("    /: [staff]\n"), "workers/site-web.yaml": worker })).toMatchObject([{ file: "workers/site-web.yaml", message: expect.stringContaining("app.example.net") }]);
  });
});
