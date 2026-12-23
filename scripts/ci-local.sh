#!/usr/bin/env bash
# The steps of .github/workflows/ci.yml, run on this server instead of on GitHub Actions, whose minutes are limited for
# this private repository. The operator runs it before moving main; GitHub CI runs only when started by hand.
#
#   bash scripts/ci-local.sh
#
# It builds the working tree as the image recursive-factory:ci-local (.dockerignore keeps .env out of the build), then,
# like CI, runs every container on a fresh root of its own: no volume is mounted and no live container is touched.
# It exits non-zero on the first failing step. Keep the steps in step with ci.yml.
set -euo pipefail

cd "$(dirname "$0")/.."
tag=recursive-factory:ci-local
name="rf-agent-host-smoke-local-$$"

step() {
  printf '\n== %s\n' "$1"
}

step "Build image"
docker build --pull --tag "$tag" .

# Bundling and module resolution errors only show when the built host starts. Same command and socket as the
# agent-host service in docker-compose.yml.
step "Smoke-start the agent host"
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then docker logs "$name" 2>&1 | tail -50 || true; fi
  docker rm --force "$name" >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT
docker run --detach --name "$name" \
  -e RF_ROLE=agent-host \
  -e RF_RUN_DIR=/srv/recursive-factory/run \
  "$tag" node dist/agent-host.js >/dev/null
started=false
for attempt in $(seq 1 60); do
  if [ "$(docker inspect --format '{{.State.Running}}' "$name")" != "true" ]; then
    echo "The agent host container exited before its socket accepted a connection."
    exit 1
  fi
  if docker exec "$name" node -e "require('net').connect('/srv/recursive-factory/run/agent-host.sock').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))"; then
    echo "The agent host accepts connections (attempt $attempt)."
    started=true
    break
  fi
  sleep 1
done
if [ "$started" != true ]; then
  echo "The agent host socket did not accept a connection in time."
  exit 1
fi
docker rm --force "$name" >/dev/null

# Through the normal entrypoint, as root, on a temporary root of its own (not the live container; deploy-web.sh checks
# that one).
step "Check git token isolation (fresh temporary root)"
timeout 300 docker run --rm "$tag" node scripts/check-git-token-isolation.mjs --fresh-root

step "Lint in container"
timeout 300 docker run --rm "$tag" npm run lint

step "Run unit tests in container (as root)"
docker run --rm \
  -e NODE_ENV=test \
  -e VITEST=1 \
  -e RF_DB_PATH=/srv/recursive-factory/data/recursive-factory.sqlite \
  -e RF_TEST_DB_PATH=/srv/recursive-factory/data/recursive-factory.test.sqlite \
  -e RF_RUNTIME_DATA_ROOT=/srv/recursive-factory/data \
  -e RF_SOURCE_CODE_ROOT=/srv/recursive-factory/code \
  -e RF_USER_HOME_ROOT=/srv/recursive-factory/homes \
  "$tag" npm test

step "All CI steps passed for $(git rev-parse --short HEAD)$(git diff --quiet HEAD -- . && echo '' || echo ' (with uncommitted changes)')"
