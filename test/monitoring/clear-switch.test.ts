import { describe, expect, it } from "vitest";
import type { ApplyEnrollment } from "../../src/monitoring/apply-agents.js";
import { clearStuckSwitch, CLEAR_REFUSED } from "../../src/monitoring/clear-switch.js";
import type { RemoteStatus } from "../../src/monitoring/installer.js";
import type { SwitchClearance } from "../../src/monitoring/rollout-journal.js";
import type { PendingActivation } from "../../src/monitoring/worker-deploy.js";

const node = "worker-1.example.com", sibling = "worker-2.example.com", service = "shop.example.com";
const old = { version: "1.2.2", configHash: "b".repeat(64) };
const candidate = { version: "1.2.3", configHash: "c".repeat(64) };
const transition = { generation: 5, candidate, startedAt: 1_000 };
const upgrade = (): ApplyEnrollment => ({ managed: true, service, credentialGeneration: 1, deployed: old,
  ready: { ...old, bootId: "boot-1", active: true }, heartbeat: { ...old, bootId: "boot-1", at: 900, authenticated: true }, transition } as ApplyEnrollment);
const firstInstall = (): ApplyEnrollment => ({ managed: true, service, credentialGeneration: 1, transition } as ApplyEnrollment);
const worker = (over: Record<string, unknown> = {}) => ({ installed: true, generation: 4, highWater: 5, activeHash: "d".repeat(64),
  candidate: { generation: 5, hash: "e".repeat(64), preparedAt: 500, heartbeats: {} }, ...over });

async function run(o: { entries?: Record<string, ApplyEnrollment>; local?: RemoteStatus | "throws"; worker?: unknown; journal?: string;
  pending?: PendingActivation[] } = {}) {
  const asked: SwitchClearance[] = [];
  const reads: string[] = [];
  const out = await clearStuckSwitch({
    node,
    session: {
      observed: new Map(Object.entries(o.entries ?? { [node]: upgrade() })),
      journal: { pending: async () => o.pending ?? [] },
      clearSwitch: async (input) => { asked.push(input); return (o.journal ?? "cleared") as "cleared"; },
    },
    local: async (n) => {
      reads.push(`ssh status ${n}`);
      if (o.local === "throws") throw new Error("unreachable");
      return o.local ?? { ok: true, current: { ...old, bootId: "boot-2", active: true } };
    },
    status: async (s) => { reads.push(`worker status ${s}`); return ("worker" in o ? o.worker : worker()) as Record<string, unknown> | undefined; },
  });
  return { out, asked, reads };
}

describe("clearStuckSwitch: a person-run clearance, on the node's own status and a fresh Worker read", () => {
  it("clears an upgrade whose node runs its journaled pair, on the exact switch and the fresh Worker read", async () => {
    const { out, asked, reads } = await run();
    expect(out).toEqual({ outcome: "cleared", service });
    expect(reads).toEqual([`ssh status ${node}`, `worker status ${service}`]);
    expect(asked).toEqual([{ node, expected: transition, local: old,
      worker: { generation: 4, activeHash: "d".repeat(64), candidate: { generation: 5, hash: "e".repeat(64) } } }]);
  });

  it("clears a first install whose node has no agent at all", async () => {
    const { out, asked } = await run({ entries: { [node]: firstInstall() }, local: { ok: true } });
    expect(out).toEqual({ outcome: "cleared", service });
    expect(asked[0]!.local).toBe("absent");
  });

  it("clears a first install over kept recordings (an earlier removal retained them)", async () => {
    const { out } = await run({ entries: { [node]: { ...firstInstall(), retained: true } as ApplyEnrollment },
      local: { ok: false, code: "failed", retention: "pending-manual" } as RemoteStatus });
    expect(out).toEqual({ outcome: "cleared", service });
  });

  it.each([
    ["the node has no unfinished switch", { entries: { [node]: { ...upgrade(), transition: undefined } as ApplyEnrollment } }, CLEAR_REFUSED.noSwitch],
    ["the node is not in Monitoring state", { entries: {} }, CLEAR_REFUSED.noSwitch],
    ["the entry is unknown after an unverified rollback", { entries: { [node]: { ...upgrade(), unknown: true } as ApplyEnrollment } }, CLEAR_REFUSED.unknown],
    ["another member's switch would remain (a half-switched cohort)",
      { entries: { [node]: upgrade(), [sibling]: { ...upgrade(), transition } as ApplyEnrollment } }, CLEAR_REFUSED.cohort],
    ["the node's status cannot be read", { local: "throws" as const }, CLEAR_REFUSED.local],
    ["the node runs its candidate", { local: { ok: true, current: { ...candidate, bootId: "boot-2", active: true } } }, CLEAR_REFUSED.switched],
    ["the node's candidate is installed but not ready", { local: { ok: false, code: "not-ready", current: { ...candidate, bootId: "b", active: false } } as RemoteStatus },
      CLEAR_REFUSED.switched],
    ["an upgrade's node runs another pair", { local: { ok: true, current: { ...old, configHash: "0".repeat(64), bootId: "b", active: true } } }, CLEAR_REFUSED.prior],
    ["an upgrade's node is not ready", { local: { ok: false, code: "not-ready", current: { ...old, bootId: "b", active: false } } as RemoteStatus }, CLEAR_REFUSED.prior],
    ["an upgrade's node has no agent", { local: { ok: true } }, CLEAR_REFUSED.prior],
    ["a first install's node has an agent", { entries: { [node]: firstInstall() }, local: { ok: true, current: { ...old, bootId: "b", active: true } } },
      CLEAR_REFUSED.absent],
    ["a first install's node keeps a pair for rollback", { entries: { [node]: firstInstall() }, local: { ok: true, previous: old } }, CLEAR_REFUSED.absent],
    ["the Worker status cannot be read", { worker: undefined }, CLEAR_REFUSED.worker],
    ["the Worker activated the switch's generation", { worker: worker({ generation: 5, candidate: null }) }, CLEAR_REFUSED.activated],
    ["a pending row's candidate is still prepared", { pending: [{ service, generation: 5, hash: "e".repeat(64), previous: 4, previousHash: "d".repeat(64),
      approvedSha: "a".repeat(40) }] }, CLEAR_REFUSED.pending],
    ["Monitoring state refuses the write", { journal: "not-cleared" }, CLEAR_REFUSED.journal],
    ["Monitoring state changed since it was read (CAS), or the write failed", { journal: "unknown" }, CLEAR_REFUSED.changed],
  ] as const)("refuses, changing nothing, when %s", async (_name, o, reason) => {
    const { out, asked } = await run(o as never);
    expect(out).toEqual({ outcome: "refused", reason });
    if (reason !== CLEAR_REFUSED.journal && reason !== CLEAR_REFUSED.changed) expect(asked).toEqual([]);
  });

  it("reads nothing over SSH or from the Worker before the journal shows a switch to clear", async () => {
    const { reads } = await run({ entries: {} });
    expect(reads).toEqual([]);
  });
});
