import { describe, expect, it } from "vitest";
import { alertDescription, alertTitle, incidentDescription, incidentMarker, incidentTitle, noteText, telemetryQuery } from "../src/delivery-text.js";
import type { Effect } from "../src/episodes.js";
import type { Symptom } from "../src/signals.js";

const service = "shop.example.test", at = Date.UTC(2026, 0, 12, 10);
const dashboard = "https://oneuptime.example.test/dashboard/project-1";
type Of<K extends Effect["kind"]> = Extract<Effect, { kind: K }>;
const base = { id: "e", generation: 1, service, mode: "live" as const, at };
const client = (active = true, hosts = [service]): Symptom => ({ key: "http_4xx_spike", check: "http_4xx_spike", source: "edge", active, severity: "minor", at,
  evidence: { hosts, responses: 1825, failures: 1, app4xx: 142, minutes: 5, topRoutes: [], estimated: true, baseline: { responses: 1700, app4xx: 9 },
    details: { minutes: 5, statuses: [{ status: 400, count: 71 }, { status: 404, count: 7 }], scan: { count: 49, clients: 2 }, clients: 31,
      routes: [{ host: service, route: "/api/hotel/", status: 400, count: 70 }, { host: service, route: "/ships/{id}/", status: 404, count: 7 }] } } });
const failure: Symptom = { key: "http_5xx", check: "http_5xx", source: "edge", active: true, severity: "major", at,
  evidence: { hosts: [service, "brand.example.test"], responses: 2013, failures: 124, app4xx: 3, minutes: 15, topRoutes: [],
    details: { minutes: 5, statuses: [{ status: 502, count: 27 }], routes: [{ host: "brand.example.test", route: "/api/v3/autocomplete", status: 502, count: 13 }] } } };

