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
  # Private git mirrors and hand-over files (lib/git-network.ts): a rebuildable cache, not a volume.
  mirrors="${RF_GIT_MIRROR_ROOT:-$(dirname "${RF_SOURCE_CODE_ROOT:-/srv/recursive-factory/code}")/git-mirrors}"
  mkdir -p "$mirrors/mirrors" "$mirrors/exchange" "$mirrors/home"
  chmod 711 "$mirrors" "$mirrors/mirrors" "$mirrors/exchange"
  chown "${RF_GIT_UID:-19000}:${RF_GIT_UID:-19000}" "$mirrors/home"
  chmod 700 "$mirrors/home"
  # Hand-over files left by an interrupted operation.
  find "$mirrors/exchange" -mindepth 1 -maxdepth 1 -type d -name 'op-*' -exec rm -rf {} +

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
