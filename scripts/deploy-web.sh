#!/usr/bin/env bash
# Deploy the web app only. The agent host (and every agent conversation in it) keeps running: the app container is
# recreated, reconnects to the host's socket on start and follows the conversations from where it stopped.
# Run by the operator on the server, never by an agent. See docs/AGENT_HOST.md.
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
UP=(up -d --no-deps --force-recreate app)

echo "==> Checking that the checkout is main as GitHub has it (or a rollback named by RF_DEPLOY_ROLLBACK)"
bash scripts/check-deploy-commit.sh

echo "==> Checking that this deploy opens nothing the owner has not approved"
COMPOSE="$COMPOSE" node scripts/exposure-guard.mjs "${UP[@]}"

echo "==> Building the image"
$COMPOSE build app

echo "==> Recreating the app container only (agent-host is not touched)"
$COMPOSE "${UP[@]}"

echo "==> Waiting for the app to answer on port ${RF_HOST_PORT:-3000}"
for _ in $(seq 1 60); do
  if curl -fsS -o /dev/null "http://127.0.0.1:${RF_HOST_PORT:-3000}/"; then
    break
  fi
  sleep 2
done

echo "==> Agent host status as the new app sees it"
AGENT_CTL=(node dist/agent-host-ctl.js)
failed=0
if ! $COMPOSE exec -T app "${AGENT_CTL[@]}" status; then
  echo "WARNING: the app cannot reach the agent host (conversations keep running in it; the app retries by itself)." >&2
  echo "         Check: $COMPOSE ps agent-host && $COMPOSE logs --tail=50 agent-host" >&2
  failed=1
fi

echo "==> Checking that project users cannot reach the git key or the git mirrors"
ISOLATION_CHECK=(node scripts/check-git-token-isolation.mjs)
if ! $COMPOSE exec -T app "${ISOLATION_CHECK[@]}"; then
  echo "FAILED: the token isolation check did not pass. The new app is ALREADY LIVE and was not rolled back." >&2
  echo "        Read the FAIL lines above. If isolation is broken, stop the app ($COMPOSE stop app) or roll back," >&2
  echo "        fix the cause and deploy again. Before rolling back, hold the queue: docs/AGENT_HOST.md, \"Going back to an earlier version\"." >&2
  echo "        To run the check again: $COMPOSE exec -T app ${ISOLATION_CHECK[*]}" >&2
  failed=1
fi

echo "==> Checking that the agent host cannot connect to the app's port"
NETWORK_CHECK=(bash scripts/check-agent-host-network.sh)
if ! COMPOSE="$COMPOSE" "${NETWORK_CHECK[@]}"; then
  echo "FAILED: the agent host network check did not pass. The new app is ALREADY LIVE and was not rolled back." >&2
  echo "        If the agent host has not been recreated since the network change, run scripts/deploy-agent-host.sh." >&2
  echo "        To run the check again: ${NETWORK_CHECK[*]}" >&2
  failed=1
fi

if (( failed )); then
  exit 1
fi
echo "If the host updater is installed, record this version on the server: recursive-factory-updater --record-deployed <the commit you deployed>"
echo "Done: web deployed, agent conversations were not interrupted, token isolation check passed, agent host network check passed (path to the app reduced, not closed)."
