#!/usr/bin/env bash
# Decides whether a branch may be put on dev (.github/workflows/deploy-dev-branch.yml) without leaving dev's database
# in a state main's code can't use. It deploys nothing and changes nothing. Needs the full git history.
#
#   plan-dev-branch.sh <commit of the branch> <commit of main> [dev url, default https://dev.portico.chat]
#
# The server refuses to start on a database written by newer code than itself. So:
# - The branch lacks a change main made to MIGRATION_PATHS: refused, always. Dev's database may already be ahead of
#   the branch's code. Bring main into the branch first.
# - The branch itself changes MIGRATION_PATHS: refused, unless ALLOW_MIGRATION is 'true'. Once such a branch has run
#   on dev, main's code may not start there until the same change is in main, so the next Deploy run of main stops
#   at dev and nothing reaches production until then.
# - Otherwise it may go: the branch's database code is main's.
# Dev's data is never deleted or reset here, whatever the answer.
#
# Writes migration, reason and dev_commit to $GITHUB_OUTPUT and a section to $GITHUB_STEP_SUMMARY when those are set.
# DEV_LIVE_COMMIT, when set, stands in for the answer of dev's /healthz (for the tests).
set -euo pipefail

target="${1:?usage: plan-dev-branch.sh <commit> <main commit> [dev url]}"
main="${2:?usage: plan-dev-branch.sh <commit> <main commit> [dev url]}"
dev_url="${3:-https://dev.portico.chat}"
MIGRATION_PATHS=(server/src/migrations.ts server/src/db.ts)

if [ -n "${DEV_LIVE_COMMIT+x}" ]; then
  dev="$DEV_LIVE_COMMIT"
else
  body="$(curl -fsS --max-time 10 --retry 3 --retry-delay 5 "${dev_url%/}/healthz" 2>/dev/null || true)"
  dev="$(jq -r '.commit // empty' <<<"$body" 2>/dev/null || true)"
fi
# Whatever /healthz answered is only shown, and only when it looks like a commit ID.
[[ "$dev" =~ ^[0-9a-f]{7,40}$ ]] || dev="unknown"

refuse=""
migration=false
if ! git cat-file -e "$target^{commit}" 2>/dev/null || ! git cat-file -e "$main^{commit}" 2>/dev/null || ! base="$(git merge-base "$main" "$target")"; then
  refuse="the branch and main have no history in common, so what the branch changes can't be worked out"
  reason="$refuse"
else
  behind="$(git diff --name-only "$base" "$main" -- "${MIGRATION_PATHS[@]}" | paste -sd' ')"
  ahead="$(git diff --name-only "$base" "$target" -- "${MIGRATION_PATHS[@]}" | paste -sd' ')"
  if [ -n "$behind" ]; then
    refuse="main has changed $behind since this branch left it, so dev's database may be ahead of the branch's code and the server would refuse to start. Bring main into the branch, then run this again"
    reason="$refuse"
  elif [ -n "$ahead" ]; then
    migration=true
    reason="the branch changes $ahead, so it may change dev's database"
    if [ "${ALLOW_MIGRATION:-}" != "true" ]; then
      refuse="$reason, and allow_migration was not set. After such a deploy, main's code may refuse to start on dev until the same change is merged: the next Deploy run of main would stop at dev and nothing would reach production"
    fi
  else
    reason="the branch's database code (${MIGRATION_PATHS[*]}) is the same as main's"
  fi
fi

echo "migration=$migration: $reason"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "### Plan for dev"
    echo "- Commit of the branch: \`$target\`"
    echo "- Commit dev runs now: \`$dev\`"
    if [ -n "$refuse" ]; then
      echo "- **Refused, dev was not touched:** $refuse."
    else
      echo "- **migration=$migration**: $reason."
      if [ "$migration" = "true" ]; then
        echo "- allow_migration was set. A snapshot of dev's volume is taken first. **Until this change is in main, a Deploy run of main may fail at dev** (the server refuses a database newer than its code), and then nothing reaches production. The way back is to merge the change, or for a person to restore the snapshot."
      fi
    fi
  } >>"$GITHUB_STEP_SUMMARY"
fi
if [ -n "$refuse" ]; then
  echo "Not deploying to dev: $refuse." >&2
  exit 1
fi
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  {
    echo "migration=$migration"
    echo "reason=$reason"
    echo "dev_commit=$dev"
  } >>"$GITHUB_OUTPUT"
fi
