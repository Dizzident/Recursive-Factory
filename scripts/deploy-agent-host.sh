#!/usr/bin/env bash
# Update the agent host without losing conversations: drain (stop new work, pause every running conversation at the end of its
# turn) -> recreate the host on the new image -> resume everything with `claude --resume`.
# Run by the operator on the server, never by an agent. See docs/AGENT_HOST.md.
#   DRAIN_TURN_TIMEOUT   seconds a running turn may take before it is interrupted (default 600)
#   READY_TIMEOUT        seconds to wait for the new host (default 120)
set -euo pipefail
cd "$(dirname "$0")/.."

# One deploy at a time, and none beside the host updater (docs/HOST_UPDATER.md), which takes the same lock. Run the
# deploy from the checkout the updater deploys from, or the two do not see each other's lock.
DEPLOY_LOCK="${RF_DEPLOY_LOCK:-.data/deploy.lock}"
mkdir -p -- "$(dirname -- "$DEPLOY_LOCK")"
exec 8>>"$DEPLOY_LOCK"
if ! flock -n 8; then
  echo "ERROR: another deploy or the host updater is running (lock $DEPLOY_LOCK). Nothing was changed; try again later." >&2
  exit 1
fi

COMPOSE="${COMPOSE:-docker compose}"
# One list for the check and for the start, so what is checked is what is started.
UP=(up -d --no-deps --force-recreate agent-host)
DRAIN_TURN_TIMEOUT="${DRAIN_TURN_TIMEOUT:-600}"
READY_TIMEOUT="${READY_TIMEOUT:-120}"
AGENT_CTL=(node dist/agent-host-ctl.js)
ctl() { $COMPOSE exec -T app "${AGENT_CTL[@]}" "$@"; }

fail() {
  echo "ERROR: $1" >&2
  echo "       The paused conversations stay on the data volume (agent-host state). Once a host is running the app resumes them by itself;" >&2
  echo "       or run: $COMPOSE exec app ${AGENT_CTL[*]} resume-all" >&2
  exit 1
}

echo "==> Checking that the checkout is main as GitHub has it (or a rollback named by RF_DEPLOY_ROLLBACK)"
bash scripts/check-deploy-commit.sh

echo "==> Checking that this deploy opens nothing the owner has not approved"
COMPOSE="$COMPOSE" node scripts/exposure-guard.mjs "${UP[@]}"

echo "==> Building the image"
$COMPOSE build agent-host

# The control tool runs inside the app container, which may still be on an older image without the bundle.
if ! $COMPOSE exec -T app test -f dist/agent-host-ctl.js; then
  echo "ERROR: the running app container has no dist/agent-host-ctl.js (or it is not running)." >&2
  echo "       Run scripts/deploy-web.sh first, then this script again. Nothing was drained or replaced." >&2
  exit 1
fi

echo "==> Current host"
ctl status || echo "(host not reachable; continuing: nothing to pause)"

echo "==> Draining: no new work, pausing every conversation with a turn running at its end (up to ${DRAIN_TURN_TIMEOUT}s per turn)"
if ! ctl drain "$DRAIN_TURN_TIMEOUT"; then
  fail "the drain did not pause every running conversation (see the output above); the host was NOT replaced"
fi

echo "==> Recreating the agent host (the app container is not touched)"
$COMPOSE "${UP[@]}" || fail "could not recreate the agent host"

echo "==> Waiting for the new host (up to ${READY_TIMEOUT}s)"
ctl wait-ready "$READY_TIMEOUT" || fail "the new agent host is not ready (check: $COMPOSE logs --tail=50 agent-host)"

echo "==> Resuming the paused conversations"
ctl resume-all || fail "some conversations could not be resumed"

echo "==> Final status"
ctl status

echo "==> Checking that the agent host cannot connect to the app's port"
NETWORK_CHECK=(bash scripts/check-agent-host-network.sh)
if ! COMPOSE="$COMPOSE" "${NETWORK_CHECK[@]}"; then
  echo "FAILED: the agent host network check did not pass. The host is ALREADY replaced, conversations were resumed" >&2
  echo "        and nothing was rolled back. Read the FAIL lines above." >&2
  echo "        To run the check again: ${NETWORK_CHECK[*]}" >&2
  exit 1
fi
echo "If the host updater is installed, record this version on the server: recursive-factory-updater --record-deployed <the commit you deployed>"
echo "Done: agent host updated, conversations resumed, agent host network check passed (path to the app reduced, not closed)."
