import { describe, expect, it } from "vitest";
import { traceFetch } from "../../src/core/trace.js";
import type { FetchFn } from "../../src/core/http.js";

const now = () => new Date("2026-01-01T00:00:00.000Z");
function harness(answer: (url: string) => Response) {
  const lines: string[] = [];
  const fetch: FetchFn = async (url) => answer(url);
  return { lines, fetch: traceFetch(fetch, (l) => lines.push(l), now, "https://monitor.example.com") };
}
const json = (body: unknown, status = 200) => Response.json(body, { status });

describe("traceFetch", () => {
  it("shows a write's status and the reply's field names, never a value, a header or the request body", async () => {
    const h = harness(() => json({ success: true, errors: [], result: { id: "private-value" } }));
    const res = await h.fetch("https://api.example.com/v4/deployments?force=true", { method: "POST", body: "private-body", headers: { authorization: "Bearer private-token" } });
    expect(await res.json()).toEqual({ success: true, errors: [], result: { id: "private-value" } }); // The caller still reads it whole.
    expect(h.lines).toEqual(["2026-01-01T00:00:00.000Z POST api.example.com/v4/deployments?force=true 200 reply {success,errors,result} result {id} (0 ms)"]);
  });

  it("shows a failure with the API's own codes and messages, and leaves the reply readable or cancellable", async () => {
    const h = harness(() => json({ success: false, errors: [{ code: 10220, message: "secrets have changed" }], result: null }, 400));
    const res = await h.fetch("https://api.example.com/v4/x");
    await res.body?.cancel();
    expect(h.lines[0]).toMatch(/ GET api\.example\.com\/v4\/x 400 10220 secrets have changed \(0 ms\)$/);
  });

  it("a failed write of a key shows its codes only: the message may repeat the request", async () => {
    const h = harness(() => json({ success: false, errors: [{ code: 10021, message: "invalid text private-value" }] }, 400));
    for (const [method, path] of [["PUT", "workers/scripts/a/secrets"], ["PATCH", "workers/workers/a"], ["POST", "access/service_tokens"]]) await h.fetch(`https://api.example.com/v4/accounts/x/${path}`, { method: method! });
    expect(h.lines.map((l) => l.split(" ").slice(3).join(" "))).toEqual(Array(3).fill("400 codes 10021 (0 ms)"));
  });

  it("traces every request to the monitoring Worker, but no other successful read", async () => {
    const h = harness(() => json({ ok: true }));
    await h.fetch("https://api.example.com/list");
    await h.fetch("https://status.example.com/api/monitor/get-list", { method: "POST" });
    await h.fetch("https://monitor.example.com/v1/status?service=a.example.com");
    expect(h.lines).toEqual(["2026-01-01T00:00:00.000Z GET monitor.example.com/v1/status?service=a.example.com 200 (0 ms)"]);
  });

  it("never traces Telegram, whose URLs carry the bot token", async () => {
    const h = harness(() => json({ ok: false }, 400));
    await h.fetch("https://api.telegram.org/botprivate-token/sendMessage", { method: "POST" });
    expect(h.lines).toEqual([]);
  });

  it("names the kind of failure when nothing answered, and rethrows it", async () => {
    const h = harness(() => { throw new TypeError("private detail"); });
    await expect(h.fetch("https://api.example.com/x")).rejects.toThrow("private detail");
    expect(h.lines).toEqual(["2026-01-01T00:00:00.000Z GET api.example.com/x no answer: TypeError (0 ms)"]);
  });

  it("survives a reply that is not JSON, is empty or is too large", async () => {
    for (const body of ["<html>", null, "x".repeat(200_000)]) {
      const h = harness(() => new Response(body, { status: 502 }));
      const res = await h.fetch("https://api.example.com/x");
      expect(await res.text()).toBe(body ?? "");
      expect(h.lines[0]).toMatch(/ 502 \(0 ms\)$/);
    }
  });
});
