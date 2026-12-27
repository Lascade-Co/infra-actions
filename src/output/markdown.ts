// Markdown renderers: the PR comment (check), the apply summary and the daily drift report.
// They go to the detail file (--out), which the workflow posts on the private infra repo.

import type { Diagnostic } from "../core/diagnostics.js";
import { countOps, isChange, type PlanOp } from "../core/plan.js";
import { installerReview, onlyDeferredErrors, PR_COMMENT_MAX, reportCounts, reportPassed, type RunReport } from "../core/report.js";
import { fitPlan, PLAN_DATA_MAX } from "./plan-data.js";
import { count, headline, type PlanCard, type PlanView, type Remark } from "./plan-view.js";
import { planView } from "./view.js";
import { monitoringDriftLines, monitoringDriftNeedsAttention } from "../monitoring/drift.js";
import type { MonitoringDelta } from "../monitoring/preview.js";
import { INSTALLER_TOKEN } from "../monitoring/resolve.js";
import {
  allDiagnostics,
  allOps,
  applyStopped,
  brokenStages,
  byDroplet,
  changeText,
  credentialChecks,
  EXPIRY_WARN_DAYS,
  groupBy,
  isFirewallReport,
  isFrozenReport,
  isInvite,
  isObserveHeld,
  isOtherReport,
  monitoringSummary,
  shownSkip,
  PROVIDER_LABEL,
  PROVIDER_ORDER,
  WARNING_GROUPS,
  reportTime,
  WORKER_GROUP,
  opName,
} from "./common.js";

/** First line of every PR comment; the workflow finds and updates its own comment by it. */
export const PR_COMMENT_MARKER = "<!-- infra-actions:plan -->";
/** GitHub rejects comments over 65,536 characters; keep a margin. */
export { PR_COMMENT_MAX };
/** Longest error or warning text shown (each). */
const MESSAGE_MAX = 1_000;
/** A change longer than this goes in a collapsed block. */
const INLINE_CHANGE_MAX = 160;

// ---------- escaping ----------

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Plain text in markdown: no HTML (it could close our <details>), no @mentions. */
export const mdText = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/@/g, "@​");

/** An inline code span. Backticks inside become quotes. */
export const code = (s: string): string => `\`${s.replace(/`/g, "'").replace(/\n/g, " ")}\``;

// ---------- size budget ----------

/**
 * Reserve `always` parts before fitting optional sections. An over-limit PR is rebuilt
 * in compact mode. Sections are added whole items at a time; items that don't fit are counted and
 * a note says how many were left out. A section is always closed, so no <details> stays open.
 */
class Doc {
  private readonly parts: Array<string | { open: string; items: string[]; close: string }> = [];
  private mandatory = 0;
  private static readonly NOTE_RESERVE = 300;

  constructor(private readonly limit = Number.POSITIVE_INFINITY) {}

  always(...lines: string[]) {
    for (const l of lines) {
      this.parts.push(l);
      this.mandatory += l.length + 1;
    }
  }

  section(open: string, items: string[], close = "") {
    if (items.length) this.parts.push({ open, items, close });
  }

  get overLimit(): boolean {
    return this.mandatory + Doc.NOTE_RESERVE > this.limit;
  }

  text(): string {
    // A fleet-wide change can fill the whole comment. Reserve even the mandatory
    // warnings, counters and mode notices that come *after* the SSH preview.
    let remaining = this.limit - this.mandatory - Doc.NOTE_RESERVE;
    let omitted = 0;
    const out: string[] = [];
    for (const part of this.parts) {
      if (typeof part === "string") {
        out.push(part);
        continue;
      }
      const { open, items, close } = part;
      const framing = (open ? open.length + 1 : 0) + (close ? close.length + 1 : 0);
      if (framing + items[0]!.length + 1 > remaining) {
        omitted += items.length;
        continue;
      }
      remaining -= framing;
      if (open) out.push(open);
      let shown = 0;
      for (const item of items) {
        if (item.length + 1 > remaining) break;
        out.push(item);
        remaining -= item.length + 1;
        shown++;
      }
      omitted += items.length - shown;
      if (close) out.push(close);
    }
    if (omitted) out.push("", `> **Detail truncated:** ${omitted} more item(s) not shown (comment size limit).`);
    return out.join("\n") + "\n";
  }
}

// ---------- pieces ----------

const diagLine = (d: Diagnostic): string => {
  const where = d.file ? `${d.file}${d.line ? `:${d.line}` : ""}` : "";
  const loc = [where ? code(where) : "", d.path ? code(d.path) : ""].filter(Boolean).join(" ");
  return `- ${loc ? `${loc}: ` : ""}${mdText(clip(d.message, MESSAGE_MAX))}`;
};

