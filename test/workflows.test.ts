// Guards on the workflow files themselves: the gates that keep an accidental push to infra's
// main from writing anything must stay where they are.

import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  shell?: string;
  "continue-on-error"?: boolean;
}

interface Workflow {
  on: Record<string, unknown>;
  concurrency?: Record<string, unknown>;
  defaults?: { run?: { shell?: string } };
  permissions?: Record<string, string>;
  jobs: Record<string, {
    steps: Step[];
    defaults?: { run?: { shell?: string } };
    environment?: unknown;
    permissions?: Record<string, string>;
  }>;
}

async function workflow(file: string): Promise<Workflow> {
  const path = fileURLToPath(new URL(`../.github/workflows/${file}`, import.meta.url));
  return parse(await readFile(path, "utf8")) as Workflow;
}

async function steps(file: string): Promise<Step[]> {
  return Object.values((await workflow(file)).jobs)[0]!.steps;
}

const secretsOf = (s: Step) => Object.values(s.env ?? {}).filter((v) => v.includes("secrets."));

// The transport may eventually be wired on Apply, but never in checkout, validation, a
// different step/job, or a workflow/job-wide env. Walk the whole workflow, not just step env.
const monitoringApplyInputs = [
  "MONITORING_SSH_KEY", "MONITORING_ACCESS_ID", "MONITORING_ACCESS_SECRET", "MONITORING_KNOWN_HOSTS",
];
it.each(["apply.yml", "check.yml", "drift.yml", "test.yml"])("%s keeps SSH inputs exclusive to sealed Apply step env", async (file) => {
  const wf = await workflow(file);
  if (file === "apply.yml") {
    const apply = wf.jobs.apply!.steps.find((s) => s.name === "Apply" && s.id === "apply")!;
    for (const input of monitoringApplyInputs) {
      if (apply.env?.[input] === `\${{ secrets.${input} }}`) delete apply.env[input];
    }
  }
  expect(JSON.stringify(wf)).not.toMatch(new RegExp(`\\b(?:${monitoringApplyInputs.join("|")})\\b`, "i"));
});

it.each(["apply.yml", "check.yml", "drift.yml", "test.yml"])("%s does not provision unapproved operator-read routing", async (file) => {
  const wf = await workflow(file);
  expect(JSON.stringify(wf)).not.toMatch(/\bMONITORING_DRIFT_(?:ORIGIN|READ_TOKEN)\b/i);
});

