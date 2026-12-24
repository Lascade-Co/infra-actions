// infra monitoring-clear-switch <infra-dir> --service <name> [--cloudflared <path>]
//
// Run by a person on an operator machine, for one named service, never by CI: no workflow invokes it, and apply, check
// and drift never reach it. It resets that service in Monitoring state so the next apply reinstalls every agent node of
// it from scratch with new credentials; see clear-switch.ts and docs/monitoring-rollout.md for the procedure.
//
// Inputs come only from the environment (Infisical /monitoring, the operator's GitHub token, and INFRA_ACTIONS_REPO:
// owner/name of the repository whose apply.yml runs apply); none is ever an argument, and none is printed. It refuses
// while a run of that workflow is unfinished, or when that cannot be read. The service's name is given at run time and is never printed either: stdout gets one
// line, "cleared ..." or "refused: <value-free reason>", with what the node and Worker reads showed, as counts.
import { buildDesired } from "../core/desired.js";
import { loadInfraDir } from "../core/loader.js";
import type { FetchFn } from "../core/http.js";
import { Secrets } from "../core/secrets.js";
import { applyWorkflowState, validActionsRepo } from "./clear-switch.js";
import { runServiceReset } from "./production.js";
import { openStateBranch } from "./state-branch.js";
import { declaredHostnames } from "./worker-deploy.js";

export const CLEAR_SWITCH_USAGE = "usage: infra monitoring-clear-switch <infra-dir> --service <name> [--cloudflared <path>]";
const NAME = "monitoring-clear-switch";

export interface ClearSwitchCliIO {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  env: Record<string, string | undefined>;
  fetch: FetchFn;
}

/** Exit 0: cleared. 1: refused or failed, nothing changed. 2: usage or a missing input, nothing read. 3: cleared, but the
 * pending activation was kept (the Worker was not read): not done until a later run settles it. */
export async function runClearSwitchCli(argv: readonly string[], io: ClearSwitchCliIO): Promise<number> {
  const positional: string[] = [];
  let service: string | undefined, cloudflared: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--service" || a === "--cloudflared") {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--") || !v.trim()) { io.stderr(CLEAR_SWITCH_USAGE); return 2; }
      if (a === "--service") service = v.trim(); else cloudflared = v;
    } else if (a.startsWith("--")) { io.stderr(CLEAR_SWITCH_USAGE); return 2; }
    else positional.push(a);
  }
  if (positional.length !== 1 || !service) { io.stderr(CLEAR_SWITCH_USAGE); return 2; }

  const token = io.env["INFRA_GH_TOKEN"]?.trim();
  if (!token) {
    io.stderr(`${NAME}: set INFRA_GH_TOKEN in the environment (the operator's own GitHub token)`);
    return 2;
  }
  const actionsRepo = io.env["INFRA_ACTIONS_REPO"]?.trim();
  if (!validActionsRepo(actionsRepo)) {
    io.stderr(`${NAME}: set INFRA_ACTIONS_REPO in the environment (owner/name of the repository whose apply workflow runs apply)`);
    return 2;
  }
  try {
    const loaded = await loadInfraDir(positional[0]!);
    if (!loaded.config) { io.stdout(`${NAME}: refused: the infra checkout does not load; run infra validate on it`); return 1; }
    const account = loaded.config.account;
    const state = await openStateBranch({ repo: account.github.infra_repo, token, fetch: io.fetch, writable: true });
    const applyState = () => applyWorkflowState({ repo: actionsRepo, token, fetch: io.fetch });
    const out = await runServiceReset({ service, account, declaredHostnames: declaredHostnames(buildDesired(loaded.config, [])), state, fetch: io.fetch, secrets: new Secrets(io.env), applyState,
      ...(cloudflared ? { cloudflaredPath: cloudflared } : {}) });
    if (out.outcome === "cleared") {
      const row = { none: "", committed: "; its landed activation recorded as committed", cleared: "; its pending activation cleared",
        kept: "; its pending activation KEPT (the Worker was not read): run it again once the Worker can be read" }[out.pending];
      io.stdout(`${NAME}: cleared ${out.nodes} agent node(s) in one journal write${row} (the Worker was not changed); before: ${out.observed}`);
      return out.pending === "kept" ? 3 : 0;
    }
    io.stdout(`${NAME}: refused: ${out.reason}; nothing changed; ${out.observed}`);
    return 1;
  } catch {
    io.stdout(`${NAME}: refused: Monitoring state or an input could not be read; nothing changed`);
    return 1;
  }
}
