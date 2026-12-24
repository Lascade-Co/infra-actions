// The PR comment's OneUptime section (F1.3): invites, policies, people, observe mode, and that a
// first run at real scale (three policies per owner set) fits the comment. Fake data only.

import { describe, expect, it } from "vitest";
import type { PlanOp } from "../../src/core/plan.js";
import { PR_COMMENT_MAX, renderApplySummary, renderDriftReport, renderLogLine, renderPrComment, renderTelegram, stripHtml } from "../../src/output/index.js";
import { OBSERVE_MODE_LABEL } from "../../src/output/markdown.js";
import { checkReport, op } from "./fixtures.js";

const ou = (over: Partial<PlanOp> & Pick<PlanOp, "kind" | "key">): PlanOp => op({ provider: "oneuptime", module: "oneuptime", ...over });

const policyCreate = (setId: string, held = false): PlanOp =>
  ou({
    kind: "on-call-policy",
    key: setId,
    ...(held
      ? { action: "report" as const, heldAction: "create" as const, reason: "observe mode: nothing will be written, would create: owner set of a.example.com has no on-call policy" }
      : { reason: "owner set of a.example.com has no on-call policy" }),
    after: {
      name: `infra-sync: owners ${setId}`,
      repeat: true,
      repeatTimes: 3,
      rules: [
        { order: 1, name: "Owners", escalateAfterInMinutes: 15, users: ["dev@example.com"] },
        { order: 2, name: "Admins", escalateAfterInMinutes: 15, users: ["admin@example.com", "ops@example.com"] },
      ],
    },
  });

describe("PR comment: OneUptime section", () => {
  it("shows invites sent and not sent, policies in short form, and the people warnings there only", () => {
    const r = checkReport();
    const invite = ou({ kind: "team-member", key: "dev@example.com", after: { email: "dev@example.com" }, reason: "owns shop" });
    const failed = ou({ kind: "team-member", key: "new@example.com", after: { email: "new@example.com" }, reason: "owns tools" });
    r.plans.find((p) => p.module === "oneuptime")!.ops.unshift(invite, failed, policyCreate("0123456789ab"));
    r.plans.find((p) => p.module === "oneuptime")!.diagnostics.push(
      { level: "warning", code: "oneuptime-invite-pending", message: "ops@example.com has not accepted the invitation" },
      { level: "info", code: "oneuptime-member-unneeded", message: "old@example.com owns nothing" },
    );
    r.oneuptime = { mode: "apply", invites: { module: "oneuptime", applied: [invite], failed: [{ op: failed, error: "HTTP 500" }], skipped: [] } };
    const md = renderPrComment(r);
    const section = md.slice(md.indexOf("### OneUptime\n"));
    expect(section).toContain("- **Invited by this check (1):** `dev@example.com`.");
    expect(section).toContain("- `new@example.com`: **failed**: HTTP 500");
    expect(section).toContain("- **Invited, not accepted yet (1):**");
    expect(section).toContain("- **create** on-call-policy `0123456789ab`: owner set of a.example.com has no on-call policy<br>`→ 1. Owners: dev@example.com; 2. Admins: admin@example.com, ops@example.com; next level or repeat after 15 min, 3 repeats`");
    expect(section).not.toContain("#### Monitors");
    expect(section).toContain("#### People (1)");
    expect(section).toContain("<details><summary>People notes (1)</summary>");
    // People diagnostics appear in the section only; invites aren't changes the apply makes.
    expect(md.slice(0, md.indexOf("### OneUptime\n"))).not.toContain("has not accepted");
    expect(md).toContain("Merging this applies the 8 change(s) below");
    expect(md).not.toContain(OBSERVE_MODE_LABEL);
    expect(renderLogLine(r)).toContain("| invites sent 1 failed 1 not sent 0");
  });

  it("observe mode: labelled heading, would-be invites, items read 'would create', and the apply, drift and Telegram say so", () => {
    const r = checkReport();
    const plan = r.plans.find((p) => p.module === "oneuptime")!;
    plan.ops.unshift(
      ou({ kind: "team-member", key: "dev@example.com", action: "report", heldAction: "create", reason: "observe mode: nothing will be written, would create: owns shop" }),
      policyCreate("0123456789ab", true),
    );
    r.oneuptime = { mode: "observe" };
    const md = renderPrComment(r);
    expect(md).toContain(`### OneUptime (${OBSERVE_MODE_LABEL})`);
    expect(md).toContain("- **Would be invited (1):** `dev@example.com`. Nobody is invited in observe mode.");
    expect(md).toContain("- **would create** on-call-policy `0123456789ab`: owner set of a.example.com has no on-call policy");
    expect(md).toContain("OneUptime is in observe mode: nothing will be written: 2 of those are what it would do");
    for (const text of [renderApplySummary({ ...r, mode: "apply" }), renderDriftReport({ ...r, mode: "drift" })]) {
      expect(text).toContain(`**OneUptime: ${OBSERVE_MODE_LABEL}.** 2 planned change(s)`);
    }
    expect(stripHtml(renderTelegram({ ...r, mode: "apply" }).join("\n"))).toContain("OneUptime observe mode: 2 changes not written");
    expect(renderLogLine(r)).toContain("| oneuptime observe");
  });

  it("a first run at real scale fits: 90 policies (30 owner sets), frozen and no-file droplets and a big firewall report", () => {
    const r = checkReport();
    const plan = r.plans.find((p) => p.module === "oneuptime")!;
    const sets = Array.from({ length: 30 }, (_, i) => i.toString(16).padStart(12, "0"));
    for (const set of sets) plan.ops.push(policyCreate(set), policyCreate(`${set}:major`), policyCreate(`${set}:minor`));
    const fw = r.plans.find((p) => p.module === "firewall")!;
    for (let i = 0; i < 400; i++) {
      fw.ops.push(op({ provider: "digitalocean", module: "firewall", kind: "firewall-rule", key: `fw-${i} inbound tcp/22 0.0.0.0/0`, action: "report", after: { from: "anywhere" }, reason: "broad rule", droplet: `site-${i % 45}.example.com` }));
    }
    for (let i = 0; i < 20; i++) r.unmanaged.push({ id: 1000 + i, name: `loose-${i}.example.com`, region: "nyc1" });
    const md = renderPrComment(r);
    expect(md.length).toBeLessThanOrEqual(PR_COMMENT_MAX);
    // Nothing of OneUptime is cut; the firewall detail is what gives way.
    for (const set of sets) for (const key of [set, `${set}:major`, `${set}:minor`]) expect(md).toContain(`on-call-policy \`${key}\``);
    expect(md).toContain("#### On-call policies (91)");
    expect(md).toContain("<details><summary>Frozen droplets and Workers: changes shown, never applied (1)</summary>");
    expect(md).toContain("`loose-19.example.com`");
  });
});
