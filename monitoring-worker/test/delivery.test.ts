import { describe, expect, it, vi } from "vitest";
import fixture from "./fixtures/oneuptime.json" with { type: "json" };
import type { ProviderContext, ReceiptFromProvider } from "../src/coordinator.js";
import {
  CAPABILITIES, createOneUptimeProvider, deliveryReadiness, type CapabilityRecord, type DeliveryEvent, type DeliveryOptions,
  type OneUptimeEnv,
} from "../src/delivery.js";
import { noteText } from "../src/delivery-text.js";
import { acknowledge, initialState, reduce, type Effect } from "../src/episodes.js";
import type { Fetch } from "../src/oneuptime.js";
import type { Links } from "../src/storage.js";
import type { Severity } from "../src/types.js";

// A synthetic in-memory OneUptime. Its paging model (a Major alert calls at +15 unless acknowledged or
// resolved first; a Critical alert calls at once) is the ASSUMED behaviour that the capability record
// must prove on the installed build. Passing here cannot prove that real calls stop.
const SERVICE = fixture.service;
const ORIGIN = fixture.env.ONEUPTIME_ORIGIN;
const SECRETS = [fixture.env.ONEUPTIME_API_KEY, fixture.env.ONEUPTIME_ACCESS_CLIENT_ID, fixture.env.ONEUPTIME_ACCESS_CLIENT_SECRET];
const ROUTING = fixture.routing as ProviderContext["routing"];
const T0 = Date.UTC(2026, 11, 18, 10, 0, 0);
const MINUTE = 60_000;
const QUIET = 60_000;

type Row = Record<string, unknown> & { _id: string };
type Mode = "hang" | "commit-then-hang" | "commit-then-break" | (() => Response);
/** `after` lets that many matching requests through before the fault applies. */
interface Fault { method: string; path: string; mode: Mode; times: number; after: number }

const hang = (signal?: AbortSignal | null) => new Promise<Response>((_, reject) =>
  signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
/** A 2xx whose body stream errors after the first chunk, as when a connection resets mid-body. */
const broken = (status = 201) => new Response(new ReadableStream<Uint8Array>({
  start(c) { c.enqueue(new TextEncoder().encode("{\"_id\":\"")); },
  pull(c) { c.error(new TypeError("connection reset")); },
}), { status, headers: { "content-type": "application/json" } });
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

class FakeOneUptime {
  now = T0;
  requests: { method: string; path: string; body: { data?: Row; query?: Record<string, unknown>; miscDataProps?: { ownerUsers?: string[] } } | undefined }[] = [];
  incidents: Row[] = [];
  notes: Row[] = [];
  alerts: Row[] = [];
  links: Row[] = [];
  incidentTimeline: Row[] = [];
  alertTimeline: Row[] = []; // explicit timeline writes only
  alertHistory: Row[] = []; // provider history including the initial created state
  unexpected: string[] = [];
  faults: Fault[] = [];
  /** Simulates a build that silently ignores the Search filter. */
  ignoreSearch = false;
  private sequence: Record<string, number> = {};
  private stateChanges: Record<string, { at: number; state: string }[]> = {};

  get creates() { return this.requests.filter((r) => r.method === "POST" && r.path === "/api/incident").length; }
  get incidentIds() { return this.incidents.map((i) => i._id); }
  writes() { return this.requests.filter((r) => r.method !== "POST" || !r.path.endsWith("/get-list")); }
  fail(method: string, path: string, mode: Mode, times = 1, after = 0) { this.faults.push({ method, path, mode, times, after }); }

  fetch: Fetch = async (url, init) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    this.requests.push({ method, path: u.pathname, body });
    if (u.origin !== ORIGIN || init.redirect !== "manual") { this.unexpected.push(url); throw new Error("unexpected destination"); }
    const h = new Headers(init.headers);
    if (h.get("ApiKey") !== SECRETS[0] || h.get("CF-Access-Client-Id") !== SECRETS[1] || h.get("CF-Access-Client-Secret") !== SECRETS[2]) {
      return new Response("<html>login</html>", { status: 403, headers: { "content-type": "text/html" } });
    }
    let fault = this.faults.find((f) => f.method === method && f.path === u.pathname && f.times > 0);
    if (fault && fault.after > 0) {
      fault.after--;
      fault = undefined;
    }
    if (fault) fault.times--;
    if (fault?.mode === "hang") return hang(init.signal);
    if (fault && typeof fault.mode === "function") return fault.mode();
    const response = this.route(method, u, body);
    if (fault?.mode === "commit-then-hang") return hang(init.signal);
    if (fault?.mode === "commit-then-break") return broken(response.status);
    return response;
  };

  private id(prefix: string) { return `${prefix}${this.sequence[prefix] = (this.sequence[prefix] ?? 0) + 1}`; }
  private table(model: string): Row[] | undefined {
    return ({
      "incident": this.incidents, "incident-internal-note": this.notes, "alert": this.alerts, "incident-alert": this.links,
      "incident-state": fixture.incidentStates as Row[], "alert-state": fixture.alertStates as Row[],
      "incident-state-timeline": this.incidentTimeline, "alert-state-timeline": this.alertHistory,
    } as Record<string, Row[]>)[model];
  }

  private route(method: string, u: URL, body: { data?: Row; query?: Record<string, unknown>; select?: Record<string, boolean> } | undefined): Response {
    const list = /^\/api\/([a-z-]+)\/get-list$/.exec(u.pathname);
    const create = /^\/api\/([a-z-]+)$/.exec(u.pathname);
    const update = /^\/api\/([a-z-]+)\/([A-Za-z0-9-]+)$/.exec(u.pathname);
    if (method === "POST" && list && this.table(list[1]!)) {
      let rows = this.table(list[1]!)!;
      for (const [key, value] of Object.entries(body?.query ?? {})) {
        if (value && typeof value === "object" && (value as { _type?: string })._type === "Search") {
          const needle = String((value as { value: unknown }).value).toLowerCase();
          if (!this.ignoreSearch) rows = rows.filter((r) => String(r[key] ?? "").toLowerCase().includes(needle));
        } else rows = rows.filter((r) => r[key] === value);
      }
      const limit = Number(u.searchParams.get("limit") ?? 10);
      const pick = (r: Row) => Object.fromEntries(Object.keys(body?.select ?? {}).filter((k) => k in r).map((k) => [k, r[k]]));
      return json({ count: rows.length, skip: 0, limit, data: rows.slice(0, limit).map(pick) });
    }
    if (method === "POST" && create) {
      const data: Record<string, unknown> = body?.data ?? {};
      const at = new Date(this.now).toISOString();
      switch (create[1]) {
        case "incident": { const row = { ...data, _id: this.id("i"), currentIncidentStateId: "istate-created", createdAt: at }; this.incidents.push(row); return json(row); }
        case "incident-internal-note": { const row = { ...data, _id: this.id("n"), createdAt: at }; this.notes.push(row); return json(row); }
        case "alert": {
          const row = { ...data, _id: this.id("a"), currentAlertStateId: "astate-created", createdAt: at, createdAtMs: this.now };
          this.alerts.push(row);
          this.recordState(row._id, row.currentAlertStateId);
          return json(row);
        }
        case "incident-alert": { const row = { ...data, _id: this.id("l"), createdAt: at }; this.links.push(row); return json(row); }
        case "incident-state-timeline": {
          const row = { ...data, _id: this.id("t"), createdAt: at };
          this.incidentTimeline.push(row);
          this.incidents.find((i) => i._id === data.incidentId)!.currentIncidentStateId = data.incidentStateId;
          return json(row);
        }
        case "alert-state-timeline": {
          const row = { ...data, _id: this.id("s"), createdAt: at };
          this.alertTimeline.push(row);
          this.setAlertState(String(data.alertId), String(data.alertStateId));
          return json(row);
        }
      }
    }
    if (method === "PUT" && update && update[1] === "incident") {
      const row = this.incidents.find((i) => i._id === update[2]);
      if (!row) return json({ message: "not found" }, 404);
      Object.assign(row, body?.data ?? {});
      return json({});
    }
    this.unexpected.push(`${method} ${u.pathname}`);
    return json({ message: "unknown route" }, 404);
  }

  private recordState(alertId: string, alertStateId: string) {
    const at = new Date(this.now).toISOString();
    const previous = this.alertHistory.find((r) => r.alertId === alertId && r.endsAt === null);
    if (previous) previous.endsAt = at;
    this.alertHistory.push({ _id: this.id("history"), alertId, alertStateId, startsAt: at, endsAt: null, createdAt: at });
  }

  private setAlertState(id: string, state: string) {
    this.recordState(id, state);
    this.alerts.find((a) => a._id === id)!.currentAlertStateId = state;
    (this.stateChanges[id] ??= []).push({ at: this.now, state });
  }
  humanAcknowledgesAlert(id: string) { this.setAlertState(id, "astate-ack"); }
  humanReopensAlert(id: string) { this.setAlertState(id, "astate-created"); }
  humanResolvesIncident(id: string) { this.incidents.find((i) => i._id === id)!.currentIncidentStateId = "istate-resolved"; }
  humanAcknowledgesIncident(id: string) {
    this.incidents.find((i) => i._id === id)!.currentIncidentStateId = "istate-ack";
    const at = new Date(this.now).toISOString();
    this.incidentTimeline.push({ _id: this.id("t"), incidentId: id, incidentStateId: "istate-ack", createdAt: at, startsAt: at, endsAt: null });
  }
  humanDeletesIncident(id: string) { this.incidents = this.incidents.filter((i) => i._id !== id); }
  /** Calls OneUptime itself would place, under the assumed ladder semantics. */
  phoneCalls(until: number) {
    const calls: { alertId: string; at: number }[] = [];
    for (const a of this.alerts) {
      const created = a.createdAtMs as number;
      const at = a.alertSeverityId === "asev-critical" ? created : a.alertSeverityId === "asev-major" ? created + 15 * MINUTE : null;
      if (at === null || at > until) continue;
      if ((this.stateChanges[a._id] ?? []).some((c) => c.at <= at && c.state !== "astate-created")) continue;
      calls.push({ alertId: a._id, at });
    }
    return calls;
  }
}

