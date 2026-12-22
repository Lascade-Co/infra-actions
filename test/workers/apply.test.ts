import { describe, expect, it } from "vitest";
import { isChange, type PlanOp, type RunContext } from "../../src/core/plan.js";
import { MissingSecretError, Secrets } from "../../src/core/secrets.js";
import { applyWorkers } from "../../src/workers/apply.js";
import { PHASE } from "../../src/workers/phase.js";
import { CF_TOKEN, Z_COM } from "../cloudflare/fake.js";
import { ctxFor, FakeWorkers, WORKERS_TOKEN } from "./fake.js";

const HOST = "www.example.com";
const putBody = (hostname = HOST, over: object = {}) => ({ hostname, service: "site-web", zone_id: Z_COM, environment: "production", enabled: true, previews_enabled: false, ...over });
const appBody = (domain: string) => ({ type: "self_hosted", name: `infra-sync: worker ${domain}`, domain, policies: [] });

interface Spec {
  action?: PlanOp["action"];
  phase?: number;
  deps?: string[];
  id?: string;
  after?: PlanOp["after"];
  pending?: boolean;
}

/** An op in the planners' shape. */
function make(kind: "worker-domain" | "access-app", key: string, s: Spec = {}): PlanOp {
  const action = s.action ?? "create";
  const domain = kind === "worker-domain";
  const phase = s.phase ?? (domain ? (action === "delete" ? PHASE.detach : PHASE.attach) : action === "delete" ? PHASE.remove : PHASE.gate);
  const after = action === "delete" ? null : (s.after ?? ((domain ? putBody(key) : appBody(key)) as PlanOp["after"]));
  return {
    provider: "cloudflare",
    module: "workers",
    kind,
    key,
    action,
    before: null,
    after,
    reason: "test",
    worker: "site-web",
    ids: { phase: String(phase), ...(s.id ? { id: s.id } : {}), ...(s.deps ? { deps: JSON.stringify(s.deps) } : {}) },
    ...(s.pending ? { pending: true } : {}),
  };
}

const ctx = (f: FakeWorkers, secrets: Record<string, string> = { CF_API_TOKEN: CF_TOKEN, CF_WORKERS_TOKEN: WORKERS_TOKEN }): RunContext => ({
  ...ctxFor(f, "apply"),
  secrets: new Secrets(secrets),
});

const keys = (ops: PlanOp[]) => ops.map((o) => `${o.kind} ${o.key}`);

