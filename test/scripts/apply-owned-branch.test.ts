// The PR check that fails a pull request into a branch only apply writes. Runs the real script
// against a stub `gh` that prints the base ref it is told to, so no GitHub call is made.

import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APPLY_OWNED_BRANCHES, MONITORING_STATE_BRANCH } from "../../src/core/constants.js";

const script = fileURLToPath(new URL("../../.github/scripts/apply-owned-branch.sh", import.meta.url));
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "owned-branch-"));
  // The stub records its arguments and prints $STUB_BASE.
  writeFileSync(join(dir, "gh"), '#!/bin/sh\necho "$@" > "$STUB_ARGS"\n[ -z "$STUB_FAIL" ] || { echo "secret-token-value" >&2; exit 1; }\nprintf "%s\\n" "$STUB_BASE"\n');
  chmodSync(join(dir, "gh"), 0o755);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(pr: string, base: string, fail = "") {
  const args = join(dir, "args");
  rmSync(args, { force: true });
  const r = spawnSync("bash", [script, pr], {
    encoding: "utf8",
    env: { PATH: `${dir}:${process.env["PATH"] ?? ""}`, STUB_BASE: base, STUB_FAIL: fail, STUB_ARGS: args, INFRA_REPO: "example/infra" },
  });
  return { code: r.status, out: r.stdout + r.stderr, args: (() => { try { return readFileSync(args, "utf8"); } catch { return ""; } })() };
}

describe("apply-owned-branch.sh", () => {
  it.each(["monitoring-state", "ssh-config", "snapshot", "Snapshot"])("fails a PR whose base is %s, naming the branch", (base) => {
    const r = run("12", base);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`::error::`);
    expect(r.out).toContain(base);
  });

  it.each(["main", "feature/monitoring-state", "snapshot-2"])("passes a PR into %s", (base) => {
    expect(run("12", base).code).toBe(0);
  });

  it("reads the base ref of the pull request from the infra repo API", () => {
    const r = run("34", "main");
    expect(r.args).toContain("repos/example/infra/pulls/34");
    expect(r.args).toContain(".base.ref");
  });

  it("rejects a pr that is not a number before calling gh", () => {
    const r = run("12; echo", "main");
    expect(r.code).toBe(1);
    expect(r.args).toBe("");
  });

  it("warns and skips, exiting 0, when the API read fails, without echoing gh's error output", () => {
    const r = run("12", "", "1");
    expect(r.code).toBe(0);
    expect(r.out).toContain("::warning::");
    expect(r.out).toContain("skipped");
    expect(r.out).not.toContain("::error::");
    expect(r.out).not.toContain("secret-token-value");
  });

  it.each(["", "null"])("warns and skips when the API returns %j as the base", (base) => {
    const r = run("12", base);
    expect(r.code).toBe(0);
    expect(r.out).toContain("::warning::");
  });

  it("still fails a confirmed apply-owned base", () => {
    expect(run("12", "snapshot").code).toBe(1);
  });

  it("keeps the script's list equal to APPLY_OWNED_BRANCHES", () => {
    const text = readFileSync(script, "utf8");
    const m = /^APPLY_OWNED_BRANCHES=\(([^)]*)\)$/m.exec(text);
    expect(m).not.toBeNull();
    expect(m![1]!.trim().split(/\s+/)).toEqual([...APPLY_OWNED_BRANCHES]);
    expect(APPLY_OWNED_BRANCHES).toContain(MONITORING_STATE_BRANCH);
  });
});
