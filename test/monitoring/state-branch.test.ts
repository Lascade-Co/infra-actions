import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AgentApplyDeps } from "../../src/monitoring/apply-agents.js";
import { canonicalJson } from "../../src/monitoring/canonical-json.js";
import { openRolloutJournal } from "../../src/monitoring/rollout-journal.js";
import {
  createStateBranch, MONITORING_STATE_BRANCH, openStateBranch, rolloutStorage, STATE_README, StateBranchError, versionJournal,
} from "../../src/monitoring/state-branch.js";
import type { WorkerVersionManifest } from "../../src/monitoring/worker-uploader.js";

const REPO = "example-org/infra";
const TOKEN = "test-token-value";
const API = `https://api.github.com/repos/${REPO}`;
const REF = `refs/heads/${MONITORING_STATE_BRANCH}`;

interface Commit { tree: string; parents: string[]; message: string }
/** apply-later*: no answer (network error or 502), and GitHub applies the update only after the client re-read the ref. */
type PatchFault = "apply-then-throw" | "throw" | "throw-and-advance" | "server-error" | "apply-later" | "apply-later-502";

/** In-memory GitHub git-data API for one repo. The ref only moves by fast-forward (force: false). */
class FakeGitHub {
  blobs = new Map<string, string>();
  trees = new Map<string, Map<string, string>>();
  commits = new Map<string, Commit>();
  ref: string | undefined;
  calls: Array<{ method: string; path: string }> = [];
  /** Requests GitHub counts against the hourly limit: all but a conditional one answered 304. */
  counted = 0;
  /** Runs before each ref PATCH is handled; may move the ref (another writer). */
  beforePatch?: () => void;
  /** Faults for the next PATCHes, in order. */
  patchFaults: Array<PatchFault | undefined> = [];
  /** When a late update lands: just after the client's re-read of the ref, or just before the next PATCH. */
  lateAt: "after-reread" | "next-patch" = "after-reread";
  /** exists: another run created the ref first. throw-after-create: created, but no answer. */
  refCreateFault?: "exists" | "throw-after-create";
  private late?: { sha: string; reread: boolean };
  private n = 0;

  private sha(kind: string): string {
    return createHash("sha1").update(`${kind}-${++this.n}`).digest("hex");
  }

  /** A commit on top of the head (or a root commit) with the given files changed; moves the ref. */
  commitFiles(files: Record<string, string>, message = "seed"): string {
    const base = this.ref ? this.trees.get(this.commits.get(this.ref)!.tree)! : new Map<string, string>();
    const tree = new Map(base);
    for (const [path, text] of Object.entries(files)) {
      const blob = this.sha("blob");
      this.blobs.set(blob, text);
      tree.set(path, blob);
    }
    const treeSha = this.sha("tree");
    this.trees.set(treeSha, tree);
    const commit = this.sha("commit");
    this.commits.set(commit, { tree: treeSha, parents: this.ref ? [this.ref] : [], message });
    this.ref = commit;
    return commit;
  }

  /** The files at the head, as text. */
  files(): Record<string, string> {
    if (!this.ref) return {};
    const tree = this.trees.get(this.commits.get(this.ref)!.tree)!;
    return Object.fromEntries([...tree].map(([path, blob]) => [path, this.blobs.get(blob)!]));
  }

