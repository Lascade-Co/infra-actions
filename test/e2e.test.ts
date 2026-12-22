// End to end: the example checkout through the real loader, the real registry and every real
// module, against in-memory fakes of DigitalOcean, Cloudflare, OneUptime and GitHub behind one
// fetch that routes by host (anything else throws). Apply creates the two new droplets and
// everything that hangs off them; a second apply finds nothing to change and writes nothing.

import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "../src/core/http.js";
import { InviteOnlyClient } from "../src/oneuptime/api-people.js";
import { OBSERVE_MODE_LABEL } from "../src/output/markdown.js";
import { main } from "../src/cli.js";
import { loadInfraFiles } from "../src/core/loader.js";
import { isChange, type PlanOp } from "../src/core/plan.js";
import { reportPassed } from "../src/core/report.js";
import { runEngine } from "../src/engine.js";
import { createModules } from "../src/registry.js";
import { CF_TOKEN, defaultDeny, FakeCloudflare } from "./cloudflare/fake.js";
import { doDroplet, fakeDo } from "./droplets/fake-do.js";
import { EXAMPLE_DIR, exampleFiles } from "./helpers.js";
import { fakeOneUptimeAll } from "./oneuptime/fake-all.js";
import { SECRETS_ENV as OU_SECRETS } from "./oneuptime/fake-oneuptime.js";

const GH_TOKEN = "gh-test-token-value";
const ENV = { CF_API_TOKEN: CF_TOKEN, DO_TOKEN: "do-test-token-value", INFRA_GH_TOKEN: GH_TOKEN, ...OU_SECRETS };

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

/** Everyone the example's monitors need in the OneUptime project: owners and admins. */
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
  const doApi = fakeDo({
    droplets: [
      doDroplet(11, "db.example.com"),
      doDroplet(12, "shop.example.com"),
      doDroplet(13, "tools.example.net", { region: { slug: "blr1" }, tags: ["env-internal"] }),
      doDroplet(14, "worker.example.com"),
    ],
  });
  const ou = fakeOneUptimeAll();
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
        return cf.fetch(input, init);
      case account.oneuptime!.url:
        return ou.fetch(input, init);
      case "https://api.github.com":
        return gh.fetch(input, init);
      default:
        other.push(url.origin);
        throw new Error(`unexpected host ${url.origin}`);
    }
  };
  const writes = () => ({
    digitalocean: doApi.writes().length + fw.writes.length,
    cloudflare: cf.writes().length,
    oneuptime: ou.writes().length,
    github: gh.writes.length,
  });
  return { cf, doApi, fw, ou, gh, fetch, writes, other };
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
    expect(first.applied.map((a) => a.module)).toEqual(["droplets", "firewall", "cloudflare", "oneuptime", "sshconfig"]);
    // The two new droplets, in their environment's region, with a private IP for the rest.
    const created = w.doApi.droplets.filter((d) => d.id >= 9000);
    expect(created.map((d) => [d.name, d.region?.slug])).toEqual([
      ["staging-shop.example.com", "blr1"],
      ["worker-2.example.com", "nyc1"],
    ]);
    expect(created.every((d) => d.networks?.v4?.some((n) => n.type === "private"))).toBe(true);
    expect(w.ou.monitors.monitors.length).toBeGreaterThan(0);
    expect(w.gh.file("ssh_config")).toContain("Host worker-2.example.com");
    const snap = JSON.parse(w.gh.snapshot()!);
    expect(snap.droplets).toHaveLength(6);
    expect(snap.droplets.every((d: { managed: boolean }) => d.managed)).toBe(true);
    expect(w.gh.snapshotPuts()).toBe(1);
    const firstWrites = w.writes();
    expect(Object.values(firstWrites).every((n) => n > 0)).toBe(true);

    const second = await run(w, "apply");
    expect(reportPassed(second)).toBe(true);
    expect(second.plans.flatMap((p) => p.ops).filter(isChange)).toEqual([]);
    // Stronger than trusting the plan: no API saw a write.
    expect(w.writes()).toEqual(firstWrites);
    expect(w.gh.snapshotPuts()).toBe(1);
    // What is left is report-only: the frozen droplet, the firewall plan and routes not built.
    const reports = second.plans.flatMap((p) => p.ops).filter((o) => o.action === "report");
    expect(reports.length).toBeGreaterThan(0);
    for (const o of reports) {
      const why = o.module === "firewall" ? "firewall" : o.reason.startsWith("frozen droplet") ? "frozen" : o.key.startsWith("(not built)") ? "not built" : `unexpected: ${o.module} ${o.key}`;
      expect(why).not.toMatch(/^unexpected/);
    }
    expect(w.other).toEqual([]);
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
    // The firewall report: one collapsed block per droplet.
    expect(md).toMatch(/<details><summary>Legacy firewall rules: report only \(\d+ on \d+ droplet\(s\)\)<\/summary>/);
    expect(md).toMatch(/<details><summary>`db\.example\.com`: \d+ to allow<\/summary>/);
    // Decision 21: the zone's WAF rule, with its hosts as the detail.
    expect(md).toContain('- **create** Cloudflare waf-rule `example.com`: block percent-encoded');
    expect(md).toContain('`→ {"hosts":["shop.example.com"]}`');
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

