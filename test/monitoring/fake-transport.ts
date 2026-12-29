// Synthetic, in-memory test data only: no callbacks, credentials, addresses, processes or I/O.
// The "transport" is a transcript of node replies and per-batch approval rechecks.
import { stringify } from "yaml";
import { buildDesired } from "../../src/core/desired.js";
import { loadInfraFiles } from "../../src/core/loader.js";
import type { InfraConfig } from "../../src/core/model.js";
import type { PlanOp, RunMode } from "../../src/core/plan.js";
import type { AgentSimulation, SimulatedNode } from "../../src/monitoring/installer.js";
import type { AgentAccess, AgentIdentity, AgentObserved, Enrollment } from "../../src/monitoring/plan.js";
import { previewMonitoring } from "../../src/monitoring/preview.js";
import v1 from "../fixtures/monitoring/v1.json" with { type: "json" };
import { exampleFiles } from "../helpers.js";

export const shop = "shop.example.com";
export const now = 1_800_000_000_000;
export const sha = "a".repeat(40);
/** The independently derived v1 golden: node shop, shadow, 1.2.3, both workloads, generation 0. */
export const expected: AgentIdentity = { version: "1.2.3", configHash: v1.hashCases[0]!.configHash };
export const old: AgentIdentity = { version: "1.2.2", configHash: "b".repeat(64) };
export const tokenId = "00000000-0000-4000-8000-000000000106";
const account = (await exampleFiles())["account.yaml"]!.replace("  service_tokens:", `  service_tokens:\n    infra-monitoring: ${tokenId}`);
const settings = v1.settings;

export const workerName = (i: number) => `worker-${i}.example.com`;

export function config(count = 1, { observe = false } = {}): InfraConfig {
  const files: Record<string, string> = {
    "account.yaml": `${observe ? account.replace("mode: apply", "mode: observe") : account}\nmonitoring: { agent: { version: 1.2.3 } }\n`,
    "agent-releases/1.2.3.yaml": stringify({ version: "1.2.3", sha256: { "linux-amd64": "c".repeat(64), "linux-arm64": "d".repeat(64) } }),
    "monitoring/web.yaml": stringify({ name: "web", ...settings }),
  };
  for (let i = 0; i < count; i++) {
    const name = i ? workerName(i) : shop;
    files[`droplets/${name}.yaml`] = stringify({
      name, repo: "https://github.com/example-org/app", env: "prod", owners: ["shop-team"], ssh: ["admins"], swarm: { cluster: "shop", role: i ? "worker" : "manager" },
      ...(i ? {} : { web: { access: { "/": ["everyone"] } } }),
      monitoring: { profile: "web", mode: "shadow", workloads: ["shop/web", "shop/tasks"], ...(i ? { service: shop } : {}) },
    });
  }
  const loaded = loadInfraFiles(files);
  if (!loaded.config || loaded.diagnostics.length) throw new Error(JSON.stringify(loaded.diagnostics));
  return loaded.config;
}

export function enrolled(pair: AgentIdentity = expected, service = shop): Enrollment {
  return {
    managed: true, service, credentialGeneration: 0, deployed: { ...pair },
    ready: { ...pair, bootId: "prior-boot", active: true },
    heartbeat: { ...pair, bootId: "prior-boot", authenticated: true, at: now - 1_000 },
  };
}

/** Installer access by grant source. */
export const access = {
  none: { derived: false, independent: false },
  derived: { derived: true, independent: false },
  independent: { derived: false, independent: true },
  both: { derived: true, independent: true },
  denied: { derived: true, independent: false, block: "denied" },
  revoked: { derived: false, independent: false, block: "revoked" },
} as const satisfies Record<string, AgentAccess>;

export const desiredOf = (head: InfraConfig) =>
  buildDesired(head, head.droplets.map(({ file }, id) => ({ id: id + 1, name: file.name, region: "nyc1", tags: [], status: "active" })));

/** previous: the agent each node runs now. remove: the head drops every opt-in. */
export function fixture(count = 1, previous?: AgentIdentity, { remove = false, observe = false } = {}) {
  const head = config(count, { observe }), base = config(count, { observe });
  if (!previous) for (const { file } of base.droplets) delete file.monitoring;
  if (remove) for (const { file } of head.droplets) delete file.monitoring;
  const desired = desiredOf(head);
  const observed = {
    at: now,
    review: previewMonitoring(base, head),
    inventory: new Map<string, Enrollment>(),
    access: new Map<string, AgentAccess>(),
  } satisfies AgentObserved;
  for (const { name } of desired.droplets) {
    observed.access.set(name, previous ? access.derived : access.none);
    if (previous) observed.inventory.set(name, enrolled(previous));
  }
  return { head, desired, observed };
}

/** Every planned node answers as a healthy candidate, and every batch sees the approved head. */
export function fakeTransport(ops: readonly PlanOp[], observed: AgentObserved, mode: RunMode = "apply") {
  const nodes = new Map<string, SimulatedNode>();
  for (const op of ops) {
    if (op.kind !== "agent-installation") continue;
    const target = op.after as unknown as AgentIdentity | null;
    const prior = observed.inventory?.get(op.key)?.deployed;
    nodes.set(op.key, {
      verified: true, readyAfterMs: 0, switchedAt: now, removed: true,
      ...(target ? {
        ready: { version: target.version, configHash: target.configHash, bootId: "candidate-boot", active: true },
        heartbeat: { version: target.version, configHash: target.configHash, bootId: "candidate-boot", authenticated: true, at: now + 1_000 },
      } : {}),
      ...(prior ? { recovery: { ...prior, bootId: "recovered-boot", active: true } } : {}),
    });
  }
  return {
    mode, approvedSha: sha, nodes,
    // access: a fresh read of installer access just before the batch (and before any revoke).
    batches: Array.from({ length: nodes.size }, () => ({ head: sha, frozen: new Set<string>(), access: new Map<string, AgentAccess>() })),
  } satisfies AgentSimulation;
}
