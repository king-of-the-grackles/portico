#!/usr/bin/env bash
# The one gate in front of production. A deploy that may change the database waits for one approval by a person, in a
# GitHub environment that has a required reviewer; every other deploy goes out with nobody asked. This script decides
# which it is, picks the environment the approval job runs in and the one the deploy job takes production's token
# from, refuses when nobody would be asked, and writes what is going out to the run's summary. It deploys nothing.
#
#   gate.sh <commit> <live commit, as plan-production.sh reported it>
#
# No approval only when MIGRATION is exactly 'false' and a visible change was recorded on dev. An approval when:
#   - MIGRATION is anything else: 'true', empty, or a plan that could not be read;
#   - a change users can see goes out with no recording: its flows could not all be named, or this run has no artifact
#     RECORDING.<flows> (the job 'dev' records the flows and uploads it);
#   - no environment could be confirmed as one that asks nobody and lets in the branch 'main' alone.
#
# The reviewed environment is the first of GATE_ENVIRONMENTS that has a required reviewer with at least one person or
# team in it; the unreviewed one is the first that GitHub describes with no reviewer rule and 'main' as its only
# branch (only main's workflow file keeps the deploy job behind the approval job). Each holds a FLY_API_TOKEN for
# production. With an approval the approval job waits in the reviewed one, and when there is none, or GitHub does not
# answer, the script fails: a job in an environment without a reviewer starts straight away, so the deploy would walk
# through unguarded. Without an approval both jobs run in the unreviewed one. The deploy job sits in the reviewed one
# only when there is no unreviewed one: GitHub then asks twice.
#
# Writes gate_environment, deploy_environment, approval ('person' or 'none') and approval_reason to $GITHUB_OUTPUT
# and a section to $GITHUB_STEP_SUMMARY when those are set. 'approval=person' is written only after the reviewed
# environment was found and the gate put there. Needs the full git history (fetch-depth: 0) to list the commits.
#
# Reads: MIGRATION, PLAN_REASON (from plan-production.sh), VISIBLE, VISIBLE_REASON, SMOKE_FLOWS, SMOKE_FLOWS_COMPLETE
# (from visible.sh),
# GITHUB_REPOSITORY, GITHUB_RUN_ID, GH_TOKEN, GITHUB_API_URL, GITHUB_SERVER_URL. GATE_API_DIR, when set, stands in
# for GitHub: the answer to GET /repos/<repo>/<path> is read from <dir>/<path with / as _>.json (for the tests).
set -euo pipefail

target="${1:?usage: gate.sh <commit> <live commit>}"
live="${2:-}"
GATE_ENVIRONMENTS=(production production-migration)
RECORDING=smoke-recording
MAX_LISTED=30
# Anything but a plain 'false' counts as true: when in doubt the summary warns, never reassures.
migration=true
[ "${MIGRATION:-}" = "false" ] && migration=false
visible=true
[ "${VISIBLE:-}" = "false" ] && visible=false