/** One op as a list item; a long change goes in a collapsed block under it. */
export function opItem(op: PlanOp, opts: { action?: boolean; provider?: boolean; change?: string } = {}): string {
  const head = [
    opts.action === false ? "" : op.heldAction ? `**would ${op.heldAction}**` : `**${op.action}**`,
    opts.provider ? PROVIDER_LABEL[op.provider] : "",
    op.kind,
    code(opName(op)),
  ]
    .filter(Boolean)
    .join(" ");
  const change = opts.change ?? changeText(op);
  // A held op's reason starts "<why held>, would <action>: "; the head already says "would <action>".
  const marker = op.heldAction && opts.action !== false ? `, would ${op.heldAction}: ` : "";
  const reason = marker && op.reason.includes(marker) ? op.reason.slice(op.reason.indexOf(marker) + marker.length) : op.reason;
  const line = `- ${head}: ${mdText(reason)}`;
  if (!change) return line;
  if (change.length <= INLINE_CHANGE_MAX) return `${line}<br>${code(change)}`;
  return [
    line,
    "  <details><summary>before → after</summary>",
    "",
    "  ```",
    `  ${change.replace(/```/g, "'''").replace(/\n/g, "\n  ")}`,
    "  ```",
    "",
    "  </details>",
  ].join("\n");
}

const countsTable = (ops: PlanOp[], unchanged: number, monitoring: boolean): string[] => {
  const rows = PROVIDER_ORDER.flatMap((p) => {
    const c = countOps(ops.filter((op) => op.provider === p));
    return c.create + c.update + c.delete + c.report ? [`| ${PROVIDER_LABEL[p]} | ${c.create} | ${c.update} | ${c.delete} | ${c.report} |`] : [];
  });
  if (!rows.length) return [`${monitoring ? "No provider operations planned." : "No changes."} ${unchanged} object(s) already match the droplet files.`];
  const t = countOps(ops);
  return [
    "| | create | update | delete | report only |",
    "|---|---:|---:|---:|---:|",
    ...rows,
    `| **total** | **${t.create}** | **${t.update}** | **${t.delete}** | **${t.report}** |`,
    "",
    `${unchanged} other object(s) already match the droplet files.`,
  ];
};

const stageLines = (r: RunReport, which: "broken" | "all-not-ok"): string[] =>
  (which === "broken" ? brokenStages(r) : r.stages.filter((s) => s.status !== "ok")).map(
    (s) => `- ${s.stage}: **${s.status}**${s.error ? `: ${mdText(clip(s.error, MESSAGE_MAX))}` : ""}`,
  );

/** Errors (never cut): error diagnostics and stages that failed or aren't implemented. */
function errorsSection(doc: Doc, r: RunReport, extra: string[] = []) {
  const errors = allDiagnostics(r).filter((d) => d.level === "error");
  const stages = stageLines(r, "broken");
  const n = errors.length + stages.length + extra.length;
  if (!n) return;
  doc.always("", `### ❌ Errors (${n})`, "");
  for (const item of extra) doc.always(item);
  for (const d of errors) doc.always(diagLine(d));
  if (stages.length) {
    if (errors.length || extra.length) doc.always("");
    doc.always("Stages that did not run:", "");
    for (const line of stages) doc.always(line);
  }
}

function warningsSections(doc: Doc, r: RunReport) {
  const ds = allDiagnostics(r);
  const warnings = ds.filter((d) => d.level === "warning");
  const infos = ds.filter((d) => d.level === "info");
  const grouped = new Set(WARNING_GROUPS.flatMap((g) => g.codes));
  const groups = WARNING_GROUPS.map((g) => ({ ...g, items: warnings.filter((d) => g.codes.includes(d.code)) })).filter((g) => g.items.length);
  const rest = warnings.filter((d) => !grouped.has(d.code));
  if (groups.length) {
    doc.always("", `### ⚠️ Warnings (${warnings.length})`);
    for (const g of groups) {
      doc.always("", `#### ${g.title} (${g.items.length})`, "", mdText(g.intro), "");
      for (const d of g.items) doc.always(diagLine(d));
    }
    doc.section(`\n#### Other warnings (${rest.length})\n`, rest.map(diagLine));
  } else {
    doc.section(`\n### ⚠️ Warnings (${warnings.length})\n`, warnings.map(diagLine));
  }
  doc.section(`\n<details><summary>Notes (${infos.length})</summary>\n`, infos.map(diagLine), "\n</details>");
}

// ---------- Monitoring (offline intent, not applied SSH operations) ----------

