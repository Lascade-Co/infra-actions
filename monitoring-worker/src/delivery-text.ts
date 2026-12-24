// Correlation markers and bounded, Markdown-inert text for the OneUptime delivery adapter (src/delivery.ts).
import { displayName } from "../../src/monitoring/worker-contract.js";
import type { CrashEvidence } from "./crashes.js";
import type { Effect } from "./episodes.js";
import type { JobEvidence, ScheduleEvidence } from "./runs.js";
import type { Symptom } from "./signals.js";
import type { EdgeDetails } from "./types.js";

type Of<K extends Effect["kind"]> = Extract<Effect, { kind: K }>;

// ---------- correlation markers ----------

async function digest(...parts: (string | number)[]): Promise<string> {
  const bytes = new TextEncoder().encode(["infra-monitoring/v1", ...parts.map(String)].join("\u0000"));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...hash.subarray(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Stable per service and incident generation. The open effect's time guards against a reset object reusing a generation. */
export const incidentMarker = async (service: string, generation: number, openAt: number) =>
  `infra-monitoring:incident:${await digest("incident", service, generation, openAt)}`;
/** Consistency check only (never a lookup key): which incident generation an incident belongs to. */
export const generationTag = async (service: string, generation: number) =>
  `infra-monitoring:generation:${await digest("generation", service, generation)}`;
export const GENERATION_TAG = /infra-monitoring:generation:[0-9a-f]{32}/;
export const noteMarker = async (incidentId: string, effectId: string) => `infra-monitoring:note:${await digest("note", incidentId, effectId)}`;
export const alertTag = async (incidentId: string) => `infra-monitoring:alerts:${await digest("alerts", incidentId)}`;
export const pageMarker = async (incidentId: string, effectId: string) => `infra-monitoring:page:${await digest("page", incidentId, effectId)}`;
/** The plain page line that maps an alert back to its local page effect. */
export const PAGE_LINE = /^page: (\S{1,512})$/m;

// ---------- text ----------

export const clip = (s: string, max: number) => s.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max);
const code = (v: unknown, max = 120) => `\`${String(v).replace(/[`\u0000-\u001f\u007f]/g, "").slice(0, max)}\``;
const iso = (t: unknown) => typeof t === "number" && Number.isFinite(t) ? new Date(t).toISOString() : "unknown time";
const MAX_SIGNALS = 12;

/** What the failing requests were: one line per status with its most frequent routes. */
function detailLines(s: Symptom): string[] {
  const d = (s.evidence as { details?: EdgeDetails }).details;
  if (!s.active || !d) return [];
  const hosts = new Set((s.evidence as { hosts?: readonly string[] }).hosts ?? []);
  const lines = [...new Set([...d.statuses.map((x) => x.status), ...d.routes.map((r) => r.status)])].slice(0, 6).map((status) => {
    const total = d.statuses.find((x) => x.status === status)?.count;
    const routes = d.routes.filter((r) => r.status === status).map((r) => `${code(`${hosts.size > 1 ? r.host : ""}${r.route}`, 160)} ×${r.count}`);
    return `  - **${status}**${total === undefined ? "" : ` ×${total}`}${routes.length ? `: ${routes.join(", ")}` : ""}`;
  });
  if (lines.length) lines.unshift(`  - Most frequent in the last ${d.minutes} min:`);
  if (d.scan) {
    lines.push(`  - Not counted: ${d.scan.count} 404s from ${d.scan.clients === 1 ? "one address" : `${d.scan.clients} addresses`} trying many different paths, which looks like a scan`);
  }
  return lines;
}

/** A job keeps its last 20 runs (runs.ts), so a longer row of failures can't be counted. */
const MAX_COUNTED = 20;
function jobText({ cron, failed, missed, due, status }: JobEvidence, active: boolean): string {
  // It succeeded, or its schedule is gone: the evidence doesn't say which.
  if (!active) return `job ${code(cron)} is no longer failing`;
  const n = failed + missed;
  const what = !missed ? "failed" : failed ? "failed or did not start" : "did not start";
  const times = n < 2 ? "" : ` ${n < MAX_COUNTED ? n : `at least ${MAX_COUNTED}`} times in a row`;
  // The status is of the last failed run. After a missed one it would read as the status of a run that never was.
  return `job ${code(cron)} ${what}${times}${failed && missed ? ` (${missed} not started)` : ""}, ${n < 2 ? "" : "last "}due ${iso(due)}${
    status !== undefined && !missed ? ` (${code(status)})` : ""}`;
}
const crashText = (c: CrashEvidence) => `${c.estimated ? "about " : ""}${c.crashes} of ${c.runs} runs crashed over ${c.minutes} min`;
function scheduleText({ removed, added }: ScheduleEvidence, active: boolean): string {
  const list = (crons: string[]) => crons.slice(0, 10).map((c) => code(c)).join(", ") + (crons.length > 10 ? ` and ${crons.length - 10} more` : "");
  // It clears at the next reading, whether the schedule is back or not.
  if (!active) return `schedule ${list(removed)}: its removal was reported before`;
  return `schedule removed: ${list(removed)}${added.length ? `; added: ${list(added)}` : ""}`;
}

