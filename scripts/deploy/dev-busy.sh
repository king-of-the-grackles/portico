#!/usr/bin/env bash
# Refuses to put a branch on dev while another run still has work to do on dev: a branch run, or a Deploy run that
# has not finished its dev deploy, suite and plan. Read-only. The two workflows also share a concurrency group, so
# they can never deploy at the same time; this check is what keeps a branch run from being left pending in that
# group, where GitHub lets a newer pending run replace an older one. So a branch run never pushes a waiting deploy of
# main out of the queue.
#
# A Deploy run that is past dev does not count: it only waits for its production approval, or deploys there. It is
# past dev when its job DEV_JOB (the name in deploy.yml) is completed. When GitHub can't say, it counts as busy.
#
#   dev-busy.sh
#
# Fails when a run of WORKFLOWS other than this one ($GITHUB_RUN_ID) is in one of STATUSES and not past dev, and when
# GitHub does not answer. Reads: GITHUB_REPOSITORY, GITHUB_RUN_ID, GH_TOKEN, GITHUB_API_URL. BUSY_API_DIR, when set,
# stands in for GitHub: the answer for a status is read from <dir>/<status>.json and a run's jobs from
# <dir>/jobs_<run id>.json (for the tests).
set -euo pipefail

WORKFLOWS=(.github/workflows/deploy.yml .github/workflows/deploy-dev-branch.yml)
STATUSES=(in_progress queued waiting pending requested)
DEPLOY_WORKFLOW=.github/workflows/deploy.yml
DEV_JOB="Dev, browser suite and plan"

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

# True only when GitHub lists the run's dev job as completed, in the run's latest try.
past_dev() {
  local answer
  if [ -n "${BUSY_API_DIR:-}" ]; then
    answer="$(cat "$BUSY_API_DIR/jobs_$1.json" 2>/dev/null)" || return 1
  else
    answer="$(curl -fsS --max-time 20 --retry 2 --retry-delay 3 \
      -H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: 2022-11-28" \
      ${GH_TOKEN:+-H "Authorization: Bearer $GH_TOKEN"} \
      "${GITHUB_API_URL:-https://api.github.com}/repos/${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}/actions/runs/$1/jobs?filter=latest&per_page=100")" || return 1
  fi
  jq -e --arg job "$DEV_JOB" '[.jobs[]? | select(.name == $job)] | length == 1 and .[0].status == "completed"' <<<"$answer" >/dev/null 2>&1
}

workflows="$(printf '%s\n' "${WORKFLOWS[@]}" | jq -R . | jq -sc .)"
busy=""
for status in "${STATUSES[@]}"; do
  if ! answer="$(runs "$status")" || ! jq -e '.workflow_runs | type == "array"' <<<"$answer" >/dev/null 2>&1; then
    echo "GitHub did not say which runs are $status, so whether dev is free can't be told: not deploying to dev." >&2
    exit 1
  fi
  # Ids are numbers and urls are GitHub's own; a workflow's path can carry "@ref" after the file name.
  found="$(jq -r --argjson workflows "$workflows" --arg me "${GITHUB_RUN_ID:-}" --arg status "$status" --arg deploy "$DEPLOY_WORKFLOW" \
    '.workflow_runs[] | (.path // "" | split("@")[0]) as $p | select($workflows | index($p)) | select((.id | tostring) != $me)
     | "\(.id | tonumber) \(if $p == $deploy then "main" else "branch" end) run \(.id | tonumber) (\(.name // "?" | gsub("[^A-Za-z0-9 ._-]"; "")), \($status)) \(.html_url // "" | select(startswith("https://")))"' <<<"$answer")"
  while read -r id kind line; do
    [ -n "$id" ] || continue
    if [ "$kind" = "main" ] && past_dev "$id"; then
      echo "Run $id of the Deploy workflow is past dev ($status): it does not keep dev."
      continue
    fi
    busy="$busy$line"$'\n'
  done <<<"$found"
done

if [ -n "$busy" ]; then
  message="Dev is in use by another deploy. Not deploying to dev; start this again when it has finished there."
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
echo "No other run has work left on dev: dev is free."