const verify = <K extends string>(record: Record<K, { status: string; note: string }>) =>
  Object.fromEntries(Object.entries(record).map(([k, v]) => [k, { ...(v as object), status: "verified" }])) as Record<K, { status: "verified"; note: string }>;
/** Test-only: what the record would look like after the separately authorised live test. */
const VERIFIED: CapabilityRecord = {
  verifiedVersion: fixture.env.ONEUPTIME_VERSION,
  timeline: verify(CAPABILITIES.timeline),
  incident: CAPABILITIES.incident,
  alert: verify(CAPABILITIES.alert),
};

function symptom(check: string, severity: Severity, at = T0) {
  return { key: `edge:${check}`, check, source: "edge", active: true, severity, at,
    evidence: { hosts: [SERVICE], responses: 40, failures: 12, app4xx: 0, minutes: 3, topRoutes: [{ route: "/api/{id}", failed: 9 }] } };
}

function harness(options: DeliveryOptions = {}, env: OneUptimeEnv = fixture.env) {
  const fake = new FakeOneUptime();
  const events: DeliveryEvent[] = [];
  const factory = createOneUptimeProvider(env, {
    fetch: fake.fetch, now: () => fake.now, capabilities: VERIFIED, requestTimeoutMs: 200, budgetMs: 2000, quietMs: QUIET,
    log: (e) => events.push(e), ...options,
  });
  const links: Links = {};
  const receipts: ReceiptFromProvider[] = [];
  let seq = 0;
  const effect = (op: Record<string, unknown> & { kind: Effect["kind"] }, generation = 1, mode: "live" | "shadow" = "live") =>
    ({ ...op, id: `${SERVICE}:${generation}:${++seq}:${op.kind}`, generation, service: SERVICE, mode, at: fake.now }) as Effect;
  const provider = (e: Effect | null, lastWriteAt = e?.at) => factory({ routing: ROUTING, ...links, effect: e, lastWriteAt });
  /** A minimal stand-in for the coordinator's claim, reconcile and settle loop. */
  async function run(e: Effect, steps = 8): Promise<ReceiptFromProvider> {
    let lookup = false;
    for (let i = 0; i < steps; i++) {
      const p = provider(e)!;
      const r: ReceiptFromProvider | null = lookup ? await p.reconcile(e.id) : await p.deliver(e);
      if (r) receipts.push(r);
      if (r?.disposition === "confirmed") {
        links.incidentId = r.incidentId;
        if (e.kind === "page" && e.callAt !== null) { links.notificationId = e.id; links.pageId = r.pageId; }
        if (e.kind === "cancel") { delete links.notificationId; delete links.pageId; }
        if (e.kind === "resolve" || r.resolved) { delete links.incidentId; delete links.notificationId; delete links.pageId; }
        return r;
      }
      lookup = r?.disposition !== "rejected";
      fake.now += Math.max(r?.retryAfterMs ?? 0, 1000);
    }
    throw new Error(`${e.kind} did not settle`);
  }
  const open = (severity: Severity = "major") => effect({ kind: "open", severity, signals: [symptom("http_unavailable", severity)] });
  const page = (severity: Severity) => effect({ kind: "page", severity,
    callAt: severity === "minor" ? null : severity === "critical" ? fake.now : fake.now + 15 * MINUTE });
  const note = (reason: string, severity: Severity | null, peak: Severity) =>
    effect({ kind: "note", reason, severity, peak, signals: severity ? [symptom("http_unavailable", severity)] : [] });
  const cancel = (notificationId: string) => effect({ kind: "cancel", notificationId });
  const resolve = () => effect({ kind: "resolve", reason: "healthy" });
  /** An incident that starts as Minor, and the page the coordinator says it makes itself. */
  const minor = () => {
    const opened = open("minor"), paged = page("minor");
    return { open: { ...opened, pageId: paged.id } as Effect, page: paged };
  };
  return { fake, events, factory, links, receipts, provider, run, effect, open, page, note, cancel, resolve, minor };
}

const leaks = (value: unknown) => SECRETS.filter((s) => JSON.stringify(value).includes(s));
const forbidden = (fake: FakeOneUptime) => fake.requests.filter((r) => /public|status-page|subscriber|owner/i.test(r.path));

describe("capability gating", () => {
  it("allows live delivery only on the OneUptime version the paging was proven on", () => {
    const env = { ...fixture.env, ONEUPTIME_VERSION: "18.0.0" };
    expect(CAPABILITIES.verifiedVersion).toBe("18.0.0");
    expect(deliveryReadiness(env)).toEqual({ live: true, route: "linked-alert" });
    expect(harness({ capabilities: CAPABILITIES }, env).factory({ routing: ROUTING, effect: null })).not.toBeNull();
    for (const version of ["18.0.1", "18.8.0", "17.0.0", undefined]) {
      const other = { ...env, ONEUPTIME_VERSION: version };
      expect(harness({ capabilities: CAPABILITIES }, other).factory({ routing: ROUTING, effect: null })).toBeNull();
      expect(deliveryReadiness(other)).toMatchObject({ live: false, missing: expect.arrayContaining(["version"]) });
    }
    // Native incident paging can't stop an open incident's ladder without closing the timeline, so it stays unused.
    expect(CAPABILITIES.incident.cancelOnRecovery.status).toBe("unsupported");
  });

  it.each([["timeline", "correlatedLookup"], ["timeline", "alertStateHistory"], ["alert", "cancelOnRecovery"], ["alert", "resolutionStopsLadder"],
    ["alert", "incidentAckStopsLadder"]] as const)("refuses live delivery while %s.%s is not verified", (group, name) => {
    const record = structuredClone(VERIFIED);
    (record[group] as Record<string, { status: string }>)[name]!.status = "unverified";
    const h = harness({ capabilities: record });
    expect(h.factory({ routing: ROUTING, effect: null })).toBeNull();
    expect(h.factory({ routing: ROUTING, effect: h.open() })).toBeNull();
    expect(deliveryReadiness(fixture.env, record)).toEqual({ live: false, missing: [`${group}.${name}`] });
    expect(h.fake.requests).toHaveLength(0);
  });

  it("refuses on version drift, a missing secret or origin, or incomplete resolved routing", () => {
    const variants: OneUptimeEnv[] = [
      { ...fixture.env, ONEUPTIME_VERSION: "0.0.1-synthetic" },
      { ...fixture.env, ONEUPTIME_API_KEY: undefined },
      { ...fixture.env, ONEUPTIME_ACCESS_CLIENT_SECRET: "" },
      { ...fixture.env, ONEUPTIME_ORIGIN: "http://oneuptime.example.test" },
    ];
    for (const env of variants) expect(harness({}, env).factory({ routing: ROUTING, effect: null })).toBeNull();
    // Alert severity IDs come from the same resolved routing as incident severity and policy IDs, not a deployment var.
    expect(Object.keys(fixture.env)).not.toContain("ONEUPTIME_ALERT_SEVERITY_IDS");
    const h = harness();
    expect(h.factory({ routing: ROUTING, effect: null })).not.toBeNull();
    const route = (overrides: Record<string, unknown>) => ({ ...ROUTING, ...overrides }) as ProviderContext["routing"];
    const partial = { critical: ROUTING.critical, major: ROUTING.major } as ProviderContext["routing"];
    for (const routing of [
      partial,
      route({ minor: { severityId: "isev-major", policyId: "p", alertSeverityId: "asev-minor" } }),
      route({ minor: { severityId: "isev-minor", policyId: "policy-minor" } }),
      route({ minor: { severityId: "isev-minor", policyId: "policy-minor", alertSeverityId: "asev-major" } }),
      route({ minor: { severityId: "isev-minor", policyId: "policy-minor", alertSeverityId: "../x" } }),
    ]) expect(h.factory({ routing, effect: null })).toBeNull();
  });

  it("removal of live mode prevents writes", async () => {
    const h = harness();
    const shadow = h.effect({ kind: "open", severity: "major", signals: [] }, 1, "shadow");
    expect(h.factory({ routing: ROUTING, effect: shadow })).toBeNull();
    const live = h.factory({ routing: ROUTING, effect: null })!;
    expect(await live.deliver(shadow)).toEqual({ disposition: "rejected" });
    expect(await live.reconcile(shadow.id)).toBeNull();
    expect(h.fake.requests).toHaveLength(0);
  });
});

