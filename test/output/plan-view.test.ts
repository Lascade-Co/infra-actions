import { describe, expect, it } from "vitest";
import { PR_COMMENT_MAX, renderPrComment } from "../../src/output/index.js";
import { fitPlan, packPlan, PLAN_DATA_MAX, unpackPlan } from "../../src/output/plan-data.js";
import { headline } from "../../src/output/plan-view.js";
import { planView } from "../../src/output/view.js";
import { checkReport, cleanReport, op } from "./fixtures.js";
import { delta, planReport } from "./plan-fixtures.js";

const PAGE = "(https://infra.example.com/#plan/42)";

describe("the plan view", () => {
  it("counts outcomes, and puts the warnings about them first", () => {
    const p = planView(planReport());
    expect(headline(p)).toBe("Merging this changes 7 things");
    expect(p.changes).toBe(p.cards.flatMap((c) => c.ops).length);
    expect(p.about).toBe(2);
    expect(p.warnings.map((g) => [g.title, g.items.length])).toEqual([["About what this pull request changes", 2], ["Awaiting cutover", 1]]);
    expect(p.cards.filter((c) => c.warnings).map((c) => c.tag)).toEqual(["Network", "On call"]);
  });

  it("never promises more than the check found", () => {
    const of = (over: Parameters<typeof planReport>[0]) => headline(planView({ ...cleanReport("check"), ...over }));
    expect(of({})).toBe("Merging this changes nothing");
    expect(of({ diagnostics: [{ level: "error", code: "schema", message: "x" }] })).toBe("Don't merge yet: 1 problem to fix");
    expect(of({ stages: [{ stage: "observe cloudflare", status: "failed" }] })).toMatch(/^Don't merge yet/);
    expect(of({ monitoring: [delta({ oldMode: "shadow" })] })).toBe("Merging this changes monitoring settings");
    expect(of({ monitoring: [delta({ kind: "unknown" })] })).toBe("Merging this may change monitoring");
    expect(of({ monitoring: [delta({ frozen: true })] })).toBe("Merging this changes nothing");
  });

  it("lists what is never applied apart from the changes", () => {
    const p = planView(checkReport());
    expect(p.held.map((g) => [g.title, g.ops.length])).toEqual([["Frozen servers and Workers", 1], ["Other items", 1], ["Old firewall rules", 1]]);
    expect(JSON.stringify(p.cards)).not.toContain("data.example.com");
  });

  it("never carries provider ids or the ssh config text", () => {
    expect(JSON.stringify(planView(checkReport()))).not.toMatch(/SECRET-CONFIG|README-TEXT/);
  });
});

describe("the plan inside the comment", () => {
  it("comes back as it went in, on the last line, with the link to its page", () => {
    const md = renderPrComment(planReport(), { pr: 42 });
    expect(md).toContain(PAGE);
    expect(md.trimEnd().split("\n").at(-1)).toMatch(/^<!-- infra-actions:plan-data [A-Za-z0-9+/=]+ -->$/);
    expect(unpackPlan(md)).toEqual(planView(planReport()));
  });

  it("is left out, with its link, when there is no page to open it", () => {
    for (const md of [renderPrComment(planReport()), renderPrComment(planReport({ infraUi: undefined }), { pr: 42 })]) {
      expect(md).not.toMatch(/plan-data|See each change drawn/);
    }
  });

  it("masks secrets before it is packed, where a later pass can't see them", () => {
    const r = planReport();
    r.diagnostics.push({ level: "warning", code: "x", message: 'token "s3cr3t-value" was echoed' });
    const md = renderPrComment(r, { pr: 42, redact: (s) => s.split("s3cr3t-value").join("***") });
    expect(JSON.stringify(unpackPlan(md))).toContain('token \\"***\\" was echoed');
    expect(JSON.stringify(unpackPlan(md))).not.toContain("s3cr3t");
  });

  it("drops raw values, then itself, before it crowds out the text", () => {
    const p = planView(planReport());
    const noise = () => Array.from({ length: 60 }, () => Math.random().toString(36)).join("");
    const big = { ...p, held: [{ title: "x", ops: Array.from({ length: 60 }, (_, i) => ({ action: "report" as const, provider: "", kind: "", name: String(i), reason: "", change: noise() })) }] };
    const line = fitPlan(big, PR_COMMENT_MAX)!;
    expect(line.length).toBeLessThanOrEqual(PLAN_DATA_MAX);
    expect(unpackPlan(line)).toMatchObject({ cut: true, held: [{ ops: { length: 60 } }] });
    expect(line.length).toBeLessThan(packPlan(big).length);
    expect(fitPlan(p, 100)).toBeUndefined();
  });

  it("stays within the limit when the plan is huge, and gives way to text that may not be cut", () => {
    const r = planReport();
    r.plans.push({ module: "cloudflare", unchanged: 0, diagnostics: [], ops: Array.from({ length: 900 }, (_, i) => op({ kind: "dns-record", key: `CNAME s${i}.example.org`, reason: `r${i} ${"x".repeat(200)}`, droplet: `d${i}.example.org` })) });
    const md = renderPrComment(r, { pr: 42 });
    expect(md.length).toBeLessThanOrEqual(PR_COMMENT_MAX);
    r.diagnostics = Array.from({ length: 108 }, (_, i) => ({ level: "error", code: "schema", message: `${i} ${"y".repeat(500)}` }));
    const full = renderPrComment(r, { pr: 42 });
    expect(full.length).toBeLessThanOrEqual(PR_COMMENT_MAX);
    expect(full).toContain("107 yyy");
    expect(full).not.toContain("plan-data");
  });

  it("can't be broken out of a table cell or its HTML comment", () => {
    const r = cleanReport("check");
    r.infraUi = "https://infra.example.com/";
    r.plans[0]!.ops = [op({ kind: "droplet-tags", key: "a|b --> <img src=x> @someone\nnext" })];
    const md = renderPrComment(r, { pr: 1 });
    const row = md.split("\n").find((l) => l.startsWith("| 🟢"))!;
    expect(row.replace(/\\\|/g, "").split("|")).toHaveLength(5);
    const outsideCode = md.replace(/`[^`]*`/g, "");
    expect(outsideCode).not.toMatch(/<img|@someone/);
    expect(outsideCode.split("-->")).toHaveLength(3);
  });
});
