#!/bin/bash -p
# Host updater, REPORT ONLY: tells the app whether a newer version waits on the server. It never builds, fetches, backs
# up, deploys or moves a branch, and it holds no code for any of that. Those steps need a person's acceptance, which has
# not been given (docs/decisions/0035-host-updater-report-only.md).
#
# Run by root on the server from a root-owned COPY outside the checkout, never by an agent. Setup: docs/HOST_UPDATER.md.
#
#   host-updater.sh [--config FILE]                          one pass
#   host-updater.sh [--config FILE] --record-deployed SHA    record the commit that is running, after a hand deploy
#
# A pass reads the app's state (scripts/host-updater-state.mjs, inside the app container), compares the deploy checkout's
# branch with the recorded commit and writes one small JSON file to <checkout>/.data/updater-status/status.json.
# An app or server that cannot be checked ends the pass with the outcome check_failed. When the config, state folder,
# checkout or status folder is unsafe, or another run holds the lock, no report is written.
# git here reads the deploy checkout with its own configuration (hooks and fsmonitor off), so it runs as the checkout's
# owner, who must not be root: no supplementary groups, no new privileges, no controlling terminal and none of the
# caller's open files, working folder or session keyring. A root-owned checkout is refused and the owner is read once.
# The owner need not be the operator's account. Only the operator and root should be able to write the checkout; the
# write-bit check does not cover the files inside or access control lists.
set -euo pipefail
umask 077
FIXED_PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
PATH="$FIXED_PATH"
export PATH

config=/etc/recursive-factory/host-updater.conf
record_sha=""
recording=0
while (($#)); do
  case "$1" in
    --config)
      config="${2:?--config needs a file}"
      shift 2
      ;;
    --record-deployed)
      record_sha="${2:?--record-deployed needs a commit}"
      recording=1
      shift 2
      ;;
    *)
      echo "usage: host-updater.sh [--config FILE] [--record-deployed SHA]" >&2
      exit 64
      ;;
  esac
done

# Every reason is one of this script's own sentences; it also goes to the log once there is one.
LOG=""
die() {
  echo "host-updater: $1" >&2
  if [[ -n "$LOG" ]]; then log "stopped: $1"; fi
  exit 1
}

