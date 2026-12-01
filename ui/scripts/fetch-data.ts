// Build-time data: bakes the infra files, the head commit and the droplet snapshot into
// src/generated/data.json. Real data only on the production branch with a token; every other
// build (previews, local) uses examples/infra. Logs counts only, never a name.
// Node built-ins are imported without the "node:" prefix: the tests alias "node:*" to browser shims.
import { lstat, mkdir, readdir, readFile, writeFile } from "fs/promises";
import { dirname, join } from "path";
import { fileURLToPath } from "node:url";
import { Parser } from "tar";
import { parse as parseYaml } from "yaml";
import { parseSnapshot } from "../../src/snapshot/index.ts";
import type { Snapshot } from "../../src/snapshot/index.ts";
import type { UiData } from "../src/data.ts";

const API = "https://api.github.com/repos";
const KEEP = /^(account\.yaml|droplets\/.+|profiles\/.+)$/;

async function readExamples(dir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const walk = async (rel: string): Promise<void> => {
    const st = await lstat(join(dir, rel));
    if (st.isDirectory()) {
      for (const name of (await readdir(join(dir, rel))).sort()) await walk(`${rel}/${name}`);
    } else if (st.isFile()) {
      files[rel] = await readFile(join(dir, rel), "utf8");
    }
  };
  for (const top of ["account.yaml", "droplets", "profiles"]) {
    try {
      await walk(top);
    } catch {
      // profiles/ is optional; a missing account.yaml or droplets/ shows up as a load error in the UI.
    }
  }
  return files;
}

async function readTarball(body: Uint8Array): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  await new Promise<void>((resolve, reject) => {
    const parser = new Parser({
      onReadEntry: (entry) => {
        // Drop the top folder GitHub wraps the repo in.
        const path = entry.path.split("/").slice(1).join("/");
        if (entry.type !== "File" || !KEEP.test(path)) {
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
  return files;
}

export async function buildData(
  env: Record<string, string | undefined>,
  fetchFn: typeof fetch,
  examplesDir: string,
): Promise<UiData> {
  const token = env.INFRA_DATA_TOKEN;
  const repo = env.INFRA_REPO;
  if (env.CF_PAGES_BRANCH !== "main" || !token || !repo) {
    return { source: "examples", files: await readExamples(examplesDir), commit: null, snapshot: null };
  }
  const get = async (step: string, url: string, accept: string, optional = false): Promise<Response | undefined> => {
    const res = await fetchFn(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: accept, "X-GitHub-Api-Version": "2022-11-28" },
    });
    if (res.ok) return res;
    if (optional) return undefined;
    throw new Error(`${step} failed (HTTP ${res.status})`);
  };
  const json = "application/vnd.github+json";

  const tarball = await get("fetching the infra tarball", `${API}/${repo}/tarball/main`, "application/vnd.github+json");
  const files = await readTarball(new Uint8Array(await tarball!.arrayBuffer()));

  const commitRes = await get("fetching the head commit", `${API}/${repo}/commits/main`, json);
  const c = (await commitRes!.json()) as { sha: string; commit: { committer: { date: string } } };
  const commit = { sha: c.sha, date: c.commit.committer.date };

  let branch = "snapshot";
  try {
    const account = parseYaml(files["account.yaml"] ?? "") as { github?: { snapshot_branch?: string } } | null;
    branch = account?.github?.snapshot_branch ?? branch;
  } catch {
    // An unreadable account.yaml is reported by the UI's checks; the default branch still applies.
  }
  let snapshot: Snapshot | null = null;
  const snapRes = await get(
    "fetching the snapshot",
    `${API}/${repo}/contents/snapshot.json?ref=${encodeURIComponent(branch)}`,
    json,
    true,
  );
  if (snapRes) {
    const body = (await snapRes.json()) as { content?: string };
    snapshot = parseSnapshot(Buffer.from(body.content ?? "", "base64").toString("utf8")) ?? null;
  }
  return { source: "infra", files, commit, snapshot };
}

async function main(): Promise<void> {
  const here = dirname(fileURLToPath(import.meta.url));
  const data = await buildData(process.env, fetch, join(here, "../../examples/infra"));
  const out = join(here, "../src/generated/data.json");
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, JSON.stringify(data));
  const names = Object.keys(data.files);
  const droplets = names.filter((n) => n.startsWith("droplets/")).length;
  console.log(
    `data: ${data.source}, ${names.length} files, ${droplets} droplets, snapshot ${data.snapshot ? data.snapshot.droplets.length : "none"}`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e: unknown) => {
    console.error(`data: ${e instanceof Error ? e.message : "failed"}`);
    process.exit(1);
  });
}
