// A person-run reset of one whole monitored service (infra monitoring-clear-switch --service <name>). Never called by
// apply, check or drift. An engineer is working on the service and accepts that its monitoring is off until the next
// apply reinstalls every agent node of it from scratch, with new credentials. The only gates are Monitoring state's
// own: the journal's CAS (a concurrent apply write is never lost), the service having agent entries, and no removal in
// progress. The nodes' own status over the installer's SSH transport and the Worker's status are read first and reported
// (as counts); a failed read never stops the reset. The Worker's read decides one thing only: what becomes of the
// service's pending activation (rollout-journal.ts resetService). The Worker is never written.
import type { ApplyEnrollment } from "./apply-agents.js";
import type { RemoteStatus } from "./installer.js";
import { retainedOnly } from "./plan.js";
import { parseStatus } from "./worker-deploy.js";

/** Why a reset was refused. Value-free: names no node, host or ID. Nothing was changed in each case. */
export const CLEAR_REFUSED = {
  empty: "Monitoring state has no agent node for that service: nothing to clear",
  removal: "a removal is in progress in that service: let apply finish it first",
  changed: "Monitoring state changed since it was read, or the write failed: run it again once no apply is running",
} as const;

export type ClearOutcome =
  | { outcome: "cleared"; nodes: number; observed: string; pending: "none" | "committed" | "cleared" | "kept" }
  | { outcome: "refused"; reason: string; observed: string };

type Pair = { version: string; configHash: string };
const same = (a: Pair | undefined, b: Pair | undefined) => !!a && !!b && a.version === b.version && a.configHash === b.configHash;

export async function resetMonitoredService(o: {
  service: string;
  session: {
    observed: ReadonlyMap<string, ApplyEnrollment>;
    resetService(service: string, worker?: { generation: number | null; activeHash: string | null }):
      Promise<{ result: "cleared"; pending: "none" | "committed" | "cleared" | "kept" } | { result: "removal" | "empty" | "unknown" }>;
  };
  /** The node's own status over the installer's SSH transport; absent when the transport is not set up. */
  local?: (node: string) => Promise<RemoteStatus>;
  /** The service's Worker operator status; absent when it cannot be read. */
  status?: (service: string) => Promise<unknown>;
}): Promise<ClearOutcome> {
  const nodes = [...o.session.observed].filter(([, e]) => e.service === o.service && !retainedOnly(e));
  // What each node runs, against the journal's record: for the report only, never a gate.
  const counts = { candidate: 0, recorded: 0, other: 0, absent: 0, unread: 0 };
  for (const [node, entry] of nodes) {
    const r = o.local ? await o.local(node).catch(() => undefined) : undefined;
    if (!r || (!r.ok && !r.current)) counts.unread++;
    else if (!r.current) counts.absent++;
    else if (same(r.current, entry.transition?.candidate)) counts.candidate++;
    else if (same(r.current, entry.deployed)) counts.recorded++;
    else counts.other++;
  }
  const st = o.status ? parseStatus(await o.status(o.service).catch(() => undefined)) : undefined;
  const worker = st
    ? `Worker: active generation ${st.generation ?? "none"}, ${st.candidate ? `generation ${st.candidate.generation} prepared` : "no candidate"}`
    : "Worker status not read";
  const observed = `node status: ${counts.candidate} on the candidate, ${counts.recorded} on the recorded release, ${counts.other} on another, ` +
    `${counts.absent} with no agent, ${counts.unread} not read; ${worker}`;
  const r = await o.session.resetService(o.service, st ? { generation: st.generation, activeHash: st.activeHash } : undefined)
    .catch(() => ({ result: "unknown" as const }));
  if (r.result === "cleared") return { outcome: "cleared", nodes: nodes.length, observed, pending: r.pending };
  return { outcome: "refused", reason: r.result === "unknown" ? CLEAR_REFUSED.changed : CLEAR_REFUSED[r.result], observed };
}
