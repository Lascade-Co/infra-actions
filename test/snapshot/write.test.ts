import { describe, expect, it } from "vitest";
import { ApiError } from "../../src/core/http.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import type { RunContext } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import { buildSnapshot, parseSnapshot, renderSnapshot, type Snapshot } from "../../src/snapshot/index.js";
import { writeSnapshot } from "../../src/snapshot/write.js";
import { exampleFiles, observedDroplet } from "../helpers.js";

const TOKEN = "gh-secret-value-0003";
const FILE_URL = "https://api.github.com/repos/example-org/infra/contents/snapshot.json";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function snapshot(takenAt = "2026-12-01T00:00:00.000Z", extra: string[] = []): Snapshot {
  return buildSnapshot(
    [
      observedDroplet("shop.example.com", { id: 1, privateIpv4: "10.0.0.11" }),
      observedDroplet("db.example.com", { id: 2, privateIpv4: "10.0.0.12" }),
      observedDroplet("stray.example.com", { id: 3, privateIpv4: "10.0.0.13" }),
      ...extra.map((n, i) => observedDroplet(n, { id: 10 + i })),
    ],
    new Set(["shop.example.com", "db.example.com"]),
    { takenAt, infraCommit: "abc1234" },
  );
}

/** A small contents API for one file: GET returns the stored text and sha (or 404), PUT stores it. */
function fakeContents(stored?: { text: string; sha: string }, opts: { noBranch?: boolean } = {}) {
  const state = { stored, puts: [] as Array<Record<string, unknown>>, gets: 0 };
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";
    if (method === "GET" && url === `${FILE_URL}?ref=snapshot`) {
      state.gets++;
      if (opts.noBranch || !state.stored) return json(404, { message: "Not Found" });
      return json(200, { content: b64(state.stored.text).replace(/(.{60})/g, "$1\n"), encoding: "base64", sha: state.stored.sha });
    }
    if (method === "PUT" && url === FILE_URL) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      state.puts.push(body);
      // The token is in the error body so the test proves the message is redacted.
      if (opts.noBranch) return json(404, { message: `Branch snapshot not found (auth ${TOKEN})` });
      state.stored = { text: Buffer.from(String(body.content), "base64").toString("utf8"), sha: `sha-${state.puts.length}` };
      return json(201, { content: { sha: state.stored.sha } });
    }
    return json(500, { message: "unexpected request" });
  };
  return { fetch, state };
}

async function ctxWith(fetch: RunContext["fetch"]): Promise<RunContext> {
  const config = loadInfraFiles(await exampleFiles()).config!;
  return {
    mode: "drift",
    account: config.account,
    secrets: new Secrets({ INFRA_GH_TOKEN: TOKEN }),
    fetch,
    allowWrites: false,
    now: () => new Date("2026-12-01T00:00:00Z"),
    sleep: async () => {},
  };
}

describe("writeSnapshot", () => {
  it("creates the file when GET is 404", async () => {
    const api = fakeContents();
    const s = snapshot();
    expect(await writeSnapshot(await ctxWith(api.fetch), s)).toEqual({ written: true, reason: "created" });
    expect(api.state.puts).toHaveLength(1);
    const body = api.state.puts[0]!;
    expect(body).not.toHaveProperty("sha");
    expect(body.branch).toBe("snapshot");
    expect(body.message).toBe("Update the droplet snapshot: 3 droplet(s), 1 with no file");
    expect(Buffer.from(String(body.content), "base64").toString("utf8")).toBe(renderSnapshot(s));
  });

  it("updates with the current sha when droplets changed", async () => {
    const api = fakeContents({ text: renderSnapshot(snapshot()), sha: "old-sha" });
    const s = snapshot("2026-12-02T00:00:00.000Z", ["new.example.com"]);
    expect(await writeSnapshot(await ctxWith(api.fetch), s)).toEqual({ written: true, reason: "updated" });
    expect(api.state.puts).toHaveLength(1);
    expect(api.state.puts[0]!.sha).toBe("old-sha");
    expect(parseSnapshot(api.state.stored!.text)?.droplets).toHaveLength(4);
  });

  it("writes nothing when only taken_at differs", async () => {
    const api = fakeContents({ text: renderSnapshot(snapshot("2026-11-01T00:00:00.000Z")), sha: "old-sha" });
    expect(await writeSnapshot(await ctxWith(api.fetch), snapshot("2026-12-01T00:00:00.000Z"))).toEqual({ written: false, reason: "unchanged" });
    expect(api.state.gets).toBe(1);
    expect(api.state.puts).toHaveLength(0);
  });

  it("overwrites a file that isn't a valid snapshot", async () => {
    const api = fakeContents({ text: "oops", sha: "old-sha" });
    expect(await writeSnapshot(await ctxWith(api.fetch), snapshot())).toEqual({ written: true, reason: "updated" });
    expect(api.state.puts[0]!.sha).toBe("old-sha");
  });

  it("overwrites a version 1 file with no droplets array", async () => {
    const api = fakeContents({ text: JSON.stringify({ version: 1, droplets: "nope" }), sha: "old-sha" });
    expect(await writeSnapshot(await ctxWith(api.fetch), snapshot())).toEqual({ written: true, reason: "updated" });
  });

  it("a PUT 404 (no snapshot branch) throws an ApiError whose message says to create the branch", async () => {
    const api = fakeContents(undefined, { noBranch: true });
    const err = await writeSnapshot(await ctxWith(api.fetch), snapshot()).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(404);
    expect((err as ApiError).message).toContain("create the snapshot branch once");
    expect((err as ApiError).message).not.toContain(TOKEN);
  });
});