/** The example checkout copied to `tmp`, with account.yaml's oneuptime.mode set. */
async function exampleWithMode(mode: "observe" | "apply"): Promise<string> {
  tmp = await mkdtemp(join(tmpdir(), "infra-e2e-"));
  const dir = join(tmp, "infra");
  await cp(EXAMPLE_DIR, dir, { recursive: true });
  const file = join(dir, "account.yaml");
  await writeFile(file, (await readFile(file, "utf8")).replace("  mode: apply\n", `  mode: ${mode}\n`));
  return dir;
}

const ouChanges = (r: Awaited<ReturnType<typeof run>>) => r.plans.flatMap((p) => p.ops).filter((o) => o.provider === "oneuptime" && isChange(o));
const id = (v: unknown): unknown => (v && typeof v === "object" && "value" in v ? (v as { value: unknown }).value : v);

describe("end to end: OneUptime (F1.3)", () => {
  it("apply creates each policy before the monitors that page it, with the created ids; the next check shows no OneUptime change", async () => {
    const w = await world();
    const first = await run(w, "apply");
    expect(reportPassed(first)).toBe(true);
    const writes = w.ou.writes().map((c) => `${c.method} ${c.path}`);
    const lastPolicyWrite = Math.max(...writes.flatMap((x, i) => (x.includes("on-call-duty-policy") ? [i] : [])));
    const firstMonitorWrite = writes.findIndex((x) => x.startsWith("POST /monitor"));
    expect(lastPolicyWrite).toBeGreaterThan(-1);
    expect(firstMonitorWrite).toBeGreaterThan(lastPolicyWrite);
    // No invite from the apply (everyone is a member), and nothing deleted.
    expect(writes.filter((x) => x.startsWith("POST /team-member") || x.startsWith("DELETE"))).toEqual([]);
    // Every monitor pages a policy that exists, the one of its droplet's owner set.
    const policies = new Map(w.ou.people.policies.map((p) => [String(p["description"]).split(" ")[1], p["_id"]]));
    expect(policies.size).toBeGreaterThan(1);
    const ouPlan = first.plans.find((p) => p.module === "oneuptime")!;
    for (const m of w.ou.monitors.monitors) {
      const incidents = (m["monitorSteps"] as any).value.monitorStepsInstanceArray[0].value.monitorCriteria.value.monitorCriteriaInstanceArray.flatMap(
        (c: any) => c.value.incidents,
      );
      const paged = [...new Set(incidents.flatMap((i: any) => i.onCallPolicyIds.map(id)))];
      const op = ouPlan.ops.find((o) => o.kind === "monitor" && o.key === String(m["description"]).split(" ")[1])!;
      expect(paged).toEqual([policies.get(op.ids!["ownerSetId"]!)]);
    }
    // A policy's admins rule pages the admins; the monitor owners are the droplet's owners.
    expect(w.ou.monitors.ownerUsers.length).toBeGreaterThan(0);

    const check = await run(w, "check");
    expect(reportPassed(check)).toBe(true);
    expect(ouChanges(check)).toEqual([]);
    expect(check.oneuptime?.invites).toBeUndefined();
    const before = w.ou.writes().length;
    const again = await run(w, "apply");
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
    tmp = await mkdtemp(join(tmpdir(), "infra-e2e-"));
    const out = join(tmp, "comment.md");
    const stdout: string[] = [];
    let code: number;
    try {
      code = await main(["check", EXAMPLE_DIR, "--base", EXAMPLE_DIR, "--out", out], {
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
    expect(md).toContain("#### Monitors (");
    expect(md).not.toContain(OBSERVE_MODE_LABEL);

    // After the merge: the apply invites nobody and puts the (pending) invitees on the policies.
    const apply = await run(w, "apply");
    expect(reportPassed(apply)).toBe(true);
    expect(w.ou.writes().filter((c) => c.path === "/team-member")).toHaveLength(2);
    expect(apply.plans.flatMap((p) => p.diagnostics).map((d) => d.code)).not.toContain("oneuptime-policy-user-missing");
    const next = await run(w, "check");
    expect(ouChanges(next)).toEqual([]);
    expect(next.plans.flatMap((p) => p.diagnostics).filter((d) => d.code === "oneuptime-invite-pending")).toHaveLength(2);
  });

  it("mode observe: check, apply and drift plan everything, label it, and never write to OneUptime or invite anyone", async () => {
    const dir = await exampleWithMode("observe");
    const w = await world({ members: ["admin@example.com"] });
    const out = join(tmp!, "comment.md");
    const code = await main(["check", dir, "--base", dir, "--out", out], { stdout: () => {}, stderr: () => {}, env: ENV, fetch: w.fetch, now: () => new Date("2026-11-19T00:00:00Z"), sleep: async () => {} });
    expect(code).toBe(0);
    const md = await readFile(out, "utf8");
    expect(md).toContain(`### OneUptime (${OBSERVE_MODE_LABEL})`);
    expect(md).toContain("- **Would be invited (3):** `dev@example.com`, `ops@example.com`, `tools-owner@example.com`.");
    expect(md).toMatch(/- \*\*would create\*\* on-call-policy `[0-9a-f]{12}`: owner set of /);
    expect(md).toMatch(/- \*\*would create\*\* monitor `shop\.example\.com\/healthcheck\/`/);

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
    const w = await world();
    const out = join(tmp, "comment.md");
    const stdout: string[] = [];
    const io = { stdout: (l: string) => stdout.push(l), stderr: () => {}, env: ENV, fetch: w.fetch, now: () => new Date("2026-11-19T00:00:00Z"), sleep: async () => {} };
    expect(await main(["check", dir, "--out", out], io)).toBe(0);
    const md = await readFile(out, "utf8");
    expect(md).not.toContain("### OneUptime");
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

  /** The PR's checkout: staging-shop opts in, tools.example.net (blr1) is the blr1 connector. The base has neither. */
  async function checkouts(): Promise<{ dir: string; base: string }> {
    tmp = await mkdtemp(join(tmpdir(), "infra-e2e-"));
    const dir = join(tmp, "infra");
    const base = join(tmp, "base");
    await cp(EXAMPLE_DIR, dir, { recursive: true });
    await cp(EXAMPLE_DIR, base, { recursive: true });
    await rm(join(base, "droplets", `${target}.yaml`));
    const append = async (file: string, line: string) => {
      const text = await readFile(file, "utf8");
      await writeFile(file, `${text.trimEnd()}\n${line}\n`);
      expect(await readFile(file, "utf8")).toContain(`\n${line}\n`);
    };
    const shop = join(dir, "droplets", `${target}.yaml`);
    expect(await readFile(shop, "utf8")).toMatch(/^profile: ubuntu-6$/m);
    expect(await readFile(shop, "utf8")).toMatch(/^env: staging$/m);
    await append(shop, "firewall: enforce");
    await append(join(dir, "droplets", "tools.example.net.yaml"), "tunnel: blr1");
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
    const pendingFw = ops.filter((o) => o.module === "firewall" && o.kind === "firewall");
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

    expect(w.fw.writes.map((x) => `${x.method} ${x.path}`)).toEqual(["POST /v2/firewalls"]);
    const posted = w.fw.writes[0]!.body;
    expect(posted.name).toBe(fwName);
    expect(posted.droplet_ids).toEqual([created.id]);
    expect(posted.tags).toEqual([]);
    // The blr1 connector (tools.example.net, id 13) reaches SSH on the new droplet.
    expect(posted.inbound_rules).toContainEqual({ protocol: "tcp", ports: "22", sources: { droplet_ids: [13] } });
    const applied = first.applied.find((a) => a.module === "firewall")!.applied;
    expect(applied.map((o) => [o.key, o.action, o.ids?.["droplet"]])).toEqual([[fwName, "create", String(created.id)]]);

    // Order: droplet POST, a re-observing list GET, the assigned droplet read, the firewall POST and its confirmation.
    const at = (call: string, from = 0) => order.indexOf(call, from);
    const createdAt = at("POST /v2/droplets");
    const relistAt = at("GET /v2/droplets", createdAt);
    const fwAt = at("POST /v2/firewalls");
    expect(createdAt).toBeGreaterThan(-1);
    expect(relistAt).toBeGreaterThan(createdAt);
    expect(fwAt).toBeGreaterThan(relistAt);
    expect(order.lastIndexOf(`GET /v2/droplets/${created.id}`, fwAt)).toBeGreaterThan(relistAt);
    expect(at(`GET /v2/firewalls/${w.fw.firewalls[0]!.id}`, fwAt)).toBeGreaterThan(fwAt);
    expect(cfWritesAtFirewall).toBe(0);
    expect(w.cf.writes().length).toBeGreaterThan(0);

    // rerun: nothing to change, nothing written, still one firewall.
    const before = w.writes();
    const second = await go("apply");
    expect(reportPassed(second)).toBe(true);
    expect(second.plans.flatMap((p) => p.diagnostics).filter((d) => d.level === "error")).toEqual([]);
    expect(second.plans.flatMap((p) => p.ops).filter(isChange)).toEqual([]);
    expect(w.writes()).toEqual(before);
    expect(w.fw.firewalls).toHaveLength(1);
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

describe("end to end: run results reach monitoring in the real registry order", () => {
  /** The example with shop.example.com opted into monitoring (shadow), so OneUptime verifies real routing ids. */
  async function monitored(): Promise<string> {
    tmp = await mkdtemp(join(tmpdir(), "infra-e2e-"));
    const dir = join(tmp, "infra");
    await cp(EXAMPLE_DIR, dir, { recursive: true });
    await mkdir(join(dir, "monitoring"));
    await writeFile(join(dir, "monitoring", "web.yaml"),
      "name: web\nchecks: { http_unavailable: { enabled: true, severity: critical, duration_minutes: 3 } }\ndiagnostics: {}\nincident: { recovery_minutes: 30 }\n");
    const shop = join(dir, "droplets", "shop.example.com.yaml");
    await writeFile(shop, `${(await readFile(shop, "utf8")).trimEnd()}\nmonitoring: { profile: web, mode: shadow }\n`);
    return dir;
  }

  it("monitoring, last, sees the zones Cloudflare and the routes OneUptime published in this apply", async () => {
    const dir = await monitored();
    const w = await world();
    w.ou.monitors.severities.push({ _id: "00000000-0000-4000-8000-000000000403", name: "Major", order: 2 });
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
        m.providers[m.providers.length - 1] = {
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
    expect(order).toEqual(["firewall", "cloudflare", "oneuptime", "sshconfig", "monitoring"]);
    expect(report.stages.filter((s) => s.status === "failed")).toEqual([]);
    expect(report.applied.map((a) => a.module)).toEqual(["droplets", "firewall", "cloudflare", "oneuptime", "sshconfig", "monitoring"]);
    expect(seen.zones).toEqual(w.cf.zones.map(({ id, name }) => ({ id, name })));
    expect(seen.refs).toBe(true);
    expect(setId).toBeDefined();
    const routes = seen.routes as Record<string, { policyId: string; severityId: string }> | undefined;
    expect(routes).toBeDefined();
    // The ids are the ones OneUptime holds: each level pages a policy that exists.
    const policies = new Set(w.ou.people.policies.map((p) => p["_id"]));
    for (const level of ["critical", "major", "minor"]) expect(policies.has(routes![level]!.policyId)).toBe(true);
  });

  it("a legacy apply reads no Monitoring state and lists no Access policy, even with the switch and the state token set", async () => {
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
      const report = await runEngine({ mode: "apply", infraDir: EXAMPLE_DIR, infraCommit: "a".repeat(40), env: ENV, fetch,
        now: () => new Date("2026-11-19T00:00:00Z"), sleep: async () => {} });
      expect(reportPassed(report)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
    // Opening the state branch starts with its ref: never read here.
    expect(urls.filter((u) => u.includes("monitoring-state") || u.endsWith("/access/policies"))).toEqual([]);
  });
});
