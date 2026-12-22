// Node-only apply code. Checks and the browser consume the data-only types, never this module.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { AgentArch as Arch, ReleaseManifest } from "./types.js";

export const AGENT_REPOSITORY = "Lascade-Co/infra-agent";
const SIGNER_WORKFLOW = `${AGENT_REPOSITORY}/.github/workflows/release.yml`;
const STABLE_VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

/** From the trusted downloader, not the manifest. Stage both files in a private directory. */
export interface Artifact {
  readonly repo: string;
  readonly tag: string;
  /** Full commit SHA after peeling the immutable upstream tag, not a tag object or target branch. */
  readonly releaseCommit: string;
  readonly immutable: boolean;
  readonly arch: Arch;
  readonly path: string;
  readonly bundlePath: string;
}

const verified = Symbol("verified");
/** Keep the staging directory private until transfer; check sha256 on the target before switching. */
export interface VerifiedBinary {
  readonly [verified]: true;
  readonly path: string;
  readonly version: string;
  readonly arch: Arch;
  readonly sha256: string;
}

// The symbol can be copied. Recognize only results issued by this module, without reading any properties.
const issuedBinaries = new WeakSet<object>();
export function isVerifiedBinary(value: unknown): value is VerifiedBinary {
  return typeof value === "object" && value !== null && issuedBinaries.has(value);
}

/** Only a successful cryptographic verification of this file, bundle and identity returns true. */
export type AttestationVerifier = (request: {
  path: string;
  bundlePath: string;
  repo: string;
  certIdentity: string;
  sourceRef: string;
  sourceDigest: string;
  signerDigest: string;
}) => Promise<boolean>;

const ghAttestationVerifier: AttestationVerifier = (request) => {
  const { path, bundlePath, repo, certIdentity, sourceRef, sourceDigest, signerDigest } = request;
  const args = [
    "attestation", "verify", path, "--bundle", bundlePath,
    "--repo", repo, "--cert-identity", certIdentity, "--source-ref", sourceRef,
    "--source-digest", sourceDigest, "--signer-digest", signerDigest,
    "--predicate-type", "https://slsa.dev/provenance/v1",
    "--cert-oidc-issuer", "https://token.actions.githubusercontent.com",
    "--deny-self-hosted-runners", "--digest-alg", "sha256",
  ];
  return new Promise((resolve) => {
    execFile("gh", args, {
      shell: false, timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
    }, (error) => resolve(error === null));
  });
};

async function hashBinary(path: string, bundlePath: string) {
  if (!isAbsolute(path) || !isAbsolute(bundlePath) || !(await lstat(bundlePath)).isFile()) {
    throw new Error("Expected local release files");
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile()) throw new Error("Expected a regular binary");
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
    return { before, sha256: hash.digest("hex") };
  } finally {
    await file.close();
  }
}

export function createReleaseVerifier(attest: AttestationVerifier) {
  return async function verifyRelease(artifact: Artifact, manifest: ReleaseManifest, arch: Arch): Promise<VerifiedBinary> {
    const { version, sha256: digests } = manifest;
    if (typeof version !== "string" || version.length > 32 || !STABLE_VERSION.test(version)) {
      throw new Error("Expected an exact stable agent version");
    }
    const { path, bundlePath, releaseCommit } = artifact;
    const tag = `v${version}`;
    if (artifact.repo !== AGENT_REPOSITORY || artifact.tag !== tag || artifact.immutable !== true) {
      throw new Error("Expected the immutable upstream agent release");
    }
    if (typeof releaseCommit !== "string" || !/^[0-9a-f]{40}$/.test(releaseCommit) || /^0+$/.test(releaseCommit)) {
      throw new Error("Expected a full release commit SHA");
    }
    if ((arch !== "linux-amd64" && arch !== "linux-arm64") || artifact.arch !== arch || !Object.hasOwn(digests, arch)) {
      throw new Error("Unsupported or unreviewed agent architecture");
    }
    const expected = digests[arch];
    if (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected)) throw new Error("Invalid agent digest");

    const { before, sha256 } = await hashBinary(path, bundlePath).catch(() => {
      throw new Error("Cannot read local agent release files");
    });
    if (sha256 !== expected) throw new Error("Agent digest does not match the reviewed manifest");
    // The source ref alone pins neither the commit behind a reused tag nor a reusable workflow's ref.
    const sourceRef = `refs/tags/${tag}`;
    const valid = await attest({
      path, bundlePath, repo: AGENT_REPOSITORY, sourceRef,
      certIdentity: `https://github.com/${SIGNER_WORKFLOW}@${sourceRef}`,
      sourceDigest: releaseCommit, signerDigest: releaseCommit,
    }).catch(() => false);
    if (valid !== true) throw new Error("Agent attestation verification failed");

    // gh reopens the path. Don't approve a different file, or bytes changed during either read.
    const after = await lstat(path, { bigint: true }).catch(() => null);
    if (!after?.isFile() || before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs) {
      throw new Error("Agent binary changed during verification");
    }
    const binary = Object.freeze({ [verified]: true as const, path, version, arch, sha256 });
    issuedBinaries.add(binary);
    return binary;
  };
}

export const verifyRelease = createReleaseVerifier(ghAttestationVerifier);
