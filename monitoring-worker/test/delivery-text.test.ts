import { describe, expect, it } from "vitest";
import { alertDescription, alertTitle, incidentDescription, incidentMarker, incidentTitle, noteText } from "../src/delivery-text.js";
import type { Effect } from "../src/episodes.js";
import type { Symptom } from "../src/signals.js";

const service = "shop.example.test", at = Date.UTC(2026, 0, 12, 10);
type Of<K extends Effect["kind"]> = Extract<Effect, { kind: K }>;
const base = { id: "e", generation: 1, service, mode: "live" as const, at };
const client = (active = true, hosts = [service]): Symptom => ({ key: "http_4xx_spike", check: "http_4xx_spike", source: "edge", active, severity: "minor", at,
  evidence: { hosts, responses: 1825, failures: 1, app4xx: 142, minutes: 5, topRoutes: [], estimated: true, baseline: { responses: 1700, app4xx: 9 },
    details: { minutes: 5, statuses: [{ status: 400, count: 71 }, { status: 404, count: 7 }], scan: { count: 49, clients: 2 },
      routes: [{ host: service, route: "/api/hotel/", status: 400, count: 70 }, { host: service, route: "/ships/{id}/", status: 404, count: 7 }] } } });
const failure: Symptom = { key: "http_5xx", check: "http_5xx", source: "edge", active: true, severity: "major", at,
  evidence: { hosts: [service, "brand.example.test"], responses: 2013, failures: 124, app4xx: 3, minutes: 15, topRoutes: [],
    details: { minutes: 5, statuses: [{ status: 502, count: 27 }], routes: [{ host: "brand.example.test", route: "/api/v3/autocomplete", status: 502, count: 13 }] } } };

describe("what a person reads", () => {
  it("counts the 4xx answers of a 4xx spike, not the server errors, and says which requests they were", () => {
    const text = incidentDescription({ ...base, kind: "open", severity: "minor", signals: [client()] } as Of<"open">, "m", "g");
    expect(text).toContain("about 142 of 1825 requests got a 4xx over 5 min (a week earlier: 9 of 1700)");
    expect(text).not.toContain("1/1825 failed");
    expect(text).toContain("  - Most frequent in the last 5 min:\n  - **400** ×71: `/api/hotel/` ×70\n  - **404** ×7: `/ships/{id}/` ×7\n" +
      "  - Not counted: 49 404s from 2 addresses trying many different paths, which looks like a scan");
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
    expect(alertTitle(page)).toBe("shop.example.test: major failure (http_5xx)");
    expect(alertDescription(page, "i", "t", "m")).toMatch(/^- `http_5xx` major.*124\/2013 failed over 15 min\n[^]*autocomplete[^]*page: e$/m);
    // Work queued by the previous version has no signals.
    const { signals: _, ...old } = page;
    expect(alertTitle(old)).toBe("shop.example.test: major failure");
    expect(alertDescription(old, "i", "t", "m")).toMatch(/^Notification for OneUptime incident/);
  });

  it("stays inert whatever a path holds", () => {
    const odd = structuredClone(failure);
    (odd.evidence as { details: { routes: { route: string }[] } }).details.routes[0]!.route = "/a`**b**\n# c";
    const text = noteText({ ...base, kind: "note", reason: "promotion", severity: "major", peak: "major", signals: [odd] }, "m");
    expect(text).toContain("`brand.example.test/a**b**# c` ×13");
  });
});

describe("what a person reads about a Worker", () => {
  const worker = "mail-engine", engine = "mail-engine.worker.internal";
  const job = (evidence: object, active = true): Symptom => ({ key: "scheduled_job:x", check: "scheduled_job", source: "runs", active, severity: "major", at,
    evidence: { worker, cron: "*/5 * * * *", failed: 0, missed: 0, due: Date.UTC(2027, 0, 1, 10, 5), ...evidence } });
  const schedules = (removed: string[], added: string[], active = true): Symptom => ({ key: "schedule_removed", check: "schedule_removed",
    source: "runs", active, severity: "minor", at, evidence: { worker, removed, added } });
  const crashes = (extra: object = {}): Symptom => ({ key: "worker_crash", check: "worker_crash", source: "runs", active: true, severity: "major", at,
    evidence: { worker, crashes: 12, runs: 180, minutes: 15, ...extra } });
  const open = (...signals: Symptom[]) => ({ ...base, service: engine, kind: "open", severity: "major", signals }) as Of<"open">;
  /** The evidence part of a symptom's line. */
  const says = (s: Symptom) => incidentDescription(open(s), "m", "g").split("\n").find((l) => l.startsWith("- "))!.replace(/^.*?Z: /, "");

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
    expect(incidentTitle(open(job({ failed: 2 })))).toBe("mail-engine: scheduled_job");
    expect(alertTitle(page)).toBe("mail-engine: major failure (scheduled_job)");
    expect(incidentDescription(open(job({ failed: 2 })), "m", "g")).toContain("Grouped incident for `mail-engine`,");
    const text = alertDescription(page, "i", "t", "m");
    expect(text).toContain("(`mail-engine`)");
    expect(text).toContain(`\npage: ${id}\n`);
    expect(await incidentMarker(engine, 1, at)).not.toBe(await incidentMarker(worker, 1, at));
  });
});
