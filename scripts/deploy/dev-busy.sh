#!/usr/bin/env bash
# Refuses to put a branch on dev while another run that deploys to dev is going, queued, or waiting for its approval.
# Read-only. The two workflows also share a concurrency group, so they can never deploy at the same time; this check
# is what keeps a branch run from being left pending in that group, where GitHub lets a newer pending run replace an
# older one. So a branch run never pushes a waiting deploy of main out of the queue.
#
#   dev-busy.sh
#
# Fails when a run of WORKFLOWS other than this one ($GITHUB_RUN_ID) is in one of STATUSES, and when GitHub does not
# answer. Reads: GITHUB_REPOSITORY, GITHUB_RUN_ID, GH_TOKEN, GITHUB_API_URL. BUSY_API_DIR, when set, stands in for
# GitHub: the answer for a status is read from <dir>/<status>.json (for the tests).
set -euo pipefail

WORKFLOWS=(.github/workflows/deploy.yml .github/workflows/deploy-dev-branch.yml)
STATUSES=(in_progress queued waiting pending requested)

runs() {
  if [ -n "${BUSY_API_DIR:-}" ]; then
    cat "$BUSY_API_DIR/$1.json" 2>/dev/null
  else
    curl -fsS --max-time 20 --retry 2 --retry-delay 3 \
      -H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: 2022-11-28" \
      ${GH_TOKEN:+-H "Authorization: Bearer $GH_TOKEN"} \
      "${GITHUB_API_URL:-https://api.github.com}/repos/${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}/actions/runs?status=$1&per_page=100"
  fi
}

workflows="$(printf '%s\n' "${WORKFLOWS[@]}" | jq -R . | jq -sc .)"
busy=""
for status in "${STATUSES[@]}"; do
  if ! answer="$(runs "$status")" || ! jq -e '.workflow_runs | type == "array"' <<<"$answer" >/dev/null 2>&1; then
    echo "GitHub did not say which runs are $status, so whether dev is free can't be told: not deploying to dev." >&2
    exit 1
  fi
  # Ids are numbers and urls are GitHub's own; a workflow's path can carry "@ref" after the file name.
  found="$(jq -r --argjson workflows "$workflows" --arg me "${GITHUB_RUN_ID:-}" --arg status "$status" \
    '.workflow_runs[] | select((.path // "" | split("@")[0]) as $p | $workflows | index($p)) | select((.id | tostring) != $me)
     | "run \(.id | tonumber) (\(.name // "?" | gsub("[^A-Za-z0-9 ._-]"; "")), \($status)) \(.html_url // "" | select(startswith("https://")))"' <<<"$answer")"
  if [ -n "$found" ]; then busy="$busy$found"$'\n'; fi
done

if [ -n "$busy" ]; then
  message="Dev is in use by another deploy, or one is waiting for its approval. Not deploying to dev; start this again when it has finished."
  { echo "$message"; printf '%s' "$busy"; } >&2
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    {
      echo "### Branch not put on dev: dev is in use"
      echo "$message"
      echo
      printf '%s' "$busy" | sed 's/^/- /'
    } >>"$GITHUB_STEP_SUMMARY"
  fi
  exit 1
fi
echo "No other deploy is running, queued or waiting: dev is free."
