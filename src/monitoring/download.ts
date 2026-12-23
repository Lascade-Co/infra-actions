// Node-only, apply-only. The reviewed manifest selects a version and digest, never a URL.
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { get as httpsGet } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { addAbortSignal, Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { AGENT_REPOSITORY, verifyRelease, type VerifiedBinary } from "./release.js";
import type { AgentArch, ReleaseManifest } from "./types.js";

const API = `https://api.github.com/repos/${AGENT_REPOSITORY}`;
const ASSET_ORIGIN = "https://release-assets.githubusercontent.com";
const JSON_ACCEPT = "application/vnd.github+json";
const BINARY_ACCEPT = "application/octet-stream";
const MAX_METADATA_BYTES = 1024 * 1024;
const MAX_BUNDLE_BYTES = 4 * 1024 * 1024;
const MAX_ASSET_BYTES = 128 * 1024 * 1024;
const MAX_TAG_HOPS = 4;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const ELF64_HEADER_BYTES = 64;

/** Test seam for HTTP only. The production client never auto-follows redirects, and sends at most the job's own GitHub
 * token, to api.github.com alone. */
export type GitHubGet = (url: URL, options: { accept: string; signal: AbortSignal }) => Promise<{
  status: number | undefined;
  location?: string;
  body: Readable;
}>;

/** The request headers: `token` only for api.github.com, never the CDN hop. Anonymous requests share 60 an hour with
 * every other job behind the runner's address, so an install could be refused for no fault of its own. */
export function gitHubHeaders(url: URL, accept: string, token?: string): Record<string, string> {
  const headers: Record<string, string> = { Accept: accept, "User-Agent": "infra-agent-staging" };
  if (url.origin === "https://api.github.com") {
    headers["X-GitHub-Api-Version"] = "2022-11-28";
    if (token) headers["Authorization"] = `Bearer ${token}`;
  }
  return headers;
}

const gitHubGet = (token?: string): GitHubGet => (url, { accept, signal }) => new Promise((resolve, reject) => {
  const headers = gitHubHeaders(url, accept, token);
  // No gh config, proxy agent, redirect machinery or cookies.
  httpsGet(url, { agent: false, rejectUnauthorized: true, signal, headers }, (body) => {
    resolve({ status: body.statusCode, location: body.headers.location, body });
  }).once("error", reject);
});

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected an object");
  return value as Record<string, unknown>;
}

function reviewedPin(manifest: ReleaseManifest, arch: AgentArch) {
  const version = manifest?.version;
  if (typeof version !== "string" || version.length > 32 || !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(version)) {
    throw new Error("Expected an exact stable agent version");
  }
  if (arch !== "linux-amd64" && arch !== "linux-arm64") throw new Error("Unsupported agent architecture");
  const digests = manifest.sha256;
  const digest = digests && Object.hasOwn(digests, arch) ? digests[arch] : undefined;
  if (typeof digest !== "string" || digest.length !== 64 || !/^[0-9a-f]+$/.test(digest)) {
    throw new Error("Expected a reviewed agent digest for the architecture");
  }
  // Keep a validated snapshot across awaits, including for T13's independent byte/provenance checks.
  const pin: ReleaseManifest = { version, sha256: arch === "linux-amd64" ? { "linux-amd64": digest } : { "linux-arm64": digest } };
  return { pin, tag: `v${version}`, digest };
}

class GitHubStatusError extends Error {
  constructor(status: number | undefined) { super(`GitHub answered ${status ?? "without a status"}`); }
}
/** `text`, with the status when GitHub answered with one. */
const because = (text: string, error: unknown) => new Error(error instanceof GitHubStatusError ? `${text} (${error.message})` : text);

async function json(get: GitHubGet, url: string, signal: AbortSignal): Promise<Record<string, unknown>> {
  const { status, body } = await get(new URL(url), { accept: JSON_ACCEPT, signal });
  try {
    if (status !== 200) throw new GitHubStatusError(status);
    const data = Buffer.allocUnsafe(MAX_METADATA_BYTES);
    let size = 0;
    for await (const chunk of addAbortSignal(signal, body) as AsyncIterable<Buffer>) {
      if (size + chunk.length > MAX_METADATA_BYTES) throw new Error("GitHub response exceeds size limit");
      size += chunk.copy(data, size);
    }
    return record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, size))));
  } finally {
    body.destroy();
  }
}

interface ReleaseAsset {
  id: number;
  size: number;
  sha256: string;
}

function selectAsset(assets: Array<Record<string, unknown> | null>, name: string, min: number, max: number): ReleaseAsset {
  const matching = assets.filter((asset) => asset?.name === name);
  if (matching.length !== 1) throw new Error(`Expected exactly one release asset named ${name}`);
  const { id, size, state, digest } = matching[0]!;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || state !== "uploaded" ||
      typeof size !== "number" || !Number.isSafeInteger(size) || size < min || size > max ||
      typeof digest !== "string" || digest.length !== 71 || !/^sha256:[0-9a-f]{64}$/.test(digest) ||
      assets.filter((asset) => asset?.id === id).length !== 1) {
    throw new Error(`Invalid release asset metadata for ${name}`);
  }
  return { id, size, sha256: digest.slice("sha256:".length) };
}

