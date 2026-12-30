// OneUptime delivery adapter for the incident coordinator (spec §§8–9, 16; docs/paging-compatibility.md).
//
// Route: one private incident per incident generation (the timeline: internal notes, severity, resolution) plus one
// linked notification alert per page effect (the paging source). The incident carries an on-call policy only when it
// opens as Minor, so nothing is paged twice. Both name the service's owners: OneUptime tells a record's owners what
// happens to it, and its project owners when it has none. Cancel resolves the page's alert; OneUptime owns every call, including Major's
// +15 call, which the Worker never schedules. Native incident paging is modelled but not used: an open incident has no
// operation that stops its ladder without closing the timeline.
//
// An incident ACK covers owned alerts open at the start of its provider state interval, not earlier recoveries,
// the incident's historical peak or future alerts. Alert history preserves that evidence after cleanup and eviction.
//
// Live writes are refused (the factory returns null, so the coordinator stays shadow-only) unless every capability
// below is "verified" for the installed OneUptime version. "upstream-source" only means the request shape was read
// from OneUptime's public source; it is not proof of behaviour.
import type { Provider, ProviderContext, ReceiptFromProvider } from "./coordinator.js";
import {
  alertDescription, alertTag, alertTitle, GENERATION_TAG, generationTag, incidentDescription, incidentMarker, incidentTitle,
  noteMarker, noteText, PAGE_LINE, pageMarker, telemetryQuery,
} from "./delivery-text.js";
import type { Effect } from "./episodes.js";
import { ID, OneUptimeClient, parseEndpoint, rowId, str, unwrap, type Endpoint, type Failure, type Fetch, type ListPage, type Result } from "./oneuptime.js";
import { rank } from "./signals.js";
import type { Severity } from "./types.js";

export type CapabilityStatus = "verified" | "upstream-source" | "unverified" | "unsupported";
export interface Capability { status: CapabilityStatus; note: string }

export const TIMELINE_CAPABILITIES = [
  "privateCreate", "noSubscriberNotice", "internalNote", "severityChange", "humanClosureRead", "incidentAckEvidence",
  "alertStateHistory", "resolve", "correlatedLookup",
] as const;
export const PAGING_CAPABILITIES = [
  "pageOnCreate", "ackRead", "cancelOnRecovery", "promotionPaging", "resolutionStopsLadder", "ownsDelayedCall",
] as const;
export const ALERT_CAPABILITIES = [
  ...PAGING_CAPABILITIES, "link", "noGrouping", "incidentAckStopsLadder", "incidentResolutionStopsLadder",
] as const;
export type TimelineCapability = (typeof TIMELINE_CAPABILITIES)[number];
export type PagingCapability = (typeof PAGING_CAPABILITIES)[number];
export type AlertCapability = (typeof ALERT_CAPABILITIES)[number];

export interface CapabilityRecord {
  /** The OneUptime version every "verified" entry was proven on by the separately authorised isolated test (T17). */
  verifiedVersion: string | null;
  timeline: Record<TimelineCapability, Capability>;
  /** Native incident paging. Recorded for comparison; this adapter never pages through the incident. */
  incident: Record<PagingCapability, Capability>;
  /** Linked notification alerts: the paging route this adapter implements. */
  alert: Record<AlertCapability, Capability>;
}

/**
 * Proven on 2026-12-23 on OneUptime 18.0.0, with this adapter, a key holding only the documented permissions, and real
 * messages and phone calls to one consenting person (docs/paging-compatibility.md, "What was proven"). Nothing reads
 * the installed version: whoever upgrades OneUptime sets ONEUPTIME_VERSION to the new one, which refuses live delivery
 * until the proof is repeated and verifiedVersion changes in a reviewed change.
 */
