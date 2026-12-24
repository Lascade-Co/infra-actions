#!/usr/bin/env bash
# Fails unless <sha> may be applied now.
#
#   infra-apply-turn.sh <sha> [record]
#
# Applies run one at a time, in the order of the merges, and each applies its own commit even when main has moved on
# while it waited: the next run brings the next merge. What must never happen is going back, as when somebody re-runs an
# old failed run. So the last applied commit is kept in infra as the ref refs/infra/applied (no branch, so it shows
# nowhere and starts no workflow), and a commit older than that is refused. "record" sets it, right before the apply
# writes anything.
# Needs GH_TOKEN (contents: write on the infra repo with "record", else read). INFRA_REPO defaults to Lascade-Co/infra.
# Prints shas only, never commit subjects.
set -euo pipefail

sha=${1:?usage: infra-apply-turn.sh <sha> [record]}
mode=${2:-check}
repo=${INFRA_REPO:-Lascade-Co/infra}
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "::error::sha must be 40 lowercase hex characters"; exit 1; }
[[ "$mode" = check || "$mode" = record ]] || { echo "::error::the second argument must be \"record\""; exit 1; }

# Where commit $2 is from commit $1: identical, ahead, behind or diverged.
from() {
  if [ "$1" = "$2" ]; then echo identical; else gh api "repos/$repo/compare/$1...$2?per_page=1" --jq .status; fi
}

main=$(gh api "repos/$repo/git/ref/heads/main" --jq .object.sha)
case "$(from "$sha" "$main")" in
  identical | ahead) ;;
  *) echo "::error::The commit $sha is not on infra's main ($main); nothing applied."; exit 1 ;;
esac

# Every ref that starts with this name, so none is an empty list and not an error.
applied=$(gh api "repos/$repo/git/matching-refs/infra/applied" --jq '.[] | select(.ref == "refs/infra/applied") | .object.sha')
if [ -n "$applied" ]; then place=$(from "$applied" "$sha"); else place=none; fi
case "$place" in
  identical | ahead) ;;
  behind)
    echo "::error::A newer commit was already applied ($applied), and it includes $sha; nothing applied. To apply again, start apply.yml by hand with the head of infra's main ($main)."
    exit 1 ;;
  *)
    # Nothing recorded yet, or main was rewritten: only its newest commit is certain not to go back.
    if [ "$sha" != "$main" ]; then
      echo "::error::The last applied commit is ${applied:-not recorded yet}, so only the head of infra's main ($main) can be applied, not $sha; nothing applied."
      exit 1
    fi ;;
esac

if [ "$mode" = record ] && [ "$applied" != "$sha" ]; then
  if [ -n "$applied" ]; then
    gh api -X PATCH "repos/$repo/git/refs/infra/applied" -f "sha=$sha" -F force=true --silent
  else
    gh api -X POST "repos/$repo/git/refs" -f ref=refs/infra/applied -f "sha=$sha" --silent
  fi
fi
echo "It is this commit's turn (infra's main is at $main)."