api() {
  if [ -n "${GATE_API_DIR:-}" ]; then
    cat "$GATE_API_DIR/${1//\//_}.json" 2>/dev/null
  else
    curl -fsS --max-time 20 --retry 2 --retry-delay 3 \
      -H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: 2022-11-28" \
      ${GH_TOKEN:+-H "Authorization: Bearer $GH_TOKEN"} \
      "${GITHUB_API_URL:-https://api.github.com}/repos/${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}/$1"
  fi
}

environment=""
unreviewed=""
for name in "${GATE_ENVIRONMENTS[@]}"; do
  env_json="$(api "environments/$name")" || continue
  if jq -e 'any(.protection_rules[]?; .type == "required_reviewers" and ((.reviewers // []) | length > 0))' <<<"$env_json" >/dev/null 2>&1; then
    [ -n "$environment" ] || environment="$name"
  # Only an environment GitHub described, with no reviewer rule of any kind and its own list of branches that is
  # 'main' and nothing else, is taken as one that will not ask and that only main's workflow file can reach.
  elif [ -z "$unreviewed" ] \
    && jq -e '(.protection_rules | type == "array") and all(.protection_rules[]; .type != "required_reviewers")
              and .deployment_branch_policy.custom_branch_policies == true and .deployment_branch_policy.protected_branches == false' <<<"$env_json" >/dev/null 2>&1 \
    && branches="$(api "environments/$name/deployment-branch-policies")" \
    && jq -e '(.branch_policies | type == "array") and ([.branch_policies[] | {name, type: (.type // "branch")}] == [{name: "main", type: "branch"}])' <<<"$branches" >/dev/null 2>&1; then
    unreviewed="$name"
  fi
done

repo_url="${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:-}"
# Why a person is asked; empty when nobody needs to be. The first one that holds is the one the summary gives.
kind=""
why=""
# The artifact's name carries the flows, so a recording of other flows than the plan names does not count. Looked
# up whatever else the plan says: a migration that users will see was recorded too, and its summary links it.
artifact="$RECORDING.${SMOKE_FLOWS// /.}"
recording=""
if [ "$visible" = "true" ] && [ -n "${SMOKE_FLOWS:-}" ]; then
  recording="$(api "actions/runs/${GITHUB_RUN_ID:-none}/artifacts" 2>/dev/null \
    | jq -r --arg name "$artifact" '[.artifacts[] | select(.name == $name and .expired != true) | .id][0] // empty' 2>/dev/null)" || recording=""
  [[ "$recording" =~ ^[0-9]+$ ]] || recording=""
fi
if [ "${MIGRATION:-}" = "true" ]; then
  kind="migration"
  why="the database may change: ${PLAN_REASON:-no reason was given}."
elif [ "$migration" = "true" ]; then
  kind="migration"
  why="the plan could not be read (migration='${MIGRATION:-}'), so the deploy counts as a migration."
elif [ "$visible" = "true" ]; then
  if [ -z "${SMOKE_FLOWS:-}" ]; then
    why="users will see a change and the flows to record could not be named (${VISIBLE_REASON:-no reason was given}), so nothing was recorded on dev."
  elif [ "${SMOKE_FLOWS_COMPLETE:-}" != "true" ]; then
    why="users will see a change and only some of its flows could be named (${SMOKE_FLOWS}; ${VISIBLE_REASON:-no reason was given}), so a recording would not show all of it."
  elif [ -z "$recording" ]; then
    why="users will see a change and this run has no artifact '$artifact': the flows (${SMOKE_FLOWS}) were not recorded on dev."
  fi
  [ -z "$why" ] || kind="visible change with no recording"
fi
if [ -z "$kind" ] && [ -z "$unreviewed" ] && [ -n "$environment" ]; then
  kind="no environment without a reviewer"
  why="neither of the environments (${GATE_ENVIRONMENTS[*]}) is without a reviewer and open to 'main' alone, so GitHub asks before the deploy."
fi

if [ -z "$environment" ] && { [ -n "$kind" ] || [ -z "$unreviewed" ]; }; then
  message="None of the environments (${GATE_ENVIRONMENTS[*]}) has a required reviewer, or GitHub did not answer, so nothing would wait for a person: not deploying to production. Add a required reviewer to the environment '${GATE_ENVIRONMENTS[1]}' in the repository's settings (see 'Deploys' in CONTRIBUTING.md), then run this job again."
  [ -z "$kind" ] || message="This deploy needs one approval ($kind). $message"
  echo "$message" >&2
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    {
      echo "### Production deploy refused: nobody would be asked"
      echo "$message"
    } >>"$GITHUB_STEP_SUMMARY"
  fi
  exit 1
fi

if [ -n "$kind" ]; then
  approval=person
  gate_environment="$environment"
  deploy_environment="${unreviewed:-$environment}"
  echo "Production waits for one approval ($kind) in the environment '$gate_environment'. The deploy job takes the token from '$deploy_environment'."
else
  approval=none
  gate_environment="$unreviewed"
  deploy_environment="$unreviewed"
  echo "Production goes out without approval (no migration), through the environment '$deploy_environment'."
fi
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  {
    echo "gate_environment=$gate_environment"
    echo "deploy_environment=$deploy_environment"
    echo "approval=$approval"
    echo "approval_reason=$kind"
  } >>"$GITHUB_OUTPUT"
fi
[ -n "${GITHUB_STEP_SUMMARY:-}" ] || exit 0

{
  if [ "$approval" = "person" ]; then
    echo "### Production: waiting for one approval ($kind)"
    echo "**Why it waits:** $why"
    echo
    echo "The browser suite passed against this commit on dev. Nothing has reached production. To let it go: **Review deployments**, tick \`$gate_environment\`, **Approve and deploy**. Rejecting stops the run and production stays as it is."
    echo
    echo "This is the commit that passed, which may no longer be the one on dev: dev moves on to newer commits while this waits, and that is not part of this approval. When a newer commit passes the suite, this request goes away by itself and a new one opens for that commit."
  else
    echo "### Production: going out without approval (no migration)"
    echo "The browser suite passed against this commit on dev, and the database does not change: ${PLAN_REASON:-no reason was given}. Nobody is asked. The deploy starts by itself, unless a newer commit passes the suite first."
  fi
  echo
  echo "- Commit to deploy: \`$target\`"
  echo "- Commit live now: \`${live:-unknown}\`"

  if ! [[ "$live" =~ ^[0-9a-f]{7,40}$ ]] || ! git cat-file -e "$live^{commit}" 2>/dev/null || ! git merge-base --is-ancestor "$live" "$target"; then
    echo "- **What goes out: can't be listed.** The commit live now is unknown or not an ancestor of this one. Compare by hand before approving."
  else
    count="$(git rev-list --count "$live..$target")"
    if [ "$count" = "0" ]; then
      echo "- **What goes out: nothing new.** This is the commit already live; nothing is deployed, the deploy job stops when it sees that."
    else
      echo "- **What goes out: $count commit(s)**, newest first (a pull request's number is at the end of its line):"
      # Subjects are text for a person: angle brackets and backticks are taken out, and nothing here is run.
      git log -n "$MAX_LISTED" --format='%H %s' "$live..$target" | while read -r sha subject; do
        subject="$(tr -d '<>`' <<<"$subject" | cut -c1-200)"
        echo "  - [\`${sha:0:7}\`]($repo_url/commit/$sha) $subject"
      done
      if [ "$count" -gt "$MAX_LISTED" ]; then echo "  - and $((count - MAX_LISTED)) more: $repo_url/compare/$live...$target"; fi
    fi
  fi

  if [ "$visible" = "true" ] && [ -n "$recording" ]; then
    echo "- **Visible to users: yes.** Why: ${VISIBLE_REASON:-no reason was given}. Recorded on dev before this, flows: ${SMOKE_FLOWS}. [The recording]($repo_url/actions/runs/${GITHUB_RUN_ID}/artifacts/$recording) is this run's artifact \`$artifact\`."
  elif [ "$visible" = "true" ]; then
    echo "- **Visible to users: yes.** Why: ${VISIBLE_REASON:-no reason was given}. **Not recorded on dev.** Flows asked for: ${SMOKE_FLOWS:-none named}. To record by hand: \`e2e/smoke.sh --commit ${target:0:12} ${SMOKE_FLOWS:-<flow>}\`"
  else
    echo "- **Visible to users: no.** Why: ${VISIBLE_REASON:-no reason was given}."
  fi

  if [ "$migration" = "true" ]; then
    echo "- **Database migration: yes.** Why: ${PLAN_REASON:-no reason was given}."
    echo "- **If it goes wrong:** a snapshot of the production volume is taken before the deploy. A failed deploy is **not rolled back automatically**, because the old code would run on a changed database: the run fails and a person decides between fixing forward and restoring the snapshot."
  else
    echo "- **Database migration: no.** Why: ${PLAN_REASON:-no reason was given}."
    echo "- **If it goes wrong:** no snapshot is taken. If the deploy or the check after it fails, the image running now is deployed again automatically and the run fails."
  fi
  echo "- **Production never goes backwards:** when the deploy starts it reads the live commit again, and stops without deploying unless this commit is still ahead of it."
  if [ "$approval" = "none" ]; then
    echo "- **Nobody is asked.** The deploy job takes production's token from the environment \`$deploy_environment\`, which has no reviewer and lets in \`main\` alone."
  elif [ "$deploy_environment" = "$gate_environment" ]; then
    echo "- One approval, in the environment \`$gate_environment\`, covers all of the above. **GitHub will ask a second time when the deploy starts**, because no environment that holds production's token is without a reviewer and open to \`main\` alone. See 'Deploys' in CONTRIBUTING.md."
  else
    echo "- One approval, in the environment \`$gate_environment\`, covers all of the above. Nothing else is asked."
  fi
} >>"$GITHUB_STEP_SUMMARY"
