import { beforeEach, describe, expect, it, vi } from "vitest";
import { CLEAR_REFUSED } from "../../src/monitoring/clear-switch.js";
import { runClearSwitchCli } from "../../src/monitoring/clear-switch-cli.js";

const node = "worker-1.example.com";
const calls: { node: string; cloudflaredPath?: string; writable?: boolean }[] = [];
let outcome: unknown = { outcome: "cleared", service: node };

vi.mock("../../src/core/loader.js", () => ({
  loadInfraDir: async () => ({ config: { account: { github: { infra_repo: "example-org/infra" } } }, diagnostics: [] }),
}));
vi.mock("../../src/monitoring/state-branch.js", () => ({
  openStateBranch: async (o: { writable: boolean }) => { calls.push({ node: "", writable: o.writable }); return {}; },
}));
vi.mock("../../src/monitoring/production.js", async (orig) => ({
  ...(await orig<typeof import("../../src/monitoring/production.js")>()),
  runSwitchClearance: async (o: { node: string; cloudflaredPath?: string }) => {
    calls.push({ node: o.node, ...(o.cloudflaredPath ? { cloudflaredPath: o.cloudflaredPath } : {}) });
    if (outcome instanceof Error) throw outcome;
    return outcome;
  },
}));

const env = Object.fromEntries(["INFRA_GH_TOKEN", "MONITORING_SSH_KEY", "MONITORING_KNOWN_HOSTS", "MONITORING_ACCESS_ID",
  "MONITORING_ACCESS_SECRET", "MONITORING_OPERATOR_READ_TOKEN"].map((n) => [n, `synthetic-${n.toLowerCase()}-value`]));

async function run(argv: string[]) {
  const out: string[] = [], err: string[] = [];
  const code = await runClearSwitchCli(argv, { stdout: (l) => out.push(l), stderr: (l) => err.push(l), env, fetch: async () => new Response() });
  const text = [...out, ...err].join("\n");
  expect(text).not.toContain(node);
  expect(text).not.toContain("example-org");
  for (const v of Object.values(env)) expect(text).not.toContain(v);
  return { code, out, err };
}

describe("monitoring-clear-switch's output: one value-free line, the node never printed", () => {
  beforeEach(() => { calls.length = 0; outcome = { outcome: "cleared", service: node }; });

  it("prints one line for a clearance, opens Monitoring state writable, and passes the node and cloudflared path through", async () => {
    const r = await run(["infra-dir", "--node", node, "--cloudflared", "/opt/example/cloudflared"]);
    expect(r).toEqual({ code: 0, out: ["monitoring-clear-switch: cleared (one journal write; the Worker was read, not changed)"], err: [] });
    expect(calls).toEqual([{ node: "", writable: true }, { node, cloudflaredPath: "/opt/example/cloudflared" }]);
  });

  it.each(Object.values(CLEAR_REFUSED))("prints one line for the refusal %j, exit 1", async (reason) => {
    outcome = { outcome: "refused", reason };
    const r = await run(["infra-dir", "--node", node]);
    expect(r).toEqual({ code: 1, out: [`monitoring-clear-switch: refused: ${reason}; nothing changed`], err: [] });
  });

  it("prints a generic line when anything throws, never the error's text", async () => {
    outcome = new Error(`state for ${node} could not be read`);
    const r = await run(["infra-dir", "--node", node]);
    expect(r).toEqual({ code: 1, out: ["monitoring-clear-switch: refused: Monitoring state or an input could not be read; nothing changed"], err: [] });
  });
});
