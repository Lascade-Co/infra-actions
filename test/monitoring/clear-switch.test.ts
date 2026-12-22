import { readdir, readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { ApplyEnrollment } from "../../src/monitoring/apply-agents.js";
import { main } from "../../src/cli.js";
import { CLEAR_REFUSED, resetMonitoredService } from "../../src/monitoring/clear-switch.js";
import type { RemoteStatus } from "../../src/monitoring/installer.js";

const node = "worker-1.example.com", sibling = "worker-2.example.com", service = "shop.example.com", other = "blog.example.com";
const old = { version: "1.2.2", configHash: "b".repeat(64) };
const candidate = { version: "1.2.3", configHash: "c".repeat(64) };
const transition = { generation: 5, candidate, startedAt: 1_000 };
const entry = (o: Partial<ApplyEnrollment> = {}, s = service) => ({ managed: true, service: s, credentialGeneration: 1, deployed: old, ...o }) as ApplyEnrollment;
const worker = { installed: true, generation: 4, highWater: 5, activeHash: "d".repeat(64),
  candidate: { generation: 5, hash: "e".repeat(64), preparedAt: 500, heartbeats: {} } };

async function run(o: { entries?: Record<string, ApplyEnrollment>; local?: Record<string, RemoteStatus | "throws">; worker?: unknown;
  journal?: "cleared" | "removal" | "empty" | "unknown"; noLocal?: boolean; noStatus?: boolean } = {}) {
  const asked: unknown[] = [], reads: string[] = [];
  const out = await resetMonitoredService({
    service,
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
  return { out, asked, reads };
}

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
    ["a removal is in progress", "removal", CLEAR_REFUSED.removal],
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
