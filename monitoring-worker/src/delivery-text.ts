// Correlation markers and bounded, Markdown-inert text for the OneUptime delivery adapter (src/delivery.ts).
import { displayName, workerOf } from "../../src/monitoring/worker-contract.js";
import type { CrashEvidence } from "./crashes.js";
import type { Effect } from "./episodes.js";
import type { MissingEvidence } from "./missing-pages.js";
import type { JobEvidence, ScheduleEvidence } from "./runs.js";
import { MISSING_PAGE, rank, type Symptom } from "./signals.js";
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

const addresses = (n: number) => n === 1 ? "one address" : `${n} addresses`;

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
  // An estimate comes from sampled requests, and an address may have made only the others.
  if (d.clients) lines.push(`  - From ${(s.evidence as { estimated?: boolean }).estimated ? "at least " : ""}${addresses(d.clients)}`);
  if (d.scan) {
    lines.push(`  - Not counted: ${d.scan.count} rejected requests from ${addresses(d.scan.clients)} trying many different paths, which looks like a scan`);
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

type Missing = MissingEvidence["missing"][number];
const why = ({ worked, linked, from }: Missing) => [worked ? `it last worked on ${worked}` : "", from ? `our own page ${code(from)} links to it` : "", linked ? `our own site links to it (${addresses(linked)} came that way)` : ""]
  .filter(Boolean).join(", and ");
/** What a person does next: the page is back, sent elsewhere, or gone on purpose. */
function missingLines(s: Symptom): string[] {
  const { missing, more } = s.evidence as MissingEvidence;
  return [...missing.map((p) => `  - ${code(`${p.host}${p.route}`, 250)}: ${why(p)}`), ...(more ? [`  - and ${more} more`] : []),
    ...(missing.some((p) => p.from ?? p.linked) ? ["  - Where our own site links to a page, fix that link too: visitors and search engines follow it."] : []),
    "  - Each page is reported once, and this closes by itself even if the page is still missing. If you removed it on purpose, redirect it or answer 410."];
}

function evidence(s: Symptom): string {
  if (s.key === MISSING_PAGE) {
    const { missing, more } = s.evidence as MissingEvidence, n = missing.length + more;
    const answers = missing.some((p) => p.gone) ? "404 or 410" : "404";
    return s.active ? (n === 1 ? `a page answers ${missing[0]?.gone ? 410 : 404}` : `${n} pages answer ${answers}`) : "no further page is missing";
  }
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
    `- ${code(s.key === MISSING_PAGE ? s.key : s.check)} ${s.severity}, ${s.source}, ${s.active ? "active" : "cleared"}${s.uncertain ? ", evidence gap" : ""} at ${iso(s.at)}: ${evidence(s)}`,
    ...(s.key === MISSING_PAGE && s.active ? missingLines(s) : detailLines(s))]);
  if (signals.length > MAX_SIGNALS) lines.push(`- and ${signals.length - MAX_SIGNALS} more`);
  return lines;
}

// ---------- titles: all that OneUptime's own chat messages and calls say about a problem ----------

function requests(ev: Record<string, unknown>, bad: unknown, verb: string): string {
  const d = ev["details"] as EdgeDetails | undefined;
  const top = d?.routes[0];
  return `${ev["estimated"] === true ? "about " : ""}${bad} of ${ev["responses"]} requests ${verb} in ${ev["minutes"]} min${
    top ? `, mostly ${top.status} on ${top.route.slice(0, 60)}` : ""}`;
}

/** One problem in plain words, for a title. Empty when there is nothing better than the check's name. */
function headline(s: Symptom): string {
  const ev = s.evidence as unknown as Record<string, unknown>;
  if (s.key === MISSING_PAGE) {
    const { missing: [first], more } = s.evidence as MissingEvidence, rest = (s.evidence as MissingEvidence).missing.length - 1 + more;
    return !first ? "missing pages" : `${first.route.slice(0, 80)} is missing (${first.gone ? 410 : 404}), ${first.from ? `our page ${first.from.slice(0, 80)} links to it` : first.worked ? `it worked on ${first.worked}` : "our own site links to it"}${
      rest ? ` (and ${rest} more page${rest > 1 ? "s" : ""})` : ""}`;
  }
  const counted = typeof ev["responses"] === "number" && typeof ev["minutes"] === "number";
  switch (s.check) {
    case "http_4xx_spike": return counted ? requests(ev, ev["app4xx"], "rejected") : "";
    case "http_5xx": return counted ? requests(ev, ev["failures"], "failed") : "";
    case "http_unavailable": return counted ? `down, ${requests(ev, ev["failures"], "failed")}` : "";
    case "brand_unreachable": return counted ? `${(ev["hosts"] as string[] | undefined)?.[0] ?? "a brand"} down, ${requests(ev, ev["failures"], "failed")}` : "";
    case "container_restart": return `${ev["workload"]} stopped unexpectedly${ev["oom"] === true ? " (out of memory)"
      : typeof ev["exitCode"] === "number" ? ` (exit code ${ev["exitCode"]})` : ""}`;
    case "restart_loop": return `${ev["workload"]} keeps restarting`;
    case "memory_high": return `memory high on ${ev["workload"] === "host" ? ev["node"] : ev["workload"]}${
      typeof ev["memoryPct"] === "number" ? ` (${ev["memoryPct"]}%)` : ""}`;
    case "agent_silent": return `${ev["node"]} stopped reporting`;
    case "scheduled_job": return jobText(s.evidence as JobEvidence, true).replace(/, (last )?due .*$/, "");
    case "worker_crash": return crashText(s.evidence as CrashEvidence);
    case "schedule_removed": return scheduleText(s.evidence as ScheduleEvidence, true);
    default: return "";
  }
}