describe("applyWorkers", () => {
  it("logins first, then the hostname, each with its own token and the body as planned", async () => {
    const f = new FakeWorkers();
    // Out of phase order on purpose; within a phase the given order is kept.
    const ops = [make("worker-domain", HOST, { deps: [`access-app ${HOST}`] }), make("access-app", `${HOST}/b`, { phase: PHASE.open }), make("access-app", HOST), make("access-app", `${HOST}/a`)];
    const r = await applyWorkers(ctx(f), ops);
    expect(r.module).toBe("workers");
    expect(r.failed).toEqual([]);
    expect(r.skipped).toEqual([]);
    expect(keys(r.applied)).toEqual([`access-app ${HOST}/b`, `access-app ${HOST}`, `access-app ${HOST}/a`, `worker-domain ${HOST}`]);
    const w = f.writes();
    expect(w.map((c) => [c.method, c.token])).toEqual([["POST", "access"], ["POST", "access"], ["POST", "access"], ["PUT", "workers"]]);
    expect(w[0]!.body).toEqual(appBody(`${HOST}/b`));
    expect(w[3]!.body).toEqual(putBody());
  });

  it("updates and deletes by id, detaching before the login is removed", async () => {
    const f = new FakeWorkers();
    const d = f.attach("site-web", HOST);
    const gone = f.ownLogin(HOST);
    const kept = f.ownLogin("docs.example.com");
    const r = await applyWorkers(ctx(f), [
      make("access-app", HOST, { action: "delete", id: gone.id, deps: [`worker-domain ${HOST}`] }),
      make("access-app", "docs.example.com", { action: "update", id: kept.id }),
      make("worker-domain", HOST, { action: "delete", id: d.id }),
    ]);
    expect(r.failed).toEqual([]);
    expect(f.writes().map((c) => [c.method, c.path.split("/").pop(), c.token])).toEqual([
      ["PUT", kept.id, "access"],
      ["DELETE", d.id, "workers"],
      ["DELETE", gone.id, "access"],
    ]);
    expect(f.domains).toEqual([]);
    expect(f.apps.map((a) => a.id)).toEqual([kept.id]);
  });

  it("does not attach a hostname whose login failed, nor run what waits for that, but runs the rest", async () => {
    const f = new FakeWorkers();
    const old = f.attach("site-web", "old.example.com");
    f.failWhen((c) => c.method === "POST" && c.body?.domain === HOST);
    const r = await applyWorkers(ctx(f), [
      make("access-app", HOST),
      make("worker-domain", HOST, { deps: [`access-app ${HOST}`] }),
      make("worker-domain", "old.example.com", { action: "delete", id: old.id, deps: [`worker-domain ${HOST}`] }),
      make("worker-domain", "docs.example.com"),
    ]);
    expect(r.failed.map((x) => x.op.key)).toEqual([HOST]);
    expect(r.failed[0]!.error).toContain("HTTP 500");
    expect(r.skipped.map((s) => [s.op.key, s.reason])).toEqual([
      [HOST, `not done: access-app ${HOST} did not succeed (fail closed)`],
      ["old.example.com", `not done: worker-domain ${HOST} did not succeed (fail closed)`],
    ]);
    expect(keys(r.applied)).toEqual(["worker-domain docs.example.com"]);
    expect(f.domains.map((d) => d.hostname)).toEqual(["old.example.com", "docs.example.com"]);
  });

  it("keeps the login when the detach fails", async () => {
    const f = new FakeWorkers();
    const d = f.attach("site-web", HOST);
    const app = f.ownLogin(HOST);
    f.failWhen((c) => c.method === "DELETE" && c.path.includes("/workers/domains/"));
    const r = await applyWorkers(ctx(f), [
      make("worker-domain", HOST, { action: "delete", id: d.id }),
      make("access-app", HOST, { action: "delete", id: app.id, deps: [`worker-domain ${HOST}`] }),
    ]);
    expect(r.failed.map((x) => x.op.kind)).toEqual(["worker-domain"]);
    expect(r.skipped.map((s) => s.op.kind)).toEqual(["access-app"]);
    expect(f.apps.map((a) => a.id)).toEqual([app.id]);
  });

  it("does not take over a hostname attached to another Worker since the plan", async () => {
    const f = new FakeWorkers();
    f.attach("other-worker", HOST);
    const r = await applyWorkers(ctx(f), [make("worker-domain", HOST)]);
    expect(r.failed.map((x) => x.error)).toEqual([expect.stringContaining("HTTP 409")]);
    expect(f.domains.map((d) => d.service)).toEqual(["other-worker"]);
  });

  it("sends override_existing_origin when the plan has it", async () => {
    const f = new FakeWorkers();
    const d = f.attach("other-worker", HOST);
    const body = putBody(HOST, { override_existing_origin: true });
    const r = await applyWorkers(ctx(f), [make("worker-domain", HOST, { action: "update", id: d.id, after: body })]);
    expect(r.failed).toEqual([]);
    expect(f.writes()[0]!.body).toEqual(body);
    expect(f.domains.map((x) => x.service)).toEqual(["site-web"]);
  });

  it("skips report and pending ops, and everything that waits for one", async () => {
    const f = new FakeWorkers();
    const r = await applyWorkers(ctx(f), [
      make("access-app", HOST, { pending: true }),
      make("worker-domain", HOST, { deps: [`access-app ${HOST}`] }),
      make("access-app", "docs.example.com", { action: "report" }),
      make("worker-domain", "docs.example.com", { deps: ["access-app docs.example.com"] }),
    ]);
    expect(f.writes()).toEqual([]);
    expect(r.applied).toEqual([]);
    expect(r.failed).toEqual([]);
    expect(r.skipped.map((s) => s.reason)).toEqual([
      "waiting for a droplet that isn't up yet",
      "report-only",
      `not done: access-app ${HOST} did not succeed (fail closed)`,
      "not done: access-app docs.example.com did not succeed (fail closed)",
    ]);
  });

  it("skips an op whose dependency is not part of this apply", async () => {
    const f = new FakeWorkers();
    const r = await applyWorkers(ctx(f), [make("worker-domain", HOST, { deps: [`access-app ${HOST}`] })]);
    expect(r.applied).toEqual([]);
    expect(r.skipped.map((s) => s.reason)).toEqual([`not done: access-app ${HOST} is not part of this apply (fail closed)`]);
    expect(f.writes()).toEqual([]);
  });

  it("does not attach a hostname whose pending login the engine filtered out", async () => {
    const f = new FakeWorkers();
    const planned = [make("access-app", HOST, { pending: true }), make("worker-domain", HOST, { deps: [`access-app ${HOST}`] }), make("worker-domain", "docs.example.com")];
    // As applyOne in engine.ts calls it.
    const r = await applyWorkers(ctx(f), planned.filter((op) => isChange(op) && !op.pending));
    expect(keys(r.applied)).toEqual(["worker-domain docs.example.com"]);
    expect(r.skipped.map((s) => s.op.key)).toEqual([HOST]);
    expect(f.domains.map((d) => d.hostname)).toEqual(["docs.example.com"]);
  });

  it.each([
    ["all succeed", false, [HOST]],
    ["one fails", true, []],
  ])("waits for every op sharing a kind and key: %s", async (_, fails, attached) => {
    const f = new FakeWorkers();
    const first = f.ownLogin(HOST);
    const second = f.ownLogin(HOST);
    // The first of the two fails: a later success must not make the dependency done.
    if (fails) f.failWhen((c) => c.method === "DELETE" && c.path.endsWith(first.id));
    await applyWorkers(ctx(f), [
      make("access-app", HOST, { action: "delete", id: first.id }),
      make("access-app", HOST, { action: "delete", id: second.id }),
      make("worker-domain", HOST, { phase: PHASE.remove + 1, deps: [`access-app ${HOST}`] }),
    ]);
    expect(f.domains.map((d) => d.hostname)).toEqual(attached);
  });

  it("redacts secrets in an error", async () => {
    const f = new FakeWorkers();
    f.failWhen((c) => (c.method === "PUT" ? { status: 400, body: { success: false, errors: [{ code: 1, message: `bad token ${WORKERS_TOKEN}` }] } } : false));
    const r = await applyWorkers(ctx(f), [make("worker-domain", HOST)]);
    expect(r.failed[0]!.error).toContain("bad token ***");
    expect(r.failed[0]!.error).not.toContain(WORKERS_TOKEN);
  });

  it("changes logins without CF_WORKERS_TOKEN", async () => {
    const f = new FakeWorkers();
    const r = await applyWorkers(ctx(f, { CF_API_TOKEN: CF_TOKEN }), [make("access-app", HOST), make("worker-domain", "docs.example.com", { pending: true })]);
    expect(keys(r.applied)).toEqual([`access-app ${HOST}`]);
  });

  it("writes nothing when a hostname has to change and CF_WORKERS_TOKEN is missing", async () => {
    const f = new FakeWorkers();
    const run = applyWorkers(ctx(f, { CF_API_TOKEN: CF_TOKEN }), [make("access-app", HOST), make("worker-domain", HOST)]);
    await expect(run).rejects.toThrow(MissingSecretError);
    await expect(run).rejects.toThrow("CF_WORKERS_TOKEN");
    expect(f.writes()).toEqual([]);
  });

  it.each<[string, PlanOp, string]>([
    ["an unknown kind", { ...make("access-app", HOST), kind: "dns-record" }, "does not handle dns-record"],
    ["a domain delete with no id", make("worker-domain", HOST, { action: "delete" }), "no id"],
    ["a domain update with no id", make("worker-domain", HOST, { action: "update" }), "no id"],
    ["deps that are not JSON", { ...make("access-app", HOST), ids: { phase: "40", deps: "[" } }, "malformed deps"],
    ["deps that are not a list of names", { ...make("access-app", HOST), ids: { phase: "40", deps: '"access-app x"' } }, "malformed deps"],
    ["an app update with no id", make("access-app", HOST, { action: "update" }), "no id"],
    ["an app delete with no id", make("access-app", HOST, { action: "delete" }), "no id"],
  ])("throws on %s before writing anything", async (_, bad, message) => {
    const f = new FakeWorkers();
    await expect(applyWorkers(ctx(f), [make("access-app", "docs.example.com", { phase: PHASE.open }), bad])).rejects.toThrow(message);
    expect(f.writes()).toEqual([]);
  });

  it("writes nothing in a read-only run", async () => {
    const f = new FakeWorkers();
    const r = await applyWorkers({ ...ctx(f), allowWrites: false }, [make("access-app", HOST), make("worker-domain", "docs.example.com")]);
    expect(r.failed.map((x) => x.error)).toEqual([expect.stringContaining("read-only"), expect.stringContaining("read-only")]);
    expect(f.writes()).toEqual([]);
  });
});
