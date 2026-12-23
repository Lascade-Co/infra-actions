// Durable Monitoring state between apply runs: the apply-only `monitoring-state` branch of the
// infra repo, written with the GitHub git-data API.
//
// Each transaction reads the branch head once, runs its body against that tree and, if anything
// was put or deleted, writes blobs -> tree (base = head tree) -> commit (parent = head) -> ref PATCH with
// force: false. That PATCH is the compare-and-swap: when another run moved the branch first,
// GitHub refuses it and the body re-runs on the new head. A PATCH with no clear answer (network
// error, timeout, 5xx) is settled by re-reading the ref: our commit at the head means committed;
// anything but the old head is reported as unknown and never re-run, because our commit may lie
// under the other one. The old head does not prove the update failed: GitHub may still apply it
// later. So such a commit stays a candidate for the rest of the transaction: a later attempt that
// finds it at the head returns its result without re-running the body, and once there is a
// candidate, a moved branch, a refused update or the last attempt all end in unknown, never in a
// second write on top of the first or in conflict (which callers read as "not committed").
//
// Every file is canonical JSON with v: 1. The state never holds a secret: a put whose value has
// an object key ending in Token, Secret or Key (case-sensitive, any depth) is refused.

import { MONITORING_STATE_BRANCH } from "../core/constants.js";
import { ApiClient, ApiError, type FetchFn } from "../core/http.js";
import { encodePath, GITHUB_API, githubHeaders } from "../sshconfig/index.js";
import { canonicalJson } from "./canonical-json.js";
import type { RolloutStorage } from "./rollout-journal.js";
import type { WorkerUploaderDeps, WorkerVersionManifest } from "./worker-uploader.js";

export { MONITORING_STATE_BRANCH };

export type StateBranchErrorCode = "missing" | "malformed" | "conflict" | "readonly" | "unknown";

export class StateBranchError extends Error {
  constructor(
    readonly code: StateBranchErrorCode,
    message: string,
  ) {
    super(`monitoring state ${code}: ${message}`);
    this.name = "StateBranchError";
  }
}

export interface StateTx {
  get(path: string): Promise<unknown | undefined>;
  put(path: string, value: unknown): Promise<void>;
  /** Removes the file in the same commit as the transaction's puts. Nothing is written for a path the head
   * does not hold (and that this transaction has not put); a later get returns undefined. */
  delete(path: string): Promise<void>;
}

export interface StateBranch {
  read(path: string): Promise<unknown | undefined>;
  /**
   * Every state file under prefix ("" or slash-ended segments, such as "rollout/"), sorted by code
   * point, from one read of the head tree: no request beyond that read. Only paths a state file may
   * have (ending in .json), so README.md and anything outside the prefix are never returned. Throws
   * as read does; a tree GitHub could not list in full is an error, never a partial list.
   */
  list(prefix: string): Promise<string[]>;
  transaction<T>(body: (tx: StateTx) => Promise<T>): Promise<T>;
  readonly writable: boolean;
}

const REQUEST_MS = 20_000;
const MAX_ATTEMPTS = 3;
const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
/** Slash-separated segments of letters, digits, . _ -, none starting with a dot, ending in .json. */
const PATH_RE = /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.json$/;
/** A listing prefix: nothing, or whole directory segments each ending in a slash. */
const PREFIX_RE = /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*$/;
const SECRET_KEY = /(?:Token|Secret|Key)$/;
const SERVICE_RE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** rollout-journal.ts keeps its whole state under this one key. */
const ROLLOUT_KEY = "rollout-v1";

const plainObject = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === "object" && (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null);

function checkPath(path: string): string {
  if (typeof path !== "string" || !PATH_RE.test(path) || path.length > 255) throw new StateBranchError("malformed", "unsafe state file path");
  return path;
}