export const CAPABILITIES: CapabilityRecord = {
  verifiedVersion: "18.0.0",
  timeline: {
    privateCreate: { status: "verified", note: "An incident created without a policy, monitors, labels or owners paged nobody and got its created state from the server. OneUptime does tell the project owners of a record without owners." },
    noSubscriberNotice: { status: "verified", note: "isVisibleOnStatusPage=false and shouldStatusPageSubscribersBeNotifiedOnIncidentCreated=false stored as sent; subscriber notification recorded as skipped." },
    internalNote: { status: "verified", note: "The note is internal and notified nobody. A repeated delivery left exactly one note." },
    severityChange: { status: "verified", note: "The peak raised the incident from Major to Critical. It notified nobody and left the later ACK interval usable." },
    incidentAckEvidence: { status: "verified", note: "A person's ACK produced one open interval whose startsAt compares with the alerts' createdAt on the same server clock." },
    alertStateHistory: { status: "verified", note: "With no memory of earlier calls, the adapter still derived the ACK's Major coverage from history after that alert was resolved. Read budget on a very long incident not measured; an overrun holds." },
    humanClosureRead: { status: "verified", note: "A person's resolution and a person's deletion of the incident both read back as closed, and owned alerts were settled." },
    resolve: { status: "verified", note: "One state-timeline row to the resolved state resolved the incident. A repeat wrote nothing." },
    correlatedLookup: { status: "verified", note: "Search is a case-insensitive substring filter with an exact count. Every repeated create found the first one." },
  },
  incident: {
    pageOnCreate: { status: "upstream-source", note: "onCallDutyPolicies on create. Used only for an incident that opens as Minor, which messages once." },
    ackRead: { status: "unverified", note: "Native paging is unused. The linked-alert route uses incidentAckEvidence instead of the incident's peak severity." },
    cancelOnRecovery: { status: "unsupported", note: "No API operation stops an open incident's pending ladder without acknowledging or resolving the whole incident (spec §8 readiness gate)." },
    promotionPaging: { status: "unverified", note: "A severity edit is not known to re-page (spec §§8, 14)." },
    resolutionStopsLadder: { status: "unverified", note: "Coordinator assumption: a confirmed resolved receipt drops queued cancels as if resolution stops OneUptime's ladder." },
    ownsDelayedCall: { status: "unverified", note: "Major's +15 call from each person's incident-severity rule." },
  },
  alert: {
    pageOnCreate: { status: "verified", note: "Creating the alert ran its policy within a second." },
    ackRead: { status: "verified", note: "The Telegram acknowledge link moved the alert to an isAcknowledgedState state and ended its ladder. The adapter read an acknowledged alert back with its severity and page." },
    cancelOnRecovery: { status: "verified", note: "Resolving an alert ended its ladder: its pending call was never placed, while an untouched control alert called on time." },
    promotionPaging: { status: "verified", note: "A Critical alert messaged and called at once on an incident whose earlier Major alert was acknowledged and resolved." },
    resolutionStopsLadder: { status: "verified", note: "The adapter resolves every owned open alert before it reports resolved; see cancelOnRecovery." },
    ownsDelayedCall: { status: "verified", note: "OneUptime placed the call itself, at the delay in the person's alert-severity rule. Each person must set those rules." },
    link: { status: "verified", note: "POST /api/incident-alert exists. Each alert was linked once." },
    noGrouping: { status: "verified", note: "The project has no grouping, on-call or owner rules for alerts or incidents, and no episode was created. A rule added later is not detected." },
    incidentAckStopsLadder: { status: "verified", note: "OneUptime alone does not stop the alert. The adapter's sync does, on its next run (about a minute). Residual window: an incident ACK in roughly the last minute before the call." },
    incidentResolutionStopsLadder: { status: "verified", note: "OneUptime alone does not stop the alert. The adapter's sync does, on its next run; same residual window." },
  },
};

export type Readiness = { live: true; route: "linked-alert" } | { live: false; missing: string[] };

/** Live needs every timeline and linked-alert capability verified on exactly this version. */
export function readiness(record: CapabilityRecord, installedVersion: string | null): Readiness {
  const missing: string[] = [];
  if (!record.verifiedVersion || record.verifiedVersion !== installedVersion) missing.push("version");
  for (const k of TIMELINE_CAPABILITIES) if (record.timeline[k]?.status !== "verified") missing.push(`timeline.${k}`);
  for (const k of ALERT_CAPABILITIES) if (record.alert[k]?.status !== "verified") missing.push(`alert.${k}`);
  return missing.length ? { live: false, missing } : { live: true, route: "linked-alert" };
}

/**
 * Worker bindings, all private: origin, project and version are deploy-time data (never committed to the public repo
 * or a wrangler.jsonc var); the rest are secrets. Severity and policy IDs come from the coordinator's resolved routing.
 */
export interface OneUptimeEnv {
  /** Bare HTTPS origin of the OneUptime instance behind Cloudflare Access. Never taken from events. */
  ONEUPTIME_ORIGIN?: string | undefined;
  ONEUPTIME_PROJECT_ID?: string | undefined;
  /** The installed OneUptime version. Must equal the capability record's verifiedVersion. */
  ONEUPTIME_VERSION?: string | undefined;
  /** Secret: least-privilege project API key (incidents, notes, states, alerts, links only). */
  ONEUPTIME_API_KEY?: string | undefined;
  /** Secret: Cloudflare Access service token for the OneUptime origin. */
  ONEUPTIME_ACCESS_CLIENT_ID?: string | undefined;
  ONEUPTIME_ACCESS_CLIENT_SECRET?: string | undefined;
}

export type DeliveryCode =
  | "refused" | "request_failed" | "internal" | "hold_ambiguous" | "hold_unreliable" | "incident_unknown" | "incident_mismatch"
  | "incident_deleted" | "states_unusable" | "human_closure" | "incident_ack_covered" | "page_covered_by_ack" | "page_by_incident"
  | "cancel_nothing_sent" | "absent_after_quiet" | "link_pending" | "ack_cleanup_pending" | "owners_refused";
/** Redacted operational event: codes, statuses and local effect IDs only. Never headers or bodies. */
export interface DeliveryEvent { code: DeliveryCode; kind: Effect["kind"] | "sync"; effectId: string; failure?: Failure; status?: number }

export interface DeliveryOptions {
  fetch?: Fetch;
  now?: () => number;
  /** Defaults to CAPABILITIES. */
  capabilities?: CapabilityRecord;
  requestTimeoutMs?: number;
  /** Clamped by the client to BUDGET_MS (20 s). */
  budgetMs?: number;
  maxBytes?: number;
  /** Absence is certified only this long after the last possible write claim, never from the age of the effect. */
  quietMs?: number;
  log?: (event: DeliveryEvent) => void;
  /** Cloudflare account id, for the link to a Worker's logs. Without it there is no link. */
  account?: string | undefined;
}

/** Which incident generation a sync is for. */
export type SyncTarget = Pick<Effect, "service" | "generation" | "mode">;
export interface OneUptimeProvider extends Provider {
  /**
   * Live only, lookup-first and effect-free. Resolve owned alerts on human closure. For a human incident ACK, stop
   * only the unresolved ladders already present when it happened. No new evidence means no new coverage.
   * Writes nothing when nothing changed. null means disabled, inconclusive or no incident known.
   */
  sync(target: SyncTarget): Promise<ReceiptFromProvider | null>;
}
export type ProviderFactory = (context: ProviderContext) => OneUptimeProvider | null;