function monitoringLine(d: MonitoringDelta): string {
  const unknown = d.kind === "unknown", name = code(d.label ?? d.node);
  if (unknown && !d.service) return `- ${name} (base unknown): no monitoring in head; previous service and installer access unknown.`;
  const change = (before?: string, after?: string, showBoth = false) =>
    unknown || (before === after && !showBoth) ? after ?? "none" : `${before ?? "none"} → ${after ?? "none"}`;
  const parts: string[] = [];
  if (d.service !== d.node || (d.oldService && d.oldService !== d.service)) parts.push(`service ${code(change(d.oldService, d.service))}`);
  if (d.oldEnv !== d.newEnv) parts.push(`env ${code(change(d.oldEnv, d.newEnv))}`);
  parts.push(`mode ${code(change(d.oldMode, d.newMode))}`);
  if (d.oldOwnerSetId !== d.newOwnerSetId) parts.push(`owner set ${code(change(d.oldOwnerSetId, d.newOwnerSetId))}`);
  if (d.oldPin || d.newPin) parts.push(`agent ${code(change(d.oldPin, d.newPin, d.kind === "exempt"))}`);
  if (d.overridden) parts.push(`droplet pin override${d.kind === "exempt" ? " (exempt from fleet change)" : ""}`);
  else if (d.changedPaths.includes("agent.override") && d.newPin) parts.push("override removed; follows fleet pin");
  if (d.frozen) parts.push("**frozen: held**");
  else if (d.changedPaths.includes("frozen")) parts.push("no longer frozen");
  if (d.pending) parts.push("app tracing pending");
  for (const path of d.changedPaths) {
    const value = d.settings[path];
    if (value) parts.push(code(`${path}: ${value.before ?? "none"} → ${value.after ?? "none"}`));
    else if (path === "hosts" || path === "workloads") parts.push(`${path} changed`);
  }
  return `- ${name} (${unknown ? "base unknown" : d.kind}): ${parts.join("; ")}`;
}

function installerLabel(d: MonitoringDelta): string {
  const intent = d.installer === "add" ? `add ${INSTALLER_TOKEN} (needed by monitoring)`
    : d.installer === "remove" ? `remove ${INSTALLER_TOKEN} (only after agent cleanup)`
    : d.installer === "replace" ? `replace ${INSTALLER_TOKEN} (installer identity changed${d.retainPrevious ? "; retain previous independent SSH grant" : ""})`
    : `keep ${INSTALLER_TOKEN} (independent SSH grant or monitoring still requires it)`;
  return `SSH: ${intent}${d.frozen ? "; **frozen: held**" : ""}`;
}

function monitoringSection(doc: Doc, r: RunReport, compact = false, folded = false) {
  const summary = monitoringSummary(r);
  if (!summary || !r.monitoring) return;
  doc.always("", folded ? foldOpen(summary) : `### ${summary}\n`, "Configuration preview and installer SSH intent only. These are not grants, installation results or measured drift.");
  if (r.monitoring.some((d) => d.pending)) doc.always("", "App tracing pending: owners must enable instrumentation in a separately reviewed application deployment.");
  // Every changed principal has a reserved place (or the check fails). Retention
  // and settings are detail; neither can displace a later addition or revocation.
  const { listed } = installerReview(r);
  if (listed.length) doc.always("", "#### Installer access", "");
  for (const [label, rows] of groupBy(listed, installerLabel)) {
    doc.always(`- ${rows.map((d) => code(d.node)).join(", ")}: ${label}`);
  }
  if (compact) return;
  const retained = r.monitoring.filter((d) => d.installer === "retain");
  doc.section("\n#### Retained access\n", retained.map((d) => `- ${code(d.node)}: ${installerLabel(d)}`));
  doc.section("\n#### Effective monitoring by node\n", r.monitoring.map(monitoringLine));
}

// ---------- SSH access (decision 18) ----------

const ROOT = "root";

/**
 * One droplet's "SSH access" line: who gains and who loses SSH to it, from its infra-target op
 * (`sshAccess`, set by the cloudflare module when the change alters who may SSH). Undefined when
 * nothing changes for people.
 */
export function sshAccessLine(ops: readonly PlanOp[]): string | undefined {
  const a = ops.find((op) => op.kind === "infra-target" && op.sshAccess)?.sshAccess;
  if (!a) return undefined;
  const gains = a.after.emails.filter((e) => !a.before.emails.includes(e));
  const loses = a.before.emails.filter((e) => !a.after.emails.includes(e));
  const parts = [gains.length ? `gains ${gains.join(", ")}` : "", loses.length ? `loses ${loses.join(", ")}` : ""].filter(Boolean);
  if (!parts.length) parts.push("the same people");
  const as = a.after.emails.length ? `, as ${a.after.usernames.map(code).join(", ")}` : ": nobody can SSH in through Cloudflare";
  return `- **SSH access:** ${mdText(parts.join("; "))}${as}`;
}

/** Droplets whose root SSH login this run removes (from their infra-target ops). */
export function rootRemovedOn(ops: readonly PlanOp[]): string[] {
  const names = ops.flatMap((op) =>
    op.kind === "infra-target" && op.droplet && op.sshAccess?.before.usernames.includes(ROOT) && !op.sshAccess.after.usernames.includes(ROOT) ? [op.droplet] : [],
  );
  return [...new Set(names)].sort();
}

/** An infrastructure app this run deletes that let people in as root (the Worker's single app). */
const deletesRootApp = (ops: readonly PlanOp[]): boolean =>
  ops.some((op) => {
    if (op.kind !== "infra-app" || op.action !== "delete") return false;
    const ps = (op.before as { policies?: Array<{ connection_rules?: { ssh?: { usernames?: string[] } } }> } | null)?.policies ?? [];
    return ps.some((p) => p.connection_rules?.ssh?.usernames?.includes(ROOT));
  });

