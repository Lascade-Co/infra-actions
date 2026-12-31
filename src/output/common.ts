// Shared pieces of the B7 renderers: how ops are grouped, labelled and summarised.
// Nothing here renders op.ids (they carry provider ids and the ssh config text).

import monitoringSchema from "../../schema/monitoring.schema.json" with { type: "json" };
import { KNOWN_AFTER_CREATE } from "../core/constants.js";
import { formatDiagnostic, type Diagnostic } from "../core/diagnostics.js";
import type { Json, PlanOp, ProviderName, ResourceKind } from "../core/plan.js";
import { reportDiagnostics, type CredentialStatus, type RunReport, type StageResult } from "../core/report.js";
import { RETAINED_MARKER_CLEARED } from "../monitoring/apply-agents.js";
import { RETAINED_DATA_NOTE } from "../monitoring/plan.js";
import { displayName } from "../monitoring/worker-contract.js";

/** The drift report and Telegram warn when a credential expires within this many days. */
export const EXPIRY_WARN_DAYS = 30;

export const PROVIDER_LABEL: Record<ProviderName, string> = {
  digitalocean: "DigitalOcean",
  cloudflare: "Cloudflare",
  oneuptime: "OneUptime",
  github: "GitHub",
  monitoring: "Monitoring",
};
export const PROVIDER_ORDER: ProviderName[] = ["digitalocean", "cloudflare", "oneuptime", "github", "monitoring"];

/** Readable names per kind, in the order groups are shown. */
export const KIND_LABEL: Record<ResourceKind, string> = {
  droplet: "Droplets",
  "droplet-tags": "Droplet tags",
  "infra-target": "SSH targets",
  "infra-app": "SSH Access apps",
  "access-app": "Site Access apps",
  "tunnel-ingress": "Tunnel routes",
  "dns-record": "DNS records",
  worker: "Staging Workers",
  "worker-key": "Keys of staging Workers",
  "worker-domain": "Worker hostnames",
  "warp-include": "WARP include entries",
  "waf-rule": "WAF custom rules",
  "gateway-rule": "Gateway WARP rules",
  "team-member": "OneUptime invites",
  "on-call-policy": "On-call policies",
  "ssh-config": "ssh config",
  firewall: "Firewalls",
  "firewall-rule": "Firewall rules",
  "agent-installation": "Monitoring agents",
  "monitoring-worker": "Monitoring Worker cohorts",
  "monitoring-worker-code": "Monitoring Worker code",
  "agent-record": "Monitoring agent records",
};
const KIND_ORDER = Object.keys(KIND_LABEL) as ResourceKind[];