async function releaseAssets(get: GitHubGet, tag: string, arch: AgentArch, digest: string, signal: AbortSignal) {
  const release = await json(get, `${API}/releases/tags/${tag}`, signal).catch((error: unknown) => {
    throw because("Cannot read upstream agent release", error);
  });
  if (release.tag_name !== tag || release.immutable !== true || release.draft !== false || release.prerelease !== false) {
    throw new Error("Expected the exact stable, immutable upstream agent release");
  }
  if (!Array.isArray(release.assets)) throw new Error("Missing upstream agent release assets");
  const name = `infra-agent-${arch}`;
  const binary = selectAsset(release.assets, name, ELF64_HEADER_BYTES, MAX_ASSET_BYTES);
  if (binary.sha256 !== digest) throw new Error("Release asset digest does not match the reviewed manifest");
  // The bundle is a sibling on the immutable release, never a caller URL or an attestation API link.
  const bundle = selectAsset(release.assets, `${name}.sigstore.json`, 1, MAX_BUNDLE_BYTES);
  return { binary, bundle };
}

function gitObject(value: unknown) {
  const { type, sha } = record(value);
  if ((type !== "commit" && type !== "tag") || typeof sha !== "string" || sha.length !== 40 ||
      !/^[0-9a-f]+$/.test(sha) || /^0+$/.test(sha)) throw new Error("Invalid Git object");
  return { type, sha };
}

async function peelCommit(get: GitHubGet, tag: string, signal: AbortSignal): Promise<string> {
  try {
    const ref = await json(get, `${API}/git/ref/tags/${tag}`, signal);
    if (ref.ref !== `refs/tags/${tag}`) throw new Error("Unexpected tag ref");
    let target = gitObject(ref.object);
    const seen = new Set<string>();
    while (target.type === "tag") {
      if (seen.size >= MAX_TAG_HOPS || seen.has(target.sha)) throw new Error("Invalid tag chain");
      seen.add(target.sha);
      const annotated = await json(get, `${API}/git/tags/${target.sha}`, signal);
      if (annotated.sha !== target.sha) throw new Error("Unexpected tag object");
      target = gitObject(annotated.object);
    }
    return target.sha;
  } catch (error) {
    throw because("Cannot resolve the exact agent tag to a commit", error);
  }
}

class AssetSizeError extends Error {}

async function downloadAsset(get: GitHubGet, { id, size, sha256 }: ReleaseAsset, path: string, signal: AbortSignal): Promise<void> {
  const options = { accept: BINARY_ACCEPT, signal };
  const request = (url: URL) => get(url, options).catch(() => { throw new Error("Cannot download agent release asset"); });
  let response = await request(new URL(`${API}/releases/assets/${id}`));
  if (response.status === 302) {
    response.body.destroy();
    let redirect: URL;
    try {
      redirect = new URL(response.location ?? "");
    } catch {
      throw new Error("Unexpected agent release asset redirect");
    }
    if (redirect.protocol !== "https:" || redirect.origin !== ASSET_ORIGIN || redirect.username || redirect.password || redirect.hash) {
      throw new Error("Unexpected agent release asset redirect");
    }
    response = await request(redirect);
  }
  if (response.status !== 200) {
    response.body.destroy();
    throw because("Cannot download agent release asset", new GitHubStatusError(response.status));
  }
  let bytes = 0;
  const hash = createHash("sha256");
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > size) return done(new AssetSizeError());
      hash.update(chunk);
      done(null, chunk);
    },
  });
  try {
    await pipeline(response.body, limit, createWriteStream(path, { flags: "wx", mode: 0o600 }), { signal });
    if (bytes !== size) throw new AssetSizeError();
  } catch (error) {
    if (error instanceof AssetSizeError) throw new Error("Agent release asset size differs from its metadata");
    throw new Error("Cannot stage agent release asset");
  }
  if (hash.digest("hex") !== sha256) throw new Error("Agent release asset digest differs from its metadata");
}

async function validateMachine(path: string, arch: AgentArch) {
  try {
    const file = await open(path, "r");
    try {
      const header = Buffer.alloc(ELF64_HEADER_BYTES);
      const { bytesRead } = await file.read(header, 0, header.length, 0);
      if (bytesRead !== header.length || header.readUInt32BE(0) !== 0x7f454c46 || header[4] !== 2 || header[5] !== 1 ||
          header.readUInt16LE(18) !== (arch === "linux-amd64" ? 62 : 183)) throw new Error("Unexpected ELF header");
    } finally {
      await file.close();
    }
  } catch {
    throw new Error("Agent asset is not a little-endian ELF64 binary for the requested architecture");
  }
}

export function createAgentDownloader(get: GitHubGet) {
  return async function withVerifiedAgent<T>(manifest: ReleaseManifest, arch: AgentArch, use: (binary: VerifiedBinary) => Promise<T>): Promise<T> {
    const { pin, tag, digest } = reviewedPin(manifest, arch);
    const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    const assets = await releaseAssets(get, tag, arch, digest, signal);
    const releaseCommit = await peelCommit(get, tag, signal);
    const dir = await mkdtemp(join(resolve(tmpdir()), "infra-agent-stage-")).catch(() => {
      throw new Error("Cannot create private agent staging directory");
    });
    try {
      const path = join(dir, "infra-agent");
      const bundlePath = join(dir, "attestation.sigstore.json");
      await downloadAsset(get, assets.binary, path, signal);
      await validateMachine(path, arch);
      await downloadAsset(get, assets.bundle, bundlePath, signal);
      const binary = await verifyRelease({ repo: AGENT_REPOSITORY, tag, releaseCommit, immutable: true, arch, path, bundlePath }, pin, arch)
        .catch(() => { throw new Error("Agent digest or attestation verification failed"); });
      return await use(binary);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 2 }).catch(() => {
        throw new Error("Cannot clean up staged agent files");
      });
    }
  };
}

/** Use the verified path only until the callback settles; recheck SHA-256 on the target before switching. */
export const withVerifiedAgent = createAgentDownloader(gitHubGet());
/** The same, with the job's own GitHub token for api.github.com. */
export const verifiedAgentWith = (token: string | undefined) => token ? createAgentDownloader(gitHubGet(token)) : withVerifiedAgent;
