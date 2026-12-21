#!/usr/bin/env bash
set -euo pipefail

mkdir -p "${RF_SOURCE_CODE_ROOT:-/srv/recursive-factory/code}" \
  "${RF_RUNTIME_DATA_ROOT:-/srv/recursive-factory/data}" \
  "${RF_USER_HOME_ROOT:-/srv/recursive-factory/homes}" \
  "${RF_LOG_DIR:-/srv/recursive-factory/logs}"

# Project agents run as per-project users: keep the app's data and logs root-only, and each project's
# checkout closed to other projects (folders created before this rule were world-readable).
chmod 700 "${RF_RUNTIME_DATA_ROOT:-/srv/recursive-factory/data}" "${RF_LOG_DIR:-/srv/recursive-factory/logs}"
find "${RF_SOURCE_CODE_ROOT:-/srv/recursive-factory/code}" -mindepth 1 -maxdepth 1 -type d -exec chmod o-rwx {} +

if [[ "${RF_ROLE:-app}" == "agent-host" ]]; then
  # The agent host has no database and no app secrets: it never migrates data. Project users are created where
  # processes are spawned (ensureProjectUnixIdentity, same deterministic uid as in the app container).
  mkdir -p "${RF_RUN_DIR:-/srv/recursive-factory/run}"
  chmod 700 "${RF_RUN_DIR:-/srv/recursive-factory/run}"
else
  node /app/scripts/run-data-upgrades.mjs
  node /app/scripts/bootstrap-project-users.mjs
  # The socket folder is shared with the agent host; keep it root-only whichever container starts first.
  mkdir -p "${RF_RUN_DIR:-/srv/recursive-factory/run}"
  chmod 700 "${RF_RUN_DIR:-/srv/recursive-factory/run}"
fi

if [[ "${RF_APP_USER:-root}" == "root" ]]; then
  exec "$@"
fi

exec runuser -u "${RF_APP_USER}" -- "$@"
