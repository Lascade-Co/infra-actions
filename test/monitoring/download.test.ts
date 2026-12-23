import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import { createAgentDownloader, verifiedAgentWith, withVerifiedAgent, type GitHubGet } from "../../src/monitoring/download.js";
import type { AgentArch, ReleaseManifest } from "../../src/monitoring/types.js";
import { tempDir } from "../helpers.js";

const { execFile, get } = vi.hoisted(() => ({ execFile: vi.fn(), get: vi.fn() }));
vi.mock("node:child_process", () => ({ execFile }));
vi.mock("node:https", () => ({ get }));
afterEach(() => { execFile.mockReset(); get.mockReset(); vi.unstubAllGlobals(); });

const repo = "Lascade-Co/infra-agent";
const api = `https://api.github.com/repos/${repo}`;
const tag = "v1.2.3";
const ref = `refs/tags/${tag}`;
const commit = "1".repeat(40);
const tag1 = "2".repeat(40);
const tag2 = "3".repeat(40);
const assetUrl = "https://release-assets.githubusercontent.com/github-production-release-asset/fixture?signature=fake";
const bundleCdnUrl = "https://release-assets.githubusercontent.com/github-production-release-asset/bundle?signature=fake";
const bundleBytes = (arch: AgentArch, payload = "signed") => Buffer.from(JSON.stringify({
  mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json", dsseEnvelope: { payload: `${arch}:${payload}` },
}));
const arches = ["linux-amd64", "linux-arm64"] as const;

function fakeElf(machine: number) {
  const header = Buffer.alloc(64);
  header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  header.writeUInt16LE(machine, 18);
  return header;
}

const bytes = { "linux-amd64": fakeElf(62), "linux-arm64": fakeElf(183) };
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const manifest = {
  version: "1.2.3",
  sha256: { "linux-amd64": hash(bytes["linux-amd64"]), "linux-arm64": hash(bytes["linux-arm64"]) },
} satisfies ReleaseManifest;
const assets = arches.map((arch, index) => ({
  id: 41 + index, name: `infra-agent-${arch}`, state: "uploaded", size: bytes[arch].length,
  digest: `sha256:${manifest.sha256[arch]}`, browser_download_url: "https://untrusted.example/ignored",
}));
const bundles = arches.map((arch, index) => ({
  id: 43 + index, name: `infra-agent-${arch}.sigstore.json`, state: "uploaded", size: bundleBytes(arch).length,
  digest: `sha256:${hash(bundleBytes(arch))}`, browser_download_url: "https://untrusted.example/ignored",
}));
const release = { tag_name: tag, immutable: true, draft: false, prerelease: false, target_commitish: "main", assets: [...assets, ...bundles] };

const json = (value: unknown) => ({ status: 200, body: Readable.from([Buffer.from(JSON.stringify(value))]) });