/** Root removal, called out once (not on every droplet). */
function rootRemovedNote(ops: readonly PlanOp[]): string | undefined {
  const on = rootRemovedOn(ops);
  if (!on.length && !deletesRootApp(ops)) return undefined;
  const where = on.length ? ` on ${on.length} droplet(s)` : "";
  return `> **Root SSH login is removed${where}.** SSH through Cloudflare is only as ${code("ubuntu")} from now on; root only through the DigitalOcean web console.`;
}

/** Ops grouped by droplet, then by Worker, the shared ones last. Each droplet's SSH access change leads its group. */
function opsByDroplet(doc: Doc, title: string, ops: PlanOp[], opts: { action?: boolean; provider?: boolean; intro?: string; root?: false } = {}) {
  if (!ops.length) return;
  doc.always("", `### ${title} (${ops.length})`);
  if (opts.intro) doc.always("", opts.intro);
  const root = opts.root === false ? undefined : rootRemovedNote(ops);
  if (root) doc.always("", root);
  for (const [droplet, group] of byDroplet(ops)) {
    const name = droplet.startsWith(WORKER_GROUP) ? mdText(droplet) : droplet && code(droplet);
    const heading = name ? `#### ${name} (${group.length})` : `#### Shared, not tied to one droplet (${group.length})`;
    const access = droplet ? sshAccessLine(group) : undefined;
    doc.section(`\n${heading}\n`, [...(access ? [access] : []), ...group.map((op) => opItem(op, opts))]);
  }
}

/** A tunnel route the apply deletes (decision 37: every route in a managed tunnel is the tool's). */
export const isTunnelRouteDelete = (op: PlanOp): boolean => op.provider === "cloudflare" && op.kind === "tunnel-ingress" && op.action === "delete";

/**
 * The tunnel routes this merge deletes, under their own heading, before the other changes (so only
 * a comment already at its size limit cuts any): the managed tunnels are authoritative, so a route
 * no droplet file wants (a hand-made one included) is deleted, and the reviewer should see each one.
 */
function tunnelRouteDeletes(doc: Doc, ops: PlanOp[]) {
  if (!ops.length) return;
  doc.always(
    "",
    `### 🗑️ Tunnel routes to delete (${ops.length})`,
    "",
    "Every route in the tunnels listed in `account.yaml` belongs to the tool, so a route no droplet file wants is deleted. Check that each one is meant to go.",
    "",
  );
  doc.section(
    "",
    ops.map((op) => opItem(op.droplet ? { ...op, reason: `${op.reason} (droplet file ${op.droplet})` } : op, { action: false })),
  );
}

function collapsed(doc: Doc, summary: string, items: string[], intro?: string) {
  doc.section(`\n<details><summary>${summary} (${items.length})</summary>\n${intro ? `\n${intro}\n` : ""}`, items, "\n</details>");
}

/** "3 to allow, 1 to narrow, 2 to remove" for a droplet's firewall report ops. */
function firewallCounts(ops: PlanOp[]): string {
  const allow = ops.filter((op) => op.before === null).length;
  const remove = ops.filter((op) => op.before !== null && op.after === null).length;
  const narrow = ops.length - allow - remove;
  return [allow ? `${allow} to allow` : "", narrow ? `${narrow} to narrow` : "", remove ? `${remove} to remove` : ""].filter(Boolean).join(", ");
}

/**
 * The firewall report is large (broad firewalls attached by tag show up on every droplet), so it is
 * one collapsed block, and inside it one collapsed block per droplet with its counts in the summary.
 */
function firewallSection(doc: Doc, ops: PlanOp[]) {
  const fw = ops.filter(isFirewallReport);
  if (!fw.length) return;
  const groups = byDroplet(fw);
  doc.always(
    "",
    `<details><summary>Legacy firewall rules: report only (${fw.length} on ${groups.length} droplet(s))</summary>`,
    "",
    "What the `allow:` and `swarm:` sections imply for the DigitalOcean firewalls, per droplet. Nothing here is applied.",
  );
  for (const [droplet, group] of groups) {
    const name = droplet ? code(droplet) : "Not tied to one droplet";
    doc.section(`\n<details><summary>${name}: ${firewallCounts(group)}</summary>\n`, group.map((op) => opItem(op, { action: false })), "\n</details>");
  }
  doc.always("", "</details>");
}

/** The small report-only sections. The firewall report is rendered last (firewallSection). */
function reportOnlySections(doc: Doc, ops: PlanOp[]) {
  collapsed(
    doc,
    "Frozen droplets and Workers: changes shown, never applied",
    ops.filter(isFrozenReport).map((op) => opItem(op, { action: false })),
  );
  collapsed(doc, "Other report-only items, never applied", ops.filter(isOtherReport).map((op) => opItem(op, { action: false })));
}

function unmanagedSection(doc: Doc, r: RunReport, intro: string) {
  collapsed(
    doc,
    "Droplets with no file, left alone",
    r.unmanaged.map((d) => `- ${code(d.name)} (${mdText(d.region)}, id ${d.id})`),
    intro,
  );
}

// ---------- OneUptime (F1) ----------

/** The label of a run with oneuptime.mode observe; tests look for it. */
export const OBSERVE_MODE_LABEL = "observe mode: nothing will be written";

