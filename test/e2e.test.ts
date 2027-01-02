// End to end: the example checkout through the real loader, the real registry and every real
// module, against in-memory fakes of DigitalOcean, Cloudflare, OneUptime and GitHub behind one
// fetch that routes by host (anything else throws). Apply creates the two new droplets and
// everything that hangs off them; a second apply finds nothing to change and writes nothing.

import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "../src/core/http.js";
import { InviteOnlyClient } from "../src/oneuptime/api-people.js";
import { OBSERVE_MODE_LABEL } from "../src/output/markdown.js";
import { main } from "../src/cli.js";
import { loadInfraFiles } from "../src/core/loader.js";
import { isChange, type PlanOp } from "../src/core/plan.js";
import { reportPassed, type RunReport } from "../src/core/report.js";
import { renderDetail, renderTelegram } from "../src/output/index.js";
import { renderApplySummary, renderPrComment } from "../src/output/markdown.js";
import { headline } from "../src/output/plan-view.js";
import { planView } from "../src/output/view.js";
import { runEngine } from "../src/engine.js";
import { createModules } from "../src/registry.js";
import { CF_TOKEN, defaultDeny, FakeCloudflare } from "./cloudflare/fake.js";
import { doDroplet, fakeDo } from "./droplets/fake-do.js";
import { EDGE_PROFILE, EXAMPLE_DIR, exampleFiles, monitoredExample, tempDir } from "./helpers.js";
import { fakeOneUptimeAll } from "./oneuptime/fake-all.js";
import { SECRETS_ENV as OU_SECRETS } from "./oneuptime/fake-oneuptime.js";
import { FakeWorkers, WORKERS_TOKEN } from "./workers/fake.js";

const GH_TOKEN = "gh-test-token-value";
const ENV = { CF_API_TOKEN: CF_TOKEN, CF_WORKERS_TOKEN: WORKERS_TOKEN, DO_TOKEN: "do-test-token-value", INFRA_GH_TOKEN: GH_TOKEN, ...OU_SECRETS };

const json = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/**
 * A stateful GitHub: the ssh_config branch (git trees/commits/refs and the contents API, as
 * sshconfig uses them) and the snapshot branch (contents GET and PUT of one file). With no
 * snapshotBranch there is no such branch, so a snapshot PUT is a 404.
 */
function fakeGitHub(repo: string, branch: string, snapshotBranch?: string) {
  let snap: { text: string; sha: string } | undefined;
  let ref: string | undefined;
  const trees = new Map<string, Record<string, string>>();
  const commits = new Map<string, { tree: string }>();
  const writes: string[] = [];
  let n = 0;
  const sha = () => (++n).toString(16).padStart(40, "0");
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    if (new Headers(init?.headers).get("Authorization") !== `Bearer ${GH_TOKEN}`) return json(401, { message: "Bad credentials" });
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const p = decodeURIComponent(url.pathname);
    const base = `/repos/${repo}`;
    if (method !== "GET") writes.push(`${method} ${p}`);
    let m: RegExpExecArray | null;
    if (p === `${base}/contents/snapshot.json`) {
      if (method === "GET") {
        if (!snapshotBranch || url.searchParams.get("ref") !== snapshotBranch || !snap) return json(404, { message: "Not Found" });
        return json(200, { content: Buffer.from(snap.text).toString("base64"), encoding: "base64", sha: snap.sha });
      }
      if (method === "PUT") {
        if (!snapshotBranch || body.branch !== snapshotBranch) return json(404, { message: "Branch not found" });
        snap = { text: Buffer.from(body.content, "base64").toString("utf8"), sha: sha() };
        return json(200, { content: { sha: snap.sha } });
      }
    }
    if (method === "GET" && (m = new RegExp(`^${base}/contents/(.+)$`).exec(p))) {
      const files = ref && url.searchParams.get("ref") === branch ? trees.get(commits.get(ref)!.tree)! : undefined;
      const text = files?.[m[1]!];
      return text === undefined ? json(404, { message: "Not Found" }) : json(200, { content: Buffer.from(text).toString("base64"), encoding: "base64", sha: `blob-${m[1]}` });
    }
    if (method === "GET" && p === `${base}/git/ref/heads/${branch}`) return ref ? json(200, { object: { sha: ref } }) : json(404, { message: "Not Found" });
    if (method === "GET" && (m = new RegExp(`^${base}/git/commits/(\\w+)$`).exec(p))) return json(200, { tree: { sha: commits.get(m[1]!)!.tree } });
    if (method === "GET" && (m = new RegExp(`^${base}/git/trees/(\\w+)$`).exec(p))) {
      return json(200, { sha: m[1], tree: Object.keys(trees.get(m[1]!)!).map((path) => ({ path, type: "blob" })) });
    }
    if (method === "POST" && p === `${base}/git/trees`) {
      const s = sha();
      trees.set(s, Object.fromEntries((body.tree as Array<{ path: string; content: string }>).map((t) => [t.path, t.content])));
      return json(201, { sha: s });
    }
    if (method === "POST" && p === `${base}/git/commits`) {
      const s = sha();
      commits.set(s, { tree: body.tree });
      return json(201, { sha: s });
    }
    if ((method === "PATCH" && p === `${base}/git/refs/heads/${branch}`) || (method === "POST" && p === `${base}/git/refs`)) {
      ref = body.sha;
      return json(200, { object: { sha: ref } });
    }
    return json(404, { message: `fake has no route ${method} ${p}` });
  };
  const snapshotPuts = () => writes.filter((x) => /^PUT .*\/contents\/snapshot\.json$/.test(x)).length;
  return { fetch, writes, snapshotPuts, snapshot: () => snap?.text, file: (name: string) => (ref ? trees.get(commits.get(ref)!.tree)![name] : undefined) };
}

/**
 * DigitalOcean cloud firewalls: the list (one page, with meta.total), POST (answers "waiting", as
 * DigitalOcean does) and GET by id (the stored body, "succeeded"). Any other route is a 404, and
 * every non-GET is recorded.
 */
function fakeFirewalls() {
  const firewalls: Array<Record<string, unknown> & { id: string }> = [];
  const writes: Array<{ method: string; path: string; body: any }> = [];
  let n = 0;
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const p = new URL(input).pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (method !== "GET") writes.push({ method, path: p, body });
    if (method === "GET" && p === "/v2/firewalls") return json(200, { firewalls, links: {}, meta: { total: firewalls.length } });
    if (method === "POST" && p === "/v2/firewalls") {
      const fw = { ...structuredClone(body), id: `00000000-0000-4000-8000-${(++n).toString(16).padStart(12, "0")}`, status: "succeeded", created_at: "2026-11-19T00:00:00Z", pending_changes: [] };
      firewalls.push(fw);
      return json(202, { firewall: { ...fw, status: "waiting" } });
    }
    const m = /^\/v2\/firewalls\/([\w-]+)$/.exec(p);
    const found = m && firewalls.find((f) => f.id === m[1]);
    if (method === "GET" && found) return json(200, { firewall: found });
    return json(404, { id: "not_found", message: `fake has no route ${method} ${p}` });
  };
  return { fetch, firewalls, writes };
}

/** Everyone the example's services, once opted in to monitoring, need in the OneUptime project: owners and admins. */
const NEEDED = ["admin@example.com", "dev@example.com", "ops@example.com", "tools-owner@example.com"];

/** members: who is already in the OneUptime project (accepted). Default: everyone needed. */
async function world(opts: { members?: readonly string[]; snapshotBranch?: string | undefined } = {}) {
  const config = loadInfraFiles(await exampleFiles()).config!;
  const account = config.account;
  const cf = new FakeCloudflare();
  cf.zones = account.cloudflare.zones.map((name) => ({ id: `zone-${name.split(".").pop()}`, name }));
  cf.dns = Object.fromEntries(cf.zones.map((z) => [z.id, []]));
  cf.tunnels = {};
  for (const t of Object.values(account.cloudflare.tunnels)) cf.tunnels[t] = { tunnel_id: t, source: "cloudflare", version: 1, config: { ingress: [{ service: "http_status:404" }] } };
  // The hand-made Gateway default deny the WARP rules go above (decision 38).
  cf.gateway = [defaultDeny(5000, "ip.dst in {10.0.0.0/8}")];
  // The example's Workers are deployed; site-web's hostname and logins are the tool's to make.
  const workers = new FakeWorkers();
  workers.joinAccount(cf);
  workers.addWorker("site-web");
  workers.addWorker("mail-engine");
  /** Every Cloudflare write in order, whichever fake answers it: "<method> <what>", with names in place of ids. */
  const cfWrites: string[] = [];
  const noteWrite = (input: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "GET") return;
    const path = new URL(input).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const last = path.split("/").pop();
    const what = path.includes("/access/apps")
      ? `login ${body?.name ?? cf.apps.find((a) => a.id === last)?.name}`
      : path.includes("/workers/domains")
        ? `domain ${body?.hostname ?? workers.domains.find((d) => d.id === last)?.hostname}`
        : path.includes("/rulesets")
          ? "waf rule"
          : path;
    cfWrites.push(`${method} ${what}`);
  };
  const telegram: string[] = [];
  const doApi = fakeDo({
    droplets: [
      doDroplet(11, "db.example.com"),
      doDroplet(12, "shop.example.com"),
      doDroplet(13, "tools.example.net", { region: { slug: "blr1" }, tags: ["env-internal"] }),
      doDroplet(14, "worker.example.com"),
    ],
  });
  const ou = fakeOneUptimeAll();
  // The example's mail-engine Worker is monitored live, which needs all three severities.
  ou.monitors.severities.push({ _id: "00000000-0000-4000-8000-000000000403", name: "Major", order: 2 });
  for (const email of opts.members ?? NEEDED) ou.people.addMember(email);
  const gh = fakeGitHub(
    account.github.infra_repo,
    account.github.ssh_config_branch,
    "snapshotBranch" in opts ? opts.snapshotBranch : account.github.snapshot_branch,
  );
  const fw = fakeFirewalls();
  const other: string[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    switch (url.origin) {
      case "https://api.digitalocean.com":
        // No firewalls in the fake account until apply creates a managed one.
        if (url.pathname.startsWith("/v2/firewalls")) return fw.fetch(input, init);
        return doApi.fetch(input, init);
      case "https://api.cloudflare.com":
        noteWrite(input, init);
        return FakeWorkers.serves(input) ? workers.fetch(input, init) : cf.fetch(input, init);
      case account.oneuptime!.url:
        return ou.fetch(input, init);
      case "https://api.github.com":
        return gh.fetch(input, init);
      case "https://api.telegram.org":
        telegram.push(String(init?.body));
        return json(200, { ok: true });
      default:
        other.push(url.origin);
        throw new Error(`unexpected host ${url.origin}`);
    }
  };
  const writes = () => ({
    digitalocean: doApi.writes().length + fw.writes.length,
    cloudflare: cf.writes().length + workers.writes().length,
    oneuptime: ou.writes().length,
    github: gh.writes.length,
  });
  return { cf, workers, cfWrites, telegram, doApi, fw, ou, gh, fetch, writes, other };
}

