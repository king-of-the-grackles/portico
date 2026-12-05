#!/usr/bin/env bash
# Production never goes backwards. The first step of the production deploy job: stops the job, before anything is
# deployed, unless <commit> is still ahead of the commit that is live now (GET <live url>/healthz, read-only). The
# plan and the approval came earlier, and production may have moved since: a newer commit went out meanwhile, or an
# old run was started again. Needs the full git history (fetch-depth: 0).
#
#   still-ahead.sh <commit> [live url, default https://app.portico.chat]
#
# Goes on when the live commit is an ancestor of <commit> and not <commit> itself. Stops when it is <commit>, when it
# is any other commit of this repository (newer, or on another line), and when it can't be read or isn't in this
# repository unless the plan already counted the deploy as a migration (MIGRATION=true): that is the plan's own
# careful path for an unknown live commit, with the snapshot first, and it stays open so a broken production can be
# fixed forward.
#
# Reads MIGRATION (from plan-production.sh). Writes why it stopped to $GITHUB_STEP_SUMMARY when that is set.
# AHEAD_LIVE_COMMIT, when set, stands in for the answer of /healthz (for the tests).
set -euo pipefail

target="${1:?usage: still-ahead.sh <commit> [live url]}"
live_url="${2:-https://app.portico.chat}"

if [ -n "${AHEAD_LIVE_COMMIT+x}" ]; then
  live="$AHEAD_LIVE_COMMIT"
else
  body="$(curl -fsS --max-time 10 --retry 3 --retry-delay 5 "${live_url%/}/healthz" 2>/dev/null || true)"
  live="$(jq -r '.commit // empty' <<<"$body" 2>/dev/null || true)"
fi

stop() {
  echo "Not deploying $target to production: $1" >&2
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    {
      echo "### Production deploy stopped: this commit is not ahead of what is live"
      echo "- Commit approved: \`$target\`"
      echo "- $1"
      echo "- Nothing was deployed. Production runs what it ran before this job."
    } >>"$GITHUB_STEP_SUMMARY"
  fi
  exit 1
}

target_id="$(git rev-parse --verify --quiet "$target^{commit}")" || stop "the commit is not in this repository's history."

# Whatever /healthz answered is handed to git only when it looks like a commit ID.
if [[ "$live" =~ ^[0-9a-f]{7,40}$ ]] && live_id="$(git rev-parse --verify --quiet "$live^{commit}")"; then
  if [ "$live_id" = "$target_id" ]; then
    stop "production already runs this commit."
  elif git merge-base --is-ancestor "$live_id" "$target_id"; then
    echo "The live commit $live_id is behind $target_id: going on."
    exit 0
  fi
  stop "production now runs \`$live_id\`, which is not behind this commit: it is newer, or from another line. Deploying this one would take production backwards."
fi

if [ "${MIGRATION:-}" = "true" ]; then
  echo "The live commit can't be read or is not in this repository, as the plan expected (migration=true): going on, with the snapshot first."
  exit 0
fi
stop "the commit live now can't be read or is not in this repository, and the plan was made against a known one. Run the whole run again for a new plan."
