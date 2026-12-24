// The workers module: Cloudflare Workers' custom domains and logins. See README.md in this folder.

import type { Provider, RunContext } from "../core/plan.js";
import { applyWorkers } from "./apply.js";
import { workerDriftNotes } from "./drift.js";
import { observeWorkers, type WorkersObserved } from "./observe.js";
import { planWorkers } from "./plan.js";

export function createWorkersProvider(ctx: RunContext): Provider<WorkersObserved> {
  return {
    module: "workers",
    observe: (desired) => observeWorkers(ctx, desired),
    diff: (desired, observed) => {
      const plan = planWorkers(desired, observed, ctx.mode);
      return ctx.mode === "drift" ? { ...plan, diagnostics: [...plan.diagnostics, ...workerDriftNotes(desired, observed)] } : plan;
    },
    apply: (ops) => applyWorkers(ctx, ops),
  };
}