export const allOps = (r: RunReport): PlanOp[] => r.plans.flatMap((p) => p.ops);
// Schema errors can quote arbitrary input (including an invalid pin or unknown key),
// and runtime diagnostics may contain evidence. Keep locations and remediation, not payloads.
const monitoringFields = new Set([
  "monitoring", "owners", "web", "hostnames", "sha256", "linux-amd64", "linux-arm64",
  ...Object.keys(monitoringSchema.properties),
  ...Object.values(monitoringSchema.definitions).flatMap((def) => "properties" in def ? Object.keys(def.properties) : []),
]);
const monitoringNotices: Record<string, string> = {
  "monitoring-profile": "Expected a complete profile in monitoring/<profile>.yaml",
  "monitoring-audience": "Review the service and owner-set change in the monitoring preview",
  "monitoring-domain": "Use a canonical domain for the node and its hostnames; names ending in .worker.internal are kept for Workers",
  "monitoring-host-limit": "Too many edge hostnames including the service root",
  "monitoring-mode": "Match the service root's monitoring mode",
  "monitoring-service": "Link a non-web node directly to an opted-in web root in the same cluster and environment",
  "monitoring-recovery": "Match the service root's recovery policy",
  "monitoring-flapping": "Configure service-wide flapping on the root",
  "monitoring-owners": "Set internal owners on the root; linked owners must resolve to the same audience",
  "monitoring-edge": "Edge checks require web on the service root, or hostnames in the Worker's file",
  "monitoring-worker-check": "A check only the other kind of service (droplet or Cloudflare Worker) can run: remove it from this file",
  "monitoring-worker-profile": "The profile needs an agent, which a Worker can't run: use a profile made for Workers, or switch an agent check off in the Worker's file with { enabled: false }",
  "monitoring-host-memory": "Host memory evaluation is inactive; selected workload memory remains enabled",
  "monitoring-token": "Declare infra-monitoring in account.yaml cloudflare.service_tokens",
  "monitoring-release": "Host monitoring requires an exact reviewed pin in agent-releases/",
  "agent-release-immutable": "Reviewed agent releases cannot be removed or changed; add a new version",
  schema: "Check the monitoring schema at this location",
};
const LEGACY_YAML_TEXT = /^(?:file is empty|file has \d+ YAML documents; exactly one is allowed)$/;
function summaryDiagnostic(d: Diagnostic): Diagnostic {
  const folder = d.file?.match(/^(monitoring|agent-releases)(?:\/|$)/)?.[1];
  // Conversion errors (no line; new with monitoring) have no path and can echo the entire alias or
  // tag. Withhold them and everything in monitoring files; legacy files keep the parse errors and
  // fixed texts they always showed.
  if (d.code === "yaml" && (folder || (!d.line && !LEGACY_YAML_TEXT.test(d.message)))) {
    return { ...d, path: undefined, message: "Invalid YAML: check syntax, tags and aliases" };
  }
  if (d.code === "schema" && /^cloudflare\.service_tokens(?:\.|\[|$)/.test(d.path ?? "")) {
    const path = d.path === "cloudflare.service_tokens.infra-monitoring" ? d.path : "cloudflare.service_tokens";
    return { ...d, path, message: "Expected service token names mapped to lowercase UUIDs, not client secrets" };
  }
  if (!folder && !/^monitoring(?:\.|\[|$)/.test(d.path ?? "") && !/^(monitoring|agent-release)-/.test(d.code)) return d;
  const file = folder && !/^(monitoring\/[a-z0-9-]{1,63}|agent-releases\/\d+\.\d+\.\d+)\.yaml$/.test(d.file!) ? folder : d.file;
  const fields: string[] = [];
  for (const key of d.path?.split("[", 1)[0]?.split(".") ?? []) {
    if (!monitoringFields.has(key)) break;
    fields.push(key);
  }
  const path = fields.join(".") || undefined;
  let message = Object.hasOwn(monitoringNotices, d.code) ? monitoringNotices[d.code]! : "Check the monitoring configuration (diagnostic details withheld)";
  const missing = /^missing required key "([a-z_-]+)"$/.exec(d.message)?.[1];
  if (missing && monitoringFields.has(missing)) message = `missing required key "${missing}"`;
  if (d.code === "monitoring-workloads") {
    const sources = ["docker_events", "container_logs", "gunicorn_logs", "traces"].filter((s) => d.message.includes(s));
    message = sources.length ? `Inactive without exact stack/service selectors: ${sources.join(", ")}` : "Exact stack/service selectors are required";
  }
  if (d.code === "monitoring-dependency") {
    const check = d.path?.split(".").at(-1);
    message = check === "memory_high" ? "memory_high is inactive: enable host_metrics or select exact workloads"
      : `${check === "restart_loop" ? "restart_loop" : "container_restart"} is inactive: enable docker_events and select exact workloads`;
  }
  return { ...d, file, path, message };
}

export const allDiagnostics = (r: RunReport): Diagnostic[] => reportDiagnostics(r).map(summaryDiagnostic);

/** Counts of intent, separate from applied operations and hand-made drift. */
export function monitoringSummary(r: RunReport): string | undefined {
  const rows = r.monitoring;
  if (!rows?.length) return undefined;
  const unknown = rows.filter((d) => d.kind === "unknown").length;
  const exempt = rows.filter((d) => d.kind === "exempt").length;
  const add = rows.filter((d) => d.installer === "add").length;
  const remove = rows.filter((d) => d.installer === "remove").length;
  const replace = rows.filter((d) => d.installer === "replace").length;
  const frozen = rows.filter((d) => d.frozen).length;
  const pending = rows.filter((d) => d.pending).length;
  const changed = rows.length - unknown - exempt;
  return [
    `Monitoring: ${rows.length} node(s)`, changed && `${changed} with configuration changes`,
    unknown && `${unknown} base unknown`, exempt && `${exempt} exempt`,
    add && `${add} SSH additions proposed`, replace && `${replace} SSH replacements proposed`, remove && `${remove} SSH removals proposed`,
    frozen && `${frozen} frozen`, pending && `${pending} tracing pending`,
  ].filter(Boolean).join(" · ");
}

/**
 * A OneUptime invite (team-member). Only the PR check sends invites (decision 23): the apply skips
 * them, so they are never listed as changes the apply makes or as hand-made drift.
 */
export const isInvite = (op: PlanOp): boolean => op.provider === "oneuptime" && op.kind === "team-member";

/** OneUptime changes the run only shows because account.yaml has oneuptime.mode observe (engine observeModeOps). */
export const isObserveHeld = (op: PlanOp): boolean => op.provider === "oneuptime" && op.action === "report" && !!op.heldAction && op.reason.startsWith("observe mode:");

/**
 * Warnings people must act on, each under its own heading and never cut for size in the comment (there is at
 * most one per droplet or route). The cloudflare module's codes (src/cloudflare/plan.ts).
 */
export const WARNING_GROUPS: ReadonlyArray<{ title: string; codes: readonly string[]; intro: string }> = [
  {
    title: "Awaiting cutover",
    codes: ["cloudflare-awaiting-cutover"],
    intro: "A record the tool doesn't own still holds these names, so their site isn't routed through the tunnel yet. The cutover swaps each one in place; until then the tool leaves it alone.",
  },
  {
    title: "Held or skipped: not managed this run",
    codes: ["cloudflare-skipped", "cloudflare-conflict"],
    intro:
      "The tool creates and changes nothing in Cloudflare for these droplets or names until the reason given is fixed, and keeps the objects they have. One exception, as in the Worker: a droplet in a region with no tunnel is skipped, not held, so objects the tool owns for it can be deleted.",
  },
  {
    title: "Tunnel routes not built: add them by hand",
    codes: ["cloudflare-route-not-built"],
    intro: "A route carries one TCP port for service tokens: UDP and port ranges with a `service-token:` in `allow.tunnel` are not built (people reach any port over WARP instead).",
  },
];

/** Report-only ops split the way people read them. */
export const isFirewallReport = (op: PlanOp): boolean => op.action === "report" && op.module === "firewall" && op.kind === "firewall-rule";
export const isFrozenReport = (op: PlanOp): boolean => op.action === "report" && !isFirewallReport(op) && (op.reason.startsWith("frozen droplet") || op.reason.startsWith("frozen Worker"));
export const isOtherReport = (op: PlanOp): boolean => op.action === "report" && !isFirewallReport(op) && !isFrozenReport(op);

/** Stages that failed or aren't implemented: errors. */
export const brokenStages = (r: RunReport): StageResult[] => r.stages.filter((s) => s.status === "failed" || s.status === "not-implemented");

export interface ApplyStop {
  /** The engine's reason. */
  reason: string;
  /**
   * true: something may have been written before it stopped: ops were applied (e.g. droplets were
   * created, then re-planning failed), or a module's apply threw part-way (what it wrote is unknown).
   */
  partial: boolean;
  /** Planned changes that were neither applied nor failed. */
  notApplied: PlanOp[];
}

// A login that waits for a key is a second op on the same key.
const opId = (op: PlanOp) => `${op.provider} ${op.kind} ${op.key}${op.ids?.newKeys ? " with its key" : ""}`;

/** Set when the engine stopped the apply (a skipped "apply" stage): before anything, or part-way. */
export function applyStopped(r: RunReport): ApplyStop | undefined {
  // Two when a second look at the logins failed after an earlier failure (engine.ts).
  const stops = r.stages.filter((x) => x.stage === "apply" && x.status === "skipped");
  if (!stops.length) return undefined;
  const done = new Set(r.applied.flatMap((a) => [...a.applied, ...a.failed.map((f) => f.op)]).map(opId));
  const applied = r.applied.reduce((n, a) => n + a.applied.length + a.failed.length, 0);
  const threw = r.stages.some((x) => x.stage.startsWith("apply ") && x.status === "failed");
  return {
    reason: stops.map((s) => s.error ?? "apply was skipped").join("; and "),
    partial: applied > 0 || threw,
    notApplied: allOps(r).filter((op) => op.action !== "report" && !done.has(opId(op))),
  };
}

/** The time a report is about: when it finished, or (while the engine is still finishing it) started. */
export const reportTime = (r: RunReport): Date => new Date(r.finishedAt ?? r.startedAt);

/** Groups by a key, keeping first-seen order. */
export function groupBy<T>(xs: readonly T[], key: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of xs) {
    const k = key(x);
    const cur = m.get(k);
    if (cur) cur.push(x);
    else m.set(k, [x]);
  }
  return m;
}

/** Ops per droplet (sorted by name), then per Worker, then the ones tied to neither under "". */
export function byDroplet(ops: readonly PlanOp[]): Array<[string, PlanOp[]]> {
  // A Worker's key has a space, so it never meets a droplet name.
  const g = groupBy(ops, (op) => (op.worker ? `${WORKER_GROUP}${op.worker}` : (op.droplet ?? "")));
  const rank = (k: string) => (k.startsWith(WORKER_GROUP) ? 1 : 0);
  const named = [...g].filter(([k]) => k).sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b));
  const shared = g.get("");
  return shared ? [...named, ["", shared]] : named;
}

