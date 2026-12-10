#!/usr/bin/env bash
# The one record of the newest commit that has passed the browser suite on dev: the branch RECORD_BRANCH, which only
# ever moves forward. What must hold "for the newest commit that passed" asks this record, never the order in which
# runs arrive and never a list of finished runs. Needs the full git history (fetch-depth: 0), except for 'head'.
#
#   newest-passed.sh head <commit>     go on only when <commit> is the head of main now (before dev is touched)
#   newest-passed.sh record <commit>   move the record forward to <commit>; stop when it is already past it
#   newest-passed.sh sweep <commit>    cancel the runs of older commits that wait for their approval
#   newest-passed.sh is <commit>       go on only when the record is exactly <commit> (before the approval and after)
#
# 'record' is GitHub's "update a reference" without force, which GitHub refuses unless it is a fast-forward: of two
# runs that record at once, the older commit's loses. 'sweep' cancels only a run that has recorded and has not been
# approved, and never another run of this same commit (the approval job's group settles those). Every doubt stops.
# GitHub can answer a read made straight after a write with the record from before it. The record only moves forward,
# so such a read shows an older commit or none: where only "exactly this commit" goes on, the record is read again, up to
# NEWEST_READ_TRIES times (6), waiting NEWEST_READ_WAIT seconds (2) and twice as long each time after, before it stops.
# NEWEST_API_DIR, when set, stands in for GitHub (tests): the n-th GET of a key is answered from <dir>/<key>.<n>.json,
# or else from <dir>/<key>.json (no file: 404), and the key is written to <dir>/gets; anything else is written to
# <dir>/calls and answered with the status in <dir>/<key>.code, or 200.
set -euo pipefail

action="${1:?usage: newest-passed.sh head|record|sweep|is <commit>}"
target="${2:?usage: newest-passed.sh head|record|sweep|is <commit>}"
RECORD_BRANCH=deploy/passed
DEPLOY_WORKFLOW=.github/workflows/deploy.yml
RECORD_JOB="Newest commit that passed"
APPROVAL_JOB="Wait for the approval"
TITLE_PREFIX="Deploy "
STATUSES=(in_progress queued waiting pending requested)

# api <method> <path> <key for the tests> [body]: the answer in $body, its HTTP status in $code.
api() {
  local out
  if [ -n "${NEWEST_API_DIR:-}" ]; then
    if [ "$1" != GET ]; then
      echo "$1 $2${4:+ $4}" >>"$NEWEST_API_DIR/calls"
      body="" code="$(cat "$NEWEST_API_DIR/$3.code" 2>/dev/null || echo 200)"
    else
      echo "$3" >>"$NEWEST_API_DIR/gets"
      local file="$NEWEST_API_DIR/$3.$(grep -cxF -- "$3" "$NEWEST_API_DIR/gets").json"
      [ -f "$file" ] || file="$NEWEST_API_DIR/$3.json"
      if body="$(cat "$file" 2>/dev/null)"; then code=200; else code=404; fi
    fi
    return 0
  fi
  if out="$(curl -sS --max-time 20 --retry 2 --retry-delay 3 -w '\n%{http_code}' -X "$1" ${4:+-d "$4"} \
    -H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: 2022-11-28" ${GH_TOKEN:+-H "Authorization: Bearer $GH_TOKEN"} \
    "${GITHUB_API_URL:-https://api.github.com}/repos/${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}/$2")"; then
    code="${out##*$'\n'}" body="${out%$'\n'*}"
  else code=none body=""; fi
}

stop() {
  echo "$1" >&2
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then { echo "### This run stops here"; echo "$1"; } >>"$GITHUB_STEP_SUMMARY"; fi
  exit 1
}
superseded() { stop "A newer commit, \`$passed\`, has already passed the browser suite on dev, and it holds this one. This run does nothing more: the approval and production are for the newer commit."; }

mine="$(git rev-parse --verify --quiet "$target^{commit}")" || stop "The commit $target is not in this repository's history."

# Dev only ever gets the head of main: once main has moved on, an older commit is never the head again.
if [ "$action" = head ]; then
  api GET git/ref/heads/main main
  head="$(jq -r '.object.sha // empty' <<<"$body" 2>/dev/null)" || head=""
  if [ "$code" != 200 ] || ! [[ "$head" =~ ^[0-9a-f]{40}$ ]]; then stop "GitHub did not say which commit main is at ($code). Run this again."; fi
  [ "$head" = "$mine" ] || stop "main is now at \`$head\`, not at this commit, and only the head of main goes on dev. Dev was not touched. Nothing is lost: this commit goes to dev as part of that one, in that commit's own run."
  echo "This commit is the head of main: going on." && exit 0
fi

# Sets $passed (empty when nothing was recorded yet) and $relation: none, same, ahead (this commit is newer than the
# record), behind (the record is newer than this commit) or apart.
read_record() {
  api GET "git/ref/heads/$RECORD_BRANCH" record
  passed="" relation=none
  if [ "$code" = 404 ]; then return 0; fi
  passed="$(jq -r '.object.sha // empty' <<<"$body" 2>/dev/null)" || passed=""
  if [ "$code" != 200 ] || ! [[ "$passed" =~ ^[0-9a-f]{40}$ ]]; then
    stop "GitHub did not say which commit passed last ($code), so whether this is the newest can't be told. Run this again."
  fi
  git cat-file -e "$passed^{commit}" 2>/dev/null || git fetch --quiet origin "$passed" 2>/dev/null || stop "The commit that passed last, $passed, could not be fetched."
  if [ "$passed" = "$mine" ]; then relation=same
  elif git merge-base --is-ancestor "$passed" "$mine"; then relation=ahead
  elif git merge-base --is-ancestor "$mine" "$passed"; then relation=behind
  else relation=apart; fi
}

