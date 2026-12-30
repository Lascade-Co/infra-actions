// The workers module: Cloudflare Workers' custom domains and logins. See README.md in this folder.

import type { Provider, RunContext } from "../core/plan.js";
import { applyWorkers } from "./apply.js";
import { workerDriftNotes } from "./drift.js";
import { observeWorkers, type WorkersObserved } from "./observe.js";
import { planWorkers } from "./plan.js";
import { needsSettling, settleMonitoring } from "./settle.js";

export function createWorkersProvider(ctx: RunContext): Provider<WorkersObserved> {
  /** What settle read, for the observe right after it: nothing is applied in between. */
  let read: WorkersObserved | undefined;
  return {
    module: "workers",
    settle: async (desired) => {
      read = undefined;
      if (!needsSettling(desired)) return desired;
      read = await observeWorkers(ctx, desired);
      return settleMonitoring(desired, read, ctx.mode);
    },
    observe: async (desired) => {
      const observed = read ?? (await observeWorkers(ctx, desired));
      read = undefined;
      return observed;
    },
    diff: (desired, observed) => {
      const plan = planWorkers(desired, observed, ctx.mode);
      return ctx.mode === "drift" ? { ...plan, diagnostics: [...plan.diagnostics, ...workerDriftNotes(desired, observed)] } : plan;
    },
    apply: (ops) => applyWorkers(ctx, ops),
  };
}
