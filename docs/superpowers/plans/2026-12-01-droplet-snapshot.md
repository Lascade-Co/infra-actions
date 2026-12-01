# Droplet Snapshot Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `apply` and `drift` write a snapshot of every DigitalOcean droplet (`snapshot.json`) to a
dedicated branch of `infra`, and both workflows then ask Cloudflare Pages to rebuild the Infra UI.

**Architecture:**
- A new module, `src/snapshot/`, does three things:
  - turns the droplets the run already observed into a stable `Snapshot`;
  - compares it with the file on the branch;
  - writes it only when the droplets changed.
- It writes through `SnapshotOnlyClient`, a client that permits exactly the contents-API GET and PUT
  of `snapshot.json` on the snapshot branch. That client is drift's second narrow write exception.
- The engine calls the module after plan and apply, never in `check`. A failed write is a warning and
  never fails the run.
- The workflows call the Pages deploy hook in a separate step that can't fail the job.

**Tech Stack:** TypeScript (Node ≥ 22, ESM), vitest, GitHub REST contents API, GitHub Actions (sealed).

**Spec:** `docs/superpowers/specs/2026-12-01-infra-ui-design.md`. Read the sections "Tool change: droplet snapshot", "Build and hosting" (Data refresh, Drift refresh) and "Anti-goals".

## Global Constraints

- **Public repo.**
  - Fake names only in code, tests, fixtures and docs (`example.com`, `example-org/infra`, `10.0.0.x`, `203.0.113.x`).
  - No real hostnames, IPs or account ids.
- **Sealed workflows** (`CLAUDE.md`):
  - every job starts with the seal action and ends with `seal-upload` (`if: always()`);
  - actions are pinned to a full SHA;
  - shell is `seal-bash-e {0}`;
  - secrets only in a step's `env:`, never expanded into `run:` text;
  - no `pull_request_target`.
- **Logs and Telegram print counts only.** No droplet names, IPs or the hook URL.
- **`check` never writes the snapshot.**
- `drift` writes nothing except `snapshot.json` on the snapshot branch.
- **Snapshot file:** `snapshot.json` at the branch root. Branch: `account.yaml` `github.snapshot_branch`, optional, default `"snapshot"`.
- **Commit only when the droplets changed.** Compare `droplets` only, never `taken_at` or `infra_commit`.
- **Apply writes the snapshot only when the run passed** (`reportPassed(report)` after apply). Drift writes whenever the droplets were observed.
- **A snapshot or hook failure never fails a run or a job.**
- The deploy hook secret is **`UI_DEPLOY_HOOK`**. When it's unset, the step is a no-op.
- **No new npm dependencies.**

## Review Focus

1. **Snapshot branch doesn't exist yet** (first runs, before the admin creates it). Expect a warning,
   `snapshot-not-written`, with "create the snapshot branch once (README)". The run still passes. Test
   in Task 4.
2. **Same droplets, different order** (DO returns another order, or tags in another order). Expect no
   commit. Test in Task 2 (`buildSnapshot` sorts) and Task 3 (`unchanged`).
3. **The file on the branch is not valid JSON, or has another `version`.** Expect it treated as changed
   and overwritten, with no crash. Test in Task 3.
4. **Two droplets with the same name** (a DO duplicate). Expect both kept, sorted by name then id, both
   `managed: true` when a file has that name. Test in Task 2.
5. **Apply blocked by errors, or a module failed.** Expect no snapshot write; the workflow's hook
   step still runs. Test in Task 4 (engine) and Task 5 (workflow `if:`).

---

### Task 1: `github.snapshot_branch` in account.yaml

**Files:**
- Modify: `schema/account.schema.json` (the `github.properties`)
- Modify: `src/core/model.ts:69-76` (`AccountConfig.github`)
- Modify: `src/core/loader.ts:290` (`RawAccount.github`) and `toAccount` (`github:` block ~line 313)
- Modify: `examples/infra/account.yaml` (`github:` gains `snapshot_branch: snapshot`)
- Test: `test/core/loader.test.ts`

