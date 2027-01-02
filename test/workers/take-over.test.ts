// A login made by hand on a Worker's address becomes the tool's, under its id; and a login that is a
// sign-in for Claude too. Everything here is fake.

import { beforeEach, describe, expect, it } from "vitest";
import type { AccessApp, AccessPolicy } from "../../src/cloudflare/types.js";
import type { AccountConfig, WorkerFile } from "../../src/core/model.js";
import type { RunMode } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import { applyWorkers } from "../../src/workers/apply.js";
import { CLAUDE_CONNECTOR } from "../../src/workers/claude-connector.js";
import { workerDriftNotes } from "../../src/workers/drift.js";
import { observeWorkers } from "../../src/workers/observe.js";
import { planWorkers } from "../../src/workers/plan.js";
import { CF_TOKEN, STAFF_POLICY, testAccount } from "../cloudflare/fake.js";
import { type Call, ctxFor, desiredWith, FakeWorkers, worker, WORKERS_TOKEN } from "./fake.js";

const TOOLS = "tools.example.com", DEV = "site-web.team.workers.dev", NAME = `infra-sync: worker ${TOOLS}`;
type Rules = Record<string, string[]>;
const access = (rules: Rules) => [{ pattern: "*", rules: Object.entries(rules).map(([path, who]) => ({ path, who })) }];
const file = (over: Partial<WorkerFile> = {}, rules: Rules = { "/": ["staff"] }) => worker({ hostname: TOOLS, access: access(rules), ...over });
const connector = (over: Partial<WorkerFile> = {}) => file({ claude_connector: true, ...over });
const domainRule: AccessPolicy = { id: "p1", name: "team", decision: "allow", include: [{ email_domain: { domain: "example.com" } }], precedence: 1 };
const hand = (over: Partial<AccessApp> = {}): AccessApp => ({
  id: "hand", aud: "aud-of-hand", name: "Tools login", type: "self_hosted", domain: TOOLS, self_hosted_domains: [TOOLS], destinations: [{ type: "public", uri: TOOLS }],
  session_duration: "24h", app_launcher_visible: false, allow_authenticate_via_warp: true, policies: [structuredClone(domainRule)], ...over,
});
/** As the two live connectors are. */
const handConnector = (over: Partial<AccessApp> = {}) => hand({ ...structuredClone(CLAUDE_CONNECTOR) as unknown as Partial<AccessApp>, allowed_idps: ["idp-google"], allow_authenticate_via_warp: undefined as never, ...over });

let f: FakeWorkers;
beforeEach(() => {
  f = new FakeWorkers();
  f.addWorker("site-web");
  f.attach("site-web", TOOLS);
});

async function run(head: WorkerFile[], opts: { base?: WorkerFile[]; mode?: RunMode; account?: AccountConfig; between?: () => void } = {}) {
  const mode = opts.mode ?? "apply", account = opts.account ?? testAccount();
  const ctx = { ...ctxFor(f, mode, account), secrets: new Secrets({ CF_API_TOKEN: CF_TOKEN, CF_WORKERS_TOKEN: WORKERS_TOKEN }) };
  const desired = desiredWith({ workers: head, account, base: opts.base ?? head });
  const plan = planWorkers(desired, await observeWorkers(ctx, desired), mode);
  opts.between?.();
  const result = mode === "apply" ? await applyWorkers(ctx, plan.ops) : undefined;
  return {
    plan, result, codes: plan.diagnostics.filter((d) => d.level !== "info").map((d) => `${d.level} ${d.code}`), text: plan.diagnostics.map((d) => d.message).join("\n"),
    take: plan.ops.find((o) => o.ids?.takeOver), notes: [...plan.diagnostics, ...(result?.diagnostics ?? [])].filter((d) => d.level === "info").map((d) => d.message),
  };
}
const app = () => f.apps.find((a) => a.id === "hand")!;
const changes = (r: Awaited<ReturnType<typeof run>>) => (JSON.parse(r.take!.ids!.about!) as { changes: string[][] }).changes.map(([w, a, b]) => `${w}: ${a} -> ${b}`);
const appWrites = () => f.writes().filter((c) => c.path.includes("/access/apps"));

