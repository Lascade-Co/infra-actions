// Guards on the workflow files themselves: the gates that keep an accidental push to infra's
// main from writing anything must stay where they are.

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Step {
  id?: string;
  name?: string;
  uses?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
  "continue-on-error"?: boolean;
}

async function steps(file: string): Promise<Step[]> {
  const path = fileURLToPath(new URL(`../.github/workflows/${file}`, import.meta.url));
  const wf = parse(await readFile(path, "utf8")) as { jobs: Record<string, { steps: Step[] }> };
  return Object.values(wf.jobs)[0]!.steps;
}

const secretsOf = (s: Step) => Object.values(s.env ?? {}).filter((v) => v.includes("secrets."));

describe("apply.yml", () => {
  it("first (after the seal step) refuses unless INFRA_APPLY_ENABLED is true, before any checkout or secret", async () => {
    const all = await steps("apply.yml");
    // The seal step uses only the job token: no with, no env, so no secret before the switch.
    // It is pinned to a full commit SHA or the seal-v1 tag, and seal-upload uses the same ref.
    const seal = all[0]!;
    const ref = /^Lascade-Co\/actions\/actions\/seal@([0-9a-f]{40}|seal-v1)$/.exec(seal.uses ?? "")?.[1];
    expect(ref).toBeDefined();
    expect(seal.if).toBeUndefined();
    expect(seal.with).toBeUndefined();
    expect(seal.env).toBeUndefined();
    expect(all.at(-1)).toEqual({ if: "always()", uses: `Lascade-Co/actions/actions/seal-upload@${ref}` });
    const gate = all[1]!;
    expect(gate.env).toEqual({ ENABLED: "${{ vars.INFRA_APPLY_ENABLED }}" });
    expect(gate.run).toContain('[ "$ENABLED" != "true" ]');
    expect(gate.run).toContain("exit 1");
    expect(gate.if).toBeUndefined();
  });

  it("checks that the commit is the head of infra's main before fetching and again right before applying", async () => {
    const all = await steps("apply.yml");
    const names = all.map((s) => s.name ?? s.uses);
    const heads = all.flatMap((s, i) => (s.run?.includes("infra-main-head.sh") ? [i] : []));
    expect(heads).toHaveLength(2);
    expect(heads[0]!).toBeLessThan(names.indexOf("Fetch the commit"));
    expect(heads[1]!).toBe(names.indexOf("Apply") - 1);
  });

  it("validates with only the Telegram token and chat (both secrets: step env is printed in the log), and asks for the load alert", async () => {
    const v = (await steps("apply.yml")).find((s) => s.name?.startsWith("Validate ("))!;
    expect(secretsOf(v)).toEqual(["${{ secrets.TELEGRAM_BOT_TOKEN }}", "${{ secrets.TELEGRAM_CHAT_ID }}"]);
    expect(v.run).toContain("--notify apply");
    expect(v.env?.TELEGRAM_CHAT_ID).toBe("${{ secrets.TELEGRAM_CHAT_ID }}");
  });

  it("requests the Infra UI rebuild after Apply whatever the outcome, once the commit was fetched", async () => {
    const all = await steps("apply.yml");
    const names = all.map((s) => s.name);
    const step = all[names.indexOf("Apply") + 1]!;
    expect(step.name).toBe("Refresh the Infra UI");
    expect(step.if).toBe("always() && steps.fetch.outcome == 'success'");
    expect(all.find((s) => s.name === "Fetch the commit")!.id).toBe("fetch");
    expect(secretsOf(step)).toEqual(["${{ secrets.UI_DEPLOY_HOOK }}"]);
    expect(Object.keys(step.env ?? {})).toEqual(["UI_DEPLOY_HOOK"]);
    expect(step["continue-on-error"]).toBe(true);
    expect(step.run).toBe(".github/scripts/ui-deploy-hook.sh");
  });
});