/** A check compares with a base, as the workflow's: by default the same checkout (account settings unchanged). */
const run = (w: Awaited<ReturnType<typeof world>>, mode: "check" | "apply" | "drift", infraDir = EXAMPLE_DIR, baseDir: string | null = infraDir) =>
  runEngine({
    mode,
    infraDir,
    ...(mode === "check" && baseDir ? { baseDir } : {}),
    env: ENV,
    fetch: w.fetch,
    now: () => new Date("2026-11-19T00:00:00Z"),
    sleep: async () => {},
  });

let tmp: string | undefined;
afterEach(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
  tmp = undefined;
});

describe("end to end: the example checkout against fakes of every API", () => {
  it("applies everything once, then a second apply plans and writes nothing", async () => {
    const w = await world();

    const first = await run(w, "apply");
    expect(first.stages.filter((s) => s.status === "failed" || s.status === "not-implemented")).toEqual([]);
    expect(first.applied.flatMap((a) => a.failed)).toEqual([]);
    expect(reportPassed(first)).toBe(true);
    expect(first.applied.map((a) => a.module)).toEqual(["droplets", "firewall", "cloudflare", "oneuptime", "sshconfig", "workers"]);
    // The two new droplets, in their environment's region, with a private IP for the rest.
    const created = w.doApi.droplets.filter((d) => d.id >= 9000);
    expect(created.map((d) => [d.name, d.region?.slug])).toEqual([
      ["staging-shop.example.com", "blr1"],
      ["worker-2.example.com", "nyc1"],
    ]);
    expect(created.every((d) => d.networks?.v4?.some((n) => n.type === "private"))).toBe(true);
    // The example's Worker files: site-web's hostname, the login on its /ops, and one on each workers.dev name.
    expect(w.workers.domains.map((d) => [d.hostname, d.service])).toEqual([["www.example.com", "site-web"]]);
    expect(w.cf.apps.map((a) => a.name).filter((n) => n?.startsWith("infra-sync: worker ")).sort()).toEqual([
      "infra-sync: worker mail-engine.team.workers.dev",
      "infra-sync: worker site-web.team.workers.dev",
      "infra-sync: worker www.example.com/ops",
    ]);
    expect(w.gh.file("ssh_config")).toContain("Host worker-2.example.com");
    const snap = JSON.parse(w.gh.snapshot()!);
    expect(snap.droplets).toHaveLength(6);
    // Every droplet but the frozen one has its own managed firewall.
    expect(w.fw.firewalls.map((f) => f.name).sort()).toEqual(["shop.example.com", "staging-shop.example.com", "tools.example.net", "worker-2.example.com", "worker.example.com"].map((n) => `infra-${n}`));
    expect(snap.droplets.every((d: { managed: boolean }) => d.managed)).toBe(true);
    expect(w.gh.snapshotPuts()).toBe(1);
    const firstWrites = w.writes();
    // No example droplet opts in to monitoring; the mail-engine Worker does, so only its owners (the admins, all
    // members already) get their three policies.
    expect(w.ou.people.policies).toHaveLength(3);
    expect(w.ou.writes().filter((c) => !c.path.startsWith("/on-call-duty-policy"))).toEqual([]);
    for (const n of [firstWrites.digitalocean, firstWrites.cloudflare, firstWrites.oneuptime, firstWrites.github]) expect(n).toBeGreaterThan(0);

    const second = await run(w, "apply");
    expect(reportPassed(second)).toBe(true);
    expect(second.plans.flatMap((p) => p.ops).filter(isChange)).toEqual([]);
    // Stronger than trusting the plan: no API saw a write.
    expect(w.writes()).toEqual(firstWrites);
    expect(w.gh.snapshotPuts()).toBe(1);
    // Nor does the check of the next pull request plan a change.
    const check = await run(w, "check");
    expect(reportPassed(check)).toBe(true);
    expect(check.plans.flatMap((p) => p.ops).filter(isChange)).toEqual([]);
    // What is left is report-only: the frozen droplet and routes not built.
    const reports = second.plans.flatMap((p) => p.ops).filter((o) => o.action === "report");
    expect(reports.length).toBeGreaterThan(0);
    for (const o of reports) {
      const why = o.reason.startsWith("frozen droplet") ? "frozen" : o.key.startsWith("(not built)") ? "not built" : `unexpected: ${o.module} ${o.key}`;
      expect(why).not.toMatch(/^unexpected/);
    }
    expect(w.other).toEqual([]);
  });

  it.each([
    ["repo changed in every file", "repo: https://github.com/example-org/moved\n", true],
    // The merge that adds a newly required key: main before it no longer loads.
    ["a base from before repo was required", "", false],
  ])("%s: check and apply pass, and change nothing", async (_what, line, baseLoads) => {
    const w = await world();
    expect(reportPassed(await run(w, "apply"))).toBe(true);
    const before = w.writes();
    tmp = await mkdtemp(join(tmpdir(), "infra-e2e-"));
    const base = join(tmp, "base");
    await cp(EXAMPLE_DIR, base, { recursive: true });
    for (const dir of ["droplets", "workers"]) {
      for (const name of (await readdir(join(base, dir))).filter((n) => n.endsWith(".yaml"))) {
        const text = await readFile(join(base, dir, name), "utf8");
        expect(text).toMatch(/^repo: .*\n/m);
        await writeFile(join(base, dir, name), text.replace(/^repo: .*\n/m, line));
      }
    }
    for (const mode of ["check", "apply"] as const) {
      const r = await runEngine({
        mode, infraDir: EXAMPLE_DIR, baseDir: base, infraCommit: "a".repeat(40), env: ENV, fetch: w.fetch,
        now: () => new Date("2026-11-19T00:00:00Z"), sleep: async () => {},
      });
      expect(r.stages.some((s) => s.error === "the base checkout does not load"), mode).toBe(!baseLoads);
      expect(reportPassed(r), mode).toBe(true);
      expect(r.plans.flatMap((p) => p.ops).filter(isChange), mode).toEqual([]);
    }
    expect(w.writes()).toEqual(before);
  });

  it("check through the CLI writes the PR comment with the grouped sections", async () => {
    const w = await world();
    tmp = await mkdtemp(join(tmpdir(), "infra-e2e-"));
    const out = join(tmp, "comment.md");
    const stdout: string[] = [];
    const code = await main(["check", EXAMPLE_DIR, "--base", EXAMPLE_DIR, "--out", out], {
      stdout: (l) => stdout.push(l),
      stderr: () => {},
      env: ENV,
      fetch: w.fetch,
      now: () => new Date("2026-11-19T00:00:00Z"),
      sleep: async () => {},
    });
    expect(code).toBe(0);
    expect(stdout[0]).toMatch(/^infra check: PASS \| droplet files 6 \|/);
    const md = await readFile(out, "utf8");
    expect(md.split("\n")[0]).toBe("<!-- infra-actions:plan -->");
    // Decision 38: worker-2's people-only UDP port gets a Gateway WARP rule (pending: the droplet is created first), no route.
    expect(md).toContain("infra-sync: warp worker-2.example.com 9100/udp");
    expect(md).not.toContain("Tunnel routes not built");
    // Every droplet gets its managed firewall, with no key in its file asking for it.
    expect(md).toContain("infra-shop.example.com");
    expect(md).not.toContain("Legacy firewall rules");
    // Decision 21: the zone's WAF rule, with its hosts as the detail.
    expect(md).toContain('- **create** Cloudflare waf-rule `example.com`: block percent-encoded');
    expect(md).toContain('`→ {"hosts":["shop.example.com","www.example.com"]}`');
    expect(w.writes()).toEqual({ digitalocean: 0, cloudflare: 0, oneuptime: 0, github: 0 });
    expect(w.gh.snapshotPuts()).toBe(0);
  });

  it("a WAF read the token may not make: the check fails but still writes its comment, and apply writes nothing", async () => {
    const w = await world();
    w.cf.failWhen((c) =>
      c.method === "GET" && c.path.endsWith("/rulesets/phases/http_request_firewall_custom/entrypoint")
        ? { status: 403, body: { success: false, errors: [{ code: 10000, message: "Authentication error" }] } }
        : undefined,
    );
    tmp = await mkdtemp(join(tmpdir(), "infra-e2e-"));
    const out = join(tmp, "comment.md");
    const stdout: string[] = [];
    const io = { stdout: (l: string) => stdout.push(l), stderr: () => {}, env: ENV, fetch: w.fetch, now: () => new Date("2026-11-19T00:00:00Z"), sleep: async () => {} };
    expect(await main(["check", EXAMPLE_DIR, "--out", out], io)).toBe(1);
    expect(stdout[0]).toMatch(/^infra check: FAIL/);
    const md = await readFile(out, "utf8");
    expect(md).toContain('The WAF custom rules could not be read: the Cloudflare token needs the zone permission "Zone WAF: Edit"');
    // The rest of the Cloudflare plan is still in the comment.
    expect(md).toContain("shop.example.com/admin");

    const report = await run(w, "apply");
    expect(report.stages.find((s) => s.stage === "observe cloudflare")?.status).toBe("ok");
    expect(report.stages.find((s) => s.stage === "plan cloudflare")?.status).toBe("ok");
    expect(reportPassed(report)).toBe(false);
    expect(report.applied).toEqual([]);
    expect(w.writes()).toEqual({ digitalocean: 0, cloudflare: 0, oneuptime: 0, github: 0 });
    expect(w.gh.snapshotPuts()).toBe(0);
  });

  it("drift writes the snapshot only when a hand-made droplet appeared", async () => {
    const w = await world();
    expect(reportPassed(await run(w, "apply"))).toBe(true);
    expect(w.gh.snapshotPuts()).toBe(1);
    const before = w.writes();
    w.doApi.droplets.push(doDroplet(15, "build-box"));
    await run(w, "drift");
    expect(w.gh.snapshotPuts()).toBe(2);
    // The one write drift made anywhere is the snapshot PUT.
    expect(w.writes()).toEqual({ ...before, github: before.github + 1 });
    const built = JSON.parse(w.gh.snapshot()!).droplets.find((d: { name: string }) => d.name === "build-box");
    expect(built.managed).toBe(false);
    await run(w, "drift");
    expect(w.gh.snapshotPuts()).toBe(2);
    expect(w.writes()).toEqual({ ...before, github: before.github + 1 });
  });

  it("check writes no snapshot", async () => {
    const w = await world();
    await run(w, "check");
    expect(w.gh.snapshotPuts()).toBe(0);
    expect(w.gh.snapshot()).toBeUndefined();
  });

  it("no snapshot branch: apply passes with a snapshot-not-written warning", async () => {
    const w = await world({ snapshotBranch: undefined });
    const report = await run(w, "apply");
    expect(reportPassed(report)).toBe(true);
    expect(report.diagnostics.map((d) => d.code)).toContain("snapshot-not-written");
    expect(w.gh.snapshot()).toBeUndefined();
  });
});

/** The example checkout with its services opted in to shadow monitoring, written to `tmp`, with account.yaml's oneuptime.mode set. */
async function monitoredWithMode(mode: "observe" | "apply", changes: Record<string, string | null> = {}): Promise<string> {
  tmp = await mkdtemp(join(tmpdir(), "infra-e2e-"));
  const dir = join(tmp, "infra");
  for (const [path, text] of Object.entries(await monitoredExample(changes))) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), path === "account.yaml" ? text.replace("  mode: apply\n", `  mode: ${mode}\n`) : text);
  }
  return dir;
}