describe("test.yml", () => {
  it("installs the Worker package before A can import it, then typechecks and tests the Worker", async () => {
    const all = await steps("test.yml");
    const commands = all.map((s) => s.run);
    // The exact install apply.yml runs (no install script at all), so CI exercises that variant on Linux.
    const installWorker = commands.indexOf("npm --prefix monitoring-worker ci --ignore-scripts --no-audit --no-fund");
    const typecheckWorker = commands.indexOf("npm --prefix monitoring-worker run typecheck");
    const testWorker = commands.indexOf("npm --prefix monitoring-worker test");
    expect([installWorker, typecheckWorker, testWorker]).not.toContain(-1);
    expect(installWorker).toBeLessThan(commands.indexOf("npm run typecheck"));
    expect(installWorker).toBeLessThan(commands.indexOf("npm test"));
    expect(installWorker).toBeLessThan(typecheckWorker);
    expect(typecheckWorker).toBeLessThan(testWorker);
    for (const index of [installWorker, typecheckWorker, testWorker]) {
      expect(all[index]!.if).toBeUndefined();
      expect(all[index]!["continue-on-error"]).toBeUndefined();
    }
  });

  it("installs and bundles the Worker with exactly apply.yml's two commands", async () => {
    const all = await steps("test.yml");
    const commands = all.map((s) => s.run);
    const applyBundle = (await steps("apply.yml")).find((s) => s.name === "Bundle the monitoring Worker")!;
    const [install, bundleCommand] = applyBundle.run!.split("\n").filter((l) => l.includes("npm ")).map((l) => l.trim().replace(/ &&$/, "")) as [string, string];
    const installAt = commands.indexOf(install);
    const bundle = commands.indexOf(bundleCommand);
    expect(installAt).toBeGreaterThan(-1);
    expect(bundle).toBeGreaterThan(installAt);
    // The only Worker install: nothing in test.yml installs it with scripts.
    expect(commands.filter((c) => c?.includes("monitoring-worker") && c.includes(" ci"))).toEqual([install]);
    expect(all[bundle]!.if).toBeUndefined();
    expect(all[bundle]!["continue-on-error"]).toBeUndefined();
  });

  it("runs synthetic tests on push and PR with read-only permissions and sealed output", async () => {
    const wf = await workflow("test.yml");
    const job = wf.jobs.test!;
    const first = job.steps[0]!;
    const ref = /^Lascade-Co\/actions\/actions\/seal@([0-9a-f]{40})$/.exec(first.uses ?? "")?.[1];
    expect(Object.keys(wf.on).sort()).toEqual(["pull_request", "push"]);
    expect(wf.permissions).toEqual({ contents: "read" });
    expect(job.permissions).toBeUndefined();
    expect(job.environment).toBeUndefined();
    expect(JSON.stringify(wf)).not.toMatch(/\$\{\{[^}]*\bsecrets\b/i);
    expect(ref).toBeDefined();
    expect(first.if).toBeUndefined();
    expect(first.with).toBeUndefined();
    expect(first.env).toBeUndefined();
    expect(job.steps.at(-1)).toEqual({ if: "always()", uses: `Lascade-Co/actions/actions/seal-upload@${ref}` });
    for (const step of job.steps) {
      if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
      if (step.run) expect(step.shell ?? job.defaults?.run?.shell ?? wf.defaults?.run?.shell).toMatch(/^seal-bash(?:-e)? \{0\}$/);
    }
    expect(job.steps.filter((s) => s.uses?.startsWith("actions/checkout@"))).toEqual([
      { uses: expect.stringMatching(/^actions\/checkout@/), with: { "persist-credentials": false } },
    ]);
  });
});

// Task 5 owns MONITORING_ENV; the names are repeated here so the workflow can't drift from them.
const monitoringSecrets = [
  "MONITORING_CREDENTIAL_KEY", "MONITORING_OTLP_TOKEN", "MONITORING_SSH_KEY", "MONITORING_KNOWN_HOSTS",
  "MONITORING_ACCESS_ID", "MONITORING_ACCESS_SECRET", "MONITORING_WORKER_TOKEN",
  "MONITORING_OPERATOR_TOKEN", "MONITORING_OPERATOR_READ_TOKEN",
  // The Worker's own login to OneUptime, kept apart from CI's ONEUPTIME_API_KEY.
  "MONITORING_PAGING_ORIGIN", "MONITORING_PAGING_PROJECT_ID", "MONITORING_PAGING_VERSION", "MONITORING_PAGING_API_KEY",
  "MONITORING_PAGING_ACCESS_ID", "MONITORING_PAGING_ACCESS_SECRET",
];

describe("apply.yml", () => {
  it("passes every monitoring secret and the agents switch to the Apply step only, and bundles the Worker before it with no secret", async () => {
    const wf = await workflow("apply.yml");
    const all = wf.jobs.apply!.steps;
    const apply = all.find((s) => s.name === "Apply" && s.id === "apply")!;
    for (const n of monitoringSecrets) expect(apply.env?.[n]).toBe(`\${{ secrets.${n} }}`);
    expect(apply.env?.["MONITORING_AGENTS_ENABLED"]).toBe("\${{ vars.MONITORING_AGENTS_ENABLED }}");
    // The job's own token, whose only permission is contents: read on this public repo.
    expect(apply.env?.["AGENT_DOWNLOAD_TOKEN"]).toBe("\${{ github.token }}");
    expect((await workflow("apply.yml")).permissions).toEqual({ contents: "read" });
    // The cloudflared step is conditional on the switch, and reads nothing else.
    for (const s of all.filter((x) => x !== apply)) {
      expect(JSON.stringify(s.name === "Install cloudflared" ? { ...s, if: undefined } : s)).not.toMatch(/MONITORING_/);
    }
    const build = all.find((s) => s.name === "Build")!;
    expect(build.run?.trim().split("\n")).toEqual(["npm ci --no-audit --no-fund", "npm run build"]);
    // The applier uploads the bundled Worker (monitoring-worker/dist/worker.js; missing, every agent change is held).
    // Only esbuild runs (the deploy uses our own uploader, never wrangler), so the Worker's packages are installed with
    // no install script at all, in a step of its own with no secret and no condition, before any secret is used. A failure
    // is a warning, never a failed job: DNS, Access and people changes run in the same apply.
    const i = all.findIndex((s) => s.name === "Bundle the monitoring Worker");
    const bundle = all[i]!;
    expect(bundle.run?.trim().split("\n")).toEqual([
      "if ! {",
      "  npm --prefix monitoring-worker ci --ignore-scripts --no-audit --no-fund &&",
      "  npm --prefix monitoring-worker run bundle",
      "}; then",
      "  rm -f monitoring-worker/dist/worker.js",
      '  echo "::warning::The monitoring Worker could not be bundled: every agent change is held in this run. Everything else applies."',
      "fi",
    ]);
    // Run as the workflow's shell does (bash -e), with a stand-in npm: either command failing is one warning and exit 0.
    for (const [fails, warned] of [["ci", true], ["run", true], ["none", false]] as const) {
      const out = execFileSync("bash", ["-e", "-c", `npm() { [ "$3" != "${fails}" ]; }; rm() { :; }\n${bundle.run}`], { encoding: "utf8" });
      expect(out.startsWith("::warning::")).toBe(warned);
    }
    expect(i).toBe(all.indexOf(build) + 1);
    // No step up to and including this one names a secret anywhere (env, with or run).
    const firstSecret = all.findIndex((s) => JSON.stringify(s).includes("secrets."));
    expect(firstSecret).toBeGreaterThan(i);
    expect(i).toBeLessThan(all.indexOf(apply));
    expect(bundle.env).toBeUndefined();
    expect(bundle.with).toBeUndefined();
    expect(bundle.uses).toBeUndefined();
    expect(bundle.if).toBeUndefined();
    expect(bundle["continue-on-error"]).toBeUndefined();
    expect(bundle.shell).toBeUndefined();
    // monitoring-worker appears nowhere else but in the cloudflared step's hold: no other install, and its scripts never run.
    expect(all.filter((s) => JSON.stringify(s).includes("monitoring-worker"))).toEqual([bundle, all[i + 1]]);
  });

  it("installs the pinned cloudflared the installer's SSH route runs, only while the agent switch is on, before any secret", async () => {
    const all = await steps("apply.yml");
    const i = all.findIndex((s) => s.name === "Install cloudflared"), step = all[i]!;
    expect(step.if).toBe("${{ vars.MONITORING_AGENTS_ENABLED == 'true' }}");
    expect([step.env, step.with, step.uses, step.shell, step["continue-on-error"]]).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(all.findIndex((s) => JSON.stringify(s).includes("secrets."))).toBeGreaterThan(i);
    // A full version and its digest, installed where src/monitoring/remote.ts runs it.
    expect(step.run).toMatch(/releases\/download\/\d{4}\.\d+\.\d+\/cloudflared-linux-amd64 &&/);
    expect(step.run).toMatch(/echo "[0-9a-f]{64} {2}\$RUNNER_TEMP\/cloudflared" \| sha256sum -c - &&/);
    expect(step.run).toContain('"$RUNNER_TEMP/cloudflared" /usr/local/bin/cloudflared');
    expect(await readFile(fileURLToPath(new URL("../src/monitoring/remote.ts", import.meta.url)), "utf8")).toContain('options.cloudflaredPath ?? "/usr/local/bin/cloudflared"');
    // As the workflow's shell runs it: any failing command holds the agent changes with one warning, and exit 0.
    for (const [fails, held] of [["curl", true], ["sha256sum", true], ["sudo", true], ["none", false]] as const) {
      const stub = ["curl", "sha256sum", "sudo"].map((c) => `${c}() { [ ${c} != ${fails} ]; }`).join("\n");
      const out = execFileSync("bash", ["-e", "-c", `${stub}\nrm() { echo "removed $*"; }\n${step.run}`], { encoding: "utf8", env: { ...process.env, RUNNER_TEMP: "/nonexistent" } });
      expect(out.includes("removed -f monitoring-worker/dist/worker.js")).toBe(held);
      expect(out.includes("::warning::")).toBe(held);
    }
  });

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

  it("runs one apply at a time and lets every other one wait: no run is cancelled or replaced", async () => {
    // Without queue: max GitHub drops a waiting run when a newer one arrives, and with it the removals only it can see.
    expect((await workflow("apply.yml")).concurrency).toEqual({ group: "infra-apply", "cancel-in-progress": false, queue: "max" });
  });

  it("checks that it is this commit's turn before fetching, and again, recording it, right before applying", async () => {
    const all = await steps("apply.yml");
    const names = all.map((s) => s.name ?? s.uses);
    const turns = all.flatMap((s, i) => (s.run?.includes("infra-apply-turn.sh") ? [i] : []));
    expect(turns).toEqual([names.indexOf("Fetch the commit") - 1, names.indexOf("Apply") - 1]);
    expect(turns.map((i) => all[i]!.run)).toEqual(['.github/scripts/infra-apply-turn.sh "$SHA"', '.github/scripts/infra-apply-turn.sh "$SHA" record']);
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

// Check and drift plan with the same switch apply reads, so a reviewed plan never says "held" for a grant the apply
// of the same commit attaches. A repository variable, never a secret: no MONITORING_ secret reaches either workflow.
it.each([["check.yml", "Check"], ["drift.yml", "Drift"]])("%s passes the agents switch to its %s step only, as apply.yml does", async (file, name) => {
  const all = await steps(file);
  const step = all.find((s) => s.name === name)!;
  expect(step.env?.["MONITORING_AGENTS_ENABLED"]).toBe("\${{ vars.MONITORING_AGENTS_ENABLED }}");
  const apply = (await steps("apply.yml")).find((s) => s.name === "Apply" && s.id === "apply")!;
  expect(apply.env?.["MONITORING_AGENTS_ENABLED"]).toBe(step.env?.["MONITORING_AGENTS_ENABLED"]);
  for (const s of all.filter((x) => x !== step)) expect(JSON.stringify(s)).not.toMatch(/MONITORING_/);
  const wf = await workflow(file);
  expect(JSON.stringify(wf)).not.toMatch(/secrets\.MONITORING_/);
  expect(Object.keys(wf.on)).not.toContain("pull_request");
  expect(Object.keys(wf.on)).not.toContain("pull_request_target");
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
  it("fails a PR into an apply-owned branch before the infra checkouts, with the base read through the API", async () => {
    const all = await steps("check.yml");
    const i = all.findIndex((s) => s.run?.includes("apply-owned-branch.sh"));
    expect(i).toBeGreaterThan(all.findIndex((s) => s.id === "in"));
    // The script lives in this repo's checkout, so the step must run after it.
    expect(i).toBeGreaterThan(all.findIndex((s) => s.uses?.startsWith("actions/checkout@")));
    expect(i).toBeLessThan(all.findIndex((s) => s.id === "head"));
    expect(all[i]!.env).toEqual({ GH_TOKEN: "\${{ steps.infra.outputs.token }}", PR: "\${{ steps.in.outputs.pr }}" });
    expect(all[i]!.run).toContain('"$PR"');
  });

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

describe("--sealed-log", () => {
  it("is used only by apply's Apply step, whose shell seals its output", async () => {
    for (const file of ["apply.yml", "check.yml", "drift.yml", "test.yml"]) {
      const wf = await workflow(file);
      for (const job of Object.values(wf.jobs)) {
        for (const step of job.steps.filter((s) => s.run?.includes("--sealed-log"))) {
          expect([file, step.name]).toEqual(["apply.yml", "Apply"]);
          expect(step.shell ?? job.defaults?.run?.shell ?? wf.defaults?.run?.shell).toMatch(/^seal-bash(?:-e)? \{0\}$/);
        }
      }
    }
    expect((await steps("apply.yml")).find((s) => s.name === "Apply")!.run).toContain("--sealed-log");
  });
});

describe("the infra token", () => {
  // Each workflow mints its own short-lived App token: a person's token shares that person's API limit with
  // everything else they run, and an exhausted limit once stopped an apply part way.
  it.each([
    ["apply.yml", { contents: "write" }, "It must be this commit's turn"],
    ["check.yml", { contents: "read", "pull-requests": "write", statuses: "write" }, "The base branch must not be apply-owned"],
    ["drift.yml", { contents: "write" }, "Fetch infra's main"],
  ] as const)("%s mints an App token for the infra repo alone, with only what it needs, right before its first use", async (file, permissions, first) => {
    const text = await readFile(fileURLToPath(new URL(`../.github/workflows/${file}`, import.meta.url)), "utf8");
    expect(text).not.toContain("secrets.INFRA_GH_TOKEN");
    const all = await steps(file);
    const i = all.findIndex((s) => s.id === "infra"), mint = all[i]!;
    expect(mint.uses).toMatch(/^actions\/create-github-app-token@[0-9a-f]{40}$/);
    expect(mint.with).toEqual({
      "client-id": "\${{ secrets.INFRA_APP_CLIENT_ID }}", "private-key": "\${{ secrets.INFRA_APP_PRIVATE_KEY }}", owner: "Lascade-Co", repositories: "infra",
      ...Object.fromEntries(Object.entries(permissions).map(([k, v]) => [`permission-${k}`, v])),
    });
    expect([mint.if, mint["continue-on-error"], mint.env]).toEqual([undefined, undefined, undefined]);
    expect(all[i + 1]!.name).toBe(first);
    expect(all.findIndex((s) => JSON.stringify(s).includes("steps.infra.outputs"))).toBe(i + 1);
  });

  it("finds its earlier plan comment by the App's bot account", async () => {
    const comment = (await steps("check.yml")).find((s) => s.name === "Plan comment")!;
    expect(comment.env?.["COMMENT_AUTHOR"]).toBe("\${{ steps.infra.outputs.app-slug }}[bot]");
  });
});

describe("infra-apply-turn.sh", () => {
  const [a, b, c, other] = ["a", "b", "c", "f"].map((x) => x.repeat(40)) as [string, string, string, string];
  const script = fileURLToPath(new URL("../.github/scripts/infra-apply-turn.sh", import.meta.url));
  /** main is a, b, c in that order; `other` is no longer on it. `gh` answers from that history. */
  async function turn(sha: string, applied: string | null, args: string[] = [], main = c) {
    const dir = await mkdtemp(join(tmpdir(), "turn-"));
    try {
      await writeFile(join(dir, "gh"), `#!/usr/bin/env node
const args = process.argv.slice(2), line = "abc", at = (s) => line.indexOf(s[0]);
const path = args.find((x) => x.startsWith("repos/")), rest = path.split("/").slice(3).join("/");
if (args.includes("-X")) { require("fs").appendFileSync(${JSON.stringify(join(dir, "writes"))}, args.filter((x) => x !== "--silent").join(" ") + "\\n"); process.exit(0); }
if (rest === "git/ref/heads/main") console.log(${JSON.stringify(main)});
else if (rest === "git/matching-refs/infra/applied") console.log(${JSON.stringify(applied ?? "")});
else {
  const [from, to] = rest.replace(/^compare\\//, "").split("?")[0].split("...");
  console.log(from === to ? "identical" : at(from) < 0 || at(to) < 0 ? "diverged" : at(to) > at(from) ? "ahead" : "behind");
}
`, { mode: 0o755 });
      let ok = true, out = "";
      try {
        out = execFileSync("bash", [script, sha, ...args], { encoding: "utf8", stdio: "pipe", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, INFRA_REPO: "example/infra" } });
      } catch (e) { ok = false; out = String((e as { stdout: string }).stdout); }
      return { ok, out, writes: await readFile(join(dir, "writes"), "utf8").catch(() => "") };
    } finally { await rm(dir, { recursive: true, force: true }); }
  }

  it("lets a run that waited apply its own commit, although main has moved on", async () => {
    expect(await turn(b, a)).toMatchObject({ ok: true, writes: "" });
    expect(await turn(c, b)).toMatchObject({ ok: true });
    expect(await turn(b, b)).toMatchObject({ ok: true }); // A failed run, run again before the next one.
  });

  it("never goes back to an older commit than the last applied one", async () => {
    const r = await turn(a, b, ["record"]);
    expect(r).toMatchObject({ ok: false, writes: "" });
    expect(r.out).toContain("newer commit was already applied");
  });

  it("refuses a commit that is not on main, and, with nothing recorded yet, any but the newest", async () => {
    expect((await turn(other, a)).out).toContain("not on infra's main");
    expect(await turn(b, null)).toMatchObject({ ok: false });
    expect(await turn(c, null)).toMatchObject({ ok: true });
  });

  it("after main was rewritten, starts again from its newest commit only", async () => {
    expect(await turn(c, other)).toMatchObject({ ok: true });
    expect(await turn(b, other)).toMatchObject({ ok: false });
  });

  it("records the commit before it is applied", async () => {
    expect((await turn(c, null, ["record"])).writes).toBe(`api -X POST repos/example/infra/git/refs -f ref=refs/infra/applied -f sha=${c}\n`);
    expect((await turn(c, b, ["record"])).writes).toBe(`api -X PATCH repos/example/infra/git/refs/infra/applied -f sha=${c} -F force=true\n`);
    expect((await turn(c, c, ["record"])).writes).toBe("");
  });
});
