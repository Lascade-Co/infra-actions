import { describe, expect, it } from "vitest";
import type { PlanOp } from "../../src/core/plan.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import { exampleFiles } from "../helpers.js";
import {
  EXPIRY_WARN_DAYS,
  PR_COMMENT_MARKER,
  PR_COMMENT_MAX,
  renderLogLine,
  renderApplySummary,
  renderDetail,
  renderDriftReport,
  renderPrComment,
  renderTelegram,
} from "../../src/output/index.js";
import { freezeOps } from "../../src/engine.js";
import { RETAINED_DATA_NOTE } from "../../src/monitoring/plan.js";
import { applyReport, checkReport, cleanReport, driftReport, op, OPS, stoppedReport } from "./fixtures.js";

const count = (s: string, sub: string) => s.split(sub).length - 1;
const balanced = (s: string) => expect(count(s, "<details>")).toBe(count(s, "</details>"));

describe("renderPrComment", () => {
  it("starts with the marker, what merging does and one row per outcome; the counts are with the exact changes", () => {
    const md = renderPrComment(checkReport());
    const lines = md.split("\n");
    expect(lines[0]).toBe(PR_COMMENT_MARKER);
    expect(lines[1]).toBe("## Merging this changes 5 things");
    expect(lines[3]).toBe("✅ **Checks passed.**");
    expect(md).toContain("| 🟢 shop.example.com goes live on 203.0.113.11 | Nothing answers | Served by 203.0.113.11 |");
    // Everything but the outcomes is folded.
    expect(md.slice(0, md.indexOf("<details>"))).not.toMatch(/warning|dns-record|infra-app/i);
    expect(md).toContain("<details><summary><b>7 exact changes</b> in the live accounts</summary>");
    expect(md).toContain("| DigitalOcean | 1 | 0 | 0 | 2 |");
    expect(md).toContain("| Cloudflare | 2 | 2 | 1 | 0 |");
    expect(md).toContain("| OneUptime | 0 | 0 | 0 | 1 |");
    expect(md).toContain("| GitHub | 0 | 1 | 0 | 0 |");
    expect(md).toContain("| **total** | **3** | **3** | **1** | **3** |");
    expect(md).toContain("39 other object(s) already match");
    expect(md).toContain("(infra commit `0123456789ab`)");
    balanced(md);
  });

  it("groups changes by droplet, shared objects last, with a compact before → after", () => {
    const md = renderPrComment(checkReport());
    const iNew = md.indexOf("#### `new.example.com` (2)");
    const iShop = md.indexOf("#### `shop.example.com` (2)");
    const iShared = md.indexOf("#### Shared, not tied to one droplet (3)");
    expect(iNew).toBeGreaterThan(0);
    expect(iShop).toBeGreaterThan(iNew);
    expect(iShared).toBeGreaterThan(iShop);
    expect(md).toContain('- **update** Cloudflare dns-record `A vpc-shop.example.com`: private IP changed<br>`content: "10.0.0.9" → "10.0.0.11"`');
    expect(md).toContain('`→ {"content":(known after create)}`');
    expect(md).toContain('`hosts: 3 → 4; added: (none) → ["new.example.com"]`');
  });

  it("groups a Worker's ops under its own heading, after the droplets and before the shared ones", () => {
    const domain = op({ module: "workers", kind: "worker-domain", key: "www.example.com", worker: "site-web" });
    const r = checkReport();
    r.plans = [...r.plans, { module: "workers", ops: [domain], unchanged: 0, diagnostics: [] }];
    const md = renderPrComment(r);
    const at = md.indexOf("#### Worker site-web (1)");
    expect(at).toBeGreaterThan(md.indexOf("#### `shop.example.com` (2)"));
    expect(md.indexOf("#### Shared, not tied to one droplet (3)")).toBeGreaterThan(at);
    expect(md.indexOf("- **create** Cloudflare worker-domain `www.example.com`")).toBeGreaterThan(at);
  });

  it("lists a frozen Worker's op in the frozen section, not among the changes", () => {
    const domain = op({ module: "workers", kind: "worker-domain", key: "www.example.com", worker: "site-web" });
    const r = checkReport();
    r.plans = [...r.plans, freezeOps({ module: "workers", ops: [domain], unchanged: 0, diagnostics: [] }, new Set(), new Set(["site-web"]))];
    const md = renderPrComment(r);
    const frozen = md.indexOf("<details><summary>Frozen droplets and Workers: changes shown, never applied (2)</summary>");
    expect(frozen).toBeGreaterThan(md.indexOf("### Changes the apply will make (7)"));
    expect(md.indexOf("worker-domain `www.example.com`: frozen Worker, would create: test")).toBeGreaterThan(frozen);
    expect(count(md, "worker-domain `www.example.com`")).toBe(1);
    expect(md).not.toContain("#### Worker site-web");
  });

  it("lists the tunnel routes to delete under their own heading, before the other changes (decision 37)", () => {
    const gone = op({
      kind: "tunnel-ingress",
      key: "00000000-0000-4000-8000-000000000001 hand-made.example.com",
      action: "delete",
      before: { rules: [{ hostname: "hand-made.example.com", service: "http://10.0.0.5:80" }] },
      after: null,
      reason: "no droplet file declares the route hand-made.example.com; every route in this tunnel is the tool's (decision 37)",
    });
    const r = checkReport();
    r.plans = r.plans.map((p) => (p.module === "cloudflare" ? { ...p, ops: [...p.ops, gone] } : p));
    const md = renderPrComment(r);
    const at = md.indexOf("### 🗑️ Tunnel routes to delete (1)");
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(md.indexOf("### Changes the apply will make (7)"));
    expect(md).toContain("- tunnel-ingress `00000000-0000-4000-8000-000000000001 hand-made.example.com`: no droplet file declares the route hand-made.example.com");
    // Listed once: not again under the changes.
    expect(count(md, "hand-made.example.com`")).toBe(1);
    expect(md).toContain("| Cloudflare | 2 | 2 | 2 | 0 |");
    // No section when nothing goes.
    expect(renderPrComment(checkReport())).not.toContain("Tunnel routes to delete");
  });

  it("puts report-only ops in their own collapsed sections, never under the changes", () => {
    const md = renderPrComment(checkReport());
    const fw = md.indexOf("<details><summary>Legacy firewall rules: report only (1 on 1 droplet(s))</summary>");
    expect(fw).toBeGreaterThan(md.indexOf("### Changes the apply will make (7)"));
    expect(md.indexOf("fw-db inbound tcp/5432")).toBeGreaterThan(fw);
    expect(md).toContain("<details><summary>Frozen droplets and Workers: changes shown, never applied (1)</summary>");
    // OneUptime's report-only items are in its own section, not under "Other report-only items".
    expect(md).not.toContain("<details><summary>Other report-only items");
    const ou = md.indexOf("<details><summary><b>OneUptime</b></summary>");
    expect(md.indexOf("- **report** on-call-policy `aaaaaaaaaaaa`: no monitored service has this owner set")).toBeGreaterThan(ou);
    // The firewall report is last, so truncation only ever cuts firewall detail.
    const frozen = md.indexOf("<details><summary>Frozen droplets and Workers");
    expect(frozen).toBeGreaterThan(md.indexOf("### Changes the apply will make (7)"));
    expect(fw).toBeGreaterThan(frozen);
    // OneUptime after the other report-only items, before the firewall report (cut first).
    expect(ou).toBeGreaterThan(frozen);
    expect(fw).toBeGreaterThan(ou);
    const noFile = md.indexOf("<details><summary>Droplets with no file, left alone");
    if (noFile > -1) expect(fw).toBeGreaterThan(noFile);
    const changes = md.slice(md.indexOf("### Changes the apply will make"), frozen);
    expect(changes).not.toContain("data.example.com");
    expect(changes).not.toContain("aaaaaaaaaaaa");
  });

  it("groups the firewall report per droplet, each collapsed with its counts", () => {
    const fwOp = (droplet: string, key: string, before: PlanOp["before"], after: PlanOp["after"]): PlanOp =>
      op({ provider: "digitalocean", module: "firewall", kind: "firewall-rule", key, action: "report", before, after, reason: `rule ${key}`, droplet });
    const ops = [
      fwOp("db.example.com", "db.example.com inbound tcp/5432 10.0.0.11", null, { ports: "5432" }),
      fwOp("db.example.com", "fw-wide inbound tcp/0-65535 0.0.0.0/0 on db.example.com", { ports: "0-65535" }, null),
      fwOp("shop.example.com", "fw-wide inbound tcp/22 0.0.0.0/0 on shop.example.com", { ports: "22" }, [{ ports: "22" }]),
      fwOp("db.example.com", "fw-web inbound tcp/80 0.0.0.0/0 on db.example.com", { ports: "80" }, null),
    ];
    const r = checkReport();
    r.plans = r.plans.map((p) => (p.module === "firewall" ? { ...p, ops } : p));
    const md = renderPrComment(r);
    const outer = md.indexOf("<details><summary>Legacy firewall rules: report only (4 on 2 droplet(s))</summary>");
    const db = md.indexOf("<details><summary>`db.example.com`: 1 to allow, 2 to remove</summary>");
    const shop = md.indexOf("<details><summary>`shop.example.com`: 1 to narrow</summary>");
    expect(outer).toBeGreaterThan(-1);
    expect(db).toBeGreaterThan(outer);
    expect(shop).toBeGreaterThan(db);
    // Each droplet's rules sit inside its own block.
    expect(md.indexOf("fw-web inbound tcp/80")).toBeGreaterThan(db);
    expect(md.indexOf("fw-web inbound tcp/80")).toBeLessThan(shop);
    balanced(md);
  });

  it("shows the Cloudflare warnings people act on under their own headings, never cut", () => {
    const warn = (code: string, message: string, droplet: string) => ({ level: "warning" as const, code, message, droplet });
    const r = checkReport();
    r.plans = r.plans.map((p) =>
      p.module === "cloudflare"
        ? {
            ...p,
            diagnostics: [
              ...p.diagnostics,
              warn("cloudflare-awaiting-cutover", "blog.example.com: awaiting cutover (an A record not managed by the tool still holds the name)", "db.example.com"),
              warn("cloudflare-awaiting-cutover", "shop.example.com: awaiting cutover (an A record not managed by the tool still holds the name)", "shop.example.com"),
              warn("cloudflare-skipped", "db.example.com: no private IPv4 yet", "db.example.com"),
              warn("cloudflare-conflict", "tools.example.net: another droplet has the same name", "tools.example.net"),
              warn("cloudflare-route-not-built", "ch.example.com: 5000/udp: UDP goes through the client's private-network route", "db.example.com"),
            ],
          }
        : p,
    );
    // Lots of other detail, so the comment has to be truncated.
    const filler = Array.from({ length: 400 }, (_, i) => op({ kind: "dns-record", key: `A filler-${i}.example.com`, reason: "x".repeat(150), droplet: `filler-${i}.example.com` }));
    r.plans.push({ module: "cloudflare", ops: filler, unchanged: 0, diagnostics: [] });
    const md = renderPrComment(r);
    expect(md).toContain("**Detail truncated:**");
    expect(md).toContain("⚠️ <b>6 warnings</b>, 1 about what this changes");
    expect(md).toContain("#### About what this pull request changes (1)");
    expect(md).toContain("#### Awaiting cutover (1)");
    expect(md).toContain("#### Held or skipped: not managed this run (2)");
    expect(md).toContain("#### Tunnel routes not built: add them by hand (1)");
    expect(md).toContain("#### Everything else (1)");
    expect(md).toContain("shop.example.com: awaiting cutover");
    expect(md).toContain("ch.example.com: 5000/udp");
    expect(md.indexOf("#### Awaiting cutover")).toBeLessThan(md.indexOf("### Changes the apply will make"));
    balanced(md);
  });

  it("shows ops the engine froze under frozen droplets", () => {
    const r = checkReport();
    const tags = op({ provider: "digitalocean", module: "droplets", kind: "droplet-tags", key: "cold.example.com", action: "update", reason: "tags differ", droplet: "cold.example.com" });
    r.plans[0] = freezeOps({ module: "droplets", ops: [OPS.newDroplet, tags], unchanged: 0, diagnostics: [] }, new Set(["cold.example.com"]));
    const md = renderPrComment(r);
    const frozen = md.slice(md.indexOf("<details><summary>Frozen droplets and Workers: changes shown, never applied (1)</summary>"));
    expect(frozen.length).toBeLessThan(md.length);
    expect(frozen).toContain("droplet-tags `cold.example.com`: frozen droplet, would update: tags differ");
    expect(md.slice(0, md.indexOf("<details><summary>Frozen"))).not.toContain("cold.example.com");
  });

  it("lists droplets with no file", () => {
    expect(renderPrComment(checkReport())).toContain("- `build-box` (nyc1, id 77)");
  });

  it("shows errors first, with file:line and path, and failed stages", () => {
    const r = checkReport();
    r.diagnostics.push({ level: "error", code: "schema", file: "droplets/bad.example.com.yaml", line: 3, path: "web.origin", message: "must be a URL" });
    r.stages.push({ stage: "observe oneuptime", status: "failed", error: "ApiError: oneuptime GET /monitor: HTTP 503" });
    r.stages.push({ stage: "plan firewall", status: "not-implemented", error: "firewall.diff is not implemented yet" });
    const md = renderPrComment(r);
    expect(md).toContain("## Don't merge yet: 3 problems to fix");
    expect(md).toContain("❌ **Checks failed.** GitHub won't stop the merge.");
    expect(md).toContain("### Once fixed, merging this changes");
    expect(md).toContain("The apply after it repeats these checks and writes nothing while one fails");
    const errs = md.indexOf("### ❌ Errors (3)");
    expect(errs).toBeGreaterThan(0);
    expect(errs).toBeLessThan(md.indexOf("⚠️ <b>1 warning</b>"));
    expect(errs).toBeLessThan(md.indexOf("### Changes the apply will make"));
    expect(md).toContain("- `droplets/bad.example.com.yaml:3` `web.origin`: must be a URL");
    expect(md).toContain("- observe oneuptime: **failed**: ApiError: oneuptime GET /monitor: HTTP 503");
    expect(md).toContain("- plan firewall: **not-implemented**");
  });

  it("a check failed only on deferred (contained) errors says merging still applies the changes, and lists them as errors", () => {
    const r = checkReport();
    r.plans[1]!.diagnostics.push({ level: "error", deferred: true, code: "cloudflare-installer-readded", droplet: "shop.example.com",
      message: "shop.example.com: a revoked installer grant was re-added by hand" });
    const md = renderPrComment(r);
    expect(md).toContain("❌ **Checks failed:** the errors below are contained to the nodes they name. Merging still applies the 7 change(s) below");
    expect(md).not.toContain("writes nothing while one fails");
    expect(md).toContain("### ❌ Errors (1)");
    expect(md).toContain("shop.example.com: a revoked installer grant was re-added by hand");
    // A PR with no changes, while the finding stands: no "0 change(s)".
    for (const p of r.plans) p.ops = [];
    const none = renderPrComment(r);
    expect(none).toContain("❌ **Checks failed:** the errors below are contained to the nodes they name. This PR changes nothing; those nodes stay held and every run ends failed until a person resolves them.");
    expect(none).not.toContain("0 change(s)");
  });

  it("does not suggest a phone escalation for a single-level nonrepeating policy, including observe mode", () => {
    const r = cleanReport("check");
    r.plans.push({ module: "oneuptime", unchanged: 0, diagnostics: [], ops: [op({
      provider: "oneuptime", module: "oneuptime", kind: "on-call-policy", key: "0123456789ab-minor",
      action: "report", heldAction: "create", reason: "observe mode: nothing will be written, would create: missing policy",
      after: { repeat: false, repeatTimes: 0, rules: [{ name: "Minor Telegram", order: 1, escalateAfterInMinutes: 15, users: ["dev@example.com"] }] },
    })] });
    const md = renderPrComment(r);
    expect(md).toContain("Minor Telegram: dev@example.com; no escalation or repeats");
    expect(md).not.toMatch(/next level|after 15 min|phone/i);
  });

  it("distinguishes a nonrepeating second level from a repeated chain", () => {
    const r = cleanReport("check");
    r.plans.push({ module: "oneuptime", unchanged: 0, diagnostics: [], ops: [op({
      provider: "oneuptime", module: "oneuptime", kind: "on-call-policy", key: "0123456789ab-major",
      after: { repeat: false, repeatTimes: 0, rules: [
        { name: "Telegram", order: 1, escalateAfterInMinutes: 15, users: ["dev@example.com"] },
        { name: "Phone", order: 2, escalateAfterInMinutes: 30, users: ["dev@example.com"] },
      ] },
    })] });
    const md = renderPrComment(r);
    expect(md).toContain("next level after 15 min, no repeats");
    expect(md).not.toContain("or repeat after");
  });

  it.each(["installer token", "unresolved alias"])('does not reproduce pasted values from the loader: %s', async (problem) => {
    const files = await exampleFiles();
    const raw = "client-secret-do-not-repeat";
    const account = files["account.yaml"]!;
    files["account.yaml"] = problem === "installer token"
      ? account.replace("  service_tokens:", `  service_tokens:\n    infra-monitoring: ${raw}`)
      : `${account}\nmonitoring: *${raw}\n`;
    const { diagnostics, config } = loadInfraFiles(files);
    expect(config).toBeUndefined();
    expect(diagnostics.some((d) => d.message.includes(raw))).toBe(true);
    const r = { ...cleanReport("check"), diagnostics };
    for (const text of [renderPrComment(r), renderDetail({ ...r, mode: "validate" }), renderApplySummary(r), renderDriftReport(r), ...renderTelegram(r)]) {
      expect(text).toContain("account.yaml");
      expect(text).not.toContain(raw);
      if (problem === "installer token") expect(text).toContain("cloudflare.service_tokens.infra-monitoring");
      else expect(text).toContain("YAML");
    }
    expect(renderLogLine(r)).not.toMatch(/account\.yaml|client-secret/);
  });

  it("bounds even an oversized error and required-warning section, with honest omissions and counts", () => {
    const r = cleanReport("check");
    r.diagnostics = Array.from({ length: 400 }, (_, i) => ({
      code: i % 2 ? "schema" : "cloudflare-awaiting-cutover", level: i % 2 ? "error" : "warning", message: `issue ${i} ${"x".repeat(800)}`,
    }));
    const md = renderPrComment(r);
    expect(md.length).toBeLessThanOrEqual(PR_COMMENT_MAX);
    expect(md.startsWith(PR_COMMENT_MARKER)).toBe(true);
    expect(md).toContain("Errors: 200 · Warnings: 200");
    expect(md).toMatch(/Detail truncated:.*(omitted|not shown)/i);
    expect(md).not.toContain("errors above are complete");
    balanced(md);
  });

  it("keeps locations but not raw monitoring diagnostic payloads or untrusted schema values in summaries", () => {
    const r = cleanReport("check");
    r.diagnostics.push(
      { level: "error", code: "schema", file: "monitoring/web.yaml", line: 4, path: "diagnostics[\"secret-raw-key\"]", message: 'unknown key "secret-raw-key"' },
      { level: "error", code: "schema", file: "account.yaml", path: "monitoring.agent.version", message: '"secret-raw-pin" is not valid' },
      { level: "warning", code: "monitoring-status", file: "droplets/a.example.com.yaml", message: "Authorization: Bearer secret-raw-payload" },
      { level: "warning", code: "monitoring-workloads", file: "droplets/b.example.com.yaml", message: "token=secret-raw-evidence" },
    );
    for (const text of [renderPrComment(r), renderApplySummary(r), renderDriftReport(r), renderDetail({ ...r, mode: "validate" }), renderTelegram(r).join("\n")]) {
      expect(text).toContain("monitoring/web.yaml:4");
      expect(text).toContain("monitoring.agent.version");
      expect(text).not.toMatch(/secret-raw|Bearer/);
    }
  });

  it("keeps safe field paths and explains inactive inputs without echoing arbitrary text", () => {
    const r = cleanReport("check");
    r.diagnostics.push(
      { level: "error", code: "monitoring-settings", path: "monitoring.checks.memory_high", message: 'missing required key "severity"' },
      { level: "warning", code: "monitoring-dependency", path: "monitoring.checks.restart_loop", message: "raw payload" },
      { level: "warning", code: "monitoring-workloads", path: "monitoring.workloads", message: "Inactive without exact stack/service selectors: docker_events, traces" },
    );
    const text = renderPrComment(r);
    expect(text).toContain('`monitoring.checks.memory_high`: missing required key "severity"');
    expect(text).toContain("restart_loop is inactive");
    expect(text).toContain("Inactive without exact stack/service selectors: docker_events, traces");
    expect(text).not.toContain("raw payload");
  });

  it("says when merging changes nothing", () => {
    const md = renderPrComment(cleanReport("check"));
    expect(md).toContain("## Merging this changes nothing\n\n✅ **Checks passed.** The live accounts already match the files.");
    expect(md).not.toContain("<details>");
  });

  it("never renders op ids (provider ids, the ssh config text)", () => {
    for (const md of [renderPrComment(checkReport()), renderApplySummary(applyReport()), renderDriftReport(driftReport())]) {
      expect(md).not.toContain("SECRET-CONFIG-TEXT");
      expect(md).not.toContain("README-TEXT");
    }
  });

  it("escapes HTML and @mentions from the files", () => {
    const r = checkReport();
    r.plans[1]!.ops.push(op({ kind: "access-app", key: "x`y.example.com", reason: "</details><img src=x> ping @someone", droplet: "shop.example.com" }));
    const md = renderPrComment(r);
    expect(md).toContain("&lt;/details&gt;&lt;img src=x&gt; ping @​someone");
    expect(md).toContain("`x'y.example.com`");
    balanced(md);
  });

  it("puts a long before → after in a collapsed block", () => {
    const r = checkReport();
    r.plans[1]!.ops.push(op({ kind: "access-app", key: "big.example.com", reason: "big", after: { include: Array.from({ length: 30 }, (_, i) => `user${i}@example.com`) } }));
    const md = renderPrComment(r);
    expect(md).toContain("  <details><summary>before → after</summary>");
    balanced(md);
  });

  it("stays under GitHub's limit, cutting detail but never the counts or errors", () => {
    const r = checkReport();
    const many: PlanOp[] = Array.from({ length: 3000 }, (_, i) =>
      op({ kind: "dns-record", key: `A vpc-host${i}.example.com`, reason: "x".repeat(60), after: { content: `10.0.${Math.floor(i / 250)}.${i % 250}` }, droplet: `host${i}.example.com` }),
    );
    r.plans[1]!.ops.push(...many);
    for (let i = 0; i < 40; i++) r.diagnostics.push({ level: "error", code: "e", file: `droplets/e${i}.example.com.yaml`, message: `error number ${i} ${"y".repeat(200)}` });
    const md = renderPrComment(r);
    expect(md.length).toBeLessThan(65_536);
    expect(md).toContain("| Cloudflare | 3002 | 2 | 1 | 0 |");
    for (let i = 0; i < 40; i++) expect(md).toContain(`error number ${i} `);
    expect(md).toMatch(/> \*\*Detail truncated:\*\* \d+ more item\(s\) not shown/);
    balanced(md);
  });
});

