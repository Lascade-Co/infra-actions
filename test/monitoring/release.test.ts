import { createHash } from "node:crypto";
import { rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createReleaseVerifier, isVerifiedBinary, verifyRelease, type Artifact, type AttestationVerifier } from "../../src/monitoring/release.js";
import type { AgentArch, ReleaseManifest } from "../../src/monitoring/types.js";
import { tempDir } from "../helpers.js";

// Even the production adapter test must never start a process.
const execFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile }));
afterEach(() => { execFile.mockReset(); });

const repo = "Lascade-Co/infra-agent";
const sourceRef = "refs/tags/v1.2.3";
const releaseCommit = "a".repeat(40);
const certIdentity = "https://github.com/Lascade-Co/infra-agent/.github/workflows/release.yml@refs/tags/v1.2.3";
const provenance = { repo, sourceRef, certIdentity, sourceDigest: releaseCommit, signerDigest: releaseCommit };
const amd64 = Buffer.alloc(200_000, 0xff); // multiple chunks, not UTF-8 text
const arm64 = Buffer.from([0, 0xfe, 1, 2]);
const manifest = {
  version: "1.2.3",
  sha256: {
    "linux-amd64": createHash("sha256").update(amd64).digest("hex"),
    "linux-arm64": createHash("sha256").update(arm64).digest("hex"),
  },
} satisfies ReleaseManifest;

const it = test.extend<{ artifact: Artifact }>({
  artifact: async ({}, use) => {
    const t = await tempDir();
    try {
      const path = join(t.dir, "agent candidate");
      const bundlePath = join(t.dir, "attestation.jsonl");
      await writeFile(path, amd64);
      await writeFile(bundlePath, "synthetic bundle");
      await use({ path, bundlePath, repo, tag: "v1.2.3", releaseCommit, immutable: true, arch: "linux-amd64" });
    } finally {
      await t.cleanup();
    }
  },
});

function signedBy(overrides: Partial<typeof provenance> = {}): AttestationVerifier {
  const claims = { ...provenance, ...overrides };
  // A missing selector is not enforced by the verifier.
  return async (expected) => (Object.keys(claims) as (keyof typeof claims)[])
    .every((key) => !(key in expected) || expected[key] === claims[key]);
}

for (const arch of ["linux-amd64", "linux-arm64"] as const) {
  it(`returns only the reviewed ${arch} binary`, async ({ artifact }) => {
    if (arch === "linux-arm64") await writeFile(artifact.path, arm64);
    const verify = createReleaseVerifier(signedBy());
    const binary = await verify({ ...artifact, arch }, manifest, arch);
    expect(binary).toMatchObject({ path: artifact.path, version: "1.2.3", arch, sha256: manifest.sha256[arch] });
  });
}

it("recognizes only the exact frozen verification result without reading candidate properties", async ({ artifact }) => {
  const binary = await createReleaseVerifier(signedBy())(artifact, manifest, "linux-amd64");
  expect(Object.isFrozen(binary)).toBe(true);
  expect(isVerifiedBinary(binary)).toBe(true);

  const read = vi.fn(() => binary.path);
  for (const candidate of [
    null, undefined, binary.path, artifact,
    Object.freeze(JSON.parse(JSON.stringify(binary))),
    Object.freeze({ ...binary }), // copies the private symbol, too
    Object.freeze(Object.create(binary)),
    new Proxy(binary, { get: read }),
    Object.freeze(Object.defineProperty({ ...binary }, "path", { get: read })),
  ]) {
    expect(isVerifiedBinary(candidate)).toBe(false);
  }
  expect(read).not.toHaveBeenCalled();
});

it("rejects_wrong_workflow_or_digest", async ({ artifact }) => {
  const wrongSigner = createReleaseVerifier(signedBy({ certIdentity: certIdentity.replace("release.yml", "pr.yml") }));
  await expect(wrongSigner(artifact, manifest, "linux-amd64")).rejects.toThrow(/attestation/i);

  // Same immutable tag and metadata, replacement bytes. Reject before invoking the verifier.
  const attest = vi.fn(signedBy());
  await writeFile(artifact.path, Buffer.concat([amd64, Buffer.from([1])]));
  await expect(createReleaseVerifier(attest)(artifact, manifest, "linux-amd64")).rejects.toThrow(/digest/i);
  expect(attest).not.toHaveBeenCalled();
});

it("rejects a matching digest attested for a different tag or repository", async ({ artifact }) => {
  for (const claims of [{ sourceRef: "refs/tags/v1.2.2" }, { repo: "other/agent" }]) {
    await expect(createReleaseVerifier(signedBy(claims))(artifact, manifest, "linux-amd64")).rejects.toThrow(/attestation/i);
  }
});

it("rejects the old attestation after a same-name tag moved but reused identical bytes", async ({ artifact }) => {
  const retargeted = { ...artifact, releaseCommit: "b".repeat(40) };
  await expect(createReleaseVerifier(signedBy())(retargeted, manifest, "linux-amd64")).rejects.toThrow(/attestation/i);
});