function evidence(s: Symptom): string {
  if (s.check === "scheduled_job") return jobText(s.evidence as JobEvidence, s.active);
  if (s.check === "worker_crash") return crashText(s.evidence as CrashEvidence);
  if (s.check === "schedule_removed") return scheduleText(s.evidence as ScheduleEvidence, s.active);
  const ev = s.evidence as unknown as Record<string, unknown>;
  const parts: string[] = [];
  if (Array.isArray(ev["hosts"])) parts.push(`hosts ${ev["hosts"].slice(0, 5).map((h) => code(h)).join(", ")}`);
  const baseline = ev["baseline"] as { responses: number; app4xx: number } | undefined;
  if (s.check === "http_4xx_spike" && typeof ev["app4xx"] === "number") {
    parts.push(`${ev["estimated"] === true ? "about " : ""}${ev["app4xx"]} of ${ev["responses"]} requests got a 4xx over ${typeof ev["minutes"] === "number" ? ev["minutes"] : "?"} min${
      baseline ? ` (a week earlier: ${baseline.app4xx} of ${baseline.responses})` : ""}`);
  } else if (typeof ev["failures"] === "number" && typeof ev["responses"] === "number") {
    parts.push(`${ev["estimated"] === true ? "about " : ""}${ev["failures"]}/${ev["responses"]} failed over ${typeof ev["minutes"] === "number" ? ev["minutes"] : "?"} min`);
  }
  if (Array.isArray(ev["topRoutes"]) && ev["topRoutes"].length) {
    parts.push(`routes ${ev["topRoutes"].slice(0, 3).map((r: { route?: unknown; failed?: unknown }) => `${code(r?.route)} ×${Number(r?.failed) || 0}`).join(", ")}`);
  }
  for (const key of ["node", "workload", "release", "route"]) if (typeof ev[key] === "string") parts.push(`${key} ${code(ev[key])}`);
  if (typeof ev["exitCode"] === "number") parts.push(`exit ${ev["exitCode"]}`);
  if (ev["oom"] === true) parts.push("out of memory");
  for (const key of ["cpuPct", "memoryPct"]) if (typeof ev[key] === "number") parts.push(`${key === "cpuPct" ? "CPU" : "memory"} ${ev[key]}%`);
  if (typeof ev["deadline"] === "number") parts.push(`heartbeat due ${iso(ev["deadline"])}`);
  return parts.length ? parts.join("; ") : "evidence missing";
}

function signalLines(signals: Symptom[]): string[] {
  const lines = signals.slice(0, MAX_SIGNALS).flatMap((s) => [
    `- ${code(s.check)} ${s.severity}, ${s.source}, ${s.active ? "active" : "cleared"}${s.uncertain ? ", evidence gap" : ""} at ${iso(s.at)}: ${evidence(s)}`,
    ...detailLines(s)]);
  if (signals.length > MAX_SIGNALS) lines.push(`- and ${signals.length - MAX_SIGNALS} more`);
  return lines;
}

function named(signals: readonly Symptom[]): string {
  const checks = [...new Set(signals.map((s) => s.check))];
  return checks.slice(0, 3).join(", ") + (checks.length > 3 ? ` (+${checks.length - 3} more)` : "");
}
export const incidentTitle = (e: Of<"open">) => clip(`${displayName(e.service)}: ${named(e.signals) || `${e.severity} failure`}`, 200);

export function incidentDescription(e: Of<"open">, marker: string, generation: string): string {
  return [
    `Grouped incident for ${code(displayName(e.service))}, opened by the infra monitoring coordinator at ${iso(e.at)} with severity **${e.severity}** (incident generation ${e.generation}).`,
    "",
    "Evidence:",
    ...(e.signals.length ? signalLines(e.signals) : ["- evidence missing"]),
    "",
    "Private timeline: internal notes only, no status page or subscriber notice. Paging uses linked notification alerts:",
    "acknowledge the alert you were paged for. Acknowledging or resolving this incident also stops them, within about a minute.",
    "",
    `Correlation: ${marker} ${generation}`,
  ].join("\n");
}

const REASONS: Record<Of<"note">["reason"], string> = {
  recurrence: "Recurrence", promotion: "Severity increase", symptoms: "Symptoms changed", recovered: "Recovered",
  idle: "No traffic", unknown: "Evidence unavailable", late: "Late evidence", recovery_unconfirmed: "Recovery unconfirmed",
  switched_to_shadow: "Switched to shadow: monitoring no longer pages for this service, so this incident is closed",
  monitoring_removed: "Monitoring removed: this service is no longer monitored, so this incident is closed",
};

export function noteText(e: Of<"note">, marker: string): string {
  return [
    `**${REASONS[e.reason] ?? "Update"}** at ${iso(e.at)}: active severity ${e.severity ?? "none"}, peak ${e.peak}.`,
    ...(e.signals.length ? signalLines(e.signals) : ["- no symptom details in this transition"]),
    "",
    `Correlation: ${marker}`,
  ].join("\n");
}

export const alertTitle = (e: Of<"page">) =>
  clip(`${displayName(e.service)}: ${e.severity} failure${e.signals?.length ? ` (${named(e.signals)})` : ""}`, 200);

export function alertDescription(e: Of<"page">, incidentId: string, tag: string, marker: string): string {
  return [
    ...(e.signals?.length ? [...signalLines(e.signals), ""] : []),
    `Notification for OneUptime incident ${code(incidentId)} (${code(displayName(e.service))}), severity **${e.severity}**. Acknowledge to stop this notification's escalation; the incident timeline holds the evidence.`,
    "",
    `page: ${e.id}`,
    `Correlation: ${tag} ${marker}`,
  ].join("\n");
}