export const QUIET_MS = 60_000;
export const STATE_TTL_MS = 10 * 60_000;
/** More owned alerts than this on one incident cannot be read reliably in one request: hold. */
export const ALERT_LIMIT = 200;
/** Link repairs per call, after the effect's own work. */
const LINK_REPAIRS = 3;
const SEVERITIES: readonly Severity[] = ["critical", "major", "minor"];

interface Config { endpoint: Endpoint; version: string }

function configure(env: OneUptimeEnv): Config | string[] {
  const missing: string[] = [];
  const endpoint = parseEndpoint({ origin: env.ONEUPTIME_ORIGIN, projectId: env.ONEUPTIME_PROJECT_ID, apiKey: env.ONEUPTIME_API_KEY,
    accessClientId: env.ONEUPTIME_ACCESS_CLIENT_ID, accessClientSecret: env.ONEUPTIME_ACCESS_CLIENT_SECRET });
  if (!endpoint) missing.push("config.endpoint");
  const version = env.ONEUPTIME_VERSION;
  if (!version || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(version)) missing.push("config.version");
  return missing.length ? missing : { endpoint: endpoint!, version: version! };
}

/** For status reporting: why live delivery is refused, without contacting OneUptime. */
export function deliveryReadiness(env: OneUptimeEnv, record: CapabilityRecord = CAPABILITIES): Readiness {
  const config = configure(env);
  const r = readiness(record, Array.isArray(config) ? env.ONEUPTIME_VERSION ?? null : config.version);
  const missing = [...(Array.isArray(config) ? config : []), ...(r.live ? [] : r.missing)];
  return missing.length ? { live: false, missing } : { live: true, route: "linked-alert" };
}

/**
 * One resolved route per severity: T12's incident severity and on-call policy IDs plus the alert severity ID for the
 * notification alert, all from the same resolved-refs config (`ServiceConfig.routing[severity].alertSeverityId`).
 */
export interface ResolvedRoute { severityId: string; policyId: string; alertSeverityId: string }
export type ResolvedRouting = Record<Severity, ResolvedRoute>;

/** Fails closed: every ID present and URL-safe, incident and alert severity IDs each distinct across severities. */
export function resolvedRouting(routing: ProviderContext["routing"] | undefined): ResolvedRouting | null {
  if (!routing || typeof routing !== "object") return null;
  const out = {} as ResolvedRouting;
  for (const s of SEVERITIES) {
    const e = (routing as Record<string, unknown>)[s] as Partial<Record<keyof ResolvedRoute, unknown>> | undefined;
    if (!e || typeof e !== "object") return null;
    const { severityId, policyId, alertSeverityId } = e;
    if (![severityId, policyId, alertSeverityId].every((id) => typeof id === "string" && ID.test(id))) return null;
    out[s] = { severityId: severityId as string, policyId: policyId as string, alertSeverityId: alertSeverityId as string };
  }
  const distinct = (k: "severityId" | "alertSeverityId") => new Set(SEVERITIES.map((s) => out[s][k])).size === SEVERITIES.length;
  return distinct("severityId") && distinct("alertSeverityId") ? out : null;
}

interface StateSets { at: number; known: Set<string>; resolved: Set<string>; acknowledged: Set<string>; target: string }
interface Shared {
  config: Config;
  account: string | undefined;
  fetch: Fetch;
  now: () => number;
  quietMs: number;
  requestTimeoutMs: number | undefined;
  budgetMs: number | undefined;
  maxBytes: number | undefined;
  log: (event: DeliveryEvent) => void;
  cache: { incident?: StateSets; alert?: StateSets };
}

/**
 * The coordinator's provider(context) seam. Create once per Durable Object and call per claim. Returns null, so no
 * write can happen, unless config, secrets, resolved routing and the capability record all allow live delivery.
 */
export function createOneUptimeProvider(env: OneUptimeEnv, options: DeliveryOptions = {}): ProviderFactory {
  const config = configure(env);
  const record = options.capabilities ?? CAPABILITIES;
  const shared: Shared | null = Array.isArray(config) || !readiness(record, config.version).live ? null : {
    config,
    account: options.account,
    fetch: options.fetch ?? ((url, init) => fetch(url, init)),
    now: options.now ?? Date.now,
    quietMs: options.quietMs ?? QUIET_MS,
    requestTimeoutMs: options.requestTimeoutMs,
    budgetMs: options.budgetMs,
    maxBytes: options.maxBytes,
    log: (event) => {
      try {
        options.log?.(event);
      } catch { /* logging never affects delivery */ }
    },
    cache: {},
  };
  return (context) => {
    const routes = shared && resolvedRouting(context.routing);
    if (!shared || !routes) return null;
    if (context.effect && context.effect.mode !== "live") return null;
    // Share state metadata, never a mutable per-claim logger: late requests may overlap a new lease.
    const scoped = context.log ? { ...shared, log(event: DeliveryEvent) {
      shared.log(event);
      try { context.log?.(event); } catch { /* a diagnostic cannot change delivery */ }
    } } : shared;
    return new Delivery(scoped, context, routes);
  };
}

/** What one call works on: an effect, or a sync of one incident generation. */
interface Subject { kind: Effect["kind"] | "sync"; id: string; service: string; generation: number }

class Delivery implements OneUptimeProvider {
  constructor(private readonly s: Shared, private readonly ctx: ProviderContext, private readonly routes: ResolvedRouting) {}