/** A copy without undefined object fields; throws on a key that may name a secret. */
function withoutSecrets(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(withoutSecrets);
  if (!plainObject(x)) return x;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(x)) {
    if (SECRET_KEY.test(k)) throw new StateBranchError("malformed", `refusing to store the field ${k}: a key ending in Token, Secret or Key may hold a secret`);
    if (v !== undefined) out[k] = withoutSecrets(v);
  }
  return out;
}

/** The file text for a value: canonical JSON of a v: 1 object, newline-terminated. */
function encode(value: unknown): string {
  const clean = withoutSecrets(value);
  if (!plainObject(clean) || clean["v"] !== 1) throw new StateBranchError("malformed", "a state file must be an object with v: 1");
  try {
    return `${canonicalJson(clean)}\n`;
  } catch {
    throw new StateBranchError("malformed", "a state file must be plain JSON data with finite numbers");
  }
}

function decode(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new StateBranchError("malformed", "a state file is not JSON");
  }
  if (!plainObject(value) || value["v"] !== 1) throw new StateBranchError("malformed", "a state file is not an object with v: 1");
  return value;
}

/** Any failure that is not already a StateBranchError, as unknown. The message names no secret. */
function unknownError(e: unknown, what: string): StateBranchError {
  if (e instanceof StateBranchError) return e;
  return new StateBranchError("unknown", `${what}: ${e instanceof ApiError ? `GitHub answered HTTP ${e.status}` : "request failed"}`);
}

interface Head {
  commit: string;
  tree: string;
  /** path -> blob sha */
  files: Map<string, string>;
}

