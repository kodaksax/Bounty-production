#!/usr/bin/env bash
# Fails unless "CI - Tests and Linting" (.github/workflows/ci.yml) has a
# successful run for exactly this commit. Used by workflows that ship to
# users (production OTA updates, store builds), which run on dispatch and
# could otherwise publish code CI never passed.
#
# A run's conclusion is success only when every job passed, including Test
# Summary. A PR run counts: its head_sha is the PR's head commit, which is
# what you get when you dispatch from that branch.
#
# Usage: GH_TOKEN=... GITHUB_REPOSITORY=owner/repo require-ci-success.sh <sha>
# Needs `actions: read`.
set -euo pipefail

sha="${1:?usage: require-ci-success.sh <commit sha>}"
repo="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}"

runs=$(gh api "repos/$repo/actions/workflows/ci.yml/runs?head_sha=$sha&per_page=20" \
  --jq '.workflow_runs[] | "\(.id) \(.event) \(.status) \(.conclusion // "-")"')

if [ -z "$runs" ]; then
  echo "::error::CI has never run on $sha. Open a PR for this branch or dispatch 'CI - Tests and Linting' on it, wait for it to pass, then retry."
  exit 1
fi

echo "CI runs for $sha (id event status conclusion):"
echo "$runs"

if echo "$runs" | awk '$3 == "completed" && $4 == "success" { found = 1 } END { exit !found }'; then
  echo "OK: CI passed on $sha."
  exit 0
fi

if echo "$runs" | awk '$3 != "completed" { found = 1 } END { exit !found }'; then
  echo "::error::CI is still running on $sha. Wait for it to pass, then retry."
else
  echo "::error::CI did not pass on $sha. Fix the failures (see the runs above) before shipping this commit."
fi
exit 1