type Reply = Awaited<ReturnType<GitHubGet>>;
function fixture(arch: AgentArch = "linux-amd64") {
  const id = arch === "linux-amd64" ? 41 : 42;
  const releaseUrl = `${api}/releases/tags/${tag}`;
  const refUrl = `${api}/git/ref/tags/${tag}`;
  const binaryUrl = `${api}/releases/assets/${id}`;
  const bundleUrl = `${api}/releases/assets/${id + 2}`;
  const replies: Record<string, () => Reply> = {
    [releaseUrl]: () => json(release),
    [refUrl]: () => json({ ref, object: { type: "tag", sha: tag1 } }),
    [`${api}/git/tags/${tag1}`]: () => json({ sha: tag1, object: { type: "tag", sha: tag2 } }),
    [`${api}/git/tags/${tag2}`]: () => json({ sha: tag2, object: { type: "commit", sha: commit } }),
    [binaryUrl]: () => ({ status: 302, location: assetUrl, body: Readable.from([]) }),
    [assetUrl]: () => ({ status: 200, body: Readable.from([bytes[arch]]) }),
    [bundleUrl]: () => ({ status: 302, location: bundleCdnUrl, body: Readable.from([]) }),
    [bundleCdnUrl]: () => ({ status: 200, body: Readable.from([bundleBytes(arch)]) }),
  };
  const request = vi.fn<GitHubGet>(async (url) => {
    if (!Object.hasOwn(replies, url.href)) throw new Error(`Unexpected request: ${url.href}`);
    return replies[url.href]!();
  });
  // Only the subprocess is fake. It models the claims in the original bundle, not the current tag.
  execFile.mockImplementation((_cmd, args: string[], _opts, done) => {
    const arg = (name: string) => args[args.indexOf(name) + 1];
    const bundlePath = arg("--bundle");
    const accepts = bundlePath && readFileSync(bundlePath).equals(bundleBytes(arch)) &&
      arg("--source-digest") === commit && arg("--signer-digest") === commit &&
      arg("--cert-identity") === `https://github.com/${repo}/.github/workflows/release.yml@${ref}` &&
      arg("--source-ref") === ref && arg("--repo") === repo;
    done(accepts ? null : new Error("private attestation stderr"), "", "private attestation stderr");
  });
  return { stage: createAgentDownloader(request), request, replies, releaseUrl, refUrl, binaryUrl, bundleUrl };
}

const it = test.extend<{ tmp: string }>({
  tmp: async ({}, use) => {
    const t = await tempDir();
    vi.stubEnv("TMPDIR", t.dir);
    try {
      await use(t.dir);
    } finally {
      vi.unstubAllEnvs();
      await t.cleanup();
    }
  },
});

for (const arch of arches) {
  it(`stages the reviewed ${arch} asset privately, peels tags, and cleans up after use`, async ({ tmp }) => {
    const f = fixture(arch);
    const untrusted = { ...manifest, url: "https://untrusted.example/", repo: "other/repo", path: "wrong-path", ref: "main" };
    await expect(f.stage(untrusted, arch, async (verified) => {
      expect(verified).toMatchObject({ version: "1.2.3", arch, sha256: manifest.sha256[arch] });
      expect(Object.isFrozen(verified)).toBe(true);
      const dir = dirname(verified.path);
      expect(dirname(dir)).toBe(tmp);
      expect((await stat(dir)).mode & 0o777).toBe(0o700);
      expect((await stat(verified.path)).mode & 0o777).toBe(0o600);
      expect(await readFile(verified.path)).toEqual(bytes[arch]);
      const args = execFile.mock.calls[0]![1] as string[];
      const bundlePath = args[args.indexOf("--bundle") + 1]!;
      expect(dirname(bundlePath)).toBe(dir);
      expect((await stat(bundlePath)).mode & 0o777).toBe(0o600);
      expect(bundlePath.endsWith(".json")).toBe(true);
      expect(await readFile(bundlePath)).toEqual(bundleBytes(arch));
      return "installed";
    })).resolves.toBe("installed");
    expect(await readdir(tmp)).toEqual([]);
    expect(f.request.mock.calls.map(([url]) => url.href)).toEqual([
      f.releaseUrl, f.refUrl, `${api}/git/tags/${tag1}`, `${api}/git/tags/${tag2}`, f.binaryUrl, assetUrl, f.bundleUrl, bundleCdnUrl,
    ]);
    expect(f.request.mock.calls.map(([, options]) => options.accept)).toEqual([
      "application/vnd.github+json", "application/vnd.github+json", "application/vnd.github+json", "application/vnd.github+json",
      "application/octet-stream", "application/octet-stream", "application/octet-stream", "application/octet-stream",
    ]);
    expect(f.request.mock.calls.every(([, options]) => options.signal === f.request.mock.calls[0]![1].signal)).toBe(true);
  });
}