describe("taking over a login made by hand", () => {
  it("keeps the id and the audience id, in one request, and it is the tool's from then on", async () => {
    f.apps.push(hand());
    const check = await run([file()], { base: [], mode: "check" });
    expect(check.codes).toEqual(["warning worker-login-taken-over"]);
    expect(check.text).toContain(`takes over the login "Tools login" of ${TOOLS} and keeps its id`);
    expect(check.text).toContain("Gets in today: staff. After: staff, the same people. Today that is a rule of the app's own (everyone at example.com)");
    expect(changes(check)).toEqual([`name: Tools login -> ${NAME}`]);
    expect(f.writes()).toEqual([]);

    const r = await run([file()], { base: [] });
    expect(r.result!.failed).toEqual([]);
    expect(app()).toMatchObject({ id: "hand", aud: "aud-of-hand", name: NAME, domain: TOOLS, session_duration: "24h", app_launcher_visible: false, policies: [{ id: STAFF_POLICY }] });
    expect(appWrites().filter((c) => c.path.endsWith("/hand")).map((c) => c.method)).toEqual(["PUT"]);
    expect(f.apps.filter((a) => a.domain === TOOLS)).toHaveLength(1);
    expect((await run([file()])).plan.ops).toEqual([]);
    // As any login of the tool's.
    await run([file({}, { "/": ["admins"] })], { base: [file()] });
    expect(app().policies).toMatchObject([{ name: expect.stringContaining("infra-sync"), decision: "allow" }]);
  });

  it("says what changes in who gets in and in each setting, and keeps what it has no opinion on", async () => {
    f.apps.push(hand({ app_launcher_visible: true, session_duration: "168h", allow_authenticate_via_warp: false, allowed_idps: ["idp-google"], 
      policies: [{ ...domainRule, include: [{ email: { email: "guest@example.net" } }] }, { id: "p2", name: "open", decision: "bypass", include: [{ ip: { ip: "198.51.100.0/24" } }] }], ...({ brand_new: "x", logo_url: "https://example.com/l.png", http_only_cookie_attribute: true, tags: [] } as object) }));
    const r = await run([file()], { base: [] });
    expect(r.text).toContain("Gets in today: guest@example.net; addresses in 198.51.100.0/24 (without a login). After: staff.");
    expect(changes(r)).toEqual([`name: Tools login -> ${NAME}`, "shown in the app launcher: yes -> no", "how long a sign-in lasts: 168h -> 24h", "a device on our WARP needs no sign-in: no -> yes"]);
    expect(r.text).toContain("Kept as set by hand: allowed idps, logo url.");
    expect(r.text).toContain("settings this tool doesn't know and may reset: brand_new");
    expect(app()).toMatchObject({ allowed_idps: ["idp-google"], logo_url: "https://example.com/l.png" });
    expect(appWrites().find((c) => c.path.endsWith("/hand"))!.body).not.toHaveProperty("tags");
    // Also in later changes.
    await run([file({}, { "/": ["admins"] })], { base: [file()] });
    expect(app()).toMatchObject({ logo_url: "https://example.com/l.png" });
  });

  it.each<[string, () => void, RegExp]>([
    ["two apps", () => f.apps.push(hand(), hand({ id: "h2", name: "Second" })), /2 apps have a say/],
    ["an app on a path beside it", () => f.apps.push(hand(), hand({ id: "h2", domain: `${TOOLS}/x`, destinations: [], self_hosted_domains: [] })), /2 apps have a say/],
    ["a path only", () => f.apps.push(hand({ domain: `${TOOLS}/x`, destinations: [], self_hosted_domains: [] })), /it is for \/x, and access asks for no login there/],
    ["a wildcard", () => f.apps.push(hand({ domain: "*.example.com", destinations: [], self_hosted_domains: [] })), /also for \*\.example\.com/],
    ["a second address", () => f.apps.push(hand({ self_hosted_domains: [TOOLS, "b.example.com"] })), /also for b\.example\.com.*Take that off it/],
    ["the Worker itself as well", () => f.apps.push(hand({ destinations: [{ type: "public", uri: TOOLS }, { type: "worker", worker_id: "w" }] })), /more than this address/],
    ["another type", () => f.apps.push(hand({ type: "end_user" })), /type end_user/],
    ["a name of the tool's", () => f.apps.push(hand({ name: `infra-sync: web ${TOOLS}` })), /made for something else/],
    ["a path it opens itself", () => f.apps.push(hand({ destinations: [{ type: "public", uri: TOOLS, overrides: [{ behavior: "public", path_pattern: "/x" }] }] })), /opens some paths/],
  ])("%s stays an error that says why, and is left alone", async (_, arrange, why) => {
    arrange();
    const before = structuredClone(f.apps);
    const r = await run([file()], { base: [], mode: "check" });
    expect(r.codes).toContain("error hostname-taken");
    expect(r.text).toMatch(why);
    await run([file()], { base: [] });
    expect(f.apps).toEqual(before);
  });

  it("an open root has no login to make of it", async () => {
    f.apps.push(hand());
    expect((await run([file({}, { "/": ["everyone"], "/x": ["staff"] })], { base: [], mode: "check" })).text).toContain('"/" open to everyone');
  });

  it("not while the address still has to move from another Worker", async () => {
    f.addWorker("old");
    f.domains.find((d) => d.hostname === TOOLS)!.service = "old";
    f.apps.push(hand());
    const r = await run([file(), worker({ name: "old" })], { base: [file({ name: "old" })], mode: "check" });
    expect(r.take).toBeUndefined();
    expect(r.text).toContain("still has to move to this Worker");
  });

  const person = (who: string) => ({ email: { email: `${who}@example.com` } });
  it.each<[string, AccessPolicy[], RegExp]>([
    ["a block", [domainRule, { id: "d", name: "Not Sam", decision: "deny", include: [person("sam")], precedence: 2 }], /"Not Sam" keeps out sam@example\.com.*remove that policy by hand first.*list the people who may get in/],
    ["an exception", [{ ...domainRule, exclude: [person("sam")] }], /"team" has an exception \(sam@example\.com\)/],
    ["a condition", [{ ...domainRule, require: [person("ana")] }], /"team" has a condition \(ana@example\.com\)/],
  ])("with %s it is not taken over: an error on the pull request that says what to do first", async (_, policies, message) => {
    f.apps.push(hand({ policies }));
    const before = structuredClone(f.apps);
    // Also where the address was in the base already.
    for (const base of [[], [file({}, { "/": ["admins"] })]]) {
      const r = await run([file()], { base, mode: "check" });
      expect(r.codes).toContain("error hostname-taken");
      expect(r.text).toMatch(message);
      expect(r.take).toBeUndefined();
      await run([file()], { base });
    }
    expect(f.apps).toEqual(before);
  });

  it("names every other restriction that goes with a policy, and doesn't call it the same people then", async () => {
    const limits = { approval_required: true, approval_groups: [{ approvals_needed: 1 }], purpose_justification_required: true, purpose_justification_prompt: "why", isolation_required: true, session_duration: "1h", mfa_config: { session_duration: "1h" }, brand_new: 3 };
    f.apps.push(hand({ policies: [{ ...domainRule, ...limits } as AccessPolicy] }));
    const r = await run([file()], { base: [], mode: "check" });
    expect(r.take).toBeDefined();
    expect(r.text).not.toContain("the same people");
    for (const word of ["somebody has to approve each sign-in", "people have to say why they sign in", "it opens in an isolated browser", "its own sign-in length (1h)", "its own rule for a second factor", "brand new"]) expect(r.text).toContain(word);
    expect(r.text).toContain('Goes with policy "team"');
    expect(changes(r)).toContainEqual(expect.stringMatching(/^restrictions of policy "team": .*approve each sign-in.* -> none$/));
    // At their defaults they say nothing.
    f.apps = [hand({ policies: [{ ...domainRule, approval_required: false, isolation_required: false, mfa_config: {}, exclude: [], require: [], created_at: "x", uid: "u" } as AccessPolicy] })];
    expect((await run([file()], { base: [], mode: "check" })).text).toContain("the same people");
  });

  it("a policy of its own on the account's staff policy stays what it is", async () => {
    f.apps.push(hand({ policies: [{ id: STAFF_POLICY, name: "staff", decision: "allow", include: domainRule.include, exclude: [person("sam")], session_duration: "1h", reusable: true, precedence: 1 } as AccessPolicy] }));
    const r = await run([file()], { base: [], mode: "check" });
    expect(r.codes).toEqual(["warning worker-login-taken-over"]);
    expect(r.text).toContain("the same people");
  });

  it.each<[string, AccessPolicy[] | undefined, RegExp]>([
    ["an app without its policies", undefined, /its policies couldn't be read/],
    ["a policy without its rules", [domainRule, { id: "p2", name: "second", decision: "allow" } as AccessPolicy], /its policy "second" couldn't be read/],
    ["a policy without its decision", [{ id: "p2", name: "second", include: domainRule.include } as AccessPolicy], /its policy "second" couldn't be read/],
  ])("%s is not taken over: it could keep someone out", async (_, policies, message) => {
    f.apps.push(hand({ policies: policies as AccessPolicy[] }));
    const before = structuredClone(f.apps);
    const r = await run([file()], { base: [], mode: "check" });
    expect(r.codes).toContain("error hostname-taken");
    expect(r.text).toMatch(message);
    await run([file()], { base: [] });
    expect(f.apps).toEqual(before);
  });

  it("names the exception and the condition of the account's staff policy when the file doesn't link it any more", async () => {
    const staff = { id: STAFF_POLICY, name: "staff", decision: "allow", include: domainRule.include, exclude: [person("sam")], require: [person("ana")], reusable: true, precedence: 1 } as AccessPolicy;
    f.apps.push(hand({ policies: [staff] }));
    const r = await run([file({}, { "/": ["admins"] })], { base: [], mode: "check" });
    expect(r.take).toBeDefined();
    expect(r.text).toContain('Goes with policy "staff", since access can\'t say it: an exception (sam@example.com), a condition (ana@example.com).');
    expect(changes(r)).toContainEqual('restrictions of policy "staff": an exception (sam@example.com), a condition (ana@example.com) -> none');
    expect((await run([file()], { base: [], mode: "check" })).text).not.toContain("Goes with policy");
  });

  it("an app with SCIM settings is left alone, and nothing of them is shown", async () => {
    f.apps.push(hand({ scim_config: { remote_uri: "https://scim.example.com", authentication: { password: "scim-password" } } } as object));
    for (const mode of ["check", "apply"] as const) {
      const r = await run([file()], { base: [], mode });
      expect(r.take).toBeUndefined();
      expect(r.text).toContain("SCIM");
      expect(JSON.stringify([r.plan, r.result])).not.toMatch(/scim-password|scim\.example\.com/);
    }
    // Nor of a login that is the tool's already.
    f.apps = [];
    await run([file()], { base: [] });
    Object.assign(f.apps.find((a) => a.name === NAME)!, { scim_config: { authentication: { password: "scim-password" } } });
    const own = await run([file({}, { "/": ["admins"] })], { base: [file()] });
    expect(JSON.stringify([own.plan, own.result])).not.toContain("scim-password");
  });

  it("not beside a login the tool has there already", async () => {
    await run([file()], { base: [] });
    f.apps.push(hand());
    const before = structuredClone(f.apps);
    const r = await run([file({}, { "/": ["admins"] })], { base: [file()], mode: "check" });
    expect(r.codes).toContain("error hostname-taken");
    expect(r.text).toContain("the tool has a login of its own there already");
    await run([file({}, { "/": ["admins"] })], { base: [file()] });
    expect(f.apps).toEqual(before);
  });

  it("only an edit by a person holds it: counts and dates that Cloudflare moves don't", async () => {
    f.apps.push(hand());
    const moved = () => { Object.assign(app(), { app_count: 7, updated_at: "later", uid: "other" }); Object.assign(app().policies![0]!, { app_count: 9, updated_at: "later" }); };
    expect((await run([file()], { base: [], between: moved })).result!.failed).toEqual([]);
    expect(app().name).toBe(NAME);
  });

  it("drift and the plan of a change name the settings someone made by hand on a login of the tool's", async () => {
    f.apps.push(hand({ http_only_cookie_attribute: false, cors_headers: { allow_all_origins: true } } as object));
    await run([file()], { base: [] });
    const notes = async (head: WorkerFile[]) => {
      const desired = desiredWith({ workers: head });
      return workerDriftNotes(desired, await observeWorkers(ctxFor(f, "drift"), desired)).filter((d) => d.code === "worker-login-settings");
    };
    expect(await notes([file()])).toMatchObject([{ level: "info", message: expect.stringContaining(`${TOOLS} (cors headers, http only cookie attribute)`) }]);
    const r = await run([file({}, { "/": ["admins"] })], { base: [file()], mode: "check" });
    expect(r.plan.ops.find((o) => o.key === TOOLS)!.reason).toContain("keeps what was set by hand: cors headers, http only cookie attribute");
    // What a sign-in for Claude sets itself is nobody's hand.
    f.apps = [];
    await run([connector()], { base: [] });
    expect(await notes([connector()])).toEqual([]);
  });

  it("where the tool lets a browser's preflight past, the app's own CORS answer goes, and that is said: Cloudflare refuses both", async () => {
    f.apps.push(hand({ cors_headers: { allow_all_origins: true } } as object));
    const r = await run([file()], { base: [], account: testAccount({ warp_zones: ["example.com"] }) });
    expect(changes(r)).toEqual(expect.arrayContaining(["a browser's preflight gets past it: no -> yes", "cors headers: set -> not set"]));
    f.include.push({ host: TOOLS });
    expect(appWrites().find((c) => c.path.endsWith("/hand"))!.body).not.toHaveProperty("cors_headers");
  });

  it("only the change that asks for it: a new file, another address or access, never an unchanged or frozen one", async () => {
    f.apps.push(hand());
    for (const base of [[], [file({ frozen: true })], [file({ hostname: "old.example.com" })], [file({}, { "/": ["admins"] })], [connector()]]) {
      expect((await run([file()], { base, mode: "check" })).take, JSON.stringify(base)).toBeDefined();
    }
    for (const [head, base] of [[file(), file()], [file({ owners: ["someone@example.com"] }), file()], [file({ frozen: true }), undefined]] as const) {
      const r = await run([head], { base: base ? [base] : [] });
      expect(r.take).toBeUndefined();
      expect(r.codes).toContain("warning hostname-taken");
    }
    expect(app().name).toBe("Tools login");
    expect((await run([file()], { mode: "drift" })).take).toBeUndefined();
  });

  it.each<[string, () => void, RegExp]>([
    ["edited", () => (app().policies![0]!.include = [{ everyone: {} }]), /edited since the plan/],
    ["deleted", () => f.apps.splice(f.apps.findIndex((a) => a.id === "hand"), 1), /deleted since the plan/],
    ["joined by another app", () => f.apps.push(hand({ id: "h2", name: "Second" })), /"Second" covers/],
  ])("one that was %s after the plan is held", async (_, between, message) => {
    f.apps.push(hand());
    f.domains = [];
    const r = await run([file()], { base: [], between });
    expect(r.result!.failed).toMatchObject([{ op: { key: TOOLS }, error: expect.stringMatching(message) }]);
    expect(appWrites().filter((c) => c.path.endsWith("/hand"))).toEqual([]);
    expect(f.domains.map((d) => d.hostname)).not.toContain(TOOLS);
  });

  it("the address always has the one login or the other: refused, lost after it was done, or cut off, and the same run again finishes", async () => {
    for (const how of ["refused", "done, but no answer"] as const) {
      f = new FakeWorkers();
      f.addWorker("site-web");
      f.attach("site-web", TOOLS);
      f.apps.push(hand());
      const answer = f.fetch;
      f.fetch = async (input, init) => {
        const cover = f.apps.filter((a) => a.domain === TOOLS);
        expect(cover).toHaveLength(1);
        expect(cover[0]!.policies!.length).toBeGreaterThan(0);
        if (init?.method === "PUT" && input.endsWith("/access/apps/hand")) {
          if (how === "refused") return Response.json({ success: false, errors: [{ code: 1, message: "no" }] }, { status: 500 });
          await answer(input, init);
          throw new TypeError("connection lost");
        }
        return answer(input, init);
      };
      expect((await run([file()], { base: [] })).result!.failed.map((x) => x.op.key)).toEqual([TOOLS]);
      expect(app().name).toBe(how === "refused" ? "Tools login" : NAME);
      f.fetch = answer;
      expect((await run([file()], { base: [] })).result!.failed).toEqual([]);
      expect(app()).toMatchObject({ name: NAME, aud: "aud-of-hand" });
      expect((await run([file()])).plan.ops).toEqual([]);
    }
  });

  it("warns when Cloudflare gives another audience id after all", async () => {
    f.apps.push(hand());
    const answer = f.fetch;
    f.fetch = async (input, init) => {
      const r = await answer(input, init);
      if (init?.method === "PUT" && input.endsWith("/hand")) { const b = await r.json() as any; return Response.json({ ...b, result: { ...b.result, aud: "other" } }); }
      return r;
    };
    expect((await run([file()], { base: [] })).result!.diagnostics).toContainEqual(expect.objectContaining({ level: "warning", code: "worker-login-audience-changed" }));
  });
});

describe("a sign-in for Claude", () => {
  it("a new login has every setting, with the account's one Google Workspace provider", async () => {
    await run([connector()], { base: [] });
    const a = f.apps.find((x) => x.name === NAME)!;
    expect(a).toMatchObject({
      session_duration: "720h", auto_redirect_to_identity: true, allowed_idps: ["idp-google"], policies: [{ id: STAFF_POLICY }],
      oauth_configuration: { enabled: true, grant: { session_duration: "720h", access_token_lifetime: "15m" }, dynamic_client_registration: { enabled: true, allowed_uris: ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"], allow_any_on_localhost: true, allow_any_on_loopback: true } },
    });
    expect((await run([connector()])).plan.ops).toEqual([]);
    // Only the address itself: not the workers.dev name, nor staging with its lock.
    for (const other of f.apps.filter((x) => x !== a)) expect(other).not.toHaveProperty("oauth_configuration");
    expect(f.apps.find((x) => x.name === "infra-sync: staging staging.tools.example.com")).toMatchObject({ service_auth_401_redirect: true });
  });

  it.each<[string, (a: AccessApp) => void]>([
    ["the sign-in", (a) => (a.oauth_configuration!.enabled = false)],
    ["a callback", (a) => a.oauth_configuration!.dynamic_client_registration!.allowed_uris!.push("https://example.net/cb")],
    ["how long a token lasts", (a) => (a.oauth_configuration!.grant!.access_token_lifetime = "24h")],
    ["the provider", (a) => (a.allowed_idps = ["idp-pin"])],
    ["the redirect", (a) => (a.auto_redirect_to_identity = false)],
    ["how long a sign-in lasts", (a) => (a.session_duration = "24h")],
  ])("puts back %s when someone edits it", async (_, edit) => {
    await run([connector()], { base: [] });
    const want = structuredClone(f.apps);
    edit(f.apps.find((x) => x.name === NAME)!);
    expect((await run([connector()], { mode: "drift" })).plan.ops.map((o) => `${o.action} ${o.key}`)).toEqual([`update ${TOOLS}`]);
    await run([connector()]);
    expect(f.apps.map(({ policies: _p, ...a }) => a)).toEqual(want.map(({ policies: _p, ...a }) => a));
  });

  it("the same settings in another order are no difference", async () => {
    await run([connector()], { base: [] });
    const a = f.apps.find((x) => x.name === NAME)!;
    a.oauth_configuration = { dynamic_client_registration: { ...a.oauth_configuration!.dynamic_client_registration, allowed_uris: [...a.oauth_configuration!.dynamic_client_registration!.allowed_uris!].reverse() }, grant: a.oauth_configuration!.grant!, device_authorization: { enabled: false } };
    expect((await run([connector()])).plan.ops).toEqual([]);
  });

  it("taking the line away turns it off, with a warning that Claude loses access", async () => {
    await run([connector()], { base: [] });
    const r = await run([file()], { base: [connector()] });
    expect(r.codes).toEqual(["warning claude-connector-off"]);
    expect(r.text).toContain("loses access");
    const a = f.apps.find((x) => x.name === NAME)!;
    expect(a).toMatchObject({ oauth_configuration: { enabled: false }, session_duration: "24h", allow_authenticate_via_warp: true });
    expect(a).not.toHaveProperty("allowed_idps");
    expect((await run([file()])).plan.ops).toEqual([]);
  });

  it("a login whose file never had the line sends no such setting; one that someone turned on by hand is said before it goes", async () => {
    await run([file()], { base: [] });
    for (const c of appWrites()) expect(c.body).not.toHaveProperty("oauth_configuration");
    f.apps.find((x) => x.name === NAME)!.oauth_configuration = { enabled: true };
    const r = await run([file()]);
    expect(r.codes).toEqual(["warning claude-connector-off"]);
    expect(JSON.stringify(r.plan.ops[0]!.before)).toContain("oauth_configuration");
  });

  it.each<[string, () => void, RegExp]>([
    ["no provider", () => (f.providers = [{ id: "x", type: "onetimepin" }]), /no identity provider of type Google Workspace/],
    ["two of them", () => f.providers.push({ id: "g2", type: "google-apps", name: "Second" }), /2 identity providers.*"Google Workspace", "Second".*account\.yaml/],
    ["providers that can't be read", () => f.failWhen((c: Call) => (c.path.endsWith("/identity_providers") ? { status: 403 } : undefined)), /can't be read/],
  ])("%s holds the Worker: an error where the file changes, else a warning", async (_, arrange, message) => {
    arrange();
    const r = await run([connector()], { base: [], mode: "check" });
    expect(r.codes).toEqual(["error claude-connector-provider"]);
    expect(r.text).toMatch(message);
    for (const opts of [{ base: [] }, {}]) expect((await run([connector()], opts)).codes).toEqual(["warning claude-connector-provider"]);
    expect(appWrites()).toEqual([]);
  });

  it("in an apply that holds only this Worker, also while its address isn't up yet", async () => {
    f.domains = [];
    f.failWhen((c: Call) => (c.path.endsWith("/identity_providers") ? { status: 500 } : undefined));
    const other = worker({ name: "other", hostname: "other.example.com", access: access({ "/": ["staff"] }) });
    f.addWorker("other");
    const r = await run([connector(), other], { base: [] });
    expect(r.codes).toEqual(["warning claude-connector-provider"]);
    expect(f.domains.map((d) => d.hostname)).toContain("other.example.com");
    expect(f.domains.map((d) => d.hostname)).not.toContain(TOOLS);
  });

  it("nobody reads the providers without such a file", async () => {
    await run([file()], { base: [] });
    expect(f.calls.some((c) => c.path.endsWith("/identity_providers"))).toBe(false);
  });
});

describe("today's three logins", () => {
  it.each<[string, AccessPolicy]>([["a rule of its own", domainRule], ["the staff policy", { id: STAFF_POLICY, name: "staff", decision: "allow", include: [{ email_domain: { domain: "example.com" } }], reusable: true, precedence: 1 }]])("a connector with %s: same id, same people, only its name changes", async (_, policy) => {
    f.apps.push(handConnector({ policies: [structuredClone(policy)] }));
    const was = structuredClone(app());
    const r = await run([connector()], { base: [] });
    expect(r.codes).toEqual(["warning worker-login-taken-over"]);
    expect(changes(r)).toEqual([`name: Tools login -> ${NAME}`]);
    expect(r.text).toContain("the same people");
    const { name: _n, policies, destinations: _d, self_hosted_domains: _s, allow_authenticate_via_warp: _w, ...rest } = was;
    expect(app()).toMatchObject({ ...rest, name: NAME, policies: [{ id: STAFF_POLICY }] });
    expect(policies).toHaveLength(1);
    expect((await run([connector()])).plan.ops).toEqual([]);
  });

  it("the third, whose code checks the audience id: its name and the launcher", async () => {
    f.apps.push(hand({ app_launcher_visible: true, policies: [{ id: STAFF_POLICY, name: "staff", decision: "allow", include: [{ group: { id: "g" } }], reusable: true, precedence: 1 }] }));
    const r = await run([file()], { base: [] });
    expect(changes(r)).toEqual([`name: Tools login -> ${NAME}`, "shown in the app launcher: yes -> no"]);
    expect(r.text).toContain("the same people");
    expect(app().aud).toBe("aud-of-hand");
  });
});

describe("the audience id", () => {
  it("is in the plan of a change to the file, and in the result of the apply that makes a login", async () => {
    f.apps.push(hand());
    expect((await run([file()], { base: [], mode: "check" })).notes).toEqual([`audience id of the login on ${TOOLS}, for the service's config: aud-of-hand`]);
    f.apps = [];
    f.audiences = true;
    const check = await run([file()], { base: [], mode: "check" });
    expect(check.plan.ops.find((o) => o.key === TOOLS)!.reason).toContain("the summary of the apply that makes it shows its audience id");
    const made = await run([file()], { base: [] });
    expect(made.notes.sort()).toEqual([`staging.${TOOLS}`, TOOLS].map((h) => `audience id of the login on ${h}, for the service's config: ${f.apps.find((a) => a.name!.endsWith(` ${h}`))!.aud}`));
    expect(made.notes.join()).not.toContain(DEV);
    expect((await run([file()], { mode: "check" })).notes).toEqual([]);
  });
});
