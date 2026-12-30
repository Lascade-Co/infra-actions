// The workers module: Cloudflare Workers' custom domains and logins. See README.md in this folder.

import type { Provider, RunContext } from "../core/plan.js";
import { applyWorkers } from "./apply.js";
import { workerDriftNotes } from "./drift.js";
import { observeWorkers, type WorkersObserved } from "./observe.js";
import { wantedKeys, workerKeys } from "./keys.js";
import { planWorkers } from "./plan.js";
import { needsSettling, settleMonitoring } from "./settle.js";

export function createWorkersProvider(ctx: RunContext): Provider<WorkersObserved> {
  /** What settle read, for the observe right after it: nothing is applied in between. */
  let read: WorkersObserved | undefined;
  return {
    module: "workers",
    settle: async (desired) => {
      read = undefined;
      const named = wantedKeys(desired).size > 0;
      if (!named && !needsSettling(desired)) return desired;
      read = await observeWorkers(ctx, desired);
      // Every module's logins take a staging Worker's token from here.
      const withKeys = named ? { ...desired, workerKeys: workerKeys(desired, read) } : desired;
      return needsSettling(desired) ? settleMonitoring(withKeys, read, ctx.mode) : withKeys;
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
