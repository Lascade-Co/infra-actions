import { beforeEach, describe, expect, it, vi } from "vitest";
import { CLEAR_REFUSED } from "../../src/monitoring/clear-switch.js";
import { runClearSwitchCli } from "../../src/monitoring/clear-switch-cli.js";

const service = "shop.example.com";
const calls: { service: string; cloudflaredPath?: string; writable?: boolean }[] = [];
const observed = "node status: 1 on the candidate, 0 on the recorded release, 0 on another, 0 with no agent, 0 not read; Worker status not read";
let outcome: unknown = { outcome: "cleared", nodes: 1, observed, pending: "kept" };

vi.mock("../../src/core/loader.js", () => ({
  loadInfraDir: async () => ({ config: { account: { github: { infra_repo: "example-org/infra" } } }, diagnostics: [] }),
}));
vi.mock("../../src/monitoring/state-branch.js", () => ({
  openStateBranch: async (o: { writable: boolean }) => { calls.push({ service: "", writable: o.writable }); return {}; },
}));
vi.mock("../../src/monitoring/production.js", async (orig) => ({
  ...(await orig<typeof import("../../src/monitoring/production.js")>()),
  runServiceReset: async (o: { service: string; cloudflaredPath?: string }) => {
    calls.push({ service: o.service, ...(o.cloudflaredPath ? { cloudflaredPath: o.cloudflaredPath } : {}) });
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
  expect(text).not.toContain(service);
  expect(text).not.toContain("example-org");
  for (const v of Object.values(env)) expect(text).not.toContain(v);
  return { code, out, err };
}

describe("monitoring-clear-switch's output: one value-free line, the service never printed", () => {
  beforeEach(() => { calls.length = 0; outcome = { outcome: "cleared", nodes: 1, observed, pending: "kept" }; });

  it("prints one line for a reset, opens Monitoring state writable, and passes the service and cloudflared path through", async () => {
    const r = await run(["infra-dir", "--service", service, "--cloudflared", "/opt/example/cloudflared"]);
    expect(r).toEqual({ code: 0, out: [`monitoring-clear-switch: cleared 1 agent node(s) in one journal write; its pending activation KEPT (the Worker was not read): run it again once the Worker can be read (the Worker was not changed); before: ${observed}`], err: [] });
    expect(calls).toEqual([{ service: "", writable: true }, { service, cloudflaredPath: "/opt/example/cloudflared" }]);
  });

  it.each(Object.values(CLEAR_REFUSED))("prints one line for the refusal %j, exit 1", async (reason) => {
    outcome = { outcome: "refused", reason, observed };
    const r = await run(["infra-dir", "--service", service]);
    expect(r).toEqual({ code: 1, out: [`monitoring-clear-switch: refused: ${reason}; nothing changed; ${observed}`], err: [] });
  });

  it("prints a generic line when anything throws, never the error's text", async () => {
    outcome = new Error(`state for ${service} could not be read`);
    const r = await run(["infra-dir", "--service", service]);
    expect(r).toEqual({ code: 1, out: ["monitoring-clear-switch: refused: Monitoring state or an input could not be read; nothing changed"], err: [] });
  });
});
