# Sourced by run.sh, local.sh and smoke.sh: exports DESCOPE_PROJECT_ID and DESCOPE_MANAGEMENT_KEY. When they are unset,
# they are read with jq, entry portico-dev (or the one E2E_DESCOPE_ENTRY names), from the first of these that works:
#   1. `fleet-secret op://fleet-dev/descope/projects_json`, when fleet-secret is on PATH (no person needed at the desktop);
#   2. ~/.descope/projects.json, when it exists (a computer that still keeps the old file).
# The JSON only passes through a pipe: it is never written to a file, and no value is ever printed.
if [ -z "${DESCOPE_PROJECT_ID:-}" ] || [ -z "${DESCOPE_MANAGEMENT_KEY:-}" ]; then
  # Runs "$@" for the projects JSON and takes the entry's id and management key from it; fails when either is missing.
  _e2e_descope_from() {
    local id="" key=""
    command -v jq >/dev/null || return 1
    { IFS= read -r id && IFS= read -r key; } < <("$@" 2>/dev/null | jq -r --arg e "$_e2e_entry" \
      '.projects[$e] | select((.id | type) == "string" and (.management_key | type) == "string") | .id, .management_key' 2>/dev/null) || return 1
    [ -n "$id" ] && [ -n "$key" ] || return 1
    DESCOPE_PROJECT_ID="$id"
    DESCOPE_MANAGEMENT_KEY="$key"
  }
  _e2e_entry="${E2E_DESCOPE_ENTRY:-portico-dev}"
  _e2e_file="$HOME/.descope/projects.json"
  if ! { command -v fleet-secret >/dev/null && _e2e_descope_from fleet-secret op://fleet-dev/descope/projects_json; } &&
    ! { [ -r "$_e2e_file" ] && _e2e_descope_from cat "$_e2e_file"; }; then
    echo "No Descope keys for the e2e suite. Set DESCOPE_PROJECT_ID and DESCOPE_MANAGEMENT_KEY, or have jq and an entry $_e2e_entry with id and management_key in op://fleet-dev/descope/projects_json (read with fleet-secret; fleet-secret --check tests it) or in $_e2e_file." >&2
    exit 2
  fi
  unset -f _e2e_descope_from
  unset _e2e_entry _e2e_file
fi
export DESCOPE_PROJECT_ID DESCOPE_MANAGEMENT_KEY