  async deliver(effect: Effect): Promise<ReceiptFromProvider> {
    if (effect.mode !== "live" || (this.ctx.effect && this.ctx.effect.id !== effect.id)) {
      this.s.log({ code: "refused", kind: effect.kind, effectId: effect.id });
      return { disposition: "rejected" };
    }
    const attempt = new Attempt(this.s, this.ctx, this.routes, effect);
    try {
      return await attempt.deliver(effect);
    } catch (e) {
      return attempt.failed(e, "deliver") ?? { disposition: "rejected" };
    }
  }

  async reconcile(key: string): Promise<ReceiptFromProvider | null> {
    const effect = this.ctx.effect;
    if (!effect || effect.id !== key || effect.mode !== "live") return null;
    const attempt = new Attempt(this.s, this.ctx, this.routes, effect);
    try {
      return await attempt.reconcile(effect);
    } catch (e) {
      return attempt.failed(e, "reconcile");
    }
  }

  async sync(target: SyncTarget): Promise<ReceiptFromProvider | null> {
    if (target.mode !== "live") return null;
    const { service, generation } = target;
    if (!this.ctx.incidentId || typeof service !== "string" || !service || !Number.isSafeInteger(generation) || generation < 1) return null;
    const attempt = new Attempt(this.s, this.ctx, this.routes, { kind: "sync", id: `${service}:${generation}:sync`, service, generation });
    try {
      return await attempt.sync();
    } catch (e) {
      return attempt.failed(e, "reconcile");
    }
  }
}

class Halt {
  constructor(readonly code: DeliveryCode, readonly hold: boolean, readonly result?: Extract<Result<unknown>, { ok: false }>) {}
}
const held = (code: DeliveryCode) => new Halt(code, true);

type Of<K extends Effect["kind"]> = Extract<Effect, { kind: K }>;
type Ack = NonNullable<ReceiptFromProvider["ack"]>;
interface OwnedAlert { id: string; effectId: string; severity: Severity | null; state: string; createdAt: unknown }
/** `pageId`: the Minor page the incident made itself when it was created. */
interface IncidentView { id: string; resolved: boolean; ackState?: string; severity: Severity | null; pageId?: string | undefined }
interface Snapshot { inc: IncidentView; states: StateSets; alerts: OwnedAlert[] }
/** Incident ACK coverage comes from history, even after a recovery cancel resolved its target. */
interface View extends Snapshot { answered: OwnedAlert[]; ack?: Ack }

class Attempt {
  private readonly client: OneUptimeClient;