const retained = (node: string, reason: string) => ({ module: "monitoring" as const, applied: [], failed: [],
  skipped: [{ op: { module: "monitoring", provider: "monitoring", kind: "agent-installation", key: node, action: "report", before: null, after: null, reason: "agent operation not performed" } as PlanOp, reason }] });
const MARKER = "retained-data marker cleared: the node's instance is gone or replaced; a snapshot of it, or a droplet built from one, may still hold its recordings";

describe("applier notes in the apply summary and Telegram", () => {
  it("shows the retained-recordings and cleared-marker notes", () => {
    const r = applyReport();
    r.applied.push(retained("a.example.com", RETAINED_DATA_NOTE), retained("b.example.com", MARKER));
    const md = renderApplySummary(r);
    expect(md).toContain("delete them by hand");
    expect(md).toContain("retained-data marker cleared");
    expect(md).toContain("a.example.com");
    const tg = renderTelegram(r).join("\n");
    expect(tg).toContain("delete them by hand");
    expect(tg).toContain("retained-data marker cleared");
  });

  it("keeps other report-only skips hidden and legacy output unchanged", () => {
    const base = applyReport();
    const r = applyReport();
    r.applied.push(retained("a.example.com", "report only"));
    expect(renderApplySummary(r)).toBe(renderApplySummary(base));
    expect(renderTelegram(r)).toEqual(renderTelegram(base));
  });
});

