// A person-run reset of one whole monitored service (infra monitoring-clear-switch --service <name>). Never called by
// apply, check or drift. An engineer is working on the service and accepts that its monitoring is off until the next
// apply reinstalls every agent node of it from scratch, with new credentials. The only gates are: no unfinished run of the
// apply workflow (read before the reads below and again before the write; unreadable refuses), the journal's CAS (a
// concurrent apply write is never lost) and the service having agent entries. A recorded removal is carried through for
// the next apply to run. The nodes' own status over the installer's SSH transport and the Worker's status are only
// reported (as counts); a failed read of them never stops the reset. The Worker's read decides one thing: what becomes
// of the service's pending activation (rollout-journal.ts resetService). The Worker is never written.
import type { FetchFn } from "../core/http.js";
import type { ApplyEnrollment } from "./apply-agents.js";
import type { RemoteStatus } from "./installer.js";
import { retainedOnly } from "./plan.js";
import { parseStatus } from "./worker-deploy.js";

/** Why a reset was refused. Value-free: names no node, host or ID. Nothing was changed in each case. */
export const CLEAR_REFUSED = {
  empty: "Monitoring state has no agent node for that service: nothing to clear",
  changed: "Monitoring state changed since it was read, or the write failed: run it again once no apply is running",
  applyRunning: "a run of the apply workflow is in progress or queued: run it again once none is",
  applyUnreadable: "whether the apply workflow is running could not be read (the actions repository, the GitHub token or the network): run it again once it can be read",
} as const;

/** The workflow that runs apply, in the actions repository (its concurrency group is infra-apply). */
export const APPLY_WORKFLOW = "apply.yml";
/** Every run status GitHub reports before a run finishes: any of them means an apply may still write. */
export const APPLY_LIVE_STATUSES = ["in_progress", "queued", "waiting", "requested", "pending"] as const;
const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
export const validActionsRepo = (repo: string | undefined): repo is string => !!repo && REPO.test(repo) && !repo.includes("..");

/**
 * Whether any run of the actions repository's apply workflow has not finished, read through the GitHub API with the
 * operator's token: one read per live status. "unreadable" (fail closed) for any failed or malformed answer.
 */
export async function applyWorkflowState(o: { repo: string; token: string; fetch: FetchFn }): Promise<"idle" | "running" | "unreadable"> {
  if (!validActionsRepo(o.repo)) return "unreadable";
  try {
    for (const status of APPLY_LIVE_STATUSES) {
      const res = await o.fetch(`https://api.github.com/repos/${o.repo}/actions/workflows/${APPLY_WORKFLOW}/runs?status=${status}&per_page=1`, {
        headers: { authorization: `Bearer ${o.token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
        redirect: "error", signal: AbortSignal.timeout(10_000) });
      if (res.status !== 200) return "unreadable";
      const body: unknown = await res.json();
      const count = typeof body === "object" && body !== null ? (body as { total_count?: unknown }).total_count : undefined;
      if (typeof count !== "number" || !Number.isInteger(count) || count < 0) return "unreadable";
      if (count > 0) return "running";
    }
    return "idle";
  } catch {
    return "unreadable";
  }
}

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
      Promise<{ result: "cleared"; pending: "none" | "committed" | "cleared" | "kept" } | { result: "empty" | "unknown" }>;
  };
  /** The node's own status over the installer's SSH transport; absent when the transport is not set up. */
  local?: (node: string) => Promise<RemoteStatus>;
  /** The service's Worker operator status; absent when it cannot be read. */
  status?: (service: string) => Promise<unknown>;
  /** Whether a run of the apply workflow is unfinished, read first and again just before the write: the reset refuses unless
   * both say "idle". */
  applyState: () => Promise<"idle" | "running" | "unreadable">;
}): Promise<ClearOutcome> {
  const gate = async (observed: string): Promise<ClearOutcome | undefined> => {
    const apply = await o.applyState().catch(() => "unreadable" as const);
    return apply === "idle" ? undefined
      : { outcome: "refused", reason: apply === "running" ? CLEAR_REFUSED.applyRunning : CLEAR_REFUSED.applyUnreadable, observed };
  };
  // First, before the Worker read that decides the pending row: an apply running then could change what it reads.
  const early = await gate("nothing read");
  if (early) return early;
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
  // Again last, after the slow reads, just before the write: an apply that started meanwhile is seen here.
  const late = await gate(observed);
  if (late) return late;
  const r = await o.session.resetService(o.service, st ? { generation: st.generation, activeHash: st.activeHash } : undefined)
    .catch(() => ({ result: "unknown" as const }));
  if (r.result === "cleared") return { outcome: "cleared", nodes: nodes.length, observed, pending: r.pending };
  return { outcome: "refused", reason: r.result === "unknown" ? CLEAR_REFUSED.changed : CLEAR_REFUSED[r.result], observed };
}