/** Opens the branch; throws missing when it does not exist. Read-only unless writable. */
export async function openStateBranch(o: { repo: string; token: string; fetch: FetchFn; writable: boolean }): Promise<StateBranch> {
  if (!REPO_RE.test(o.repo)) throw new StateBranchError("malformed", "the state repo must be owner/name");
  // Every read asks where the branch is, and one apply makes thousands. GitHub's hourly limit does not count a
  // conditional request answered 304, so ask for the ref with the ETag it last gave.
  const branch = encodePath(MONITORING_STATE_BRANCH);
  let seen: { etag: string; body: string } | undefined;
  async function send(url: string, init: Parameters<FetchFn>[1]): Promise<Response> {
    const timed = { ...init, signal: AbortSignal.timeout(REQUEST_MS) };
    if (init?.method !== "GET" || !url.endsWith(`/git/ref/heads/${branch}`)) return o.fetch(url, timed);
    const response = await o.fetch(url, seen ? { ...timed, headers: { ...(init.headers as Record<string, string>), "If-None-Match": seen.etag } } : timed);
    if (response.status === 304 && seen) return new Response(seen.body, { status: 200, headers: { "content-type": "application/json" } });
    seen = undefined;
    const etag = response.headers.get("etag");
    if (response.status !== 200 || !etag) return response;
    const body = await response.text();
    seen = { etag, body };
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  }
  const gh = new ApiClient({
    baseUrl: `${GITHUB_API}/repos/${o.repo}`,
    headers: githubHeaders(o.token),
    fetch: send,
    allowWrites: o.writable,
    name: "github",
  });
  const blobs = new Map<string, string>(); // blob sha -> text; blobs never change

  async function refSha(): Promise<string> {
    try {
      const ref = await gh.get<{ object?: { sha?: unknown } }>(`/git/ref/heads/${branch}`);
      if (typeof ref.object?.sha !== "string") throw new StateBranchError("unknown", "the branch ref has no commit");
      return ref.object.sha;
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) throw new StateBranchError("missing", `the ${MONITORING_STATE_BRANCH} branch does not exist`);
      throw unknownError(e, "reading the branch ref");
    }
  }

  let known: Head | undefined; // the last head read; a commit's tree never changes

  async function readHead(): Promise<Head> {
    const commit = await refSha();
    if (known?.commit === commit) return known;
    try {
      const c = await gh.get<{ tree?: { sha?: unknown } }>(`/git/commits/${commit}`);
      if (typeof c.tree?.sha !== "string") throw new StateBranchError("unknown", "the head commit has no tree");
      const t = await gh.get<{ tree?: unknown; truncated?: unknown }>(`/git/trees/${c.tree.sha}`, { recursive: 1 });
      if (t.truncated !== false || !Array.isArray(t.tree)) throw new StateBranchError("unknown", "the head tree could not be listed in full");
      const files = new Map<string, string>();
      for (const e of t.tree as Array<{ path?: unknown; type?: unknown; sha?: unknown }>) {
        if (e.type === "blob" && typeof e.path === "string" && typeof e.sha === "string") files.set(e.path, e.sha);
      }
      return (known = { commit, tree: c.tree.sha, files });
    } catch (e) {
      throw unknownError(e, "reading the branch head");
    }
  }

  async function blobText(sha: string): Promise<string> {
    const cached = blobs.get(sha);
    if (cached !== undefined) return cached;
    let b: { content?: unknown; encoding?: unknown };
    try {
      b = await gh.get(`/git/blobs/${sha}`);
    } catch (e) {
      throw unknownError(e, "reading a state file");
    }
    if (typeof b.content !== "string" || b.encoding !== "base64") throw new StateBranchError("unknown", "a state file blob is not base64");
    const text = Buffer.from(b.content.replace(/\s+/g, ""), "base64").toString("utf8");
    blobs.set(sha, text);
    return text;
  }

  /** Blobs, tree and commit on top of head; returns the commit sha. A null content deletes the path (tree entry sha: null). */
  async function writeCommit(head: Head, staged: Map<string, string | null>): Promise<string> {
    try {
      const entries = [];
      for (const [path, content] of staged) {
        if (content === null) {
          entries.push({ path, mode: "100644", type: "blob", sha: null });
          continue;
        }
        const blob = await gh.request<{ sha: string }>("POST", "/git/blobs", { body: { content, encoding: "utf-8" } });
        entries.push({ path, mode: "100644", type: "blob", sha: blob.sha });
      }
      const tree = await gh.request<{ sha: string }>("POST", "/git/trees", { body: { base_tree: head.tree, tree: entries } });
      const paths = [...staged.keys()];
      const message = `monitoring state: ${paths[0]}${paths.length > 1 ? ` +${paths.length - 1}` : ""}`;
      const commit = await gh.request<{ sha: string }>("POST", "/git/commits", {
        body: { message, tree: tree.sha, parents: [head.commit] },
      });
      return commit.sha;
    } catch (e) {
      throw unknownError(e, "writing the state commit");
    }
  }

  /**
   * Moves the branch to commit with force: false. "committed" and "rejected" (422, not a fast-forward)
   * are GitHub's answers; with no clear answer, the ref as re-read now.
   */
  async function advance(commit: string): Promise<"committed" | "rejected" | { now: string }> {
    try {
      await gh.request("PATCH", `/git/refs/heads/${branch}`, { body: { sha: commit, force: false } });
      return "committed";
    } catch (e) {
      if (e instanceof ApiError && e.status === 422) return "rejected";
      // Any other answer GitHub gave definitively refuses the update.
      if (e instanceof ApiError && e.status >= 400 && e.status < 500) throw unknownError(e, "updating the branch ref");
    }
    try {
      return { now: await refSha() };
    } catch (e) {
      throw new StateBranchError("unknown", `the branch update had no answer and the ref could not be re-read (${unknownError(e, "re-read").message})`);
    }
  }

  async function transaction<T>(body: (tx: StateTx) => Promise<T>): Promise<T> {
    // Commits whose update had no answer and that were not at the head when re-read: GitHub may
    // still apply any of them. All share one base, the head they were built on.
    const candidates = new Map<string, T>();
    let candidateBase: string | undefined;
    const uncertain = (why: string) =>
      new StateBranchError("unknown", `a branch update had no answer and ${why}; this transaction may or may not be committed`);
    for (let attempt = 1; ; attempt++) {
      const head = await readHead();
      if (candidates.has(head.commit)) return candidates.get(head.commit) as T;
      if (candidateBase !== undefined && head.commit !== candidateBase) throw uncertain("the branch has moved on");
      // path -> file text, or null for a delete of a path the head holds.
      const staged = new Map<string, string | null>();
      let open = true;
      const tx: StateTx = {
        async get(path) {
          if (!open) throw new StateBranchError("unknown", "the transaction is over");
          checkPath(path);
          const own = staged.get(path);
          if (own === null) return undefined;
          if (own !== undefined) return decode(own);
          const sha = head.files.get(path);
          return sha === undefined ? undefined : decode(await blobText(sha));
        },
        async put(path, value) {
          if (!open) throw new StateBranchError("unknown", "the transaction is over");
          checkPath(path);
          if (!o.writable) throw new StateBranchError("readonly", "the state branch was opened read-only");
          staged.set(path, encode(value)); // a re-put keeps the path's first-put position
        },
        async delete(path) {
          if (!open) throw new StateBranchError("unknown", "the transaction is over");
          checkPath(path);
          if (!o.writable) throw new StateBranchError("readonly", "the state branch was opened read-only");
          // GitHub refuses a tree that deletes a path its base does not hold: a file this transaction only
          // put is simply dropped, and an absent one is left alone.
          if (head.files.has(path)) staged.set(path, null);
          else staged.delete(path);
        },
      };
      let result: T;
      try {
        result = await body(tx);
      } finally {
        open = false;
      }
      if (staged.size === 0) {
        if (candidates.size) throw uncertain("the body now writes nothing");
        return result;
      }
      const commit = await writeCommit(head, staged);
      const outcome = await advance(commit);
      if (outcome === "committed") return result;
      if (outcome === "rejected") {
        if (candidates.size) throw uncertain("a later update was refused");
        if (attempt >= MAX_ATTEMPTS) throw new StateBranchError("conflict", `the branch kept moving; gave up after ${MAX_ATTEMPTS} attempts`);
        continue;
      }
      if (outcome.now === commit) return result;
      if (candidates.has(outcome.now)) return candidates.get(outcome.now) as T;
      if (outcome.now !== head.commit) throw uncertain("the branch has moved on");
      candidates.set(commit, result);
      candidateBase = head.commit;
      if (attempt >= MAX_ATTEMPTS) throw uncertain(`no attempt is known to have landed after ${MAX_ATTEMPTS} attempts`);
    }
  }

  async function list(prefix: string): Promise<string[]> {
    if (typeof prefix !== "string" || !PREFIX_RE.test(prefix) || prefix.length > 255) throw new StateBranchError("malformed", "unsafe state listing prefix");
    const head = await readHead();
    return [...head.files.keys()].filter((path) => path.startsWith(prefix) && path.length <= 255 && PATH_RE.test(path))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  await refSha();
  return {
    writable: o.writable,
    read: (path) => transaction((tx) => tx.get(path)),
    list,
    transaction,
  };
}

