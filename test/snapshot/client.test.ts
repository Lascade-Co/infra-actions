import { describe, expect, it } from "vitest";
import { ApiClient, type Query } from "../../src/core/http.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import type { RunContext } from "../../src/core/plan.js";
import { Secrets } from "../../src/core/secrets.js";
import { SnapshotNotAllowedError, SnapshotOnlyClient, snapshotClient } from "../../src/snapshot/write.js";
import { exampleFiles } from "../helpers.js";

const REPO = "example-org/infra";
const BRANCH = "snapshot";
const SSH_BRANCH = "ssh-config";
const FILE = `/repos/${REPO}/contents/snapshot.json`;
const CONTENT = Buffer.from("{}\n", "utf8").toString("base64");

function spy() {
  const calls: Array<{ method: string; url: string }> = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ method: init?.method ?? "GET", url });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch, calls };
}

function client() {
  const s = spy();
  // The inner client is read-only: the snapshot client must be what permits the PUT.
  const inner = new ApiClient({ baseUrl: "https://api.github.com", headers: {}, fetch: s.fetch, allowWrites: false, name: "github" });
  return { c: new SnapshotOnlyClient(inner, { repo: REPO, branch: BRANCH, sshConfigBranch: SSH_BRANCH }), calls: s.calls };
}

type Req = { method: string; path: string; opts: { query?: Query; body?: unknown; read?: boolean } };

const put = (body: unknown, extra: { query?: Query } = {}): Req => ({ method: "PUT", path: FILE, opts: { body, ...extra } });
const goodBody = { message: "Update the droplet snapshot", content: CONTENT, branch: BRANCH };

describe("SnapshotOnlyClient", () => {
  it("allows GET of snapshot.json with ref=branch and PUT with the branch in the body", async () => {
    const { c, calls } = client();
    await c.request("GET", FILE, { query: { ref: BRANCH } });
    await c.request("PUT", FILE, { body: { ...goodBody, sha: "abc123" } });
    expect(calls.map((x) => x.method)).toEqual(["GET", "PUT"]);
    expect(calls[0]!.url).toBe(`https://api.github.com${FILE}?ref=snapshot`);
  });

  const refused: Array<[string, Req]> = [
    ["POST on the file", { method: "POST", path: FILE, opts: { body: goodBody } }],
    ["PATCH on the file", { method: "PATCH", path: FILE, opts: { body: goodBody } }],
    ["DELETE on the file", { method: "DELETE", path: FILE, opts: { body: { message: "x", sha: "abc", branch: BRANCH } } }],
    ["GET of README.md", { method: "GET", path: `/repos/${REPO}/contents/README.md`, opts: { query: { ref: BRANCH } } }],
    ["GET with ref=main", { method: "GET", path: FILE, opts: { query: { ref: "main" } } }],
    ["GET with no query", { method: "GET", path: FILE, opts: {} }],
    ["GET with an extra query key", { method: "GET", path: FILE, opts: { query: { ref: BRANCH, per_page: 1 } } }],
    ["GET with the query in the path", { method: "GET", path: `${FILE}?ref=main`, opts: { query: { ref: BRANCH } } }],
    ["PUT to branch main", put({ ...goodBody, branch: "main" })],
    ["PUT with an extra body key committer", put({ ...goodBody, committer: { name: "x", email: "x@example.com" } })],
    ["PUT with a query", put(goodBody, { query: { ref: BRANCH } })],
    ["PUT without a message", put({ content: CONTENT, branch: BRANCH })],
    ["PUT without a branch", put({ message: "x", content: CONTENT })],
    ["PUT with content that isn't base64", put({ ...goodBody, content: "not base64!" })],
    ["PUT with no body", put(undefined)],
    ["GET of another repo's snapshot.json", { method: "GET", path: "/repos/other-org/infra/contents/snapshot.json", opts: { query: { ref: BRANCH } } }],
    ["POST git/refs", { method: "POST", path: `/repos/${REPO}/git/refs`, opts: { body: { ref: "refs/heads/x", sha: "abc" } } }],
  ];

  it.each(refused)("refuses every other request before fetching: %s", async (_name, r) => {
    const { c, calls } = client();
    await expect(c.request(r.method, r.path, r.opts)).rejects.toBeInstanceOf(SnapshotNotAllowedError);
    expect(calls).toHaveLength(0);
  });

  const refusedBranches: Array<[string, string]> = [
    ["main", "ssh-config"],
    ["master", "ssh-config"],
    ["refs/heads/main", "ssh-config"],
    ["heads/main", "ssh-config"],
    ["Main", "ssh-config"],
    ["MASTER", "ssh-config"],
    ["ssh-config", "ssh-config"],
    ["refs/heads/ssh-config", "ssh-config"],
    ["SSH-CONFIG", "ssh-config"],
    ["team-ssh", "Team-SSH"],
    ["refs/heads/snapshot", "ssh-config"],
    ["Heads/snapshot", "ssh-config"],
    ["", "ssh-config"],
  ];

  it.each(refusedBranches)("refuses %j as the branch (ssh config branch %j)", (branch, sshConfigBranch) => {
    const inner = new ApiClient({ baseUrl: "https://api.github.com", headers: {}, fetch: spy().fetch, allowWrites: false, name: "github" });
    expect(() => new SnapshotOnlyClient(inner, { repo: REPO, branch, sshConfigBranch })).toThrow(/snapshot branch/);
  });

  it("snapshotClient passes the ssh config branch through: SSH-CONFIG is refused", async () => {
    const config = loadInfraFiles(await exampleFiles()).config!;
    const ctx = {
      account: { ...config.account, github: { ...config.account.github, snapshot_branch: "SSH-CONFIG" } },
      secrets: new Secrets({ INFRA_GH_TOKEN: "gh-secret-value-0003" }),
      fetch: spy().fetch,
    } as unknown as RunContext;
    expect(() => snapshotClient(ctx)).toThrow(/snapshot branch/);
  });

  it("writes even when the run is read-only", async () => {
    const s = spy();
    const config = loadInfraFiles(await exampleFiles()).config!;
    const ctx: RunContext = {
      mode: "drift",
      account: config.account,
      secrets: new Secrets({ INFRA_GH_TOKEN: "gh-secret-value-0003" }),
      fetch: s.fetch,
      allowWrites: false,
      now: () => new Date("2026-12-01T00:00:00Z"),
      sleep: async () => {},
    };
    const c = snapshotClient(ctx);
    await c.request("PUT", `/repos/${config.account.github.infra_repo}/contents/snapshot.json`, {
      body: { ...goodBody, branch: config.account.github.snapshot_branch },
    });
    expect(s.calls.map((x) => x.method)).toEqual(["PUT"]);
  });
});