**Interfaces:**
- Produces: `AccountConfig["github"]["snapshot_branch"]: string` (always set after load; default `"snapshot"`).

- [ ] **Step 1: Write the failing tests** in `test/core/loader.test.ts`:
  - `"github.snapshot_branch defaults to snapshot"`: the example files without the key, loaded. Expect `config.account.github.snapshot_branch === "snapshot"`.
  - `"github.snapshot_branch is read when set"`: set to `ui-snapshot`. Expect `"ui-snapshot"`.
  - `"github.snapshot_branch may not be main, master or the ssh config branch"`: values `main`, `master`, `ssh-config` (with `ssh_config_branch: ssh-config`). Each gives an error diagnostic with code `snapshot-branch` at path `github.snapshot_branch`.
- [ ] **Step 2: Run** `npx vitest run test/core/loader.test.ts`. Expected: the 3 new tests FAIL.
- [ ] **Step 3: Implement.**
  - **Schema:** `snapshot_branch: { type: "string", pattern: "^[A-Za-z0-9._/-]+$", default: "snapshot", description: "Branch of the infra repo that holds only snapshot.json (every DigitalOcean droplet), written by apply and drift for the Infra UI." }`.
  - **Model:** a field with a doc comment.
  - **Loader:** default `"snapshot"`. In `toAccount`, `ctx.err(["github","snapshot_branch"], "...", "snapshot-branch")` when the value is `main`, `master` or equals `ssh_config_branch`.
- [ ] **Step 4: Run** `npx vitest run test/core` and then `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(account): github.snapshot_branch for the droplet snapshot`.

### Task 2: Snapshot model and builder (pure)

**Files:**
- Create: `src/snapshot/index.ts` (types and pure functions in this task; the client and writer in Task 3)
- Test: `test/snapshot/snapshot.test.ts`

**Interfaces:**
- Consumes: `ObservedDroplet` (`src/core/observed.ts`).
- Produces (exported from `src/snapshot/index.ts`):

```ts
export const SNAPSHOT_FILE = "snapshot.json";
export const SNAPSHOT_VERSION = 1;
export interface SnapshotDroplet {
  id: number;
  name: string;
  region: string;
  private_ipv4: string | null;
  public_ipv4: string | null;
  size: string | null;
  tags: string[];          // sorted
  managed: boolean;        // a droplet file has this name
}
export interface Snapshot {
  version: 1;
  taken_at: string;        // ISO time of the run that wrote it (it's written only when droplets change)
  infra_commit: string | null;
  droplets: SnapshotDroplet[]; // sorted by name, then id
}
export function buildSnapshot(observed: readonly ObservedDroplet[], fileNames: ReadonlySet<string>, at: { takenAt: string; infraCommit?: string }): Snapshot;
export function renderSnapshot(s: Snapshot): string;            // JSON.stringify(s, null, 2) + "\n"
export function parseSnapshot(text: string): Snapshot | undefined; // undefined when not JSON or version !== 1
export function sameDroplets(a: Snapshot, b: Snapshot): boolean;
```

- [ ] **Step 1: Write the failing tests** in `test/snapshot/snapshot.test.ts`. Use `observedDroplet` from `test/helpers.ts`.
  - `"maps observed droplets to snake_case fields, null for missing IPs and size"`:
    - one droplet with `privateIpv4: "10.0.0.11"`, `publicIpv4: "203.0.113.11"` and `sizeSlug: "s-1vcpu-1gb"`, expecting those values;
    - one with none of them, expecting `null`s.
  - `"sorts droplets by name then id, and tags alphabetically"`: input `[b(id 2), a(id 9), a(id 3)]` with tags `["z","a"]`. Expect names `a,a,b`, ids `3,9,2`, and tags `["a","z"]`.
  - `"marks managed from the file names, duplicates included"`: two droplets named `shop.example.com`, `fileNames = {"shop.example.com"}`. Expect both `managed: true`; a third, `build-box`, gets `managed: false`.
  - `"renderSnapshot then parseSnapshot round-trips"`: `parseSnapshot(renderSnapshot(s))` deep-equals `s`, and the text ends with `"\n"`.
  - `"parseSnapshot rejects non-JSON and other versions"`: `"not json"` and `'{"version":2,"droplets":[]}'` give `undefined`.
  - `"sameDroplets ignores taken_at and infra_commit"`: the same droplets with a different `taken_at` give `true`; changing one droplet's `public_ipv4` gives `false`.
