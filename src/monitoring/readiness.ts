// Offline pilot gate. Pure: it reads a plain evidence object and returns advice. It performs no I/O, holds no
// credentials and has no way to change a service's mode; going live is only ever an explicit, reviewed per-service
// change to the data repo (see docs/monitoring-rollout.md).
//
// The gate fails closed. A measurement must be present, well-formed and passing. A missing, null, NaN, infinite,
// negative, wrongly typed or unreadable value is reported as a blocker, never treated as a pass.
import monitoringSchema from "../../schema/monitoring.schema.json" with { type: "json" };
import { compare, type ShadowCoverage, type ShadowRecord } from "./shadow-report.js";

/** Shadow time required of every pilot service before it can be reviewed for live mode. */
export const MIN_SHADOW_DAYS = 7;
/** Upper bound on pilot services, in either the expected set or the evidence. A pilot is a handful of services. */
export const MAX_PILOT_SERVICES = 32;

const SERVICE_NAME = new RegExp(monitoringSchema.definitions.domain.pattern);
const MIN_SHADOW_MS = MIN_SHADOW_DAYS * 86_400_000;
// Match SHADOW_GAP_LIMIT in the standalone monitoring-worker package.
const MAX_SHADOW_GAPS = 1_000;

export interface ComparisonWindow {
  /** UTC epoch milliseconds; the comparison covers [from, to). */
  from: number;
  to: number;
  reviewed: boolean | null;
}

export interface ExpectedService {
  service: string;
  environment: "prod" | "staging" | "internal";
}

type ShadowGap = Extract<ShadowRecord, { evidenceQuality: "unknown" }>;

/** The T16 store's measured span and all its unknown intervals from the same complete snapshot. */
export interface ServiceCoverage extends ShadowCoverage {
  /** Pass an empty list only if the snapshot recorded no gaps. Do not prefilter to a different comparison window. */
  gaps: readonly ShadowGap[];
}

/** A measurement and the configured limit it is judged against, in the same unit. `null` means not measured. */
export interface Limited {
  observed: number | null;
  limit: number | null;
}

/**
 * Footprint and load results for one node size, taken while it carried representative load. Report the worst value
 * seen across every pilot node of that size, not an average and not a single convenient node.
 */
export interface NodeEvidence {
  /** The node ran a workload representative of its service during the shadow window. */
  representativeLoad: boolean | null;
  agentMemoryMb: Limited;
  agentCpuPercent: Limited;
  recordingDiskMb: Limited;
  queueDepth: Limited;
  ingestKbPerMinute: Limited;
}

/** Verified on the selected pilot nodes. `null` means not checked. */
export interface HostChecks {
  bareUbuntuWithoutSwarm: boolean | null;
  dockerStartStop: boolean | null;
  /** A planned rolling change is told apart from a failed task being replaced. */
  plannedChangeVersusReplacement: boolean | null;
  nodeLocalOtlp: boolean | null;
  bridgeRestrictions: boolean | null;
  oomVersusUnknown: boolean | null;
  boundedLocalReplay: boolean | null;
  standardRedeploy: boolean | null;
  profileDoesNotRebuildApp: boolean | null;
}

/**
 * Standing prerequisites for any live decision. Each is true only when evidence exists that it holds; absence of
 * evidence, even for something believed done, is a blocker.
 */
export interface Prerequisites {
  releasePublished: boolean | null;
  installerTransportReal: boolean | null;
  workerTracePrivacy: boolean | null;
  djangoTracingIntegrated: boolean | null;
  requestStallFinishStream: boolean | null;
}

/** What one pilot service must show on its own. Another service's results never stand in for it. */
export interface ServiceEvidence {
  /** Must name one of `PilotEvidence.expectedServices`. */
  service: string;
  /** Whole days of shadow this service completed. */
  days: number | null;
  /** The service's owners reviewed every incident shadow recorded, and every outage it missed. */
  ownerReviewedDifferences: boolean | null;
  /** Raw T16 coverage and scoped gaps, never inferred from the absence of incidents. */
  coverage: ServiceCoverage | null;
}

