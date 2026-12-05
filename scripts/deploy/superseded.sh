#!/usr/bin/env bash
# Stops a Deploy run whose commit is behind one that has already passed the browser suite on dev. Read-only. Run
# twice: first thing in the dev job, so such a run does not touch dev, and last thing in the plan, so it does not
# take the open approval. Groups order runs by when they arrive, not by commit: without this, an older commit whose
# CI finished late, or an old run that is run again, would put dev back and take the approval away from the newer
# commit. Needs the full git history.
#
#   superseded.sh <commit>
#
# Another run counts when it ran main's copy of deploy.yml (on the branch main, started by CI or by hand: a run
# started on another branch writes its own title and job names, and counts for nothing), its title names a commit
# this one is an ancestor of (deploy.yml sets 'run-name' to TITLE_PREFIX and the commit it deploys) and its job
# DEV_JOB succeeded in its latest try. A newer commit that failed
# there replaces nothing. Fails too when GitHub does not answer: whether this is the newest can't be told then.
#
# Reads: GITHUB_REPOSITORY, GITHUB_RUN_ID, GH_TOKEN, GITHUB_API_URL. SUPERSEDED_API_DIR, when set, stands in for
# GitHub: the workflow's runs are read from <dir>/runs.json and a run's jobs from <dir>/jobs_<run id>.json (tests).
set -euo pipefail

target="${1:?usage: superseded.sh <commit>}"
TITLE_PREFIX="Deploy "
DEV_JOB="Dev and browser suite"

api() {
  if [ -n "${SUPERSEDED_API_DIR:-}" ]; then
    cat "$SUPERSEDED_API_DIR/$2.json" 2>/dev/null
  else
    curl -fsS --max-time 20 --retry 2 --retry-delay 3 \
      -H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: 2022-11-28" \
      ${GH_TOKEN:+-H "Authorization: Bearer $GH_TOKEN"} \
      "${GITHUB_API_URL:-https://api.github.com}/repos/${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}/actions/$1"
  fi
}

stop() {
  echo "$1" >&2
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    { echo "### This run stops here: $2"; echo "$1"; } >>"$GITHUB_STEP_SUMMARY"
  fi
  exit 1
}

target_id="$(git rev-parse --verify --quiet "$target^{commit}")" || stop "The commit $target is not in this repository's history." "unknown commit"
if ! runs="$(api "workflows/deploy.yml/runs?per_page=50" runs)" || ! jq -e '.workflow_runs | type == "array"' <<<"$runs" >/dev/null 2>&1; then
  stop "GitHub did not list the Deploy runs, so whether a newer commit has already passed can't be told. Run this again." "GitHub did not answer"
fi

# Only a title that is the prefix and a full commit ID is read, and the ID goes to git only in that form.
while read -r id sha; do
  [[ "$id" =~ ^[0-9]+$ ]] && [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || continue
  [ "$sha" != "$target_id" ] && git cat-file -e "$sha^{commit}" 2>/dev/null && git merge-base --is-ancestor "$target_id" "$sha" || continue
  jobs="$(api "runs/$id/jobs?filter=latest&per_page=100" "jobs_$id")" || stop "GitHub did not list the jobs of run $id, which is for a newer commit, so whether it passed can't be told. Run this again." "GitHub did not answer"
  if jq -e --arg job "$DEV_JOB" 'any(.jobs[]?; .name == $job and .conclusion == "success")' <<<"$jobs" >/dev/null 2>&1; then
    stop "Run $id already took the newer commit \`$sha\` through dev and the browser suite, and it holds this commit too. This run does nothing more and asks for no approval: dev and the open approval stay with the newer commit." "a newer commit has already passed"
  fi
done < <(jq -r --arg me "${GITHUB_RUN_ID:-}" --arg prefix "$TITLE_PREFIX" \
  '.workflow_runs[] | select((.id | tostring) != $me)
   | select(.head_branch == "main" and ((.path // "") | split("@")[0]) == ".github/workflows/deploy.yml" and (.event == "workflow_run" or .event == "workflow_dispatch"))
   | select((.display_title // "") | startswith($prefix)) | "\(.id) \(.display_title[($prefix | length):])"' <<<"$runs")
echo "No run for a newer commit has passed the suite: going on."