- [ ] **Step 2: Run** `npx vitest run test/snapshot`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** the four functions. `sameDroplets` compares `JSON.stringify(a.droplets) === JSON.stringify(b.droplets)`, which is safe because `buildSnapshot` fixes the key order and sorting.
- [ ] **Step 4: Run** `npx vitest run test/snapshot`. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(snapshot): snapshot model and builder`.

### Task 3: `SnapshotOnlyClient` and `writeSnapshot`

**Files:**
- Modify: `src/snapshot/index.ts`
- Modify: `src/sshconfig/index.ts`: export the existing `githubHeaders` and `encodePath` (rename nothing) so snapshot reuses them
- Create: `src/snapshot/README.md` (what is written, when, the client's rules, the one-time branch setup)
- Test: `test/snapshot/client.test.ts`, `test/snapshot/write.test.ts`

**Interfaces:**
- Consumes: Task 1 `account.github.snapshot_branch`; Task 2 `Snapshot`, `renderSnapshot`, `parseSnapshot`, `sameDroplets`; `ApiClient`, `ApiError`, `Query` (`src/core/http.ts`); `GITHUB_API` (`src/sshconfig/index.ts`); `RunContext` (`src/core/plan.ts`).
- Produces:

```ts
export class SnapshotNotAllowedError extends Error {}   // message: `${method} ${path} refused: snapshot-only client (${why})`
export class SnapshotOnlyClient extends ApiClient {
  constructor(inner: ApiClient, allowed: { repo: string; branch: string });
}
export function snapshotClient(ctx: RunContext): SnapshotOnlyClient; // INFRA_GH_TOKEN, writes regardless of ctx.allowWrites
export interface SnapshotWriteResult { written: boolean; reason: "unchanged" | "created" | "updated" }
export function writeSnapshot(ctx: RunContext, snapshot: Snapshot): Promise<SnapshotWriteResult>;
```

**What the client permits (and nothing else):**

| Request | Must hold |
|---|---|
| `GET /repos/<repo>/contents/snapshot.json` | `query` is exactly `{ ref: <branch> }` |
| `PUT /repos/<repo>/contents/snapshot.json` | no query; body keys ⊆ `{message, content, branch, sha}`, including `message`, `content` and `branch`; `body.branch === <branch>`; `content` is a base64 string |

It also refuses construction when `branch` is `main` or `master`. Every refusal happens before
`fetch` is called.

- [ ] **Step 1: Write the failing client tests** in `test/snapshot/client.test.ts`. Use a fetch spy that records calls and returns `200 {}`; repo `example-org/infra`, branch `snapshot`.
  - `"allows GET of snapshot.json with ref=branch and PUT with the branch in the body"`: 2 fetch calls.
  - `"refuses every other request before fetching"`, one `it.each` row per case:
    - POST, PATCH and DELETE on the file path;
    - GET of `contents/README.md`;
    - GET of `contents/snapshot.json` with `ref=main`, and with no query;
    - PUT with `branch: "main"`;
    - PUT with an extra body key `committer`;
    - PUT with a query;
    - GET of `/repos/other-org/infra/contents/snapshot.json`;
    - `POST /repos/example-org/infra/git/refs`.

    Each throws `SnapshotNotAllowedError`, and the spy has 0 calls.
  - `"refuses main and master as the branch"`: the constructor throws.
  - `"writes even when the run is read-only"`: `snapshotClient` built from a ctx with `allowWrites: false` still sends the PUT.
- [ ] **Step 2: Write the failing writer tests** in `test/snapshot/write.test.ts`, against a small fake contents API (GET returns a stored text and sha, or 404; PUT stores and returns 201).
  - `"creates the file when GET is 404"`: result `{ written: true, reason: "created" }`. The PUT body has no `sha`; `message` is `"Update the droplet snapshot: 3 droplet(s), 1 with no file"`.
  - `"updates with the current sha when droplets changed"`: `reason: "updated"`, `body.sha` is the stored sha.
  - `"writes nothing when only taken_at differs"`: `{ written: false, reason: "unchanged" }`, no PUT.
  - `"overwrites a file that isn't a valid snapshot"`: stored text `"oops"`, so `reason: "updated"`.
  - `"a PUT 404 (no snapshot branch) throws an ApiError whose message says to create the branch"`: the message contains `create the snapshot branch once`, and doesn't contain the token.
- [ ] **Step 3: Run** `npx vitest run test/snapshot`. Expected: the new tests FAIL.
- [ ] **Step 4: Implement** `SnapshotOnlyClient` (override `request`, guard, then `super.request`, modelled on `InviteOnlyClient` in `src/oneuptime/api-people.ts:235`), `snapshotClient` and `writeSnapshot`.
  - `writeSnapshot`: GET, decode base64, `parseSnapshot`, compare with `sameDroplets`, then PUT `{ message, content: base64(renderSnapshot(s)), branch, sha? }`.
  - Redact errors with `ctx.secrets.redact`.
  - Write `src/snapshot/README.md`.
- [ ] **Step 5: Run** `npx vitest run test/snapshot test/sshconfig` and then `npm run typecheck`. Expected: PASS.
- [ ] **Step 6: Commit** with `feat(snapshot): snapshot-only GitHub client and writer`.

### Task 4: Engine and registry wiring

**Files:**
- Modify: `src/registry.ts`: `Modules.snapshot?`, set in `createModules`
- Modify: `src/engine.ts`: keep the last observed droplets from `plans()`; a new step 4c before the Telegram summary (step 5); header comment updated
- Modify: `test/fakes.ts`: `FakeOptions.failSnapshot?: Error`; fake `snapshot` records `"write snapshot"` in `calls` and the snapshot it got
- Test: `test/engine.test.ts`

**Interfaces:**
- Consumes: Task 2 `buildSnapshot`, `Snapshot`; Task 3 `writeSnapshot`, `SnapshotWriteResult`.
- Produces: `Modules.snapshot?: (ctx: RunContext, snapshot: Snapshot) => Promise<SnapshotWriteResult>`, plus:
  - **stage names:** `"write snapshot"` (ok when written or unchanged) and skip reasons `"check runs never write the snapshot"` / `"the apply did not pass: snapshot not written"`;
  - **diagnostic** on failure: `{ level: "warning", code: "snapshot-not-written", message: "the droplet snapshot was not written: <redacted error>" }`, with the stage recorded as **skipped**, not failed, so `reportPassed` is unaffected.

**Rules in step 4c:**
- `fileNames` comes from `config.droplets`; `takenAt` from `now()`; `infraCommit` from `opts.infraCommit`.
- The droplets are the ones from the **last** successful `observe droplets` (after a re-plan in apply, the re-observed list).
- No observed droplets means no call.

- [ ] **Step 1: Write the failing tests** in `test/engine.test.ts`.
  - `"drift writes the snapshot with every observed droplet and the managed flag"`: `calls` includes `"write snapshot"` once. The snapshot has 5 droplets (the EXISTING list); `build-box` has `managed: false`; `infra_commit` is the `--commit` value.
  - `"check never writes the snapshot"`: no `"write snapshot"` call; stage skipped with `"check runs never write the snapshot"`.
  - `"apply writes the snapshot after a passing apply, using the re-observed droplets"`: a run that creates a droplet. The snapshot includes the new droplet.
  - `"apply with errors writes no snapshot"` (with `checkErrors`): no call; skip reason `"the apply did not pass: snapshot not written"`.
  - `"a failed snapshot write is a warning and the run still passes"`: `failSnapshot: new Error("HTTP 404 ... create the snapshot branch once")` gives a `snapshot-not-written` warning, `reportPassed(report) === true`, and the stage status `skipped`.
  - `"observe droplets failed: no snapshot call"`.
- [ ] **Step 2: Run** `npx vitest run test/engine.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** in `src/engine.ts` and `src/registry.ts` (`snapshot: (c, s) => writeSnapshot(c, s)`) and `test/fakes.ts`.
- [ ] **Step 4: Run** `npx vitest run` (whole suite; fakes changed). Expected: PASS.
- [ ] **Step 5: Commit** with `feat(engine): apply and drift write the droplet snapshot`.

