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
#   - no job of an earlier try of the run asked in that environment at all: GitHub's review history carries no time
#     and no try, so an approval there could be the earlier try's. Such a run stops, and a new run is needed;
#   - every approval of that environment in the run's review history is by a person: a user, not a bot or an app,
#     so not the run's own token either;
#   - there are as many of them as jobs of this try that got through that environment (the deploy job too, when
#     it has to take the same one): what GitHub records for each job is its deployment, whose statuses say
#     whether it got past 'waiting'.
#
# Reads: MIGRATION, APPROVAL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GH_TOKEN, GITHUB_API_URL.
# APPROVAL_API_DIR, when set, stands in for GitHub: the answer to GET /repos/<repo>/<path> is read from
# <dir>/<path without its query, with / as _>.json (for the tests).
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
    local file="${1%%\?*}"
    cat "$APPROVAL_API_DIR/${file//\//_}.json" 2>/dev/null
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

# Every job in every try of the run. Only this try's may have asked in the gate's environment.
jobs="$(ask "$run/jobs?filter=all&per_page=100" \
  'if (.jobs | length) == .total_count then [.jobs[] | select(.conclusion != "skipped") | "\(.id):\(.run_attempt)"] | join(" ") else empty end')"
[[ " $jobs " == *" $job:${GITHUB_RUN_ATTEMPT:-none} "* ]] || stop "GitHub did not list the jobs of every try of this run."
through=0
for id in $jobs; do
  deployment="$(ask "check-runs/${id%:*}" --arg gate "$gate" 'if (.id | type) != "number" then empty elif .deployment.environment == $gate then .deployment.id else "elsewhere" end')"
  [ "$deployment" != "elsewhere" ] || continue
  [ "${id#*:}" = "$GITHUB_RUN_ATTEMPT" ] || stop "an earlier try of this run already asked in '$gate' (job ${id%:*}), or GitHub did not say where that job ran, and the review history does not say which try an approval was for. Start a new run."
  state="$(ask "deployments/${deployment:-none}/statuses?per_page=100" \
    'if type == "array" and length > 0 then all(.[]; .state == "waiting" or .state == "error") else empty end')"
  [ -n "$state" ] || stop "GitHub did not say whether the job ${id%:*} of this try got through '$gate'."
  [ "$state" = "true" ] || through=$((through + 1))
done

IFS=$'\t' read -r approvals people by < <(ask "$run/approvals" --arg gate "$gate" \
  '[.[] | select(.state == "approved" and any(.environments[]?; .name == $gate))]
   | [length, (map(select(.user.type == "User" and ((.user.login // "") | test("\\[bot\\]$") | not))) | length),
      (map(.user.login // "nobody") | unique | join(", "))] | @tsv') || true
[[ "${people:-0}" =~ ^[1-9][0-9]*$ ]] || stop "the run's review history has no approval by a person for the environment '$gate', or GitHub did not answer."
[ "$approvals" = "$people" ] || stop "the run's review history has an approval of '$gate' that is not by a person ($by)."
[ "$approvals" = "$through" ] || stop "jobs got through '$gate' $through time(s) in this try and the review history has $approvals approval(s) by a person: one is needed for each. Start a new run."
echo "Approved by $by in the environment '$gate', in this try of the run."
