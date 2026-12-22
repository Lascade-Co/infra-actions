import { readdir, readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { ApplyEnrollment } from "../../src/monitoring/apply-agents.js";
import { main } from "../../src/cli.js";
import { APPLY_LIVE_STATUSES, applyWorkflowState, CLEAR_REFUSED, resetMonitoredService } from "../../src/monitoring/clear-switch.js";
import type { RemoteStatus } from "../../src/monitoring/installer.js";

const node = "worker-1.example.com", sibling = "worker-2.example.com", service = "shop.example.com", other = "blog.example.com";
const old = { version: "1.2.2", configHash: "b".repeat(64) };
const candidate = { version: "1.2.3", configHash: "c".repeat(64) };
const transition = { generation: 5, candidate, startedAt: 1_000 };
const entry = (o: Partial<ApplyEnrollment> = {}, s = service) => ({ managed: true, service: s, credentialGeneration: 1, deployed: old, ...o }) as ApplyEnrollment;
const worker = { installed: true, generation: 4, highWater: 5, activeHash: "d".repeat(64),
  candidate: { generation: 5, hash: "e".repeat(64), preparedAt: 500, heartbeats: {} } };

async function run(o: { entries?: Record<string, ApplyEnrollment>; local?: Record<string, RemoteStatus | "throws">; worker?: unknown;
  journal?: "cleared" | "empty" | "unknown"; noLocal?: boolean; noStatus?: boolean;
  apply?: "idle" | "running" | "unreadable" | "throws" | readonly ("idle" | "running" | "unreadable")[] } = {}) {
  const asked: unknown[] = [], reads: string[] = [], gates: number[] = [];
  const out = await resetMonitoredService({
    service,
    applyState: async () => {
      gates.push(reads.length);
      if (o.apply === "throws") throw new Error("network");
      return Array.isArray(o.apply) ? o.apply[gates.length - 1] ?? "idle" : (o.apply as "idle" | "running" | "unreadable" | undefined) ?? "idle";
    },
    session: {
      observed: new Map(Object.entries(o.entries ?? { [node]: entry({ transition }), [sibling]: entry(), [other]: entry({}, other) })),
      resetService: async (s, w) => {
        asked.push([s, w]);
        const result = o.journal ?? "cleared";
        return result === "cleared" ? { result, pending: "none" as const } : { result };
      },
    },
    ...(o.noLocal ? {} : { local: async (n: string) => {
      reads.push(n);
      const r = o.local?.[n];
      if (r === "throws") throw new Error("unreachable");
      return r ?? { ok: true, current: { ...old, bootId: "b", active: true } };
    } }),
    ...(o.noStatus ? {} : { status: async () => ("worker" in o ? o.worker : worker) }),
  });
  return { out, asked, reads, gates };
}

describe("the apply workflow gate: the reset refuses, changing nothing, unless no apply run is unfinished", () => {
  const repo = "example-org/example-actions";
  function github(answer: (status: string) => Response | "throws") {
    const urls: string[] = [];
    const fetch = async (url: string, init?: RequestInit) => {
      urls.push(url);
      expect((init?.headers as Record<string, string>).authorization).toBe("Bearer synthetic-token-value");
      const status = new URL(url).searchParams.get("status")!;
      const a = answer(status);
      if (a === "throws") throw new Error("network");
      return a;
    };
    return { urls, state: () => applyWorkflowState({ repo, token: "synthetic-token-value", fetch }) };
  }
  const count = (n: unknown) => new Response(JSON.stringify({ total_count: n, workflow_runs: [] }), { status: 200 });

  it("reads every unfinished status of the actions repository's apply.yml and proceeds when all are empty", async () => {
    const g = github(() => count(0));
    expect(await g.state()).toBe("idle");
    expect(g.urls).toEqual(APPLY_LIVE_STATUSES.map((s) => `https://api.github.com/repos/${repo}/actions/workflows/apply.yml/runs?status=${s}&per_page=1`));
    expect(APPLY_LIVE_STATUSES).toEqual(expect.arrayContaining(["in_progress", "queued", "waiting", "requested"]));
  });

  it.each(APPLY_LIVE_STATUSES)("is running when a run is %s", async (live) => {
    expect(await github((s) => count(s === live ? 1 : 0)).state()).toBe("running");
  });

  it.each<[string, () => Response | "throws"]>([
    ["a non-200 answer", () => new Response("{}", { status: 404 })],
    ["a rate limit", () => new Response("{}", { status: 403 })],
    ["a body that is not JSON", () => new Response("<html>", { status: 200 })],
    ["no count", () => new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 })],
    ["a negative count", () => count(-1)],
    ["a fractional count", () => count(0.5)],
    ["a network failure", () => "throws"],
  ])("fails closed on %s", async (_name, answer) => {
    expect(await github(answer).state()).toBe("unreadable");
  });

  it("fails closed for a malformed repository, reading nothing", async () => {
    let read = false;
    expect(await applyWorkflowState({ repo: "../x", token: "t", fetch: async () => { read = true; return count(0); } })).toBe("unreadable");
    expect(read).toBe(false);
  });

  it.each([
    ["running", CLEAR_REFUSED.applyRunning],
    ["unreadable", CLEAR_REFUSED.applyUnreadable],
    ["throws", CLEAR_REFUSED.applyUnreadable],
  ] as const)("refuses the reset when the gate is %s, never writing the journal", async (apply, reason) => {
    const { out, asked, reads } = await run({ apply });
    expect(out).toMatchObject({ outcome: "refused", reason, observed: "nothing read" });
    expect(asked).toEqual([]);
    expect(reads).toEqual([]);
  });

  it("checks the gate before any read and again just before the write", async () => {
    const idle = await run();
    expect(idle.gates).toEqual([0, 2]); // Before the node reads, then after both of them.
    expect(idle.out).toMatchObject({ outcome: "cleared" });
    const late = await run({ apply: ["idle", "running"] });
    expect(late.out).toMatchObject({ outcome: "refused", reason: CLEAR_REFUSED.applyRunning });
    expect(late.reads).toHaveLength(2);
    expect(late.asked).toEqual([]);
  });
});