### Task 5: End-to-end against the fake GitHub

**Files:**
- Modify: `test/e2e.test.ts`. `fakeGitHub(repo, branch)` gains a second branch, `snapshotBranch`, with contents GET and PUT (stored text plus sha). All non-GET calls still go to `writes`.
- Test: `test/e2e.test.ts`

- [ ] **Step 1: Write the failing tests** in `test/e2e.test.ts`.
  - `"apply writes snapshot.json once; a second apply writes nothing to it"`: after the first apply, `gh.snapshot()` parses to 4 droplets, all `managed`. After the second apply, the `writes` entries matching `PUT .*/contents/snapshot.json` stay at 1.
  - `"drift writes the snapshot only when a hand-made droplet appeared"`: apply, then add `doDroplet(15, "build-box")` to the fake DO, then drift. There's exactly one new snapshot PUT, and `build-box` is `managed: false`. A second drift makes no PUT.
  - `"check writes no snapshot"`: no snapshot PUT.
  - `"no snapshot branch: apply passes with a snapshot-not-written warning"`: the fake built with `snapshotBranch: undefined`, so PUT returns 404.
  - Update the existing `writes()` expectations at the lines that assert `github: 0` for check and for a blocked apply. They stay 0 (no snapshot attempt in either case), so assert that explicitly.