/**
 * Everything the gate needs, for the whole pilot. Counts and fractions come from the private shadow comparison, the
 * coverage and resource measurements, version and rollback proof, and paging results from a throwaway test project
 * whose recipients agreed to be called. `null` always means unknown.
 */
export interface PilotEvidence {
  /**
   * The pilot services as approved before the pilot began. Non-empty. Take it from the approved pilot plan and never
   * from the results: a service that never started must still be listed here so that it blocks.
   */
  expectedServices: ExpectedService[];
  /** The same reviewed comparison window used to produce all service availability measurements. */
  comparisonWindow: ComparisonWindow;
  /** Exactly one entry per expected service. */
  services: ServiceEvidence[];

  nodes: { node512Mb: NodeEvidence; node1Gb: NodeEvidence };
  /** Outages or degradations caused by the agent, Worker or their install, across the pilot. A measured zero. */
  monitoringCausedOutages: number | null;
  /** Confirmed Critical outages that shadow did not flag, across the pilot. A measured zero. */
  missedConfirmedCritical: number | null;
  /** Pages triggered by replayed data, across the pilot. A measured zero. */
  replayTriggeredPages: number | null;
  /** Fraction of telemetry dropped, against the allowed fraction. */
  telemetryDrops: Limited;
  /** Pilot-wide unknown-data fraction and its limit. The same limit applies separately to each full service window. */
  uncertainData: Limited;

  apiShapesConfirmed: boolean | null;
  severityRouting: boolean | null;
  criticalCallPlaced: boolean | null;
  majorCallAfterFifteen: boolean | null;
  acknowledgeStopsPaging: boolean | null;
  telegramAckLink: boolean | null;
  cancelOnRecovery: boolean | null;
  minorNoRepeat: boolean | null;
  severityRaiseRepages: boolean | null;
  flapPromotion: boolean | null;
  idempotentNotes: boolean | null;
  singleTimeline: boolean | null;
  /** Previous agent and its matching config restored, service back in shadow (which pages nobody). */
  rollbackWorks: boolean | null;

  hostChecks: HostChecks;
  prerequisites: Prerequisites;
}

/** Advisory only. `ready` never switches anything to live. */
export interface Readiness {
  ready: boolean;
  blockers: string[];
}

type Reader = (path: string) => unknown;
/** A blocker: the name of the check, then why it blocks. The reason never repeats untrusted text. */
type Finding = readonly [label: string, reason: string];

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const count = (value: unknown): value is number => finite(value) && value >= 0;
const whole = (value: unknown): value is number => count(value) && Number.isSafeInteger(value);
const fraction = (value: unknown): value is number => count(value) && value <= 1;
const environmentName = (value: unknown): value is ExpectedService["environment"] =>
  value === "prod" || value === "staging" || value === "internal";

function judgeFlag(value: unknown, claim: string): string | null {
  if (value === true) return null;
  return value === false ? `${claim} (the evidence shows it does not)` : `${claim} (no evidence, which blocks)`;
}

function judgeZero(value: unknown, claim: string): string | null {
  if (value === 0) return null;
  return count(value) ? `${claim} (${value} observed)` : `${claim} (not measured, which blocks)`;
}

function judgeLimited(observed: unknown, limit: unknown, what: string, valid = count): string | null {
  if (!valid(observed)) return `${what} has no valid measurement, which blocks`;
  if (!valid(limit)) return `${what} has no valid configured limit, which blocks`;
  return observed <= limit ? null : `${what} ${observed} is over the configured limit ${limit}`;
}

function judgeDays(days: unknown): string | null {
  if (!whole(days)) return "the length of the shadow period was not measured in whole days, which blocks";
  return days >= MIN_SHADOW_DAYS ? null : `shadow ran ${days} days, at least ${MIN_SHADOW_DAYS} required`;
}

