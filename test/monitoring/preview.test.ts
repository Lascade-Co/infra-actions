import { describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import * as loader from "../../src/core/loader.js";
import type { InfraConfig, WorkerFile } from "../../src/core/model.js";
import { peopleSetId } from "../../src/core/naming.js";
import { reportPassed } from "../../src/core/report.js";
import { runEngine } from "../../src/engine.js";
import { previewMonitoring } from "../../src/monitoring/preview.js";
import { PR_COMMENT_MAX, renderApplySummary, renderBasicDetail, renderDriftReport, renderLogLine, renderPrComment, renderSealedLog, renderTelegram } from "../../src/output/index.js";
import { fakeModules } from "../fakes.js";
import { exampleFiles } from "../helpers.js";
import { cleanReport, op } from "../output/fixtures.js";

const tokenId = "00000000-0000-4000-8000-000000000106";
const account = (await exampleFiles())["account.yaml"]!.replace("  service_tokens:", `  service_tokens:\n    infra-monitoring: ${tokenId}`);
const files = (host: boolean) => ({
  "account.yaml": `${account}\nmonitoring: { agent: { version: 1.2.3 } }\n`,
  "agent-releases/1.2.3.yaml": stringify({ version: "1.2.3", sha256: { "linux-amd64": "a".repeat(64) } }),
  "agent-releases/1.3.0.yaml": stringify({ version: "1.3.0", sha256: { "linux-amd64": "b".repeat(64) } }),
  "monitoring/web.yaml": stringify({
    name: "web", description: "Authorization: Bearer DO-NOT-PRINT", checks: { http_unavailable: { enabled: true, severity: "critical", duration_minutes: 2 } },
    diagnostics: { host_metrics: host }, incident: { recovery_minutes: 30 },
  }),
  ...Object.fromEntries(["a", "b", "c"].map((key) => {
    const name = `${key}.example.com`;
    return [`droplets/${name}.yaml`, stringify({
      name, repo: "https://github.com/example-org/app", owners: ["shop-team"], ssh: ["admins"], env: "prod", web: { access: { "/": ["everyone"] } },
      monitoring: key === "c" ? { profile: "web", diagnostics: { host_metrics: false } } : "web",
    })];
  })),
});
function config(host = false): InfraConfig {
  const loaded = loader.loadInfraFiles(files(host));
  expect(loaded.diagnostics).toEqual([]);
  return loaded.config!;
}
const first = (c: InfraConfig) => c.droplets[0]!.file;
const report = (base: InfraConfig | undefined, head: InfraConfig) => ({ ...cleanReport("check"), monitoring: previewMonitoring(base, head) });

describe("monitoring preview", () => {
  it("profile_fanout: one default affects just the inheriting nodes, including a frozen node", () => {
    const base = config(), head = config(true);
    first(base).frozen = first(head).frozen = true;
    head.droplets.reverse();
    const snapshot = structuredClone(head);
    const delta = previewMonitoring(base, head);
    expect(delta.map((d) => d.node)).toEqual(["a.example.com", "b.example.com"]);
    expect(delta[0]).toMatchObject({ service: "a.example.com", frozen: true, installer: "add", newPin: "1.2.3", newMode: "live" });
    expect(delta[1]!.changedPaths).toContain("diagnostics.host_metrics");
    expect(head).toEqual(snapshot);
    const r = report(base, head);
    const comment = renderPrComment(r);
    expect(comment.match(/SSH: add infra-monitoring \(needed by monitoring\)/g)).toHaveLength(2);
    expect(comment).toMatch(/a\.example\.com.*frozen.*held/i);
    expect(comment).toContain("diagnostics.host_metrics: false → true");
    expect(comment).not.toMatch(/c\.example\.com|No changes|changes nothing/);
    expect(comment).toMatch(/installer.*intent/i);
    expect(renderApplySummary({ ...r, mode: "apply" })).not.toContain("nothing to change");
    expect(renderTelegram({ ...r, mode: "apply" }).join("\n")).toMatch(/monitoring.*2/i);
    expect(renderLogLine(r)).toContain("monitoring nodes 2");
    expect(renderLogLine(r)).not.toMatch(/example|1\.2\.3|host_metrics|infra-monitoring|shadow/);
  });

  it("removes derived intent after cleanup but never revokes an independent grant", () => {
    const base = config(true), head = config();
    first(base).ssh.push("token:infra-monitoring");
    first(head).ssh.push("token:infra-monitoring");
    head.droplets.splice(1, 1);
    const r = report(base, head);
    expect(r.monitoring.map((d) => d.installer)).toEqual(["retain", "remove"]);
    expect(r.monitoring[1]).toMatchObject({ kind: "removed", node: "b.example.com", oldPin: "1.2.3" });
    const comment = renderPrComment(r);
    expect(comment).toMatch(/a\.example\.com.*independent/i);
    expect(comment).toMatch(/b\.example\.com.*SSH: remove infra-monitoring.*cleanup/i);
    expect(comment.match(/SSH: remove/g)).toHaveLength(1);
  });

  it("tracks a rebound installer identity on every derived target, without showing IDs or touching grants", () => {
    const base = config(true);
    const newId = "00000000-0000-4000-8000-000000000107";
    const input = files(true);
    input["account.yaml"] = input["account.yaml"].replace(tokenId, newId);
    const loaded = loader.loadInfraFiles(input);
    expect(loaded.diagnostics).toEqual([]);
    const head = loaded.config!;
    first(head).frozen = first(base).frozen = true;
    const snapshot = structuredClone(head);
    const r = report(base, head);
    expect(r.monitoring.map((d) => [d.node, d.installer, d.frozen])).toEqual([
      ["a.example.com", "replace", true], ["b.example.com", "replace", false],
    ]);
    expect(r.monitoring[1]!.changedPaths).toContain("installer");
    const comment = renderPrComment(r);
    expect(comment).toMatch(/a\.example\.com.*SSH: replace infra-monitoring.*frozen/i);
    expect(comment).toMatch(/b\.example\.com.*SSH: replace infra-monitoring/i);
    expect(comment).toMatch(/2 SSH replacements/i);
    for (const text of [JSON.stringify(r.monitoring), comment, renderApplySummary(r), renderDriftReport(r), renderLogLine(r), ...renderTelegram(r)]) {
      expect(text).not.toContain(tokenId);
      expect(text).not.toContain(newId);
    }
    expect(head).toEqual(snapshot);
  });

  it("checks explicit aliases by principal across the two files, not by spelling", () => {
    const old = config(true);
    const input = files(false);
    input["account.yaml"] = input["account.yaml"].replace("infra-monitoring:", "independent:");
    const loaded = loader.loadInfraFiles({ ...input, "droplets/a.example.com.yaml": stringify({
      name: "a.example.com", repo: "https://github.com/example-org/app", env: "prod", ssh: ["admins", "token:independent"], owners: ["shop-team"], web: { access: { "/": ["everyone"] } }, monitoring: "web",
    }) });
    expect(loaded.diagnostics).toEqual([]);
    const explicit = loaded.config!;
    expect(previewMonitoring(old, explicit).map((d) => d.installer)).toEqual(["retain", "remove"]);
    expect(previewMonitoring(explicit, old).map((d) => d.installer)).toEqual(["retain", "add"]);
    explicit.account.cloudflare.service_tokens["infra-monitoring"] = "00000000-0000-4000-8000-000000000107";
    explicit.monitoringProfiles.web!.diagnostics.host_metrics = true;
    const comment = renderPrComment(report(old, explicit));
    expect(comment).toMatch(/a\.example\.com.*replace infra-monitoring.*retain.*independent/i);
    expect(comment).not.toContain(tokenId);
  });

  it("shows frozen upgrades and exempt overrides, but not web-only nodes or unrelated edits", () => {
    const base = config(true);
    first(base).frozen = true;
    base.droplets[1]!.file.monitoring = { profile: "web", agent: { version: "1.2.3" } };
    const head = structuredClone(base);
    head.monitoringProfiles.web!.description = "other";
    expect(previewMonitoring(base, head)).toEqual([]);
    head.account.monitoring!.agent.version = "1.3.0";
    const r = report(base, head);
    expect(r.monitoring).toMatchObject([
      { oldPin: "1.2.3", newPin: "1.3.0", frozen: true },
      { oldPin: "1.2.3", newPin: "1.2.3", overridden: true, kind: "exempt", changedPaths: [] },
    ]);
    const comment = renderPrComment(r);
    expect(comment).toMatch(/a\.example\.com.*1\.2\.3 → 1\.3\.0.*frozen/i);
    expect(comment).toMatch(/b\.example\.com.*1\.2\.3 → 1\.2\.3.*override.*exempt/i);
    expect(comment).not.toMatch(/SSH: add|c\.example\.com/);
    head.droplets[1]!.file.monitoring = "web";
    expect(previewMonitoring(base, head)[1]).toMatchObject({ newPin: "1.3.0", overridden: false });
  });

  it("resolves the linked audience from its root, and reports live separately from observe and pending app deployment", () => {
    const base = config();
    base.droplets.pop();
    const worker = base.droplets[1]!.file;
    delete worker.web;
    delete worker.owners;
    first(base).swarm = { cluster: "shop", role: "manager", encrypted_overlay: false };
    worker.swarm = { cluster: "shop", role: "worker", encrypted_overlay: false };
    first(base).monitoring = { profile: "web", mode: "shadow" };
    worker.monitoring = { profile: "web", mode: "shadow", service: "a.example.com", workloads: ["shop/tasks"] };
    const head = structuredClone(base);
    head.account.groups["shop-team"] = ["new@example.com"];
    first(head).monitoring = { profile: "web", mode: "live" };
    head.droplets[1]!.file.monitoring = {
      ...worker.monitoring, mode: "live", workloads: ["shop/secret-like-label"], diagnostics: { traces: { enabled: true, slow_request_seconds: 2 } },
    };
    const r = report(base, head);
    expect(r.monitoring).toHaveLength(2);
    const [root, linked] = r.monitoring;
    expect(linked).toMatchObject({ service: "a.example.com", oldMode: "shadow", newMode: "live", pending: true });
    expect(linked!.newOwnerSetId).toBeTruthy();
    expect(linked!.newOwnerSetId).toEqual(root!.newOwnerSetId);
    expect(linked!.newOwnerSetId).not.toEqual(linked!.oldOwnerSetId);
    expect(linked!.changedPaths).toContain("workloads");
    const comment = renderPrComment({ ...r, oneuptime: { mode: "observe" } });
    expect(comment).toContain("shadow → live");
    expect(comment).toContain("observe mode: nothing will be written");
    expect(comment).toMatch(/tracing.*pending.*separate.*deploy/i);
    for (const text of [JSON.stringify(r.monitoring), comment, renderApplySummary(r), renderDriftReport(r), ...renderTelegram(r)]) {
      expect(text).not.toMatch(/DO-NOT-PRINT|secret-like-label|new@example|aaaaaaaaaaaaaaaaaaaa/);
      expect(text).not.toContain(tokenId);
    }
  });

  it("reports host, environment and nested changes, not key order, group spelling or suppressed edge checks", () => {
    const base = config(), head = config();
    first(base).monitoring = { profile: "web" };
    first(head).owners = ["dev@example.com"];
    delete base.droplets[1]!.file.web;
    delete head.droplets[1]!.file.web;
    head.monitoringProfiles.web!.checks.http_unavailable = { duration_minutes: 2, severity: "critical", enabled: true };
    expect(previewMonitoring(base, head)).toEqual([]);
    first(head).web!.hostnames.push("brand.example.com");
    first(head).env = "staging";
    head.monitoringProfiles.web!.checks.http_unavailable.duration_minutes = 3;
    const delta = previewMonitoring(base, head);
    expect(delta.map((d) => d.node)).toEqual(["a.example.com", "c.example.com"]);
    expect(delta[0]!.changedPaths).toEqual(expect.arrayContaining(["checks.http_unavailable.duration_minutes", "hosts", "env"]));
    expect(renderPrComment(report(base, head))).toContain("checks.http_unavailable.duration_minutes: 2 → 3");
  });

  it("distinguishes missing base, opt-in and invalid resolution from changes in either direction", () => {
    const head = config(true), base = config();
    delete first(base).monitoring;
    expect(previewMonitoring(base, head)[0]).toMatchObject({ kind: "added", installer: "add" });
    const unknown = report(undefined, head);
    expect(unknown.monitoring[0]).toMatchObject({ kind: "unknown", changedPaths: [], installer: "unknown" });
    const drift = { ...unknown, mode: "drift" as const };
    for (const text of [renderPrComment(unknown), renderDriftReport(drift), renderTelegram(drift).join("\n")]) {
      expect(text).toMatch(/base unknown/i);
      expect(text).not.toMatch(/SSH: add|SSH: remove|No changes|no drift|Merging this changes nothing|drift found/i);
    }
    first(head).monitoring = "missing";
    const valid = config(true);
    expect(previewMonitoring(head, valid)[0]).toMatchObject({ kind: "unknown", installer: "unknown" });
    expect(previewMonitoring(valid, head).some((d) => d.installer === "remove")).toBe(false);
  });

  it("keeps an unresolved previous opt-in visible after its block or file disappears", () => {
    const old = files(false);
    const { config: base, diagnostics } = loader.loadInfraFiles({ ...old, "droplets/a.example.com.yaml": "name: a.example.com\nrepo: https://github.com/example-org/app\nenv: prod\nssh: [admins]\nmonitoring: missing\n" });
    expect(diagnostics).toEqual([]);
    const head = config();
    delete first(head).monitoring;
    for (const c of [head, { ...head, droplets: head.droplets.slice(1) }]) {
      const r = report(base, c);
      expect(r.monitoring).toMatchObject([{ node: "a.example.com", kind: "unknown", installer: "unknown", changedPaths: [] }]);
      const comment = renderPrComment(r);
      expect(comment).toMatch(/a\.example\.com.*base unknown/i);
      expect(comment).not.toMatch(/SSH: remove|SSH: add|changes nothing/i);
    }
    expect(() => previewMonitoring(base, base!)).not.toThrow();
    expect(previewMonitoring(config(true), base!).find((d) => d.node === "a.example.com")?.installer).not.toBe("remove");
  });

  it("keeps installer intent and totals before truncatable detail, with an explicit omission notice", () => {
    const r = report(config(), config(true));
    const many = Array.from({ length: 500 }, (_, i) => op({ kind: "dns-record", key: `other-${i}.example.com`, reason: "x".repeat(200) }));
    r.plans[0]!.ops = many;
    const comment = renderPrComment(r);
    expect(comment.indexOf("SSH: add infra-monitoring")).toBeGreaterThan(0);
    expect(comment.indexOf("SSH: add infra-monitoring")).toBeLessThan(comment.indexOf("other-0.example.com"));
    r.monitoring = Array.from({ length: 1500 }, (_, i) => ({ ...r.monitoring[1]!, node: `node-${i}.example.com` }));
    const large = renderPrComment(r);
    expect(large).toMatch(/Monitoring.*1500/);
    expect(large).toMatch(/1500.*SSH.*add/i);
    expect(large).toContain("Detail truncated:");
    expect(large.length).toBeLessThanOrEqual(PR_COMMENT_MAX);
    expect(new Set(large.match(/node-\d+\.example\.com/g)).size).toBe(1500);
    expect(reportPassed(r)).toBe(true);
  });

  it("prioritizes changed grants over retained ones even alongside more errors than fit", () => {
    const r = report(config(), config(true));
    const add = { ...r.monitoring[1]!, node: "z.example.com" };
    r.monitoring = Array.from({ length: 1800 }, (_, i) => ({ ...add, node: `a-${i}.example.com`, installer: "retain" }));
    r.monitoring.push(add);
    expect(renderPrComment(r).includes("`z.example.com`: SSH: add infra-monitoring")).toBe(true);
    r.diagnostics = Array.from({ length: 300 }, () => ({ level: "error", code: "schema", message: "x".repeat(600) }));
    const md = renderPrComment(r);
    expect(md.length).toBeLessThanOrEqual(PR_COMMENT_MAX);
    expect(md).toContain("`z.example.com`: SSH: add infra-monitoring");
    expect(md).toContain("Errors: 300");
  });

  it("fails the check before rendering when even compact changed-grant names cannot fit", () => {
    const r = report(config(), config(true));
    const row = r.monitoring[1]!;
    r.monitoring = Array.from({ length: 4000 }, (_, i) => ({ ...row, node: `changed-${i}.example.com` }));
    expect(reportPassed(r)).toBe(false);
    expect(renderLogLine(r)).toMatch(/FAIL.*errors 1/);
    expect(renderLogLine(r)).not.toContain("example.com");
    const md = renderPrComment(r);
    expect(md.length).toBeLessThanOrEqual(PR_COMMENT_MAX);
    expect(md).toContain("Checks failed");
    expect(md.includes("The apply after it repeats these checks")).toBe(false);
    const shown = new Set(md.match(/changed-\d+\.example\.com/g)).size;
    expect(shown).toBeLessThan(4000);
    expect(md).toContain(`${4000 - shown} installer SSH change(s) not listed`);
    expect(md).toMatch(/split.*pull request/i);
    expect(reportPassed({ ...r, mode: "drift" })).toBe(true);
  });

  it("reserves room for mandatory provider warnings and mode notices before filling the comment with a fleet preview", () => {
    const r = report(config(), config(true));
    r.monitoring = Array.from({ length: 1200 }, (_, i) => ({ ...r.monitoring[1]!, node: `node-${i}.example.com` }));
    r.diagnostics = Array.from({ length: 40 }, (_, i) => ({
      level: "warning", code: "cloudflare-awaiting-cutover", message: `held-${i}.example.com: ${"x".repeat(300)}`,
    }));
    const comment = renderPrComment({ ...r, oneuptime: { mode: "observe" } });
    expect(comment.length).toBeLessThanOrEqual(PR_COMMENT_MAX);
    expect(comment).toContain("held-39.example.com");
    expect(comment).toContain("observe mode: nothing will be written");
    expect(comment).toMatch(/Monitoring.*1200/);
    expect(comment).toContain("SSH: add infra-monitoring");
    expect(comment).toContain("Detail truncated:");
  });

  it("runs the offline preview once after base load even when provider observation fails", async () => {
    const load = vi.spyOn(loader, "loadInfraDir").mockImplementation(async (path) => loader.loadInfraFiles(files(path === "head")));
    try {
      const { modules } = fakeModules({ droplets: [], failObserve: { droplets: new Error("offline") } });
      const options = { infraDir: "head", env: {}, modules, fetch: async () => { throw new Error("unexpected network"); } };
      const check = await runEngine({ ...options, mode: "check", baseDir: "base" });
      expect(check.monitoring?.map((d) => d.installer)).toEqual(["add", "add"]);
      expect(check.applied).toEqual([]);
      const drift = await runEngine({ ...options, mode: "drift" });
      expect(drift.monitoring?.map((d) => d.kind)).toEqual(["unknown", "unknown", "unknown"]);
    } finally {
      load.mockRestore();
    }
  });

  describe("a Worker's file", () => {
    const service = "mail-engine.worker.internal", owners = peopleSetId(["admin@example.com", "ops@example.com"]);
    function withWorker(over: Partial<WorkerFile> = {}): InfraConfig {
      const c = config();
      c.workers = [{ source: "workers/mail-engine.yaml", file: { name: "mail-engine", repo: "https://github.com/example-org/app", owners: ["admins"], proxies: [], hostnames: [], access: [], frozen: false,
        monitoring: { profile: "web", checks: { http_unavailable: { enabled: false } } }, ...over } }];
      return c;
    }
    const off = () => withWorker({ monitoring: undefined });

    it("the pull request comment lists the Worker's monitoring as added, live, with its owner set", () => {
      const r = report(off(), withWorker());
      expect(r.monitoring).toMatchObject([{ node: service, label: "mail-engine", service, kind: "added", newMode: "live", newOwnerSetId: owners, installer: "unchanged", frozen: false }]);
      const comment = renderPrComment(r);
      expect(comment).toContain(`- \`mail-engine\` (added): mode \`none → live\`; owner set \`none → ${owners}\``);
      expect(comment).not.toContain("worker.internal");
      expect(comment).not.toContain("Installer access");
      // A file added or removed whole is the same change.
      expect(previewMonitoring(config(), withWorker())).toEqual(r.monitoring);
      expect(previewMonitoring(withWorker(), config())).toMatchObject([{ node: service, kind: "removed", oldMode: "live" }]);
      expect(previewMonitoring(withWorker(), withWorker())).toEqual([]);
    });

    it("says nothing of a name only a hostname implies: the files don't tell whether it is counted", () => {
      const both = withWorker({ hostnames: ["www.example.com", "example.com"] }), www = withWorker({ hostnames: ["www.example.com"] });
      const next = withWorker({ hostname: "www.example.com" });
      expect(previewMonitoring(both, next)).toEqual([]);
      expect(previewMonitoring(www, next)).toEqual([]);
      expect(previewMonitoring(next, next)).toEqual([]);
      expect(previewMonitoring(next, withWorker({ hostname: "www.example.com", proxies: ["config.example.net"] }))).toMatchObject([{ kind: "changed", changedPaths: ["hosts"] }]);
      expect(previewMonitoring(withWorker({ hostnames: ["www.example.com", "qa.example.com"] }), next)).toMatchObject([{ changedPaths: ["hosts"] }]);
      expect(previewMonitoring(both, www)).toMatchObject([{ changedPaths: ["hosts"] }]);
    });

    it("shows a changed setting, and a frozen file as held", () => {
      const head = withWorker({ frozen: true, monitoring: { profile: "web", mode: "shadow", checks: { http_unavailable: { enabled: false } } } });
      expect(previewMonitoring(withWorker(), head)).toMatchObject([{ kind: "changed", changedPaths: ["frozen", "mode"], frozen: true }]);
      // Its file gone: the base's freeze still holds it.
      expect(previewMonitoring(head, config())).toMatchObject([{ kind: "removed", frozen: true }]);
      expect(renderPrComment(report(withWorker(), head))).toContain("**frozen: held**");
    });

    it("a head that doesn't resolve is a check error, not a removal; without a base it is unknown, with no installer", () => {
      expect(previewMonitoring(withWorker(), withWorker({ monitoring: "missing" }))).toEqual([]);
      const unknown = previewMonitoring(undefined, withWorker()).filter((d) => d.node === service);
      expect(unknown).toMatchObject([{ kind: "unknown", installer: "unchanged" }]);
    });

    it("every report names the Worker, not its service", () => {
      const row = op({ provider: "monitoring", module: "monitoring", kind: "monitoring-worker", key: service, action: "update", before: null, after: null, reason: "deploy", worker: "mail-engine" });
      const r = { ...report(withWorker(), withWorker()), plans: [{ module: "monitoring" as const, ops: [row], unchanged: 0, diagnostics: [] }] };
      const applied = { ...r, mode: "apply" as const, applied: [{ module: "monitoring" as const, applied: [], failed: [{ op: row, error: "no" }], skipped: [] }] };
      for (const text of [renderPrComment(r), renderApplySummary(applied), renderTelegram(applied).join("\n"), renderSealedLog(applied).join("\n"), renderBasicDetail(applied)]) {
        expect(text).toContain("mail-engine");
        expect(text).not.toContain("worker.internal");
      }
    });

    it("the engine previews a checkout whose only monitored file is a Worker's", async () => {
      const only = (c: InfraConfig) => { for (const { file } of c.droplets) delete file.monitoring; return c; };
      const load = vi.spyOn(loader, "loadInfraDir").mockImplementation(async (path) => ({ config: only(path === "head" ? withWorker() : off()), diagnostics: [] }));
      try {
        const { modules } = fakeModules({ droplets: [], failObserve: { droplets: new Error("offline") } });
        const check = await runEngine({ infraDir: "head", baseDir: "base", env: {}, modules, mode: "check", fetch: async () => { throw new Error("unexpected network"); } });
        expect(check.monitoring?.map((d) => [d.label, d.kind])).toEqual([["mail-engine", "added"]]);
      } finally {
        load.mockRestore();
      }
    });
  });
});
