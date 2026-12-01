# snapshot: `snapshot.json` on the snapshot branch

The droplet snapshot lists every droplet in the DigitalOcean account, with or without a droplet file, for the staff UI. The tool writes it as `snapshot.json` at the root of a dedicated branch of the infra repo: `account.yaml` `github.snapshot_branch`, default `snapshot`.

## Files

- `index.ts`: the `Snapshot` types and pure functions (`buildSnapshot`, `renderSnapshot`, `parseSnapshot`, `sameDroplets`). It has no Node-only imports, so the UI can import it.
- `write.ts`: `SnapshotOnlyClient`, `snapshotClient` and `writeSnapshot`. Node-only; the engine imports it.

## What is written

`{ version: 1, taken_at, infra_commit, droplets: [...] }`. Each droplet has `id`, `name`, `region`, `private_ipv4`, `public_ipv4`, `size`, sorted `tags`, and `managed` (a droplet file has its name). Droplets are sorted by name, then id. There are no secrets.

## When

- `apply` writes it after a run that passed. `drift` writes it whenever it observed the droplets. `check` never writes it.
- `writeSnapshot` reads the file first and commits only when `droplets` changed. `taken_at` and `infra_commit` don't count, so a daily drift with no change makes no commit.
- A file that isn't a valid version-1 snapshot (bad JSON, another version, no `droplets` array) counts as changed and is overwritten.
- The commit message gives counts only, e.g. `Update the droplet snapshot: 3 droplet(s), 1 with no file`.
- A drift that observed the droplets before an apply created some can finish after it and overwrite the apply's newer snapshot. It heals itself on the next drift or passing apply (within a day).
- A failure throws, with secrets redacted: an `ApiError` (status kept) for HTTP errors, or another error (network, missing `INFRA_GH_TOKEN`, a refused request). The caller must catch every error and turn it into a warning; it never fails the run.

## The snapshot-only client

Drift may not write, with two narrow exceptions. This is the second. `writeSnapshot` sends every request through `SnapshotOnlyClient`, built with `INFRA_GH_TOKEN`. It writes whatever `ctx.allowWrites` says, and permits exactly these requests (`<file>` is `/repos/<infra_repo>/contents/snapshot.json`):

| Request | Must hold |
|---|---|
| `GET <file>` | the query is exactly `{ ref: <snapshot branch> }`; no body |
| `PUT <file>` | no query; body keys are a subset of `message`, `content`, `branch`, `sha`; `message`, `content` and `branch` are present; `branch` is the snapshot branch; `content` is base64; `sha` is a string if present |

Every other method, path, query or body throws `SnapshotNotAllowedError` before `fetch` is called. The constructor also refuses a repo that isn't `owner/name` and a branch that is `main`, `master` or the ssh-config branch in any case, or that starts with `refs/` or `heads/` (`snapshotBranchProblem` in `src/core/values.ts`; the loader rejects the same names in `account.yaml` with `snapshot-branch`).

## One-time setup: create the branch

The contents API can't create a branch, and the client may not touch refs, so an admin creates the branch once. Until then, the PUT gets a 404 and the run warns "create the snapshot branch once". Run this from a clone of the infra repo (the same command as "One-time setup of the snapshot branch" in the root [README](../../README.md#workflows)):

```sh
git push origin "$(git commit-tree "$(git hash-object -t tree /dev/null)" -m 'Droplet snapshot branch')":refs/heads/snapshot
```

Use the `github.snapshot_branch` name if you changed it. A push to that branch fires no infra workflow, because they trigger only on PRs and on `main`.
