#!/usr/bin/env bash
# Deploy the web app only. The agent host (and every agent conversation in it) keeps running: the app container is
# recreated, reconnects to the host's socket on start and follows the conversations from where it stopped.
# Run by the operator on the server, never by an agent. See docs/AGENT_HOST.md.
set -euo pipefail
cd "$(dirname "$0")/.."

COMPOSE="${COMPOSE:-docker compose}"

echo "==> Building the image"
$COMPOSE build app

echo "==> Recreating the app container only (agent-host is not touched)"
$COMPOSE up -d --no-deps --force-recreate app

echo "==> Waiting for the app to answer on port ${RF_HOST_PORT:-3000}"
for _ in $(seq 1 60); do
  if curl -fsS -o /dev/null "http://127.0.0.1:${RF_HOST_PORT:-3000}/"; then
    break
  fi
  sleep 2
done

echo "==> Agent host status as the new app sees it"
AGENT_CTL=(node --experimental-transform-types --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --import ./scripts/ts-register.mjs scripts/agent-host-ctl.mjs)
if ! $COMPOSE exec -T app "${AGENT_CTL[@]}" status; then
  echo "WARNING: the app cannot reach the agent host (conversations keep running in it; the app retries by itself)." >&2
  echo "         Check: $COMPOSE ps agent-host && $COMPOSE logs --tail=50 agent-host" >&2
  exit 1
fi
echo "Done: web deployed, agent conversations were not interrupted."