describe("resetMonitoredService: a person-run reset of one whole service; the reads are reported, never a gate", () => {
  it("resets the named service only, after reading each of its nodes and its Worker for the report", async () => {
    const { out, asked, reads } = await run({ local: { [node]: { ok: true, current: { ...candidate, bootId: "b", active: true } } } });
    expect(out).toEqual({ outcome: "cleared", nodes: 2, pending: "none", observed:
      "node status: 1 on the candidate, 1 on the recorded release, 0 on another, 0 with no agent, 0 not read; Worker: active generation 4, generation 5 prepared" });
    // The Worker's active slot goes to the journal, which decides only what becomes of a pending activation.
    expect(asked).toEqual([[service, { generation: 4, activeHash: "d".repeat(64) }]]);
    expect(reads).toEqual([node, sibling]);
  });

  it.each([
    ["the nodes cannot be read", { local: { [node]: "throws" as const, [sibling]: { ok: false, code: "failed" } as RemoteStatus } }, "2 not read"],
    ["the SSH transport is not set up", { noLocal: true }, "2 not read"],
    ["the Worker cannot be read", { worker: undefined }, "Worker status not read"],
    ["the Worker read token is not given", { noStatus: true }, "Worker status not read"],
    ["a node is on another release and one has no agent", { local: { [node]: { ok: true, current: { ...old, configHash: "0".repeat(64), bootId: "b", active: true } },
      [sibling]: { ok: true } } }, "1 on another, 1 with no agent"],
  ] as const)("still resets when %s, and says so", async (_name, o, said) => {
    const { out, asked } = await run(o as never);
    expect(out).toMatchObject({ outcome: "cleared", nodes: 2, observed: expect.stringContaining(said) });
    expect(asked).toHaveLength(1);
    if (said === "Worker status not read") expect(asked[0]).toEqual([service, undefined]);
  });

  it.each([
    ["the service has no agent entry", "empty", CLEAR_REFUSED.empty],
    ["Monitoring state changed since it was read (CAS), or the write failed", "unknown", CLEAR_REFUSED.changed],
  ] as const)("refuses when %s", async (_name, journal, reason) => {
    const { out } = await run({ journal });
    expect(out).toMatchObject({ outcome: "refused", reason });
  });
});