it("follows the approved redirect with Node 22.0 URL support and credential-free HTTPS GET", async ({ tmp }) => {
  const Node220URL = class extends URL {};
  Object.defineProperty(Node220URL, "parse", { value: undefined });
  vi.stubGlobal("URL", Node220URL);
  const f = fixture();
  f.replies[f.refUrl] = () => json({ ref, object: { type: "commit", sha: commit } });
  get.mockImplementation((url: URL, _options, done) => {
    const reply = f.replies[url.href]!();
    done(Object.assign(reply.body, { statusCode: reply.status, headers: { location: reply.location } }));
    return { once: vi.fn() };
  });
  await expect(withVerifiedAgent(manifest, "linux-amd64", async () => true)).resolves.toBe(true);
  for (const [url, options] of get.mock.calls) {
    expect(url.username + url.password).toBe("");
    expect(options).toMatchObject({ agent: false, rejectUnauthorized: true, signal: expect.any(AbortSignal) });
    expect(options.headers).not.toHaveProperty("Authorization");
    expect(options.headers).not.toHaveProperty("Cookie");
  }
  expect(await readdir(tmp)).toEqual([]);
});

it("sends the job's token to api.github.com only, never to the download host", async () => {
  const f = fixture();
  f.replies[f.refUrl] = () => json({ ref, object: { type: "commit", sha: commit } });
  get.mockImplementation((url: URL, _options, done) => {
    const reply = f.replies[url.href]!();
    done(Object.assign(reply.body, { statusCode: reply.status, headers: { location: reply.location } }));
    return { once: vi.fn() };
  });
  await expect(verifiedAgentWith("synthetic-job-token")(manifest, "linux-amd64", async () => true)).resolves.toBe(true);
  const sent = get.mock.calls.map(([url, options]) => [url.origin, options.headers.Authorization] as const);
  expect(new Set(sent.map(([origin]) => origin)).size).toBe(2);
  for (const [origin, authorization] of sent) expect(authorization).toBe(origin === "https://api.github.com" ? "Bearer synthetic-job-token" : undefined);
  expect(verifiedAgentWith(undefined)).toBe(withVerifiedAgent);
});

it("names GitHub's status when the release cannot be read, as when the anonymous limit is used up", async () => {
  get.mockImplementation((_url: URL, _options, done) => {
    done(Object.assign(json({ message: "private detail" }).body, { statusCode: 403, headers: {} }));
    return { once: vi.fn() };
  });
  await expect(withVerifiedAgent(manifest, "linux-amd64", async () => true)).rejects.toThrow(/^Cannot read upstream agent release \(GitHub answered 403\)$/);
});

it("does not use unreviewed inputs to make a request", async ({ tmp }) => {
  const f = fixture();
  const use = vi.fn();
  for (const [pin, arch] of [
    [{ ...manifest, version: "1.2.3/../latest" }, "linux-amd64"],
    [{ ...manifest, version: "1.2.3-rc.1" }, "linux-amd64"],
    [{ ...manifest, version: "1.2.3\n" }, "linux-amd64"],
    [manifest, "linux-386" as AgentArch],
    [{ ...manifest, sha256: { "linux-arm64": manifest.sha256["linux-arm64"] } }, "linux-amd64"],
    [{ ...manifest, sha256: { "linux-amd64": "f".repeat(64) + "\n" } }, "linux-amd64"],
  ] as const) {
    await expect(f.stage(pin, arch, use)).rejects.toThrow();
  }
  expect(f.request).not.toHaveBeenCalled();
  expect(use).not.toHaveBeenCalled();
  expect(await readdir(tmp)).toEqual([]);
});