# A real file or folder (not a link) of this user that nobody else can write.
private_to_us() {
  [[ ! -L "$1" && -e "$1" ]] || return 1
  [[ "$(stat -c %u -- "$1")" == "$(id -u)" ]] || return 1
  not_writable_by_others "$1"
}
not_writable_by_others() {
  local mode
  mode="$(stat -c %a -- "$1")" || return 1
  ((!(8#$mode & 8#022)))
}

# --- Configuration: KEY=VALUE lines, read and never sourced ---
DEPLOY_CHECKOUT=""
BRANCH=main
COMPOSE_PROJECT=""
FACTORY_PROJECT_ID=p-recursive-factory
STATE_DIR=/var/lib/recursive-factory-updater
[[ -f "$config" ]] && private_to_us "$config" || die "the config file must exist, belong to this user and not be writable by others: $config"
while IFS= read -r line || [[ -n "$line" ]]; do
  [[ -z "$line" || "$line" == \#* ]] && continue
  [[ "$line" =~ ^([A-Z_]+)=(.*)$ ]] || die "the config file has a line that is not KEY=VALUE"
  key="${BASH_REMATCH[1]}"
  value="${BASH_REMATCH[2]}"
  case "$key" in
    DEPLOY_CHECKOUT | STATE_DIR) [[ "$value" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "$key must be an absolute path" ;;
    BRANCH) [[ "$value" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ && "$value" != *..* ]] || die "BRANCH is not a branch name" ;;
    COMPOSE_PROJECT) [[ "$value" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || die "COMPOSE_PROJECT is not a compose project name" ;;
    FACTORY_PROJECT_ID) [[ "$value" =~ ^p-[a-z0-9_-]+$ ]] || die "FACTORY_PROJECT_ID is not a project id" ;;
    *) die "the config file has an unknown key: $key" ;;
  esac
  printf -v "$key" '%s' "$value"
done <"$config"
[[ -n "$DEPLOY_CHECKOUT" && -n "$COMPOSE_PROJECT" ]] || die "DEPLOY_CHECKOUT and COMPOSE_PROJECT must be set"

# --- State folder, log and lock ---
mkdir -p -m 700 -- "$STATE_DIR"
private_to_us "$STATE_DIR" || die "the state folder must belong to this user and not be writable by others: $STATE_DIR"
mkdir -p -m 700 -- "$STATE_DIR/home" "$STATE_DIR/docker"
# Step names, shas, outcomes, exit codes and why a pass stopped: never the output of a command or an environment value.
log() {
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >>"$LOG"
}
: >>"$STATE_DIR/updater.log"
chmod 600 "$STATE_DIR/updater.log"
LOG="$STATE_DIR/updater.log"

exec 9>>"$STATE_DIR/lock"
if ! flock -n 9; then
  log "another run holds the lock"
  if ((recording)); then die "another run holds the lock: try again"; fi
  exit 0
fi

# git and docker start from an empty environment, so nothing of the caller's shell (COMPOSE, DOCKER_HOST, proxy, git or
# SSH settings) reaches them. git may not fetch: in a partial clone, asking for a missing commit would otherwise fetch it.
# Nothing of the caller's open files or working folder reaches them either: every descriptor above 2 (the lock's
# included) is closed, and they start in /. When the descriptors cannot be listed, nothing is started.
clean() ( # <NAME=VALUE...> <command...>
  cd / || exit 126
  for path in /proc/$BASHPID/fd/*; do
    fd="${path##*/}"
    [[ "$fd" =~ ^[0-9]+$ ]] || exit 126
    if ((fd > 2)); then exec {fd}>&-; fi
  done
  exec env -i PATH="$FIXED_PATH" LANG=C \
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL=none \
    "$@" </dev/null
)
run() { # <seconds> <command...>
  local seconds="$1"
  shift
  clean HOME="$STATE_DIR/home" DOCKER_CONFIG="$STATE_DIR/docker" timeout --kill-after=10 "$seconds" "$@" 2>/dev/null
}
# git runs as the checkout's owner (read below), who cannot enter the state folder. setsid takes away root's terminal,
# ahead of timeout so that a timeout still ends git's whole process group. keyctl gives it a new, empty session keyring
# (a switch of user keeps the old one), joined while still root; without it no git is started.
git_checkout() {
  local command=(clean HOME=/dev/null setsid --wait timeout --kill-after=10 60 keyctl session -)
  # status only warns about what it cannot read and still succeeds, so its warnings are part of its answer. keyctl's own
  # message about the new keyring is not: stderr is joined to the output only after it.
  if [[ "$1" == status ]]; then command+=(sh -c 'exec "$@" 2>&1' sh); fi
  command+=(setpriv --reuid="$owner_uid" --regid="$owner_gid" --clear-groups --no-new-privs
    git -c core.hooksPath=/dev/null -c core.fsmonitor=false
    --no-replace-objects --no-optional-locks -C "$DEPLOY_CHECKOUT" "$@")
  "${command[@]}" 2>/dev/null
}
compose() { # <seconds> <args...>
  local seconds="$1"
  shift
  run "$seconds" docker compose --project-name "$COMPOSE_PROJECT" --project-directory "$DEPLOY_CHECKOUT" \
    -f "$DEPLOY_CHECKOUT/docker-compose.yml" "$@"
}
OUT=""
step() { # <name> <command...>: output in OUT, name and exit code in the log
  local name="$1" code=0
  shift
  OUT="$("$@")" || code=$?
  log "step=$name exit=$code"
  return "$code"
}

# --- The deploy checkout ---
STATUS_DIR="$DEPLOY_CHECKOUT/.data/updater-status"
checkout_is_private() {
  local path
  for path in "$DEPLOY_CHECKOUT" "$DEPLOY_CHECKOUT/.git"; do
    [[ -d "$path" && ! -L "$path" ]] && not_writable_by_others "$path" || return 1
  done
}
# The app mounts this folder read-only. It is made here, or by compose on the app's first start, and closed to others.
status_dir_ready() {
  local data="$DEPLOY_CHECKOUT/.data"
  [[ ! -L "$data" ]] || return 1
  if [[ ! -e "$data" ]]; then mkdir -m 755 -- "$data" || return 1; fi
  [[ -d "$data" ]] && not_writable_by_others "$data" || return 1
  if [[ ! -e "$STATUS_DIR" && ! -L "$STATUS_DIR" ]]; then mkdir -m 700 -- "$STATUS_DIR" || return 1; fi
  [[ -d "$STATUS_DIR" ]] && private_to_us "$STATUS_DIR" || return 1
  chmod 700 "$STATUS_DIR"
}

read_deployed() {
  deployed=""
  local file="$STATE_DIR/deployed"
  [[ -e "$file" || -L "$file" ]] || return 0
  private_to_us "$file" || return 1
  deployed="$(<"$file")"
  [[ "$deployed" =~ ^[0-9a-f]{40}$ ]] || {
    deployed=""
    return 1
  }
}

checkout_is_private || die "the deploy checkout and its .git folder must be folders that others cannot write"

# Who git runs as, read once: the checkout's owner and that account's primary group, never root's.
owner_uid="$(stat -c %u -- "$DEPLOY_CHECKOUT")" && [[ "$owner_uid" =~ ^[0-9]+$ ]] || die "the deploy checkout's owner could not be read"
[[ "$owner_uid" != 0 ]] || die "the deploy checkout is owned by root: git is not run as root"
owner_entry="$(getent passwd "$owner_uid")" || owner_entry=""
IFS=: read -r _ _ _ owner_gid _ <<<"$owner_entry"
[[ "$owner_gid" =~ ^[0-9]+$ ]] || die "the deploy checkout's owner has no account"
[[ "$owner_gid" != 0 ]] || die "the deploy checkout's owner has group 0 as its primary group"

if ((recording)); then
  [[ "$record_sha" =~ ^[0-9a-f]{7,40}$ ]] || die "give the commit as 7 to 40 hex digits"
  step record-resolve git_checkout rev-parse --quiet --verify "$record_sha^{commit}" || die "the deploy checkout has no such commit"
  # A branch or tag named like the short id would be resolved instead of the commit.
  [[ "$OUT" =~ ^[0-9a-f]{40}$ && "$OUT" == "$record_sha"* ]] || die "the commit could not be resolved from that id"
  printf '%s\n' "$OUT" >"$STATE_DIR/deployed.tmp"
  mv -f -T "$STATE_DIR/deployed.tmp" "$STATE_DIR/deployed"
  log "recorded deployed=$OUT"
  echo "Recorded $OUT as the running version."
  exit 0
fi

status_dir_ready || die "the status folder could not be made safe: $STATUS_DIR"

# --- The report ---
# Fixed fields, validated values, no free text. lib/host-updater/status.ts reads it and knows every outcome code.
reported=0
report_tmp=""
quoted() {
  if [[ -n "$1" ]]; then printf '"%s"' "$1"; else printf 'null'; fi
}
drop_report_tmp() {
  if [[ -n "$report_tmp" ]]; then rm -f -- "$report_tmp" || true; fi
  report_tmp=""
}
# Each step returns on its own failure: errexit is off when the caller tests the result, as `finish` does.
report() { # <outcome> <candidate or ""> <schema changed: true, false or null>
  report_tmp="$(mktemp "$STATUS_DIR/.status.XXXXXX")" || return 1
  printf '{"time":"%s","outcome":"%s","candidate":%s,"deployed":%s,"schemaChanged":%s}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$(quoted "$2")" "$(quoted "$deployed")" "$3" >"$report_tmp" || return 1
  chmod 600 "$report_tmp" || return 1
  mv -f -T "$report_tmp" "$STATUS_DIR/status.json" || return 1
  report_tmp=""
  reported=1
  log "outcome=$1 candidate=${2:-none} deployed=${deployed:-none}"
}
finish() {
  local code=$?
  trap - EXIT
  # What a failed save left goes first: the next call would forget its name.
  drop_report_tmp
  if ((!reported)); then
    report check_failed "" null || log "stopped: the report could not be saved"
    drop_report_tmp
    if ((!code)); then code=1; fi
  fi
  exit "$code"
}
deployed=""
trap finish EXIT

read_deployed || die "the recorded deployed commit cannot be read"
if [[ -z "$deployed" ]]; then
  report no_record "" null
  exit 0
fi

step status git_checkout status --porcelain --untracked-files=normal || die "git status failed"
[[ -z "$OUT" ]] || die "the deploy checkout is not clean, or git could not read all of it"

# A wrong project name would make compose look at (or create) other, empty volumes.
step app-container compose 60 ps -q app || die "docker compose ps failed"
[[ "$OUT" =~ ^[0-9a-f]{12,64}$ ]] || die "no running app container in the compose project"
app_container="$OUT"

step app-started run 60 docker inspect --format '{{.State.StartedAt}}' "$app_container" || die "docker inspect failed"
[[ "$OUT" =~ ^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(\.[0-9]+)?Z$ ]] || die "the app's start time was not understood"
started_at="${BASH_REMATCH[1]}Z"

# The answer comes from the app: no more of it is taken than a valid one needs.
app_state() {
  compose 120 exec -T app node scripts/host-updater-state.mjs --project "$FACTORY_PROJECT_ID" --since "$started_at" | head -c 4096
}
step app-state app_state || die "the app's state could not be read"
reason='"(planning_task|playbook_run|workflow_step|plan_job|integration_merging|integration_attention|reflection|scheduled_job|session_preparing|finished_work_check|unknown_status)"'
expected='^\{"projectId":"'"$FACTORY_PROJECT_ID"'","integration":\{"status":"(empty|merging|ready|attention|unknown)","head":(null|"[0-9a-f]{40}")\},"dataSchemaVersion":([1-9][0-9]{0,5}),"busy":\[('"$reason(,$reason)*"')?\]\}$'
[[ "$OUT" =~ $expected ]] || die "the app's state was not in the expected form"
integration="${BASH_REMATCH[1]}"
head="${BASH_REMATCH[2]//\"/}"
schema="${BASH_REMATCH[3]}"
busy="${BASH_REMATCH[4]}"

if [[ -n "$busy" ]]; then
  log "busy=${busy//\"/}"
  if [[ "$busy" == '"integration_attention"' ]]; then
    report integration_attention "" null
  else
    report busy "" null
  fi
  exit 0
fi
[[ "$integration" == empty || "$integration" == ready ]] || die "the integration state and the busy reasons disagree"

step branch git_checkout rev-parse --quiet --verify "refs/heads/$BRANCH^{commit}" || die "the branch could not be read"
[[ "$OUT" =~ ^[0-9a-f]{40}$ ]] || die "the branch could not be read"
candidate="$OUT"

if [[ "$candidate" != "$deployed" ]]; then
  changed=null
  if step schema git_checkout show "$candidate:lib/mock-db.ts" &&
    [[ $'\n'"$OUT" =~ $'\n'export\ const\ CURRENT_DATA_SCHEMA_VERSION\ =\ \"([0-9]+)\" ]]; then
    if [[ "${BASH_REMATCH[1]}" == "$schema" ]]; then changed=false; else changed=true; fi
  fi
  report update_waiting "$candidate" "$changed"
  exit 0
fi

# The app's integration branch lives in its own repository, and the server may not have its commit: that is reported.
# A commit the server has but its branch does not contain is not a new version of the branch, and is not reported.
if [[ "$integration" == ready ]]; then
  if [[ "$head" == null ]]; then
    report integration_unavailable "" null
    exit 0
  fi
  code=0
  step integration-head git_checkout rev-parse --quiet --verify "$head^{commit}" || code=$?
  if ((code == 1)); then
    report integration_unavailable "" null
    exit 0
  fi
  ((code == 0)) || die "the integration commit could not be looked up"
fi
report up_to_date "" null
