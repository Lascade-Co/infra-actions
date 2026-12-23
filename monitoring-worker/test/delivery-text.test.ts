import { describe, expect, it } from "vitest";
import { alertDescription, alertTitle, incidentDescription, noteText } from "../src/delivery-text.js";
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