interface Check {
  readonly path: string;
  /** Returns why the value blocks, or null when it passes. */
  readonly judge: (read: Reader) => string | null;
}

const flag = (path: string, claim: string): Check => ({ path, judge: (read) => judgeFlag(read(path), claim) });
const zero = (path: string, claim: string): Check => ({ path, judge: (read) => judgeZero(read(path), claim) });
const limited = (path: string, what: string, valid = count): Check => ({
  path,
  judge: (read) => judgeLimited(read(`${path}.observed`), read(`${path}.limit`), what, valid),
});

function nodeChecks(size: "node512Mb" | "node1Gb", label: string): Check[] {
  const at = (field: string) => `nodes.${size}.${field}`;
  return [
    flag(at("representativeLoad"), `the ${label} node carried representative load during shadow`),
    limited(at("agentMemoryMb"), `agent memory in MB on the ${label} node`),
    limited(at("agentCpuPercent"), `agent CPU percent on the ${label} node`),
    limited(at("recordingDiskMb"), `local recording disk in MB on the ${label} node`),
    limited(at("queueDepth"), `agent queue depth on the ${label} node`),
    limited(at("ingestKbPerMinute"), `ingest in KB per minute from the ${label} node`),
  ];
}

const CHECKS: readonly Check[] = [
  ...nodeChecks("node512Mb", "512 MB"),
  ...nodeChecks("node1Gb", "1 GB"),
  zero("monitoringCausedOutages", "no outage was caused by monitoring"),
  zero("missedConfirmedCritical", "no confirmed Critical outage was missed"),
  zero("replayTriggeredPages", "no replayed data triggered a page"),
  limited("telemetryDrops", "the telemetry drop fraction", fraction),
  limited("uncertainData", "the fraction of minutes with uncertain data", fraction),

  flag("apiShapesConfirmed", "the installed OneUptime API shapes were confirmed"),
  flag("severityRouting", "paging is routed by severity"),
  flag("criticalCallPlaced", "a Critical incident places a call immediately"),
  flag("majorCallAfterFifteen", "an unacknowledged Major incident places a call after 15 minutes"),
  flag("acknowledgeStopsPaging", "acknowledging an incident stops further paging"),
  flag("telegramAckLink", "the Telegram acknowledge link works through Access"),
  flag("cancelOnRecovery", "a pending call is cancelled on recovery"),
  flag("minorNoRepeat", "a Minor incident is not repeated"),
  flag("severityRaiseRepages", "a genuine severity increase pages on the same incident"),
  flag("flapPromotion", "flapping promotes the existing incident to Critical"),
  flag("idempotentNotes", "retried notes are idempotent"),
  flag("singleTimeline", "one service outage produces a single incident timeline"),
  flag("rollbackWorks", "rollback restores the previous agent and its config, and puts the service back in shadow"),

  flag("hostChecks.bareUbuntuWithoutSwarm", "the agent works on a bare Ubuntu node without Swarm"),
  flag("hostChecks.dockerStartStop", "Docker start and stop are reported correctly"),
  flag("hostChecks.plannedChangeVersusReplacement", "a planned rolling change is told apart from a task replacement"),
  flag("hostChecks.nodeLocalOtlp", "node-local OTLP is reachable"),
  flag("hostChecks.bridgeRestrictions", "distinct bridge restrictions hold"),
  flag("hostChecks.oomVersusUnknown", "an OOM kill is told apart from an unknown exit"),
  flag("hostChecks.boundedLocalReplay", "local replay stays bounded"),
  flag("hostChecks.standardRedeploy", "a standard app redeploy works with the agent installed"),
  flag("hostChecks.profileDoesNotRebuildApp", "a monitoring profile change does not rebuild the app"),

  flag("prerequisites.releasePublished", "the agent release is published and verifiable"),
  flag("prerequisites.installerTransportReal", "the real installer transport exists and was exercised"),
  flag("prerequisites.workerTracePrivacy", "Worker trace privacy is settled"),
  flag("prerequisites.djangoTracingIntegrated", "the Django tracing integration is done"),
  flag("prerequisites.requestStallFinishStream", "request-stall detection has independent finish-stream proof"),
];