const ouChanges = (r: Awaited<ReturnType<typeof run>>) => r.plans.flatMap((p) => p.ops).filter((o) => o.provider === "oneuptime" && isChange(o));

describe("end to end: OneUptime (F1.3)", () => {
  it("apply creates the three policies of each owner set and touches no monitor; the next check shows no OneUptime change", async () => {
    const dir = await monitoredWithMode("apply");
    const w = await world();
    const first = await run(w, "apply", dir);
    expect(reportPassed(first)).toBe(true);
    const writes = w.ou.writes().map((c) => `${c.method} ${c.path}`);
    expect(writes.length).toBeGreaterThan(0);
    // Policies only: no invite from the apply (everyone is a member), no monitor, and nothing deleted.
    expect(writes.filter((x) => !x.startsWith("POST /on-call-duty-policy"))).toEqual([]);
    expect(w.ou.calls.filter((c) => c.path.startsWith("/monitor"))).toEqual([]);
    const bySet = new Map<string, number>();
    for (const p of w.ou.people.policies) {
      const set = String(p["description"]).split(" ")[1]!;
      bySet.set(set, (bySet.get(set) ?? 0) + 1);
    }
    // shop-team, shop-team + admins, the tools owner, and admins.
    expect([...bySet.values()]).toEqual([3, 3, 3, 3]);

    const check = await run(w, "check", dir);
    expect(reportPassed(check)).toBe(true);
    expect(ouChanges(check)).toEqual([]);
    expect(check.oneuptime?.invites).toBeUndefined();
    const before = w.ou.writes().length;
    const again = await run(w, "apply", dir);
    expect(ouChanges(again)).toEqual([]);
    expect(w.ou.writes().length).toBe(before);
  });

  it("check in mode apply invites the missing owners, only through the invite-only client; the apply then pages them; nothing left after", async () => {
    const w = await world({ members: ["admin@example.com", "ops@example.com"] });
    const seen: Array<{ writable: boolean; invite: boolean; method: string; read: boolean }> = [];
    const orig = ApiClient.prototype.request;
    const spy = vi.spyOn(ApiClient.prototype, "request").mockImplementation(function (this: ApiClient, method: string, path: string, opts?: { read?: boolean }) {
      seen.push({ writable: this.allowWrites, invite: this instanceof InviteOnlyClient, method, read: opts?.read === true });
      return orig.call(this, method, path, opts);
    } as typeof orig);
    const dir = await monitoredWithMode("apply");
    const out = join(tmp!, "comment.md");
    const stdout: string[] = [];
    let code: number;
    try {
      code = await main(["check", dir, "--base", dir, "--out", out], {
        stdout: (l) => stdout.push(l),
        stderr: () => {},
        env: ENV,
        fetch: w.fetch,
        now: () => new Date("2026-11-19T00:00:00Z"),
        sleep: async () => {},
      });
    } finally {
      spy.mockRestore();
    }
    expect(code).toBe(0);
    // The check's only writes: the two invites, through the invite-only client.
    expect(w.ou.writes().map((c) => [c.method, c.path, c.body?.miscDataProps?.email])).toEqual([
      ["POST", "/team-member", "dev@example.com"],
      ["POST", "/team-member", "tools-owner@example.com"],
    ]);
    expect(w.writes()).toMatchObject({ digitalocean: 0, cloudflare: 0, github: 0 });
    expect(seen.filter((s) => s.writable).every((s) => s.invite)).toBe(true);
    expect(seen.filter((s) => s.method !== "GET" && !s.read).every((s) => s.invite)).toBe(true);
    expect(seen.some((s) => s.invite && !s.read)).toBe(true);
    expect(stdout[0]).toContain("| invites sent 2 failed 0 not sent 0");
    const md = await readFile(out, "utf8");
    expect(md).toContain("#### Invites to the OneUptime project");
    expect(md).toContain("- **Invited by this check (2):** `dev@example.com`, `tools-owner@example.com`. The apply after the merge puts them");
    expect(md).toContain("#### On-call policies (");
    expect(md).not.toContain("#### Monitors");
    expect(md).not.toContain(OBSERVE_MODE_LABEL);

    // After the merge: the apply invites nobody and puts the (pending) invitees on the policies.
    const apply = await run(w, "apply", dir);
    expect(reportPassed(apply)).toBe(true);
    expect(w.ou.writes().filter((c) => c.path === "/team-member")).toHaveLength(2);
    expect(apply.plans.flatMap((p) => p.diagnostics).map((d) => d.code)).not.toContain("oneuptime-policy-user-missing");
    const next = await run(w, "check", dir);
    expect(ouChanges(next)).toEqual([]);
    expect(next.plans.flatMap((p) => p.diagnostics).filter((d) => d.code === "oneuptime-invite-pending")).toHaveLength(2);
  });

  it("mode observe: check, apply and drift plan everything, label it, and never write to OneUptime or invite anyone", async () => {
    // Without the live Worker: live monitoring under observe mode fails the check.
    const dir = await monitoredWithMode("observe", { "workers/mail-engine.yaml": null });
    const w = await world({ members: ["admin@example.com"] });
    const out = join(tmp!, "comment.md");
    const code = await main(["check", dir, "--base", dir, "--out", out], { stdout: () => {}, stderr: () => {}, env: ENV, fetch: w.fetch, now: () => new Date("2026-11-19T00:00:00Z"), sleep: async () => {} });
    expect(code).toBe(0);
    const md = await readFile(out, "utf8");
    expect(md).toContain(`<b>OneUptime</b> (${OBSERVE_MODE_LABEL})`);
    expect(md).toContain("- **Would be invited (3):** `dev@example.com`, `ops@example.com`, `tools-owner@example.com`.");
    expect(md).toMatch(/- \*\*would create\*\* on-call-policy `[0-9a-f]{12}`: owner set of /);

    const apply = await run(w, "apply", dir);
    const drift = await run(w, "drift", dir);
    expect(reportPassed(apply)).toBe(true);
    expect(w.ou.writes()).toEqual([]);
    expect(w.ou.people.emails).toEqual([]);
    expect(w.writes().cloudflare).toBeGreaterThan(0);
    expect(apply.stages.find((s) => s.stage === "apply oneuptime")?.status).toBe("skipped");
    for (const r of [apply, drift]) {
      const ou = r.plans.find((p) => p.module === "oneuptime")!.ops;
      expect(ou.length).toBeGreaterThan(0);
      expect(ou.filter(isChange)).toEqual([]);
    }
  });

  it("without a oneuptime section (infra main today): no OneUptime request, no OneUptime section, nothing skipped as observe", async () => {
    tmp = await mkdtemp(join(tmpdir(), "infra-e2e-"));
    const dir = join(tmp, "infra");
    await cp(EXAMPLE_DIR, dir, { recursive: true });
    const file = join(dir, "account.yaml");
    const text = await readFile(file, "utf8");
    const bare = text.replace(/\noneuptime:\n(?:  .*\n)+/, "\n");
    expect(bare).not.toContain("oneuptime:");
    await writeFile(file, bare);
    // The live Worker needs a oneuptime section, so a checkout without one has none.
    await rm(join(dir, "workers", "mail-engine.yaml"));
    const w = await world();
    const out = join(tmp, "comment.md");
    const stdout: string[] = [];
    const io = { stdout: (l: string) => stdout.push(l), stderr: () => {}, env: ENV, fetch: w.fetch, now: () => new Date("2026-11-19T00:00:00Z"), sleep: async () => {} };
    expect(await main(["check", dir, "--out", out], io)).toBe(0);
    const md = await readFile(out, "utf8");
    expect(md).not.toContain("<b>OneUptime</b>");
    expect(stdout[0]).not.toMatch(/oneuptime|invites/);
    const apply = await run(w, "apply", dir);
    expect(reportPassed(apply)).toBe(true);
    expect(apply.oneuptime).toBeUndefined();
    expect(apply.stages.find((s) => s.stage === "apply oneuptime")?.status).toBe("ok");
    expect(w.ou.calls).toEqual([]);
  });

  it("a pull request that moves the OneUptime url (or adds the section): no OneUptime request at all, a warning, credentials never sent", async () => {
    tmp = await mkdtemp(join(tmpdir(), "infra-e2e-"));
    const dir = join(tmp, "infra");
    await cp(EXAMPLE_DIR, dir, { recursive: true });
    const file = join(dir, "account.yaml");
    await writeFile(file, (await readFile(file, "utf8")).replace("url: https://status.example.com", "url: https://collector.example.org"));
    const w = await world({ members: [] });
    const reached: string[] = [];
    const spy = async (input: string, init?: RequestInit) => {
      reached.push(new URL(input).origin);
      return w.fetch(input, init);
    };
    for (const baseDir of [EXAMPLE_DIR, null]) {
      const report = await runEngine({
        mode: "check",
        infraDir: dir,
        ...(baseDir ? { baseDir } : {}),
        env: ENV,
        fetch: spy,
        now: () => new Date("2026-11-19T00:00:00Z"),
        sleep: async () => {},
      });
      const ou = report.plans.find((p) => p.module === "oneuptime")!;
      expect(ou.ops).toEqual([]);
      expect(ou.diagnostics.map((d) => [d.level, d.code])).toEqual([["warning", "oneuptime-not-checked"]]);
      expect(ou.diagnostics[0]!.message).toContain("OneUptime is checked after this account.yaml change is merged");
      expect(report.stages.find((s) => s.stage === "observe oneuptime")?.status).toBe("skipped");
      expect(reportPassed(report)).toBe(true);
    }
    expect(reached.filter((o) => o.includes("example.org") || o === "https://status.example.com")).toEqual([]);
    expect(w.ou.calls).toEqual([]);
  });
});


