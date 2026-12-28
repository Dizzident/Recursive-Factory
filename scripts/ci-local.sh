#!/usr/bin/env bash
# The steps of .github/workflows/ci.yml, run on this server. The operator runs it on the exact commit before moving
# main; GitHub CI runs the same steps on pushes and pull requests.
#
#   bash scripts/ci-local.sh
#
# It builds the working tree as the images recursive-factory:ci-local (what is deployed) and recursive-factory:ci-local-test
# (with development dependencies, for lint and tests); .dockerignore keeps .env out of the build. Then,
# like CI, runs every container on a fresh root of its own: no volume is mounted and no live container is touched.
# It exits non-zero on the first failing step. Keep the steps in step with ci.yml.
set -euo pipefail

cd "$(dirname "$0")/.."
tag=recursive-factory:ci-local
test_tag=recursive-factory:ci-local-test
name="rf-agent-host-smoke-local-$$"
web_name="rf-web-smoke-local-$$"

step() {
  printf '\n== %s\n' "$1"
}

step "Build image"
docker build --pull --tag "$tag" .

step "Build test image"
docker build --target test --tag "$test_tag" .

# Bundling and module resolution errors only show when the built host starts. Same command and socket as the
# agent-host service in docker-compose.yml.
step "Smoke-start the agent host"
cleanup() {
  status=$?
  for container in "$name" "$web_name"; do
    if [ "$status" -ne 0 ]; then docker logs "$container" 2>&1 | tail -50 || true; fi
    docker rm --force "$container" >/dev/null 2>&1 || true
  done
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

# The shipped image has no development dependencies: both native modules must still load. better-sqlite3 loads its binary
# only when a database is opened.
step "Load the native modules in the shipped image"
timeout 180 docker run --rm "$tag" node -e "new (require('better-sqlite3'))(':memory:').close(); require('node-pty')"

# The default command of the shipped image, on an empty root, with no credentials of any kind. Nothing is published or
# mounted; the login page is asked for from inside the container.
step "Start the web app"
docker run --detach --name "$web_name" \
  -e RF_SCHEDULER_ENABLED=0 \
  -e RF_CLAUDE_AUTO_UPDATE_ENABLED=0 \
  -e RF_AUTOPILOT_BOOT_DELAY_MS=3600000 \
  "$tag" >/dev/null
answered=false
for attempt in $(seq 1 90); do
  if [ "$(docker inspect --format '{{.State.Running}}' "$web_name")" != "true" ]; then
    echo "The web app container exited before the login page answered."
    exit 1
  fi
  if docker exec "$web_name" node -e "fetch('http://127.0.0.1:3000/login',{redirect:'manual',signal:AbortSignal.timeout(5000)}).then(r=>process.exit(r.status===200?0:1),()=>process.exit(1))"; then
    echo "The login page answers (attempt $attempt)."
    answered=true
    break
  fi
  sleep 1
done
if [ "$answered" != true ]; then
  echo "The login page did not answer in time."
  exit 1
fi
docker rm --force "$web_name" >/dev/null

step "Lint in container"
timeout 300 docker run --rm "$test_tag" npm run lint

# CI runs the same files in parts side by side (`--shard`, one job each); here they all run in one container, one at a
# time as root. Logs of passing tests are left out, as in CI.
step "Run unit tests in container (as root)"
docker run --rm \
  -e NODE_ENV=test \
  -e VITEST=1 \
  -e RF_DB_PATH=/srv/recursive-factory/data/recursive-factory.sqlite \
  -e RF_TEST_DB_PATH=/srv/recursive-factory/data/recursive-factory.test.sqlite \
  -e RF_RUNTIME_DATA_ROOT=/srv/recursive-factory/data \
  -e RF_SOURCE_CODE_ROOT=/srv/recursive-factory/code \
  -e RF_USER_HOME_ROOT=/srv/recursive-factory/homes \
  "$test_tag" npm test -- --silent=passed-only

step "All CI steps passed for $(git rev-parse --short HEAD)$(git diff --quiet HEAD -- . && echo '' || echo ' (with uncommitted changes)')"