/** Prefix of a Worker's key in byDroplet ("Worker <name>"). */
export const WORKER_GROUP = "Worker ";

/** Ops per kind, in KIND_LABEL order. */
export function byKind(ops: readonly PlanOp[]): Array<[ResourceKind, PlanOp[]]> {
  const g = groupBy(ops, (op) => op.kind);
  return KIND_ORDER.filter((k) => g.has(k)).map((k) => [k, g.get(k)!]);
}

/** An op's key as people know it: a Worker's service by the Worker's own name. */
export const opName = (op: PlanOp): string => (op.kind === "monitoring-worker" ? displayName(op.key) : op.key);

/** A short label for an op's object, for lists. */
export function opLabel(op: PlanOp): string {
  if (op.kind === "tunnel-ingress") {
    const m = op.key.match(/^(\S+) (.+)$/);
    if (m) return `${m[2]} (tunnel ${m[1]!.slice(0, 8)})`;
  }
  if (op.kind === "ssh-config") {
    const after = op.after as { hosts?: unknown } | null;
    if (after && typeof after.hosts === "number") return `ssh config (${after.hosts} hosts)`;
  }
  return opName(op);
}

/** Compact JSON with KNOWN_AFTER_CREATE shown bare. */
export function compactJson(v: Json | null | undefined): string {
  if (v === undefined) return "";
  return JSON.stringify(v).split(JSON.stringify(KNOWN_AFTER_CREATE)).join(KNOWN_AFTER_CREATE);
}