it.for([
  ["not immutable", { immutable: false }], ["missing immutability", { immutable: undefined }],
  ["draft", { draft: true }], ["prerelease", { prerelease: true }], ["wrong tag", { tag_name: "v1.2.4" }],
  ["missing agent asset", { assets: [assets[1], bundles[0]] }], ["duplicate agent asset", { assets: [assets[0], assets[0], bundles[0]] }],
  ["incomplete agent asset", { assets: [{ ...assets[0], state: "starter" }, bundles[0]] }],
  ["invalid agent asset id", { assets: [{ ...assets[0], id: "41/../42" }, bundles[0]] }],
  ["zero agent size", { assets: [{ ...assets[0], size: 0 }, bundles[0]] }],
  ["oversized agent asset", { assets: [{ ...assets[0], size: 1_000_000_000 }, bundles[0]] }],
  ["missing agent digest", { assets: [{ ...assets[0], digest: null }, bundles[0]] }],
  ["different agent digest", { assets: [{ ...assets[0], digest: `sha256:${"9".repeat(64)}` }, bundles[0]] }],
  ["missing exact bundle asset", { assets: [assets[0], bundles[1]] }],
  ["duplicate bundle name", { assets: [assets[0], bundles[0], { ...bundles[0], id: 52 }] }],
  ["binary and bundle sharing an ID", { assets: [assets[0], { ...bundles[0], id: 41 }] }],
  ["unfinished bundle", { assets: [assets[0], { ...bundles[0], state: "starter" }] }],
  ["missing bundle digest", { assets: [assets[0], { ...bundles[0], digest: null }] }],
  ["empty bundle", { assets: [assets[0], { ...bundles[0], size: 0 }] }],
  ["oversized bundle", { assets: [assets[0], { ...bundles[0], size: 4 * 1024 * 1024 + 1 }] }],
] as const)("refuses %s before following a ref or downloading", async ([, override], { tmp }) => {
  const f = fixture();
  f.replies[f.releaseUrl] = () => json({ ...release, ...override });
  const use = vi.fn();
  await expect(f.stage(manifest, "linux-amd64", use)).rejects.toThrow(/release|asset/i);
  expect(f.request.mock.calls.map(([url]) => url.href)).toEqual([f.releaseUrl]);
  expect(use).not.toHaveBeenCalled();
  expect(await readdir(tmp)).toEqual([]);
});

it("rejects wrong refs, invalid commits, inconsistent tag objects, tag cycles, and overlong chains", async ({ tmp }) => {
  const use = vi.fn();
  for (const value of [
    { ref: "refs/tags/v1.2.4", object: { type: "commit", sha: commit } },
    { ref, object: { type: "commit", sha: "0".repeat(40) } },
    { ref, object: { type: "blob", sha: commit } },
  ]) {
    const f = fixture();
    f.replies[f.refUrl] = () => json(value);
    await expect(f.stage(manifest, "linux-amd64", use)).rejects.toThrow(/tag|commit/i);
    expect(f.request).toHaveBeenCalledTimes(2);
  }
  for (const mode of ["inconsistent object", "cycle", "depth"]) {
    const f = fixture();
    if (mode === "inconsistent object") {
      f.replies[`${api}/git/tags/${tag1}`] = () => json({ sha: tag2, object: { type: "commit", sha: commit } });
    } else if (mode === "cycle") {
      f.replies[`${api}/git/tags/${tag2}`] = () => json({ sha: tag2, object: { type: "tag", sha: tag1 } });
    } else {
      const chain = [tag1, tag2, ...Array.from({ length: 16 }, (_, i) => (i + 50).toString(16).padStart(40, "0"))];
      for (let i = 0; i < chain.length; i++) {
        const sha = chain[i]!;
        const object = chain[i + 1] ? { type: "tag", sha: chain[i + 1] } : { type: "commit", sha: commit };
        f.replies[`${api}/git/tags/${sha}`] = () => json({ sha, object });
      }
    }
    await expect(f.stage(manifest, "linux-amd64", use)).rejects.toThrow(/tag|commit/i);
    expect(f.request.mock.calls.some(([url]) => url.href === f.binaryUrl)).toBe(false);
    expect(f.request.mock.calls.length).toBeLessThan(10);
  }
  expect(use).not.toHaveBeenCalled();
  expect(await readdir(tmp)).toEqual([]);
});

