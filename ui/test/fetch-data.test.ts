import { generateKeyPairSync, verify } from "crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { gzipSync } from "zlib";
import { create } from "tar";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildData, run, summaryLine } from "../scripts/fetch-data.ts";

const examples = join(dirname(fileURLToPath(import.meta.url)), "../../examples/infra");
const token = "tok-123";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
// PKCS#1, the form GitHub hands out.
const pem = privateKey.export({ type: "pkcs1", format: "pem" }) as string;
const env = { WORKERS_CI_BRANCH: "main", INFRA_APP_CLIENT_ID: "Iv1.test", INFRA_APP_PRIVATE_KEY: pem, INFRA_REPO: "org/infra" };
const snapshot = { version: 1, generated_at: "2026-01-01T00:00:00Z", droplets: [{ name: "a.example.com" }] };

let tmp: string;
let tarball: Buffer;

// A hand-made gzipped ustar archive, so a test can use any entry name.
// type "0" is a file, "2" a symlink (to `text`) and "1" a hard link (to `text`).
function rawTar(entries: Array<[name: string, text: string, type?: "0" | "1" | "2"]>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, text, type = "0"] of entries) {
    const body = Buffer.from(type === "0" ? text : "");
    const h = Buffer.alloc(512);
    h.write(name, 0, "utf8");
    h.write("0000644\0", 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write(body.length.toString(8).padStart(11, "0") + "\0", 124);
    h.write("00000000000\0", 136);
    h.write("        ", 148);
    h.write(type, 156);
    if (type !== "0") h.write(text, 157, "utf8");
    h.write("ustar\0" + "00", 257);
    const sum = h.reduce((a, b) => a + b, 0);
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "fetch-data-test-"));
  const top = join(tmp, "org-infra-abc123");
  for (const d of ["droplets", "profiles", "workers", ".github"]) mkdirSync(join(top, d), { recursive: true });
  writeFileSync(join(top, "account.yaml"), "github:\n  infra_repo: org/infra\n");
  writeFileSync(join(top, "droplets/a.example.com.yaml"), "x: 1\n");
  writeFileSync(join(top, "profiles/p.yaml"), "y: 2\n");
  writeFileSync(join(top, "workers/w.yaml"), "w: 1\n");
  writeFileSync(join(top, "README.md"), "# hi\n");
  writeFileSync(join(top, ".github/x.yml"), "z: 3\n");
  const out = join(tmp, "t.tgz");
  await create({ gzip: true, file: out, cwd: tmp }, ["org-infra-abc123"]);
  tarball = readFileSync(out);
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

interface Opts {
  snapshotStatus?: number;
  snapshotText?: string;
  tarball?: Buffer;
  tarballStatus?: number;
  installationStatus?: number;
  mintStatus?: number;
}