- [ ] **Step 2: Run** `npx vitest run test/e2e.test.ts`. Expected: the new tests FAIL until the fake supports the branch.
- [ ] **Step 3: Implement** the fake's snapshot branch routes.
- [ ] **Step 4: Run** `npx vitest run`. Expected: PASS.
- [ ] **Step 5: Commit** with `test(e2e): droplet snapshot through apply, drift and check`.

### Task 6: Workflows call the Pages deploy hook

**Files:**
- Create: `.github/scripts/ui-deploy-hook.sh`
- Modify: `.github/workflows/apply.yml`: add `id: fetch` to "Fetch the commit", and a new step after "Apply", before "Remove the checkouts and the reports"
- Modify: `.github/workflows/drift.yml`: a new step after "Drift", before "Remove the checkout and the reports"
- Test: `test/workflows.test.ts`

**Interfaces:**
- **Step name** (both workflows): `"Refresh the Infra UI"`.
  - `env: { UI_DEPLOY_HOOK: "${{ secrets.UI_DEPLOY_HOOK }}" }` and no other env.
  - `continue-on-error: true`; `run: .github/scripts/ui-deploy-hook.sh`.
- **`if:`:** apply `always() && steps.fetch.outcome == 'success'`; drift `always() && steps.head.outputs.ready == 'true'`.
- **Script behaviour:**
  - empty `UI_DEPLOY_HOOK`: print `::notice::No UI deploy hook set: the Infra UI is not rebuilt.` and exit 0;
  - otherwise `curl -fsS -X POST --max-time 20 -o /dev/null "$UI_DEPLOY_HOOK"`; on success print `Infra UI rebuild requested.`; on failure print `::warning::The Infra UI rebuild could not be requested.` and exit 0.
  - Never echo the URL, never use `set -x`.

