// The module registry: which modules exist and the order they plan and apply in.
// Later build phases fill in the modules; they should not need to edit this file.

import { checkChange, checkConfig, checkDesired } from "./checks/index.js";
import { createCloudflareProvider } from "./cloudflare/index.js";
import { InstallerReadShare } from "./cloudflare/installer-inventory.js";
import type { ApplyResult, PlanOp, Provider, RunContext, RunResultsWriter } from "./core/plan.js";
import { createDropletsProvider, type DropletsProvider } from "./droplets/index.js";
import { createFirewallProvider } from "./firewall/index.js";
import { createMonitoringProvider } from "./monitoring/index.js";
import { createProductionInstallerDeps, createProductionMonitoringDeps } from "./monitoring/production.js";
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
   * before any route is published), cloudflare (needs the droplets' IPs), oneuptime (on-call
   * policies, before monitoring pages them), sshconfig, monitoring (agent changes, held
   * unless MONITORING_AGENTS_ENABLED is "true"; its apply builds the agent applier for the planned changes only),
   * workers (last: nothing waits for it, so a Worker change that fails stops none of the others;
   * still applied when oneuptime, sshconfig or monitoring failed, see INDEPENDENT_OF in engine.ts).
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

/**
 * results: the run's results writer (apply only). Each provider gets only its own publish method; every
 * other module, monitoring included, reads them through ctx.results (getters only).
 */
export function createModules(ctx: RunContext, results?: RunResultsWriter): Modules {
  // One installer read per plan round: Cloudflare's observe makes it, the monitoring inventory classifies the same read.
  const installerReads = new InstallerReadShare();
  return {
    droplets: createDropletsProvider(ctx),
    providers: [
      createFirewallProvider(ctx),
      createCloudflareProvider(ctx, {
        ...(results ? { results: { publishCloudflare: (zones) => results.publishCloudflare(zones) } } : {}),
        installer: { ...createProductionInstallerDeps(ctx), share: installerReads },
      }),
      createOneUptimeProvider(ctx, results && { publishOneUptime: (routes, owners) => results.publishOneUptime(routes, owners) }),
      createSshConfigProvider(ctx),
      // After every droplet route and grant. Observe reads Monitoring state read-only; only apply's applier writes it.
      createMonitoringProvider(ctx, createProductionMonitoringDeps(ctx, process.env, { installerReads })),
      createWorkersProvider(ctx),
    ] as Array<Provider<unknown>>,
    checks: { checkConfig, checkDesired, checkChange },
    notifier: { renderTelegram, sendTelegram },
    invites: (c, ops) => sendInvites(c, ops),
    snapshot: (c, s) => writeSnapshot(c, s),
  };
}