it.for([
  "https://release-assets.githubusercontent.com.evil.example/fixture",
  "https://name:pass@release-assets.githubusercontent.com/fixture",
  "http://release-assets.githubusercontent.com/fixture",
  "https://release-assets.githubusercontent.com:8080/fixture",
  "https://api.github.com/other",
  "blob:https://release-assets.githubusercontent.com/fixture",
  "not a URL with private data",
])("does not follow an asset redirect outside the approved CDN (%s)", async (location, { tmp }) => {
  const f = fixture();
  f.replies[f.binaryUrl] = () => ({ status: 302, location, body: Readable.from([]) });
  const use = vi.fn();
  await expect(f.stage(manifest, "linux-amd64", use)).rejects.toThrow(/redirect/i);
  expect(f.request.mock.calls.at(-1)![0].href).toBe(f.binaryUrl);
  expect(use).not.toHaveBeenCalled();
  expect(await readdir(tmp)).toEqual([]);
});

it("does not follow redirects on metadata or a second asset hop", async ({ tmp }) => {
  for (const boundary of ["releaseUrl", "cdn"] as const) {
    const f = fixture();
    const url = boundary === "cdn" ? assetUrl : f.releaseUrl;
    f.replies[url] = () => ({ status: 302, location: `${assetUrl}&extra=1`, body: Readable.from([]) });
    await expect(f.stage(manifest, "linux-amd64", vi.fn())).rejects.toThrow();
    expect(f.request.mock.calls.at(-1)![0].href).toBe(url);
    expect(await readdir(tmp)).toEqual([]);
  }
});

it("stops oversized responses while streaming and removes the partial download", async ({ tmp }) => {
  const f = fixture();
  const body = Readable.from((function* () {
    yield Buffer.alloc(64);
    yield Buffer.alloc(1);
    throw new Error("must not continue reading an oversized body");
  })(), { highWaterMark: 0 });
  f.replies[assetUrl] = () => ({ status: 200, body });
  const use = vi.fn();
  await expect(f.stage(manifest, "linux-amd64", use)).rejects.toThrow(/size/i);
  expect(body.destroyed).toBe(true);
  expect(f.request.mock.calls.at(-1)![0].href).toBe(assetUrl);
  expect(use).not.toHaveBeenCalled();
  expect(await readdir(tmp)).toEqual([]);
});

it("rejects a truncated asset and same-size changed bytes without calling use", async ({ tmp }) => {
  const use = vi.fn();
  const changed = Buffer.from(bytes["linux-amd64"]);
  changed[63] = 1;
  for (const [data, reason] of [[changed.subarray(0, 63), /size/i], [changed, /digest/i]] as const) {
    const f = fixture();
    f.replies[assetUrl] = () => ({ status: 200, body: Readable.from([data]) });
    await expect(f.stage(manifest, "linux-amd64", use)).rejects.toThrow(reason);
    expect(await readdir(tmp)).toEqual([]);
  }
  expect(use).not.toHaveBeenCalled();
  expect(execFile).not.toHaveBeenCalled();
});

it("rejects an ELF of the wrong machine even if its bytes match the reviewed digest", async ({ tmp }) => {
  const f = fixture();
  const wrongDigest = manifest.sha256["linux-arm64"];
  const pin = { ...manifest, sha256: { ...manifest.sha256, "linux-amd64": wrongDigest } };
  f.replies[f.releaseUrl] = () => json({ ...release, assets: [{ ...assets[0], digest: `sha256:${wrongDigest}` }, bundles[0]] });
  f.replies[assetUrl] = () => ({ status: 200, body: Readable.from([bytes["linux-arm64"]]) });
  const use = vi.fn();
  await expect(f.stage(pin, "linux-amd64", use)).rejects.toThrow(/architecture/i);
  expect(f.request.mock.calls.at(-1)![0].href).toBe(assetUrl);
  expect(use).not.toHaveBeenCalled();
  expect(await readdir(tmp)).toEqual([]);
});

