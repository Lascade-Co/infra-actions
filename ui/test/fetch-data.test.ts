import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { create } from "tar";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildData } from "../scripts/fetch-data.ts";

const examples = join(dirname(fileURLToPath(import.meta.url)), "../../examples/infra");
const token = "tok-123";
const env = { CF_PAGES_BRANCH: "main", INFRA_DATA_TOKEN: token, INFRA_REPO: "org/infra" };
const snapshot = { version: 1, generated_at: "2026-01-01T00:00:00Z", droplets: [{ name: "a.example.com" }] };

let tmp: string;
let tarball: Buffer;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "fetch-data-test-"));
  const top = join(tmp, "org-infra-abc123");
  for (const d of ["droplets", "profiles", ".github"]) mkdirSync(join(top, d), { recursive: true });
  writeFileSync(join(top, "account.yaml"), "github:\n  infra_repo: org/infra\n");
  writeFileSync(join(top, "droplets/a.example.com.yaml"), "x: 1\n");
  writeFileSync(join(top, "profiles/p.yaml"), "y: 2\n");
  writeFileSync(join(top, "README.md"), "# hi\n");
  writeFileSync(join(top, ".github/x.yml"), "z: 3\n");
  const out = join(tmp, "t.tgz");
  await create({ gzip: true, file: out, cwd: tmp }, ["org-infra-abc123"]);
  tarball = readFileSync(out);
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function fakeFetch(snapshotStatus = 200) {
  const calls: { url: string; auth: string | null }[] = [];
  const fn = (async (url: string, init?: RequestInit) => {
    calls.push({ url, auth: new Headers(init?.headers).get("Authorization") });
    if (url.endsWith("/tarball/main")) return new Response(new Uint8Array(tarball));
    if (url.endsWith("/commits/main")) return Response.json({ sha: "abc123", commit: { committer: { date: "2026-02-03T04:05:06Z" } } });
    if (url.includes("/contents/snapshot.json")) {
      return snapshotStatus === 200
        ? Response.json({ content: Buffer.from(JSON.stringify(snapshot)).toString("base64") })
        : new Response("nope", { status: snapshotStatus });
    }
    return new Response("?", { status: 500 });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

describe("buildData", () => {
  it("uses examples off main", async () => {
    const f = vi.fn();
    const d = await buildData({ ...env, CF_PAGES_BRANCH: "preview-x" }, f as unknown as typeof fetch, examples);
    expect(d.source).toBe("examples");
    expect(d.commit).toBeNull();
    expect(Object.keys(d.files)).toContain("account.yaml");
    expect(f).not.toHaveBeenCalled();
  });

  it("uses examples without token", async () => {
    const f = vi.fn();
    const d = await buildData({ CF_PAGES_BRANCH: "main", INFRA_REPO: "org/infra" }, f as unknown as typeof fetch, examples);
    expect(d.source).toBe("examples");
    expect(f).not.toHaveBeenCalled();
  });

  it("reads tarball, commit and snapshot on main", async () => {
    const { fn, calls } = fakeFetch();
    const d = await buildData(env, fn, examples);
    expect(d.source).toBe("infra");
    expect(Object.keys(d.files).sort()).toEqual(["account.yaml", "droplets/a.example.com.yaml", "profiles/p.yaml"]);
    expect(d.commit).toEqual({ sha: "abc123", date: "2026-02-03T04:05:06Z" });
    expect(d.snapshot?.droplets).toHaveLength(1);
    expect(calls).toHaveLength(3);
    for (const c of calls) expect(c.auth).toBe(`Bearer ${token}`);
  });

  it("missing snapshot is null", async () => {
    const d = await buildData(env, fakeFetch(404).fn, examples);
    expect(d.source).toBe("infra");
    expect(d.snapshot).toBeNull();
  });

  it("logs counts only", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    await buildData(env, fakeFetch().fn, examples);
    const lines = spy.mock.calls.map((c) => c.join(" "));
    spy.mockRestore();
    for (const l of lines) expect(l).not.toContain("example.com");
  });
});
