// The plan comment on an infra pull request. Runs the real script against a stub `gh`, so no GitHub call is made.

import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../../.github/scripts/pr-comment.sh", import.meta.url));
const marker = "<!-- infra-actions:plan -->";
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "pr-comment-"));
  // The stub logs its arguments, refuses the "who am I" call as GitHub does for an App, and filters $STUB_COMMENTS with the real jq.
  writeFileSync(join(dir, "gh"), `#!/bin/bash
echo "$*" >> "$STUB_LOG"
[ "$2" != user ] || exit 1
case "$*" in *--paginate*) while [ $# -gt 1 ]; do shift; [ "$1" = --jq ] && { jq -r "$2" <<<"$STUB_COMMENTS"; exit; }; done ;; *) cat >/dev/null ;; esac
`);
  chmodSync(join(dir, "gh"), 0o755);
  writeFileSync(join(dir, "report.md"), `${marker}\nplan\n`);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(comments: object[], author = "infra-bot[bot]") {
  const log = join(dir, "log");
  rmSync(log, { force: true });
  const r = spawnSync("bash", [script, "7", join(dir, "report.md"), "a".repeat(40)], {
    encoding: "utf8",
    env: { PATH: `${dir}:${process.env["PATH"] ?? ""}`, RUNNER_TEMP: dir, STUB_LOG: log, STUB_COMMENTS: JSON.stringify(comments), INFRA_REPO: "example/infra",
      COMMENT_AUTHOR: author },
  });
  return { code: r.status, out: r.stdout, calls: (() => { try { return readFileSync(log, "utf8").trim().split("\n"); } catch { return []; } })() };
}
const comment = (id: number, login: string, body = `${marker}\nold`) => ({ id, user: { login }, body });

describe("pr-comment.sh", () => {
  it("updates its own plan comment, and never someone else's that starts with the marker", () => {
    const r = run([comment(1, "someone"), comment(2, "infra-bot[bot]", "other"), comment(3, "infra-bot[bot]")]);
    expect(r).toMatchObject({ code: 0, out: "Plan comment updated.\n" });
    expect(r.calls.at(-1)).toContain("-X PATCH repos/example/infra/issues/comments/3");
  });

  it("posts a new comment when it has none", () => {
    const r = run([comment(1, "someone")]);
    expect(r).toMatchObject({ code: 0, out: "Plan comment posted.\n" });
    expect(r.calls.at(-1)).toContain("-X POST repos/example/infra/issues/7/comments");
  });

  it("refuses to run without its author, before any call", () => {
    const r = run([], "");
    expect(r.code).not.toBe(0);
    expect(r.calls).toEqual([]);
  });
});
