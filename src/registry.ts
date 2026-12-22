// The module registry: which modules exist and the order they plan and apply in.
// Later build phases fill in the modules; they should not need to edit this file.

import { checkChange, checkConfig, checkDesired } from "./checks/index.js";
import { createCloudflareProvider } from "./cloudflare/index.js";
import type { ApplyResult, PlanOp, Provider, RunContext } from "./core/plan.js";
import { createDropletsProvider, type DropletsProvider } from "./droplets/index.js";
import { createFirewallProvider } from "./firewall/index.js";
import { createMonitoringProvider } from "./monitoring/index.js";
import { createOneUptimeProvider, sendInvites } from "./oneuptime/index.js";
import { renderTelegram, sendTelegram } from "./output/index.js";
import type { Snapshot } from "./snapshot/index.js";
import { writeSnapshot, type SnapshotWriteResult } from "./snapshot/write.js";
import { createSshConfigProvider } from "./sshconfig/index.js";
import { createWorkersProvider } from "./workers/index.js";

export interface Checks {
  checkConfig: typeof checkConfig;
  checkDesired: typeof checkDesired;
  checkChange: typeof checkChange;
}

export interface Notifier {
  renderTelegram: typeof renderTelegram;
  sendTelegram: typeof sendTelegram;
}

export interface Modules {
  /** Observed first (the desired state is built from it) and applied first (new droplets need IPs). */
  droplets: DropletsProvider;
  /**
   * Planned and applied in this order, after droplets:
   * firewall (before cloudflare, so a firewall that fails to apply stops the run
   * before any route is published), cloudflare (needs the droplets' IPs), oneuptime (sites exist;
   * inside it policies before the monitors that page them), sshconfig, monitoring (report-only
   * agent plans; its apply refuses every change), workers (last: nothing waits for it, so a Worker
   * change that fails stops none of the others).
   */
  providers: Array<Provider<unknown>>;
  checks: Checks;
  notifier: Notifier;
  /**
   * check only, `oneuptime.mode: apply`: sends the plan's OneUptime invites (team-member create ops)
   * through the invite-only client. The engine calls it only from a passing check.
   */
  invites?: (ctx: RunContext, ops: PlanOp[]) => Promise<ApplyResult>;
  /**
   * apply (when it passed) and drift: commits snapshot.json to the snapshot branch when the
   * droplets changed. Throws on failure; the engine turns that into a warning.
   */
  snapshot?: (ctx: RunContext, snapshot: Snapshot) => Promise<SnapshotWriteResult>;
}

export function createModules(ctx: RunContext): Modules {
  return {
    droplets: createDropletsProvider(ctx),
    providers: [
      createFirewallProvider(ctx),
      createCloudflareProvider(ctx),
      createOneUptimeProvider(ctx),
      createSshConfigProvider(ctx),
      // After every droplet route and grant. No inventory client yet: agent nodes are reported only.
      createMonitoringProvider(ctx),
      createWorkersProvider(ctx),
    ] as Array<Provider<unknown>>,
    checks: { checkConfig, checkDesired, checkChange },
    notifier: { renderTelegram, sendTelegram },
    invites: (c, ops) => sendInvites(c, ops),
    snapshot: (c, s) => writeSnapshot(c, s),
  };
}