const emails = (ops: readonly PlanOp[]): string => ops.map((op) => code(op.key)).join(", ");

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/**
 * A OneUptime create in one short line instead of the whole object (a first run creates three
 * policies per owner set, and the full views would not fit in a comment).
 * Updates keep the usual field-by-field change.
 */
function oneUptimeChange(op: PlanOp): string | undefined {
  const created = op.action === "create" || op.heldAction === "create";
  const a = op.after as Record<string, unknown> | null;
  if (!created || !a || typeof a !== "object") return undefined;
  const list = (xs: string[]) => (xs.length ? xs.join(", ") : "nobody yet");
  if (op.kind === "on-call-policy" && Array.isArray(a["rules"])) {
    const levels = a["rules"] as Array<Record<string, unknown>>;
    const rules = levels.map((r) => `${String(r["order"])}. ${String(r["name"])}: ${list(strs(r["users"]))}`).join("; ");
    const delay = String(levels[0]?.["escalateAfterInMinutes"] ?? "?");
    if (a["repeat"] === false && a["repeatTimes"] === 0) {
      return `→ ${rules}; ${levels.length === 1 ? "no escalation or repeats" : `next level after ${delay} min, no repeats`}`;
    }
    return `→ ${rules}; next level or repeat after ${delay} min, ${String(a["repeatTimes"] ?? "?")} repeats`;
  }
  return undefined;
}

const ouItem = (op: PlanOp): string => {
  const change = oneUptimeChange(op);
  return opItem(op, change === undefined ? {} : { change });
};

/**
 * The PR comment's OneUptime section: invites (sent by this check, not sent, would be sent),
 * and on-call policies. All OneUptime ops
 * appear here and nowhere else in the exact changes; warnings about people are with the other warnings.
 */
function oneUptimeSection(doc: Doc, r: RunReport) {
  const info = r.oneuptime;
  const ops = allOps(r).filter((op) => op.provider === "oneuptime");
  const pending = allDiagnostics(r).filter((d) => d.code === "oneuptime-invite-pending");
  if (!info && !ops.length) return;
  const observe = info?.mode === "observe";
  doc.always("", foldOpen(`<b>OneUptime</b>${observe ? ` (${OBSERVE_MODE_LABEL})` : ""}`));
  if (observe) {
    doc.always(
      "",
      `> **${OBSERVE_MODE_LABEL[0]!.toUpperCase()}${OBSERVE_MODE_LABEL.slice(1)}.** \`account.yaml\` has \`oneuptime.mode: observe\`: this check and the apply after the merge read OneUptime and show below what they would do, but write nothing there and invite nobody. Switch to \`mode: apply\` to let them.`,
    );
  }

  // Invites.
  const invites = ops.filter(isInvite);
  const sent = info?.invites?.applied ?? [];
  const notSent = [
    ...(info?.invites?.failed ?? []).map((f) => `- ${code(f.op.key)}: **failed**: ${mdText(clip(f.error, MESSAGE_MAX))}`),
    ...(info?.invites?.skipped ?? []).map((x) => `- ${code(x.op.key)}: ${mdText(x.reason)}`),
  ];
  const tried = new Set([...sent, ...(info?.invites?.failed ?? []).map((f) => f.op), ...(info?.invites?.skipped ?? []).map((x) => x.op)].map((op) => op.key));
  const waiting = invites.filter((op) => !tried.has(op.key));
  const inviteLines = [
    ...(sent.length ? [`- **Invited by this check (${sent.length}):** ${emails(sent)}. The apply after the merge puts them on their on-call policies; they are paged once they accept.`] : []),
    ...(waiting.length
      ? [
          observe
            ? `- **Would be invited (${waiting.length}):** ${emails(waiting)}. Nobody is invited in observe mode.`
            : `- **To invite (${waiting.length}):** ${emails(waiting)}. Only a passing check in \`mode: apply\` sends invites; the apply never does.`,
        ]
      : []),
    ...(pending.length ? [`- **Invited, not accepted yet (${pending.length}):** they aren't paged until they accept (see the warnings).`] : []),
  ];
  if (inviteLines.length || notSent.length) {
    doc.always("", `#### Invites to the OneUptime project`, "", ...inviteLines);
    doc.section(`\nNot sent (${notSent.length}):\n`, notSent);
  }

  // On-call policies (changes first, then report-only items).
  const order = (a: PlanOp, b: PlanOp) => Number(a.action === "report" && !a.heldAction) - Number(b.action === "report" && !b.heldAction);
  const policies = ops.filter((op) => op.kind === "on-call-policy").sort(order);
  if (policies.length) doc.section(`\n#### On-call policies (${policies.length})\n`, policies.map(ouItem));
  if (!ops.length && info) {
    // "oneuptime-not-checked" is engine.ts's ONEUPTIME_NOT_CHECKED (a literal here, so output doesn't import the engine).
    const notChecked = allDiagnostics(r).some((d) => d.code === "oneuptime-not-checked");
    const failed = brokenStages(r).some((s) => s.stage.endsWith("oneuptime"));
    doc.always(
      "",
      notChecked
        ? "OneUptime wasn't checked in this run (see the warning above), so no OneUptime plan is shown."
        : failed
          ? "No OneUptime plan: reading OneUptime failed (see the errors above)."
          : "No OneUptime changes: the invites and on-call policies already match the droplet files.",
    );
  }
  doc.always("", "</details>");
}