describe("renderApplySummary", () => {
  it("names the Worker of a failed op in brackets", () => {
    const r = applyReport();
    r.applied[1]!.failed.push({ op: op({ module: "workers", kind: "worker-domain", key: "www.example.com", worker: "site-web" }), error: "HTTP 409" });
    expect(renderApplySummary(r)).toContain("- **create** Cloudflare worker-domain `www.example.com` (Worker `site-web`): HTTP 409");
  });

  it("shows what failed (with the error), what was applied and what was skipped", () => {
    const md = renderApplySummary(applyReport());
    expect(md.split("\n")[0]).toBe("## infra apply: ❌ partly applied, with failures");
    expect(md).toContain("Applied 5 · failed 1 · skipped 1 · report only 3");
    expect(md).toContain("### ❌ Errors (1)");
    expect(md).toContain("- **delete** Cloudflare access-app `gone.example.com`: cloudflare DELETE /accounts/x/access/apps/y: HTTP 500");
    expect(md).toContain("### Applied (5)");
    expect(md).toContain("<details><summary>Skipped: waiting for a droplet that isn't up yet (1)</summary>");
    expect(md).toContain("<details><summary>Legacy firewall rules: report only (1 on 1 droplet(s))</summary>");
    expect(md.indexOf("### ❌ Errors")).toBeLessThan(md.indexOf("### Applied"));
    balanced(md);
  });

  it("an apply that applied everything but failed on a deferred error says so and lists the error", () => {
    const r = applyReport();
    r.applied[1] = { ...r.applied[1]!, applied: [...r.applied[1]!.applied, OPS.oldApp], failed: [] };
    r.diagnostics.push({ level: "error", deferred: true, code: "cloudflare-revocation-unrecorded", droplet: "shop.example.com",
      message: "shop.example.com: emergency revocation of installer access not yet recorded in Monitoring state; recorded on the next run" });
    const md = renderApplySummary(r);
    expect(md.split("\n")[0]).toBe("## infra apply: ❌ applied, with errors that need a person");
    expect(md).toContain("### ❌ Errors (1)");
    expect(md).toContain("emergency revocation of installer access not yet recorded in Monitoring state");
    expect(renderTelegram(r)[0]).toMatch(/^❌ /);
    expect(renderTelegram(r).join("\n")).toContain("emergency revocation of installer access not yet recorded in Monitoring state");
  });

  it("says plainly when apply was blocked, and what it would have done", () => {
    const r = checkReport({ mode: "apply" });
    r.diagnostics.push({ level: "error", code: "x", message: "something is wrong" });
    r.stages.push({ stage: "apply", status: "skipped", error: "the plan has errors or failed stages; nothing applied" });
    const md = renderApplySummary(r);
    expect(md).toContain("## infra apply: ⛔ blocked: nothing was applied");
    expect(md).toContain("**Nothing was applied:** the plan has errors or failed stages; nothing applied.");
    expect(md).toContain("### Planned, not applied (7)");
  });

  it("says when apply stopped part-way, listing only what was not applied", () => {
    const md = renderApplySummary(stoppedReport());
    expect(md).toContain("## infra apply: ❌ stopped part-way");
    expect(md).toContain("**Stopped part-way:** re-planning after droplet changes failed; nothing else applied.");
    expect(md).toContain("### Applied (1)");
    const notApplied = md.slice(md.indexOf("### Planned, not applied (6)"));
    expect(notApplied).toContain("`A vpc-shop.example.com`");
    expect(notApplied).not.toContain("DigitalOcean droplet `new.example.com`");
  });

  it("says when there was nothing to change", () => {
    expect(renderApplySummary(cleanReport("apply"))).toMatch(/^## infra apply: ℹ️ nothing to change\n/);
  });
});

describe("renderDriftReport", () => {
  it("lists droplets with no file, hand-made changes and the token expiry warning", () => {
    const md = renderDriftReport(driftReport());
    expect(md.split("\n")[0]).toBe("## Daily drift report: ⚠️ drift found");
    expect(md).toContain("2026-11-19 (infra commit `0123456789ab`). This report changes nothing.");
    expect(md).toContain("Hand-made changes: 7 · Droplets with no file: 1 · Report-only differences: 3");
    expect(md).toContain(`- ⚠️ \`INFRA_GH_TOKEN\` expires on 2026-12-01 (in 12 days). Renew it before then (warning starts ${EXPIRY_WARN_DAYS} days ahead).`);
    expect(md).toContain("### Droplets with no file (1)");
    expect(md).toContain("- `build-box` (nyc1, id 77)");
    expect(md).toContain("### Hand-made changes (7)");
    expect(md).toContain("would do to put it back");
  });

  it.each([
    ["2026-12-25T00:00:00.000Z", "⚠️", "expires on 2026-12-25 (in 29 days)"],
    ["2026-12-30T00:00:00.000Z", "✅", "expires on 2026-12-30 (in 34 days)"],
    ["2026-11-01T00:00:00.000Z", "❌", "expired on 2026-11-01"],
  ])("rates a token expiring %s as %s", (expiresAt, icon, text) => {
    const r = cleanReport("drift");
    r.startedAt = "2026-11-25T12:00:00.000Z";
    r.credentials = [{ name: "INFRA_GH_TOKEN", expiresAt }];
    expect(renderDriftReport(r)).toContain(`- ${icon} \`INFRA_GH_TOKEN\` ${text}.`);
  });

  it("says when the expiry is unknown", () => {
    const r = cleanReport("drift");
    r.credentials = [{ name: "INFRA_GH_TOKEN" }];
    expect(renderDriftReport(r)).toContain("- ❔ `INFRA_GH_TOKEN` expiry unknown.");
  });

  it("reports no drift when everything matches", () => {
    const md = renderDriftReport(cleanReport("drift"));
    expect(md.split("\n")[0]).toBe("## Daily drift report: ✅ no drift");
    expect(md).not.toContain("### Hand-made changes");
  });

  it("depends only on the report, not on the clock", () => {
    expect(renderDriftReport(driftReport())).toBe(renderDriftReport(driftReport()));
  });
});

describe("renderDetail", () => {
  it("dispatches by mode", () => {
    expect(renderDetail(checkReport()).startsWith(PR_COMMENT_MARKER)).toBe(true);
    expect(renderDetail(applyReport()).startsWith("## infra apply")).toBe(true);
    expect(renderDetail(driftReport()).startsWith("## Daily drift report")).toBe(true);
    expect(renderDetail(cleanReport("validate")).startsWith("# infra validate")).toBe(true);
  });
});

describe("SSH access lines (decision 18)", () => {
  const target = (droplet: string, before: { emails: string[]; usernames: string[] }, after: { emails: string[]; usernames: string[] }): PlanOp =>
    op({ kind: "infra-target", key: droplet, action: "update", before: { tags: {} }, after: { tags: {} }, reason: "the droplet's SSH access set changed", droplet, sshAccess: { before, after } });
  const ROOT_UBUNTU = ["root", "ubuntu"];

  it("leads each droplet's group with who gains and loses SSH, and calls out root removal once", () => {
    const r = checkReport();
    r.plans = [
      {
        module: "cloudflare",
        ops: [
          target("shop.example.com", { emails: ["a@example.com", "b@example.com"], usernames: ROOT_UBUNTU }, { emails: ["a@example.com", "c@example.com"], usernames: ["ubuntu"] }),
          target("db.example.com", { emails: ["a@example.com"], usernames: ROOT_UBUNTU }, { emails: ["a@example.com"], usernames: ["ubuntu"] }),
          target("new.example.com", { emails: [], usernames: [] }, { emails: ["a@example.com"], usernames: ["ubuntu"] }),
          op({ kind: "infra-app", key: "infra-sync: SSH targets", action: "delete", before: { policies: [{ connection_rules: { ssh: { usernames: ROOT_UBUNTU } } }] }, after: null, reason: "the Worker's single SSH app" }),
        ],
        unchanged: 0,
        diagnostics: [],
      },
    ];
    const md = renderPrComment(r);
    const shop = md.slice(md.indexOf("#### `shop.example.com`"));
    expect(shop.split("\n")[2]).toBe("- **SSH access:** gains c@​example.com; loses b@​example.com, as `ubuntu`");
    expect(md).toContain("- **SSH access:** the same people, as `ubuntu`");
    expect(md).toContain("- **SSH access:** gains a@​example.com, as `ubuntu`");
    expect(count(md, "Root SSH login is removed")).toBe(1);
    expect(md).toContain("**Root SSH login is removed on 2 droplet(s).** SSH through Cloudflare is only as `ubuntu` from now on; root only through the DigitalOcean web console.");
  });

  it("says when nobody is left, and has no root note when root was never allowed", () => {
    const r = checkReport();
    r.plans = [{ module: "cloudflare", ops: [target("shop.example.com", { emails: ["a@example.com"], usernames: ["ubuntu"] }, { emails: [], usernames: [] })], unchanged: 0, diagnostics: [] }];
    const md = renderPrComment(r);
    expect(md).toContain("- **SSH access:** loses a@​example.com: nobody can SSH in through Cloudflare");
    expect(md).not.toContain("Root SSH login");
  });

  it("calls out root removal when only the Worker's app is deleted", () => {
    const r = checkReport();
    r.plans = [
      {
        module: "cloudflare",
        ops: [op({ kind: "infra-app", key: "infra-sync: SSH targets", action: "delete", before: { policies: [{ connection_rules: { ssh: { usernames: ROOT_UBUNTU } } }] }, after: null, reason: "x" })],
        unchanged: 0,
        diagnostics: [],
      },
    ];
    expect(renderPrComment(r)).toContain("**Root SSH login is removed.**");
  });
});