describe("infra monitoring-clear-switch: only a person's explicit request runs it", () => {
  const io = () => {
    const out: string[] = [], err: string[] = [];
    return { out, err, io: { stdout: (l: string) => out.push(l), stderr: (l: string) => err.push(l), env: {} as Record<string, string | undefined>,
      fetch: async () => { throw new Error("no network in this test"); } } };
  };

  it.each([
    ["no service named", ["infra-dir"]],
    ["no infra checkout", ["--service", service]],
    ["an unknown option", ["infra-dir", "--service", service, "--all"]], ["the old per-node option", ["infra-dir", "--node", node]],
    ["a service option with no value", ["infra-dir", "--service"]],
  ])("refuses to run with %s: usage, exit 2, nothing read", async (_name, argv) => {
    const x = io();
    expect(await main(["monitoring-clear-switch", ...argv], x.io)).toBe(2);
    expect(x.err.join("\n")).toContain("usage: infra monitoring-clear-switch <infra-dir> --service <name>");
    expect(x.out).toEqual([]);
  });

  it("names a missing or malformed actions repository by its variable name only, before reading anything", async () => {
    for (const repo of [undefined, "", "not a repo", "owner/../name", "https://example.com/owner/name"]) {
      const x = io();
      x.io.env = { INFRA_GH_TOKEN: "synthetic-token-value", ...(repo === undefined ? {} : { INFRA_ACTIONS_REPO: repo }) };
      expect(await main(["monitoring-clear-switch", "/nonexistent-infra-dir", "--service", service], x.io)).toBe(2);
      const text = [...x.out, ...x.err].join("\n");
      expect(text).toContain("INFRA_ACTIONS_REPO");
      expect(text).not.toContain("synthetic-token-value");
      expect(text).not.toContain(service);
    }
  });

  it("names a missing GitHub token by its variable name only, before reading anything, and never echoes the service", async () => {
    const x = io();
    x.io.env = { MONITORING_SSH_KEY: "synthetic-secret-value" };
    expect(await main(["monitoring-clear-switch", "/nonexistent-infra-dir", "--service", service], x.io)).toBe(2);
    const text = [...x.out, ...x.err].join("\n");
    expect(text).toContain("INFRA_GH_TOKEN");
    expect(text).not.toContain("synthetic-secret-value");
    expect(text).not.toContain(service);
  });

  it("is reached only from its own subcommand: apply, check and drift never call it, and no workflow runs it", async () => {
    const src = (path: string) => readFile(new URL(`../../${path}`, import.meta.url), "utf8");
    const files = (await readdir(new URL("../../src/", import.meta.url), { recursive: true })).filter((f) => f.endsWith(".ts"));
    const callers = async (name: RegExp) => {
      const out: string[] = [];
      for (const f of files) if (name.test(await src(`src/${f}`))) out.push(f.replaceAll("\\", "/"));
      return out.sort();
    };
    expect(await callers(/runClearSwitchCli\(/)).toEqual(["cli.ts", "monitoring/clear-switch-cli.ts"]);
    expect(await callers(/runServiceReset\(/)).toEqual(["monitoring/clear-switch-cli.ts", "monitoring/production.ts"]);
    expect(await callers(/resetMonitoredService\(/)).toEqual(["monitoring/clear-switch.ts", "monitoring/production.ts"]);
    expect(await callers(/\.resetService\(/)).toEqual(["monitoring/clear-switch.ts"]);
    for (const wf of await readdir(new URL("../../.github/workflows/", import.meta.url))) {
      expect(await src(`.github/workflows/${wf}`)).not.toContain("monitoring-clear-switch");
    }
  });
});
