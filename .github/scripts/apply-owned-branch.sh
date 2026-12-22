#!/usr/bin/env bash
# Fails when infra pull request <pr> targets a branch that only apply writes to.
#
#   apply-owned-branch.sh <pr>
#
# infra has no branch protection, so this check is the guard: a pull request into ssh-config,
# snapshot or monitoring-state would let a person edit what apply publishes or trusts as state.
# The dispatch payload carries only the base commit, not its branch name, so the base branch is read
# from the GitHub API. Needs GH_TOKEN (read access to the infra repo). INFRA_REPO defaults to
# Lascade-Co/infra. This check is advisory: when the API read fails (for example the token cannot read
# pull requests) or returns nothing, it prints a warning that the check was skipped and exits 0, so
# it never blocks every infra PR. Only a confirmed apply-owned base fails. The token is never printed.
# The list below must equal APPLY_OWNED_BRANCHES in src/core/constants.ts (a test compares them).
set -euo pipefail

APPLY_OWNED_BRANCHES=(ssh-config snapshot monitoring-state)

pr=${1:?usage: apply-owned-branch.sh <pr>}
repo=${INFRA_REPO:-Lascade-Co/infra}
[[ "$pr" =~ ^[1-9][0-9]{0,8}$ ]] || { echo "::error::pr must be a pull request number"; exit 1; }

skip() { echo "::warning::The apply-owned base branch check was skipped: the base branch of pull request #$pr could not be read."; exit 0; }
base=$(gh api "repos/$repo/pulls/$pr" --jq .base.ref 2>/dev/null) || skip
[ -n "$base" ] && [ "$base" != null ] || skip

lower=$(printf '%s' "$base" | tr '[:upper:]' '[:lower:]')
for owned in "${APPLY_OWNED_BRANCHES[@]}"; do
  if [ "$lower" = "$owned" ]; then
    echo "::error::Pull request #$pr targets the branch $base, which only apply writes to. Close it and change main instead."
    exit 1
  fi
done
echo "The base branch is not apply-owned."
