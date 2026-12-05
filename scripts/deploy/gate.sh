#!/usr/bin/env bash
# The one gate in front of production. Every production deploy waits for one approval by a person, in a GitHub
# environment that has a required reviewer. This script picks that environment, refuses when there is none, picks the
# environment the deploy job then takes production's token from, and writes what the approver is approving to the
# run's summary. It deploys nothing and changes nothing.
#
#   gate.sh <commit> <live commit, as plan-production.sh reported it>
#
# The environment is the first of GATE_ENVIRONMENTS that has a required reviewer with at least one person or team in
# it. Each of them holds a FLY_API_TOKEN for production, so the deploy job's secrets resolve in either. When none has
# a reviewer, or GitHub does not answer, the script fails and nothing reaches production: GitHub runs a job in an
# environment without a reviewer straight away, so the deploy would walk through unguarded.
#
# The approval is a job of its own (see deploy.yml), and GitHub asks once per job in an environment with a reviewer.
# So the deploy job sits in the other environment when GitHub says that one has no reviewer and lets in the branch
# 'main' alone, behind the approval job, and the person is asked once. That job is kept behind the approval by the
# workflow file, so the environment must not be one a run from another branch, with another workflow file, can use.
# When there is no such environment, the deploy job sits in the gate's own and GitHub asks a second time when the
# deploy starts: one click more, never one less.
#
# Writes gate_environment and deploy_environment to $GITHUB_OUTPUT and the section "Production is waiting for one approval" to
# $GITHUB_STEP_SUMMARY when those are set. Needs the full git history (fetch-depth: 0) to list the commits going out.
#
# Reads: MIGRATION, PLAN_REASON (from plan-production.sh), VISIBLE, VISIBLE_REASON, SMOKE_FLOWS (from visible.sh),
# GITHUB_REPOSITORY, GH_TOKEN, GITHUB_API_URL, GITHUB_SERVER_URL. GATE_API_DIR, when set, stands in for GitHub: the
# answer to GET /repos/<repo>/<path> is read from <dir>/<path with / as _>.json (for the tests).
set -euo pipefail

target="${1:?usage: gate.sh <commit> <live commit>}"
live="${2:-}"
GATE_ENVIRONMENTS=(production production-migration)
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

if [ -z "$environment" ]; then
  message="None of the environments (${GATE_ENVIRONMENTS[*]}) has a required reviewer, or GitHub did not answer, so nothing would wait for a person: not deploying to production. Add a required reviewer to the environment '${GATE_ENVIRONMENTS[0]}' in the repository's settings (see 'Deploys' in CONTRIBUTING.md), then run this job again."
  echo "$message" >&2
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    {
      echo "### Production deploy refused: nobody would be asked"
      echo "$message"
    } >>"$GITHUB_STEP_SUMMARY"
  fi
  exit 1
fi

deploy_environment="${unreviewed:-$environment}"
echo "Production waits for one approval in the environment '$environment'. The deploy job takes the token from '$deploy_environment'."
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  echo "gate_environment=$environment" >>"$GITHUB_OUTPUT"
  echo "deploy_environment=$deploy_environment" >>"$GITHUB_OUTPUT"
fi
[ -n "${GITHUB_STEP_SUMMARY:-}" ] || exit 0

repo_url="${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:-}"
{
  echo "### Production is waiting for one approval"
  echo "The browser suite passed against this commit on dev. Nothing has reached production. To let it go: **Review deployments**, tick \`$environment\`, **Approve and deploy**. Rejecting stops the run and production stays as it is."
  echo
  echo "This is the commit that passed, which may no longer be the one on dev: dev moves on to newer commits while this waits, and that is not part of this approval. When a newer commit passes the suite, this request goes away by itself and a new one opens for that commit."
  echo
  echo "- Commit to deploy: \`$target\`"
  echo "- Commit live now: \`${live:-unknown}\`"

  if ! [[ "$live" =~ ^[0-9a-f]{7,40}$ ]] || ! git cat-file -e "$live^{commit}" 2>/dev/null || ! git merge-base --is-ancestor "$live" "$target"; then
    echo "- **What goes out: can't be listed.** The commit live now is unknown or not an ancestor of this one. Compare by hand before approving."
  else
    count="$(git rev-list --count "$live..$target")"
    if [ "$count" = "0" ]; then
      echo "- **What goes out: nothing new.** This is the commit already live; approving deploys nothing, the deploy job stops when it sees that."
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

  if [ "$visible" = "true" ]; then
    echo "- **Visible to users: yes.** Why: ${VISIBLE_REASON:-no reason was given}. Watch the recording made on dev before approving. Flows asked for: ${SMOKE_FLOWS:-none named}. To record: \`e2e/smoke.sh --commit ${target:0:12} ${SMOKE_FLOWS:-<flow>}\`"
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
  if [ "$deploy_environment" = "$environment" ]; then
    echo "- One approval, in the environment \`$environment\`, covers all of the above. **GitHub will ask a second time when the deploy starts**, because no environment that holds production's token is without a reviewer and open to \`main\` alone. See 'Deploys' in CONTRIBUTING.md."
  else
    echo "- One approval, in the environment \`$environment\`, covers all of the above. Nothing else is asked."
  fi
} >>"$GITHUB_STEP_SUMMARY"
