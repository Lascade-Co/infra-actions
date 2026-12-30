// The run report: everything one run of check / apply / drift found and did. The engine
// fills it; src/output renders it (PR comment, log line, Telegram, drift report).

import type { MonitoringDelta } from "../monitoring/preview.js";
import { hasBlockingErrors, type Diagnostic } from "./diagnostics.js";
import type { OneUptimeMode } from "./model.js";
import type { ApplyResult, ModuleName, ModulePlan, OpCounts, RunMode } from "./plan.js";
import { countOps } from "./plan.js";

export type StageStatus = "ok" | "failed" | "skipped" | "not-implemented";

export interface StageResult {
  /** e.g. "load", "checks", "observe droplets", "plan cloudflare", "apply cloudflare". */
  stage: string;
  status: StageStatus;
  /** Error text without secrets. Goes to the detail file only. */
  error?: string;
  /**
   * A short code for a failed stage that is safe for the public Actions log line: fixed text and
   * status numbers only, never names, hostnames, IPs, ids or free error text. Set only by errors
   * that carry a `publicCode` (see PublicCodeError).
   */
  code?: string;
}

/** An error whose `publicCode` may be printed in the public log line (see StageResult.code). */
export class PublicCodeError extends Error {
  constructor(
    message: string,
    readonly publicCode: string,
  ) {
    super(message);
  }
}

export interface CredentialStatus {
  /** e.g. "INFRA_GH_TOKEN". */
  name: string;
  /** ISO date the credential expires, when the API says so. */
  expiresAt?: string;
}

export interface UnmanagedDroplet {
  id: number;
  name: string;
  region: string;
}

export interface RunReport {
  mode: RunMode | "validate";
  /** The infra commit the run was pinned to, if given (--commit). */
  infraCommit?: string;
  startedAt: string;
  finishedAt?: string;
  /** Number of droplet files loaded. */
  dropletFiles: number;
  stages: StageResult[];
  diagnostics: Diagnostic[];
  plans: ModulePlan[];
  applied: ApplyResult[];
  /** Droplets with no file (reported, left alone). */
  unmanaged: UnmanagedDroplet[];
  credentials: CredentialStatus[];
  /** Offline intent only, not provider ops, applied grants or measured drift. */
  monitoring?: MonitoringDelta[];
  /** Set when account.yaml has a oneuptime section. */
  oneuptime?: OneUptimeRunInfo;
  /** What the plan calls things: the servers' addresses and the service tokens' names, for the PR comment and the plan page. */
  names?: ReportNames;
  /** check only: where the plan page is, from the base checkout's Worker file for the Infra UI. */
  infraUi?: string;
  /** The run's diagnostic lines (--sealed-log only). For the sealed log, never a comment or Telegram. */
  trace?: string[];
}

export interface ReportNames {
  droplets: Array<{ name: string; id?: number; privateIp?: string; publicIp?: string }>;
  /** Service token id -> its name in account.yaml. The ids are never shown. */
  tokens: Record<string, string>;
  /** Service token id -> the staging Worker whose key it is. */
  workers?: Record<string, string>;
  /** The reusable Access policy that lets staff in. */
  staffPolicy?: string;
}

export interface OneUptimeRunInfo {
  /** account.yaml oneuptime.mode: observe plans and shows, writes nothing and invites nobody. */
  mode: OneUptimeMode;
  /**
   * check only, `mode: apply`: the invites this check sent (applied), could not send (failed) and
   * did not send (skipped, with the reason). Kept out of `applied`: the check applies nothing else.
   */
  invites?: ApplyResult;
}

export interface ReportCounts extends OpCounts {
  errors: number;
  warnings: number;
  unmanaged: number;
  applied: number;
  failed: number;
  dropletFiles: number;
}

export function newReport(mode: RunReport["mode"], now: Date, infraCommit?: string): RunReport {
  return {
    mode,
    ...(infraCommit ? { infraCommit } : {}),
    startedAt: now.toISOString(),
    dropletFiles: 0,
    stages: [],
    diagnostics: [],
    plans: [],
    applied: [],
    unmanaged: [],
    credentials: [],
  };
}

/** Share the review boundary with the PR renderer. Reserve 6k for the verdict,
 * counts, fixed action/freeze group labels and omission notice, even on failure. */
export const PR_COMMENT_MAX = 60_000;
export function installerReview(r: RunReport) {
  const changes = (r.monitoring ?? []).filter((d) => d.installer === "add" || d.installer === "replace" || d.installer === "remove");
  let budget = r.mode === "check" ? PR_COMMENT_MAX - 6_000 : Infinity;
  let count = 0;
  for (const d of changes) {
    budget -= d.node.length + 4; // two code-span backticks and a comma + space
    if (budget < 0) break;
    count++;
  }
  return { listed: changes.slice(0, count), omitted: changes.length - count };
}

/** Fail closed before invitations or CLI exit, even if no comment was requested. */
export function reportDiagnostics(r: RunReport): Diagnostic[] {
  const all = [...r.diagnostics, ...r.plans.flatMap((p) => p.diagnostics)];
  if (r.mode === "check") {
    const { omitted } = installerReview(r);
    if (omitted) all.unshift({
      level: "error", code: "installer-review-incomplete",
      message: `${omitted} installer SSH change(s) not listed due to the comment limit. Split this pull request so every changed grant can be reviewed.`,
    });
  }
  return all;
}

export function reportCounts(r: RunReport): ReportCounts {
  const ops = countOps(r.plans.flatMap((p) => p.ops));
  const all = reportDiagnostics(r);
  return {
    ...ops,
    errors: all.filter((d) => d.level === "error").length + r.stages.filter((s) => s.status === "failed" || s.status === "not-implemented").length,
    warnings: all.filter((d) => d.level === "warning").length,
    unmanaged: r.unmanaged.length,
    applied: r.applied.reduce((n, a) => n + a.applied.length, 0),
    failed: r.applied.reduce((n, a) => n + a.failed.length, 0),
    dropletFiles: r.dropletFiles,
  };
}

/** Pass: no error diagnostics (deferred ones included), no failed or unimplemented stage, no failed apply op. */
export function reportPassed(r: RunReport): boolean {
  const c = reportCounts(r);
  return c.errors === 0 && c.failed === 0;
}

/**
 * Nothing blocks writes: no error diagnostic other than a deferred one (Diagnostic.deferred), no failed or
 * unimplemented stage, no failed apply op. The engine's write gates use it; whether the run passed is reportPassed.
 */
export function reportUnblocked(r: RunReport): boolean {
  return !hasBlockingErrors(reportDiagnostics(r)) && !r.stages.some((s) => s.status === "failed" || s.status === "not-implemented") &&
    r.applied.every((a) => a.failed.length === 0);
}

/** The run failed only on deferred errors: it would have passed without them, and nothing they name blocked a write. */
export function onlyDeferredErrors(r: RunReport): boolean {
  return !reportPassed(r) && reportUnblocked(r);
}

export function planOf(r: RunReport, module: ModuleName): ModulePlan | undefined {
  return r.plans.find((p) => p.module === module);
}
