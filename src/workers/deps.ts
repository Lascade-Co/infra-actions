// Pure: how an op names the ones it waits for (ids.deps), shared by the planners and apply.

import type { PlanOp } from "../core/plan.js";

/** What ids.deps calls the op. */
export const refOf = (op: PlanOp): string => `${op.kind} ${op.key}`;

export function depsOf(op: PlanOp): string[] {
  if (!op.ids?.deps) return [];
  let deps: unknown;
  try {
    deps = JSON.parse(op.ids.deps);
  } catch {
    // Reported below with the op's name.
  }
  if (!Array.isArray(deps) || !deps.every((d) => typeof d === "string")) throw new Error(`workers: ${refOf(op)} has malformed deps`);
  return deps;
}
