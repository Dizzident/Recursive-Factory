#!/usr/bin/env bash
set -euo pipefail

mkdir -p "${RF_SOURCE_CODE_ROOT:-/srv/recursive-factory/code}" \
  "${RF_RUNTIME_DATA_ROOT:-/srv/recursive-factory/data}" \
  "${RF_USER_HOME_ROOT:-/srv/recursive-factory/homes}" \
  "${RF_LOG_DIR:-/srv/recursive-factory/logs}"

node /app/scripts/run-data-upgrades.mjs
node /app/scripts/bootstrap-project-users.mjs

if [[ "${RF_APP_USER:-root}" == "root" ]]; then
  exec "$@"
fi

exec runuser -u "${RF_APP_USER}" -- "$@"
