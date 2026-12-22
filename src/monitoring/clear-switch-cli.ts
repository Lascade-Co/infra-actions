// infra monitoring-clear-switch <infra-dir> --node <name> [--cloudflared <path>]
//
// Run by a person on an operator machine, for one named node, never by CI: no workflow invokes it, and apply, check
// and drift never reach it. It clears that node's unfinished switch (a transition) from Monitoring state when the node
// never switched; see clear-switch.ts for the proof and docs/monitoring-rollout.md for the procedure.
//
// Inputs come only from the environment (Infisical /monitoring, plus the operator's GitHub token); none is ever an
// argument, and none is printed. The node's name is given at run time and is never printed either: stdout gets one
// line, "cleared" or "refused: <value-free reason>".
import { loadInfraDir } from "../core/loader.js";
import type { FetchFn } from "../core/http.js";
import { Secrets } from "../core/secrets.js";
import { CLEAR_SWITCH_ENV, runSwitchClearance } from "./production.js";
import { openStateBranch } from "./state-branch.js";

export const CLEAR_SWITCH_USAGE = "usage: infra monitoring-clear-switch <infra-dir> --node <name> [--cloudflared <path>]";
const NAME = "monitoring-clear-switch";

export interface ClearSwitchCliIO {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  env: Record<string, string | undefined>;
  fetch: FetchFn;
}

/** Exit 0: cleared. 1: refused or failed, nothing changed. 2: usage or a missing input, nothing read. */
export async function runClearSwitchCli(argv: readonly string[], io: ClearSwitchCliIO): Promise<number> {
  const positional: string[] = [];
  let node: string | undefined, cloudflared: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--node" || a === "--cloudflared") {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--") || !v.trim()) { io.stderr(CLEAR_SWITCH_USAGE); return 2; }
      if (a === "--node") node = v.trim(); else cloudflared = v;
    } else if (a.startsWith("--")) { io.stderr(CLEAR_SWITCH_USAGE); return 2; }
    else positional.push(a);
  }
  if (positional.length !== 1 || !node) { io.stderr(CLEAR_SWITCH_USAGE); return 2; }

  const missing = ["INFRA_GH_TOKEN", ...CLEAR_SWITCH_ENV].filter((n) => !io.env[n]?.trim());
  if (missing.length) {
    io.stderr(`${NAME}: set ${missing.join(", ")} in the environment (Infisical /monitoring; INFRA_GH_TOKEN: the operator's own GitHub token)`);
    return 2;
  }
  try {
    const loaded = await loadInfraDir(positional[0]!);
    if (!loaded.config) { io.stdout(`${NAME}: refused: the infra checkout does not load; run infra validate on it`); return 1; }
    const account = loaded.config.account;
    const state = await openStateBranch({ repo: account.github.infra_repo, token: io.env["INFRA_GH_TOKEN"]!.trim(), fetch: io.fetch, writable: true });
    const out = await runSwitchClearance({ node, account, state, fetch: io.fetch, secrets: new Secrets(io.env),
      ...(cloudflared ? { cloudflaredPath: cloudflared } : {}) });
    if (out.outcome === "cleared") { io.stdout(`${NAME}: cleared (one journal write; the Worker was read, not changed)`); return 0; }
    io.stdout(`${NAME}: refused: ${out.reason}; nothing changed`);
    return 1;
  } catch {
    io.stdout(`${NAME}: refused: Monitoring state or an input could not be read; nothing changed`);
    return 1;
  }
}