/** The only file of the branch's first commit. Apply never reads it: state files all end in .json. */
export const STATE_README = `# ${MONITORING_STATE_BRANCH}

Monitoring state: what apply remembers between runs about the monitoring agents it installed and the
monitoring Worker versions it trusts. This branch is written only by apply, one compare-and-swap
commit per change. The one exception is its start: the one-time monitoring-bootstrap command made
this first commit and recorded the Worker's first version. Never edit, merge into or push to this
branch by hand. It never holds a secret.
`;

/**
 * Creates the branch as an orphan commit holding only README.md, for the one-time bootstrap.
 * "exists" when the branch is already there (also when another run created it first); nothing is
 * written then. Every other failure throws unknown, without GitHub's error text.
 */
export async function createStateBranch(o: { repo: string; token: string; fetch: FetchFn }): Promise<"created" | "exists"> {
  if (!REPO_RE.test(o.repo)) throw new StateBranchError("malformed", "the state repo must be owner/name");
  const gh = new ApiClient({
    baseUrl: `${GITHUB_API}/repos/${o.repo}`,
    headers: githubHeaders(o.token),
    fetch: (url, init) => o.fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_MS) }),
    allowWrites: true,
    name: "github",
  });
  const branch = encodePath(MONITORING_STATE_BRANCH);
  const exists = async () => {
    try {
      await gh.get(`/git/ref/heads/${branch}`);
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return false;
      throw unknownError(e, "reading the branch ref");
    }
  };
  if (await exists()) return "exists";
  let commit: string;
  try {
    const blob = await gh.request<{ sha: string }>("POST", "/git/blobs", { body: { content: STATE_README, encoding: "utf-8" } });
    const tree = await gh.request<{ sha: string }>("POST", "/git/trees", {
      body: { tree: [{ path: "README.md", mode: "100644", type: "blob", sha: blob.sha }] },
    });
    const c = await gh.request<{ sha: string }>("POST", "/git/commits", {
      body: { message: `${MONITORING_STATE_BRANCH}: start the branch`, tree: tree.sha, parents: [] },
    });
    commit = c.sha;
  } catch (e) {
    throw unknownError(e, "writing the first state commit");
  }
  try {
    await gh.request("POST", "/git/refs", { body: { ref: `refs/heads/${MONITORING_STATE_BRANCH}`, sha: commit } });
    return "created";
  } catch (e) {
    // 422: the ref exists, made by another run between the read and this create. Any other answer,
    // or none, is settled by reading the ref again: only its presence counts.
    if (await exists()) return e instanceof ApiError && e.status === 422 ? "exists" : "created";
    throw unknownError(e, "creating the branch ref");
  }
}