describe("drift.yml", () => {
  it("skips validate and drift when infra's main has no account.yaml", async () => {
    const all = await steps("drift.yml");
    const fetch = all.find((s) => s.name === "Fetch infra's main")!;
    expect(fetch.run).toContain('-f "$RUNNER_TEMP/infra-head/account.yaml"');
    expect(fetch.run).toContain("::notice::");
    for (const name of ["Drift"]) expect(all.find((s) => s.name === name)!.if).toBe("steps.head.outputs.ready == 'true'");
    const v = all.find((s) => s.name?.startsWith("Validate ("))!;
    expect(v.if).toBe("steps.head.outputs.ready == 'true'");
    expect(secretsOf(v)).toEqual(["${{ secrets.TELEGRAM_BOT_TOKEN }}", "${{ secrets.TELEGRAM_CHAT_ID }}"]);
    expect(v.run).toContain("--notify drift");
    expect(v.env?.TELEGRAM_CHAT_ID).toBe("${{ secrets.TELEGRAM_CHAT_ID }}");
  });

  it("requests the Infra UI rebuild after Drift", async () => {
    const all = await steps("drift.yml");
    const names = all.map((s) => s.name);
    const step = all[names.indexOf("Drift") + 1]!;
    expect(step.name).toBe("Refresh the Infra UI");
    expect(step.if).toBe("always() && steps.head.outputs.ready == 'true'");
    expect(secretsOf(step)).toEqual(["${{ secrets.UI_DEPLOY_HOOK }}"]);
    expect(Object.keys(step.env ?? {})).toEqual(["UI_DEPLOY_HOOK"]);
    expect(step["continue-on-error"]).toBe(true);
    expect(step.run).toBe(".github/scripts/ui-deploy-hook.sh");
  });
});

describe("check.yml", () => {
  it("runs the tool's check (never apply) and names the one OneUptime write in its header", async () => {
    const all = await steps("check.yml");
    const runs = all.map((s) => s.run ?? "").join("\n");
    expect(runs).toContain("node dist/cli.js check ");
    expect(runs).not.toMatch(/cli\.js apply/);
    const path = fileURLToPath(new URL("../.github/workflows/check.yml", import.meta.url));
    const text = await readFile(path, "utf8");
    expect(text).toContain("invites missing monitor");
    expect(text).not.toContain("UI_DEPLOY_HOOK");
  });
});

describe("the Workers token", () => {
  it("only the env of apply.yml's Apply step names it: no other step, job, with: or workflow", async () => {
    for (const file of ["apply.yml", "check.yml", "drift.yml", "test.yml"]) {
      const path = fileURLToPath(new URL(`../.github/workflows/${file}`, import.meta.url));
      const wf = parse(await readFile(path, "utf8")) as { jobs: Record<string, { steps: Step[] }> };
      if (file === "apply.yml") {
        const apply = Object.values(wf.jobs)[0]!.steps.find((s) => s.name === "Apply")!;
        expect(apply.env?.CF_WORKERS_TOKEN).toBe("${{ secrets.CF_WORKERS_TOKEN }}");
        delete apply.env!.CF_WORKERS_TOKEN;
      }
      expect(JSON.stringify(wf), file).not.toContain("CF_WORKERS_TOKEN");
    }
  });
});

describe("ui-deploy-hook.sh", () => {
  it("never prints the hook URL", async () => {
    const text = await readFile(fileURLToPath(new URL("../.github/scripts/ui-deploy-hook.sh", import.meta.url)), "utf8");
    expect(text).not.toMatch(/set\s+-\w*x/);
    for (const line of text.split("\n")) {
      if (/^\s*(echo|printf)\b/.test(line)) expect(line).not.toContain("UI_DEPLOY_HOOK");
    }
    expect(text).toContain("--max-time");
    expect(text).toContain('"$UI_DEPLOY_HOOK" 2>/dev/null');
    expect(text).toMatch(/could not be requested\."\n\s*fi\nexit 0/);
  });
});
