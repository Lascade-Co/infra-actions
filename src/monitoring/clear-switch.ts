// A person-run clearance of a switch a node never made (infra monitoring-clear-switch). Never called by apply, check or
// drift. An earlier run was stopped during a node's install or upgrade, before the node switched: its journal entry keeps
// the unfinished switch (a transition), which holds the node and its service on every apply, and nothing apply does
// clears it. This clears it, for one named node, only on affirmative evidence read now: the node's own status over the
// installer's SSH transport (pinned host keys, through Access) shows it on the pair the journal has, or no agent at all
// for a first install, never the candidate; and a fresh Worker read shows that generation never activated. The journal
// write is one CAS of the session's revision (rollout-journal.ts clearSwitch). The Worker is never written: its prepared
// candidate stays for the next apply to reuse or replace.
import type { ApplyEnrollment } from "./apply-agents.js";
import type { RemoteStatus } from "./installer.js";
import type { AgentIdentity } from "./plan.js";
import type { SwitchClearance } from "./rollout-journal.js";
import { parseStatus, type PendingActivation } from "./worker-deploy.js";

/** Why a clearance was refused. Value-free: names no node, host or ID. Nothing was changed in each case. */
export const CLEAR_REFUSED = {
  noSwitch: "the node has no unfinished switch in Monitoring state: nothing to clear",
  unknown: "the node's entry is unknown after an unverified rollback: this operation does not clear it",
  cohort: "another member of the service also has an unfinished switch (a cohort stopped half switched): this operation does not clear it",
  local: "the node's own status could not be read over the installer's SSH transport",
  switched: "the node runs (or has installed) its candidate: it did switch, so the next apply resumes it from the agents' evidence",
  prior: "the node's own status does not show the release the journal has running and ready",
  absent: "the node's own status does not show the absence of any agent (a first install)",
  worker: "the Worker status could not be read",
  activated: "the Worker has activated the switch's generation (or a later one)",
  pending: "the service's pending activation still has its candidate prepared: a lost activation could still land",
  journal: "Monitoring state does not allow it (it no longer matches what was read)",
  changed: "Monitoring state changed since it was read, or the write failed: run it again once no apply is running",
} as const;

export type ClearOutcome = { outcome: "cleared"; service: string } | { outcome: "refused"; reason: string };

const same = (a: AgentIdentity | undefined, b: AgentIdentity | undefined) =>
  !!a && !!b && a.version === b.version && a.configHash === b.configHash;
/** The transport's proof that units and files are gone and only recordings remain (as apply-agents reads it). */
const retentionPending = (r: RemoteStatus) => "retention" in r && r.retention === "pending-manual" && !r.ok && !r.current && !r.previous;

export async function clearStuckSwitch(o: {
  node: string;
  session: {
    observed: ReadonlyMap<string, ApplyEnrollment>;
    journal: { pending(): Promise<readonly PendingActivation[]> };
    clearSwitch(input: SwitchClearance): Promise<"cleared" | "not-cleared" | "unknown">;
  };
  /** The node's own status over the installer's SSH transport. */
  local: (node: string) => Promise<RemoteStatus>;
  /** The service's Worker operator status, read afresh. */
  status: (service: string) => Promise<Record<string, unknown> | undefined>;
}): Promise<ClearOutcome> {
  const refuse = (reason: string): ClearOutcome => ({ outcome: "refused", reason });
  const entry = o.session.observed.get(o.node);
  const expected = entry?.transition;
  if (!entry || !expected) return refuse(CLEAR_REFUSED.noSwitch);
  if (entry.unknown) return refuse(CLEAR_REFUSED.unknown);
  const { service } = entry;
  if ([...o.session.observed].some(([n, e]) => n !== o.node && e.service === service && e.transition)) return refuse(CLEAR_REFUSED.cohort);

  // The node's own status: never the candidate; the journal's pair running and ready, or no agent for a first install.
  const r = await o.local(o.node).catch(() => undefined);
  if (!r) return refuse(CLEAR_REFUSED.local);
  if (same(r.current, expected.candidate) || same(r.previous, expected.candidate)) return refuse(CLEAR_REFUSED.switched);
  let local: SwitchClearance["local"];
  if (entry.deployed) {
    if (!r.ok || r.current?.active !== true || !same(r.current, entry.deployed)) return refuse(CLEAR_REFUSED.prior);
    local = { version: entry.deployed.version, configHash: entry.deployed.configHash };
  } else {
    if (r.current || r.previous || !(r.ok || (entry.retained === true && retentionPending(r)))) return refuse(CLEAR_REFUSED.absent);
    local = "absent";
  }

  // A fresh Worker read, never a journal claim: that generation never activated.
  const st = parseStatus(await o.status(service).catch(() => undefined));
  if (!st) return refuse(CLEAR_REFUSED.worker);
  if (st.generation !== null && st.generation >= expected.generation) return refuse(CLEAR_REFUSED.activated);
  const pending = (await o.session.journal.pending()).find((p) => p.service === service);
  if (pending && (st.candidate !== null || st.generation !== pending.previous || st.activeHash !== pending.previousHash)) {
    return refuse(CLEAR_REFUSED.pending);
  }
  const worker = { generation: st.generation, activeHash: st.activeHash,
    candidate: st.candidate ? { generation: st.candidate.generation, hash: st.candidate.hash } : null };
  const result = await o.session.clearSwitch({ node: o.node, expected, local, worker }).catch(() => "unknown" as const);
  if (result === "cleared") return { outcome: "cleared", service };
  return refuse(result === "not-cleared" ? CLEAR_REFUSED.journal : CLEAR_REFUSED.changed);
}