# read_record, read again while it may only be late: an older record (ahead) or none. 'behind' and 'apart' are final.
read_settled() {
  local tries="${NEWEST_READ_TRIES:-6}" wait="${NEWEST_READ_WAIT:-2}"
  read_record
  while { [ "$relation" = ahead ] || [ "$relation" = none ]; } && [ "$tries" -gt 1 ]; do
    echo "The record shows ${passed:-nothing yet}, older than this commit: reading it again in ${wait}s, in case GitHub answered with what it held before the last write."
    sleep "$wait"
    wait=$((wait * 2)) tries=$((tries - 1))
    read_record
  done
}

# 'record' writes when the record is older, so a late read costs it nothing: GitHub itself refuses a write that is not
# a fast-forward of what it really holds.
if [ "$action" = record ]; then read_record; else read_settled; fi
if [ "$relation" = behind ]; then superseded; fi
if [ "$relation" = apart ]; then stop "The commit that passed last, \`$passed\`, and this one are on different lines of history. A person has to look."; fi

case "$action" in
  is)
    [ "$relation" = same ] || stop "This commit is not recorded as the newest that passed the suite (the record: ${passed:-nothing yet})."
    echo "This commit is the newest that passed: going on."
    ;;
  record)
    if [ "$relation" = same ]; then exit 0
    elif [ "$relation" = none ]; then
      api POST git/refs record "{\"ref\":\"refs/heads/$RECORD_BRANCH\",\"sha\":\"$mine\"}"
    else
      api PATCH "git/refs/heads/$RECORD_BRANCH" record "{\"sha\":\"$mine\",\"force\":false}"
    fi
    if [ "$code" != 200 ] && [ "$code" != 201 ]; then
      # Refused: another run moved the record in this moment. Read it again; only the newest commit comes through.
      refused="$code"
      read_settled
      if [ "$relation" = behind ]; then superseded; fi
      if [ "$relation" = same ]; then echo "$mine is already recorded as the newest commit that passed." && exit 0; fi
      stop "GitHub did not record this commit as the newest that passed ($refused). Run this job again."
    fi
    echo "Recorded $mine as the newest commit that passed."
    ;;
  sweep)
    [ "$relation" = same ] || stop "This commit is not recorded as the newest that passed (the record: ${passed:-nothing yet}), so it withdraws nothing."
    # Listed first and cancelled afterwards: a cancelled run leaves these lists, and the pages behind it would shift.
    listed=""
    for status in "${STATUSES[@]}"; do
      page=1
      while :; do
        api GET "actions/runs?status=$status&per_page=100&page=$page" "runs_${status}_$page"
        if [ "$code" = 404 ] && [ -n "${NEWEST_API_DIR:-}" ]; then break; fi
        if [ "$code" != 200 ] || ! count="$(jq -e '.workflow_runs | length' <<<"$body" 2>/dev/null)"; then
          stop "GitHub did not list the runs that are $status ($code), so older approval requests can't be withdrawn. Run this job again."
        fi
        # Only main's own copy of the workflow writes a title that is believed.
        listed+="$(jq -r --arg me "${GITHUB_RUN_ID:-}" --arg prefix "$TITLE_PREFIX" --arg path "$DEPLOY_WORKFLOW" \
          '.workflow_runs[] | select((.id | tostring) != $me and .head_branch == "main" and .path == $path and ((.display_title // "") | startswith($prefix))) | "\(.id) \(.display_title[($prefix | length):])"' <<<"$body")"$'\n'
        if [ "$count" -lt 100 ]; then break; fi
        page=$((page + 1))
      done
    done
    while read -r id sha; do
      # A commit goes to git only as an ID. Only an OLDER commit's run: if it is approved in this very moment, its
      # deploy job's 'is' stops it before the cancel can land on a deploy. A run of this same commit would pass 'is'.
      [[ "$id" =~ ^[0-9]+$ ]] && [[ "$sha" =~ ^[0-9a-f]{40}$ ]] && [ "$sha" != "$mine" ] || continue
      git cat-file -e "$sha^{commit}" 2>/dev/null && git merge-base --is-ancestor "$sha" "$mine" || continue
      api GET "actions/runs/$id/jobs?filter=latest&per_page=100" "jobs_$id"
      [ "$code" = 200 ] || stop "GitHub did not list the jobs of run $id ($code), which is for an older commit. Run this job again."
      if ! jq -e --arg record "$RECORD_JOB" --arg approval "$APPROVAL_JOB" 'def done($n): any(.jobs[]?; .name == $n and .conclusion == "success"); done($record) and (done($approval) | not)' <<<"$body" >/dev/null 2>&1; then
        echo "Run $id ($sha) has not recorded yet, or was already approved: left alone, it stops by itself."
        continue
      fi
      api POST "actions/runs/$id/cancel" "cancel_$id"
      # 409: the run ended by itself in the meantime.
      case "$code" in
        200 | 202 | 409) echo "Cancelled run $id ($sha): its approval request is withdrawn." ;;
        *) stop "GitHub did not cancel run $id ($sha) ($code). Run this job again." ;;
      esac
    done < <(sort -u <<<"$listed")
    echo "No run of an older commit is left waiting for an approval."
    ;;
  *) stop "Unknown action '$action'." ;;
esac