function comparisonWindow(read: Reader): Omit<ComparisonWindow, "reviewed"> | undefined {
  const from = read("comparisonWindow.from");
  const to = read("comparisonWindow.to");
  if (whole(from) && whole(to) && to - from >= MIN_SHADOW_MS && read("comparisonWindow.reviewed") === true) {
    return { from, to };
  }
}

function readShadowGaps(read: Reader, expected: ExpectedService): ShadowGap[] | undefined {
  const snapshot = read("coverage.gaps");
  if (!Array.isArray(snapshot)) return undefined;
  const length: unknown = Object.getOwnPropertyDescriptor(snapshot, "length")?.value;
  if (!whole(length) || length > MAX_SHADOW_GAPS) return undefined;
  const gaps: ShadowGap[] = [];
  for (let i = 0; i < length; i++) {
    const field = reader(Object.getOwnPropertyDescriptor(snapshot, i)?.value);
    const start = field("start");
    const end = field("end");
    if (field("service") !== expected.service || field("environment") !== expected.environment ||
        field("evidenceQuality") !== "unknown" || !whole(start) ||
        !(end === null || (whole(end) && end >= start))) return undefined;
    // Only scope and interval affect T16's gap calculation. Do not forward unrelated record data.
    gaps.push({ ...expected, start, end, evidenceQuality: "unknown", severity: null, wouldPage: false,
      generation: 0, legacyIncidentIds: [] });
  }
  return gaps;
}

function judgeCoverage(
  read: Reader,
  expected: ExpectedService,
  window: Omit<ComparisonWindow, "reviewed"> | undefined,
  limit: unknown,
): string | null {
  if (read("coverage.service") !== expected.service || read("coverage.environment") !== expected.environment) {
    return "no measured shadow coverage for this service and environment, which blocks";
  }
  const from = read("coverage.from");
  const through = read("coverage.through");
  if (!whole(from) || !whole(through) || through <= from) {
    return "shadow coverage is absent, invalid or zero, which blocks";
  }
  const gaps = readShadowGaps(read, expected);
  if (!gaps) return `the shadow gap list is missing, invalid, out of scope or exceeds ${MAX_SHADOW_GAPS} entries`;
  if (!window) return null; // The comparison window already blocks.

  const { availability, coverage, coveredMinutes } = compare(gaps, [], {
    window, coverage: [{ ...expected, from, through }],
  });
  if (coveredMinutes === null || coveredMinutes * 60_000 < MIN_SHADOW_MS) {
    return `less than ${MIN_SHADOW_DAYS} days of measured coverage in the comparison window`;
  }
  if (!fraction(coverage) || !fraction(availability) || availability === 0) {
    return "the comparison window has no verifiable usable coverage, which blocks";
  }
  // T16 reports availability within covered time; uncovered time also counts against the full window.
  const usableShare = coverage * availability;
  return fraction(limit) && usableShare < 1 - limit
    ? `the service's uncertain share of the comparison window (${1 - usableShare}) exceeds ${limit}`
    : null; // A missing or invalid limit is reported by the pilot-wide check.
}

/**
 * Judge every expected service on its own evidence. The expected set decides what must exist; the evidence only
 * answers for the services in it. A missing, duplicated or unexpected entry blocks rather than being skipped.
 */
