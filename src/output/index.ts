// B7: everything people read. See README.md in this folder.
//
// renderLogLine (counts, plus the names and public codes of failed stages: the one thing that goes to the public logs) and
// renderBasicDetail (plain fallback detail file) are here; the B7 renderers are in
// markdown.ts (PR comment, apply summary, drift report) and telegram.ts.

import { formatDiagnostic, NotImplementedError } from "../core/diagnostics.js";
import type { PlanOp } from "../core/plan.js";
import { reportCounts, reportPassed, type RunReport } from "../core/report.js";
import { allDiagnostics, opName } from "./common.js";
import { renderApplySummary, renderDriftReport, renderPrComment, type PrCommentOptions } from "./markdown.js";

export { PR_COMMENT_MARKER, PR_COMMENT_MAX, renderApplySummary, renderDriftReport, renderPrComment } from "./markdown.js";
export { EXPIRY_WARN_DAYS } from "./common.js";
export { MESSAGE_MAX, packMessages, renderTelegram, sendTelegram, stripHtml, telegramReason } from "./telegram.js";

/**
 * The single line printed to stdout. Counts and pass/fail, plus the fixed names of failed stages
 * and their public codes (StageResult.code): no droplet names, hostnames, IPs, ids, paths inside
 * the checkout or free error text. This is what the public Actions log shows.
 */
export function renderLogLine(r: RunReport): string {
  const c = reportCounts(r);
  const notImpl = r.stages.filter((s) => s.status === "not-implemented").length;
  const failed = r.stages.filter((s) => s.status === "failed");
  const failedStages = failed.length;
  const parts = [
    `infra ${r.mode}: ${reportPassed(r) ? "PASS" : "FAIL"}`,
    `droplet files ${c.dropletFiles}`,
    `plan create ${c.create} update ${c.update} delete ${c.delete} report ${c.report}`,
    `errors ${c.errors} warnings ${c.warnings}`,
    `unmanaged droplets ${c.unmanaged}`,
  ];
  if (r.mode === "apply") parts.push(`applied ${c.applied} failed ${c.failed}`);
  if (r.monitoring?.length) parts.push(`monitoring nodes ${r.monitoring.length}`);
  if (r.oneuptime?.mode === "observe") parts.push("oneuptime observe");
  const inv = r.oneuptime?.invites;
  if (inv) parts.push(`invites sent ${inv.applied.length} failed ${inv.failed.length} not sent ${inv.skipped.length}`);
  // Stage names are fixed strings ("notify telegram", "apply cloudflare"); a code is only ever set
  // from a PublicCodeError, so both are safe here. Error text stays in the detail file.
  if (failedStages) parts.push(`failed stages ${failedStages} (${failed.map((s) => (s.code ? `${s.stage}: ${s.code}` : s.stage)).join("; ")})`);
  if (notImpl) parts.push(`stages not implemented ${notImpl}`);
  return parts.join(" | ");
}

/**
 * What a person needs to see why a run failed or held something, for a SEALED log only (cli.ts --sealed-log): it names
 * droplets and hosts. Failed stages, errors, failed and held rows, every monitoring row, and the run's trace. Each line is one
 * line behind a fixed prefix, so no text from an API can start a workflow command.
 */
export function renderSealedLog(r: RunReport): string[] {
  const row = (op: PlanOp) => `${op.provider} ${op.kind} ${opName(op)}`;
  return [
    ...r.stages.filter((s) => s.status === "failed" || s.status === "skipped").map((s) => `stage ${s.stage}: ${s.status}${s.error ? `: ${s.error}` : ""}`),
    ...allDiagnostics(r).filter((d) => d.level === "error").map((d) => `error ${formatDiagnostic(d)}`),
    ...r.plans.flatMap((p) => p.ops.filter((op) => op.provider === "monitoring").map((op) => `plan ${op.action} ${row(op)}: ${op.reason}`)),
    ...r.applied.flatMap((a) => [
      ...a.applied.map((op) => `applied ${op.action} ${row(op)}`),
      ...a.failed.map((f) => `FAILED ${row(f.op)}: ${f.error}`),
      ...a.skipped.filter((s) => s.op.action !== "report" || s.op.provider === "monitoring").map((s) => `skipped ${row(s.op)}: ${s.reason}`),
    ]),
    ...(r.trace ?? []).map((t) => `trace ${t}`),
  ].map((line) => `diag: ${line.replace(/[\r\n\u2028\u2029]+/g, " ")}`);
}

const opLine = (op: PlanOp): string =>
  `| ${op.action} | ${op.provider} | ${op.kind} | \`${opName(op)}\` | ${op.droplet ?? ""} | ${op.reason.replace(/\|/g, "\\|")} |`;

/**
 * Plain markdown with everything in the report: stages, diagnostics, every op. Used for the
 * detail file until B7's renderers exist, and as their fallback.
 */
export function renderBasicDetail(r: RunReport): string {
  const c = reportCounts(r);
  const out: string[] = [
    `# infra ${r.mode}: ${reportPassed(r) ? "pass" : "FAIL"}`,
    "",
    ...(r.infraCommit ? [`infra commit: \`${r.infraCommit}\``, ""] : []),
    `Droplet files: ${c.dropletFiles}. Plan: ${c.create} create, ${c.update} update, ${c.delete} delete, ${c.report} report-only. ` +
      `Errors: ${c.errors}. Warnings: ${c.warnings}. Droplets with no file: ${c.unmanaged}.`,
    "",
    "## Stages",
    "",
    ...r.stages.map((s) => `- ${s.stage}: ${s.status}${s.error ? ` (${s.error})` : ""}`),
  ];
  const diags = allDiagnostics(r);
  if (diags.length) out.push("", "## Diagnostics", "", ...diags.map((d) => `- ${formatDiagnostic(d)}`));
  for (const p of r.plans) {
    out.push("", `## ${p.module}: ${p.ops.length} op(s), ${p.unchanged} unchanged`);
    if (p.ops.length) out.push("", "| action | provider | kind | key | droplet | reason |", "|---|---|---|---|---|---|", ...p.ops.map(opLine));
  }
  for (const a of r.applied) {
    out.push("", `## applied ${a.module}: ${a.applied.length} done, ${a.failed.length} failed, ${a.skipped.length} skipped`);
    for (const f of a.failed) out.push(`- FAILED ${f.op.kind} \`${opName(f.op)}\`: ${f.error}`);
  }
  if (r.unmanaged.length) out.push("", "## Droplets with no file", "", ...r.unmanaged.map((d) => `- ${d.name} (${d.region}, id ${d.id})`));
  if (r.credentials.length) out.push("", "## Credentials", "", ...r.credentials.map((x) => `- ${x.name}: expires ${x.expiresAt ?? "unknown"}`));
  return out.join("\n") + "\n";
}

/** The detail file for a run: B7's renderer for the mode, or renderBasicDetail until it exists. */
export function renderDetail(r: RunReport, opts: PrCommentOptions = {}): string {
  try {
    if (r.mode === "check") return renderPrComment(r, opts);
    if (r.mode === "apply") return renderApplySummary(r);
    if (r.mode === "drift") return renderDriftReport(r);
  } catch (e) {
    if (!(e instanceof NotImplementedError)) throw e;
  }
  return renderBasicDetail(r);
}