/** Where the rollout journals live: rollout/<service>.json. */
export const ROLLOUT_PREFIX = "rollout/";

/** The rollout journal file of a service. Throws malformed for a name no service can have. */
export function rolloutFile(service: string): string {
  if (typeof service !== "string" || !SERVICE_RE.test(service) || service.includes("..")) throw new StateBranchError("malformed", "unsafe service name");
  return `${ROLLOUT_PREFIX}${service}.json`;
}

/** The rollout journal's storage for one service: file rollout/<service>.json holds its state. A fresh object per call. */
export function rolloutStorage(state: StateBranch, service: string): RolloutStorage {
  const path = rolloutFile(service);
  const file = (key: string) => {
    if (key !== ROLLOUT_KEY) throw new StateBranchError("malformed", "the rollout storage holds only the rollout journal key");
    return path;
  };
  return {
    transaction: (body) => state.transaction((tx) => body({ get: (key) => tx.get(file(key)), put: (key, value) => tx.put(file(key), value) })),
  };
}

type VersionJournal = WorkerUploaderDeps["journal"];

/** The Worker version journal: worker/versions/<versionId>.json holds { v: 1, manifest }. Entries never change. */
export function versionJournal(state: StateBranch): VersionJournal {
  const pathOf = (id: string) => {
    if (typeof id !== "string" || !UUID.test(id)) throw new StateBranchError("malformed", "unsafe Worker version ID");
    return `worker/versions/${id}.json`;
  };
  const manifestOf = (raw: unknown, id: string): WorkerVersionManifest | undefined => {
    if (raw === undefined) return undefined;
    const file = raw as Record<string, unknown>;
    const m = file["manifest"];
    if (Object.keys(file).length !== 2 || !plainObject(m) || m["versionId"] !== id) {
      throw new StateBranchError("malformed", "a Worker version file does not hold that version's manifest");
    }
    return m as unknown as WorkerVersionManifest;
  };
  return {
    read: async (id) => manifestOf(await state.read(pathOf(id)), id),
    record: (manifest) =>
      state.transaction(async (tx) => {
        const path = pathOf(manifest.versionId);
        const next = { v: 1, manifest };
        const old = manifestOf(await tx.get(path), manifest.versionId);
        if (old === undefined) return tx.put(path, next);
        if (encode({ v: 1, manifest: old }) !== encode(next)) throw new StateBranchError("conflict", "a different manifest is already recorded for this Worker version");
      }),
  };
}