describe("one private incident timeline", () => {
  it("opens one private incident with a stable marker, no paging source, status page or subscriber notice", async () => {
    const h = harness();
    const r = await h.run(h.open("major"));
    expect(r).toEqual({ disposition: "confirmed", incidentId: "i1" });
    const create = h.fake.requests.find((q) => q.method === "POST" && q.path === "/api/incident")!;
    const data = create.body!.data!;
    expect(data).toMatchObject({ incidentSeverityId: "isev-major", isVisibleOnStatusPage: false,
      shouldStatusPageSubscribersBeNotifiedOnIncidentCreated: false, declaredAt: new Date(T0).toISOString() });
    expect(Object.keys(data).sort()).toEqual(["declaredAt", "description", "incidentSeverityId", "isVisibleOnStatusPage",
      "shouldStatusPageSubscribersBeNotifiedOnIncidentCreated", "telemetryQuery", "title"]);
    expect(String(data.title)).toContain(SERVICE);
    expect(String(data.title)).toContain("12 of 40 requests failed");
    expect(String(data.description)).toContain(`](${ORIGIN}/dashboard/${fixture.env.ONEUPTIME_PROJECT_ID}/logs?`);
    expect(String(data.description)).toMatch(/infra-monitoring:incident:[0-9a-f]{32}/);
    // The lookup ran before the create, with the same marker.
    const lookup = h.fake.requests[0]!;
    expect(lookup.path).toBe("/api/incident/get-list");
    expect(JSON.stringify(lookup.body)).toContain(/infra-monitoring:incident:[0-9a-f]{32}/.exec(String(data.description))![0]);
    expect(forbidden(h.fake)).toEqual([]);
    expect(h.fake.unexpected).toEqual([]);
  });

  it("ambiguous_create: a timed-out create that OneUptime accepted reconciles to the same incident", async () => {
    const h = harness();
    h.fake.fail("POST", "/api/incident", "commit-then-hang");
    const e = h.open("critical");
    const first = await h.provider(e)!.deliver(e);
    expect(first.disposition).toBe("uncertain");
    expect(first.retryAfterMs).toBeGreaterThanOrEqual(QUIET);
    h.fake.now += first.retryAfterMs!;
    // The coordinator only looks up after an uncertain write; recovery finds the accepted create.
    expect(await h.provider(e)!.reconcile(e.id)).toEqual({ disposition: "confirmed", incidentId: "i1" });
    // Even a stray redelivery looks up first and cannot create a second incident.
    expect(await h.provider(e)!.deliver(e)).toEqual({ disposition: "confirmed", incidentId: "i1" });
    expect(h.fake.creates).toBe(1);
    expect(h.fake.incidentIds).toEqual(["i1"]);
  });

  it("certifies absence only after the quiet period, then retries the create once", async () => {
    const h = harness();
    h.fake.fail("POST", "/api/incident", "hang");
    const e = h.open("major");
    expect((await h.provider(e)!.deliver(e)).disposition).toBe("uncertain");
    const early = await h.provider(e)!.reconcile(e.id);
    expect(early).toEqual({ disposition: "uncertain", retryAfterMs: QUIET });
    h.fake.now += QUIET;
    expect(await h.provider(e)!.reconcile(e.id)).toEqual({ disposition: "rejected" });
    expect(await h.provider(e)!.deliver(e)).toEqual({ disposition: "confirmed", incidentId: "i1" });
    expect(h.fake.creates).toBe(2);
    expect(h.fake.incidentIds).toEqual(["i1"]);
  });

  it("holds ambiguous or unreliable correlation instead of creating another incident", async () => {
    const h = harness();
    const e = h.open("major");
    await h.run(e);
    h.fake.incidents.push({ ...h.fake.incidents[0]!, _id: "i2" });
    expect((await h.provider(e)!.reconcile(e.id))?.disposition).toBe("uncertain");
    expect((await h.provider(e)!.deliver(e)).disposition).toBe("uncertain");
    expect(h.events.map((x) => x.code)).toContain("hold_ambiguous");

    const g = harness();
    g.fake.incidents.push({ _id: "i9", title: "unrelated", description: "another service" });
    g.fake.ignoreSearch = true;
    const o = g.open("major");
    g.fake.now += QUIET;
    expect((await g.provider(o)!.reconcile(o.id))?.disposition).toBe("uncertain");
    expect((await g.provider(o)!.deliver(o)).disposition).toBe("uncertain");
    expect(g.events.map((x) => x.code)).toContain("hold_unreliable");
    expect(h.fake.creates + g.fake.creates).toBe(1);
  });

  it("keeps one incident through promotion and relapse, with one linked alert per page", async () => {
    const h = harness();
    await h.run(h.open("major"));
    const p1 = h.page("major");
    expect(await h.run(p1)).toEqual({ disposition: "confirmed", incidentId: "i1", pageId: "a1" });
    h.fake.now += 3 * MINUTE; // recovers
    await h.run(h.cancel(p1.id));
    await h.run(h.note("recovered", null, "major"));
    h.fake.now += 7 * MINUTE; // relapse
    await h.run(h.note("recurrence", "major", "major"));
    const p2 = h.page("major");
    expect((await h.run(p2)).pageId).toBe("a2");
    h.fake.now += 2 * MINUTE; // promotion
    await h.run(h.note("promotion", "critical", "critical"));
    await h.run(h.cancel(p2.id));
    expect((await h.run(h.page("critical"))).pageId).toBe("a3");
    h.fake.now += 48 * MINUTE;
    expect(await h.run(h.resolve())).toEqual({ disposition: "confirmed", incidentId: "i1", resolved: true });

    expect(h.fake.incidentIds).toEqual(["i1"]);
    expect(h.fake.creates).toBe(1);
    expect(h.fake.incidents[0]).toMatchObject({ incidentSeverityId: "isev-critical", currentIncidentStateId: "istate-resolved" });
    expect(h.fake.alerts.map((a) => [a.alertSeverityId, a.onCallDutyPolicies, a.currentAlertStateId])).toEqual([
      ["asev-major", [{ _id: "policy-major" }], "astate-resolved"],
      ["asev-major", [{ _id: "policy-major" }], "astate-resolved"],
      ["asev-critical", [{ _id: "policy-critical" }], "astate-resolved"],
    ]);
    expect(h.fake.links.map((l) => [l.incidentId, l.alertId])).toEqual([["i1", "a1"], ["i1", "a2"], ["i1", "a3"]]);
    expect(h.fake.notes.map((n) => n.incidentId)).toEqual(["i1", "i1", "i1"]);
    expect(h.fake.incidentTimeline).toEqual([expect.objectContaining({ incidentId: "i1", incidentStateId: "istate-resolved",
      shouldStatusPageSubscribersBeNotified: false })]);
    // OneUptime places the only call: the Critical page. Recovery stopped both Major ladders first.
    expect(h.fake.phoneCalls(h.fake.now)).toEqual([{ alertId: "a3", at: T0 + 12 * MINUTE }]);
    expect(forbidden(h.fake)).toEqual([]);
    expect(h.fake.unexpected).toEqual([]);
  });
});

