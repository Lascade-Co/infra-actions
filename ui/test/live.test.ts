import { afterEach, describe, expect, it, vi } from "vitest";
import { search, type Found } from "../src/Find";
import { send } from "../src/editor/PullRequest";
import { amount, areaPath, linePath, niceMax, percent, short, took } from "../src/live/format";
import { serviceHealth, workerHealth } from "../src/live/health";
import type { Incident, ServiceStats } from "../src/live/types";
import { panel, pick } from "../src/live/use";
import { sizeText } from "../src/pages/size";

const stats = (s: Partial<ServiceStats> = {}): ServiceStats => ({ name: "a", perMinute: 100, errors15: 0, rejectedPerMinute: 0, trend: [], ...s });
const incident: Incident = { id: "1", title: "a: down", service: "a", severity: "Critical", openedAt: "2026-12-25T10:00:00Z", open: true, url: "https://example.com" };

describe("health", () => {
  it("an open incident wins over everything, even with no numbers", () => {
    expect(serviceHealth(undefined, [incident]).tone).toBe("bad");
    expect(workerHealth(undefined, [incident]).tone).toBe("bad");
  });
  it("no numbers is not the same as healthy", () => {
    expect(serviceHealth(undefined, []).tone).toBe("off");
    expect(workerHealth(undefined).tone).toBe("off");
  });
  it("5xx count from 5 failures and 1% of requests", () => {
    expect(serviceHealth(stats({ errors15: 15 }), []).tone).toBe("warn");
    expect(serviceHealth(stats({ errors15: 14 }), []).tone).toBe("ok");
    expect(serviceHealth(stats({ perMinute: 0.2, errors15: 3 }), []).tone).toBe("ok");
  });
  it("warns on many log errors and on many rejected requests", () => {
    expect(serviceHealth(stats(), [], 1000)).toEqual({ tone: "warn", text: "Log errors" });
    expect(serviceHealth(stats({ rejectedPerMinute: 10 }), [])).toEqual({ tone: "warn", text: "4xx high" });
  });
  it("a Worker's errors count against its runs of the day", () => {
    const w = { name: "w", perMinute: 1, trend: [1, 1, 1, 1] };
    expect(workerHealth({ ...w, errors24: 14 }).tone).toBe("ok");
    expect(workerHealth({ ...w, errors24: 15 }).tone).toBe("warn");
  });
});

describe("format", () => {
  it("numbers", () => {
    expect([7999, 72.4, 3.44, 0].map(amount)).toEqual(["7,999", "72", "3.4", "0"]);
    expect([12_000, 1500, 40, 0.5, 2e6].map(short)).toEqual(["12k", "1.5k", "40", "0.5", "2M"]);
    expect([155, 8000, 12_400].map(took)).toEqual(["155 ms", "8.0 s", "12 s"]);
    expect([0, 0.004, 0.62].map(percent)).toEqual(["0%", "<1%", "62%"]);
    expect([0, 0.3, 7, 10, 1001].map(niceMax)).toEqual([1, 0.4, 10, 10, 2000]);
  });
  it("a gap in the data is a gap in the line, and a lone point still shows", () => {
    expect(linePath([0, 10, null, 5, null], 10)).toBe("M0.00 100.00L25.00 0.00M75.00 50.00h0.01");
    expect(areaPath([0, 10, null, 5, null], 10)).toBe("M0.00 100L0.00 100.00L25.00 0.00L25.00 100Z");
  });
  it("droplet sizes in words", () => {
    expect(sizeText("s-2vcpu-4gb-amd")).toBe("2 vCPU, 4 GB");
    expect(sizeText("other")).toBe("other");
    expect(sizeText(null)).toBe("");
  });
});

it("one part of an answer can be off while the rest is there", () => {
  const live = { state: "ready" as const, data: { a: { ok: true as const, data: 1 }, b: { ok: false as const, why: "off" as const, message: "Not yet." } } };
  expect(panel(pick(live, (d) => d.a))).toEqual({ state: "ready", data: 1 });
  expect(panel<number>(pick(live, (d) => d.b))).toEqual({ state: "off", message: "Not yet." });
});

it("search puts names before hostnames and descriptions", () => {
  const f = (name: string, text = ""): Found => ({ name, view: "droplet", note: "", text: `${name} ${text}` });
  const all = [f("z.example.com", "shop.example.net"), f("old-shop.example.com"), f("shop.example.com")];
  expect(search(all, " SHOP ").map((x) => x.name)).toEqual(["shop.example.com", "old-shop.example.com", "z.example.com"]);
  expect(search(all, " ")).toEqual([]);
});

describe("asking for a pull request", () => {
  afterEach(() => vi.unstubAllGlobals());
  const ask = { path: "droplets/a.example.com.yaml", original: "a", text: "b", reason: "" };
  const answer = (body: unknown, status: number) => vi.stubGlobal("fetch", async () => Response.json(body, { status }));
  it("gives back the pull request, or why there is none", async () => {
    const made = { url: "https://github.com/example/infra/pull/1", number: 1 };
    answer(made, 201);
    expect(await send(ask)).toEqual({ made });
    answer({ error: "This file has changed on main." }, 409);
    expect(await send(ask)).toEqual({ problem: "This file has changed on main." });
  });
  it("a login page is not an answer, and a lost connection may have gone through", async () => {
    vi.stubGlobal("fetch", async () => new Response("<html>", { headers: { "content-type": "text/html" } }));
    expect(await send(ask)).toHaveProperty("problem");
    vi.stubGlobal("fetch", async () => Promise.reject(new TypeError("offline")));
    expect(await send(ask)).toEqual({ problem: expect.stringContaining("Check GitHub") });
  });
});
