#!/usr/bin/env bash
# Run a compiled binary the way the hook does. Compiling proves nothing about
# startup: v0.2.0 shipped a binary that crashed on every command.
set -euo pipefail

bin="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
home="$(mktemp -d)"
trap 'rm -rf "$home"' EXIT

mkdir -p "$home/.claude/projects" "$home/.cookd"
echo '{"deviceToken":"smoke","handle":"smoke","deviceId":"smoke","linkedAt":"2026-01-01T00:00:00Z"}' \
  > "$home/.cookd/credentials.json"

# os.homedir() reads USERPROFILE on Windows, HOME elsewhere.
export HOME="$home" USERPROFILE="$home"
command -v cygpath > /dev/null && export USERPROFILE="$(cygpath -w "$home")"
export COOKD_API_URL="http://127.0.0.1:9" # nothing listens here; the push must queue
cd "$home"

"$bin" --version
"$bin" sync

# `sync` swallows errors by design, so exit 0 is not evidence. The queue db is.
if [ ! -s "$home/.cookd/local.db" ]; then
  echo "::error::sync exited 0 but never opened its queue database"
  exit 1
fi
echo "ok: binary starts and sync reaches its queue"
