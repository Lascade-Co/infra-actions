// Build-time data: bakes the infra files, the head commit and the droplet snapshot into
// src/generated/data.json. Real data only on the production branch with the infra GitHub App; every other
// build (previews, local) uses examples/infra. Logs counts only, never a name.
// Node built-ins are imported without the "node:" prefix: the tests alias "node:*" to browser shims.
import { createPrivateKey, sign, type KeyObject } from "crypto";
import { lstat, mkdir, readdir, readFile, writeFile } from "fs/promises";
import { dirname, join } from "path";
import { fileURLToPath } from "node:url";
import { Parser } from "tar";
import { parse as parseYaml } from "yaml";
import release from "../../schema/agent-release.schema.json" with { type: "json" };
import monitoring from "../../schema/monitoring.schema.json" with { type: "json" };
import { parseSnapshot } from "../../src/snapshot/index.ts";
import type { Snapshot } from "../../src/snapshot/index.ts";
import type { UiData } from "../src/data.ts";

const GITHUB = "https://api.github.com";
const API = `${GITHUB}/repos`;
const JSON_ACCEPT = "application/vnd.github+json";
// The monitoring folders are flat. Keep named profiles and versioned YAML, never binaries.
const slug = new RegExp(monitoring.definitions.slug.pattern);
const version = new RegExp(release.definitions.version.pattern);
function keep(path: string): boolean {
  if (/^(account\.yaml|droplets\/.+|profiles\/.+|workers\/.+)$/.test(path)) return true;
  const file = /^(monitoring|agent-releases)\/([^/]+)\.yaml$/.exec(path);
  if (!file) return false;
  const name = file[2]!;
  return file[1] === "monitoring" ? slug.test(name) : name.length <= release.definitions.version.maxLength && version.test(name);
}
// As the tool's loader (src/core/loader.ts readInfraDir): no links, no file over 256 KiB.
const MAX_FILE_BYTES = 256 * 1024;

async function readExamples(dir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const walk = async (rel: string): Promise<void> => {
    const st = await lstat(join(dir, rel));
    if (st.isDirectory()) {
      for (const name of (await readdir(join(dir, rel))).sort()) {
        const path = `${rel}/${name}`;
        if (keep(path)) await walk(path);
      }
    } else if (st.isFile() && st.size <= MAX_FILE_BYTES && keep(rel)) {
      files[rel] = await readFile(join(dir, rel), "utf8");
    }
  };
  for (const top of ["account.yaml", "droplets", "profiles", "workers", "monitoring", "agent-releases"]) {
    try {
      await walk(top);
    } catch {
      // Optional folders may be absent; missing required files show up as load errors in the UI.
    }
  }
  return files;
}

/** The kept files; links and oversized files among them are skipped and counted, never read. */
async function readTarball(body: Uint8Array): Promise<{ files: Record<string, string>; links: number; oversized: number }> {
  const files: Record<string, string> = {};
  let links = 0;
  let oversized = 0;
  await new Promise<void>((resolve, reject) => {
    const parser = new Parser({
      onReadEntry: (entry) => {
        // Drop the top folder GitHub wraps the repo in.
        const parts = entry.path.split("/");
        const path = parts.slice(1).join("/");
        // Refuse absolute and parent-relative paths before looking at the name.
        const unsafe = parts[0] === "" || parts.includes("..");
        if (unsafe || entry.type === "Directory" || !keep(path)) {
          entry.resume();
          return;
        }
        if (entry.type !== "File") {
          links++;
          entry.resume();
          return;
        }
        if ((entry.size ?? 0) > MAX_FILE_BYTES) {
          oversized++;
          entry.resume();
          return;
        }
        const chunks: Buffer[] = [];
        entry.on("data", (c: Buffer) => chunks.push(c));
        entry.on("end", () => {
          files[path] = Buffer.concat(chunks).toString("utf8");
        });
      },
    });
    parser.on("error", reject);
    parser.on("end", () => resolve());
    parser.end(Buffer.from(body));
  });
  return { files, links, oversized };
}