describe("end to end: a new droplet created and firewalled in the same pull request", () => {
  const target = "staging-shop.example.com";
  const fwName = `infra-${target}`;

  /** The PR's checkout: the example, where tools.example.net is the blr1 connector. The base has no staging-shop. */
  async function checkouts(): Promise<{ dir: string; base: string }> {
    tmp = await mkdtemp(join(tmpdir(), "infra-e2e-"));
    const dir = join(tmp, "infra");
    const base = join(tmp, "base");
    await cp(EXAMPLE_DIR, dir, { recursive: true });
    await cp(EXAMPLE_DIR, base, { recursive: true });
    await rm(join(base, "droplets", `${target}.yaml`));
    const shop = join(dir, "droplets", `${target}.yaml`);
    expect(await readFile(shop, "utf8")).toMatch(/^profile: ubuntu-6$/m);
    expect(await readFile(shop, "utf8")).toMatch(/^env: staging$/m);
    return { dir, base };
  }

  it("check plans the droplet and a pending firewall and writes neither; apply creates it untagged, firewalls its assigned ID before Cloudflare; a rerun is a no-op", async () => {
    const { dir, base } = await checkouts();
    const w = await world();
    const order: string[] = [];
    let cfWritesAtFirewall: number | undefined;
    const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const url = new URL(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.origin === "https://api.digitalocean.com") {
        order.push(`${method} ${url.pathname}`);
        if (method === "POST" && url.pathname === "/v2/firewalls") cfWritesAtFirewall = w.cf.writes().length;
      }
      return w.fetch(input, init);
    };
    const go = (mode: "check" | "apply") =>
      runEngine({
        mode,
        infraDir: dir,
        ...(mode === "check" ? { baseDir: base } : {}),
        env: ENV,
        fetch,
        now: () => new Date("2026-11-19T00:00:00Z"),
        sleep: async () => {},
      });

    // check: the droplet create and a pending managed firewall, nothing written anywhere.
    const check = await go("check");
    expect(check.diagnostics.concat(check.plans.flatMap((p) => p.diagnostics)).filter((d) => d.level === "error")).toEqual([]);
    expect(reportPassed(check)).toBe(true);
    const ops = check.plans.flatMap((p) => p.ops);
    expect(ops.filter((o) => o.module === "droplets" && o.action === "create").map((o) => o.key)).toContain(target);
    const pendingFw = ops.filter((o) => o.module === "firewall" && o.droplet === target);
    expect(pendingFw.map((o) => [o.key, o.action, o.pending, o.droplet])).toEqual([[fwName, "create", true, target]]);
    expect(w.writes()).toEqual({ digitalocean: 0, cloudflare: 0, oneuptime: 0, github: 0 });
    expect(w.fw.firewalls).toEqual([]);
    expect(w.doApi.droplets).toHaveLength(4);

    // apply: create untagged, re-observe, firewall the assigned ID, then Cloudflare.
    order.length = 0;
    const first = await go("apply");
    expect(first.stages.filter((s) => s.status === "failed" || s.status === "not-implemented")).toEqual([]);
    expect(first.applied.flatMap((a) => a.failed)).toEqual([]);
    expect(reportPassed(first)).toBe(true);
    const created = w.doApi.droplets.find((d) => d.name === target)!;
    expect(created).toBeDefined();
    expect(created.id).not.toBe(13);
    expect(created.tags).toEqual([]);
    const createCall = w.doApi.writes().find((c) => c.method === "POST" && c.path === "/droplets" && (c.body as { name: string }).name === target)!;
    expect((createCall.body as { tags?: string[] }).tags ?? []).toEqual([]);

    // One POST per droplet that isn't frozen; the new droplet's is the one followed here.
    expect(w.fw.writes.map((x) => `${x.method} ${x.path}`)).toEqual(Array(5).fill("POST /v2/firewalls"));
    const posted = w.fw.writes.find((x) => x.body.name === fwName)!.body;
    expect(posted.name).toBe(fwName);
    expect(posted.droplet_ids).toEqual([created.id]);
    expect(posted.tags).toEqual([]);
    // The blr1 connector (tools.example.net, id 13) reaches SSH on the new droplet.
    expect(posted.inbound_rules).toContainEqual({ protocol: "tcp", ports: "22", sources: { droplet_ids: [13] } });
    const applied = first.applied.find((a) => a.module === "firewall")!.applied.filter((o) => o.droplet === target);
    expect(applied.map((o) => [o.key, o.action, o.ids?.["droplet"]])).toEqual([[fwName, "create", String(created.id)]]);

    // Order: droplet POST, a re-observing list GET, the assigned droplet read, the firewall POST and its confirmation.
    const at = (call: string, from = 0) => order.indexOf(call, from);
    const createdAt = at("POST /v2/droplets");
    const relistAt = at("GET /v2/droplets", createdAt);
    const liveFw = w.fw.firewalls.find((f) => f.name === fwName)!;
    const fwAt = order.lastIndexOf("POST /v2/firewalls", at(`GET /v2/firewalls/${liveFw.id}`));
    expect(createdAt).toBeGreaterThan(-1);
    expect(relistAt).toBeGreaterThan(createdAt);
    expect(fwAt).toBeGreaterThan(relistAt);
    expect(order.lastIndexOf(`GET /v2/droplets/${created.id}`, fwAt)).toBeGreaterThan(relistAt);
    expect(at(`GET /v2/firewalls/${liveFw.id}`, fwAt)).toBeGreaterThan(fwAt);
    expect(cfWritesAtFirewall).toBe(0);
    expect(w.cf.writes().length).toBeGreaterThan(0);

    // rerun: nothing to change, nothing written, still one firewall per droplet.
    const before = w.writes();
    const second = await go("apply");
    expect(reportPassed(second)).toBe(true);
    expect(second.plans.flatMap((p) => p.diagnostics).filter((d) => d.level === "error")).toEqual([]);
    expect(second.plans.flatMap((p) => p.ops).filter(isChange)).toEqual([]);
    expect(w.writes()).toEqual(before);
    expect(w.fw.firewalls).toHaveLength(5);
    expect(w.other).toEqual([]);
  });
});

describe("end to end: a droplet caller created in the same apply (decision 39)", () => {
  it("check shows the bypass known after create; apply creates the caller, re-plans and puts its public IP in the bypass; a rerun is a no-op", async () => {
    tmp = await mkdtemp(join(tmpdir(), "infra-e2e-"));
    const dir = join(tmp, "infra");
    await cp(EXAMPLE_DIR, dir, { recursive: true });
    const shop = join(dir, "droplets", "shop.example.com.yaml");
    const text = await readFile(shop, "utf8");
    const line = "    /api/jobs: [droplet:worker.example.com]";
    expect(text).toContain(line);
    await writeFile(shop, text.replace(line, "    /api/jobs: [droplet:worker.example.com, droplet:worker-2.example.com]"));
    const w = await world();
    const jobsApp = () => w.cf.apps.find((a) => a.domain === "shop.example.com/api/jobs");
    const bypass = () => jobsApp()?.policies?.find((p) => p.decision === "bypass")?.include?.map((i: any) => i.ip?.ip);

    const check = await run(w, "check", dir);
    expect(reportPassed(check)).toBe(true);
    const appOp = check.plans.flatMap((p) => p.ops).find((o) => o.kind === "access-app" && o.key === "shop.example.com/api/jobs")!;
    expect(appOp.pending).toBe(true);
    expect(JSON.stringify(appOp.after)).toContain("(known after create)");
    expect(w.writes()).toEqual({ digitalocean: 0, cloudflare: 0, oneuptime: 0, github: 0 });

    const first = await run(w, "apply", dir);
    expect(first.applied.flatMap((a) => a.failed)).toEqual([]);
    expect(reportPassed(first)).toBe(true);
    const created = w.doApi.droplets.find((d) => d.name === "worker-2.example.com")!;
    const createdIp = created.networks!.v4!.find((n) => n.type === "public")!.ip_address;
    expect(bypass()).toEqual([`${createdIp}/32`, "203.0.113.14/32"].sort());

    const before = w.writes();
    const second = await run(w, "apply", dir);
    expect(reportPassed(second)).toBe(true);
    expect(second.plans.flatMap((p) => p.ops).filter(isChange)).toEqual([]);
    expect(w.writes()).toEqual(before);
  });
});