const isObject = (v: Json | null): v is { [k: string]: Json } => v !== null && typeof v === "object" && !Array.isArray(v);

/** "before → after", or for two objects only the fields that change ("a: 1 → 2; b: x → y"). */
const isEmpty = (v: Json | null | undefined): boolean =>
  v === undefined || v === null || (Array.isArray(v) && !v.length) || (typeof v === "object" && !Array.isArray(v) && !Object.keys(v).length);

export function changeText(op: PlanOp): string {
  const { before, after } = op;
  if (isEmpty(before) && isEmpty(after)) return "";
  if (before === null) return `→ ${compactJson(after)}`;
  if (after === null) return `${compactJson(before)} → (deleted)`;
  if (isObject(before) && isObject(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    const diffs = keys
      .filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))
      // A field only `after` has, and that is empty (e.g. removed: []), says nothing.
      .filter((k) => k in before || !isEmpty(after[k]))
      .map((k) => `${k}: ${k in before ? compactJson(before[k]) : "(none)"} → ${k in after ? compactJson(after[k]) : "(none)"}`);
    if (diffs.length) return diffs.join("; ");
  }
  return `${compactJson(before)} → ${compactJson(after)}`;
}

export interface CredentialCheck {
  name: string;
  level: "error" | "warning" | "ok" | "unknown";
  /** e.g. "expires 2026-12-01 (in 12 days)". */
  text: string;
  days?: number;
}

const DAY_MS = 86_400_000;

export function checkCredential(c: CredentialStatus, now: Date, warnDays = EXPIRY_WARN_DAYS): CredentialCheck {
  const exp = c.expiresAt ? new Date(c.expiresAt) : undefined;
  if (!exp || Number.isNaN(exp.getTime())) return { name: c.name, level: "unknown", text: "expiry unknown" };
  const days = Math.floor((exp.getTime() - now.getTime()) / DAY_MS);
  const date = exp.toISOString().slice(0, 10);
  if (exp.getTime() <= now.getTime()) return { name: c.name, level: "error", text: `expired on ${date}`, days };
  const when = days === 0 ? "today" : days === 1 ? "in 1 day" : `in ${days} days`;
  return { name: c.name, level: days < warnDays ? "warning" : "ok", text: `expires on ${date} (${when})`, days };
}

export const credentialChecks = (r: RunReport): CredentialCheck[] => r.credentials.map((c) => checkCredential(c, reportTime(r)));

export { formatDiagnostic };

/** Skipped entries shown in an apply report. Report-only skips are hidden because the plan's own
 * report-only sections already list them. The monitoring applier also records two operator notes
 * the same way (recordings kept on a node to delete by hand, retained marker cleared); those have
 * no other home, so they are kept. Only these two exact notes pass; everything else stays hidden. */
export const shownSkip = (s: { op: PlanOp; reason: string }): boolean =>
  s.op.action !== "report" || (s.op.module === "monitoring" &&
    (s.reason === RETAINED_DATA_NOTE || s.reason === RETAINED_MARKER_CLEARED));
