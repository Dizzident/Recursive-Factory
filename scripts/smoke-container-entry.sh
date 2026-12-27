#!/bin/sh
# The inside of scripts/smoke-in-container.sh, as root in the throwaway container: makes an account with an empty home,
# reads the Claude login from standard input and runs the smoke check as that account. The check's own guards still
# apply (scripts/smoke-guards.mjs).
set -eu
ACCOUNT_ID=19001
ACCOUNT_HOME=/home/rf-smoke

if [ "$(id -u)" != 0 ] || [ -e "$ACCOUNT_HOME" ]; then
  echo "This runs only in the container that scripts/smoke-in-container.sh starts." >&2
  exit 1
fi
groupadd --gid "$ACCOUNT_ID" rf-smoke
useradd --uid "$ACCOUNT_ID" --gid "$ACCOUNT_ID" --no-create-home --home-dir "$ACCOUNT_HOME" --shell /usr/sbin/nologin rf-smoke
mkdir -p -m 0700 "$ACCOUNT_HOME"
chown "$ACCOUNT_ID:$ACCOUNT_ID" "$ACCOUNT_HOME"

IFS= read -r CLAUDE_CODE_OAUTH_TOKEN
export CLAUDE_CODE_OAUTH_TOKEN
export HOME="$ACCOUNT_HOME"
exec setpriv --reuid="$ACCOUNT_ID" --regid="$ACCOUNT_ID" --clear-groups --no-new-privs \
  node "$(dirname "$0")/smoke-reviewer-schemas.mjs" --throwaway-home </dev/null