/** The worst problem, and how many others there are. */
function named(signals: readonly Symptom[]): string {
  const worst = [...signals].sort((a, b) => Number(b.active) - Number(a.active) || rank(b.severity) - rank(a.severity))[0];
  if (!worst) return "";
  return `${(headline(worst) || worst.check).replaceAll("`", "")}${signals.length > 1 ? ` (+${signals.length - 1} more)` : ""}`;
}
export const incidentTitle = (e: Of<"open">) => clip(`${displayName(e.service)}: ${named(e.signals) || `${e.severity} failure`}`, 200);

// ---------- links to the logs and traces around a problem ----------

const AROUND_MS = 30 * 60_000, LOOK_BACK_MS = 2 * 3_600_000;
/** What infra-agent sets on every log line and span: one name for all servers of a service. */
const SERVICE_ATTRIBUTE = "resource.service.name";
type Told = Of<"open"> | Of<"page">;

/** From half an hour before the first sign of the problem to half an hour after it was reported. */
function around(e: Told): { start: string; end: string } {
  const first = Math.max(Math.min(e.at, ...(e.signals ?? []).map((s) => s.at)) - AROUND_MS, e.at - LOOK_BACK_MS);
  return { start: new Date(first).toISOString(), end: new Date(e.at + AROUND_MS).toISOString() };
}

/** Links that open OneUptime's Logs and Traces pages on this service and time. `dashboard` is the project's address there.
 * A Worker logs to Cloudflare instead, in `account`. That link has no time or filter: Cloudflare documents neither. */
function links(e: Told, dashboard: string, account: string | undefined): string[] {
  const worker = workerOf(e.service);
  if (worker) return account ? [`[Worker logs](https://dash.cloudflare.com/${account}/workers/services/view/${worker}/production/observability)`] : [];
  const { start, end } = around(e);
  const url = (page: string, filter: Record<string, string>) =>
    `${dashboard}/${page}?${new URLSearchParams({ ...filter, range: "Custom", start, end })}`;
  return [`[Logs](${url("logs", { filters: JSON.stringify([[`attributes.${SERVICE_ATTRIBUTE}`, [e.service]]]) })})`,
    `[Traces](${url("traces", { search: `@${SERVICE_ATTRIBUTE}:${e.service}` })})`];
}

const FAILED_REQUESTS: ReadonlySet<string> = new Set(["http_5xx", "http_unavailable", "brand_unreachable"]);
/** Below the link to a Worker's logs: what to look for there. Only what holds for every Worker, or says for which it does. */
function logHints(e: Told, account: string | undefined): string[] {
  if (!workerOf(e.service) || !account) return [];
  const active = (e.signals ?? []).filter((s) => s.active);
  return [
    "Choose the time in the Worker logs: the link can't set it. Cloudflare keeps logs for up to 7 days, and only if logs are on for this Worker.",
    ...(active.some((s) => s.check === "worker_crash") ? ["For a crash, look for the error. The path is with it if the Worker also logs each request."] : []),
    ...(active.some((s) => FAILED_REQUESTS.has(s.check)) ? ["For failed requests, look for `server_failed`: sites on our web base write it with path and status."] : []),
  ];
}

/** OneUptime shows this query's logs on the page of the incident or alert that carries it, with tabs for the traces and
 * exceptions of the same service and time. */
export function telemetryQuery(e: Told) {
  if (workerOf(e.service)) return null;
  const { start, end } = around(e);
  return { telemetryType: "Log", metricViewData: null, telemetryQuery: {
    attributes: { [SERVICE_ATTRIBUTE]: e.service }, time: { _type: "InBetween", startValue: start, endValue: end } } };
}

export function incidentDescription(e: Of<"open">, marker: string, generation: string, dashboard: string, account?: string): string {
  const linked = links(e, dashboard, account);
  return [
    ...(linked.length ? [linked.join(" | "), ...logHints(e, account), ""] : []),
    `Grouped incident for ${code(displayName(e.service))}, opened by the infra monitoring coordinator at ${iso(e.at)} with severity **${e.severity}** (incident generation ${e.generation}).`,
    "",
    "Evidence:",
    ...(e.signals.length ? signalLines(e.signals) : ["- evidence missing"]),
    "",
    "Private timeline: internal notes only, no status page or subscriber notice. Paging uses linked notification alerts:",
    "acknowledge the alert you were paged for. Acknowledging or resolving this incident also stops them, within about a minute.",
    "",
    ...(e.pageId ? [`page: ${e.pageId}`] : []),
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
  clip(`${displayName(e.service)} (${e.severity}): ${named(e.signals ?? []) || "failure"}`, 200);

export function alertDescription(e: Of<"page">, incidentId: string, tag: string, marker: string, dashboard: string, account?: string): string {
  return [
    ...(e.signals?.length ? [...signalLines(e.signals), ""] : []),
    [`[Open the incident](${dashboard}/incidents/${incidentId})`, ...links(e, dashboard, account)].join(" | "),
    ...logHints(e, account),
    "",
    `Notification for OneUptime incident ${code(incidentId)} (${code(displayName(e.service))}), severity **${e.severity}**. Acknowledge to stop this notification's escalation; the incident timeline holds the evidence.`,
    "",
    `page: ${e.id}`,
    `Correlation: ${tag} ${marker}`,
  ].join("\n");
}