function fakeFetch(o: Opts = {}) {
  const calls: { url: string; auth: string | null }[] = [];
  const signIn: { url: string; auth: string | null; method: string; body: unknown }[] = [];
  const fn = (async (url: string, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("Authorization");
    if (url.endsWith("/installation") || url.includes("/app/installations/")) {
      signIn.push({ url, auth, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const mint = url.includes("/app/");
      const status = mint ? o.mintStatus : o.installationStatus;
      if (status) return new Response("x", { status });
      return Response.json(mint ? { token } : { id: 42 });
    }
    calls.push({ url, auth });
    if (url.endsWith("/tarball/abc123")) {
      return o.tarballStatus ? new Response("x", { status: o.tarballStatus }) : new Response(new Uint8Array(o.tarball ?? tarball));
    }
    if (url.endsWith("/commits/main")) return Response.json({ sha: "abc123", commit: { committer: { date: "2026-02-03T04:05:06Z" } } });
    if (url.includes("/contents/snapshot.json")) {
      if (o.snapshotStatus && o.snapshotStatus !== 200) return new Response("x", { status: o.snapshotStatus });
      const text = o.snapshotText ?? JSON.stringify(snapshot);
      return Response.json({ content: Buffer.from(text).toString("base64") });
    }
    return new Response("?", { status: 500 });
  }) as unknown as typeof fetch;
  return { fn, calls, signIn };
}

const withAccount = (yaml: string) => rawTar([["org-infra-abc123/account.yaml", yaml], ["org-infra-abc123/droplets/a.example.com.yaml", "x: 1\n"]]);

describe("buildData", () => {
  it("uses examples off main", async () => {
    const f = vi.fn();
    const d = await buildData({ ...env, WORKERS_CI_BRANCH: "preview-x" }, f as unknown as typeof fetch, examples);
    expect(d.source).toBe("examples");
    expect(d.commit).toBeNull();
    expect(Object.keys(d.files)).toContain("account.yaml");
    expect(Object.keys(d.files).some((k) => k.startsWith("droplets/"))).toBe(true);
    expect(Object.keys(d.files)).toContain("workers/site-web.yaml");
    expect(f).not.toHaveBeenCalled();
  });

  it("uses examples when only CF_PAGES_BRANCH says main", async () => {
    const f = vi.fn();
    const d = await buildData({ ...env, WORKERS_CI_BRANCH: undefined, CF_PAGES_BRANCH: "main" }, f as unknown as typeof fetch, examples);
    expect(d.source).toBe("examples");
    expect(f).not.toHaveBeenCalled();
  });

  it.each(["INFRA_APP_CLIENT_ID", "INFRA_APP_PRIVATE_KEY"])("uses examples without %s", async (name) => {
    const f = vi.fn();
    const d = await buildData({ ...env, [name]: undefined }, f as unknown as typeof fetch, examples);
    expect(d.source).toBe("examples");
    expect(Object.keys(d.files).some((k) => k.startsWith("droplets/"))).toBe(true);
    expect(f).not.toHaveBeenCalled();
  });

  it("uses examples without INFRA_REPO", async () => {
    const f = vi.fn();
    const d = await buildData({ ...env, INFRA_REPO: undefined }, f as unknown as typeof fetch, examples);
    expect(d.source).toBe("examples");
    expect(Object.keys(d.files).some((k) => k.startsWith("droplets/"))).toBe(true);
    expect(f).not.toHaveBeenCalled();
  });

  it("keeps only flat monitoring profiles and release manifests in examples and archives", async () => {
    const dir = join(tmp, "monitoring-examples");
    const wanted = { "monitoring/django.yaml": "name: django\n", "agent-releases/1.0.0.yaml": "version: 1.0.0\n" };
    const entries = Object.entries({
      ...wanted,
      "monitoring/readme.txt": "",
      "monitoring/.local.yaml": "",
      "monitoring/tmp/other.yaml": "",
      "agent-releases/build.zip": "",
      "agent-releases/latest.yaml": "",
      "agent-releases/temp/1.1.0.yaml": "",
    });
    for (const [path, text] of entries) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    const archive = rawTar(entries.map(([path, text]) => [`org-infra-abc123/${path}`, text]));
    expect((await buildData({}, vi.fn(), dir)).files).toEqual(wanted);
    expect((await buildData(env, fakeFetch({ tarball: archive }).fn, examples)).files).toEqual(wanted);
  });

  it("rejects links and oversized monitoring files in the archive without printing names", async () => {
    const t = rawTar([
      ["repo/monitoring/django.yaml", "whatever", "2"],
      ["repo/agent-releases/1.0.0.yaml", "x".repeat(256 * 1024 + 1)],
    ]);
    await expect(buildData(env, fakeFetch({ tarball: t }).fn, examples)).rejects.toThrow("reading the infra tarball failed (1 link, 1 file over 262144 bytes)");
  });

  it("reads tarball, commit and snapshot on main", async () => {
    const { fn, calls } = fakeFetch();
    const d = await buildData(env, fn, examples);
    expect(d.source).toBe("infra");
    expect(Object.keys(d.files).sort()).toEqual(["account.yaml", "droplets/a.example.com.yaml", "profiles/p.yaml", "workers/w.yaml"]);
    expect(d.commit).toEqual({ sha: "abc123", date: "2026-02-03T04:05:06Z" });
    expect(d.snapshot?.droplets).toHaveLength(1);
    expect(calls).toHaveLength(3);
    for (const c of calls) expect(c.auth).toBe(`Bearer ${token}`);
    expect(calls[2]!.url).toContain("ref=snapshot");
  });

  it("signs in as the App and asks for a token that can only read the infra repo", async () => {
    const { fn, signIn } = fakeFetch();
    await buildData(env, fn, examples);
    expect(signIn.map((c) => [c.method, c.url, c.body])).toEqual([
      ["GET", "https://api.github.com/repos/org/infra/installation", undefined],
      ["POST", "https://api.github.com/app/installations/42/access_tokens", { repositories: ["infra"], permissions: { contents: "read" } }],
    ]);
    for (const c of signIn) {
      const [head, claims, sig] = c.auth!.replace("Bearer ", "").split(".");
      expect(verify("sha256", Buffer.from(`${head}.${claims}`), publicKey, Buffer.from(sig!, "base64url"))).toBe(true);
      const { iss, iat, exp } = JSON.parse(Buffer.from(claims!, "base64url").toString());
      expect(iss).toBe("Iv1.test");
      expect(iat).toBeLessThan(Date.now() / 1000);
      expect(exp - iat).toBeLessThanOrEqual(600);
    }
  });

  it("takes a key stored on one line", async () => {
    const d = await buildData({ ...env, INFRA_APP_PRIVATE_KEY: pem.replace(/\n/g, "\\n") }, fakeFetch().fn, examples);
    expect(d.source).toBe("infra");
  });

  it("fetches the head commit first, then the tarball of that commit", async () => {
    const { fn, calls } = fakeFetch();
    await buildData(env, fn, examples);
    expect(calls[0]!.url).toBe("https://api.github.com/repos/org/infra/commits/main");
    expect(calls[1]!.url).toBe("https://api.github.com/repos/org/infra/tarball/abc123");
  });

  it("a link among the kept files fails the build, naming the step and the count only", async () => {
    const t = rawTar([
      ["org-infra-abc123/account.yaml", "a: 1\n"],
      ["org-infra-abc123/droplets/evil.example.com.yaml", "/etc/passwd", "2"],
      ["org-infra-abc123/profiles/p.yaml", "org-infra-abc123/account.yaml", "1"],
    ]);
    await expect(buildData(env, fakeFetch({ tarball: t }).fn, examples)).rejects.toThrow("reading the infra tarball failed (2 links)");
  });

  it("a kept file over 256 KiB fails the build", async () => {
    const t = rawTar([
      ["org-infra-abc123/account.yaml", "a: 1\n"],
      ["org-infra-abc123/droplets/big.example.com.yaml", "x".repeat(256 * 1024 + 1)],
      ["org-infra-abc123/droplets/ok.example.com.yaml", "x".repeat(256 * 1024)],
    ]);
    await expect(buildData(env, fakeFetch({ tarball: t }).fn, examples)).rejects.toThrow(
      "reading the infra tarball failed (1 file over 262144 bytes)",
    );
  });

  it("links and large files outside the kept paths are ignored", async () => {
    const t = rawTar([
      ["org-infra-abc123/account.yaml", "a: 1\n"],
      ["org-infra-abc123/README.md", "x".repeat(300 * 1024)],
      ["org-infra-abc123/docs/link", "/etc/passwd", "2"],
    ]);
    const d = await buildData(env, fakeFetch({ tarball: t }).fn, examples);
    expect(Object.keys(d.files)).toEqual(["account.yaml"]);
  });

  it("reads the snapshot from account.yaml's snapshot_branch", async () => {
    const { fn, calls } = fakeFetch({ tarball: withAccount("github:\n  infra_repo: org/infra\n  snapshot_branch: foo\n") });
    await buildData(env, fn, examples);
    expect(calls[2]!.url).toContain("ref=foo");
    expect(calls[2]!.url).not.toContain("ref=snapshot");
  });

  it("missing snapshot (404) is null", async () => {
    const d = await buildData(env, fakeFetch({ snapshotStatus: 404 }).fn, examples);
    expect(d.source).toBe("infra");
    expect(d.snapshot).toBeNull();
  });

  it.each([["not json"], [JSON.stringify({ version: 2, droplets: [] })], [JSON.stringify({ version: 1 })]])(
    "an invalid snapshot (%s) is null",
    async (text) => {
      const d = await buildData(env, fakeFetch({ snapshotText: text }).fn, examples);
      expect(d.snapshot).toBeNull();
    },
  );

  it.each([401, 403, 500])("a %i on the snapshot fails the build", async (status) => {
    await expect(buildData(env, fakeFetch({ snapshotStatus: status }).fn, examples)).rejects.toThrow(
      `fetching the snapshot failed (HTTP ${status})`,
    );
  });

  it("ignores tar entries with .. or absolute paths", async () => {
    const t = rawTar([
      ["org-infra-abc123/account.yaml", "a: 1\n"],
      ["org-infra-abc123/droplets/../droplets/evil.example.com.yaml", "x\n"],
      ["/droplets/abs.example.com.yaml", "x\n"],
      ["../droplets/up.example.com.yaml", "x\n"],
    ]);
    const d = await buildData(env, fakeFetch({ tarball: t }).fn, examples);
    expect(Object.keys(d.files)).toEqual(["account.yaml"]);
  });
});

describe("run (what the build prints)", () => {
  let out: string;
  beforeAll(() => {
    out = join(tmp, "out/data.json");
  });

  it("prints counts only", async () => {
    const logs: string[] = [];
    const code = await run(env, fakeFetch().fn, examples, out, (l) => logs.push(l), (l) => logs.push(l));
    expect(code).toBe(0);
    expect(logs).toEqual(["data: infra, 4 files, 1 droplets, snapshot 1"]);
    expect(JSON.parse(readFileSync(out, "utf8")).source).toBe("infra");
  });

  it("summaryLine names no file or droplet", () => {
    const line = summaryLine({ source: "infra", files: { "droplets/a.example.com.yaml": "x" }, commit: null, snapshot: null });
    expect(line).toBe("data: infra, 1 files, 1 droplets, snapshot none");
  });

  it("prints a step-named error without repo, path or names", async () => {
    const logs: string[] = [];
    const code = await run(env, fakeFetch({ tarballStatus: 404 }).fn, examples, out, (l) => logs.push(l), (l) => logs.push(l));
    expect(code).toBe(1);
    expect(logs).toEqual(["data: fetching the infra tarball failed (HTTP 404)"]);
    for (const l of logs) for (const bad of ["org/infra", "example.com", token, "droplets/"]) expect(l).not.toContain(bad);
  });

  it.each([
    ["the sign-in", { installationStatus: 404 }, env, "data: fetching the app installation failed (HTTP 404)"],
    ["the token", { mintStatus: 422 }, env, "data: fetching the app token failed (HTTP 422)"],
    ["the key", {}, { ...env, INFRA_APP_PRIVATE_KEY: "s3cret" }, "data: reading the app key failed (not a private key)"],
  ])("fails the build and says so when %s is refused, without the key", async (_what, opts, e, line) => {
    const logs: string[] = [];
    expect(await run(e, fakeFetch(opts).fn, examples, out, (l) => logs.push(l), (l) => logs.push(l))).toBe(1);
    expect(logs).toEqual([line]);
  });

  it("does not echo an unexpected error's message", async () => {
    const logs: string[] = [];
    const boom = (async () => {
      throw new Error("https://api.github.com/repos/org/infra/commits/main refused");
    }) as unknown as typeof fetch;
    const code = await run(env, boom, examples, out, (l) => logs.push(l), (l) => logs.push(l));
    expect(code).toBe(1);
    expect(logs).toEqual(["data: fetching the app installation failed (network error)"]);
  });

  it("prints the tarball-reading error with counts only", async () => {
    const logs: string[] = [];
    const t = rawTar([["org-infra-abc123/droplets/evil.example.com.yaml", "/etc/passwd", "2"]]);
    const code = await run(env, fakeFetch({ tarball: t }).fn, examples, out, (l) => logs.push(l), (l) => logs.push(l));
    expect(code).toBe(1);
    expect(logs).toEqual(["data: reading the infra tarball failed (1 link)"]);
    for (const l of logs) for (const bad of ["org/infra", "example.com", "droplets/", "/etc"]) expect(l).not.toContain(bad);
  });
});
