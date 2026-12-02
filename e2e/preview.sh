#!/usr/bin/env bash
# A Portico started from this checkout and seeded with a worked example, to look at pages in a browser. Nothing is
# deployed and nothing outside this computer is touched: local accounts (no Descope), no email, no bucket. It listens
# on 127.0.0.1 alone, and its people have passwords nobody knows: the printed cookies are the way in.
#
#   ./preview.sh           start one; when this checkout's preview is up already, print its lines again
#   ./preview.sh status    whether it is up
#   ./preview.sh stop      stop it and remove its data folder
#
# Starting prints these lines on stdout, and nothing else there (server/scripts/dev-seed.ts makes them):
#   url http://localhost:<port>
#   cookie <handle> portico_session=<token>     chris (the owner), robert, bill, dana
#   page <name> <path>                          today, portico, held, question, join
#   task <subject>                              the task to open on Today
# The server keeps running after this script ends, on the real clock. Its PID, data folder and address are kept in
# e2e/.state/preview, one per checkout, so previews in two worktrees run side by side.
set -euo pipefail
cd "$(dirname "$0")"
repo="$(cd .. && pwd)"
state="$PWD/.state/preview"

. lib/free-port.sh

field() { if [ -f "$state" ]; then sed -n "s/^$1=//p" "$state"; fi; }

# Whether the PID in the state file is still this preview's server: running, with its own data folder in its arguments.
# A PID used again by another process after a restart is never taken for it.
running() {
  local pid dir
  pid="$(field pid)"
  dir="$(field dir)"
  [ -n "$pid" ] && [ -n "$dir" ] || return 1
  ps -p "$pid" -o args= 2>/dev/null | grep -qF -- "$dir/"
}

# Stops exactly the PID in the state file and removes the folder it names (only a folder this script made).
stop_preview() {
  local pid dir
  pid="$(field pid)"
  dir="$(field dir)"
  if running; then
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 50); do running || break; sleep 0.1; done
    if running; then kill -9 "$pid" 2>/dev/null || true; fi
  fi
  case "$(basename -- "${dir:-none}")" in portico-preview.*) rm -rf -- "$dir" ;; esac
  rm -f "$state"
}

start() {
  if running; then
    echo "This checkout's preview is up already (PID $(field pid)). Its lines again:" >&2
    cat "$(field dir)/preview.txt"
    return
  fi
  # A preview that ended on its own: clear what it left.
  if [ -f "$state" ]; then stop_preview; fi
  [ -d "$repo/node_modules" ] || (cd "$repo" && bun install --frozen-lockfile >&2)

  local port dir url pid detach
  port="$(free_port)"
  dir="$(mktemp -d "${TMPDIR:-/tmp}/portico-preview.XXXXXX")"
  url="http://localhost:$port"
  mkdir -p "$(dirname "$state")"
  # Its own session where there is setsid, so the server outlives the shell that started it.
  if command -v setsid >/dev/null; then detach=setsid; else detach=nohup; fi
  # A clean environment: nothing of this shell's PORTICO_*, AWS_* or platform settings reaches the server, so it can't
  # send email, use a bucket, sign in with Descope or take itself for a deployment. The seed makes its own secrets key,
  # so no key is ever on a command line, and binds 127.0.0.1 itself.
  env -i PATH="$PATH" HOME="$HOME" \
    PORT="$port" \
    PORTICO_DATA_DIR="$dir/data" \
    PORTICO_PUBLIC_URL="$url" \
    PORTICO_COMMIT="$(git -C "$repo" rev-parse --short HEAD 2>/dev/null || echo local)" \
    "$detach" bun "$repo/server/scripts/dev-seed.ts" "$dir/preview.txt" </dev/null >"$dir/server.log" 2>&1 &
  pid=$!
  printf 'pid=%s\ndir=%s\nurl=%s\n' "$pid" "$dir" "$url" >"$state"
  trap 'stop_preview; exit 130' INT TERM

  # kill -0 while it starts: until the child has become the server, its arguments are still this script's.
  for _ in $(seq 1 150); do
    if [ -f "$dir/preview.txt" ] || ! kill -0 "$pid" 2>/dev/null; then break; fi
    sleep 0.2
  done
  if [ ! -f "$dir/preview.txt" ] || ! running; then
    echo "The preview didn't start on $url. The end of its log:" >&2
    tail -n 40 "$dir/server.log" >&2 || true
    stop_preview
    exit 1
  fi
  trap - INT TERM
  cat "$dir/preview.txt"
  echo "Preview of $(git -C "$repo" rev-parse --abbrev-ref HEAD 2>/dev/null || echo this checkout) on $url (PID $pid). Stop it with e2e/preview.sh stop." >&2
}

case "${1:-start}" in
  start) start ;;
  status)
    if ! running; then
      echo "No preview is up for this checkout."
      exit 1
    fi
    if ! curl -fsS -o /dev/null "$(field url)/healthz" 2>/dev/null; then
      echo "The preview's server runs (PID $(field pid)) but $(field url)/healthz doesn't answer."
      exit 1
    fi
    echo "The preview is up on $(field url) (PID $(field pid))."
    ;;
  stop)
    if [ ! -f "$state" ]; then
      echo "No preview is up for this checkout."
      exit 0
    fi
    url="$(field url)"
    stop_preview
    echo "Stopped the preview on $url and removed its data folder."
    ;;
  *)
    echo "Usage: e2e/preview.sh [start|status|stop]" >&2
    exit 2
    ;;
esac