/** The JWT that signs in as the GitHub App: ten minutes at most, dated a minute back for clock skew. */
function appJwt(clientId: string, privateKey: string, now: number): string {
  let key: KeyObject;
  try {
    // A secret store may hold the PEM on one line, with its line breaks written as \\n.
    key = createPrivateKey(privateKey.replace(/\\n/g, "\n"));
  } catch {
    throw new Error("reading the app key failed (not a private key)");
  }
  const seconds = Math.floor(now / 1000);
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const body = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: seconds - 60, exp: seconds + 540, iss: clientId })}`;
  return `${body}.${sign("sha256", Buffer.from(body), key).toString("base64url")}`;
}

export async function buildData(
  env: Record<string, string | undefined>,
  fetchFn: typeof fetch,
  examplesDir: string,
): Promise<UiData> {
  const clientId = env.INFRA_APP_CLIENT_ID;
  const privateKey = env.INFRA_APP_PRIVATE_KEY;
  const repo = env.INFRA_REPO;
  if (env.WORKERS_CI_BRANCH !== "main" || !clientId || !privateKey || !repo) {
    return { source: "examples", files: await readExamples(examplesDir), commit: null, snapshot: null };
  }
  let bearer = appJwt(clientId, privateKey, Date.now());
  // Only a 404 may be tolerated (notFoundOk); any other failure fails the build, naming the step only.
  const request = async (step: string, url: string, notFoundOk = false, post?: unknown): Promise<Response | undefined> => {
    let res: Response;
    try {
      res = await fetchFn(url, {
        ...(post === undefined ? {} : { method: "POST", body: JSON.stringify(post) }),
        headers: { Authorization: `Bearer ${bearer}`, Accept: JSON_ACCEPT, "X-GitHub-Api-Version": "2022-11-28" },
      });
    } catch {
      throw new Error(`${step} failed (network error)`);
    }
    if (res.ok) return res;
    if (notFoundOk && res.status === 404) return undefined;
    throw new Error(`${step} failed (HTTP ${res.status})`);
  };

  // The App can write to the infra repo; the token minted here can only read this one, for an hour.
  const installation = await request("fetching the app installation", `${API}/${repo}/installation`);
  const { id } = (await installation!.json()) as { id: number };
  const minted = await request("fetching the app token", `${GITHUB}/app/installations/${id}/access_tokens`, false, {
    repositories: [repo.split("/")[1]],
    permissions: { contents: "read" },
  });
  bearer = ((await minted!.json()) as { token: string }).token;

  // The head commit first, then the tarball of that very commit: the files and the commit always match.
  const commitRes = await request("fetching the head commit", `${API}/${repo}/commits/main`);
  const c = (await commitRes!.json()) as { sha: string; commit: { committer: { date: string } } };
  const commit = { sha: c.sha, date: c.commit.committer.date };

  const tarball = await request("fetching the infra tarball", `${API}/${repo}/tarball/${encodeURIComponent(commit.sha)}`);
  const { files, links, oversized } = await readTarball(new Uint8Array(await tarball!.arrayBuffer()));
  if (links || oversized) {
    const why = [links ? `${links} link${links > 1 ? "s" : ""}` : "", oversized ? `${oversized} file${oversized > 1 ? "s" : ""} over ${MAX_FILE_BYTES} bytes` : ""];
    throw new Error(`reading the infra tarball failed (${why.filter(Boolean).join(", ")})`);
  }

  let branch = "snapshot";
  try {
    const account = parseYaml(files["account.yaml"] ?? "") as { github?: { snapshot_branch?: string } } | null;
    branch = account?.github?.snapshot_branch ?? branch;
  } catch {
    // An unreadable account.yaml is reported by the UI's checks; the default branch still applies.
  }
  let snapshot: Snapshot | null = null;
  const snapRes = await request(
    "fetching the snapshot",
    `${API}/${repo}/contents/snapshot.json?ref=${encodeURIComponent(branch)}`,
    true,
  );
  if (snapRes) {
    const body = (await snapRes.json()) as { content?: string };
    snapshot = parseSnapshot(Buffer.from(body.content ?? "", "base64").toString("utf8")) ?? null;
  }
  return { source: "infra", files, commit, snapshot };
}

/** The one line the build prints: counts only, never a name. */
export function summaryLine(data: UiData): string {
  const names = Object.keys(data.files);
  const droplets = names.filter((n) => n.startsWith("droplets/")).length;
  return `data: ${data.source}, ${names.length} files, ${droplets} droplets, snapshot ${data.snapshot ? data.snapshot.droplets.length : "none"}`;
}

/** Builds, writes outFile and prints the summary (or the step-named error). Returns the exit code. */
export async function run(
  env: Record<string, string | undefined>,
  fetchFn: typeof fetch,
  examplesDir: string,
  outFile: string,
  log: (line: string) => void,
  logError: (line: string) => void,
): Promise<number> {
  try {
    const data = await buildData(env, fetchFn, examplesDir);
    await mkdir(dirname(outFile), { recursive: true });
    await writeFile(outFile, JSON.stringify(data));
    log(summaryLine(data));
    return 0;
  } catch (e) {
    // Only our own step-named errors are printed; anything else could carry a path or URL.
    logError(`data: ${e instanceof Error && /^(fetching|reading) the [a-z ]+ failed \(/.test(e.message) ? e.message : "failed"}`);
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const here = dirname(fileURLToPath(import.meta.url));
  const code = await run(
    process.env,
    fetch,
    join(here, "../../examples/infra"),
    join(here, "../src/generated/data.json"),
    console.log,
    console.error,
  );
  process.exit(code);
}