- [ ] **Step 1: Write the failing tests** in `test/workflows.test.ts`.
  - `describe("apply.yml")`, `"requests the Infra UI rebuild after Apply whatever the outcome, once the commit was fetched"`:
    - the step's index is `names.indexOf("Apply") + 1`;
    - `if === "always() && steps.fetch.outcome == 'success'"`;
    - "Fetch the commit" has `id: fetch`;
    - `secretsOf(step)` equals `["${{ secrets.UI_DEPLOY_HOOK }}"]`;
    - `continue-on-error === true`.

    Extend the `Step` interface with `id?: string` and `"continue-on-error"?: boolean`.
  - `describe("drift.yml")`, `"requests the Infra UI rebuild after Drift"`: index `names.indexOf("Drift") + 1`, `if === "always() && steps.head.outputs.ready == 'true'"`, the same secret and `continue-on-error`.
  - `describe("check.yml")`, `"never refreshes the Infra UI"`: the file text doesn't contain `UI_DEPLOY_HOOK`.
  - `describe("ui-deploy-hook.sh")`, `"never prints the hook URL"`: the script text has no `set -x`, and no `echo`/`printf` line containing `UI_DEPLOY_HOOK`. It contains `exit 0` after the warning, and `--max-time`.
- [ ] **Step 2: Run** `npx vitest run test/workflows.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the script (`#!/usr/bin/env bash`, executable bit) and both workflow steps. The existing tests must still pass: the second head check stays at `Apply - 1`, and the last step is still `seal-upload`.
- [ ] **Step 4: Run** `npx vitest run test/workflows.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** with `ci: apply and drift request the Infra UI rebuild`. Don't push: `test.yml` runs on push, which is fine for this public repo, but pushing is the user's call.

### Task 7: README

**Files:**
- Modify: `README.md`, in these sections:
  - **Commands:** the drift line gains "and writes the droplet snapshot".
  - **Environment variables:** the `INFRA_GH_TOKEN` row becomes "sshconfig, snapshot, drift", and "the ssh-config and snapshot branches".
  - **Modules:** a new row, `snapshot`.
  - **Workflows:** the apply and drift rows mention "Refresh the Infra UI" and `UI_DEPLOY_HOOK`.
  - **Safety rules:** the second exception.
  - **Profiles and account config:** `github.snapshot_branch`.
- Test: none (docs). Self-check with `grep -n "snapshot" README.md`.

- [ ] **Step 1: Write the Safety rules text** (exact):
  > The second exception: `apply` and `drift` write the droplet snapshot (`snapshot.json`, every DigitalOcean droplet's name, region, IPs, size, tags and whether it has a file) to `account.yaml` `github.snapshot_branch` through `SnapshotOnlyClient`, which permits only the contents-API GET and PUT of that one file on that one branch and refuses everything else before it is sent. It commits only when the droplets changed. `check` never writes it. A failed write is a warning and never fails the run.
- [ ] **Step 2: Add the one-time setup** (admins, once, from a clone of `infra`):
  `git push origin "$(git commit-tree "$(git hash-object -t tree /dev/null)" -m 'Droplet snapshot branch')":refs/heads/snapshot`.
  Note that pushes to that branch start no `infra` workflow, because `dispatch-check` and `dispatch-apply` only run on PRs and `main`.
- [ ] **Step 3: Add `UI_DEPLOY_HOOK`** to the workflow notes: a repository secret, the Cloudflare Pages deploy hook URL of the Infra UI's production branch; optional.
- [ ] **Step 4: Run** `npm run typecheck && npx vitest run`. Expected: PASS.
- [ ] **Step 5: Commit** with `docs: droplet snapshot and the Infra UI rebuild`.