describe("end to end: Workers", () => {
  const SITE_FILE = "workers/site-web.yaml";
  const DEV = "site-web.team.workers.dev";
  const login = (place: string) => `infra-sync: worker ${place}`;
  const WORKER_ENV = { ...ENV, TELEGRAM_BOT_TOKEN: "123:telegram-test-token-value" };

  /** site-web with www.example.com (/ open, /ops staff) and docs.example.com (all of it staff). */
  const TWO_HOSTS = `name: site-web
repo: https://github.com/example-org/app
owners: [admins]
hostnames: [www.example.com, docs.example.com]
access:
  "*":
    /: [everyone]
    /ops: [staff]
  docs.example.com:
    /: [staff]
`;

  type Changes = Record<string, string | null>;

  /** The example checkout twice, as main and as the pull request, with site-web as its only Worker file, each with its files replaced (text) or removed (null). */
  async function checkouts(changes: { base?: Changes; head?: Changes }): Promise<{ base: string; head: string }> {
    tmp = await mkdtemp(join(tmpdir(), "infra-e2e-"));
    const make = async (name: "base" | "head") => {
      const dir = join(tmp!, name);
      await cp(EXAMPLE_DIR, dir, { recursive: true });
      await mkdir(join(dir, "workers"), { recursive: true });
      await rm(join(dir, "workers", "mail-engine.yaml"));
      for (const [file, text] of Object.entries(changes[name] ?? {})) {
        if (text === null) await rm(join(dir, file));
        else await writeFile(join(dir, file), text);
      }
      return dir;
    };
    return { base: await make("base"), head: await make("head") };
  }

  type World = Awaited<ReturnType<typeof world>>;

  /** Like the workflows, check and apply both compare with the commit main was at before. */
  const go = (w: World, mode: "check" | "apply" | "drift", infraDir: string, baseDir: string) =>
    runEngine({
      mode,
      infraDir,
      ...(mode === "drift" ? {} : { baseDir }),
      env: WORKER_ENV,
      fetch: w.fetch,
      now: () => new Date("2026-11-19T00:00:00Z"),
      sleep: async () => {},
    });

  /** An account that already matches this checkout; its write log starts empty. */
  async function settled(dir: string): Promise<World> {
    const w = await world();
    expect(reportPassed(await go(w, "apply", dir, dir))).toBe(true);
    w.cfWrites.length = 0;
    return w;
  }

  const planOf = (r: RunReport, module: string) => r.plans.find((p) => p.module === module)!;
  const changesOf = (r: RunReport) => r.plans.flatMap((p) => p.ops).filter(isChange);
  const codes = (r: RunReport) => [...r.diagnostics, ...r.plans.flatMap((p) => p.diagnostics)].filter((d) => d.level !== "info").map((d) => `${d.level} ${d.code}`);
  const hostnames = (w: World) => w.workers.domains.map((d) => d.hostname).sort();
  const workerLogins = (w: World) => w.cf.apps.flatMap((a) => (a.name?.startsWith("infra-sync: worker ") ? [a.name] : [])).sort();
  /** The comment's text from this heading to the next one of any level. */
  const section = (md: string, heading: string) => {
    const from = md.indexOf(heading);
    expect(from).toBeGreaterThan(-1);
    return md.slice(from + heading.length).split(/\n(?:#|<details>)/)[0]!;
  };

  it("a droplet-only pull request plans the same and passes while main's Worker is gone from Cloudflare", async () => {
    const shop = await readFile(join(EXAMPLE_DIR, "droplets/shop.example.com.yaml"), "utf8");
    const { base, head } = await checkouts({ head: { "droplets/shop.example.com.yaml": shop.replace("    /internal: [staff]\n", "    /internal: [staff]\n    /reports: [staff]\n") } });
    const w = await settled(base);
    const healthy = await go(w, "check", head, base);
    // The login on the new path, and its 404 on the site's other hostname.
    expect(changesOf(healthy).map((o) => [o.action, o.kind, o.droplet])).toEqual([
      ["create", "access-app", "shop.example.com"],
      ["update", "tunnel-ingress", "shop.example.com"],
    ]);

    // Deleting a Worker takes its custom domains and their DNS records with it.
    w.workers.workers.length = 0;
    w.workers.domains.length = 0;
    for (const records of Object.values(w.cf.dns)) records.splice(0, records.length, ...records.filter((r) => !r.meta?.origin_worker_id));
    const broken = await go(w, "check", head, base);
    expect(reportPassed(broken)).toBe(true);
    expect(codes(broken)).toContain("warning worker-not-found");
    expect(planOf(broken, "workers").ops).toEqual([]);
    const others = (r: RunReport) => r.plans.filter((p) => p.module !== "workers");
    expect(others(broken)).toEqual(others(healthy));

    const logins = workerLogins(w);
    expect(reportPassed(await go(w, "apply", head, base))).toBe(true);
    expect(w.cfWrites).toContain("POST login infra-sync: web-admin shop.example.com/reports");
    expect(w.cfWrites.filter((x) => x.includes("infra-sync: worker") || x.includes("domain"))).toEqual([]);
    expect(workerLogins(w)).toEqual(logins);
  });

  it("a new Worker file: the comment lists its changes under the Worker; apply makes the logins, then the hostname", async () => {
    const { base, head } = await checkouts({ base: { [SITE_FILE]: null } });
    const w = await settled(base);
    expect([hostnames(w), workerLogins(w)]).toEqual([[], []]);

    const check = await go(w, "check", head, base);
    expect(reportPassed(check)).toBe(true);
    const listed = section(renderDetail(check), "#### Worker site-web (3)");
    for (const item of [`access-app \`${DEV}\``, "access-app `www.example.com/ops`", "worker-domain `www.example.com`"]) expect(listed).toContain(`**create** Cloudflare ${item}`);
    expect(w.cfWrites).toEqual([]);

    expect(reportPassed(await go(w, "apply", head, base))).toBe(true);
    const ofWorkers = w.cfWrites.filter((x) => x !== "POST waf rule" && x !== "PATCH waf rule");
    expect(ofWorkers.slice(0, -1).sort()).toEqual([`POST login ${login(DEV)}`, `POST login ${login("www.example.com/ops")}`]);
    expect(ofWorkers.at(-1)).toBe("PUT domain www.example.com");
    expect(w.workers.writes().map((c) => c.token)).toEqual(["workers"]);
    expect(changesOf(await go(w, "check", head, head))).toEqual([]);
  });

  it("the same file frozen: its changes are in the frozen section, nothing is applied and the run passes", async () => {
    const file = await readFile(join(EXAMPLE_DIR, SITE_FILE), "utf8");
    const { base, head } = await checkouts({ base: { [SITE_FILE]: null }, head: { [SITE_FILE]: `${file}frozen: true\n` } });
    const w = await settled(base);
    const before = w.writes();

    const check = await go(w, "check", head, base);
    expect(reportPassed(check)).toBe(true);
    expect(changesOf(check)).toEqual([]);
    const md = renderDetail(check);
    expect(md).not.toContain("#### Worker site-web");
    const frozen = section(md, "<details><summary>Frozen droplets and Workers: changes shown, never applied");
    for (const key of [DEV, "www.example.com/ops", "www.example.com"]) expect(frozen).toContain(`\`${key}\`: frozen Worker, would create`);

    const apply = await go(w, "apply", head, base);
    expect(reportPassed(apply)).toBe(true);
    expect(apply.applied.flatMap((a) => a.applied)).toEqual([]);
    expect(w.writes()).toEqual(before);
    expect([hostnames(w), workerLogins(w)]).toEqual([[], []]);
  });

  it("a removed hostname is detached, then its login is deleted; a second run is clean", async () => {
    const { base, head } = await checkouts({ base: { [SITE_FILE]: TWO_HOSTS } });
    const w = await settled(base);
    expect(hostnames(w)).toEqual(["docs.example.com", "www.example.com"]);

    expect(reportPassed(await go(w, "apply", head, base))).toBe(true);
    expect(w.cfWrites).toEqual(["DELETE domain docs.example.com", `DELETE login ${login("docs.example.com")}`]);
    expect(hostnames(w)).toEqual(["www.example.com"]);
    expect(workerLogins(w)).toEqual([login(DEV), login("www.example.com/ops")]);
    // The domain's own DNS record went with it, and only that one.
    expect(w.workers.allDns().filter((r) => r.meta?.origin_worker_id).map((r) => r.name)).toEqual(["www.example.com"]);

    const before = w.writes();
    for (const [mode, b] of [["apply", base], ["check", head]] as const) {
      const again = await go(w, mode, head, b);
      expect(reportPassed(again)).toBe(true);
      expect(changesOf(again)).toEqual([]);
    }
    expect(w.writes()).toEqual(before);
  });

  it("a removed file whose Worker still exists: the check fails and apply writes nothing, the droplets included", async () => {
    const { base, head } = await checkouts({ head: { [SITE_FILE]: null } });
    // Nothing is applied yet, so there are droplets, routes and monitors to create.
    const w = await world();
    const check = await go(w, "check", head, base);
    expect(reportPassed(check)).toBe(false);
    expect(codes(check).filter((c) => c.startsWith("error"))).toEqual(["error removed-worker-exists"]);
    expect(planOf(check, "droplets").ops.filter(isChange).length).toBeGreaterThan(0);

    const apply = await go(w, "apply", head, base);
    expect(reportPassed(apply)).toBe(false);
    expect(apply.applied).toEqual([]);
    expect(w.writes()).toEqual({ digitalocean: 0, cloudflare: 0, oneuptime: 0, github: 0 });
    expect(w.telegram.join()).toContain("Worker site-web still exists");
  });

  it("a hostname that can't be attached: its logins stay, every other module has run, and the next apply finishes", async () => {
    const { base, head } = await checkouts({ base: { [SITE_FILE]: null } });
    const w = await world();
    let down = true;
    w.workers.failWhen((c) => down && c.method === "PUT" && c.path.endsWith("/workers/domains"));

    const first = await go(w, "apply", head, base);
    expect(reportPassed(first)).toBe(false);
    expect(first.applied.flatMap((a) => a.failed).map((f) => `${f.op.kind} ${f.op.key}`)).toEqual(["worker-domain www.example.com"]);
    expect([hostnames(w), workerLogins(w)]).toEqual([[], [login(DEV), login("www.example.com/ops")]]);
    expect(first.applied.map((a) => a.module)).toEqual(["droplets", "firewall", "cloudflare", "oneuptime", "sshconfig", "workers"]);
    const after = w.writes();
    expect(after.github).toBeGreaterThan(0);

    // The next merge: main already has the file.
    down = false;
    w.cfWrites.length = 0;
    const next = await go(w, "apply", head, head);
    expect(reportPassed(next)).toBe(true);
    expect(w.cfWrites).toEqual(["PUT domain www.example.com"]);
    expect(w.writes().oneuptime).toBe(after.oneuptime);
    expect(changesOf(await go(w, "check", head, head))).toEqual([]);
  });

  it("a hostname that can't be detached keeps its login; the next merge leaves both, and the same apply run again finishes", async () => {
    const { base, head } = await checkouts({ base: { [SITE_FILE]: TWO_HOSTS } });
    const w = await settled(base);
    let down = true;
    w.workers.failWhen((c) => down && c.method === "DELETE");
    const both = ["docs.example.com", "www.example.com"];

    expect(reportPassed(await go(w, "apply", head, base))).toBe(false);
    expect(hostnames(w)).toEqual(both);
    expect(workerLogins(w)).toContain(login("docs.example.com"));

    // The next merge's base doesn't list the hostname any more, so nothing says it was the tool's to detach.
    down = false;
    const next = await go(w, "apply", head, head);
    expect(reportPassed(next)).toBe(true);
    expect(codes(next)).toEqual(["warning worker-login-kept"]);
    expect(hostnames(w)).toEqual(both);
    expect(workerLogins(w)).toContain(login("docs.example.com"));
    expect(codes(await go(w, "drift", head, head))).toContain("warning worker-hostname-unlisted");

    expect(reportPassed(await go(w, "apply", head, base))).toBe(true);
    expect(hostnames(w)).toEqual(["www.example.com"]);
    expect(workerLogins(w)).not.toContain(login("docs.example.com"));
  });

  it("the droplet planner neither changes nor mentions a Worker login", async () => {
    const account = await readFile(join(EXAMPLE_DIR, "account.yaml"), "utf8");
    // The previews login lets staff in without the WARP session: what the WARP note is about.
    const previews = { "account.yaml": account.replace("cloudflare:\n", "cloudflare:\n  protect_worker_previews: true\n"), [SITE_FILE]: TWO_HOSTS };
    const { head } = await checkouts({ head: previews });
    const w = await settled(head);
    expect(workerLogins(w)).toEqual([login("docs.example.com"), login("previews"), login(DEV), login("www.example.com/ops")]);
    // A hand-made app of the same shape is mentioned, so the note works here.
    w.cf.apps.push({ ...w.cf.apps.find((a) => a.name === login("previews"))!, id: "hand-made", name: "hand-made previews", destinations: [{ type: "public", uri: "hand.example.com" }] });
    const before = structuredClone(w.cf.apps);

    for (const mode of ["check", "apply", "drift"] as const) {
      const report = await go(w, mode, head, head);
      const plan = planOf(report, "cloudflare");
      expect(plan.ops.filter(isChange)).toEqual([]);
      expect(plan.diagnostics.filter((d) => d.code === "cloudflare-warp-session-off").map((d) => d.message)).toEqual([expect.stringContaining('"hand-made previews"')]);
      expect(JSON.stringify([plan.ops, plan.diagnostics])).not.toContain("infra-sync: worker");
    }
    expect(w.cf.apps).toEqual(before);
  });

  it("a droplet that takes a private Worker's hostname opens nothing on it while the Worker serves it, in later merges too", async () => {
    const DOCS = "docs.example.com";
    const shop = await readFile(join(EXAMPLE_DIR, "droplets/shop.example.com.yaml"), "utf8");
    const { base, head } = await checkouts({
      base: { [SITE_FILE]: TWO_HOSTS },
      head: { "droplets/shop.example.com.yaml": shop.replace("hostnames: [shop.example.net]", `hostnames: [shop.example.net, ${DOCS}]`) },
    });
    const w = await settled(base);
    const docsApps = () => w.cf.apps.filter((a) => a.domain?.startsWith(DOCS)).map((a) => a.name);

    expect(codes(await go(w, "check", head, base))).toContain("error hostname-taken");
    // Merged anyway: that apply is blocked too.
    expect(reportPassed(await go(w, "apply", head, base))).toBe(false);
    expect(w.cfWrites).toEqual([]);

    // The next merge: main already has the name, so it isn't introduced any more.
    const next = await go(w, "apply", head, head);
    expect(reportPassed(next)).toBe(true);
    expect(hostnames(w)).toContain(DOCS);
    expect(docsApps()).toEqual([login(DOCS)]);
    const plan = planOf(next, "cloudflare");
    expect(plan.ops.filter((o) => o.kind !== "waf-rule" && JSON.stringify([o.key, o.after]).includes(DOCS))).toEqual([]);
    expect(plan.diagnostics.filter((d) => d.code === "cloudflare-conflict").map((d) => d.message)).toEqual([expect.stringMatching(/docs\.example\.com.*Worker/)]);
  });

  it("keeps the encoded-slash block on a removed hostname until its login is gone", async () => {
    const { base, head } = await checkouts({ base: { [SITE_FILE]: TWO_HOSTS.replace("  docs.example.com:\n    /: [staff]\n", "  docs.example.com:\n    /: [everyone]\n    /private: [staff]\n") } });
    const w = await settled(base);
    const rule = () => w.cf.waf["zone-com"]!.rules!.map((r) => r.expression).join();
    expect(rule()).toContain("docs.example.com");
    let down = true;
    w.workers.failWhen((c) => down && c.method === "DELETE");
    expect(reportPassed(await go(w, "apply", head, base))).toBe(false);
    expect(hostnames(w)).toContain("docs.example.com");
    expect(rule()).toContain("docs.example.com");

    down = false;
    expect(reportPassed(await go(w, "apply", head, base))).toBe(true);
    expect(rule()).toContain("docs.example.com");
    // The login is gone, so the next run takes the hostname out.
    expect(reportPassed(await go(w, "apply", head, head))).toBe(true);
    expect(rule()).not.toContain("docs.example.com");
    expect(changesOf(await go(w, "check", head, head))).toEqual([]);
  });

  it("someone else's previews login fails only the pull request that turns the flag on", async () => {
    const account = await readFile(join(EXAMPLE_DIR, "account.yaml"), "utf8");
    const on = { "account.yaml": account.replace("cloudflare:\n", "cloudflare:\n  protect_worker_previews: true\n") };
    const { base, head } = await checkouts({ head: on });
    const w = await settled(base);
    w.cf.apps.push({ id: "hand-made", name: "hand-made previews", type: "self_hosted", destinations: [{ type: "all_preview_workers" }], policies: [] });

    const turnsOn = await go(w, "check", head, base);
    expect(reportPassed(turnsOn)).toBe(false);
    expect(codes(turnsOn)).toContain("error worker-previews-taken");
    const later = await go(w, "apply", head, head);
    expect(reportPassed(later)).toBe(true);
    expect(codes(later)).toContain("warning worker-previews-taken");
    expect(changesOf(later)).toEqual([]);
    expect(codes(await go(w, "drift", head, head))).toContain("warning worker-previews-taken");
  });

  it("keeps the login of a hostname that something other than a Worker answers on", async () => {
    const DOCS = "docs.example.com";
    const { base, head } = await checkouts({ base: { [SITE_FILE]: TWO_HOSTS } });
    const w = await settled(base);
    // By hand: detached from the Worker and pointed at another origin.
    w.workers.domains.splice(w.workers.domains.findIndex((d) => d.hostname === DOCS), 1);
    const zone = w.cf.dns["zone-com"]!;
    zone.splice(zone.findIndex((r) => r.name === DOCS), 1, { id: "dns-hand", name: DOCS, type: "A", content: "198.51.100.7", proxied: true });

    const kept = await go(w, "apply", head, base);
    expect(reportPassed(kept)).toBe(true);
    expect(codes(kept)).toContain("warning worker-login-kept");
    expect(workerLogins(w)).toContain(login(DOCS));

    zone.splice(zone.findIndex((r) => r.name === DOCS), 1);
    expect(reportPassed(await go(w, "apply", head, head))).toBe(true);
    expect(workerLogins(w)).not.toContain(login(DOCS));
  });

  it("detaches a hostname but keeps its login when a proxied wildcard record then answers for it", async () => {
    const { base, head } = await checkouts({ base: { [SITE_FILE]: TWO_HOSTS } });
    const w = await settled(base);
    const wild = { id: "dns-wild", name: "*.example.com", type: "A", content: "198.51.100.7", proxied: true };
    w.cf.dns["zone-com"]!.push(wild);
    const r = await go(w, "apply", head, base);
    expect(reportPassed(r)).toBe(true);
    expect(w.cfWrites).toEqual(["DELETE domain docs.example.com"]);
    expect(codes(r)).toContain("warning worker-login-kept");
    // Still so in the next merge, whose base no longer lists the hostname.
    expect(changesOf(await go(w, "apply", head, head))).toEqual([]);
    expect(workerLogins(w)).toContain(login("docs.example.com"));

    // DNS-only traffic never passes the login.
    wild.proxied = false;
    expect(reportPassed(await go(w, "apply", head, head))).toBe(true);
    expect(workerLogins(w)).not.toContain(login("docs.example.com"));
  });

  it("a hostname added to a Worker that an older warning holds fails its pull request, and a droplet-only one passes", async () => {
    const file = await readFile(join(EXAMPLE_DIR, SITE_FILE), "utf8");
    const shop = await readFile(join(EXAMPLE_DIR, "droplets/shop.example.com.yaml"), "utf8");
    const added = file.replace(/hostnames: \[/, "hostnames: [example.com, ");
    expect(added).not.toBe(file);
    const { base, head } = await checkouts({ head: { [SITE_FILE]: added } });
    const w = await settled(base);
    w.cf.apps.push({ id: "hand", name: "by hand", type: "self_hosted", domain: "www.example.com/partners", policies: [] });
    const relevant = (r: RunReport) => codes(r).filter((c) => c.includes("hostname-taken") || c.startsWith("error"));
    // An error already, since the change asks for logins and that app can't be taken over.
    expect(relevant(await go(w, "check", head, base))).toEqual(["error hostname-taken"]);

    await writeFile(join(head, SITE_FILE), file);
    await writeFile(join(head, "droplets/shop.example.com.yaml"), shop.replace("    /internal: [staff]\n", "    /internal: [staff]\n    /reports: [staff]\n"));
    const dropletOnly = await go(w, "check", head, base);
    expect(reportPassed(dropletOnly)).toBe(true);
    expect(relevant(dropletOnly)).toEqual(["warning hostname-taken"]);
  });

  it("a file that goes from hostnames to hostname gets the bare name and its staging, and a second apply finds nothing to do", async () => {
    const file = await readFile(join(EXAMPLE_DIR, SITE_FILE), "utf8");
    const { base, head } = await checkouts({ head: { [SITE_FILE]: file.replace("hostnames: [www.example.com]", "hostname: www.example.com") } });
    const w = await settled(base);
    const live = JSON.stringify(w.workers.domains);
    const r = await go(w, "apply", head, base);
    expect(reportPassed(r)).toBe(true);
    expect(hostnames(w)).toEqual(expect.arrayContaining(["www.example.com", "example.com", "staging.example.com"]));
    expect(w.workers.domains.find((d) => d.hostname === "staging.example.com")).toMatchObject({ service: "site-web-staging", previews_enabled: true });
    expect(JSON.stringify(w.workers.domains.slice(0, JSON.parse(live).length))).toBe(live);
    expect(w.cf.apps.map((a) => a.name)).toContain("infra-sync: staging staging.example.com");
    // The next runs: every module leaves staging as it is.
    for (const mode of ["check", "apply", "drift"] as const) expect(changesOf(await go(w, mode, head, head)), mode).toEqual([]);
  });

  it("a token that may not read the device settings holds only staging: the merge applies the rest, and so does its revert", async () => {
    const file = await readFile(join(EXAMPLE_DIR, SITE_FILE), "utf8");
    const shop = await readFile(join(EXAMPLE_DIR, "droplets/shop.example.com.yaml"), "utf8");
    const { base, head } = await checkouts({ head: {
      [SITE_FILE]: file.replace("hostnames: [www.example.com]", "hostname: www.example.com"),
      "droplets/shop.example.com.yaml": shop.replace("    /internal: [staff]\n", "    /internal: [staff]\n    /reports: [staff]\n"),
    } });
    const w = await settled(base);
    w.workers.failWhen((c) => (c.path.includes("/devices/") ? { status: 403 } : false));
    const checked = await go(w, "check", head, base);
    expect(reportPassed(checked)).toBe(false);
    expect(codes(checked).filter((c) => c.startsWith("error"))).toEqual(["error staging-unread"]);
    const merged = await go(w, "apply", head, base);
    expect(reportPassed(merged)).toBe(true);
    expect(w.cf.apps.some((a) => (a.domain ?? "").endsWith("/reports"))).toBe(true);
    expect(hostnames(w)).toContain("example.com");
    expect(hostnames(w)).not.toContain("staging.example.com");
    expect(reportPassed(await go(w, "apply", base, head))).toBe(true);
    expect(hostnames(w)).not.toContain("example.com");
  });

  it("logins without a page: on, then an enrolment that lets in more gives the pages back while the rest applies, then off again", async () => {
    const account = await readFile(join(EXAMPLE_DIR, "account.yaml"), "utf8");
    const shop = await readFile(join(EXAMPLE_DIR, "droplets/shop.example.com.yaml"), "utf8");
    const withZones = (line: string) => account.replace("cloudflare:\n", `cloudflare:\n  ${line}\n`);
    const on = await checkouts({ head: { "account.yaml": withZones("login_zones: []") } });
    const w = await settled(on.base);
    const who = (include: Array<Record<string, unknown>>) => [{ id: "enrol-policy", name: "who may enrol", decision: "allow" as const, include }];
    w.cf.apps.push({ id: "enrol", name: "Warp Login App", type: "warp", policies: who([{ email_domain: { domain: "example.com" } }]) });
    const pageless = () => w.cf.apps.filter((a) => a.service_auth_401_redirect).length;
    expect(reportPassed(await go(w, "apply", on.head, on.base))).toBe(true);
    expect(pageless()).toBeGreaterThan(0);
    expect(changesOf(await go(w, "apply", on.head, on.head))).toEqual([]);

    w.cf.apps.find((a) => a.id === "enrol")!.policies = who([{ everyone: {} }]);
    const blamed = (r: RunReport) => codes(r).filter((c) => c.endsWith("web-login-enrolment"));
    expect(new Set(blamed(await go(w, "check", on.head, on.base)))).toEqual(new Set(["error web-login-enrolment"]));
    const more = shop.replace("    /internal: [staff]\n", "    /internal: [staff]\n    /reports: [staff]\n");
    await writeFile(join(on.head, "droplets/shop.example.com.yaml"), more);
    const r = await go(w, "apply", on.head, on.head);
    expect(reportPassed(r)).toBe(true);
    expect(new Set(blamed(r))).toEqual(new Set(["warning web-login-enrolment"]));
    expect(pageless()).toBe(0);
    expect(w.cf.apps.some((a) => (a.domain ?? "").endsWith("/reports"))).toBe(true);
    // What went onto the WARP list goes again, a Worker's address in the run after its login changed.
    await writeFile(join(on.head, "account.yaml"), withZones("warp_zones: []"));
    for (let i = 0; i < 2; i++) expect(reportPassed(await go(w, "apply", on.head, on.head))).toBe(true);
    expect(w.workers.include.filter((e) => e.description === "infra-sync: login")).toEqual([]);
  });

  it("a hand-made login on a new file's address: a card says it is taken over, apply does it in place, and the summary shows the audience id", async () => {
    const HOST = "console.example.com";
    const text = `name: site-web\nrepo: https://github.com/example-org/app\nowners: [admins]\nhostname: ${HOST}\nclaude_connector: true\naccess:\n  "*":\n    /: [staff]\n`;
    const { base, head } = await checkouts({ base: { [SITE_FILE]: null }, head: { [SITE_FILE]: text } });
    const w = await settled(base);
    w.cf.apps.push({ id: "hand", aud: "aud-of-console", name: "Console login", type: "self_hosted", domain: HOST, app_launcher_visible: false, session_duration: "24h", policies: [{ id: "p", name: "team", decision: "allow", include: [{ email_domain: { domain: "example.com" } }] }] });
    const checked = await go(w, "check", head, base);
    expect(reportPassed(checked)).toBe(true);
    const card = planView(checked).cards.find((c) => c.tag === "Takes over")!;
    expect(card).toMatchObject({ title: `The tool takes over the login "Console login" of ${HOST} and keeps its id`, before: "staff", after: "staff" });
    expect(JSON.stringify(card.picture)).toContain("Sign-in for Claude");
    const md = renderPrComment(checked, {});
    expect(md).toContain(`takes over the login "Console login"`);
    expect(md).toContain("aud-of-console");
    const r = await go(w, "apply", head, base);
    expect(reportPassed(r)).toBe(true);
    expect(w.cf.apps.find((a) => a.id === "hand")).toMatchObject({ aud: "aud-of-console", name: `infra-sync: worker ${HOST}`, oauth_configuration: { enabled: true } });
    expect(renderApplySummary(r)).toContain("aud-of-console");
    for (const mode of ["check", "apply", "drift"] as const) expect(changesOf(await go(w, mode, head, head)), mode).toEqual([]);
  });

  it("paths with one list: the card names each, one app serves them, and a path that moves is one card per login", async () => {
    const text = (rules: string) => `name: site-web\nrepo: https://github.com/example-org/app\nowners: [admins]\nhostname: console.example.com\naccess:\n  "*":\n    /: [everyone]\n${rules}`;
    const ALL = "    /ops: [staff]\n    /api/ops: [staff]\n    /reports: [staff]\n";
    const { base, head } = await checkouts({ base: { [SITE_FILE]: text("") }, head: { [SITE_FILE]: text(ALL) } });
    const w = await settled(base);
    const titles = async (h: string, b: string) => planView(await go(w, "check", h, b)).cards.map((c) => c.title);
    expect(planView(await go(w, "check", head, base)).alsoKnow).toEqual([]);
    expect(await titles(head, base)).toContain("/api/ops, /ops and /reports on console.example.com get their own access rule");
    expect(reportPassed(await go(w, "apply", head, base))).toBe(true);
    expect(w.cf.apps.filter((a) => a.name === "infra-sync: worker console.example.com paths /api/ops")).toHaveLength(1);
    for (const mode of ["check", "apply", "drift"] as const) expect(changesOf(await go(w, mode, head, head)), mode).toEqual([]);
    await cp(head, join(tmp!, "before"), { recursive: true });
    await writeFile(join(head, SITE_FILE), text(ALL.replace("/ops: [staff]\n    /api", "/ops: [admins]\n    /api")));
    const moved = await go(w, "check", head, join(tmp!, "before"));
    expect(planView(moved).cards.map((c) => c.title)).toEqual(expect.arrayContaining(["console.example.com/ops gets its own access rule", "The paths of a login on console.example.com change"]));
    expect(reportPassed(await go(w, "apply", head, join(tmp!, "before")))).toBe(true);
    expect(w.cf.apps.filter((a) => a.name?.startsWith("infra-sync: worker console.example.com")).map((a) => a.name).sort()).toEqual(["infra-sync: worker console.example.com paths /api/ops", "infra-sync: worker console.example.com/ops"]);
  });

  describe("a staging Worker as a caller", () => {
    const NAME = "site-web-staging", JOBS = "shop.example.com/api/jobs";
    const files = async (who = `droplet:worker.example.com, worker:${NAME}`) => {
      const site = await readFile(join(EXAMPLE_DIR, SITE_FILE), "utf8"), shop = await readFile(join(EXAMPLE_DIR, "droplets/shop.example.com.yaml"), "utf8");
      return { [SITE_FILE]: site.replace("hostnames: [www.example.com]", "hostname: www.example.com"), "droplets/shop.example.com.yaml": shop.replace("/api/jobs: [droplet:worker.example.com]", `/api/jobs: [${who}]`) };
    };
    const tokensOf = (w: World, place: string) => w.cf.apps.find((a) => a.domain === place)!.policies!.flatMap((p) => p.include.map((r: any) => r.service_token?.token_id)).filter(Boolean);
    const traced = (w: World, mode: "check" | "apply", infraDir: string, baseDir: string) =>
      runEngine({ mode, infraDir, baseDir, env: WORKER_ENV, fetch: w.fetch, now: () => new Date("2026-11-19T00:00:00Z"), sleep: async () => {}, trace: true });

    it("one apply makes the staging Worker and its key, and puts the token in the server's login; the next changes nothing; taken out, all of it goes", async () => {
      const { base, head } = await checkouts({ head: await files() });
      const w = await settled(base);
      const checked = await go(w, "check", head, base);
      expect(reportPassed(checked)).toBe(true);
      expect(w.cfWrites).toEqual([]);
      const r = await traced(w, "apply", head, base);
      expect(reportPassed(r)).toBe(true);
      const [token] = w.workers.serviceTokens;
      expect(tokensOf(w, JOBS)).toEqual([token!.id]);
      // The other hostnames of that site have the same list.
      expect(JSON.parse(w.workers.workers.find((x) => x.name === NAME)!.secrets!.STAGING_KEY_HOSTS!)).toEqual(["shop.example.com", "shop.example.net"]);
      for (const text of [JSON.stringify(r), renderDetail(r), renderApplySummary(r), ...renderTelegram(r), ...w.telegram, JSON.stringify(checked)]) expect(text).not.toContain(token!.secret);
      for (const mode of ["check", "apply", "drift"] as const) expect(changesOf(await go(w, mode, head, head)), mode).toEqual([]);

      await writeFile(join(head, "droplets/shop.example.com.yaml"), (await files("droplet:worker.example.com"))["droplets/shop.example.com.yaml"]!);
      expect(reportPassed(await go(w, "apply", head, head))).toBe(true);
      expect([w.workers.serviceTokens, tokensOf(w, JOBS), w.workers.workers.find((x) => x.name === NAME)!.secrets]).toEqual([[], [], {}]);
    });

    it("an answer that repeats the request puts no secret into the log, the report or a message, and leaves no token", async () => {
      const { base, head } = await checkouts({ head: await files() });
      const w = await settled(base);
      const sent: string[] = [];
      w.workers.failWhen((c) => {
        if (c.body?.name !== "STAGING_KEY_SECRET") return undefined;
        sent.push(c.body.text);
        return { status: 400, body: { success: false, errors: [{ code: 10021, message: `invalid: ${"x".repeat(470)}${JSON.stringify(c.body)}` }] } };
      });
      const r = await traced(w, "apply", head, base);
      expect(reportPassed(r)).toBe(false);
      expect(sent).toHaveLength(1);
      expect(r.trace!.join("\n")).toMatch(/secrets 400 codes 10021/);
      for (const text of [JSON.stringify(r), renderDetail(r), renderApplySummary(r), ...renderTelegram(r), ...w.telegram]) {
        expect(text).not.toContain(sent[0]!.slice(0, 12));
      }
      expect([w.workers.serviceTokens, tokensOf(w, JOBS)]).toEqual([[], []]);
    });

    it("the pull request names every login the Worker gets into, before and after the key exists", async () => {
      const { base, head } = await checkouts({ head: await files() });
      const w = await settled(base);
      const view = planView(await go(w, "check", head, base));
      const titles = view.cards.map((c) => c.title);
      expect(titles).toEqual(expect.arrayContaining([`Worker ${NAME} can open ${JOBS}`, `Worker ${NAME} can open shop.example.net/api/jobs`]));
      expect(headline(view)).toBe(`Merging this changes ${view.cards.length} things`);
      const applied = await go(w, "apply", head, base);
      // Nothing is left over as waiting, and the first plan's warnings are all there.
      expect(applied.applied.flatMap((a) => a.skipped)).toEqual([]);
      expect(applied.plans.find((p) => p.module === "workers")!.ops.some((op) => op.kind === "worker-key")).toBe(true);

      const file = join(head, "droplets/shop.example.com.yaml"), was = await readFile(file, "utf8");
      await cp(head, join(tmp!, "before"), { recursive: true });
      await writeFile(file, was.replace("/internal: [staff]", `/internal: [staff, worker:${NAME}]`));
      expect(planView(await go(w, "check", head, join(tmp!, "before"))).cards.map((c) => c.title)).toEqual([`Worker ${NAME} can open shop.example.com/internal`]);
      await writeFile(file, was.replace(`, worker:${NAME}`, ""));
      const gone = planView(await go(w, "check", head, join(tmp!, "before"))).cards.map((c) => c.title);
      expect(gone).toEqual(expect.arrayContaining([`Worker ${NAME} can't open ${JOBS} any more`]));
    });

    /** Runs `then` once, right after the key is complete: before the logins are planned again. */
    const afterKey = (w: World, then: () => void) => {
      let done = false;
      w.cf.failWhen(() => {
        if (!done && w.workers.serviceTokens.some((t) => t.name.includes("(hosts"))) { done = true; then(); }
        return undefined;
      });
    };

    it("the second pass applies only the announced logins: what else it finds waits for the next run", async () => {
      const { base, head } = await checkouts({ head: await files() });
      const w = await settled(base);
      const INTERNAL = "shop.example.com/internal";
      const drop = () => w.cf.apps.splice(w.cf.apps.findIndex((a) => a.domain === INTERNAL), 1);
      afterKey(w, drop);
      const r = await go(w, "apply", head, base);
      expect(reportPassed(r)).toBe(true);
      expect(tokensOf(w, JOBS)).toHaveLength(1);
      expect(w.cf.apps.some((a) => a.domain === INTERNAL)).toBe(false);
      await go(w, "apply", head, head);
      expect(w.cf.apps.some((a) => a.domain === INTERNAL)).toBe(true);
    });

    it("an announced login that someone changed in between waits too, and the run says so", async () => {
      const { base, head } = await checkouts({ head: await files() });
      const w = await settled(base);
      afterKey(w, () => { w.cf.apps.find((a) => a.domain === JOBS)!.policies!.push({ id: "hand", name: "by hand", decision: "allow", include: [{ everyone: {} }] }); });
      const r = await go(w, "apply", head, base);
      expect(tokensOf(w, JOBS)).toEqual([]);
      expect(r.applied.flatMap((a) => a.skipped)).toMatchObject([{ op: { key: JOBS }, reason: `waiting for the key of ${NAME}; the next apply adds it (it is not what the plan showed any more)` }]);
      expect(tokensOf(w, "shop.example.net/api/jobs")).toHaveLength(1);
      await go(w, "apply", head, head);
      expect(tokensOf(w, JOBS)).toHaveLength(1);
    });

    it("tokens that can't be read hold the server's login as it is, and nothing else", async () => {
      const { base, head } = await checkouts({ head: await files() });
      const w = await settled(base);
      expect(reportPassed(await go(w, "apply", head, base))).toBe(true);
      w.workers.failWhen((c) => (c.path.endsWith("/service_tokens") ? { status: 403 } : undefined));
      const before = structuredClone(w.cf.apps);
      const r = await go(w, "apply", head, head);
      expect(reportPassed(r)).toBe(true);
      expect(codes(r).filter((c) => c.includes("worker-key"))).toEqual(expect.arrayContaining(["warning worker-key-unread"]));
      expect([w.cf.apps, w.workers.serviceTokens.length]).toEqual([before, 1]);
    });

    it("when the second look fails, the run says that the logins still wait, and the next apply adds the token", async () => {
      const { base, head } = await checkouts({ head: await files() });
      const w = await settled(base);
      let down = true;
      w.cf.failWhen((c) => (down && w.workers.serviceTokens.some((t) => t.name.includes("(hosts")) && c.path.endsWith("/zones") ? { status: 503 } : undefined));
      const r = await go(w, "apply", head, base);
      expect(reportPassed(r)).toBe(false);
      expect(r.stages.find((s) => s.stage === "apply")!.error).toContain("not in the logins yet");
      expect(tokensOf(w, JOBS)).toEqual([]);
      down = false;
      expect(reportPassed(await go(w, "apply", head, head))).toBe(true);
      expect(tokensOf(w, JOBS)).toEqual([w.workers.serviceTokens[0]!.id]);
    });
  });

  it("a Worker's login path puts its hostname in the zone's WAF rule in the same apply", async () => {
    const { base, head } = await checkouts({ base: { [SITE_FILE]: null } });
    const w = await settled(base);
    const rule = () => w.cf.waf["zone-com"]!.rules!.map((r) => r.expression).join();
    expect(rule()).toContain('{"shop.example.com"}');
    expect(reportPassed(await go(w, "apply", head, base))).toBe(true);
    expect(rule()).toContain('{"shop.example.com" "www.example.com"}');
    // The block is up before the hostname serves anything.
    expect(w.cfWrites.indexOf("PATCH waf rule")).toBeGreaterThan(-1);
    expect(w.cfWrites.indexOf("PATCH waf rule")).toBeLessThan(w.cfWrites.indexOf("PUT domain www.example.com"));
  });

  it("no secret value reaches a report, a comment or a Telegram text when the error of a Worker hostname's attach repeats the tokens", async () => {
    const { base, head } = await checkouts({ base: { [SITE_FILE]: null } });
    const w = await world();
    let down = true;
    const echo = { success: false, errors: [{ code: 10000, message: `bad request with ${WORKERS_TOKEN} and ${CF_TOKEN}` }] };
    w.workers.failWhen((c) => (down && c.method === "PUT" ? { status: 400, body: echo } : undefined));
    const reports = [await go(w, "check", head, base), await go(w, "apply", head, base)];
    expect(reports[1]!.applied.flatMap((a) => a.failed).map((f) => f.error)).toEqual([expect.stringContaining("bad request with *** and ***")]);
    down = false;
    reports.push(await go(w, "apply", head, head), await go(w, "drift", head, head));
    expect(reports.map(reportPassed)).toEqual([true, false, true, true]);
    expect(w.workers.writes().every((c) => c.token === "workers")).toBe(true);

    // One failed apply, one that passed and one drift run told Telegram.
    expect(w.telegram.length).toBeGreaterThanOrEqual(3);
    const texts = [...reports.flatMap((r) => [JSON.stringify(r), renderDetail(r), ...renderTelegram(r)]), ...w.telegram];
    for (const [name, value] of Object.entries(WORKER_ENV)) expect([name, texts.filter((t) => t.includes(value)).length]).toEqual([name, 0]);
  });

  /** Fails every Cloudflare request `match` picks, with an error that repeats the token. */
  function echoing(w: World, match: (method: string, path: string) => boolean) {
    const { fetch } = w;
    w.fetch = async (input, init) => {
      const u = new URL(input);
      if (u.hostname !== "api.cloudflare.com" || !match(init?.method ?? "GET", u.pathname)) return fetch(input, init);
      return json(400, { success: false, errors: [{ code: 10000, message: `bad request with ${CF_TOKEN}` }] });
    };
  }
  const leaks = (w: World, reports: RunReport[]) =>
    [...reports.flatMap((r) => [JSON.stringify(r), renderDetail(r), ...renderTelegram(r)]), ...w.telegram].filter((t) => t.includes(CF_TOKEN));

  it.each<[string, RegExp]>([
    ["Pages", /\/pages\/projects$/],
    ["tunnel", /\/cfd_tunnel\/[^/]+\/configurations$/],
    ["DNS", /\/dns_records$/],
    ["WAF", /\/rulesets\/phases\//],
    ["Gateway", /\/gateway\/rules$/],
  ])("no secret value reaches the drift report or Telegram when the %s read's error repeats the token", async (_what, path) => {
    const { head } = await checkouts({});
    const w = await settled(head);
    echoing(w, (method, p) => method === "GET" && path.test(p));
    const report = await go(w, "drift", head, head);
    expect(JSON.stringify(report)).toContain("bad request with ***");
    expect(leaks(w, [report])).toEqual([]);
  });

  it("no secret value reaches the apply report or Telegram when a failed Cloudflare write repeats the token", async () => {
    const { head } = await checkouts({});
    const w = await world();
    echoing(w, (method, p) => method !== "GET" && p.endsWith("/access/apps"));
    const report = await go(w, "apply", head, head);
    expect(report.applied.find((a) => a.module === "cloudflare")!.failed[0]!.error).toContain("bad request with ***");
    expect(leaks(w, [report])).toEqual([]);
  });
});

describe("end to end: run results reach monitoring in the real registry order", () => {
  /** The example with shop.example.com opted into monitoring (shadow), so OneUptime verifies real routing ids. */
  async function monitored(): Promise<string> {
    tmp = await mkdtemp(join(tmpdir(), "infra-e2e-"));
    const dir = join(tmp, "infra");
    await cp(EXAMPLE_DIR, dir, { recursive: true });
    await mkdir(join(dir, "monitoring"), { recursive: true });
    await writeFile(join(dir, "monitoring", "web.yaml"), EDGE_PROFILE);
    const shop = join(dir, "droplets", "shop.example.com.yaml");
    await writeFile(shop, `${(await readFile(shop, "utf8")).trimEnd()}\nmonitoring: { profile: web, mode: shadow }\n`);
    return dir;
  }

  it("monitoring, before workers, sees the zones Cloudflare and the routes OneUptime published in this apply", async () => {
    const dir = await monitored();
    const w = await world();
    const order: string[] = [];
    const seen: { zones?: unknown; routes?: unknown; refs?: boolean } = {};
    let setId: string | undefined;
    const report = await runEngine({
      mode: "apply", infraDir: dir, infraCommit: "a".repeat(40), env: ENV, fetch: w.fetch,
      now: () => new Date("2026-11-19T00:00:00Z"), sleep: async () => {},
      modules: (ctx, results) => {
        const m = createModules(ctx, results);
        order.push(...m.providers.map((p) => p.module));
        // Monitoring's own apply only runs with a change op; this one reads what the earlier applies published.
        const forged: PlanOp = { provider: "monitoring", module: "monitoring", kind: "agent-installation", key: "shop.example.com", action: "create", before: null, after: {}, reason: "test" };
        m.providers[m.providers.findIndex((p) => p.module === "monitoring")] = {
          module: "monitoring",
          observe: async (desired) => {
            setId = desired.droplets.find((d) => d.name === "shop.example.com")?.monitoring?.ownerSetId;
            return {};
          },
          diff: () => ({ module: "monitoring", ops: [forged], unchanged: 0, diagnostics: [] }),
          apply: async () => {
            seen.zones = ctx.results?.cloudflareZones();
            const refs = ctx.results?.oneuptimeRefs();
            seen.refs = !!refs;
            seen.routes = setId && refs?.monitoringIds(setId);
            return { module: "monitoring", applied: [], failed: [], skipped: [] };
          },
        };
        return m;
      },
    });
    expect(order).toEqual(["firewall", "cloudflare", "oneuptime", "sshconfig", "monitoring", "workers"]);
    expect(report.stages.filter((s) => s.status === "failed")).toEqual([]);
    expect(report.applied.map((a) => a.module)).toEqual(["droplets", "firewall", "cloudflare", "oneuptime", "sshconfig", "monitoring", "workers"]);
    expect(seen.zones).toEqual(w.cf.zones.map(({ id, name }) => ({ id, name })));
    expect(seen.refs).toBe(true);
    expect(setId).toBeDefined();
    const routes = seen.routes as Record<string, { policyId: string; severityId: string }> | undefined;
    expect(routes).toBeDefined();
    // The ids are the ones OneUptime holds: each level pages a policy that exists.
    const policies = new Set(w.ou.people.policies.map((p) => p["_id"]));
    for (const level of ["critical", "major", "minor"]) expect(policies.has(routes![level]!.policyId)).toBe(true);
  });

  it.each(["check", "apply", "drift"] as const)("%s with monitoring on and no Worker file makes no Workers or Pages request", async (mode) => {
    const dir = await monitored();
    await rm(join(dir, "workers"), { recursive: true });
    const w = await world();
    const paths: string[] = [];
    const fetch = (input: string, init?: RequestInit) => {
      paths.push(new URL(input).pathname);
      return w.fetch(input, init);
    };
    const report = await runEngine({ mode, infraDir: dir, ...(mode === "drift" ? {} : { baseDir: dir }), infraCommit: "a".repeat(40), env: ENV, fetch,
      now: () => new Date("2026-11-19T00:00:00Z"), sleep: async () => {} });
    expect(report.plans.find((p) => p.module === "workers")).toEqual({ module: "workers", ops: [], unchanged: 0, diagnostics: [] });
    expect(paths.some((p) => p.endsWith("/access/apps"))).toBe(true);
    expect(paths.filter((p) => /\/(workers|pages)\//.test(p))).toEqual([]);
  });

  it.each([
    ["a legacy apply reads no Monitoring state and lists no Access policy, even with the switch and the state token set", false],
    ["an apply whose only monitored file is a Worker's reads Monitoring state", true],
  ])("%s", async (_, monitored) => {
    const { dir, cleanup } = await tempDir();
    await cp(EXAMPLE_DIR, dir, { recursive: true });
    if (!monitored) await rm(join(dir, "workers", "mail-engine.yaml"));
    const w = await world();
    const urls: string[] = [];
    const fetch = (input: string, init?: RequestInit) => {
      urls.push(`${init?.method ?? "GET"} ${new URL(input).pathname}`);
      return w.fetch(input, init);
    };
    // The production installer and monitoring deps read the process environment.
    vi.stubEnv("MONITORING_AGENTS_ENABLED", "true");
    vi.stubEnv("INFRA_GH_TOKEN", "synthetic-infra-gh-token-value");
    try {
      const report = await runEngine({ mode: "apply", infraDir: dir, infraCommit: "a".repeat(40), env: ENV, fetch,
        now: () => new Date("2026-11-19T00:00:00Z"), sleep: async () => {} });
      expect(reportPassed(report)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      await cleanup();
    }
    // Opening the state branch starts with its ref: never read by a legacy apply, and only read here.
    expect(urls.filter((u) => u.includes("monitoring-state") && !u.startsWith("GET "))).toEqual([]);
    expect(urls.some((u) => u.includes("monitoring-state"))).toBe(monitored);
    if (!monitored) expect(urls.filter((u) => u.endsWith("/access/policies"))).toEqual([]);
  });
});