describe("what a person reads", () => {
  it("counts the 4xx answers of a 4xx spike, not the server errors, and says which requests they were", () => {
    const text = incidentDescription({ ...base, kind: "open", severity: "minor", signals: [client()] } as Of<"open">, "m", "g", dashboard);
    expect(text).toContain("about 142 of 1825 requests got a 4xx over 5 min (a week earlier: 9 of 1700)");
    expect(text).not.toContain("1/1825 failed");
    expect(text).toContain("  - Most frequent in the last 5 min:\n  - **400** ×71: `/api/hotel/` ×70\n  - **404** ×7: `/ships/{id}/` ×7\n  - From at least 31 addresses\n" +
      "  - Not counted: 49 rejected requests from 2 addresses trying many different paths, which looks like a scan");
  });

  it("names the host of each route when several share the service", () => {
    const text = noteText({ ...base, kind: "note", reason: "promotion", severity: "major", peak: "major", signals: [failure] }, "m");
    expect(text).toContain("124/2013 failed over 15 min");
    expect(text).toContain("**502** ×27: `brand.example.test/api/v3/autocomplete` ×13");
  });

  it("keeps a cleared symptom to one line", () => {
    const text = noteText({ ...base, kind: "note", reason: "recovered", severity: null, peak: "minor", signals: [client(false)] }, "m");
    expect(text).not.toContain("Most frequent");
  });

  it("puts the cause in the alert people are paged with", () => {
    const page: Of<"page"> = { ...base, kind: "page", severity: "major", callAt: at, signals: [failure] };
    expect(alertTitle(page)).toBe("shop.example.test (major): 124 of 2013 requests failed in 15 min, mostly 502 on /api/v3/autocomplete");
    expect(alertDescription(page, "i", "t", "m", dashboard)).toMatch(/^- `http_5xx` major.*124\/2013 failed over 15 min\n[^]*autocomplete[^]*page: e$/m);
    // Work queued by the previous version has no signals.
    const { signals: _, ...old } = page;
    expect(alertTitle(old)).toBe("shop.example.test (major): failure");
    expect(alertDescription(old, "i", "t", "m", dashboard)).toMatch(/^\[Open the incident\]\([^]*\n\nNotification for OneUptime incident/);
  });

  it("stays inert whatever a path holds", () => {
    const odd = structuredClone(failure);
    (odd.evidence as { details: { routes: { route: string }[] } }).details.routes[0]!.route = "/a`**b**\n# c";
    const text = noteText({ ...base, kind: "note", reason: "promotion", severity: "major", peak: "major", signals: [odd] }, "m");
    expect(text).toContain("`brand.example.test/a**b**# c` ×13");
  });
});

describe("a title that says what is wrong", () => {
  const title = (check: string, evidence: object, ...more: Symptom[]) => incidentTitle({ ...base, kind: "open", severity: "major", signals: [
    { key: check, check, source: "host", active: true, severity: "major", at, evidence } as unknown as Symptom, ...more] } as Of<"open">);
  const node = "worker.shop.example.test";

  it.each([
    ["http_unavailable", { hosts: [service], responses: 40, failures: 40, minutes: 3, topRoutes: [] }, "down, 40 of 40 requests failed in 3 min"],
    ["brand_unreachable", { hosts: ["brand.example.test"], responses: 9, failures: 9, minutes: 3, topRoutes: [] }, "brand.example.test down, 9 of 9 requests failed in 3 min"],
    ["http_4xx_spike", client().evidence, "about 142 of 1825 requests rejected in 5 min, mostly 400 on /api/hotel/"],
    ["container_restart", { node, workload: "shop/web", exitCode: 137, oom: true }, "shop/web stopped unexpectedly (out of memory)"],
    ["container_restart", { node, workload: "shop/web", exitCode: 1 }, "shop/web stopped unexpectedly (exit code 1)"],
    ["restart_loop", { node, workload: "shop/web" }, "shop/web keeps restarting"],
    ["memory_high", { node, workload: "host", memoryPct: 96 }, "memory high on worker.shop.example.test (96%)"],
    ["agent_silent", { node, deadline: at }, "worker.shop.example.test stopped reporting"],
    ["something_new", { node }, "something_new"],
  ])("%s", (check, evidence, text) => { expect(title(check, evidence)).toBe(`${service}: ${text}`); });

  it("counts the other problems, and leads with the worst", () => {
    expect(incidentTitle({ ...base, kind: "open", severity: "major", signals: [client(), failure] } as Of<"open">))
      .toBe(`${service}: 124 of 2013 requests failed in 15 min, mostly 502 on /api/v3/autocomplete (+1 more)`);
    expect(incidentTitle({ ...base, kind: "open", severity: "major", signals: [] } as Of<"open">)).toBe(`${service}: major failure`);
  });
});

describe("links to what was logged", () => {
  const opened = { ...base, at: at + 3 * 60_000, kind: "open", severity: "major", signals: [failure] } as Of<"open">;
  const link = (text: string, name: string) => new URL(new RegExp(`\\[${name}\\]\\((\\S+?)\\)`).exec(text)![1]!);
  const window = { range: "Custom", start: "2026-01-12T09:30:00.000Z", end: "2026-01-12T10:33:00.000Z" };

  it("opens the service's logs and traces around the start, on all its servers", () => {
    const text = incidentDescription(opened, "m", "g", dashboard);
    const logs = link(text, "Logs"), traces = link(text, "Traces");
    expect(logs.origin + logs.pathname).toBe(`${dashboard}/logs`);
    expect(Object.fromEntries(logs.searchParams)).toEqual({ filters: JSON.stringify([["attributes.resource.service.name", [service]]]), ...window });
    expect(traces.origin + traces.pathname).toBe(`${dashboard}/traces`);
    expect(Object.fromEntries(traces.searchParams)).toEqual({ search: `@resource.service.name:${service}`, ...window });
  });

  it("links the incident from the alert", () => {
    const text = alertDescription({ ...opened, kind: "page", callAt: at } as Of<"page">, "i1", "t", "m", dashboard);
    expect(link(text, "Open the incident").href).toBe(`${dashboard}/incidents/i1`);
    expect(link(text, "Logs").pathname).toBe("/dashboard/project-1/logs");
  });

  it("shows the same logs inside the incident, with its Traces tab narrowed alike", () => {
    expect(telemetryQuery(opened)).toEqual({ telemetryType: "Log", metricViewData: null, telemetryQuery: {
      attributes: { "resource.service.name": service },
      time: { _type: "InBetween", startValue: window.start, endValue: window.end } } });
  });

  it("looks back no further than two hours, whatever the evidence says", () => {
    const old = { ...opened, signals: [{ ...failure, at: at - 86_400_000 }] } as Of<"open">;
    expect(telemetryQuery(old)!.telemetryQuery.time.startValue).toBe("2026-01-12T08:03:00.000Z");
  });

  it("says the same about a droplet as ever, byte for byte, whether or not the Cloudflare account is known", () => {
    const o = { ...opened, at, signals: [{ ...failure, evidence: { hosts: [service], responses: 2013, failures: 124, app4xx: 3, minutes: 15, topRoutes: [] } }] } as Of<"open">;
    const range = "range=Custom&start=2026-01-12T09%3A30%3A00.000Z&end=2026-01-12T10%3A30%3A00.000Z";
    const linked = `[Logs](${dashboard}/logs?filters=%5B%5B%22attributes.resource.service.name%22%2C%5B%22shop.example.test%22%5D%5D%5D&${range}) | ` +
      `[Traces](${dashboard}/traces?search=%40resource.service.name%3Ashop.example.test&${range})`;
    const line = "- `http_5xx` major, edge, active at 2026-01-12T10:00:00.000Z: hosts `shop.example.test`; 124/2013 failed over 15 min";
    for (const account of [undefined, "c".repeat(32)]) {
      expect(incidentDescription(o, "m", "g", dashboard, account)).toBe(`${linked}\n\n` +
        "Grouped incident for `shop.example.test`, opened by the infra monitoring coordinator at 2026-01-12T10:00:00.000Z with severity **major** (incident generation 1).\n\n" +
        `Evidence:\n${line}\n\n` +
        "Private timeline: internal notes only, no status page or subscriber notice. Paging uses linked notification alerts:\n" +
        "acknowledge the alert you were paged for. Acknowledging or resolving this incident also stops them, within about a minute.\n\nCorrelation: m g");
      expect(alertDescription({ ...o, kind: "page", callAt: at } as Of<"page">, "i1", "t", "m", dashboard, account)).toBe(`${line}\n\n` +
        `[Open the incident](${dashboard}/incidents/i1) | ${linked}\n\n` +
        "Notification for OneUptime incident `i1` (`shop.example.test`), severity **major**. Acknowledge to stop this notification's escalation; the incident timeline holds the evidence.\n\n" +
        "page: e\nCorrelation: t m");
    }
  });
});

describe("the link to a Worker's logs", () => {
  const account = "c".repeat(32);
  const url = `https://dash.cloudflare.com/${account}/workers/services/view/shop-web/production/observability`;
  const time = "Choose the time in the Worker logs: the link can't set it. Cloudflare keeps logs for up to 7 days, and only if logs are on for this Worker.";
  const failed = "For failed requests, look for `server_failed`: sites on our web base write it with path and status.";
  const crashed = "For a crash, look for the error. The path is with it if the Worker also logs each request.";
  const worker = (check: string, active = true) => ({ key: check, check, source: "runs", active, severity: "major", at,
    evidence: check === "worker_crash" ? { worker: "shop-web", crashes: 12, runs: 180, minutes: 15 } : failure.evidence }) as unknown as Symptom;
  const open = (...signals: Symptom[]) => ({ ...base, service: "shop-web.worker.internal", kind: "open", severity: "major", signals }) as Of<"open">;
  const page = (...signals: Symptom[]) => ({ ...open(...signals), kind: "page", callAt: at }) as Of<"page">;
  /** What comes before the empty line that ends the links. */
  const top = (e: Of<"open">) => incidentDescription(e, "m", "g", dashboard, account).split("\n\n")[0];

  it("opens the incident's description, and says what to look for", () => {
    expect(top(open(worker("http_5xx")))).toBe(`[Worker logs](${url})\n${time}\n${failed}`);
    expect(top(open(worker("http_unavailable")))).toBe(`[Worker logs](${url})\n${time}\n${failed}`);
    expect(top(open(worker("brand_unreachable")))).toBe(`[Worker logs](${url})\n${time}\n${failed}`);
    expect(top(open(worker("worker_crash")))).toBe(`[Worker logs](${url})\n${time}\n${crashed}`);
    expect(top(open(worker("http_5xx"), worker("worker_crash")))).toBe(`[Worker logs](${url})\n${time}\n${crashed}\n${failed}`);
  });

  it("gives no advice that doesn't fit: the base writes no line for a 4xx, and a cleared crash is over", () => {
    expect(top(open(client()))).toBe(`[Worker logs](${url})\n${time}`);
    expect(top(open(client(), worker("worker_crash", false)))).toBe(`[Worker logs](${url})\n${time}`);
  });

  it("is in the alert too, where a droplet has its links", () => {
    expect(alertDescription(page(worker("worker_crash")), "i1", "t", "m", dashboard, account)).toContain(
      `\n\n[Open the incident](${dashboard}/incidents/i1) | [Worker logs](${url})\n${time}\n${crashed}\n\nNotification for`);
    // Work queued by the previous version has no signals.
    const { signals: _, ...old } = page();
    expect(alertDescription(old, "i1", "t", "m", dashboard, account)).toMatch(/^\[Open the incident\]\(\S+\) \| \[Worker logs\]\(\S+\)\nChoose [^\n]+\n\nNotification/);
  });

  it("adds only that: the rest of both texts stays as it was, and the correlation lines stay last", () => {
    const o = open(worker("http_5xx"), worker("worker_crash")), p = page(worker("http_5xx"));
    expect(incidentDescription(o, "m", "g", dashboard, account).split("\n\n").slice(1).join("\n\n")).toBe(incidentDescription(o, "m", "g", dashboard));
    expect(alertDescription(p, "i1", "t", "m", dashboard, account).replace(` | [Worker logs](${url})\n${time}\n${failed}`, ""))
      .toBe(alertDescription(p, "i1", "t", "m", dashboard));
  });

  it("is left out when the account isn't known, and OneUptime is never asked for a Worker's logs", () => {
    for (const text of [incidentDescription(open(worker("http_5xx")), "m", "g", dashboard), alertDescription(page(worker("http_5xx")), "i1", "t", "m", dashboard)]) {
      expect(text).not.toMatch(/logs/i);
    }
    expect(telemetryQuery(open(worker("http_5xx")))).toBeNull();
    expect(incidentDescription(open(worker("http_5xx")), "m", "g", dashboard, account)).not.toContain("[Logs]");
  });
});

describe("what a person reads about a Worker", () => {
  it("names the missing pages, why they count and what to do", () => {
    const missing = (pages: object[], more = 0, active = true): Symptom => ({ key: "missing_page", check: "http_4xx_spike", source: "edge", active, severity: "minor", at,
      evidence: { missing: pages, more } } as Symptom);
    const open = (s: Symptom) => ({ ...base, service: "site.worker.internal", kind: "open", severity: "minor", signals: [s] }) as Of<"open">;
    const lines = (s: Symptom) => incidentDescription(open(s), "m", "g", dashboard).split("\n").filter((l) => /^ *- /.test(l));
    const old = { host: "www.example.test", route: "/blog/rome", worked: "2027-01-09" }, link = { host: "www.example.test", route: "/guides", linked: 3 };
    expect(incidentTitle(open(missing([old])))).toBe("site: /blog/rome is missing (404), it worked on 2027-01-09");
    expect(incidentTitle(open(missing([link, old], 4)))).toBe("site: /guides is missing (404), our own site links to it (and 5 more pages)");
    const shown = lines(missing([link, old], 4));
    expect(shown[0]).toMatch(/^- `missing_page` minor, edge, active at .*: 6 pages answer 404$/);
    expect(shown.slice(1, 4)).toEqual(["  - `www.example.test/guides`: our own site links to it (3 addresses came that way)",
      "  - `www.example.test/blog/rome`: it last worked on 2027-01-09", "  - and 4 more"]);
    expect(shown[4]).toContain("fix that link too");
    expect(shown[5]).toContain("redirect it or answer 410");
    const ours = { host: "www.example.test", route: "/cookies", from: "/", gone: true };
    expect(incidentTitle(open(missing([ours])))).toBe("site: /cookies is missing (410), our page / links to it");
    expect(lines(missing([ours]))[0]).toMatch(/: a page answers 410$/);
    expect(lines(missing([{ ...ours, worked: "2027-01-09" }, old])).slice(0, 2)).toEqual([expect.stringMatching(/: 2 pages answer 404 or 410$/),
      "  - `www.example.test/cookies`: it last worked on 2027-01-09, and our own page `/` links to it"]);
    expect(lines(missing([old])).join()).not.toContain("fix that link");
    expect(lines(missing([], 0, false))).toEqual([expect.stringMatching(/cleared at .*: no further page is missing$/)]);
  });

  const worker = "mail-engine", engine = "mail-engine.worker.internal";
  const job = (evidence: object, active = true): Symptom => ({ key: "scheduled_job:x", check: "scheduled_job", source: "runs", active, severity: "major", at,
    evidence: { worker, cron: "*/5 * * * *", failed: 0, missed: 0, due: Date.UTC(2027, 0, 1, 10, 5), ...evidence } });
  const schedules = (removed: string[], added: string[], active = true): Symptom => ({ key: "schedule_removed", check: "schedule_removed",
    source: "runs", active, severity: "minor", at, evidence: { worker, removed, added } });
  const crashes = (extra: object = {}): Symptom => ({ key: "worker_crash", check: "worker_crash", source: "runs", active: true, severity: "major", at,
    evidence: { worker, crashes: 12, runs: 180, minutes: 15, ...extra } });
  const open = (...signals: Symptom[]) => ({ ...base, service: engine, kind: "open", severity: "major", signals }) as Of<"open">;
  /** The evidence part of a symptom's line. */
  const says = (s: Symptom) => incidentDescription(open(s), "m", "g", dashboard).split("\n").find((l) => l.startsWith("- "))!.replace(/^.*?Z: /, "");

  it.each([
    ["failed", { failed: 2, status: "scriptThrewException" }, "job `*/5 * * * *` failed 2 times in a row, last due 2027-01-01T10:05:00.000Z (`scriptThrewException`)"],
    ["failed once", { failed: 1, status: "exceededCpu" }, "job `*/5 * * * *` failed, due 2027-01-01T10:05:00.000Z (`exceededCpu`)"],
    ["missed once", { cron: "0 3 * * *", missed: 1, due: Date.UTC(2027, 0, 1, 3) }, "job `0 3 * * *` did not start, due 2027-01-01T03:00:00.000Z"],
    ["missed", { missed: 3 }, "job `*/5 * * * *` did not start 3 times in a row, last due 2027-01-01T10:05:00.000Z"],
    // The last run may be the one that never started, so a status here would be read as its own.
    ["failed and missed", { failed: 2, missed: 1, status: "exceededCpu" }, "job `*/5 * * * *` failed or did not start 3 times in a row (1 not started), last due 2027-01-01T10:05:00.000Z"],
    ["failed for long", { failed: 20 }, "job `*/5 * * * *` failed at least 20 times in a row, last due 2027-01-01T10:05:00.000Z"],
    ["failed and missed for long", { failed: 15, missed: 5 }, "job `*/5 * * * *` failed or did not start at least 20 times in a row (5 not started), last due 2027-01-01T10:05:00.000Z"],
  ])("a job that %s", (_, evidence, text) => { expect(says(job(evidence))).toBe(text); });

  it("a job that is well again, or gone", () => {
    expect(says(job({}, false))).toBe("job `*/5 * * * *` is no longer failing");
  });

  it("crashes, and whether the numbers are estimates", () => {
    expect(says(crashes({ estimated: true }))).toBe("about 12 of 180 runs crashed over 15 min");
    expect(says(crashes())).toBe("12 of 180 runs crashed over 15 min");
  });

  it("removed schedules", () => {
    expect(says(schedules(["0 3 * * *"], ["0 4 * * *"]))).toBe("schedule removed: `0 3 * * *`; added: `0 4 * * *`");
    expect(says(schedules(["0 3 * * *"], []))).toBe("schedule removed: `0 3 * * *`");
    expect(says(schedules(["0 3 * * *"], Array.from({ length: 12 }, (_, i) => `${i} 4 * * *`)))).toMatch(/added: `0 4 .*`9 4 \* \* \*` and 2 more$/);
    expect(says(schedules(["0 3 * * *"], [], false))).toBe("schedule `0 3 * * *`: its removal was reported before");
  });

  it("shows the Worker's plain name, and keeps the full one in markers and page ids", async () => {
    const id = `${engine}:1:2:page`;
    const page: Of<"page"> = { ...base, id, service: engine, kind: "page", severity: "major", callAt: at, signals: [job({ failed: 2 })] };
    expect(incidentTitle(open(job({ failed: 2 })))).toBe("mail-engine: job */5 * * * * failed 2 times in a row");
    expect(alertTitle(page)).toBe("mail-engine (major): job */5 * * * * failed 2 times in a row");
    expect(incidentDescription(open(job({ failed: 2 })), "m", "g", dashboard)).toContain("Grouped incident for `mail-engine`,");
    const text = alertDescription(page, "i", "t", "m", dashboard);
    expect(text).toContain("(`mail-engine`)");
    expect(text).toContain(`\npage: ${id}\n`);
    expect(await incidentMarker(engine, 1, at)).not.toBe(await incidentMarker(worker, 1, at));
  });
});