  constructor(private readonly s: Shared, private readonly ctx: ProviderContext, private readonly routes: ResolvedRouting,
    private readonly subject: Subject) {
    this.client = new OneUptimeClient(s.config.endpoint, { fetch: s.fetch, now: s.now, canWrite: ctx.canWrite,
      ...(s.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: s.requestTimeoutMs }),
      ...(s.budgetMs === undefined ? {} : { budgetMs: s.budgetMs }),
      ...(s.maxBytes === undefined ? {} : { maxBytes: s.maxBytes }) });
  }

  /** The project's address in OneUptime's dashboard. */
  private get dashboard(): string {
    const { origin, projectId } = this.s.config.endpoint;
    return `${origin}/dashboard/${projectId}`;
  }

  async deliver(e: Effect): Promise<ReceiptFromProvider> {
    switch (e.kind) {
      case "open": return this.open(e);
      case "note": return this.note(e);
      case "page": return this.page(e);
      case "cancel": return this.cancel(e, "deliver");
      case "resolve": return this.resolve();
    }
  }

  /** Lookups first. Absence is certified only after the quiet period. */
  async reconcile(e: Effect): Promise<ReceiptFromProvider | null> {
    // Even a slow empty response can only certify what was visible when the lookup began.
    const lookupAt = this.s.now();
    switch (e.kind) {
      case "open": {
        const found = await this.incidentsByMarker(await incidentMarker(e.service, e.generation, e.at));
        if (found.length > 1) throw held("hold_ambiguous");
        return found[0] ? this.confirmed(found[0]) : this.absent(lookupAt);
      }
      case "note": {
        const id = this.knownIncident();
        const n = await this.notesByMarker(id, await noteMarker(id, e.id));
        if (n > 1) throw held("hold_ambiguous");
        return n === 1 ? this.confirmed(id) : this.absent(lookupAt);
      }
      case "page": {
        const id = this.knownIncident();
        const alerts = await this.ownedAlerts(id);
        const mine = alerts.filter((a) => a.effectId === e.id);
        if (mine.length > 1) throw held("hold_ambiguous");
        if (!mine[0]) return this.absent(lookupAt);
        await this.repairLinks(id, [mine[0]]);
        return this.confirmed(id, { pageId: mine[0].id });
      }
      case "cancel": return this.cancel(e, "reconcile");
      case "resolve": {
        const v = await this.view();
        if (v.inc.resolved && v.alerts.every((a) => v.states.resolved.has(a.state))) return this.confirmed(v.inc.id, { resolved: true });
        return { disposition: "rejected" };
      }
    }
  }

  async sync(): Promise<ReceiptFromProvider> {
    const v = await this.view();
    const closed = await this.respectPerson(v);
    if (closed) return closed;
    return this.confirmed(v.inc.id, { ack: v.ack });
  }

  /** Converts a stop into a receipt. Once a write may have applied, only a later lookup can settle the effect. */
  failed(error: unknown, phase: "deliver" | "reconcile"): ReceiptFromProvider | null {
    const h = error instanceof Halt ? error : new Halt("internal", false);
    this.log(h.code, h.result);
    const retry = h.result?.retryAfterMs;
    if (this.client.maybeApplied || h.hold) return { disposition: "uncertain", retryAfterMs: Math.max(retry ?? 0, this.s.quietMs) };
    if (phase === "reconcile") return retry === undefined ? null : { disposition: "uncertain", retryAfterMs: retry };
    return retry === undefined ? { disposition: "rejected" } : { disposition: "rejected", retryAfterMs: retry };
  }

  /**
   * Creates an incident or alert owned by the service's owners. Owners never keep one from opening: when OneUptime
   * refuses the create (it then saved nothing), the same create goes out at once without them, and only an effect's
   * first claim names them at all, so whatever else kept that one from landing, the next is sent as if there were none.
   * A person who left the project or has not accepted the invitation is skipped by OneUptime itself.
   */
  private async createOwned(model: "incident" | "alert", data: Record<string, unknown>): Promise<Result<{ id: string }>> {
    const { owners, attempts = 1 } = this.ctx;
    if (owners?.length && attempts === 1) {
      const result = await this.client.create(model, data, owners);
      // Only OneUptime's own answer. A rate limit, a redirect, a lost claim or an unknown outcome stays what it is.
      if (result.ok || result.status === undefined || (result.failure !== "auth" && result.failure !== "refused")) return result;
      this.log("owners_refused", result);
    }
    return this.client.create(model, data);
  }

  // ---------- effects ----------

  private async open(e: Of<"open">): Promise<ReceiptFromProvider> {
    const marker = await incidentMarker(e.service, e.generation, e.at);
    // Look up before any create, so even a stray redelivery cannot open a second incident.
    const found = await this.incidentsByMarker(marker);
    if (found.length > 1) throw held("hold_ambiguous");
    if (found[0]) return this.confirmed(found[0]);
    const created = this.need(await this.createOwned("incident", {
      title: incidentTitle(e),
      description: incidentDescription(e, marker, await generationTag(e.service, e.generation), this.dashboard, this.s.account),
      telemetryQuery: telemetryQuery(e) ?? undefined,
      incidentSeverityId: this.routes[e.severity].severityId,
      declaredAt: new Date(e.at).toISOString(),
      isVisibleOnStatusPage: false,
      shouldStatusPageSubscribersBeNotifiedOnIncidentCreated: false,
      // The message then links to the incident. Above Minor an alert pages, because its pending call can be stopped.
      ...(e.pageId && e.severity === "minor" ? { onCallDutyPolicies: [{ _id: this.routes.minor.policyId }] } : {}),
    }));
    return this.confirmed(created.id);
  }

  private async note(e: Of<"note">): Promise<ReceiptFromProvider> {
    const v = await this.view();
    const closed = await this.respectPerson(v);
    if (closed) return closed;
    // The incident tracks the peak, independently of ACK coverage. Leave unrecognised severities alone.
    if (v.inc.severity && rank(e.peak) > rank(v.inc.severity)) {
      this.need(await this.client.update("incident", v.inc.id, { incidentSeverityId: this.routes[e.peak].severityId }));
    }
    const marker = await noteMarker(v.inc.id, e.id);
    const existing = await this.notesByMarker(v.inc.id, marker);
    if (existing > 1) throw held("hold_ambiguous");
    if (existing === 0) this.need(await this.client.create("incidentInternalNote", { incidentId: v.inc.id, note: noteText(e, marker) }));
    await this.repairLinks(v.inc.id, v.alerts);
    return this.confirmed(v.inc.id, { ack: v.ack });
  }

  private async page(e: Of<"page">): Promise<ReceiptFromProvider> {
    const v = await this.view();
    const { ack } = v;
    const covered = ack && rank(ack.severity) >= rank(e.severity);
    const mine = v.alerts.filter((a) => a.effectId === e.id);
    // An uncovered page goes first, before cleanup can use up the request budget or fail.
    if (v.inc.resolved || covered || mine.length) {
      const closed = await this.respectPerson(v);
      if (closed) return closed;
    }
    if (mine.length > 1) throw held("hold_ambiguous");
    if (mine[0]) {
      await this.repairLinks(v.inc.id, v.alerts);
      return this.confirmed(v.inc.id, { pageId: mine[0].id, ack });
    }
    // OneUptime's ACK, of an alert or of the incident, is authoritative: a covered severity is not paged again.
    if (covered) {
      this.log("page_covered_by_ack");
      return this.confirmed(v.inc.id, { ack });
    }
    if (v.inc.pageId === e.id) {
      this.log("page_by_incident");
      return this.confirmed(v.inc.id, { ack });
    }
    const tag = await alertTag(v.inc.id);
    const marker = await pageMarker(v.inc.id, e.id);
    // The only paging source. callAt is descriptive: OneUptime's rules place Major's +15 call, never the Worker.
    const created = this.need(await this.createOwned("alert", {
      title: alertTitle(e),
      description: alertDescription(e, v.inc.id, tag, marker, this.dashboard, this.s.account),
      telemetryQuery: telemetryQuery(e) ?? undefined,
      alertSeverityId: this.routes[e.severity].alertSeverityId,
      onCallDutyPolicies: [{ _id: this.routes[e.severity].policyId }],
    }));
    // A failure here must not obscure a successfully created page. The next sync retries any older ladders.
    try {
      await this.stopAnswered(v);
    } catch (error) {
      this.log("ack_cleanup_pending", error instanceof Halt ? error.result : undefined);
    }
    // The alert exists and is paging: confirm it now, so its cancel can follow. A missing link is repaired later.
    const link = await this.client.create("incidentAlert", { incidentId: v.inc.id, alertId: created.id });
    if (!link.ok) this.log("link_pending", link);
    return this.confirmed(v.inc.id, { pageId: created.id, ack });
  }

  private async cancel(e: Of<"cancel">, phase: "deliver" | "reconcile"): Promise<ReceiptFromProvider> {
    const snapshot = await this.snapshot();
    const { inc, states, alerts } = snapshot;
    const matches = this.matches(alerts, e.notificationId);
    if (matches.some((a) => !states.known.has(a.state))) throw held("hold_unreliable");
    const pending = matches.filter((a) => !stopped(a, states));
    if (phase === "reconcile") {
      // Read only. If the write didn't land, allow a retry without waiting for optional history.
      if (pending.length || (inc.resolved && alerts.some((a) => !states.resolved.has(a.state)))) return { disposition: "rejected" };
    } else {
      // Recovery authorises these stops independently of any ACK. Spend the write budget here first.
      if (!matches.length) this.log("cancel_nothing_sent");
      for (const a of pending) await this.resolveAlert(a, states);
    }
    // resolveAlert updates the snapshot, so history checks see the new state and cleanup won't write twice.
    const v = await this.view(snapshot);
    if (phase === "reconcile") return this.confirmed(inc.id, { ack: v.ack, resolved: inc.resolved });
    const closed = await this.respectPerson(v);
    if (closed) return closed;
    await this.repairLinks(inc.id, alerts);
    return this.confirmed(inc.id, { ack: v.ack });
  }

  private async resolve(): Promise<ReceiptFromProvider> {
    const v = await this.view();
    for (const a of v.alerts) if (!v.states.resolved.has(a.state)) await this.resolveAlert(a, v.states);
    if (!v.inc.resolved) {
      const incidentStates = await this.states("incident");
      this.need(await this.client.create("incidentStateTimeline", { incidentId: v.inc.id, incidentStateId: incidentStates.target,
        shouldStatusPageSubscribersBeNotified: false }));
    }
    await this.repairLinks(v.inc.id, v.alerts);
    return this.confirmed(v.inc.id, { resolved: true });
  }

  /**
   * A person acted on the incident. Resolved (or deleted): stop every owned ladder and report the closure, writing
   * nothing to the incident. Acknowledged: stop only the answered ladders. Returns the closure receipt or null.
   */
  private async respectPerson(v: View): Promise<ReceiptFromProvider | null> {
    if (v.inc.resolved) {
      this.log("human_closure");
      for (const a of v.alerts) if (!v.states.resolved.has(a.state)) await this.resolveAlert(a, v.states);
      return this.confirmed(v.inc.id, { resolved: true });
    }
    await this.stopAnswered(v);
    return null;
  }

  private async stopAnswered(v: View) {
    const pending = v.answered.filter((a) => !stopped(a, v.states));
    if (pending.length) this.log("incident_ack_covered");
    for (const a of pending) await this.resolveAlert(a, v.states);
  }

  private async resolveAlert(a: OwnedAlert, states: StateSets) {
    this.need(await this.client.create("alertStateTimeline", { alertId: a.id, alertStateId: states.target }));
    a.state = states.target;
  }

  /** Best effort, after the call's own work: link owned alerts a failed earlier link left out. Never changes the receipt. */
  private async repairLinks(incidentId: string, alerts: OwnedAlert[]) {
    if (!alerts.length) return;
    try {
      const page = this.need(await this.client.list("incidentAlert", { incidentId }, { _id: true, incidentId: true, alertId: true }, ALERT_LIMIT));
      if (page.count > page.rows.length) throw held("hold_unreliable");
      const linked = new Set(page.rows.filter((r) => str(r["incidentId"]) === incidentId).map((r) => str(r["alertId"])));
      for (const a of alerts.filter((x) => !linked.has(x.id)).slice(0, LINK_REPAIRS)) {
        this.need(await this.client.create("incidentAlert", { incidentId, alertId: a.id }));
      }
    } catch (e) {
      this.log("link_pending", e instanceof Halt ? e.result : undefined);
    }
  }

  // ---------- reads ----------

  private knownIncident(): string {
    const id = this.ctx.incidentId;
    if (!id || !ID.test(id)) throw new Halt("incident_unknown", false);
    return id;
  }

  private async snapshot(): Promise<Snapshot> {
    const inc = await this.incident();
    const states = await this.states("alert");
    const alerts = await this.ownedAlerts(inc.id);
    // A closed incident alone cannot prove the linked ladder stopped if Search lost its known alert.
    if (this.ctx.pageId && !alerts.some((a) => a.id === this.ctx.pageId && a.effectId === this.ctx.notificationId)) {
      throw held("hold_unreliable");
    }
    return { inc, states, alerts };
  }

  private async view(snapshot?: Snapshot): Promise<View> {
    const { inc, states, alerts } = snapshot ?? await this.snapshot();
    const unresolved = alerts.filter((a) => !states.resolved.has(a.state));
    const answered: OwnedAlert[] = [];
    if (!inc.resolved && inc.ackState && alerts.length && this.subject.kind !== "resolve") {
      // The previous Worker may have resolved the answered ladder and lost the receipt. Reconstruct coverage at
      // the ACK instant, even for an alert resolved now. Never infer it merely from an earlier creation time.
      try {
        const ackAt = await this.ackStartedAt(inc.id, inc.ackState);
        for (const a of alerts) {
          const createdAt = serverTime(a.createdAt);
          if (createdAt === ackAt || !a.severity) throw held("hold_unreliable");
          if (createdAt < ackAt && await this.openAtAck(a, states, ackAt)) answered.push(a);
        }
      } catch (error) {
        // The recovery target is already stopped. Discard partial incident ACK evidence rather than guessing
        // from the history that fit. Provider backoff still takes precedence.
        if (this.subject.kind !== "cancel" || !(error instanceof Halt) || error.result?.retryAfterMs !== undefined) throw error;
        answered.length = 0;
        this.log(error.code, error.result);
      }
    }
    // An ACK of an incident that sent the Minor message itself answers at least that.
    const own: Ack | undefined = !inc.resolved && inc.ackState && inc.pageId ? { severity: "minor" } : undefined;
    return { inc, states, alerts, answered, ack: coverage(unresolved, states, answered) ?? own };
  }

  private async ackStartedAt(incidentId: string, incidentStateId: string): Promise<number> {
    const page = this.need(await this.client.list("incidentStateTimeline", { incidentId, incidentStateId },
      { _id: true, incidentId: true, incidentStateId: true, startsAt: true, endsAt: true }, 100));
    if (page.count !== page.rows.length || page.rows.some((r) => !rowId(r) || str(r.incidentId) !== incidentId ||
        str(r.incidentStateId) !== incidentStateId || r.endsAt === undefined)) throw held("hold_unreliable");
    const open = page.rows.filter((r) => unwrap(r.endsAt) === null);
    if (open.length !== 1) throw held("hold_unreliable");
    return serverTime(open[0]!.startsAt);
  }

  /** Only a non-resolved interval strictly containing the incident ACK proves coverage. A concurrent edit, a
   * transition tied with the ACK, or a gap in history must not turn an earlier recovery into an acknowledgement. */
  private async openAtAck(alert: OwnedAlert, states: StateSets, ackAt: number): Promise<boolean> {
    const page = this.need(await this.client.list("alertStateTimeline", { alertId: alert.id },
      { _id: true, alertId: true, alertStateId: true, startsAt: true, endsAt: true }, 100));
    if (page.count !== page.rows.length || !page.count) throw held("hold_unreliable");
    const intervals = page.rows.map((r) => {
      const state = str(r.alertStateId);
      if (!rowId(r) || str(r.alertId) !== alert.id || !state || !states.known.has(state)) throw held("hold_unreliable");
      const start = serverTime(r.startsAt);
      const end = unwrap(r.endsAt) === null ? Infinity : serverTime(r.endsAt);
      if (start >= end || start === ackAt || end === ackAt) throw held("hold_unreliable");
      return { start, end, state };
    }).sort((a, b) => a.start - b.start);
    const current = intervals.at(-1)!;
    if (current.end !== Infinity || current.state !== alert.state) throw held("hold_unreliable");
    for (let i = 1; i < intervals.length; i++) {
      const prev = intervals[i - 1]!, next = intervals[i]!;
      // The adapter never reopens an alert. Don't let an old ACK stop a manually restarted ladder.
      if (prev.end !== next.start || (states.resolved.has(prev.state) && !states.resolved.has(next.state))) {
        throw held("hold_unreliable");
      }
    }
    const then = intervals.find(({ start, end }) => start < ackAt && ackAt < end);
    if (!then) throw held("hold_unreliable");
    return !states.resolved.has(then.state);
  }

  private async incident(): Promise<IncidentView> {
    const id = this.knownIncident();
    const page = this.need(await this.client.list("incident", { _id: id },
      { _id: true, currentIncidentStateId: true, incidentSeverityId: true, description: true }, 2));
    const row = page.rows[0];
    if (page.count !== page.rows.length || page.rows.length > 1 || (row && rowId(row) !== id)) throw new Halt("incident_unknown", false);
    // A stale link must not close another generation. Even after a deletion our local page ID still names its generation.
    const { service, generation } = this.subject;
    const text = (str(row?.description) ?? "").toLowerCase();
    if ((this.ctx.notificationId && !this.ctx.notificationId.startsWith(`${service}:${generation}:`)) ||
        (GENERATION_TAG.test(text) && !text.includes(await generationTag(service, generation)))) throw held("incident_mismatch");
    if (!row) {
      this.log("incident_deleted");
      return { id, resolved: true, severity: null };
    }
    const states = await this.states("incident");
    const state = str(row["currentIncidentStateId"]) ?? "";
    const severityId = str(row["incidentSeverityId"]);
    return { id, resolved: states.resolved.has(state), ackState: states.acknowledged.has(state) ? state : undefined,
      severity: SEVERITIES.find((s) => this.routes[s].severityId === severityId) ?? null,
      pageId: PAGE_LINE.exec(str(row.description) ?? "")?.[1] };
  }

  private async states(kind: "incident" | "alert"): Promise<StateSets> {
    const cached = this.s.cache[kind];
    const now = this.s.now();
    if (cached && now >= cached.at && now - cached.at < STATE_TTL_MS) return cached;
    const page = this.need(await this.client.list(kind === "incident" ? "incidentState" : "alertState", {},
      { _id: true, isResolvedState: true, isAcknowledgedState: true, isArchived: true }, 100));
    if (page.count > page.rows.length) throw new Halt("states_unusable", false);
    const known = new Set<string>(), resolved = new Set<string>(), acknowledged = new Set<string>(), targets: string[] = [];
    for (const r of page.rows) {
      const id = rowId(r);
      if (!id) throw new Halt("states_unusable", false);
      if (typeof unwrap(r["isResolvedState"]) === "boolean") known.add(id);
      if (unwrap(r["isResolvedState"]) === true) {
        resolved.add(id);
        if (unwrap(r["isArchived"]) !== true) targets.push(id);
      }
      if (unwrap(r["isAcknowledgedState"]) === true) acknowledged.add(id);
    }
    if (targets.length !== 1) throw new Halt("states_unusable", false);
    const sets = { at: now, known, resolved, acknowledged, target: targets[0]! };
    this.s.cache[kind] = sets;
    return sets;
  }

  /** Every returned row must carry the marker and the page must be complete, or the lookup is unreliable. */
  private owned(page: ListPage, field: string, marker: string) {
    if (page.count > page.rows.length) throw held("hold_unreliable");
    for (const r of page.rows) {
      const text = str(r[field]);
      if (!rowId(r) || !text || !text.toLowerCase().includes(marker)) throw held("hold_unreliable");
    }
    return page.rows;
  }

  private async incidentsByMarker(marker: string): Promise<string[]> {
    const page = this.need(await this.client.list("incident", { description: { _type: "Search", value: marker } }, { _id: true, description: true }, 10));
    return this.owned(page, "description", marker).map((r) => rowId(r)!);
  }

  private async notesByMarker(incidentId: string, marker: string): Promise<number> {
    const page = this.need(await this.client.list("incidentInternalNote", { incidentId, note: { _type: "Search", value: marker } },
      { _id: true, incidentId: true, note: true }, 10));
    const rows = this.owned(page, "note", marker);
    if (rows.some((r) => str(r["incidentId"]) !== undefined && str(r["incidentId"]) !== incidentId)) throw held("hold_unreliable");
    return rows.length;
  }

  private async ownedAlerts(incidentId: string): Promise<OwnedAlert[]> {
    const tag = await alertTag(incidentId);
    const page = this.need(await this.client.list("alert", { description: { _type: "Search", value: tag } },
      { _id: true, description: true, currentAlertStateId: true, alertSeverityId: true }, ALERT_LIMIT));
    const out: OwnedAlert[] = [];
    for (const r of this.owned(page, "description", tag)) {
      const text = str(r["description"])!;
      const effectId = PAGE_LINE.exec(text)?.[1];
      if (!effectId || !text.includes(await pageMarker(incidentId, effectId))) throw held("hold_unreliable");
      const severityId = str(r["alertSeverityId"]);
      out.push({ id: rowId(r)!, effectId, createdAt: r.createdAt, state: str(r["currentAlertStateId"]) ?? "",
        severity: SEVERITIES.find((s) => this.routes[s].alertSeverityId === severityId) ?? null });
    }
    return out;
  }

  /** This page's verified alerts. The coordinator knows which alert the page created: the lookup must include it. */
  private matches(alerts: OwnedAlert[], notificationId: string): OwnedAlert[] {
    const matches = alerts.filter((a) => a.effectId === notificationId);
    const known = this.ctx.notificationId === notificationId ? this.ctx.pageId : undefined;
    if (known && !matches.some((a) => a.id === known)) throw held("hold_unreliable");
    return matches;
  }

  // ---------- helpers ----------

  private absent(lookupAt: number): ReceiptFromProvider {
    const claim = this.ctx.lastWriteAt;
    if (claim === undefined) return { disposition: "uncertain", retryAfterMs: this.s.quietMs };
    const deadline = claim + this.s.quietMs;
    if (lookupAt >= deadline) {
      this.log("absent_after_quiet");
      return { disposition: "rejected" };
    }
    return { disposition: "uncertain", retryAfterMs: Math.max(0, deadline - this.s.now()) };
  }

  private confirmed(incidentId: string, extra: { pageId?: string; ack?: Ack | undefined; resolved?: boolean } = {}): ReceiptFromProvider {
    const r: ReceiptFromProvider = { disposition: "confirmed", incidentId };
    if (extra.pageId) r.pageId = extra.pageId;
    if (extra.ack) r.ack = extra.ack;
    if (extra.resolved) r.resolved = true;
    return r;
  }

  private need<T>(result: Result<T>): T {
    if (result.ok) return result.value;
    throw new Halt("request_failed", false, result);
  }

  private log(code: DeliveryCode, result?: Extract<Result<unknown>, { ok: false }>) {
    const event: DeliveryEvent = { code, kind: this.subject.kind, effectId: this.subject.id };
    if (result) {
      event.failure = result.failure;
      if (result.status !== undefined) event.status = result.status;
    }
    this.s.log(event);
  }
}

const stopped = (a: OwnedAlert, states: StateSets) => states.resolved.has(a.state) || states.acknowledged.has(a.state);

/** No local timestamps or guessed ordering if the installed build doesn't supply comparable provider times. */
function serverTime(raw: unknown): number {
  const text = str(raw);
  if (!text || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(text)) throw held("hold_unreliable");
  const at = Date.parse(text);
  if (!Number.isFinite(at) || new Date(at).toISOString() !== text) throw held("hold_unreliable");
  return at;
}

/** Alert ACKs are page-specific; an incident ACK covers the highest page open at that instant. */
function coverage(unresolved: OwnedAlert[], states: StateSets, answered: OwnedAlert[]): Ack | undefined {
  let best: Ack | undefined;
  for (const a of unresolved) {
    if (a.severity && states.acknowledged.has(a.state) && rank(a.severity) > rank(best?.severity ?? null)) {
      best = { severity: a.severity, notificationId: a.effectId };
    }
  }
  for (const a of answered) {
    if (a.severity && rank(a.severity) > rank(best?.severity ?? null)) best = { severity: a.severity };
  }
  return best;
}