it("rejects a same-name tag moved to a different commit with identical bytes and the old bundle", async ({ tmp }) => {
  const f = fixture();
  f.replies[`${api}/git/tags/${tag2}`] = () => json({ sha: tag2, object: { type: "commit", sha: "4".repeat(40) } });
  const use = vi.fn();
  await expect(f.stage(manifest, "linux-amd64", use)).rejects.toThrow(/attestation/i);
  expect(execFile).toHaveBeenCalledTimes(1);
  expect(use).not.toHaveBeenCalled();
  expect(await readdir(tmp)).toEqual([]);
});

it("sanitizes errors on the bundle asset and removes the already staged binary", async ({ tmp }) => {
  const use = vi.fn();
  for (const response of [
    () => ({ status: 403, body: Readable.from([Buffer.from("private response")]) }),
    () => { throw new Error("private request URL and headers"); },
  ]) {
    const f = fixture();
    f.replies[bundleCdnUrl] = response;
    await expect(f.stage(manifest, "linux-amd64", use)).rejects.toThrow(/^Cannot download agent release asset(?: \(GitHub answered \d{3}\))?$/);
    expect(f.request.mock.calls.at(-1)![0].href).toBe(bundleCdnUrl);
    expect(await readdir(tmp)).toEqual([]);
  }
  expect(execFile).not.toHaveBeenCalled();
  expect(use).not.toHaveBeenCalled();
});

it("rejects oversized and same-size tampered sibling bundle bytes before gh verification", async ({ tmp }) => {
  const use = vi.fn();
  for (const [data, reason] of [[Buffer.alloc(5 * 1024 * 1024), /size/i], [bundleBytes("linux-amd64", "forged"), /digest/i]] as const) {
    const f = fixture();
    f.replies[bundleCdnUrl] = () => ({ status: 200, body: Readable.from([data]) });
    await expect(f.stage(manifest, "linux-amd64", use)).rejects.toThrow(reason);
    expect(f.request.mock.calls.at(-1)![0].href).toBe(bundleCdnUrl);
    expect(await readdir(tmp)).toEqual([]);
  }
  expect(execFile).not.toHaveBeenCalled();
  expect(use).not.toHaveBeenCalled();
});

it("still requires signature verification if a forged bundle matches all release asset metadata", async ({ tmp }) => {
  const f = fixture();
  const forged = bundleBytes("linux-amd64", "forged");
  f.replies[f.releaseUrl] = () => json({ ...release, assets: [assets[0], { ...bundles[0], digest: `sha256:${hash(forged)}` }] });
  f.replies[bundleCdnUrl] = () => ({ status: 200, body: Readable.from([forged]) });
  const use = vi.fn();
  await expect(f.stage(manifest, "linux-amd64", use)).rejects.toThrow(/attestation/i);
  expect(execFile).toHaveBeenCalledTimes(1);
  expect(use).not.toHaveBeenCalled();
  expect(await readdir(tmp)).toEqual([]);
});

it("cancels a stalled attestation response on the staging deadline and cleans up", async ({ tmp }) => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const body = new Readable({ read() { deadline.abort(); } });
  const fallback = setTimeout(() => body.push(null), 50); // Let the test fail promptly if cancellation is ignored.
  try {
    const f = fixture();
    f.replies[bundleCdnUrl] = () => ({ status: 200, body });
    const use = vi.fn();
    await expect(f.stage(manifest, "linux-amd64", use)).rejects.toThrow(/^Cannot stage agent release asset$/);
    expect(timeout).toHaveBeenCalledWith(60_000);
    expect(body.errored?.name).toBe("AbortError");
    expect(use).not.toHaveBeenCalled();
    expect(await readdir(tmp)).toEqual([]);
  } finally {
    clearTimeout(fallback);
    timeout.mockRestore();
  }
});

it("preserves callback failure and cleans up the staged files even on that path", async ({ tmp }) => {
  const f = fixture();
  const failure = new Error("installation failed");
  await expect(f.stage(manifest, "linux-amd64", async ({ path }) => {
    expect(await readFile(path)).toEqual(bytes["linux-amd64"]);
    throw failure;
  })).rejects.toBe(failure);
  expect(await readdir(tmp)).toEqual([]);
});
