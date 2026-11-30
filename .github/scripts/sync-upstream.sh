#!/usr/bin/env bash
set -euo pipefail

: "${UPSTREAM_REPOSITORY:=muyuewang/qq-farm-bot-404}"
: "${GITHUB_OUTPUT:?This script must run in GitHub Actions}"

git config user.name 'github-actions[bot]'
git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
git remote add upstream "https://github.com/${UPSTREAM_REPOSITORY}.git"
# Upstream is strictly read-only; only origin (the fork) may receive a push.
git remote set-url --push upstream DISABLED
git fetch --no-tags upstream main

before=$(git rev-parse HEAD)
if ! git merge --no-edit upstream/main; then
  git merge --abort
  echo '::error::Upstream merge conflicted. Resolve the conflict in your fork; no changes were pushed.'
  exit 1
fi

after=$(git rev-parse HEAD)
if [[ "$before" == "$after" ]]; then
  echo 'changed=false' >> "$GITHUB_OUTPUT"
else
  # Never force-push: concurrent edits or branch protection must fail visibly.
  git push origin HEAD:refs/heads/main
  echo 'changed=true' >> "$GITHUB_OUTPUT"
fi