function serviceFindings(read: Reader): Finding[] {
  const declared = read("expectedServices");
  if (!Array.isArray(declared) || declared.length === 0) {
    return [["expectedServices", "the pilot services were not declared, which blocks"]];
  }
  if (declared.length > MAX_PILOT_SERVICES) {
    return [["expectedServices", `more than ${MAX_PILOT_SERVICES} services declared, which blocks`]];
  }
  const entries = read("services");
  const evidence: unknown[] = Array.isArray(entries) ? entries : [];
  if (evidence.length > MAX_PILOT_SERVICES) {
    return [["services", `more than ${MAX_PILOT_SERVICES} evidence entries, which blocks`]];
  }

  const findings: Finding[] = [];
  const expected = new Map<string, ExpectedService>();
  for (let i = 0; i < declared.length; i++) {
    const name = read(`expectedServices.${i}.service`);
    const environment = read(`expectedServices.${i}.environment`);
    if (typeof name !== "string" || !SERVICE_NAME.test(name) || !environmentName(environment)) {
      findings.push([`expectedServices[${i}]`, "not a valid service name and environment, which blocks"]);
    } else if (expected.has(name)) {
      findings.push([`expectedServices[${i}]`, "listed more than once, which blocks"]);
    } else {
      expected.set(name, { service: name, environment });
    }
  }
  const window = comparisonWindow(read);
  if (!window) findings.push(["comparisonWindow", `a reviewed comparison window of at least ${MIN_SHADOW_DAYS} days is required`]);
  const uncertainLimit = read("uncertainData.limit");

  const byName = new Map<string, number[]>();
  const unnamed: Finding[] = [];
  for (let i = 0; i < evidence.length; i++) {
    const name = read(`services.${i}.service`);
    if (typeof name === "string" && SERVICE_NAME.test(name)) byName.set(name, [...(byName.get(name) ?? []), i]);
    else unnamed.push([`services[${i}]`, "evidence is not tied to a valid service name, which blocks"]);
  }

  for (const [name, identity] of expected) {
    const hits = byName.get(name) ?? [];
    const label = `services.${name}`;
    if (hits.length === 0) {
      findings.push([label, "no evidence for this expected service, which blocks"]);
    } else if (hits.length > 1) {
      findings.push([label, "more than one evidence entry, which blocks"]);
    } else {
      const at = (field: string) => read(`services.${hits[0]}.${field}`);
      const days = judgeDays(at("days"));
      if (days !== null) findings.push([`${label}.days`, days]);
      const review = judgeFlag(at("ownerReviewedDifferences"), "the service's owners reviewed the shadow incidents and any missed outage");
      if (review !== null) findings.push([`${label}.ownerReviewedDifferences`, review]);
      const coverage = judgeCoverage(at, identity, window, uncertainLimit);
      if (coverage !== null) findings.push([`${label}.coverage`, coverage]);
    }
  }
  for (const name of byName.keys()) {
    if (!expected.has(name)) findings.push([`services.${name}`, "evidence for a service that is not in the expected set, which blocks"]);
  }
  return [...findings, ...unnamed];
}

const INDEX = /^(0|[1-9][0-9]*)$/;

/** Read only explicit data properties; missing or inherited values and accessors are not measurements. */
function reader(root: unknown): Reader {
  return (path) => {
    let value: unknown = root;
    for (const key of path.split(".")) {
      if (typeof value !== "object" || value === null) return undefined;
      if (Array.isArray(value) && !INDEX.test(key)) return undefined;
      try {
        value = Object.getOwnPropertyDescriptor(value, key)?.value as unknown;
      } catch {
        return undefined;
      }
    }
    return value;
  };
}

/** Whether a pilot has the evidence to be reviewed for live mode. Any blocker, or any doubt, means not ready. */
export function readiness(evidence: PilotEvidence): Readiness {
  const blockers = new Set<string>();
  try {
    const read = reader(evidence);
    const findings = [...serviceFindings(read)];
    for (const check of CHECKS) {
      const reason = check.judge(read);
      if (reason !== null) findings.push([check.path, reason]);
    }
    for (const [label, reason] of findings) blockers.add(`${label}: ${reason}`);
  } catch {
    blockers.add("evidence: could not be evaluated, which blocks");
  }
  return { ready: blockers.size === 0, blockers: [...blockers] };
}
