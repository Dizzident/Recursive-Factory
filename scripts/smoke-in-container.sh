#!/usr/bin/env bash
# Runs the paid Claude smoke check (docs/PLAYBOOKS.md) in a throwaway container of the app's image. A person runs it, on
# the server, never an agent:
#
#   docker build -t recursive-factory:check .
#   RF_SMOKE_IMAGE=recursive-factory:check bash scripts/smoke-in-container.sh
#
# in a checkout of the version to check. Without RF_SMOKE_IMAGE it checks the image the app runs on.
#
# The container gets no volume, no .env file, no port and no app secret, and is not on the app's network. The Claude
# login goes in through its standard input only: not as an argument, a variable of the container or a file, so neither
# `ps`, `docker inspect` nor the shell's history holds it. The container is removed when it ends or is interrupted.
set -euo pipefail
# `bash -x` would print the login.
set +x

IMAGE="${RF_SMOKE_IMAGE:-recursive-factory:local}"
NAME="rf-smoke-$$-$RANDOM"

if [ "$#" -ne 0 ]; then
  echo "usage: bash scripts/smoke-in-container.sh" >&2
  exit 2
fi

# The same numbers as `costLine` in lib/claude/isolation-smoke.ts, which prints them again (tests/smoke-container.test.ts).
echo "Cost: 9 real calls on haiku, each capped at \$0.05, so about \$0.45 at most (a call can go slightly over its cap), on the Claude login you give."

login="${CLAUDE_CODE_OAUTH_TOKEN:-}"
# So that docker does not get it in its environment.
unset CLAUDE_CODE_OAUTH_TOKEN

refuse() {
  echo "$1 Build the version to check under its own tag, never recursive-factory:local, which the running app uses: docker build -t recursive-factory:check . && RF_SMOKE_IMAGE=recursive-factory:check bash scripts/smoke-in-container.sh" >&2
  exit 1
}
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  refuse "The image $IMAGE is not on this server."
fi
# An image from before the isolation would be paid for and show nothing about it. Asked before the login is, without a
# network and without the image's own start script.
if ! docker run --rm --pull never --network none --log-driver none --entrypoint /bin/sh "$IMAGE" \
  -c 'test -f /app/dist/isolation-smoke.js && test -f /app/scripts/smoke-container-entry.sh' </dev/null >/dev/null 2>&1; then
  refuse "The image $IMAGE does not hold the isolation code and its check, or could not be started."
fi

if [ -z "$login" ]; then
  read -rsp "Paste the Claude token (from \`claude setup-token\`; it is not shown), or press Ctrl-C: " login
  echo
fi
if ! [[ "$login" =~ ^sk-ant-oat01-[A-Za-z0-9_-]{20,}$ ]]; then
  echo "That is not a token from \`claude setup-token\`. Nothing was started." >&2
  exit 1
fi

trap 'docker rm --force "$NAME" >/dev/null 2>&1 || true' EXIT
trap 'exit 130' INT TERM HUP

# --init: the first process of the container stays root's, as the guards of the check want it.
# --network bridge: docker's own default network, which the services of docker-compose.yml are not on.
# In the background, so that an interrupt is acted on at once.
printf '%s\n' "$login" | docker run --rm --interactive --init --name "$NAME" --pull never --network bridge \
  --security-opt no-new-privileges --log-driver none --entrypoint /bin/sh "$IMAGE" /app/scripts/smoke-container-entry.sh &
unset login
wait "$!"
