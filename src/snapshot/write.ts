// Writes snapshot.json to the snapshot branch of the infra repo. See README.md here.
//
// Node-only (Buffer, and src/sshconfig reads lh.sh at load), so it lives apart from index.ts,
// which the UI imports.
//
// Safety: this is drift's second narrow write exception. Every request goes through
// SnapshotOnlyClient, which permits only the contents-API GET and PUT of snapshot.json on the
// snapshot branch and refuses everything else before it is sent.

import { ApiClient, ApiError, type Query } from "../core/http.js";
import type { RunContext } from "../core/plan.js";
import { snapshotBranchProblem } from "../core/values.js";
import { encodePath, GITHUB_API, githubHeaders } from "../sshconfig/index.js";
import { parseSnapshot, renderSnapshot, sameDroplets, SNAPSHOT_FILE, type Snapshot } from "./index.js";

export class SnapshotNotAllowedError extends Error {
  constructor(method: string, path: string, why: string) {
    super(`${method} ${path} refused: snapshot-only client (${why})`);
    this.name = "SnapshotNotAllowedError";
  }
}

/** Same as the account schema's infra_repo pattern: owner/name, no path tricks. */
const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const PUT_KEYS = new Set(["message", "content", "branch", "sha"]);

type RequestOpts = { query?: Query; body?: unknown; read?: boolean };

const filePath = (repo: string): string => `/repos/${repo}/contents/${encodePath(SNAPSHOT_FILE)}`;

/**
 * The one client the snapshot writer uses (drift included). It permits exactly two requests:
 *   GET <file> with the query exactly { ref: <branch> };
 *   PUT <file> with no query and a body of { message, content (base64), branch: <branch>, sha? }.
 * <file> is /repos/<repo>/contents/snapshot.json. Every other method, path, query or body is
 * refused before any request is made. The constructor refuses a branch that is main, master or
 * the ssh config branch (any case), or that starts with refs/ or heads/.
 */
export class SnapshotOnlyClient extends ApiClient {
  private readonly path: string;

  constructor(
    inner: ApiClient,
    private readonly allowed: { repo: string; branch: string; sshConfigBranch: string },
  ) {
    super({ ...inner.opts, allowWrites: true, name: `${inner.opts.name} (snapshot only)` });
    // The loader checks the same names; this holds whatever account.yaml says.
    const problem = snapshotBranchProblem(allowed.branch, allowed.sshConfigBranch);
    if (problem) throw new Error(`refusing to write the snapshot: ${problem}`);
    if (!REPO_RE.test(allowed.repo)) throw new Error("the snapshot repo must be owner/name");
    this.path = filePath(allowed.repo);
  }

  override async request<T = unknown>(method: string, path: string, opts: RequestOpts = {}): Promise<T> {
    this.guard(method.toUpperCase(), path, opts);
    return super.request<T>(method, path, opts);
  }

  private guard(m: string, path: string, opts: RequestOpts): void {
    const refuse = (why: string): never => {
      throw new SnapshotNotAllowedError(m, path, why);
    };
    if (path !== this.path) refuse("path");
    if (m === "GET") {
      const q = opts.query;
      if (!q || Object.keys(q).join(",") !== "ref" || q["ref"] !== this.allowed.branch) refuse("a read must have the query ref=<snapshot branch> only");
      if (opts.body !== undefined) refuse("a read has no body");
      return;
    }
    if (m !== "PUT") refuse("method");
    if (opts.read) refuse("a write is not a read");
    if (opts.query !== undefined && Object.keys(opts.query).length > 0) refuse("query");
    const body = opts.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== "object" || Array.isArray(body)) return refuse("body");
    const keys = Object.keys(body);
    if (keys.some((k) => !PUT_KEYS.has(k))) refuse("body keys");
    if (typeof body["message"] !== "string") refuse("message");
    if (body["branch"] !== this.allowed.branch) refuse("branch");
    const content = body["content"];
    if (typeof content !== "string" || !content || !BASE64_RE.test(content)) refuse("content must be base64");
    if ("sha" in body && typeof body["sha"] !== "string") refuse("sha");
  }
}

/** The snapshot client for this run's infra repo (INFRA_GH_TOKEN; writes regardless of ctx.allowWrites). */
export function snapshotClient(ctx: RunContext): SnapshotOnlyClient {
  const { infra_repo: repo, snapshot_branch: branch, ssh_config_branch: sshConfigBranch } = ctx.account.github;
  const inner = new ApiClient({
    baseUrl: GITHUB_API,
    headers: githubHeaders(ctx.secrets.require("INFRA_GH_TOKEN")),
    fetch: ctx.fetch,
    allowWrites: false,
    name: "github",
  });
  return new SnapshotOnlyClient(inner, { repo, branch, sshConfigBranch });
}

export interface SnapshotWriteResult {
  written: boolean;
  reason: "unchanged" | "created" | "updated";
}

interface ContentsFile {
  content?: unknown;
  encoding?: unknown;
  sha?: unknown;
}

/** The file's text, or undefined when the answer isn't a base64 file (treated as changed). */
const decodeFile = (f: ContentsFile): string | undefined => {
  if (typeof f.content !== "string" || (f.encoding !== undefined && f.encoding !== "base64")) return undefined;
  return Buffer.from(f.content.replace(/\s+/g, ""), "base64").toString("utf8");
};

/**
 * Commits snapshot.json to the snapshot branch when its droplets differ from the file there
 * (taken_at and infra_commit don't count). Throws on any failure (ApiError for HTTP errors; also
 * network errors, a missing token, a refused request), with secrets redacted. The caller must
 * catch every error: a snapshot failure never fails the run.
 */
export async function writeSnapshot(ctx: RunContext, snapshot: Snapshot): Promise<SnapshotWriteResult> {
  const { infra_repo: repo, snapshot_branch: branch } = ctx.account.github;
  const path = filePath(repo);
  try {
    const gh = snapshotClient(ctx);
    let current: ContentsFile | undefined;
    try {
      current = await gh.get<ContentsFile>(path, { ref: branch });
    } catch (e) {
      // 404: no file yet, or no branch yet (the PUT below says which).
      if (!(e instanceof ApiError && e.status === 404)) throw e;
    }
    const sha = typeof current?.sha === "string" ? current.sha : undefined;
    if (current) {
      const text = decodeFile(current);
      const old = text === undefined ? undefined : parseSnapshot(text);
      if (old && sameDroplets(old, snapshot)) return { written: false, reason: "unchanged" };
    }
    const noFile = snapshot.droplets.filter((d) => !d.managed).length;
    const body = {
      message: `Update the droplet snapshot: ${snapshot.droplets.length} droplet(s), ${noFile} with no file`,
      content: Buffer.from(renderSnapshot(snapshot), "utf8").toString("base64"),
      branch,
      ...(sha ? { sha } : {}),
    };
    try {
      await gh.request("PUT", path, { body });
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        throw new ApiError(
          `${e.message}; the ${branch} branch may not exist: create the snapshot branch once (see src/snapshot/README.md)`,
          404,
        );
      }
      throw e;
    }
    return { written: true, reason: current ? "updated" : "created" };
  } catch (e) {
    throw redacted(ctx, e);
  }
}

/** The same error with every secret value removed from its message (class and status kept). */
function redacted(ctx: RunContext, e: unknown): Error {
  const message = e instanceof Error ? e.message : String(e);
  const clean = ctx.secrets.redact(message);
  if (e instanceof ApiError) return new ApiError(clean, e.status);
  if (e instanceof Error && clean === message) return e;
  return new Error(clean);
}
