// Pure: which names a hostname only implies (the other of www and bare) this Worker really serves, for
// monitoring. Someone else's traffic on such a name must never raise or hold an alert here, so the
// files alone never count it (EffectiveNode.impliedHost): it counts while it is attached to this
// Worker, or when this very plan attaches it.

import { lc } from "../cloudflare/bodies.js";
import type { DesiredState } from "../core/desired.js";
import type { RunMode } from "../core/plan.js";
import type { DesiredWorker } from "./desired.js";
import type { WorkersObserved } from "./observe.js";
import { planWorkers } from "./plan.js";

const isOpen = (w: DesiredWorker): boolean => w.monitoring?.impliedHost !== undefined;

/** Some monitored Worker has such a name. Never so with only the old hostnames. */
export const needsSettling = (desired: DesiredState): boolean => desired.workers.some(isOpen);

export function settleMonitoring(desired: DesiredState, observed: WorkersObserved, mode: RunMode): DesiredState {
  const plan = planWorkers(desired, observed, mode);
  const serves = (w: DesiredWorker, host: string): boolean =>
    observed.domains.some((d) => lc(d.hostname) === lc(host) && d.service === w.name && d.enabled) ||
    (!w.frozen && plan.ops.some((op) => op.kind === "worker-domain" && op.key === lc(host) && op.worker === w.name && (op.action === "create" || op.action === "update") && !op.pending));
  const workers = desired.workers.map((w) => {
    if (!w.monitoring || !isOpen(w)) return w;
    const { impliedHost, hosts: [main, ...rest], ...monitoring } = w.monitoring;
    return serves(w, impliedHost!) ? { ...w, monitoring: { ...monitoring, hosts: [main!, impliedHost!, ...rest] } } : { ...w, monitoring: { ...monitoring, hosts: [main!, ...rest] } };
  });
  return { ...desired, workers };
}
