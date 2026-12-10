#!/usr/bin/env bash
# The deploy job's own look at the approval, before any step that holds production's token. The job's condition
# already needs the approval job; this asks GitHub what that job did, so a plan that says "migration" never deploys
# on the workflow's wiring alone. Read-only.
#
#   approved-by-person.sh <gate environment>
#
# Nothing to check only when MIGRATION is exactly 'false' and APPROVAL exactly 'none' (scripts/deploy/gate.sh).
# Otherwise all of these must hold, and anything GitHub does not answer counts as not holding:
#   - the environment still has a required reviewer;
#   - in this try of the run, the job APPROVAL_JOB started after the try did (a job GitHub carried over from an
#     earlier try started before it), succeeded, and ran in that environment: its check run names the deployment;
#   - the run's review history has an approval for that environment by a person: a user, not a bot or an app, so
#     not the run's own token either.
# GitHub's review history carries no time and no try, so the try comes from the job and the person from the history.
#
# Reads: MIGRATION, APPROVAL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GH_TOKEN, GITHUB_API_URL.
# APPROVAL_API_DIR, when set, stands in for GitHub: the answer to GET /repos/<repo>/<path> is read from
# <dir>/<path with / as _>.json (for the tests).
# shellcheck disable=SC2016  # jq reads the $names in single quotes, not the shell
set -euo pipefail

gate="${1:-}"
APPROVAL_JOB="Wait for the approval"

if [ "${MIGRATION:-}" = "false" ] && [ "${APPROVAL:-}" = "none" ]; then
  echo "No migration, and the plan asked for no approval: nothing to check."
  exit 0
fi

api() {
  if [ -n "${APPROVAL_API_DIR:-}" ]; then
    cat "$APPROVAL_API_DIR/${1//\//_}.json" 2>/dev/null
  else
    curl -fsS --max-time 20 --retry 2 --retry-delay 3 \
      -H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: 2022-11-28" \
      ${GH_TOKEN:+-H "Authorization: Bearer $GH_TOKEN"} \
      "${GITHUB_API_URL:-https://api.github.com}/repos/${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}/$1"
  fi
}
stop() {
  echo "Not deploying to production: $1" >&2
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    {
      echo "### Production deploy stopped: no approval by a person in this try of the run"
      echo "- $1"
      echo "- Nothing was deployed. Production runs what it ran before this job."
    } >>"$GITHUB_STEP_SUMMARY"
  fi
  exit 1
}
# Runs jq over GitHub's answer to one GET; empty when GitHub or jq fails.
ask() {
  local path="$1" body
  shift
  body="$(api "$path")" || return 0
  jq -r "$@" <<<"$body" 2>/dev/null || true
}

run="actions/runs/${GITHUB_RUN_ID:-none}"
try="$run/attempts/${GITHUB_RUN_ATTEMPT:-none}"
[[ "$gate" =~ ^[a-z][a-z-]*$ ]] || stop "the plan named no environment for the approval."
[ "${APPROVAL:-}" = "person" ] || stop "the plan says migration='${MIGRATION:-}' and approval='${APPROVAL:-}': a deploy that may change the database needs approval=person."

reviewer="$(ask "environments/$gate" 'any(.protection_rules[]?; .type == "required_reviewers" and ((.reviewers // []) | length > 0))')"
[ "$reviewer" = "true" ] || stop "the environment '$gate' has no required reviewer, or GitHub did not answer."

started="$(ask "$try" '.run_started_at // empty')"
[[ "$started" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$ ]] || stop "GitHub did not say when this try of the run started."
job="$(ask "$try/jobs" --arg name "$APPROVAL_JOB" --arg started "$started" \
  '[.jobs[] | select(.name == $name and .conclusion == "success" and (.started_at // "") >= $started) | .id] | if length == 1 then .[0] else empty end')"
[[ "$job" =~ ^[0-9]+$ ]] || stop "the job '$APPROVAL_JOB' did not start and succeed in this try of the run: an approval of an earlier try does not count."
where="$(ask "check-runs/$job" '.deployment.environment // empty')"
[ "$where" = "$gate" ] || stop "the job '$APPROVAL_JOB' ran in the environment '${where:-none}', not in '$gate'."

by="$(ask "$run/approvals" --arg gate "$gate" \
  '[.[] | select(.state == "approved" and .user.type == "User" and ((.user.login // "") | test("\\[bot\\]$") | not)
     and any(.environments[]?; .name == $gate)) | .user.login][0] // empty')"
[ -n "$by" ] || stop "the run's review history has no approval by a person for the environment '$gate', or GitHub did not answer."
echo "Approved by $by in the environment '$gate', in this try of the run."