  writes(): string[] {
    return this.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`);
  }

  fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const method = (init.method ?? "GET").toUpperCase();
    const u = new URL(url);
    expect(u.origin + u.pathname.slice(0, `/repos/${REPO}`.length)).toBe(API);
    const path = u.pathname.slice(`/repos/${REPO}`.length);
    this.calls.push({ method, path });
    this.counted++;
    if (this.late) {
      const isRef = method === "GET" && path === `/git/ref/heads/${MONITORING_STATE_BRANCH}`;
      if (this.lateAt === "next-patch" ? method === "PATCH" : this.late.reread) {
        // GitHub finishes the earlier update now, if it is still a fast-forward.
        if (this.commits.get(this.late.sha)?.parents[0] === this.ref) this.ref = this.late.sha;
        this.late = undefined;
      } else if (isRef) this.late.reread = true;
    }
    const headers = init.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const body = init.body === undefined ? undefined : (JSON.parse(String(init.body)) as Record<string, unknown>);
    const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    const notFound = () => json(404, { message: "Not Found" });
    let m: RegExpMatchArray | null;

    if (method === "GET" && path === `/git/ref/heads/${MONITORING_STATE_BRANCH}`) {
      if (!this.ref) return notFound();
      const etag = `W/"${this.ref}"`;
      if (headers["If-None-Match"] === etag) {
        this.counted--;
        return new Response(null, { status: 304, headers: { etag } });
      }
      const answer = json(200, { ref: REF, object: { sha: this.ref, type: "commit" } });
      answer.headers.set("etag", etag);
      return answer;
    }
    if (method === "GET" && (m = path.match(/^\/git\/commits\/([a-f0-9]{40})$/))) {
      const c = this.commits.get(m[1]!);
      return c ? json(200, { sha: m[1], tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })) }) : notFound();
    }
    if (method === "GET" && (m = path.match(/^\/git\/trees\/([a-f0-9]{40})$/))) {
      expect(u.searchParams.get("recursive")).toBe("1");
      const t = this.trees.get(m[1]!);
      if (!t) return notFound();
      const dirs = new Set([...t.keys()].flatMap((p) => p.split("/").slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join("/"))));
      const entries = [
        ...[...dirs].map((p) => ({ path: p, mode: "040000", type: "tree", sha: "f".repeat(40) })),
        ...[...t].map(([p, sha]) => ({ path: p, mode: "100644", type: "blob", sha })),
      ];
      return json(200, { sha: m[1], tree: entries, truncated: false });
    }
    if (method === "GET" && (m = path.match(/^\/git\/blobs\/([a-f0-9]{40})$/))) {
      const b = this.blobs.get(m[1]!);
      return b === undefined ? notFound() : json(200, { sha: m[1], content: Buffer.from(b).toString("base64"), encoding: "base64" });
    }
    if (method === "POST" && path === "/git/blobs") {
      expect(body?.["encoding"]).toBe("utf-8");
      const sha = this.sha("blob");
      this.blobs.set(sha, String(body?.["content"]));
      return json(201, { sha });
    }
    if (method === "POST" && path === "/git/trees") {
      // No base_tree: a tree of only the listed entries (an orphan commit's first tree).
      const base = body?.["base_tree"] === undefined ? new Map<string, string>() : this.trees.get(String(body["base_tree"]));
      if (!base) return json(422, { message: "base_tree not found" });
      const tree = new Map(base);
      for (const e of body?.["tree"] as Array<{ path: string; mode: string; type: string; sha: string | null }>) {
        expect(e).toMatchObject({ mode: "100644", type: "blob" });
        if (e.sha === null) {
          // As GitHub: deleting a path the base tree does not hold is refused.
          if (!tree.has(e.path)) return json(422, { message: "path not in base tree" });
          tree.delete(e.path);
          continue;
        }
        if (!this.blobs.has(e.sha)) return json(422, { message: "blob not found" });
        tree.set(e.path, e.sha);
      }
      const sha = this.sha("tree");
      this.trees.set(sha, tree);
      return json(201, { sha });
    }
    if (method === "POST" && path === "/git/commits") {
      // No author or committer: GitHub attributes the commit to the token's identity.
      expect(Object.keys(body ?? {}).sort()).toEqual(["message", "parents", "tree"]);
      const sha = this.sha("commit");
      this.commits.set(sha, { tree: String(body?.["tree"]), parents: body?.["parents"] as string[], message: String(body?.["message"]) });
      return json(201, { sha });
    }
    if (method === "POST" && path === "/git/refs") {
      if (this.refCreateFault === "throw-after-create") {
        this.ref = String(body?.["sha"]);
        throw new TypeError("fetch failed");
      }
      if (this.ref || this.refCreateFault === "exists") return json(422, { message: "Reference already exists" });
      expect(body?.["ref"]).toBe(REF);
      this.ref = String(body?.["sha"]);
      return json(201, { ref: REF, object: { sha: this.ref, type: "commit" } });
    }
    if (method === "PATCH" && path === `/git/refs/heads/${MONITORING_STATE_BRANCH}`) {
      expect(body?.["force"]).toBe(false);
      this.beforePatch?.();
      const fault = this.patchFaults.shift();
      if (fault === "throw") throw new TypeError("fetch failed");
      if (fault === "server-error") return json(502, { message: "Bad Gateway" });
      const sha = String(body?.["sha"]);
      if (fault === "apply-later" || fault === "apply-later-502") {
        this.late = { sha, reread: false };
        if (fault === "apply-later") throw new TypeError("fetch failed");
        return json(502, { message: "Bad Gateway" });
      }
      if (this.commits.get(sha)?.parents[0] !== this.ref) return json(422, { message: "Update is not a fast forward" });
      this.ref = sha;
      if (fault === "apply-then-throw") throw new TypeError("fetch failed");
      if (fault === "throw-and-advance") {
        this.commitFiles({ "other.json": file({ v: 1, by: "another run" }) }, "another run");
        throw new TypeError("fetch failed");
      }
      return json(200, { ref: REF, object: { sha, type: "commit" } });
    }
    throw new Error(`fake refused ${method} ${path}`);
  };
}

const file = (value: unknown) => `${canonicalJson(value)}\n`;

async function setup(opts: { writable?: boolean; files?: Record<string, string> } = {}) {
  const gh = new FakeGitHub();
  gh.commitFiles(opts.files ?? { "README.md": "state\n" });
  const state = await openStateBranch({ repo: REPO, token: TOKEN, fetch: gh.fetch, writable: opts.writable ?? true });
  gh.calls = [];
  return { gh, state };
}

const code = async (p: Promise<unknown>) => {
  const e = await p.then(() => undefined, (err: unknown) => err);
  expect(e).toBeInstanceOf(StateBranchError);
  return (e as StateBranchError).code;
};

describe("monitoring state branch", () => {
  it("commits one transaction as one commit whose parent is the head read", async () => {
    const { gh, state } = await setup();
    const head = gh.ref!;
    const result = await state.transaction(async (tx) => {
      await tx.put("a/one.json", { v: 1, n: 1 });
      await tx.put("b/two.json", { v: 1, n: 2, z: { b: 1, a: 2 } });
      // A read inside the transaction sees its own put.
      expect(await tx.get("a/one.json")).toEqual({ v: 1, n: 1 });
      return "done";
    });
    expect(result).toBe("done");
    expect(gh.writes()).toEqual([
      "POST /git/blobs", "POST /git/blobs", "POST /git/trees", "POST /git/commits", `PATCH /git/refs/heads/${MONITORING_STATE_BRANCH}`,
    ]);
    const commit = gh.commits.get(gh.ref!)!;
    expect(commit.parents).toEqual([head]);
    expect(commit.message).toBe("monitoring state: a/one.json +1");
    // Canonical JSON (sorted keys at every depth), one file per path, other files kept.
    expect(gh.files()).toEqual({
      "README.md": "state\n",
      "a/one.json": '{"n":1,"v":1}\n',
      "b/two.json": '{"n":2,"v":1,"z":{"a":2,"b":1}}\n',
    });
    expect(await state.read("b/two.json")).toEqual({ v: 1, n: 2, z: { a: 2, b: 1 } });
    expect(await state.read("c/none.json")).toBeUndefined();
  });

  it("deletes a file in the same commit as the transaction's puts; an absent path writes nothing", async () => {
    const { gh, state } = await setup({ files: { "README.md": "state\n", "a/one.json": file({ v: 1, n: 1 }), "a/two.json": file({ v: 1, n: 2 }) } });
    await state.transaction(async (tx) => {
      await tx.delete("a/one.json");
      expect(await tx.get("a/one.json")).toBeUndefined();
      await tx.put("a/three.json", { v: 1, n: 3 });
    });
    expect(gh.writes()).toEqual(["POST /git/blobs", "POST /git/trees", "POST /git/commits", `PATCH /git/refs/heads/${MONITORING_STATE_BRANCH}`]);
    expect(gh.files()).toEqual({ "README.md": "state\n", "a/two.json": file({ v: 1, n: 2 }), "a/three.json": file({ v: 1, n: 3 }) });
    gh.calls = [];
    // Deleting a path the head lacks, or one only this transaction put, commits nothing.
    await state.transaction(async (tx) => {
      await tx.delete("a/none.json");
      await tx.put("a/four.json", { v: 1, n: 4 });
      await tx.delete("a/four.json");
      expect(await tx.get("a/four.json")).toBeUndefined();
    });
    expect(gh.writes()).toEqual([]);
    // A delete then a put of the same path writes the new content.
    await state.transaction(async (tx) => {
      await tx.delete("a/two.json");
      await tx.put("a/two.json", { v: 1, n: 22 });
    });
    expect(gh.files()["a/two.json"]).toBe(file({ v: 1, n: 22 }));
    const ro = await openStateBranch({ repo: REPO, token: TOKEN, fetch: gh.fetch, writable: false });
    expect(await code(ro.transaction((tx) => tx.delete("a/two.json")))).toBe("readonly");
  });

  it("names a single path in the commit message without a count", async () => {
    const { gh, state } = await setup();
    await state.transaction(async (tx) => {
      await tx.put("a/one.json", { v: 1, n: 1 });
      await tx.put("a/one.json", { v: 1, n: 2 });
    });
    expect(gh.commits.get(gh.ref!)!.message).toBe("monitoring state: a/one.json");
    expect(gh.files()["a/one.json"]).toBe('{"n":2,"v":1}\n');
  });

  it("retries a non-fast-forward by re-running the body on the new head", async () => {
    const { gh, state } = await setup();
    let runs = 0;
    gh.beforePatch = () => {
      gh.beforePatch = undefined;
      gh.commitFiles({ "other.json": file({ v: 1, by: "another run" }) }, "another run");
    };
    await state.transaction(async (tx) => {
      runs++;
      const other = await tx.get("other.json");
      await tx.put("mine.json", { v: 1, sawOther: other !== undefined });
    });
    expect(runs).toBe(2);
    expect(gh.files()).toMatchObject({ "other.json": file({ v: 1, by: "another run" }), "mine.json": file({ v: 1, sawOther: true }) });
    expect(gh.commits.get(gh.commits.get(gh.ref!)!.parents[0]!)!.message).toBe("another run");
  });

  it("gives up with conflict after three attempts", async () => {
    const { gh, state } = await setup();
    let runs = 0, other = 0;
    gh.beforePatch = () => void gh.commitFiles({ "other.json": file({ v: 1, n: ++other }) }, "another run");
    expect(await code(state.transaction(async (tx) => { runs++; await tx.put("mine.json", { v: 1 }); }))).toBe("conflict");
    expect(runs).toBe(3);
    expect(gh.files()["mine.json"]).toBeUndefined();
  });

  it("resolves an ambiguous ref update that was applied by re-reading the ref", async () => {
    const { gh, state } = await setup();
    let runs = 0;
    gh.patchFaults = ["apply-then-throw"];
    expect(await state.transaction(async (tx) => { runs++; await tx.put("mine.json", { v: 1 }); return 7; })).toBe(7);
    expect(runs).toBe(1);
    expect(gh.writes().filter((w) => w.startsWith("POST /git/commits"))).toHaveLength(1);
    expect(gh.calls.at(-1)).toEqual({ method: "GET", path: `/git/ref/heads/${MONITORING_STATE_BRANCH}` });
    expect(gh.files()["mine.json"]).toBe('{"v":1}\n');
  });

  it.each(["throw", "server-error"] as const)("retries an ambiguous ref update (%s) that was not applied", async (fault) => {
    const { gh, state } = await setup();
    const head = gh.ref!;
    let runs = 0;
    gh.patchFaults = [fault];
    await state.transaction(async (tx) => { runs++; await tx.put("mine.json", { v: 1, run: runs }); });
    expect(runs).toBe(2);
    expect(gh.commits.get(gh.ref!)!.parents).toEqual([head]);
    expect(gh.files()["mine.json"]).toBe('{"run":2,"v":1}\n');
  });

  it("throws unknown when an ambiguous ref update leaves another commit at the head", async () => {
    const { gh, state } = await setup();
    let runs = 0;
    gh.patchFaults = ["throw-and-advance"];
    expect(await code(state.transaction(async (tx) => { runs++; await tx.put("mine.json", { v: 1 }); }))).toBe("unknown");
    // Our commit may lie under the other one: never re-run the body.
    expect(runs).toBe(1);
  });

  it.each(["apply-later", "apply-later-502"] as const)(
    "does not re-run the body when an ambiguous update (%s) lands after the re-read", async (fault) => {
      const { gh, state } = await setup();
      const seed = gh.ref!;
      let runs = 0;
      gh.patchFaults = [fault];
      const result = await state.transaction(async (tx) => { runs++; await tx.put("mine.json", { v: 1, run: runs }); return runs; });
      expect(result).toBe(1);
      expect(runs).toBe(1);
      expect(gh.writes().filter((w) => w === "POST /git/commits")).toHaveLength(1);
      expect(gh.commits.get(gh.ref!)!.parents).toEqual([seed]);
      expect(gh.files()["mine.json"]).toBe('{"run":1,"v":1}\n');
    },
  );

  it("throws unknown when an ambiguous update lands while a later attempt is in flight", async () => {
    const { gh, state } = await setup();
    const seed = gh.ref!;
    let runs = 0;
    gh.patchFaults = ["apply-later"];
    gh.lateAt = "next-patch";
    expect(await code(state.transaction(async (tx) => { runs++; await tx.put("mine.json", { v: 1, run: runs }); }))).toBe("unknown");
    expect(runs).toBe(2);
    // The first attempt landed; the second was refused, not stacked on top of it.
    expect(gh.commits.get(gh.ref!)!.parents).toEqual([seed]);
    expect(gh.files()["mine.json"]).toBe('{"run":1,"v":1}\n');
  });

  it("throws unknown, not conflict, when the last attempt has no answer", async () => {
    const { gh, state } = await setup();
    let runs = 0, other = 0;
    gh.beforePatch = () => { if (other < 2) gh.commitFiles({ "other.json": file({ v: 1, n: ++other }) }, "another run"); };
    gh.patchFaults = [undefined, undefined, "throw"];
    expect(await code(state.transaction(async (tx) => { runs++; await tx.put("mine.json", { v: 1 }); }))).toBe("unknown");
    expect(runs).toBe(3);
  });

  it("throws unknown when the branch moves on after an ambiguous update", async () => {
    const { gh } = await setup();
    let refReads = 0, runs = 0;
    const moving = async (url: string, init?: RequestInit) => {
      // Reads: open, attempt 1, the re-read after the PATCH, then attempt 2 (after another run committed).
      if (url.endsWith(`/git/ref/heads/${MONITORING_STATE_BRANCH}`) && ++refReads === 4) gh.commitFiles({ "other.json": file({ v: 1 }) }, "another run");
      return gh.fetch(url, init);
    };
    const s = await openStateBranch({ repo: REPO, token: TOKEN, fetch: moving, writable: true });
    gh.patchFaults = ["throw"];
    expect(await code(s.transaction(async (tx) => { runs++; await tx.put("mine.json", { v: 1 }); }))).toBe("unknown");
    expect(runs).toBe(1);
  });

  it("throws unknown when the body writes nothing after an ambiguous update", async () => {
    const { gh, state } = await setup();
    let runs = 0;
    gh.patchFaults = ["throw"];
    expect(await code(state.transaction(async (tx) => { if (++runs === 1) await tx.put("mine.json", { v: 1 }); }))).toBe("unknown");
    expect(runs).toBe(2);
  });

  it("does not retry a ref update GitHub refused outright", async () => {
    const { gh } = await setup();
    let runs = 0;
    const refused = async (url: string, init?: RequestInit) =>
      init?.method === "PATCH" ? new Response(JSON.stringify({ message: "Forbidden" }), { status: 403 }) : gh.fetch(url, init);
    const s = await openStateBranch({ repo: REPO, token: TOKEN, fetch: refused, writable: true });
    expect(await code(s.transaction(async (tx) => { runs++; await tx.put("mine.json", { v: 1 }); }))).toBe("unknown");
    expect(runs).toBe(1);
  });

  it("a transaction with no puts writes nothing", async () => {
    const { gh, state } = await setup({ files: { "a.json": file({ v: 1, n: 1 }) } });
    const head = gh.ref;
    expect(await state.transaction(async (tx) => (await tx.get("a.json")) as { n: number })).toEqual({ v: 1, n: 1 });
    expect(gh.writes()).toEqual([]);
    expect(gh.ref).toBe(head);
  });

  it("propagates an error thrown by the body and writes nothing", async () => {
    const { gh, state } = await setup();
    const boom = new Error("body failed");
    await expect(state.transaction(async (tx) => { await tx.put("a.json", { v: 1 }); throw boom; })).rejects.toBe(boom);
    expect(gh.writes()).toEqual([]);
  });

  it("refuses writes when opened read-only", async () => {
    const { gh, state } = await setup({ writable: false, files: { "a.json": file({ v: 1, n: 1 }) } });
    expect(state.writable).toBe(false);
    expect(await state.read("a.json")).toEqual({ v: 1, n: 1 });
    expect(await code(state.transaction(async (tx) => tx.put("b.json", { v: 1 })))).toBe("readonly");
    expect(gh.writes()).toEqual([]);
  });

  it("throws malformed on a file without v:1 or invalid JSON", async () => {
    const bad = {
      "no-v.json": file({ n: 1 }), "v2.json": file({ v: 2 }), "string-v.json": '{"v":"1"}\n',
      "array.json": "[1]\n", "null.json": "null\n", "invalid.json": "{v:1", "empty.json": "",
    };
    const { state } = await setup({ files: bad });
    for (const path of Object.keys(bad)) {
      expect(await code(state.read(path))).toBe("malformed");
      expect(await code(state.transaction((tx) => tx.get(path)))).toBe("malformed");
    }
  });

  it("refuses to put a value that is not a v:1 object", async () => {
    const { gh, state } = await setup();
    for (const value of [{ n: 1 }, { v: 2 }, [1], "x", null, { v: 1, n: NaN }, { v: 1, at: new Date(0) }]) {
      expect(await code(state.transaction((tx) => tx.put("a.json", value)))).toBe("malformed");
    }
    expect(gh.writes()).toEqual([]);
  });

  it.each(["../a.json", "/a.json", "a//b.json", "a/./b.json", "a", "a.txt", ".hidden.json", "a\\b.json", "a b.json"])(
    "refuses the unsafe path %s", async (path) => {
      const { state } = await setup();
      expect(await code(state.read(path))).toBe("malformed");
      expect(await code(state.transaction((tx) => tx.put(path, { v: 1 })))).toBe("malformed");
    },
  );

  it("throws missing when the branch does not exist", async () => {
    const gh = new FakeGitHub();
    expect(await code(openStateBranch({ repo: REPO, token: TOKEN, fetch: gh.fetch, writable: true }))).toBe("missing");
    expect(gh.writes()).toEqual([]);
  });

  it("throws unknown, without the token, when GitHub fails a read", async () => {
    const { gh } = await setup();
    const failing = async (url: string, init?: RequestInit) =>
      url.includes("/git/trees/") ? new Response(JSON.stringify({ message: "Server Error" }), { status: 500 }) : gh.fetch(url, init);
    const s = await openStateBranch({ repo: REPO, token: TOKEN, fetch: failing, writable: true });
    const e = await s.read("a.json").catch((err: unknown) => err);
    expect(e).toBeInstanceOf(StateBranchError);
    expect((e as StateBranchError).code).toBe("unknown");
    expect(String((e as Error).message)).not.toContain(TOKEN);
  });

  it("lists the state files under a prefix, sorted by code point, from one read of the head tree", async () => {
    const { gh, state } = await setup({ files: {
      "README.md": "state\n",
      "rollout/b.example.com.json": file({ v: 1 }),
      "rollout/a.example.com.json": file({ v: 1 }),
      "rollout/Z.json": file({ v: 1 }),
      "rollout/nested/d.json": file({ v: 1 }),
      "rollout/notes.txt": "not state\n",
      "rollout-old/c.example.com.json": file({ v: 1 }),
      "credentials/a.example.com.json": file({ v: 1 }),
    } });
    expect(await state.list("rollout/")).toEqual(["rollout/Z.json", "rollout/a.example.com.json", "rollout/b.example.com.json", "rollout/nested/d.json"]);
    // The ref, its commit and the tree: no blob is read and nothing is written.
    expect(gh.calls.map((c) => `${c.method} ${c.path.replace(/[0-9a-f]{40}/, "<sha>")}`)).toEqual([
      `GET /git/ref/heads/${MONITORING_STATE_BRANCH}`, "GET /git/commits/<sha>", "GET /git/trees/<sha>",
    ]);
    expect(await state.list("")).toEqual([
      "credentials/a.example.com.json", "rollout-old/c.example.com.json", "rollout/Z.json", "rollout/a.example.com.json",
      "rollout/b.example.com.json", "rollout/nested/d.json",
    ]);
    expect(await state.list("worker/")).toEqual([]);
    expect(gh.writes()).toEqual([]);
  });

  it.each(["rollout", "/rollout/", "../", "rollout//", "rollout/../", ".hidden/", "README.md"])("refuses the unsafe listing prefix %s before any request", async (prefix) => {
    const { gh, state } = await setup();
    expect(await code(state.list(prefix))).toBe("malformed");
    expect(gh.calls).toEqual([]);
  });

  it("never lists part of a tree: a truncated or failed tree read throws unknown", async () => {
    const { gh } = await setup({ files: { "rollout/a.example.com.json": file({ v: 1 }) } });
    for (const answer of [{ status: 200, truncated: true }, { status: 500, truncated: false }]) {
      const fetch = async (url: string, init?: RequestInit) => {
        if (!url.includes("/git/trees/")) return gh.fetch(url, init);
        const real = (await (await gh.fetch(url, init)).json()) as Record<string, unknown>;
        return new Response(JSON.stringify({ ...real, truncated: answer.truncated }), { status: answer.status });
      };
      const s = await openStateBranch({ repo: REPO, token: TOKEN, fetch, writable: false });
      const e = await s.list("rollout/").catch((err: unknown) => err);
      expect(e).toBeInstanceOf(StateBranchError);
      expect((e as StateBranchError).code).toBe("unknown");
      expect(String((e as Error).message)).not.toContain(TOKEN);
    }
  });

  it("rejects a put whose value has a key ending in Token, Secret or Key at any depth", async () => {
    const { gh, state } = await setup();
    const secret = "do-not-store-me";
    for (const value of [
      { v: 1, apiToken: secret },
      { v: 1, a: { accessClientSecret: secret } },
      { v: 1, list: [{ deep: [{ sshKey: secret }] }] },
      { v: 1, Key: secret },
    ]) {
      const e = await state.transaction((tx) => tx.put("a.json", value)).catch((err: unknown) => err);
      expect(e).toBeInstanceOf(StateBranchError);
      expect((e as StateBranchError).code).toBe("malformed");
      expect((e as Error).message).not.toContain(secret);
    }
    expect(gh.writes()).toEqual([]);
    // Case-sensitive suffix on keys only: these are not refused.
    await state.transaction((tx) => tx.put("a.json", { v: 1, monkey: 1, token: 2, keys: 3, note: "apiToken" }));
    expect(gh.files()["a.json"]).toBe('{"keys":3,"monkey":1,"note":"apiToken","token":2,"v":1}\n');
  });
});

describe("rolloutStorage", () => {
  it("returns distinct objects per call and namespaces files per service", async () => {
    const { gh, state } = await setup();
    const a = rolloutStorage(state, "shop.example.com"), b = rolloutStorage(state, "jobs.example.com");
    expect(rolloutStorage(state, "shop.example.com")).not.toBe(a);
    await a.transaction((tx) => tx.put("rollout-v1", { v: 1, service: "shop.example.com" }));
    await b.transaction((tx) => tx.put("rollout-v1", { v: 1, service: "jobs.example.com" }));
    expect(gh.files()).toMatchObject({
      "rollout/shop.example.com.json": file({ v: 1, service: "shop.example.com" }),
      "rollout/jobs.example.com.json": file({ v: 1, service: "jobs.example.com" }),
    });
    expect(await a.transaction((tx) => tx.get("rollout-v1"))).toEqual({ v: 1, service: "shop.example.com" });
    expect(() => rolloutStorage(state, "../x")).toThrow(StateBranchError);
    expect(await code(a.transaction((tx) => tx.get("other-key")))).toBe("malformed");
  });

  it("carries a real rollout journal across sessions", async () => {
    const { gh, state } = await setup();
    const service = "shop.example.com", sibling = "jobs.example.com", approvedSha = "a".repeat(40);
    const roster = () => [{ service, storage: rolloutStorage(state, service), nodes: [service, sibling] }];
    const entry = {
      managed: true as const, service, credentialGeneration: 2,
      transition: { generation: 7, candidate: { version: "1.2.0", configHash: "1".repeat(64) }, startedAt: 100 },
    };
    const session = await openRolloutJournal(approvedSha, roster());
    const inventory: AgentApplyDeps["inventory"] = session.inventory;
    await inventory.save(service, entry);
    const written = JSON.parse(gh.files()[`rollout/${service}.json`]!) as { v: number; revision: number };
    expect(written).toMatchObject({ v: 1, service, revision: 1 });
    const reopened = await openRolloutJournal(approvedSha, roster());
    expect(reopened.observed.get(service)).toEqual(entry);
  });
});

describe("versionJournal", () => {
  const versionId = "0b9c6a52-7d1e-4f4b-9a63-3c1f2e5d8a10";
  const manifest: WorkerVersionManifest = {
    versionId, source: "a".repeat(40), moduleSha256: "b".repeat(64), config: '{"v":1}',
    verifiers: [{ service: "shop.example.com", generation: 3, node: "app1.example.com", sha256: "c".repeat(64) }],
  };

  it("records a manifest once and reads it back", async () => {
    const { gh, state } = await setup();
    const journal = versionJournal(state);
    expect(await journal.read(versionId)).toBeUndefined();
    await journal.record(manifest);
    expect(gh.files()[`worker/versions/${versionId}.json`]).toBe(file({ v: 1, manifest }));
    expect(await journal.read(versionId)).toEqual(manifest);
  });

  it("versionJournal.record refuses to replace a different manifest and accepts an identical one", async () => {
    const { gh, state } = await setup();
    const journal = versionJournal(state);
    await journal.record(manifest);
    const head = gh.ref;
    await journal.record(structuredClone(manifest));
    expect(gh.ref).toBe(head);
    expect(await code(journal.record({ ...manifest, moduleSha256: "d".repeat(64) }))).toBe("conflict");
    expect(gh.ref).toBe(head);
    expect(await journal.read(versionId)).toEqual(manifest);
  });

  it("refuses a file whose manifest belongs to another version, and an unsafe ID", async () => {
    const other = "1b9c6a52-7d1e-4f4b-9a63-3c1f2e5d8a10";
    const { state } = await setup({ files: { [`worker/versions/${other}.json`]: file({ v: 1, manifest }) } });
    const journal = versionJournal(state);
    expect(await code(journal.read(other))).toBe("malformed");
    expect(await code(journal.read("../x"))).toBe("malformed");
    expect(await code(journal.record({ ...manifest, versionId: "../x" }))).toBe("malformed");
  });
});

describe("createStateBranch", () => {
  it("starts the branch as an orphan commit holding only the README, then serves transactions", async () => {
    const gh = new FakeGitHub();
    expect(await createStateBranch({ repo: REPO, token: TOKEN, fetch: gh.fetch })).toBe("created");
    expect(gh.writes()).toEqual(["POST /git/blobs", "POST /git/trees", "POST /git/commits", "POST /git/refs"]);
    expect(gh.commits.get(gh.ref!)!.parents).toEqual([]);
    expect(gh.files()).toEqual({ "README.md": STATE_README });
    expect(STATE_README).toMatch(/written only by apply/);
    const state = await openStateBranch({ repo: REPO, token: TOKEN, fetch: gh.fetch, writable: true });
    await state.transaction((tx) => tx.put("worker/bootstrap.json", { v: 1, versionId: "x" }));
    expect(Object.keys(gh.files()).sort()).toEqual(["README.md", "worker/bootstrap.json"]);
  });

  it("writes nothing when the branch exists", async () => {
    const gh = new FakeGitHub();
    gh.commitFiles({ "a.json": file({ v: 1 }) });
    const head = gh.ref;
    expect(await createStateBranch({ repo: REPO, token: TOKEN, fetch: gh.fetch })).toBe("exists");
    expect(gh.writes()).toEqual([]);
    expect(gh.ref).toBe(head);
  });

  it("answers exists when another run creates the ref first, and settles a lost answer by reading the ref", async () => {
    let gh = new FakeGitHub();
    gh.refCreateFault = "exists";
    gh.fetch = ((inner) => async (url: string, init?: RequestInit) => {
      const response = await inner(url, init);
      // Another run's ref appears just as this one tries to create it.
      if (String(url).endsWith("/git/refs") && response.status === 422) gh.ref = gh.commitFiles({}, "other run");
      return response;
    })(gh.fetch);
    expect(await createStateBranch({ repo: REPO, token: TOKEN, fetch: gh.fetch })).toBe("exists");
    gh = new FakeGitHub();
    gh.refCreateFault = "throw-after-create";
    expect(await createStateBranch({ repo: REPO, token: TOKEN, fetch: gh.fetch })).toBe("created");
  });

  it("throws unknown, without GitHub's text or the token, when a write fails", async () => {
    const gh = new FakeGitHub();
    const fetch = async (url: string, init?: RequestInit) =>
      String(url).endsWith("/git/commits") ? new Response(JSON.stringify({ message: `nope ${TOKEN}` }), { status: 500 }) : gh.fetch(url, init);
    const e = await createStateBranch({ repo: REPO, token: TOKEN, fetch }).catch((err: unknown) => err);
    expect(e).toBeInstanceOf(StateBranchError);
    expect((e as StateBranchError).code).toBe("unknown");
    expect((e as Error).message).not.toContain(TOKEN);
    expect(gh.ref).toBeUndefined();
  });
});

describe("GitHub calls", () => {
  // One apply over twenty servers reads the state about two thousand times. At three counted requests a read that
  // used up the token's hourly limit part way through the run.
  it("reads an unchanged branch any number of times for the price of the first", async () => {
    const gh = new FakeGitHub();
    gh.commitFiles({ "rollout/a.json": '{"v":1,"n":1}\n', "rollout/b.json": '{"v":1,"n":2}\n' });
    const state = await openStateBranch({ repo: REPO, token: TOKEN, fetch: gh.fetch, writable: true });
    await state.read("rollout/a.json");
    await state.read("rollout/b.json");
    const before = gh.counted;
    expect(before).toBe(5); // The ref, commit and tree once, and each file once.
    for (let i = 0; i < 50; i++) {
      expect(await state.read("rollout/a.json")).toEqual({ v: 1, n: 1 });
      expect(await state.list("rollout/")).toEqual(["rollout/a.json", "rollout/b.json"]);
    }
    expect(gh.counted).toBe(before);
  });

  it("still sees another writer's change, and its own, on the very next read", async () => {
    const gh = new FakeGitHub();
    gh.commitFiles({ "a.json": '{"v":1,"n":1}\n' });
    const state = await openStateBranch({ repo: REPO, token: TOKEN, fetch: gh.fetch, writable: true });
    expect(await state.read("a.json")).toEqual({ v: 1, n: 1 });
    gh.commitFiles({ "a.json": '{"v":1,"n":2}\n' }, "another run");
    expect(await state.read("a.json")).toEqual({ v: 1, n: 2 });
    await state.transaction((tx) => tx.put("a.json", { v: 1, n: 3 }));
    expect(await state.read("a.json")).toEqual({ v: 1, n: 3 });
    expect(gh.files()["a.json"]).toBe('{"n":3,"v":1}\n');
    gh.ref = undefined;
    await expect(state.read("a.json")).rejects.toMatchObject({ code: "missing" });
  });
});