/** One line for the apply summary and the drift report: observe mode and invites left to send. */
function oneUptimeNote(doc: Doc, r: RunReport) {
  const ops = allOps(r);
  const held = ops.filter(isObserveHeld).length;
  const invites = ops.filter((op) => isInvite(op) && op.action === "create").length;
  const lines = [
    ...(r.oneuptime?.mode === "observe" ? [`- **OneUptime: ${OBSERVE_MODE_LABEL}.** ${held} planned change(s) are listed as report-only and were not written.`] : []),
    ...(invites ? [`- **OneUptime invites:** ${invites} owner(s) still to invite. The next pull request check sends the invites; the apply never does.`] : []),
  ];
  if (lines.length) doc.always("", ...lines);
}

const commitNote = (r: RunReport): string => (r.infraCommit ? ` (infra commit ${code(r.infraCommit.slice(0, 12))})` : "");

// ---------- check: the PR comment ----------

export interface PrCommentOptions {
  /** The pull request's number: with report.infraUi, the comment links to its plan page. */
  pr?: number;
  /** Masks secret values. The plan travels compressed in the comment, where a later pass over the text can't see them. */
  redact?: (text: string) => string;
}

const DOT: Record<PlanCard["tone"], string> = { gone: "🔴", access: "🟠", new: "🟢", change: "🔵" };
/** Text in a table cell: one line, and no bar that would end the cell. */
const cell = (s: string): string => mdText(clip(s, 300)).replace(/\s+/g, " ").replace(/[|*]/g, "\\$&");

/** Every text in the plan, masked. Not the JSON as one text: a mask there could break it. */
const mapText = <T>(v: T, f: (s: string) => string): T =>
  (typeof v === "string" ? f(v) : Array.isArray(v) ? v.map((x) => mapText(x, f)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapText(x, f)])) : v) as T;

/** What the check found, in a sentence or two under the headline. */
function prVerdict(r: RunReport, p: PlanView): string {
  switch (p.state) {
    case "incomplete":
      return "❌ **Checks failed. Don't merge:** the installer SSH preview is incomplete. Split this pull request before merging; the review limit is enforced by check only.";
    case "contained":
      // Deferred errors are contained to their nodes: the apply still writes everything else, then ends failed.
      return p.changes
        ? `❌ **Checks failed:** the errors below are contained to the nodes they name. Merging still applies the ${p.changes} change(s) below; those nodes stay held and the apply ends failed until a person resolves them.`
        : "❌ **Checks failed:** the errors below are contained to the nodes they name. This PR changes nothing; those nodes stay held and every run ends failed until a person resolves them.";
    case "blocked":
      return "❌ **Checks failed.** GitHub won't stop the merge. The apply after it repeats these checks and writes nothing while one fails, with one gap: a removed droplet file whose droplet still exists is caught only on the merge that removes the file.";
    case "ok":
      return p.cards.length || p.unsure ? "✅ **Checks passed.**" : "✅ **Checks passed.** The live accounts already match the files.";
  }
}

const foldOpen = (summary: string): string => `<details><summary>${summary}</summary>\n`;

/** All warnings in one fold: the ones about this pull request first, then the ones people act on, never cut. */
function warningsFold(doc: Doc, r: RunReport, p: PlanView) {
  const n = reportCounts(r).warnings;
  if (!n) return;
  doc.always("", foldOpen(`⚠️ <b>${count(n, "warning")}</b>, ${p.about || "none"} about ${p.cards.length ? "what this changes" : "this pull request"}`));
  const line = (x: Remark) => `- ${x.where ? `${code(x.where)}: ` : ""}${mdText(clip(x.text, MESSAGE_MAX))}`;
  for (const [i, g] of p.warnings.entries()) {
    const known = WARNING_GROUPS.find((x) => x.title === g.title), heading = `\n#### ${g.title} (${g.items.length})\n`;
    if (known) doc.always(heading, mdText(known.intro), "", ...g.items.map(line));
    else if (p.about && i === 0) doc.always(heading, ...g.items.map(line));
    else doc.section(heading, g.items.map(line));
  }
  doc.always("", "</details>");
}

/**
 * The PR comment for `check`: what happens when this is merged. The outcomes are a short table, errors are open above
 * it, and everything else (warnings, the exact changes, what is shown and never applied) is folded under it. The plan
 * page draws the same plan: it reads it from the hidden last line.
 */
export function renderPrComment(r: RunReport, opts: PrCommentOptions = {}): string {
  const plan = planView(r);
  const page = opts.pr && r.infraUi ? `${r.infraUi}#plan/${opts.pr}` : undefined;
  if (page) {
    const data = fitPlan(mapText(plan, opts.redact ?? ((x) => x)), PLAN_DATA_MAX);
    // The text people read here comes first: with no room for both, the comment stands alone, as it does with no page.
    const text = data && prCommentText(r, plan, PR_COMMENT_MAX - data.length - 1, page);
    if (text) return `${text}${data}\n`;
  }
  return prCommentText(r, plan, PR_COMMENT_MAX) ?? compactPrComment(r, plan);
}