it("pins both commit claims and the signer ref, not just the workflow path", async ({ artifact }) => {
  for (const claims of [
    { sourceDigest: "b".repeat(40) },
    { signerDigest: "b".repeat(40) },
    { certIdentity: certIdentity.replace(sourceRef, "refs/heads/main") },
  ]) {
    await expect(createReleaseVerifier(signedBy(claims))(artifact, manifest, "linux-amd64")).rejects.toThrow(/attestation/i);
  }
});

it("requires a full peeled release commit before requesting provenance", async ({ artifact }) => {
  const attest = vi.fn(signedBy());
  const verify = createReleaseVerifier(attest);
  for (const releaseCommit of ["", "main", "v1.2.3", "abcdef0", "0".repeat(40), "g".repeat(40)]) {
    await expect(verify({ ...artifact, releaseCommit }, manifest, "linux-amd64")).rejects.toThrow(/commit/i);
  }
  expect(attest).not.toHaveBeenCalled();
});

it("requires an immutable upstream release at exactly the reviewed tag", async ({ artifact }) => {
  const attest = vi.fn(signedBy());
  const verify = createReleaseVerifier(attest);
  for (const change of [{ immutable: false }, { repo: "other/agent" }, { tag: "latest" }, { tag: "v1.2.4" }]) {
    await expect(verify({ ...artifact, ...change }, manifest, "linux-amd64")).rejects.toThrow();
  }
  expect(attest).not.toHaveBeenCalled();
});

it("rejects noncanonical versions even when the tag and attestation agree", async ({ artifact }) => {
  const verify = createReleaseVerifier(async () => true);
  for (const version of ["latest", "v1.2.3", "01.2.3", "1.2", "1.2.3-rc.1", "1.2.3+build", "1.2.3\n", "1.2." + "3".repeat(29)]) {
    await expect(verify({ ...artifact, tag: `v${version}` }, { ...manifest, version }, "linux-amd64")).rejects.toThrow(/version/i);
  }
});

it("requires a supported, declared architecture and its own reviewed digest", async ({ artifact }) => {
  const attest = vi.fn(signedBy());
  const verify = createReleaseVerifier(attest);
  const arm = { ...artifact, arch: "linux-arm64" } as const;
  await expect(verify(arm, manifest, "linux-amd64")).rejects.toThrow();
  await expect(verify(arm, manifest, "linux-arm64")).rejects.toThrow(/digest/i);
  await expect(verify(artifact, { version: "1.2.3", sha256: { "linux-arm64": manifest.sha256["linux-amd64"] } }, "linux-amd64")).rejects.toThrow();
  const arch = "linux-386" as AgentArch;
  const forged = { ...manifest, sha256: { ...manifest.sha256, [arch]: manifest.sha256["linux-amd64"] } };
  await expect(verify({ ...artifact, arch }, forged, arch)).rejects.toThrow();
  expect(attest).not.toHaveBeenCalled();
});

it("rejects non-local paths, symlinks and an artifact replaced during verification", async ({ artifact }) => {
  const verify = createReleaseVerifier(signedBy());
  const link = `${artifact.path}.link`;
  await symlink(artifact.path, link);
  for (const change of [{ path: link }, { bundlePath: link }, { path: "oci://example.com/image" }, { bundlePath: "--other" }]) {
    await expect(verify({ ...artifact, ...change }, manifest, "linux-amd64")).rejects.toThrow();
  }
  const swapped = createReleaseVerifier(async () => {
    await rename(artifact.bundlePath, artifact.path);
    return true;
  });
  await expect(swapped(artifact, manifest, "linux-amd64")).rejects.toThrow();
});

it("binds gh to local inputs and the fixed release policy, ignoring extra PR fields", async ({ artifact }) => {
  execFile.mockImplementationOnce((_file, _args, _opts, done) => done(null, "", ""));
  const untrusted = {
    ...manifest, repo: "other/agent", certIdentity: "other", sourceRef: "refs/heads/main", bundlePath: "other",
    releaseCommit: "b".repeat(40), sourceDigest: "c".repeat(40), signerDigest: "d".repeat(40),
  };
  await expect(verifyRelease(artifact, untrusted, "linux-amd64")).resolves.toMatchObject({ sha256: manifest.sha256["linux-amd64"] });
  expect(execFile).toHaveBeenCalledWith("gh", [
    "attestation", "verify", artifact.path, "--bundle", artifact.bundlePath,
    "--repo", repo, "--cert-identity", certIdentity, "--source-ref", sourceRef,
    "--source-digest", releaseCommit, "--signer-digest", releaseCommit,
    "--predicate-type", "https://slsa.dev/provenance/v1",
    "--cert-oidc-issuer", "https://token.actions.githubusercontent.com",
    "--deny-self-hosted-runners", "--digest-alg", "sha256",
  ], expect.objectContaining({ shell: false, timeout: 30_000, maxBuffer: 64 * 1024 }), expect.any(Function));
});

it("fails closed on a verifier error without echoing process output", async ({ artifact }) => {
  execFile.mockImplementationOnce((_file, _args, _opts, done) => done(new Error("private stderr"), "", "private stderr"));
  await expect(verifyRelease(artifact, manifest, "linux-amd64")).rejects.toThrow(/^Agent attestation verification failed$/);
});