describe("authoritative ACK and closure", () => {
  it("ACK from OneUptime cancels the queued phone step and leaves the human's acknowledged alert alone", async () => {
    const h = harness();
    await h.run(h.open("major"));
    const p1 = h.page("major");
    await h.run(p1);
    h.fake.now += 5 * MINUTE;
    h.fake.humanAcknowledgesAlert("a1");
    h.fake.now += MINUTE;
    const r = await h.run(h.note("symptoms", "major", "major"));
    expect(r.ack).toEqual({ severity: "major", notificationId: p1.id });

    const state = { ...initialState(SERVICE, "live"), generation: 1, sequence: 9, peak: "major" as const, activeSeverity: "major" as const,
      notifications: [{ id: p1.id, severity: "major" as const }], pending: { id: p1.id, severity: "major" as const, callAt: T0 + 15 * MINUTE } };
    const t = acknowledge(state, { ...r.ack!, generation: 1, at: h.fake.now });
    expect(t.state.pending).toBeNull();
    expect(t.effects).toEqual([expect.objectContaining({ kind: "cancel", notificationId: p1.id, mode: "live" })]);
    const writes = h.fake.writes().length;
    expect((await h.run(t.effects[0]!)).disposition).toBe("confirmed");
    expect(h.fake.writes()).toHaveLength(writes);
    expect(h.fake.alerts).toEqual([expect.objectContaining({ _id: "a1", currentAlertStateId: "astate-ack" })]);
    expect(h.fake.phoneCalls(T0 + 30 * MINUTE)).toEqual([]);
  });

  it("checks OneUptime's ACK before escalating and does not page a covered severity again", async () => {
    const h = harness();
    await h.run(h.open("major"));
    const p1 = h.page("major");
    await h.run(p1);
    h.fake.humanAcknowledgesAlert("a1");
    const p2 = h.page("major");
    expect(await h.run(p2)).toEqual({ disposition: "confirmed", incidentId: "i1", ack: { severity: "major", notificationId: p1.id } });
    expect(h.fake.alerts).toHaveLength(1);
    expect(h.events.map((e) => e.code)).toContain("page_covered_by_ack");
    // A genuine promotion still pages.
    expect((await h.run(h.page("critical"))).pageId).toBe("a2");
  });

  it("respects a human closure: no note or page, open alerts resolved, receipt reports resolution", async () => {
    const h = harness();
    await h.run(h.open("major"));
    await h.run(h.page("major"));
    h.fake.humanResolvesIncident("i1");
    const context = { ...h.links };
    const r = await h.run(h.note("symptoms", "critical", "critical"));
    expect(r).toEqual({ disposition: "confirmed", incidentId: "i1", resolved: true });
    expect(h.fake.notes).toEqual([]);
    expect(h.fake.incidents[0]!.incidentSeverityId).toBe("isev-major");
    expect(h.fake.alerts).toEqual([expect.objectContaining({ _id: "a1", currentAlertStateId: "astate-resolved" })]);
    const late = h.page("critical");
    expect(await h.factory({ routing: ROUTING, ...context, effect: late })!.deliver(late))
      .toEqual({ disposition: "confirmed", incidentId: "i1", resolved: true });
    expect(h.fake.alerts).toHaveLength(1);
    expect(h.fake.incidentTimeline).toEqual([]);
  });

  it("treats generation g+1 after a closure as a new incident with its own marker, never as g's", async () => {
    const h = harness();
    await h.run(h.open("major"));
    await h.run(h.page("major"));
    h.fake.humanResolvesIncident("i1");
    const stale = { ...h.links };
    expect((await h.run(h.note("symptoms", "major", "major"))).resolved).toBe(true);
    // The coordinator closes g locally and may queue g+1's open and page in the same settlement.
    const o2 = h.effect({ kind: "open", severity: "major", signals: [symptom("http_5xx", "major")] }, 2);
    expect(await h.run(o2)).toEqual({ disposition: "confirmed", incidentId: "i2" });
    expect(h.fake.incidentIds).toEqual(["i1", "i2"]);
    const marker = (i: number) => /infra-monitoring:incident:[0-9a-f]{32}/.exec(String(h.fake.incidents[i]!.description))![0];
    expect(marker(0)).not.toBe(marker(1));
    expect(await h.provider(o2)!.reconcile(o2.id)).toEqual({ disposition: "confirmed", incidentId: "i2" });
    // A g+1 effect against g's stale incident ID neither writes there nor reports g's closure as its own.
    const n2 = h.effect({ kind: "note", reason: "symptoms", severity: "major", peak: "major", signals: [] }, 2);
    const writes = h.fake.writes().length;
    expect((await h.factory({ routing: ROUTING, ...stale, effect: n2 })!.deliver(n2)).disposition).toBe("uncertain");
    expect(h.fake.writes()).toHaveLength(writes);
    expect(h.events.map((e) => e.code)).toContain("incident_mismatch");
    const p2 = h.effect({ kind: "page", severity: "major", callAt: h.fake.now + 15 * MINUTE }, 2);
    expect(await h.run(p2)).toEqual({ disposition: "confirmed", incidentId: "i2", pageId: "a2" });
    expect(h.fake.links.map((l) => [l.incidentId, l.alertId])).toEqual([["i1", "a1"], ["i2", "a2"]]);
  });

  it("OneUptime owns the +15 call: one alert per Major page and nothing scheduled by the Worker", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      const h = harness();
      await h.run(h.open("major"));
      const r = await h.run(h.page("major"));
      expect(Object.keys(r).sort()).toEqual(["disposition", "incidentId", "pageId"]);
      // Every request timer was cleared: nothing is left to fire at callAt.
      expect(vi.getTimerCount()).toBe(0);
      const requests = h.fake.requests.length;
      h.fake.now += 16 * MINUTE;
      await vi.advanceTimersByTimeAsync(16 * MINUTE);
      expect(h.fake.requests).toHaveLength(requests);
      expect(h.fake.alerts).toHaveLength(1);
      expect(h.fake.phoneCalls(h.fake.now)).toEqual([{ alertId: "a1", at: T0 + 15 * MINUTE }]);
      // The incident carries no policy, so the alert is the only paging source.
      expect(h.fake.incidents[0]).not.toHaveProperty("onCallDutyPolicies");
      expect(h.fake.alerts[0]!.onCallDutyPolicies).toEqual([{ _id: "policy-major" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers the exact incident ACK after commit-then-break cleanup and a cold retry, suppressing only covered recurrences", async () => {
    const h = harness();
    await h.run(h.open("critical"));
    const critical = h.page("critical");
    await h.run(critical);
    h.fake.now += MINUTE;
    await h.run(h.cancel(critical.id)); // resolved before the ACK: not covered
    h.fake.now += MINUTE;
    await h.run(h.page("major"));
    h.fake.now += MINUTE;
    h.fake.humanAcknowledgesIncident("i1");
    h.fake.now += MINUTE;
    h.fake.fail("POST", "/api/alert-state-timeline", "commit-then-break");
    const target = { mode: "live", service: SERVICE, generation: 1 } as const;
    expect(await h.provider(null)!.sync(target)).toEqual({ disposition: "uncertain", retryAfterMs: QUIET });
    expect(h.fake.alerts.map((a) => a.currentAlertStateId)).toEqual(["astate-resolved", "astate-resolved"]);

    // The coordinator did not receive an ACK and the Worker lost all local adapter state.
    const cold = (effect: Effect | null) => createOneUptimeProvider(fixture.env, {
      fetch: h.fake.fetch, now: () => h.fake.now, capabilities: VERIFIED,
    })({ routing: ROUTING, incidentId: "i1", effect })!;
    h.fake.now += QUIET;
    const recovered = { disposition: "confirmed", incidentId: "i1", ack: { severity: "major" } };
    expect(await cold(null).sync(target)).toEqual(recovered);
    expect(h.fake.alertTimeline.map((r) => r.alertId)).toEqual(["a1", "a2"]); // no repeat cleanup
    const recurrence = h.page("major");
    expect(await cold(recurrence).deliver(recurrence)).toEqual(recovered);
    expect(h.fake.alerts).toHaveLength(2);
    const promotion = h.page("critical");
    expect(await cold(promotion).deliver(promotion)).toEqual({ ...recovered, pageId: "a3" });
    expect(h.fake.alerts[2]!.currentAlertStateId).toBe("astate-created");
  });

  it("holds rather than fabricating historical ACK coverage from incomplete or ambiguous alert intervals", async () => {
    for (const fault of ["missing", "overlap", "gap", "foreign", "truncated", "unknown-state", "tie", "stale"] as const) {
      const h = harness();
      await h.run(h.open("major"));
      await h.run(h.page("major"));
      h.fake.now += MINUTE;
      h.fake.humanAcknowledgesIncident("i1");
      h.fake.now += MINUTE;
      await h.provider(null)!.sync({ service: SERVICE, generation: 1, mode: "live" });
      const history = structuredClone(h.fake.alertHistory);
      const first = history[0]!;
      const last = history[1]!;
      if (fault === "missing") history.shift();
      if (fault === "overlap") history.push({ ...first, _id: "other" });
      if (fault === "gap") first.endsAt = new Date(T0 + 10_000).toISOString();
      if (fault === "foreign") first.alertId = "other";
      if (fault === "unknown-state") first.alertStateId = "unknown";
      if (fault === "tie") last.startsAt = first.endsAt = h.fake.incidentTimeline[0]!.startsAt;
      if (fault === "stale") last.alertStateId = "astate-created";
      h.fake.fail("POST", "/api/alert-state-timeline/get-list", () => json({ data: history, count: history.length + Number(fault === "truncated") }));
      const recurrence = h.page("major");
      expect(await h.provider(recurrence)!.deliver(recurrence), fault).toEqual({ disposition: "uncertain", retryAfterMs: QUIET });
      expect(h.fake.alerts).toHaveLength(1);
    }
  });

  it("does not infer coverage or retry a page when a known alert is absent from the ACK lookup", async () => {
    const h = harness();
    await h.run(h.open("major"));
    await h.run(h.page("major"));
    h.fake.now += MINUTE;
    h.fake.humanAcknowledgesIncident("i1");
    h.fake.fail("POST", "/api/alert/get-list", () => json({ data: [], count: 0 }));
    const recurrence = h.page("major");
    expect(await h.provider(recurrence)!.deliver(recurrence)).toEqual({ disposition: "uncertain", retryAfterMs: QUIET });
    expect(h.fake.alerts).toHaveLength(1);
  });

  it("does not apply an old incident ACK to an alert someone reopened after cleanup", async () => {
    const h = harness();
    await h.run(h.open("major"));
    await h.run(h.page("major"));
    h.fake.now += MINUTE;
    h.fake.humanAcknowledgesIncident("i1");
    h.fake.now += MINUTE;
    const sync = () => h.provider(null)!.sync({ service: SERVICE, generation: 1, mode: "live" });
    expect((await sync())?.ack).toEqual({ severity: "major" });
    h.fake.now += MINUTE;
    h.fake.humanReopensAlert("a1");
    expect(await sync()).toEqual({ disposition: "uncertain", retryAfterMs: QUIET });
    expect(h.fake.alerts[0]!.currentAlertStateId).toBe("astate-created");
    expect(h.fake.alertTimeline).toHaveLength(1);
  });

  it("does not turn a Major incident ACK into a Critical ACK on a later sync, even after a cold start", async () => {
    const h = harness();
    await h.run(h.open("major"));
    await h.run(h.page("major"));
    h.fake.now += 2 * MINUTE;
    h.fake.humanAcknowledgesIncident("i1");
    h.fake.now += MINUTE;
    expect(await h.run(h.note("symptoms", "major", "major"))).toEqual({ disposition: "confirmed", incidentId: "i1", ack: { severity: "major" } });
    expect(h.fake.alerts).toEqual([expect.objectContaining({ _id: "a1", currentAlertStateId: "astate-resolved" })]);
    expect(h.fake.phoneCalls(T0 + 30 * MINUTE)).toEqual([]);
    // The same coverage must be reconstructible until the coordinator durably settles it.
    const target = { service: SERVICE, generation: 1, mode: "live" } as const;
    expect(await h.provider(null)!.sync(target)).toEqual({ disposition: "confirmed", incidentId: "i1", ack: { severity: "major" } });
    await h.run(h.note("promotion", "critical", "critical"));
    expect(h.fake.incidents[0]!.incidentSeverityId).toBe("isev-critical");
    expect((await h.run(h.page("critical"))).pageId).toBe("a2");
    h.fake.now += MINUTE;
    // No adapter memory: the OneUptime timeline is the durable evidence of when the ACK happened.
    const cold = createOneUptimeProvider(fixture.env, { fetch: h.fake.fetch, now: () => h.fake.now, capabilities: VERIFIED });
    expect(await cold({ routing: ROUTING, ...h.links, effect: null })!.sync(target))
      .toEqual({ disposition: "confirmed", incidentId: "i1", ack: { severity: "major" } });
    expect(h.fake.alerts.map((a) => [a._id, a.currentAlertStateId])).toEqual([["a1", "astate-resolved"], ["a2", "astate-created"]]);
  });

  it("a Major recurrence ACK under a Critical peak still allows the 10:30 flapping page", async () => {
    const h = harness();
    let state = initialState(SERVICE, "live");
    const report = async (minute: number, active: boolean) => {
      // 10:00:01 is inside the rolling (10:00, 10:30] window, not on its excluded boundary.
      const at = h.fake.now = T0 + minute * MINUTE + (minute === 0 ? 1000 : 0);
      const next = reduce(state, { v: 1, id: `host:${minute}`, kind: "host", service: SERVICE, node: SERVICE, at,
        payload: { signal: minute <= 5 ? "container_restart" : "memory_high", active, workload: "host" } }, {
        checks: { container_restart: { enabled: true, severity: "critical" }, memory_high: { enabled: true, severity: "major" },
          flapping: { enabled: true, failures: 3, window_minutes: 30, severity: "critical" } },
        diagnostics: {}, incident: { recovery_minutes: 30 },
      });
      state = next.state;
      for (const e of next.effects) await h.run(e);
    };
    await report(0, true);
    await report(5, false);
    await report(20, true);
    expect(h.fake.alerts.map((a) => [a.alertSeverityId, a.currentAlertStateId])).toEqual([
      ["asev-critical", "astate-resolved"], ["asev-major", "astate-created"],
    ]);
    expect(h.fake.incidents[0]!.incidentSeverityId).toBe("isev-critical");
    h.fake.now += MINUTE;
    h.fake.humanAcknowledgesIncident("i1");
    h.fake.now += 1000; // distinct provider times for ACK and cleanup
    const sync = () => h.provider(null)!.sync({ service: SERVICE, mode: "live", generation: 1 });
    const receipt = await sync();
    expect(receipt?.ack).toEqual({ severity: "major" });
    const acked = acknowledge(state, { ...receipt!.ack!, generation: 1, at: h.fake.now });
    state = acked.state;
    for (const e of acked.effects) await h.run(e);
    await report(25, false);
    await report(30, true);
    expect(h.fake.incidentIds).toEqual(["i1"]);
    expect(h.fake.phoneCalls(h.fake.now)).toEqual([{ alertId: "a1", at: T0 + 1000 }, { alertId: "a3", at: T0 + 30 * MINUTE }]);
    expect((await sync())?.ack).toEqual({ severity: "major" });
    expect(h.fake.alerts[2]!.currentAlertStateId).toBe("astate-created");
  });

  it("does not consume a later Critical escalation just because the original incident ACK is still current", async () => {
    const h = harness();
    await h.run(h.open("major"));
    await h.run(h.page("major"));
    h.fake.now += MINUTE;
    h.fake.humanAcknowledgesIncident("i1");
    h.fake.now += 1000; // distinct provider times for ACK and cleanup
    const sync = () => h.provider(null)!.sync({ service: SERVICE, generation: 1, mode: "live" });
    expect((await sync())?.ack).toEqual({ severity: "major" });
    h.fake.now += MINUTE;
    expect((await h.run(h.page("critical"))).pageId).toBe("a2");
    // The timeline peak has advanced, but the current ACK interval started before a2.
    h.fake.incidents[0]!.incidentSeverityId = "isev-critical";
    expect((await sync())?.ack).toEqual({ severity: "major" });
    expect(h.fake.alerts[1]!.currentAlertStateId).toBe("astate-created");
    // A genuinely new acknowledgement of that same incident *can* cover the new alert.
    h.fake.now += MINUTE;
    h.fake.incidentTimeline[0]!.endsAt = new Date(h.fake.now).toISOString();
    h.fake.humanAcknowledgesIncident("i1");
    expect((await sync())?.ack).toEqual({ severity: "critical" });
    expect(h.fake.alerts[1]!.currentAlertStateId).toBe("astate-resolved");
  });

  it("raises the timeline peak while acknowledged, even when all owned alerts are already resolved", async () => {
    const h = harness();
    await h.run(h.open("major"));
    const p = h.page("major");
    await h.run(p);
    h.fake.now += MINUTE;
    await h.run(h.cancel(p.id));
    h.fake.now += MINUTE;
    h.fake.humanAcknowledgesIncident("i1");
    const note = await h.run(h.note("promotion", "critical", "critical"));
    expect(h.fake.incidents[0]!.incidentSeverityId).toBe("isev-critical");
    expect(note.ack).toBeUndefined();
  });

  it("will not sync leftover links when the service is now in shadow", async () => {
    const h = harness();
    await h.run(h.open("major"));
    await h.run(h.page("major"));
    h.fake.humanResolvesIncident("i1");
    const before = h.fake.requests.length;
    expect(await h.provider(null)!.sync({ service: SERVICE, generation: 1, mode: "shadow" })).toBeNull();
    expect(h.fake.requests).toHaveLength(before);
  });

  it("confirms an uncovered Critical page before attempting cleanup of a covered Major that fails", async () => {
    const h = harness();
    await h.run(h.open("major"));
    await h.run(h.page("major"));
    h.fake.now += MINUTE;
    h.fake.humanAcknowledgesIncident("i1");
    h.fake.now += MINUTE;
    h.fake.fail("POST", "/api/alert-state-timeline", () => json({}, 500));
    const page = h.page("critical");
    expect(await h.provider(page)!.deliver(page)).toEqual({ disposition: "confirmed", incidentId: "i1", pageId: "a2", ack: { severity: "major" } });
    expect(h.fake.writes().filter((r) => ["/api/alert", "/api/alert-state-timeline"].includes(r.path)).map((r) => r.path))
      .toEqual(["/api/alert", "/api/alert", "/api/alert-state-timeline"]);
    expect(h.events.map((e) => e.code)).toContain("ack_cleanup_pending");
    // A later sync can retry the failed cleanup, but must not stop the new Critical alert.
    expect((await h.provider(null)!.sync({ service: SERVICE, generation: 1, mode: "live" }))?.ack).toEqual({ severity: "major" });
    expect(h.fake.alerts.map((a) => a.currentAlertStateId)).toEqual(["astate-resolved", "astate-created"]);
  });

  it("uses the highest unanswered severity, not the incident field, to suppress a covered page", async () => {
    const h = harness();
    await h.run(h.open("minor"));
    await h.run(h.page("minor"));
    await h.run(h.page("major"));
    h.fake.now += MINUTE;
    h.fake.humanAcknowledgesIncident("i1");
    expect(await h.run(h.page("major"))).toEqual({ disposition: "confirmed", incidentId: "i1", ack: { severity: "major" } });
    expect(h.fake.alerts.map((a) => a.currentAlertStateId)).toEqual(["astate-resolved", "astate-resolved"]);
  });

  it("sends the first Minor message from the incident itself, once", async () => {
    const h = harness();
    const { open, page } = h.minor();
    await h.run(open);
    expect(h.fake.incidents[0]!.onCallDutyPolicies).toEqual([{ _id: ROUTING.minor.policyId }]);
    expect(await h.run(page)).toEqual({ disposition: "confirmed", incidentId: "i1" });
    expect(h.fake.alerts).toEqual([]);
    // Anything after it is an alert as before: a repeat, or something worse.
    await h.run(h.page("minor"));
    await h.run(h.page("major"));
    expect(h.fake.alerts.map((a) => a.alertSeverityId)).toEqual(["asev-minor", "asev-major"]);
  });

  it("takes an ACK of such an incident as an ACK of the Minor problem only", async () => {
    const h = harness();
    const { open, page } = h.minor();
    await h.run(open);
    await h.run(page);
    h.fake.now += MINUTE;
    h.fake.humanAcknowledgesIncident("i1");
    expect(await h.run(h.page("minor"))).toEqual({ disposition: "confirmed", incidentId: "i1", ack: { severity: "minor" } });
    expect(h.fake.alerts).toEqual([]);
    await h.run(h.page("major"));
    expect(h.fake.alerts.map((a) => a.alertSeverityId)).toEqual(["asev-major"]);
  });

  it("never pages from an incident above Minor, whose pending call could not be stopped", async () => {
    const h = harness();
    await h.run({ ...h.open("major"), pageId: "x:1:2:page" } as Effect);
    expect(h.fake.incidents[0]).not.toHaveProperty("onCallDutyPolicies");
  });

  it("holds rather than guessing when the current ACK has no unique, ordered timeline evidence", async () => {
    for (const reason of ["missing", "duplicate", "invalid", "equal"] as const) {
      const h = harness();
      await h.run(h.open("major"));
      await h.run(h.page("major"));
      if (reason !== "equal") h.fake.now += MINUTE;
      h.fake.humanAcknowledgesIncident("i1");
      if (reason === "missing") h.fake.incidentTimeline = [];
      if (reason === "duplicate") h.fake.incidentTimeline.push({ ...h.fake.incidentTimeline[0]!, _id: "t2" });
      if (reason === "invalid") h.fake.alerts[0]!.createdAt = "unknown";
      expect(await h.provider(null)!.sync({ service: SERVICE, generation: 1, mode: "live" }))
        .toEqual({ disposition: "uncertain", retryAfterMs: QUIET });
      expect(h.fake.alertTimeline).toEqual([]);
    }
  });

  it("stops a recovered Critical ladder before slow history can exhaust the cancel write budget", async () => {
    const h = harness();
    await h.run(h.open("critical"));
    for (let i = 0; i < 9; i++) {
      const prior = h.page("critical");
      await h.run(prior);
      h.fake.now += MINUTE;
      await h.run(h.cancel(prior.id));
      h.fake.now += MINUTE;
    }
    await h.run(h.page("major"));
    h.fake.now += MINUTE;
    h.fake.humanAcknowledgesIncident("i1");
    h.fake.now += MINUTE;
    const covered = { disposition: "confirmed", incidentId: "i1", ack: { severity: "major" } };
    expect(await h.provider(null)!.sync({ service: SERVICE, generation: 1, mode: "live" })).toEqual(covered);
    const current = h.page("critical");
    expect((await h.run(current)).pageId).toBe("a11");
    h.fake.now += MINUTE;
    const cancel = h.cancel(current.id);
    const before = h.fake.requests.length;
    vi.useFakeTimers({ now: h.fake.now });
    try {
      // Production limits: ten 1.6 s reads fit in 20 s but would leave <5 s for a write.
      let historyMs = 1600;
      const factory = createOneUptimeProvider(fixture.env, { capabilities: VERIFIED, fetch: async (url, init) => {
        if (new URL(url).pathname === "/api/alert-state-timeline/get-list") vi.advanceTimersByTime(historyMs);
        return h.fake.fetch(url, init);
      } });
      const provider = factory({ routing: ROUTING, ...h.links, effect: cancel })!;
      expect(await provider.reconcile(cancel.id)).toEqual({ disposition: "rejected" });
      expect(Date.now()).toBe(h.fake.now); // no optional history delaying a still-needed retry
      expect(await provider.deliver(cancel)).toEqual(covered);
      expect(h.fake.alerts[10]!.currentAlertStateId).toBe("astate-resolved");
      historyMs = 2500; // not enough time to prove ACK coverage, but the stop is independently confirmed
      expect(await provider.reconcile(cancel.id)).toEqual({ disposition: "confirmed", incidentId: "i1" });
      historyMs = 1600;
      expect(await provider.reconcile(cancel.id)).toEqual(covered);
      expect(h.fake.requests.slice(before).filter((r) => r.path === "/api/alert-state-timeline").map((r) => r.body?.data?.alertId))
        .toEqual(["a11"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconstructs the incident ACK on same-key reconcile after a lost cancel response without repeating the write", async () => {
    const h = harness();
    await h.run(h.open());
    const page = h.page("major");
    await h.run(page);
    h.fake.now += MINUTE;
    h.fake.humanAcknowledgesIncident("i1");
    h.fake.now += MINUTE;
    const cancel = h.cancel(page.id);
    const shadow = { ...cancel, mode: "shadow" } as const;
    expect(h.provider(shadow)).toBeNull();
    expect(await h.provider(cancel)!.deliver(shadow)).toEqual({ disposition: "rejected" });
    expect(h.fake.alertTimeline).toEqual([]);
    h.fake.fail("POST", "/api/alert-state-timeline", "commit-then-break");
    expect(await h.provider(cancel)!.deliver(cancel)).toEqual({ disposition: "uncertain", retryAfterMs: QUIET });
    h.fake.now += QUIET;
    const cold = createOneUptimeProvider(fixture.env, { fetch: h.fake.fetch, now: () => h.fake.now, capabilities: VERIFIED });
    const provider = cold({ routing: ROUTING, ...h.links, effect: cancel })!;
    const covered = { disposition: "confirmed", incidentId: "i1", ack: { severity: "major" } };
    expect(await provider.reconcile(cancel.id)).toEqual(covered);
    expect(await provider.deliver(cancel)).toEqual(covered);
    expect(h.fake.alertTimeline.map((r) => r.alertId)).toEqual(["a1"]);
    expect(h.fake.phoneCalls(T0 + 30 * MINUTE)).toEqual([]);
  });

  it("an ambiguous ACK cannot prevent an explicit recovery cancel for a verified alert", async () => {
    const h = harness();
    await h.run(h.open("major"));
    const page = h.page("major");
    await h.run(page);
    h.fake.humanAcknowledgesIncident("i1"); // same server timestamp as the alert
    const cancel = h.cancel(page.id);
    expect(await h.provider(cancel)!.deliver(cancel)).toEqual({ disposition: "confirmed", incidentId: "i1" });
    expect(h.fake.alerts[0]!.currentAlertStateId).toBe("astate-resolved");
    expect(h.fake.phoneCalls(T0 + 30 * MINUTE)).toEqual([]);
  });

  it("does not confirm human closure when sync cannot find the known page; the hold stays scoped to this claim", async () => {
    const h = harness();
    await h.run(h.open());
    await h.run(h.page("major"));
    h.fake.humanResolvesIncident("i1");
    const alert = h.fake.alerts.pop()!;
    const first: string[] = [], second: string[] = [];
    const context = { ...h.links, routing: ROUTING, effect: null };
    const sync = h.factory({ ...context, log: (e) => first.push(e.code) })!;
    const other = h.factory({ ...context, log: (e) => second.push(e.code) })!;
    const target = { service: SERVICE, mode: "live" as const, generation: 1 };
    expect(await sync.sync(target)).toEqual({ disposition: "uncertain", retryAfterMs: QUIET });
    expect(first).toEqual(["hold_unreliable"]);
    expect(second).toEqual([]);
    h.fake.alerts.push(alert);
    expect(await other.sync(target)).toEqual({ disposition: "confirmed", incidentId: "i1", resolved: true });
    expect(second).toEqual(["human_closure"]);
    expect(h.fake.alerts[0]!.currentAlertStateId).toBe("astate-resolved");
  });

  it("sync stops the Major ladder after a person acknowledges or resolves the incident, with no new effect", async () => {
    for (const action of ["acknowledge", "resolve"] as const) {
      const h = harness();
      await h.run(h.open("major"));
      await h.run(h.page("major"));
      const writes = h.fake.writes().length;
      // Nothing changed: sync only reads.
      expect(await h.provider(null)!.sync({ service: SERVICE, mode: "live", generation: 1 })).toEqual({ disposition: "confirmed", incidentId: "i1" });
      expect(h.fake.writes()).toHaveLength(writes);
      h.fake.now += 5 * MINUTE;
      if (action === "acknowledge") h.fake.humanAcknowledgesIncident("i1");
      else h.fake.humanResolvesIncident("i1");
      h.fake.now += MINUTE;
      expect(await h.provider(null)!.sync({ service: SERVICE, mode: "live", generation: 1 })).toEqual(action === "acknowledge"
        ? { disposition: "confirmed", incidentId: "i1", ack: { severity: "major" } }
        : { disposition: "confirmed", incidentId: "i1", resolved: true });
      expect(h.fake.alerts).toEqual([expect.objectContaining({ _id: "a1", currentAlertStateId: "astate-resolved" })]);
      expect(h.fake.phoneCalls(T0 + 30 * MINUTE)).toEqual([]);
      expect(h.fake.writes().filter((r) => r.path === "/api/incident-state-timeline")).toEqual([]);
      // A sync for another generation never touches this incident.
      const after = h.fake.writes().length;
      expect(await h.provider(null)!.sync({ service: SERVICE, mode: "live", generation: 2 })).toEqual({ disposition: "uncertain", retryAfterMs: QUIET });
      expect(h.fake.writes()).toHaveLength(after);
    }
    expect(await harness().provider(null)!.sync({ service: SERVICE, mode: "live", generation: 1 })).toBeNull();
  });

  it("treats a reliably absent incident as a closure instead of stalling the queue", async () => {
    const h = harness();
    await h.run(h.open("major"));
    await h.run(h.page("major"));
    const context = { ...h.links };
    // A foreign row rejects this attempt. The coordinator can retry it after backoff.
    h.fake.fail("POST", "/api/incident/get-list", () => json({ count: 1, data: [{ _id: "i7" }] }));
    const n = h.note("symptoms", "major", "major");
    expect((await h.factory({ routing: ROUTING, ...context, effect: n })!.deliver(n)).disposition).toBe("rejected");
    expect(h.fake.writes().filter((w) => w.path === "/api/alert-state-timeline")).toEqual([]);
    h.fake.humanDeletesIncident("i1");
    // The notification ID is still evidence of the generation, even when the incident tag disappeared with its row.
    expect(await h.provider(null)!.sync({ service: SERVICE, generation: 2, mode: "live" }))
      .toEqual({ disposition: "uncertain", retryAfterMs: QUIET });
    expect(h.fake.alertTimeline).toEqual([]);
    expect(await h.run(n)).toEqual({ disposition: "confirmed", incidentId: "i1", resolved: true });
    expect(h.fake.alerts).toEqual([expect.objectContaining({ _id: "a1", currentAlertStateId: "astate-resolved" })]);
    expect(h.fake.notes).toEqual([]);
    expect(h.events.map((e) => e.code)).toContain("incident_deleted");
  });
});

describe("linked alerts", () => {
  it("an alert create that timed out or broke mid-body is uncertain, then reconciles to the same alert and link", async () => {
    for (const mode of ["commit-then-hang", "commit-then-break"] as const) {
      const h = harness();
      await h.run(h.open("major"));
      h.fake.fail("POST", "/api/alert", mode);
      const p = h.page("major");
      expect(await h.provider(p)!.deliver(p)).toEqual({ disposition: "uncertain", retryAfterMs: QUIET });
      h.fake.now += QUIET;
      expect(await h.provider(p)!.reconcile(p.id)).toEqual({ disposition: "confirmed", incidentId: "i1", pageId: "a1" });
      expect(h.fake.alerts).toHaveLength(1);
      expect(h.fake.links.map((l) => [l.incidentId, l.alertId])).toEqual([["i1", "a1"]]);
    }
  });

  it("confirms a page once its alert exists and repairs a failed link on a later effect", async () => {
    const h = harness();
    await h.run(h.open("major"));
    h.fake.fail("POST", "/api/incident-alert", () => json({}, 500));
    const p = h.page("major");
    expect(await h.provider(p)!.deliver(p)).toEqual({ disposition: "confirmed", incidentId: "i1", pageId: "a1" });
    expect(h.fake.links).toEqual([]);
    expect(h.events.map((e) => e.code)).toContain("link_pending");
    await h.run(h.note("symptoms", "major", "major"));
    expect(h.fake.links.map((l) => [l.incidentId, l.alertId])).toEqual([["i1", "a1"]]);
  });

  it("holds a cancel whose known alert the lookup misses, writing nothing", async () => {
    const h = harness();
    await h.run(h.open("major"));
    const p1 = h.page("major");
    await h.run(p1);
    h.fake.alerts[0]!.description = "edited by a person";
    const c = h.cancel(p1.id);
    expect((await h.provider(c)!.deliver(c)).disposition).toBe("uncertain");
    expect(await h.provider(c)!.reconcile(c.id)).toEqual({ disposition: "uncertain", retryAfterMs: QUIET });
    expect(h.fake.alertTimeline).toEqual([]);
    expect(h.events.map((e) => e.code)).toContain("hold_unreliable");
  });

  it("holds a cancel before writing if a matching alert's current state is unknown", async () => {
    const h = harness();
    await h.run(h.open());
    const page = h.page("major");
    await h.run(page);
    h.fake.alerts[0]!.currentAlertStateId = "unknown";
    const cancel = h.cancel(page.id);
    expect(await h.provider(cancel)!.deliver(cancel)).toEqual({ disposition: "uncertain", retryAfterMs: QUIET });
    expect(await h.provider(cancel)!.reconcile(cancel.id)).toEqual({ disposition: "uncertain", retryAfterMs: QUIET });
    expect(h.fake.alertTimeline).toEqual([]);
  });

  it("cancel resolves every unacknowledged alert verified as this page's, rather than holding", async () => {
    const h = harness();
    await h.run(h.open("major"));
    const p1 = h.page("major");
    await h.run(p1);
    h.fake.alerts.push({ ...h.fake.alerts[0]!, _id: "a9" });
    expect((await h.run(h.cancel(p1.id))).disposition).toBe("confirmed");
    expect(h.fake.alerts.map((a) => [a._id, a.currentAlertStateId])).toEqual([["a1", "astate-resolved"], ["a9", "astate-resolved"]]);
    expect(h.fake.phoneCalls(T0 + 30 * MINUTE)).toEqual([]);
  });

  it("finishes a partially applied resolve without resolving any alert twice", async () => {
    const h = harness();
    await h.run(h.open("minor"));
    await h.run(h.page("minor"));
    await h.run(h.note("promotion", "major", "major"));
    await h.run(h.page("major"));
    h.fake.fail("POST", "/api/alert-state-timeline", () => json({}, 500), 1, 1);
    const r = h.resolve();
    expect((await h.provider(r)!.deliver(r)).disposition).toBe("uncertain");
    expect(await h.provider(r)!.reconcile(r.id)).toEqual({ disposition: "rejected" });
    expect(await h.run(r)).toEqual({ disposition: "confirmed", incidentId: "i1", resolved: true });
    expect(h.fake.alertTimeline.map((t) => t.alertId)).toEqual(["a1", "a2"]);
    expect(h.fake.incidentTimeline).toHaveLength(1);
  });

  it("after lease expiry, finds a landed create but certifies absence only after the last write claim's quiet window", async () => {
    const h = harness();
    const e = h.open("major");
    h.fake.now += 5 * MINUTE; // waited in the outbox
    h.fake.fail("POST", "/api/incident", "commit-then-hang");
    await h.provider(e)!.deliver(e); // the Worker is evicted: this receipt is never settled
    h.fake.now += 30_000; // the lease expires, so the next alarm may only look up
    expect(await h.provider(e)!.reconcile(e.id)).toEqual({ disposition: "confirmed", incidentId: "i1" });
    expect(h.fake.creates).toBe(1);
    const g = harness();
    const o = g.open("major");
    g.fake.now += 5 * MINUTE;
    const claim = g.fake.now;
    g.fake.fail("POST", "/api/incident", "hang");
    await g.provider(o, claim)!.deliver(o);
    g.fake.now += 30_000;
    expect(await g.provider(o, claim)!.reconcile(o.id)).toEqual({ disposition: "uncertain", retryAfterMs: 30_000 });
    g.fake.now += 30_000;
    expect(await g.provider(o, claim)!.reconcile(o.id)).toEqual({ disposition: "rejected" });
    expect(g.fake.creates).toBe(1);
  });

  it("fences each sync mutation and keeps a partial cleanup uncertain after losing the lease", async () => {
    const h = harness();
    await h.run(h.open());
    await h.run(h.page("minor"));
    await h.run(h.page("major"));
    h.fake.humanResolvesIncident("i1");
    const sync = h.factory({ routing: ROUTING, ...h.links, effect: null, canWrite: async () => !h.fake.alertTimeline.length })!;
    expect(await sync.sync({ service: SERVICE, generation: 1, mode: "live" })).toEqual({ disposition: "uncertain", retryAfterMs: QUIET });
    expect(h.fake.alertTimeline.map((r) => r.alertId)).toEqual(["a1"]);
  });

  it("does not repair links after losing the lease during a page lookup", async () => {
    const h = harness();
    await h.run(h.open());
    const e = h.page("major");
    await h.run(e);
    h.fake.links.length = 0;
    const provider = h.factory({ routing: ROUTING, ...h.links, effect: e, canWrite: async () => false })!;
    expect(await provider.reconcile(e.id)).toEqual({ disposition: "confirmed", incidentId: "i1", pageId: "a1" });
    expect(h.fake.links).toEqual([]);
  });

  it.each(["note", "resolve", "reconcile", "page"])("holds %s closure when a known linked ladder is missing", async (operation) => {
    const h = harness();
    await h.run(h.open());
    await h.run(h.page("major"));
    h.fake.humanResolvesIncident("i1");
    h.fake.alerts.length = 0;
    const writes = h.fake.writes().length;
    const e = operation === "note" ? h.note("symptoms", "major", "major") : operation === "page" ? h.page("critical") : h.resolve();
    const provider = h.provider(e)!;
    expect(await (operation === "reconcile" ? provider.reconcile(e.id) : provider.deliver(e)))
      .toEqual({ disposition: "uncertain", retryAfterMs: QUIET });
    expect(h.events.at(-1)?.code).toBe("hold_unreliable");
    expect(h.fake.writes()).toHaveLength(writes);
  });

  it("never certifies absence from an empty lookup initiated before the quiet deadline", async () => {
    const h = harness();
    await h.run(h.open());
    const e = h.page("major"), claim = h.fake.now;
    await h.provider(e, claim)!.deliver(e); // response lost; alert only becomes visible after the first snapshot
    h.fake.now = claim + 59_000;
    h.fake.fail("POST", "/api/alert/get-list", () => {
      h.fake.now = claim + 61_000;
      return json({ count: 0, data: [] });
    });
    expect((await h.provider(e, claim)!.reconcile(e.id))?.disposition).toBe("uncertain");
    expect(await h.provider(e, claim)!.reconcile(e.id)).toEqual({ disposition: "confirmed", incidentId: "i1", pageId: "a1" });
    await h.run(h.cancel(e.id));
    expect(h.fake.alerts.map((a) => a.currentAlertStateId)).toEqual(["astate-resolved"]);
  });

  it("rechecks the coordinator's page lease after lookup and before creating a notification", async () => {
    const h = harness();
    await h.run(h.open());
    const page = h.page("major");
    const provider = h.factory({ routing: ROUTING, ...h.links, effect: page, canWrite: async () => false })!;
    expect(await provider.deliver(page)).toEqual({ disposition: "rejected" });
    expect(h.fake.alerts).toEqual([]);
  });
});

describe("failure contract", () => {
  it("maps write failures to rejected or uncertain and honours Retry-After", async () => {
    const cases: [() => Response | "hang", Partial<ReceiptFromProvider>][] = [
      [() => new Response("no", { status: 401 }), { disposition: "rejected" }],
      [() => new Response("<html>Access</html>", { status: 403, headers: { "content-type": "text/html" } }), { disposition: "rejected" }],
      [() => json({}, 429, { "retry-after": "30" }), { disposition: "rejected", retryAfterMs: 30_000 }],
      [() => json({}, 500), { disposition: "uncertain", retryAfterMs: QUIET }],
      [() => json({}, 503, { "retry-after": "120" }), { disposition: "uncertain", retryAfterMs: 120_000 }],
      [() => new Response("<html>ok</html>", { status: 200, headers: { "content-type": "text/html" } }), { disposition: "uncertain", retryAfterMs: QUIET }],
      [() => "hang", { disposition: "uncertain", retryAfterMs: QUIET }],
    ];
    for (const [respond, expected] of cases) {
      const h = harness();
      const r0 = respond();
      h.fake.fail("POST", "/api/incident", r0 === "hang" ? "hang" : () => respond() as Response);
      const e = h.open("major");
      expect(await h.provider(e)!.deliver(e)).toEqual(expected);
      expect(h.fake.creates).toBe(1);
    }
    // A failed note after a successful severity write is uncertain, never "rejected".
    const h = harness();
    await h.run(h.open("minor"));
    h.fake.fail("POST", "/api/incident-internal-note", () => new Response("", { status: 403 }));
    const n = h.note("promotion", "major", "major");
    expect((await h.provider(n)!.deliver(n)).disposition).toBe("uncertain");
    expect(h.fake.incidents[0]!.incidentSeverityId).toBe("isev-major");
  });

  it("treats unavailable lookups as inconclusive and never creates after one", async () => {
    const h = harness();
    h.fake.fail("POST", "/api/incident/get-list", () => json({}, 503, { "retry-after": "20" }));
    const e = h.open("major");
    expect(await h.provider(e)!.deliver(e)).toEqual({ disposition: "rejected", retryAfterMs: 20_000 });
    expect(h.fake.creates).toBe(0);
    h.fake.now += QUIET;
    h.fake.fail("POST", "/api/incident/get-list", () => new Response("<html>gateway</html>", { status: 502 }));
    expect(await h.provider(e)!.reconcile(e.id)).toBeNull();
    h.fake.fail("POST", "/api/incident/get-list", () => json({}, 429, { "retry-after": "15" }));
    expect(await h.provider(e)!.reconcile(e.id)).toEqual({ disposition: "uncertain", retryAfterMs: 15_000 });
    h.fake.fail("POST", "/api/incident/get-list", () => json({ count: 11, data: [] }));
    expect((await h.provider(e)!.reconcile(e.id))?.disposition).toBe("uncertain");
    h.fake.fail("POST", "/api/incident/get-list", "hang");
    expect(await h.provider(e)!.reconcile(e.id)).toBeNull();
    expect(h.fake.creates).toBe(0);

    // A page whose incident read fails writes nothing.
    const g = harness();
    await g.run(g.open("major"));
    g.fake.fail("POST", "/api/incident/get-list", () => json({}, 500));
    const p = g.page("major");
    expect((await g.provider(p)!.deliver(p)).disposition).toBe("rejected");
    expect(g.fake.alerts).toEqual([]);
  });

  it("never echoes secrets or response bodies in receipts or events", async () => {
    const h = harness();
    const body = `{"message":"${SECRETS[0]} rejected","detail":"body-marker"}`;
    h.fake.fail("POST", "/api/incident", () => new Response(body, { status: 500, headers: { "content-type": "application/json" } }));
    h.fake.fail("POST", "/api/incident/get-list", () => new Response(body, { status: 400, headers: { "content-type": "application/json" } }));
    const e = h.open("major");
    const out = [await h.provider(e)!.deliver(e), await h.provider(e)!.deliver(e), await h.provider(e)!.reconcile(e.id), h.events];
    expect(leaks(out)).toEqual([]);
    expect(JSON.stringify(out)).not.toContain("body-marker");
    expect(h.events.length).toBeGreaterThan(0);
  });

  it("bounds each delivery well under the coordinator's 30 second lease", async () => {
    // A slow lookup leaves too little budget for the create, so it is never sent.
    const fake = new FakeOneUptime();
    const slow: Fetch = async (url, init) => {
      if (url.includes("/get-list?")) await new Promise((resolve) => setTimeout(resolve, 120));
      return fake.fetch(url, init);
    };
    const g = harness({ requestTimeoutMs: 150, budgetMs: 200, fetch: slow });
    const e = g.open("major");
    const started = Date.now();
    expect(await g.provider(e)!.deliver(e)).toEqual({ disposition: "rejected" });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(fake.creates).toBe(0);
    expect(fake.requests).toHaveLength(1);

    const stuck = harness({ requestTimeoutMs: 100, budgetMs: 1_000_000 });
    for (const path of ["/api/incident/get-list", "/api/incident"]) stuck.fake.fail("POST", path, "hang", 50);
    const o = stuck.open("major");
    const t = Date.now();
    await stuck.provider(o)!.deliver(o);
    await stuck.provider(o)!.reconcile(o.id);
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

describe("a Worker's incident across the version that added the link to its logs", () => {
  const service = "shop-web.worker.internal", account = "c".repeat(32);
  // Without the account the text is the one of the version before the link.
  const versions = { before: undefined, after: account };

  it.each([["major", "before", "after"], ["major", "after", "before"], ["minor", "before", "after"], ["minor", "after", "before"]] as const)(
    "a %s one written by the version %s is found, never opened or paged again, and left as it is by the version %s", async (severity, first, second) => {
      const { fake, events } = harness();
      const factory = (version: keyof typeof versions) => createOneUptimeProvider(fixture.env, { fetch: fake.fetch, now: () => fake.now, capabilities: VERIFIED,
        requestTimeoutMs: 200, budgetMs: 2000, quietMs: QUIET, log: (e) => events.push(e), account: versions[version] });
      const effect = (seq: number, op: object) => ({ id: `${service}:1:${seq}`, generation: 1, service, mode: "live", at: T0, ...op }) as Effect;
      const signals = [{ ...symptom("http_5xx", severity), evidence: { hosts: ["shop.example.test"], responses: 40, failures: 12, app4xx: 0, minutes: 3, topRoutes: [] } }];
      const page = effect(2, { kind: "page", severity, callAt: severity === "minor" ? null : T0 + 15 * MINUTE, signals });
      const open = effect(1, { kind: "open", severity, signals, ...(severity === "minor" ? { pageId: page.id } : {}) });
      const alerts = severity === "minor" ? 0 : 1;
      const links: Links = { incidentId: "i1", ...(alerts ? { notificationId: page.id, pageId: "a1" } : {}) };

      const writer = factory(first);
      expect(await writer({ routing: ROUTING, effect: open })!.deliver(open)).toEqual({ disposition: "confirmed", incidentId: "i1" });
      expect((await writer({ routing: ROUTING, incidentId: "i1", effect: page })!.deliver(page)).disposition).toBe("confirmed");
      const written = () => [...fake.incidents, ...fake.alerts].map((r) => String(r.description));
      const texts = written();
      expect(texts).toHaveLength(1 + alerts);
      for (const text of texts) expect(text.includes("[Worker logs](")).toBe(first === "after");
      if (first === "before") {
        expect(texts[0]).toMatch(/^Grouped incident for `shop-web`, opened by the infra monitoring coordinator at 2026-12-18T10:00:00\.000Z with severity \*\*m[a-z]+\*\* \(incident generation 1\)\.\n\nEvidence:\n/);
      }

      // The same work again, as after a lost answer, now by the other version.
      const reader = factory(second), as = (e: Effect | null) => reader({ routing: ROUTING, ...links, effect: e, lastWriteAt: T0 })!;
      fake.now += QUIET;
      expect(await as(open).reconcile(open.id)).toEqual({ disposition: "confirmed", incidentId: "i1" });
      expect(await as(open).deliver(open)).toEqual({ disposition: "confirmed", incidentId: "i1" });
      expect(await as(page).deliver(page)).toEqual({ disposition: "confirmed", incidentId: "i1", ...(alerts ? { pageId: "a1" } : {}) });
      if (alerts) expect(await as(page).reconcile(page.id)).toEqual({ disposition: "confirmed", incidentId: "i1", pageId: "a1" });
      expect(events.map((e) => e.code)).toEqual(alerts ? [] : ["page_by_incident", "page_by_incident"]);

      // And the rest of the incident's life.
      expect(await as(null).sync({ service, generation: 1, mode: "live" })).toEqual({ disposition: "confirmed", incidentId: "i1" });
      const rest = [effect(3, { kind: "note", reason: "symptoms", severity, peak: severity, signals }),
        ...(alerts ? [effect(4, { kind: "cancel", notificationId: page.id })] : []), effect(5, { kind: "resolve", reason: "healthy" })];
      for (const e of rest) expect(await as(e).deliver(e)).toMatchObject({ disposition: "confirmed", incidentId: "i1" });
      expect(written()).toEqual(texts);
      const created = (path: string) => fake.requests.filter((r) => r.method === "POST" && r.path === path).length;
      expect([fake.creates, created("/api/alert"), fake.notes.length]).toEqual([1, alerts, 1]);
      expect(fake.requests.filter((r) => r.method === "PUT")).toEqual([]);
      expect(fake.unexpected).toEqual([]);
    });
});

it("says why a close-out closed the incident: a switch to shadow, or monitoring removed by a reviewed retirement", () => {
  const note = (reason: "switched_to_shadow" | "monitoring_removed") => noteText({ kind: "note", reason, severity: null, peak: "critical",
    signals: [], at: Date.UTC(2026, 0, 1) } as unknown as Extract<Effect, { kind: "note" }>, "marker").split("\n")[0];
  expect(note("monitoring_removed")).toBe("**Monitoring removed: this service is no longer monitored, so this incident is closed** " +
    "at 2026-01-01T00:00:00.000Z: active severity none, peak critical.");
  expect(note("switched_to_shadow")).toBe("**Switched to shadow: monitoring no longer pages for this service, so this incident is closed** " +
    "at 2026-01-01T00:00:00.000Z: active severity none, peak critical.");
});

describe("owners", () => {
  const OWNERS = ["user-1", "user-2"];
  /** Any answer OneUptime may give: its own refusal is a 422, before anything is saved. */
  const refuse = (status: number, headers?: Record<string, string>) => () => json({ message: "not allowed" }, status, headers);
  const owned = (h: ReturnType<typeof harness>, model: "incident" | "alert") =>
    h.fake.requests.filter((r) => r.path === `/api/${model}`).map((r) => r.body!.miscDataProps?.ownerUsers);
  const deliver = (h: ReturnType<typeof harness>, effect: Effect, attempts: number, owners: string[] | null = OWNERS) =>
    h.factory({ routing: ROUTING, ...(owners && { owners }), ...h.links, effect, attempts, lastWriteAt: effect.at })!.deliver(effect);

  it("names the service's owners on the incident and on each alert that pages, and nothing else changes", async () => {
    const h = harness(), plain = harness();
    const opened = await deliver(h, h.open("major"), 1);
    expect(opened).toEqual({ disposition: "confirmed", incidentId: "i1" });
    h.links.incidentId = "i1";
    expect(await deliver(h, h.page("major"), 1)).toMatchObject({ disposition: "confirmed", pageId: "a1" });
    await plain.run(plain.open("major"));
    await plain.run(plain.page("major"));
    expect(owned(h, "incident")).toEqual([OWNERS]);
    expect(owned(h, "alert")).toEqual([OWNERS]);
    // Beside the data, never in it: the rows and the on-call policy are what they are without owners.
    expect(h.fake.incidents).toEqual(plain.fake.incidents);
    expect(h.fake.alerts).toEqual(plain.fake.alerts);
    expect(h.fake.alerts[0]!.onCallDutyPolicies).toEqual([{ _id: "policy-major" }]);
    expect(h.events).toEqual([]);
  });

  it("names them on an incident that opens as Minor, beside the policy it pages itself", async () => {
    const h = harness();
    await deliver(h, h.minor().open, 1);
    expect(owned(h, "incident")).toEqual([OWNERS]);
    expect(h.fake.incidents[0]!.onCallDutyPolicies).toEqual([{ _id: "policy-minor" }]);
  });

  it("names nobody when the service's owners are not known", async () => {
    for (const owners of [null, []]) {
      const h = harness();
      expect(await deliver(h, h.open("major"), 1, owners)).toMatchObject({ disposition: "confirmed" });
      expect(h.fake.requests.at(-1)!.body).not.toHaveProperty("miscDataProps");
    }
  });

  it.each([400, 401, 403, 422])("still opens and pages, in the same delivery, when OneUptime refuses the owners with %i", async (status) => {
    const h = harness();
    h.fake.fail("POST", "/api/incident", refuse(status));
    h.fake.fail("POST", "/api/alert", refuse(status));
    expect(await deliver(h, h.open("critical"), 1)).toEqual({ disposition: "confirmed", incidentId: "i1" });
    h.links.incidentId = "i1";
    expect(await deliver(h, h.page("critical"), 1)).toMatchObject({ disposition: "confirmed", pageId: "a1" });
    expect(owned(h, "incident")).toEqual([OWNERS, undefined]);
    expect(owned(h, "alert")).toEqual([OWNERS, undefined]);
    expect(h.fake.incidents).toHaveLength(1);
    expect(h.fake.phoneCalls(T0)).toEqual([{ alertId: "a1", at: T0 }]);
    expect(h.events).toMatchObject([{ code: "owners_refused", kind: "open", status }, { code: "owners_refused", kind: "page", status }]);
    expect(leaks(h.events)).toEqual([]);
  });

  it("gives up only when the create without owners is refused too", async () => {
    const h = harness();
    h.fake.fail("POST", "/api/incident", refuse(422), 2);
    expect(await deliver(h, h.open(), 1)).toEqual({ disposition: "rejected" });
    expect(owned(h, "incident")).toEqual([OWNERS, undefined]);
    expect(h.fake.incidents).toEqual([]);
  });

  it("does not send a second create after a rate limit, a redirect, a lost claim or an answer that may have saved it", async () => {
    const answers: [Mode, object][] = [
      [refuse(429, { "retry-after": "7" }), { disposition: "rejected", retryAfterMs: 7000 }],
      [() => new Response(null, { status: 302 }), { disposition: "rejected" }],
      [refuse(500), { disposition: "uncertain" }],
      ["commit-then-hang", { disposition: "uncertain" }],
    ];
    for (const [mode, receipt] of answers) {
      const h = harness();
      h.fake.fail("POST", "/api/incident", mode);
      expect(await deliver(h, h.open(), 1)).toMatchObject(receipt);
      expect(owned(h, "incident")).toEqual([OWNERS]);
      expect(h.events.map((e) => e.code)).not.toContain("owners_refused");
    }
    const h = harness(), e = h.open();
    const lost = h.factory({ routing: ROUTING, owners: OWNERS, effect: e, attempts: 1, canWrite: async () => false })!;
    expect(await lost.deliver(e)).toEqual({ disposition: "rejected" });
    expect(h.fake.creates).toBe(0);
    expect(h.events.map((x) => x.code)).not.toContain("owners_refused");
  });

  it("names them only on an effect's first claim, so a create that keeps failing with them goes out without", async () => {
    const h = harness(), e = h.open("critical");
    h.fake.fail("POST", "/api/incident", refuse(500));
    expect(await deliver(h, e, 1)).toMatchObject({ disposition: "uncertain" });
    h.fake.now += QUIET;
    expect(await h.factory({ routing: ROUTING, owners: OWNERS, effect: e, attempts: 2, lastWriteAt: e.at })!.reconcile(e.id)).toMatchObject({ disposition: "rejected" });
    expect(await deliver(h, e, 3)).toEqual({ disposition: "confirmed", incidentId: "i1" });
    expect(owned(h, "incident")).toEqual([OWNERS, undefined]);
  });
});