/** undefined: what may never be cut is over the limit already. */
function prCommentText(r: RunReport, plan: PlanView, limit: number, page?: string): string | undefined {
  const c = reportCounts(r), ops = allOps(r), monitoring = !!r.monitoring?.length;
  const changes = ops.filter((op) => isChange(op) && !isInvite(op));
  const doc = new Doc(limit);
  doc.always(PR_COMMENT_MARKER, `## ${headline(plan)}`, "", prVerdict(r, plan));
  errorsSection(doc, r);
  if (page) doc.always("", `[**See each change drawn →**](${page})`);
  if (plan.cards.length) {
    if (plan.state !== "ok") doc.always("", `### ${plan.state === "blocked" ? "Once fixed, merging this changes" : "What merging changes"}`);
    doc.section("\n| What changes | Today | After merging |\n|---|---|---|", plan.cards.map((x) => `| ${DOT[x.tone]} ${cell(x.title)} | ${cell(x.before)} | ${cell(x.after)} |`));
  }
  const root = rootRemovedNote(changes);
  if (root) doc.always("", root);
  if (plan.alsoKnow.length) doc.always("", ...plan.alsoKnow.map((x) => `- ${mdText(x)}`));

  warningsFold(doc, r, plan);
  if (monitoring) {
    monitoringSection(doc, r, false, true);
    doc.always("", "</details>");
  }
  const notOneUptime = (op: PlanOp) => op.provider !== "oneuptime";
  if (changes.length) {
    doc.always("", foldOpen(`<b>${count(changes.length, "exact change")}</b> in the live accounts`), ...countsTable(ops.filter((op) => !isInvite(op)), plan.unchanged, monitoring));
    tunnelRouteDeletes(doc, changes.filter(isTunnelRouteDelete));
    opsByDroplet(doc, "Changes the apply will make", changes.filter((op) => notOneUptime(op) && !isTunnelRouteDelete(op)), { provider: true, root: false });
    doc.always("", "</details>");
  }
  reportOnlySections(doc, ops.filter(notOneUptime));
  oneUptimeSection(doc, r);
  unmanagedSection(doc, r, "Droplets in DigitalOcean that have no droplet file. The tool never touches them; add a file to manage one.");
  const infos = allDiagnostics(r).filter((d) => d.level === "info");
  collapsed(doc, "Notes", infos.map(diagLine));
  // Firewall detail gives way first.
  firewallSection(doc, ops);
  doc.always("", `<sub>Planned against the live accounts when this check ran${commitNote(r)}, from ${count(c.dropletFiles, "droplet file")}. Merge one pull request at a time: after a merge, update the next one's base so its plan is made again.</sub>`);
  return doc.overLimit ? undefined : doc.text();
}

/**
 * Even mandatory diagnostic text may exceed GitHub's limit. Then: a bounded header, the reserved installer list and
 * only as many whole errors and warnings as fit. Never slice through HTML, or drop the check's verdict.
 */
function compactPrComment(r: RunReport, plan: PlanView): string {
  const c = reportCounts(r), diagnostics = allDiagnostics(r);
  const doc = new Doc(PR_COMMENT_MAX);
  doc.always(PR_COMMENT_MARKER, `## ${headline(plan)}`, "", plan.state === "ok" ? "✅ **Checks passed.**" : "❌ **Checks failed. Don't merge this yet.**", "",
    ...countsTable(allOps(r).filter((op) => !isInvite(op)), plan.unchanged, !!r.monitoring?.length), "",
    `Droplet files: ${c.dropletFiles} · Errors: ${c.errors} · Warnings: ${c.warnings} · Droplets with no file: ${c.unmanaged}`);
  if (r.oneuptime?.mode === "observe") doc.always(`OneUptime ${OBSERVE_MODE_LABEL}.`);
  doc.always("", "> **Detail truncated:** Plan details omitted because the comment is too large. Split the pull request for a full preview.");
  monitoringSection(doc, r, true);
  doc.section(`\n### Errors (${c.errors})\n`, [...diagnostics.filter((d) => d.level === "error").map(diagLine), ...stageLines(r, "broken")]);
  doc.section(`\n### Warnings (${c.warnings})\n`, diagnostics.filter((d) => d.level === "warning").map(diagLine));
  return doc.text();
}

// ---------- apply ----------

