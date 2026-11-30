// OneUptime: monitors from droplet files (B5, rewritten for F1). See README.md in this folder.
//
// Endpoints, headers and the wire format live in ./api.ts; the monitors are planned and applied in
// ./monitors.ts; ./refs.ts is how they find the on-call policy and user ids they point at.

import type { Provider, RunContext } from "../core/plan.js";
import { applyMonitors, observeMonitors, type OneUptimeObserved, planMonitors } from "./monitors.js";
import type { OneUptimeRefs } from "./refs.js";

export * from "./monitors.js";
export { NO_REFS, type OneUptimeRefs, refsFrom } from "./refs.js";

/**
 * The current refs (owner set → policy id, email → user id). The engine calls it once at plan time
 * and once again at apply time, after the policies (and members) were applied, so it must return
 * refs refreshed by then.
 */
export type RefsSource = () => OneUptimeRefs;

/**
 * Without `refs` (until the engine wires the policies and members in, F1.3) monitors page no policy
 * and their owners are left as they are; probes, criteria and everything else are managed.
 */
export function createOneUptimeProvider(ctx: RunContext, refs?: RefsSource): Provider<OneUptimeObserved> {
  return {
    module: "oneuptime",
    observe: () => observeMonitors(ctx),
    diff: (desired, observed) => planMonitors(desired, observed, refs?.()),
    apply: (ops) => applyMonitors(ctx, ops, refs?.()),
  };
}