/** The detail file after `apply`: what was done, what failed, what was skipped (frozen, report-only). */
export function renderApplySummary(r: RunReport): string {
  const c = reportCounts(r);
  const ops = allOps(r);
  const stop = applyStopped(r);
  const applied = r.applied.flatMap((a) => a.applied);
  const failed = r.applied.flatMap((a) => a.failed);
  const skipped = r.applied.flatMap((a) => a.skipped).filter(shownSkip);
  const doc = new Doc();

  let status: string;
  if (stop?.partial) status = "❌ stopped part-way";
  else if (stop) status = "⛔ blocked: nothing was applied";
  else if (!reportPassed(r) && onlyDeferredErrors(r)) status = "❌ applied, with errors that need a person";
  else if (!reportPassed(r)) status = applied.length ? "❌ partly applied, with failures" : "❌ failed";
  else if (applied.length) status = "✅ applied";
  else if (r.monitoring?.length) status = "monitoring preview; no provider operations applied";
  else status = "ℹ️ nothing to change";

  doc.always(
    `## infra apply: ${status}`,
    "",
    `Applied ${applied.length} · failed ${failed.length} · skipped ${skipped.length} · report only ${c.report}${commitNote(r)}.`,
  );
  if (stop) doc.always("", `**${stop.partial ? "Stopped part-way" : "Nothing was applied"}:** ${mdText(stop.reason)}.`);
  oneUptimeNote(doc, r);

  const failedItems = failed.map((f) => `- **${f.op.action}** ${PROVIDER_LABEL[f.op.provider]} ${f.op.kind} ${code(opName(f.op))}${f.op.droplet ? ` (${code(f.op.droplet)})` : ""}${f.op.worker ? ` (${WORKER_GROUP}${code(f.op.worker)})` : ""}: ${mdText(clip(f.error, MESSAGE_MAX))}`);
  errorsSection(doc, r, failedItems);
  monitoringSection(doc, r);
  warningsSections(doc, r);
  opsByDroplet(doc, "Applied", applied, { provider: true });
  if (stop) opsByDroplet(doc, "Planned, not applied", stop.notApplied, { provider: true });
  for (const [reason, group] of groupBy(skipped, (s) => s.reason)) {
    collapsed(doc, `Skipped: ${mdText(reason)}`, group.map((s) => opItem(s.op, { provider: true })));
  }
  reportOnlySections(doc, ops);
  unmanagedSection(doc, r, "Droplets with no droplet file. Left alone.");
  firewallSection(doc, ops);
  return doc.text();
}

// ---------- drift ----------

/** The daily drift report: droplets with no file, hand-made changes (the plan's ops), credential expiry. */
export function renderDriftReport(r: RunReport): string {
  const c = reportCounts(r);
  const ops = allOps(r);
  const changes = ops.filter((op) => isChange(op) && !isInvite(op));
  const creds = credentialChecks(r);
  const credProblems = creds.filter((x) => x.level === "error" || x.level === "warning");
  const runtime = r.plans.find((p) => p.module === "monitoring")?.monitoringDrift;
  const doc = new Doc();

  let status: string;
  if (!reportPassed(r)) status = "❌ errors";
  else if (changes.length || r.unmanaged.length || credProblems.length) status = "⚠️ drift found";
  else if (runtime && monitoringDriftNeedsAttention(runtime)) status = "⚠️ monitoring runtime needs review";
  else if (!runtime && r.monitoring?.length) status = "provider objects match; monitoring runtime unknown";
  else status = "✅ no drift";

  doc.always(
    `## Daily drift report: ${status}`,
    "",
    `${reportTime(r).toISOString().slice(0, 10)}${commitNote(r)}. This report changes nothing.`,
    "",
    `Hand-made changes: ${changes.length} · Droplets with no file: ${c.unmanaged} · Report-only differences: ${c.report} · Errors: ${c.errors} · Warnings: ${c.warnings}`,
  );
  oneUptimeNote(doc, r);

  if (creds.length) {
    const icon = { error: "❌", warning: "⚠️", ok: "✅", unknown: "❔" } as const;
    doc.always(
      "",
      "### Credentials",
      "",
      ...creds.map((x) => {
        const advice =
          x.level === "error"
            ? " Renew it now: every run fails without it."
            : x.level === "warning"
              ? ` Renew it before then (warning starts ${EXPIRY_WARN_DAYS} days ahead).`
              : "";
        return `- ${icon[x.level]} ${code(x.name)} ${x.text}.${advice}`;
      }),
    );
  }
  errorsSection(doc, r);
  if (runtime || r.monitoring?.length) {
    doc.always("", "### Monitoring runtime", "", ...monitoringDriftLines(runtime).map((text) => `- ${mdText(text)}`));
  }
  if (!runtime) monitoringSection(doc, r);
  if (r.unmanaged.length) {
    doc.always("", `### Droplets with no file (${r.unmanaged.length})`, "", "They are left alone. Add a droplet file to manage one, or delete it by hand if it isn't needed.", "");
    doc.section("", r.unmanaged.map((d) => `- ${code(d.name)} (${mdText(d.region)}, id ${d.id})`));
  }
  opsByDroplet(doc, "Hand-made changes", changes, {
    provider: true,
    intro:
      "The live accounts differ from the droplet files on `main`. Each line is what the next apply (any merge into `main`) would do to put it back, unless a droplet file is changed to match first.",
  });
  warningsSections(doc, r);
  reportOnlySections(doc, ops);
  firewallSection(doc, ops);
  return doc.text();
}
