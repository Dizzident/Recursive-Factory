#!/bin/bash
# Host updater (docs/decisions/0061-unattended-updates.md): brings the server to the newest commit of `main` that passed
# GitHub CI, by itself, when the app is idle, and goes back to the earlier version when the new one fails a check.
# What it does, minute by minute, and how to install and stop it: docs/HOST_UPDATER.md.
#
# Runs as the operator's own account (in the docker group, not root), from a copy installed outside every checkout, on a
# timer of that account (systemd --user). Never by an agent, a session or the app: none of them can write the copy, the
# config or the state folder, or reach this account's timer. What a commit on `main` changes reaches the server only
# through the image it builds and the files listed in HELD below; a change to those, and any link or submodule a commit
# adds, waits for a person (--accept). The folders the containers mount from the server come from this updater's config
# (DATA_DIR), not from the checkout, and are checked before any container starts.
#
#   host-updater.sh [--config FILE]                        one pass (the timer runs this every 5 minutes)
#   host-updater.sh [--config FILE] --record-deployed SHA  record the version that runs now, after a deploy by hand
#   host-updater.sh [--config FILE] --accept SHA           a person accepts the changes to server files up to SHA
#   host-updater.sh [--config FILE] --clear-failures       a person lets it try again after failed updates
#   host-updater.sh [--config FILE] --off | --on           the server's off switch
set -euo pipefail
umask 077
FIXED_PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
PATH="$FIXED_PATH"
export PATH

if [[ "$(id -u)" == 0 ]]; then
  echo "host-updater: run it as the operator's account, not as root" >&2
  exit 64
fi
: "${HOME:?host-updater: HOME is not set}"

config="${XDG_CONFIG_HOME:-$HOME/.config}/recursive-factory/updater.conf"
command=pass
argument=""
while (($#)); do
  case "$1" in
    --config)
      config="${2:?--config needs a file}"
      shift 2
      ;;
    --record-deployed | --accept)
      command="${1#--}"
      argument="${2:?$1 needs a commit}"
      shift 2
      ;;
    --clear-failures | --off | --on)
      command="${1#--}"
      shift
      ;;
    *)
      echo "usage: host-updater.sh [--config FILE] [--record-deployed SHA | --accept SHA | --clear-failures | --off | --on]" >&2
      exit 64
      ;;
  esac
done

LOG=""
log() {
  local line
  line="$(date -u +%Y-%m-%dT%H:%M:%SZ) $*"
  printf '%s\n' "$line"
  if [[ -n "$LOG" ]]; then printf '%s\n' "$line" >>"$LOG"; fi
}
# Stops the pass; once the status folder is ready the app is told that a check failed (the reason is in the log only).
REPORTING=0
fatal() {
  echo "host-updater: $1" >&2
  if [[ -n "$LOG" ]]; then log "stopped: $1"; fi
  exit 1
}
die() {
  if ((REPORTING)); then
    REPORTING=0
    report check_failed
  fi
  fatal "$1"
}

# A real file or folder (not a link) of this user that nobody else can write.
private_to_us() {
  [[ ! -L "$1" && -e "$1" ]] || return 1
  [[ "$(stat -c %u -- "$1")" == "$(id -u)" ]] || return 1
  local mode
  mode="$(stat -c %a -- "$1")" || return 1
  ((!(8#$mode & 8#022)))
}

# --- Configuration: KEY=VALUE lines, read and never sourced ---
DEPLOY_CHECKOUT=""
COMPOSE_PROJECT=""
GITHUB_REPO=""
HOST_PORT=""
BRANCH=main
FACTORY_PROJECT_ID=p-recursive-factory
STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/recursive-factory-updater"
DATA_DIR=""
ENV_FILE=""
REMOTE_URL=""
API_URL=https://api.github.com
IMAGE_REPO=recursive-factory
CI_WORKFLOW=.github/workflows/ci.yml
MIN_FREE_GB=15
QUIESCE_AFTER_MINUTES=60
QUIESCE_LIMIT_MINUTES=90
COOLDOWN_MINUTES=180
WATCH_MINUTES=10
BUILD_TIMEOUT_MINUTES=45
SCHEDULER_WAIT_SECONDS=420
DOOR_TIMEOUT_SECONDS=120
MAX_FAILURES=3
[[ -f "$config" ]] && private_to_us "$config" || die "the config file must exist, belong to this user and not be writable by others: $config"
while IFS= read -r line || [[ -n "$line" ]]; do
  [[ -z "$line" || "$line" == \#* ]] && continue
  [[ "$line" =~ ^([A-Z_]+)=(.*)$ ]] || die "the config file has a line that is not KEY=VALUE"
  key="${BASH_REMATCH[1]}"
  value="${BASH_REMATCH[2]}"
  case "$key" in
    DEPLOY_CHECKOUT | STATE_DIR | DATA_DIR | ENV_FILE) [[ "$value" =~ ^/[A-Za-z0-9._/-]+$ && "$value" != *..* ]] || die "$key must be an absolute path" ;;
    COMPOSE_PROJECT) [[ "$value" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || die "COMPOSE_PROJECT is not a compose project name" ;;
    GITHUB_REPO) [[ "$value" =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$ ]] || die "GITHUB_REPO must be owner/name" ;;
    HOST_PORT) [[ "$value" =~ ^[1-9][0-9]{0,4}$ ]] || die "HOST_PORT is not a port" ;;
    BRANCH) [[ "$value" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ && "$value" != *..* ]] || die "BRANCH is not a branch name" ;;
    FACTORY_PROJECT_ID) [[ "$value" =~ ^p-[a-z0-9_-]+$ ]] || die "FACTORY_PROJECT_ID is not a project id" ;;
    REMOTE_URL) [[ "$value" =~ ^(https://github\.com/[A-Za-z0-9._/-]+\.git|/[A-Za-z0-9._/-]+)$ ]] || die "REMOTE_URL must be a github.com address or an absolute path" ;;
    API_URL) [[ "$value" =~ ^https://[A-Za-z0-9.-]+$ ]] || die "API_URL must be an https address" ;;
    IMAGE_REPO) [[ "$value" =~ ^[a-z0-9][a-z0-9._-]*$ ]] || die "IMAGE_REPO is not an image name" ;;
    CI_WORKFLOW) [[ "$value" =~ ^\.github/workflows/[A-Za-z0-9._-]+\.ya?ml$ ]] || die "CI_WORKFLOW must be a workflow file" ;;
    MIN_FREE_GB | QUIESCE_AFTER_MINUTES | QUIESCE_LIMIT_MINUTES | COOLDOWN_MINUTES | WATCH_MINUTES | BUILD_TIMEOUT_MINUTES | SCHEDULER_WAIT_SECONDS | DOOR_TIMEOUT_SECONDS | MAX_FAILURES)
      [[ "$value" =~ ^[0-9]{1,6}$ ]] || die "$key must be a number"
      ;;
    *) die "the config file has an unknown key: $key" ;;
  esac
  printf -v "$key" '%s' "$value"
done <"$config"
[[ -n "$DEPLOY_CHECKOUT" && -n "$COMPOSE_PROJECT" && -n "$GITHUB_REPO" && -n "$HOST_PORT" ]] || die "DEPLOY_CHECKOUT, COMPOSE_PROJECT, GITHUB_REPO and HOST_PORT must be set"
[[ -n "$REMOTE_URL" ]] || REMOTE_URL="https://github.com/$GITHUB_REPO.git"
# The app accepts a request to start nothing new of at most three hours (lib/host-updater/quiesce.ts). The wait fits in
# one, and so do the build, the scheduler's wait, the watch and an hour for the backup and the other checks; the request
# is made longer at each step of an update, up to three hours from its start.
((QUIESCE_LIMIT_MINUTES <= 180 && BUILD_TIMEOUT_MINUTES + WATCH_MINUTES + SCHEDULER_WAIT_SECONDS / 60 + 60 <= 180)) ||
  die "QUIESCE_LIMIT_MINUTES, or BUILD_TIMEOUT_MINUTES, WATCH_MINUTES and SCHEDULER_WAIT_SECONDS, are more than the app accepts"
((DOOR_TIMEOUT_SECONDS >= 1 && DOOR_TIMEOUT_SECONDS <= 600)) || die "DOOR_TIMEOUT_SECONDS must be from 1 to 600"

# --- State folder, log and locks ---
mkdir -p -m 700 -- "$STATE_DIR"
private_to_us "$STATE_DIR" || die "the state folder must belong to this user and not be writable by others: $STATE_DIR"
mkdir -p -m 700 -- "$STATE_DIR/home" "$STATE_DIR/docker"
: >>"$STATE_DIR/updater.log"
chmod 600 "$STATE_DIR/updater.log"
if (($(stat -c %s -- "$STATE_DIR/updater.log") > 5000000)); then mv -f -- "$STATE_DIR/updater.log" "$STATE_DIR/updater.log.1"; fi
LOG="$STATE_DIR/updater.log"

# The server's off switch needs no lock: it takes effect at the next pass, and an update that runs finishes or is undone.
case "$command" in
  off)
    put_off() { printf '%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$STATE_DIR/off.tmp" && mv -f -T -- "$STATE_DIR/off.tmp" "$STATE_DIR/off"; }
    put_off
    log "switched off on the server"
    echo "Automatic updates are off. An update already running finishes or is undone first."
    exit 0
    ;;
  on)
    rm -f -- "$STATE_DIR/off"
    log "switched on on the server"
    echo "Automatic updates are on."
    exit 0
    ;;
esac

[[ -d "$DEPLOY_CHECKOUT/.git" && ! -L "$DEPLOY_CHECKOUT" ]] && private_to_us "$DEPLOY_CHECKOUT" || die "the deploy checkout must be a git checkout of this user that others cannot write"
# The folders the containers mount from the server (docker-compose.yml: RF_HOST_LOGS_DIR, RF_HOST_UPDATER_STATUS_DIR)
# and the deploy lock: from this config, so that nothing a commit contains decides what the containers reach on the host.
if [[ -z "$DATA_DIR" ]]; then
  DATA_DIR="$DEPLOY_CHECKOUT/.data"
  if [[ ! -e "$DATA_DIR" ]]; then mkdir -m 755 -- "$DATA_DIR"; fi
fi
STATUS_DIR="$DATA_DIR/updater-status"
if [[ -d "$DATA_DIR" && ! -L "$DATA_DIR" && ! -e "$STATUS_DIR" && ! -L "$STATUS_DIR" ]]; then mkdir -m 700 -- "$STATUS_DIR"; fi
private_to_us "$DATA_DIR" && private_to_us "$STATUS_DIR" || die "DATA_DIR and its updater-status folder must be folders of this user that others cannot write: $DATA_DIR"
# Compose reads the one .env that exists: in the deploy checkout only a link to ENV_FILE (when set; private_to_us also
# refuses an ENV_FILE that is itself a link), never a copy, so that the secrets are read from one file and a change to
# the live file counts.
env_link_ok() {
  local env="$DEPLOY_CHECKOUT/.env"
  if [[ -n "$ENV_FILE" ]]; then
    [[ -L "$env" && "$(readlink -- "$env")" == "$ENV_FILE" && -f "$ENV_FILE" ]] && private_to_us "$ENV_FILE" && private_to_us "$(dirname -- "$ENV_FILE")"
  else
    [[ ! -e "$env" && ! -L "$env" ]]
  fi
}
# The mounted folders are this user's and never links: looked at again before every container starts.
mounts_ok() {
  private_to_us "$DATA_DIR" && private_to_us "$STATUS_DIR" || return 1
  [[ ! -L "$DATA_DIR/logs" ]] || return 1
  [[ ! -e "$DATA_DIR/logs" || -d "$DATA_DIR/logs" ]] || return 1
}

exec 9>>"$STATE_DIR/lock"
if ! flock -n 9; then
  log "another pass holds the lock"
  if [[ "$command" != pass ]]; then die "another pass holds the lock: try again"; fi
  exit 0
fi

# Children start from an empty environment in /, without the two locks, so nothing of the caller's shell (DOCKER_HOST,
# COMPOSE_*, proxy or git settings) reaches them and a child that outlives a pass holds no lock. Leading NAME=VALUE
# arguments are passed on.
clean() (
  cd / || exit 126
  exec 8>&- 9>&-
  exec env -i PATH="$FIXED_PATH" LANG=C HOME="$STATE_DIR/home" DOCKER_CONFIG="$STATE_DIR/docker" \
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 "$@" </dev/null
)
now() { date +%s; }
iso() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ; }
git_() { clean timeout --kill-after=10 180 git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.quotePath=false --no-replace-objects -C "$DEPLOY_CHECKOUT" "$@" 2>/dev/null; }
docker_() {
  local seconds="$1"
  shift
  clean timeout --kill-after=10 "$seconds" docker "$@" 2>/dev/null
}
APP_IMAGE=""
HOST_IMAGE=""
compose_() {
  local seconds="$1"
  shift
  # A container that compose creates mounts the host folders: only while they are this user's and not links.
  if [[ "$1" == run || "$1" == up ]] && ! mounts_ok; then
    log "a folder compose mounts is a link or not the updater's own: nothing is started"
    return 1
  fi
  # And compose reads the one live .env through the checked link, never a copy.
  if [[ "$1" == run || "$1" == up ]] && ! env_link_ok; then
    log "the deploy checkout's .env is not the checked link to ENV_FILE: nothing is started"
    return 1
  fi
  clean RF_APP_IMAGE="${APP_IMAGE:-$IMAGE_REPO:local}" RF_AGENT_HOST_IMAGE="${HOST_IMAGE:-$IMAGE_REPO:local}" \
    RF_HOST_LOGS_DIR="$DATA_DIR/logs" RF_HOST_UPDATER_STATUS_DIR="$STATUS_DIR" timeout --kill-after=10 "$seconds" \
    docker compose --project-name "$COMPOSE_PROJECT" --project-directory "$DEPLOY_CHECKOUT" -f "$DEPLOY_CHECKOUT/docker-compose.yml" "$@" 2>/dev/null
}
curl_() { clean timeout --kill-after=5 40 curl --silent --show-error --max-time 30 "$@" 2>/dev/null; }

# --- Small state files, each written whole ---
put() { # <name> <text>
  printf '%s\n' "$2" >"$STATE_DIR/$1.tmp"
  mv -f -T -- "$STATE_DIR/$1.tmp" "$STATE_DIR/$1"
}
get() { # <name>: the file's first line, or nothing
  local file="$STATE_DIR/$1"
  [[ -f "$file" && ! -L "$file" ]] || return 0
  head -n 1 -- "$file"
}
drop() { rm -f -- "$STATE_DIR/$1"; }
number() { # <name>: the file as a number, 0 when absent or not a number
  local value
  value="$(get "$1")"
  [[ "$value" =~ ^[0-9]{1,12}$ ]] && printf '%s' "$value" || printf 0
}

# The version that runs: "<commit> <app image id> <agent host image id>".
REC_COMMIT=""
REC_APP=""
REC_HOST=""
read_record() {
  local text
  text="$(get deployed)"
  [[ -n "$text" ]] || return 1
  [[ "$text" =~ ^([0-9a-f]{40})\ (sha256:[0-9a-f]{64})\ (sha256:[0-9a-f]{64})$ ]] || die "the recorded version cannot be read: run --record-deployed"
  REC_COMMIT="${BASH_REMATCH[1]}"
  REC_APP="${BASH_REMATCH[2]}"
  REC_HOST="${BASH_REMATCH[3]}"
}
tag_of() { printf '%s:id-%s' "$IMAGE_REPO" "${1:7:12}"; }

# --- The status the app reads (lib/host-updater/status.ts): fixed fields, validated values, no free text ---
candidate=""
schema_changed=null
quoted() { if [[ -n "$1" ]]; then printf '"%s"' "$1"; else printf 'null'; fi; }
report() { # <outcome>
  local tmp copies=0 megabytes=0
  if [[ "$(get saved_copies)" =~ ^([0-9]{1,6})\ ([0-9]{1,9})$ ]]; then
    copies="${BASH_REMATCH[1]}"
    megabytes="${BASH_REMATCH[2]}"
  fi
  tmp="$(mktemp "$STATUS_DIR/.status.XXXXXX")" || fatal "the status file could not be saved"
  printf '{"time":"%s","outcome":"%s","candidate":%s,"deployed":%s,"schemaChanged":%s,"savedCopies":%s,"savedCopiesMb":%s}\n' \
    "$(iso "$(now)")" "$1" "$(quoted "$candidate")" "$(quoted "$REC_COMMIT")" "$schema_changed" "$copies" "$megabytes" >"$tmp" &&
    chmod 600 "$tmp" && mv -f -T -- "$tmp" "$STATUS_DIR/status.json" || {
    rm -f -- "$tmp"
    fatal "the status file could not be saved"
  }
  log "outcome=$1 candidate=${candidate:-none} deployed=${REC_COMMIT:-none}"
  # A wait for an idle app ends with any outcome that is not about the app or about CI: the next wait starts afresh.
  case "$1" in
    busy | quiescing | gave_up_waiting | updating | ci_waiting | ci_failed | github_unreachable | door_unavailable | disk_low | check_failed) ;;
    *) drop waiting ;;
  esac
}
# The last 20 updates, kept here and copied for the app (lib/host-updater/status.ts reads the copy).
HISTORY_PY='
import json, sys
path, *a = sys.argv[1:]
keys = ["id", "from", "to", "startedAt", "endedAt", "result", "reason", "hostUpdated", "dataRestored", "savedCopy"]
entry = dict(zip(keys, a))
entry["reason"] = entry["reason"] or None
entry["savedCopy"] = entry["savedCopy"] or None
entry["hostUpdated"] = entry["hostUpdated"] == "1"
entry["dataRestored"] = entry["dataRestored"] == "1"
try:
    with open(path) as f:
        updates = [u for u in json.load(f)["updates"] if isinstance(u, dict) and u.get("id") != entry["id"]]
except Exception:
    updates = []
print(json.dumps({"updates": (updates + [entry])[-20:]}, separators=(",", ":")))
'
record_update() { # <result> <reason or ""> <data restored 0/1> <saved copy or "">
  python3 -I -S -c "$HISTORY_PY" "$STATE_DIR/history.json" "$P_id" "$P_from" "$P_to" "$(iso "$P_started")" "$(iso "$(now)")" "$1" "$2" \
    "$([[ "$P_host" == replaced || "$P_host" == resumed ]] && echo 1 || echo 0)" "$3" "$4" >"$STATE_DIR/history.json.tmp" || die "the list of updates could not be written"
  mv -f -T -- "$STATE_DIR/history.json.tmp" "$STATE_DIR/history.json"
  cp -- "$STATE_DIR/history.json" "$STATUS_DIR/.history.tmp" && chmod 600 "$STATUS_DIR/.history.tmp" && mv -f -T -- "$STATUS_DIR/.history.tmp" "$STATUS_DIR/history.json"
  log "update id=$P_id from=$P_from to=$P_to result=$1 reason=${2:-none} restored=$3"
}

# --- The request that the app start nothing new (lib/host-updater/quiesce.ts) ---
QUIESCE="$STATUS_DIR/quiesce.json"
Q_SINCE=""
Q_UNTIL=""
read_quiesce() {
  Q_SINCE=""
  Q_UNTIL=""
  local text
  text="$(get quiesce)"
  [[ "$text" =~ ^([0-9]{1,12})\ ([0-9]{1,12})$ ]] || return 1
  Q_SINCE="${BASH_REMATCH[1]}"
  Q_UNTIL="${BASH_REMATCH[2]}"
}
# A request in force now: neither ended nor in the future (a clock that went back).
quiesce_active() {
  local t
  read_quiesce || return 1
  t="$(now)"
  ((Q_SINCE <= t && t < Q_UNTIL))
}
write_quiesce() { # <since> <until>, epoch seconds
  printf '{"since":"%s","until":"%s"}\n' "$(iso "$1")" "$(iso "$2")" >"$STATUS_DIR/.quiesce.tmp"
  chmod 600 "$STATUS_DIR/.quiesce.tmp"
  mv -f -T -- "$STATUS_DIR/.quiesce.tmp" "$QUIESCE"
  put quiesce "$1 $2"
  log "asked the app to start nothing new until $(iso "$2")"
}
quiesce() { # <minutes>: from now
  local since
  since="$(now)"
  write_quiesce "$since" $((since + $1 * 60))
}
# During an update: the request is made longer at every step, never shorter, and never past three hours from the
# update's start (the app ignores a longer one, lib/host-updater/quiesce.ts).
renew_quiesce() {
  local t ends cap
  t="$(now)"
  read_quiesce || return 0
  ends=$((t + (WATCH_MINUTES + 60) * 60))
  cap=$((Q_SINCE + 3 * 3600 - 60))
  ((ends > cap)) && ends=$cap
  ((ends > Q_UNTIL && ends > t)) || return 0
  write_quiesce "$Q_SINCE" "$ends"
}
release() {
  if [[ -e "$QUIESCE" || -e "$STATE_DIR/quiesce" ]]; then
    rm -f -- "$QUIESCE"
    drop quiesce
    log "the app may start new work again"
  fi
}

# --- What the app says (scripts/host-updater-state.mjs --format 2, in the app container, read-only) ---
S_DEPLOY=""
S_VERSION=""
S_BUSY=""
S_SCHEDULER=""
APP_ID=""
APP_STARTED=""
compose_up() { # <service>: started on $APP_IMAGE / $HOST_IMAGE, only while the mounted folders are safe (compose_)
  compose_ 300 up -d --no-deps --no-build --force-recreate "$1" >/dev/null
}
container_of() { # <service>
  local out
  out="$(compose_ 60 ps -q "$1")" || return 1
  [[ "$out" =~ ^[0-9a-f]{12,64}$ ]] || return 1
  printf '%s' "$out"
}
image_of() { # <container>
  local out
  out="$(docker_ 60 inspect --format '{{.Image}}' "$1")" || return 1
  [[ "$out" =~ ^sha256:[0-9a-f]{64}$ ]] || return 1
  printf '%s' "$out"
}
# "<running> <restarts> <started epoch>" of a container.
state_of() {
  local out
  out="$(docker_ 60 inspect --format '{{.State.Running}} {{.RestartCount}} {{.State.StartedAt}}' "$1")" || return 1
  [[ "$out" =~ ^(true|false)\ ([0-9]+)\ ([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(\.[0-9]+)?Z$ ]] || return 1
  printf '%s %s %s' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "$(date -u -d "${BASH_REMATCH[3]}Z" +%s)"
}
# Exactly the five fields of format 2, each checked; prints "<deploy> <version> <busy,...|-> <scheduler time|->".
STATE_PY='
import json, re, sys
d = json.loads(sys.stdin.read())
assert isinstance(d, dict) and list(d) == ["projectId", "deploy", "dataSchemaVersion", "busy", "schedulerRanAt"]
assert d["projectId"] == sys.argv[1] and d["deploy"] in ("auto", "ask")
v, b, s = d["dataSchemaVersion"], d["busy"], d["schedulerRanAt"]
assert type(v) is int and v >= 1
assert isinstance(b, list) and all(isinstance(x, str) and re.fullmatch("[a-z_]{1,40}", x) for x in b)
assert s is None or (isinstance(s, str) and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z", s))
print(d["deploy"], v, ",".join(b) or "-", s or "-")
'
# The door to main (lib/must-ask/main-door.ts), asked in the running app about the whole change from the recorded version
# to <candidate> (scripts/host-update-door.mjs): "allowed" only when it ends with 0 and its first line names exactly
# that commit; "waits" when it ends with 2 and says so (a person's answer is among what it waits for); "unchecked" when
# it ends with 3 and says so (the app could not read or check all of it, and no answer of a person ends that); anything
# else, an older app without the script included, "unavailable". Only "allowed" lets an update start. It prints only
# the verdict: its log lines go to stderr.
door_verdict() { # <candidate>
  local out code=0 first LC_ALL=C
  # At most DOOR_TIMEOUT_SECONDS, and at most 8 KB: one byte more is read only to see that the answer was longer, which
  # counts as no answer (the script prints far less, lib/host-updater/door-answer.ts).
  out="$(compose_ "$DOOR_TIMEOUT_SECONDS" exec -T app node dist/host-update-door.js "$FACTORY_PROJECT_ID" "$REC_COMMIT" "$1" | head -c 8193)" || code=$?
  if ((code == 0 && ${#out} > 8192)); then code=125; fi
  first="${out%%$'\n'*}"
  if ((code == 0)) && [[ "$first" == "DOOR-ALLOWED $1" ]]; then
    printf 'allowed'
  elif ((code == 2)) && [[ "$first" == "DOOR-WAITS $1" ]]; then
    log "the door to main holds $1: $(printf '%s' "${out#*$'\n'}" | tr '\n' ' ' | tr -cd '[:print:]' | head -c 600)" >&2
    printf 'waits'
  elif ((code == 3)) && [[ "$first" == "DOOR-UNCHECKED $1" ]]; then
    log "the door to main could not check all of $1: $(printf '%s' "${out#*$'\n'}" | tr '\n' ' ' | tr -cd '[:print:]' | head -c 600)" >&2
    printf 'unchecked'
  else
    log "the door to main could not answer about $1 (exit=$code)" >&2
    printf 'unavailable'
  fi
}
app_state() { # [all]: with "all", turns that ended during the quiet time count too
  local out state
  APP_ID="$(container_of app)" || return 1
  state="$(state_of "$APP_ID")" || return 1
  APP_STARTED="${state##* }"
  local args=(--project "$FACTORY_PROJECT_ID" --since "$(iso "$APP_STARTED")" --format 2)
  # While a request holds, sessions queued for a merge wait (runIntegration starts none), so they do not count as busy.
  if quiesce_active; then
    args+=(--gated)
    if [[ "${1:-}" != all ]]; then args+=(--quiet-since "$(iso "$Q_SINCE")"); fi
  fi
  out="$(compose_ 120 exec -T app node scripts/host-updater-state.mjs "${args[@]}" | head -c 4096)" || return 1
  out="$(python3 -I -S -c "$STATE_PY" "$FACTORY_PROJECT_ID" <<<"$out")" || return 1
  read -r S_DEPLOY S_VERSION S_BUSY S_SCHEDULER <<<"$out"
  [[ "$S_BUSY" != - ]] || S_BUSY=""
  [[ "$S_SCHEDULER" != - ]] || S_SCHEDULER=""
}

# --- main and its checks ---
schema_at() { # <commit>: CURRENT_DATA_SCHEMA_VERSION in that commit, or nothing
  local text
  text="$(git_ show "$1:lib/mock-db.ts")" || return 0
  [[ $'\n'"$text" =~ $'\n'export\ const\ CURRENT_DATA_SCHEMA_VERSION\ =\ \"([0-9]+)\" ]] && printf '%s' "${BASH_REMATCH[1]}"
  return 0
}
# Files that run on the server itself, outside the image: compose reads the compose file and .env files, docker builds
# with the Dockerfile and .dockerignore, this updater and the deploy scripts run here, the network check runs here, and
# the CI workflows decide what "passed CI" means. Anything tracked under .data could replace a folder compose mounts
# from the checkout (a link to a host folder, mounted read-write by the root Docker daemon). A change to any of them is
# deployed only after a person's --accept.
HELD='^(docker-compose[^/]*\.ya?ml|compose[^/]*\.ya?ml|Dockerfile[^/]*|\.dockerignore|scripts/host-updater[^/]*|scripts/deploy-[^/]*|scripts/check-agent-host-network\.sh|\.github(/.*)?|\.data(/.*)?)$|(^|/)\.env[^/]*$'
held_changes() { # <from> <to>: prints the held files that differ; fails when git cannot tell
  local names
  names="$(git_ diff --name-only --no-renames -z "$1" "$2" | tr '\0' '\n')" || return 1
  printf '%s\n' "$names" | grep -E "$HELD" || true
}
# Links and submodules a commit adds or changes anywhere: a link can point a held file or a folder outside the checkout,
# and a submodule brings code from elsewhere. Each waits for a person too.
# `git diff --raw -z` gives a header and a path per change, each ended by NUL; read by position, so that a path that
# starts with ":" is never taken for a header.
LINKS_PY='
import sys
parts = sys.stdin.buffer.read().split(b"\0")
if parts and parts[-1] == b"":
    parts.pop()
assert len(parts) % 2 == 0
for header, path in zip(parts[0::2], parts[1::2]):
    fields = header.split(b" ")
    assert header.startswith(b":") and len(fields) >= 5
    if fields[0][1:] in (b"120000", b"160000") or fields[1] in (b"120000", b"160000"):
        sys.stdout.buffer.write(path + b"\n")
'
link_changes() { # <from> <to>: prints their paths; fails when git cannot tell
  git_ diff --raw --no-renames --no-abbrev -z "$1" "$2" | python3 -I -S -c "$LINKS_PY"
}
# success, pending, failed or unreachable: every push run of the CI workflow on exactly this commit, on main or
# rf/integration of this repository (not a fork), as GitHub reports its newest attempt. All must have finished with
# success; one that never finishes keeps the commit waiting (ci_waiting) and nothing is deployed.
CI_PY='
import json, sys
sha, repo, path, branch = sys.argv[1:5]
runs = json.loads(sys.stdin.read())["workflow_runs"]
assert isinstance(runs, list)
mine = [r for r in runs if isinstance(r, dict) and r.get("path") == path and r.get("head_sha") == sha and r.get("event") == "push"
        and isinstance(r.get("head_repository"), dict) and str(r["head_repository"].get("full_name")).lower() == repo.lower()
        and r.get("head_branch") in (branch, "rf/integration")]
done = [r for r in mine if r.get("status") == "completed"]
print("failed" if any(r.get("conclusion") != "success" for r in done) else "pending" if not done or len(done) < len(mine) else "success")
'
ci_state() { # <commit>
  local out
  out="$(curl_ --proto =https -H "Accept: application/vnd.github+json" "$API_URL/repos/$GITHUB_REPO/actions/runs?head_sha=$1&event=push&per_page=100" | head -c 2000000)" || {
    echo unreachable
    return 0
  }
  python3 -I -S -c "$CI_PY" "$1" "$GITHUB_REPO" "$CI_WORKFLOW" "$BRANCH" <<<"$out" 2>/dev/null || echo unreachable
}
is_failed() { grep -qxF -- "$1" "$STATE_DIR/failed" 2>/dev/null; }
# held files and links between <from> and <to>, one per line; fails when git cannot tell
held_between() {
  local files links
  files="$(held_changes "$1" "$2")" || return 1
  links="$(link_changes "$1" "$2")" || return 1
  printf '%s' "$files${links:+${files:+$'\n'}$links}"
}
# main can move again between two passes, or while one waits. The candidate is the newest commit of main's first-parent
# line after the deployed one that passed CI, was never rolled back, and holds no change a person must accept; the tip
# first. When the tip is not such a commit, one more request lists the recent push runs and the line is walked back
# from the tip (at most 200 commits that contain the deployed one); a commit found there is asked about by itself before
# it is taken. Sets: candidate (empty when none), tip_state (the tip's own reason: rolled_back,
# needs_person, success, pending, failed or unreachable) and held (the tip's held files, for the log).
tip_state=""
held=""
base=""
base_for() { # <commit>: sets base, the deployed commit or a person's accepted commit between it and <commit>
  local accepted
  accepted="$(get accepted)"
  base="$REC_COMMIT"
  if [[ "$accepted" =~ ^[0-9a-f]{40}$ ]] && git_ merge-base --is-ancestor "$REC_COMMIT" "$accepted" && git_ merge-base --is-ancestor "$accepted" "$1"; then
    base="$accepted"
  fi
}
# Nothing after <commit> on main changes a file that <commit>'s update brings: never a commit that main reverted or
# replaced since. Fails when git cannot tell.
overlap_free() { # <commit> <tip>
  local brought later
  brought="$(git_ diff --name-only --no-renames -z "$REC_COMMIT" "$1" | tr '\0' '\n' | LC_ALL=C sort -u)" || return 1
  later="$(git_ diff --name-only --no-renames -z "$1" "$2" | tr '\0' '\n' | LC_ALL=C sort -u)" || return 1
  [[ -z "$(LC_ALL=C comm -12 <(printf '%s\n' "$brought") <(printf '%s\n' "$later") | sed '/^$/d' | head -n 1)" ]]
}
choose_candidate() { # <tip>
  local tip="$1" out list c state h tip_base asked=0 unreachable=0
  candidate=""
  held=""
  base_for "$tip"
  tip_base="$base"
  held="$(held_between "$tip_base" "$tip")" || die "git could not list the changed files"
  if is_failed "$tip"; then
    tip_state=rolled_back
  elif [[ -n "$held" ]]; then
    tip_state=needs_person
  else
    tip_state="$(ci_state "$tip")"
  fi
  if [[ "$tip_state" == success ]]; then
    candidate="$tip"
    return 0
  fi
  [[ "$tip_state" != unreachable ]] || return 0
  if ! out="$(curl_ --proto =https -H "Accept: application/vnd.github+json" "$API_URL/repos/$GITHUB_REPO/actions/runs?event=push&per_page=100" | head -c 2000000)"; then
    tip_state=unreachable
    return 0
  fi
  # --ancestry-path: only commits that contain the deployed one (it can have reached main as a second parent).
  list="$(git_ rev-list --first-parent --ancestry-path --max-count=200 "$REC_COMMIT..$tip")" || die "git could not list the commits of $BRANCH"
  while read -r c; do
    [[ "$c" =~ ^[0-9a-f]{40}$ && "$c" != "$tip" ]] || continue
    # Never backwards: each one is checked again, whatever the listing gave.
    git_ merge-base --is-ancestor "$REC_COMMIT" "$c" || continue
    is_failed "$c" && continue
    overlap_free "$c" "$tip" || continue
    base_for "$c"
    h="$(held_between "$base" "$c")" || die "git could not list the changed files"
    [[ -z "$h" ]] || continue
    state="$(python3 -I -S -c "$CI_PY" "$c" "$GITHUB_REPO" "$CI_WORKFLOW" "$BRANCH" <<<"$out" 2>/dev/null)" || state=unreachable
    if [[ "$state" == unreachable ]]; then
      unreachable=1
      continue
    fi
    [[ "$state" == success ]] || continue
    # The list of recent runs can miss some of a commit's runs: the one taken is asked about by itself, as the tip is.
    # At most two such requests a pass, since GitHub allows 60 an hour without a credential.
    ((asked < 2)) || break
    asked=$((asked + 1))
    state="$(ci_state "$c")"
    if [[ "$state" == unreachable ]]; then
      unreachable=1
      continue
    fi
    [[ "$state" == success ]] || continue
    log "the newest commit of $BRANCH, ${tip:0:12}, is not ready ($tip_state): taking ${c:0:12}, the newest one that is"
    candidate="$c"
    return 0
  done <<<"$list"
  base="$tip_base"
  # GitHub did not answer about a commit that could have been taken: said as such, and a request to the app stays.
  if ((unreachable)); then tip_state=unreachable; fi
}
# The time the updater began waiting for <candidate>, or for an earlier candidate it contains: main moving on while the
# updater waits for an idle app does not start the wait again. Sets waiting_since and writes "waiting".
waiting_since=""
note_waiting() { # <candidate> <now>
  local w c s
  w="$(get waiting)"
  waiting_since="$2"
  if [[ "$w" =~ ^([0-9a-f]{40})\ ([0-9]+)$ ]]; then
    c="${BASH_REMATCH[1]}"
    s="${BASH_REMATCH[2]}"
    if ((s <= $2)) && { [[ "$c" == "$1" ]] || git_ merge-base --is-ancestor "$c" "$1"; }; then
      waiting_since="$s"
    fi
  fi
  put waiting "$1 $waiting_since"
}
free_gb() { # the least free space, in GB, of docker's folder and the state folder
  local root a b
  root="$(docker_ 30 info --format '{{.DockerRootDir}}')" || return 1
  [[ "$root" =~ ^/[A-Za-z0-9._/-]*$ ]] || return 1
  a="$(df -B1G --output=avail -- "$root" | tail -n 1 | tr -d ' G')" || return 1
  b="$(df -B1G --output=avail -- "$STATE_DIR" | tail -n 1 | tr -d ' G')" || return 1
  [[ "$a" =~ ^[0-9]+$ && "$b" =~ ^[0-9]+$ ]] || return 1
  printf '%s' "$((a < b ? a : b))"
}

# --- Scripts the app container runs with its own node and better-sqlite3; they print nothing of the data ---
# A copy made with SQLite's backup, opened again and checked whole before anything changes.
BACKUP_JS='const fs=require("fs"),path=require("path"),D=require("better-sqlite3");(async()=>{process.umask(0o077);const name=process.argv[1];if(!/^auto-update-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}\.sqlite$/.test(name))throw 0;const db=process.env.RF_DB_PATH,dir=path.join(path.dirname(db),"backups");fs.mkdirSync(dir,{recursive:true,mode:0o700});const out=path.join(dir,name);if(fs.existsSync(out))throw 0;const l=new D(db,{readonly:true,fileMustExist:true});await l.backup(out);l.close();fs.chmodSync(out,0o600);const b=new D(out,{readonly:true,fileMustExist:true});const ok=b.pragma("integrity_check",{simple:true});const v=b.prepare("SELECT value FROM metadata WHERE key=?").get("data_schema_version")?.value;b.close();if(ok!=="ok"||!/^[1-9][0-9]*$/.test(String(v)))throw 0;console.log("ok "+v)})().catch(()=>{console.error("backup failed");process.exit(1)})'
VERSION_JS='const D=require("better-sqlite3");try{const d=new D(process.env.RF_DB_PATH,{readonly:true,fileMustExist:true});const v=d.prepare("SELECT value FROM metadata WHERE key=?").get("data_schema_version")?.value;d.close();if(!/^[1-9][0-9]*$/.test(String(v)))throw 0;console.log(v)}catch{process.exit(1)}'
# Keeps what the new version wrote as a copy, then puts the backup in place of the database (and drops its WAL files).
RESTORE_JS='const fs=require("fs"),path=require("path"),D=require("better-sqlite3");(async()=>{process.umask(0o077);const[name,copyName]=process.argv.slice(1);if(!/^auto-update-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}\.sqlite$/.test(name)||!/^failed-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}\.sqlite$/.test(copyName))throw 0;const db=process.env.RF_DB_PATH,dir=path.join(path.dirname(db),"backups"),backup=path.join(dir,name),copy=path.join(dir,copyName);const b=new D(backup,{readonly:true,fileMustExist:true});if(b.pragma("integrity_check",{simple:true})!=="ok")throw 0;b.close();if(fs.existsSync(db)&&!fs.existsSync(copy)){const c=new D(db,{fileMustExist:true});await c.backup(copy);c.close();fs.chmodSync(copy,0o600)}const tmp=db+".restore-tmp";fs.copyFileSync(backup,tmp);fs.chmodSync(tmp,0o600);for(const s of["-wal","-shm"]){try{fs.unlinkSync(db+s)}catch(e){if(e.code!=="ENOENT")throw e}}fs.renameSync(tmp,db);const r=new D(db,{readonly:true});const v=r.prepare("SELECT value FROM metadata WHERE key=?").get("data_schema_version")?.value;r.close();console.log("restored "+v)})().catch(()=>{console.error("restore failed");process.exit(1)})'
# Our own backups only: the newest three, and the one to keep (the last known good). Copies of failed versions are kept
# and counted: they can hold records no other copy has, and deleting them is a person's decision.
PRUNE_JS='const fs=require("fs"),path=require("path");const keep=process.argv[1]||"",only=process.argv[2]==="count";const dir=path.join(path.dirname(process.env.RF_DB_PATH),"backups");let n=0,c=0,b=0;const all=fs.existsSync(dir)?fs.readdirSync(dir):[];const names=all.filter(f=>/^auto-update-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}\.sqlite$/.test(f)).sort().reverse();for(const f of only?[]:names.slice(3))if(f!==keep){fs.unlinkSync(path.join(dir,f));n++}for(const f of all.filter(f=>/^failed-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}\.sqlite$/.test(f))){c++;b+=fs.statSync(path.join(dir,f)).size}console.log("pruned "+n+" copies "+c+" bytes "+b)'

# --- An update in progress: "<key>=<value>" lines, rewritten whole before each step ---
# Every step is written down before it runs and is safe to run again, so that a pass cut off anywhere (a crash, a restart,
# a power cut, systemd's limit) is finished or undone by the next pass from what is written here.
P_phase=""
P_id=""
P_from=""
P_to=""
P_started=""
P_new=""
P_oldapp=""
P_oldhost=""
P_backup=""
P_oldschema=""
P_newschema=""
P_host=""
P_reason=""
P_copy=""
P_restored=""
P_result=""
P_FIELDS=(phase id from to started new oldapp oldhost backup oldschema newschema host reason copy restored result)
save_phase() { # <phase>
  P_phase="$1"
  local text="" field var
  for field in "${P_FIELDS[@]}"; do
    var="P_$field"
    text+="$field=${!var}"$'\n'
  done
  printf '%s' "$text" >"$STATE_DIR/phase.tmp"
  mv -f -T -- "$STATE_DIR/phase.tmp" "$STATE_DIR/phase"
  log "phase=$1 id=$P_id"
  renew_quiesce
  # The page sees each step: a long step (the build, a drain) is what keeps it at "updating".
  [[ "$1" == ending || "$1" == yield ]] || report updating
}
load_phase() {
  [[ -f "$STATE_DIR/phase" ]] || return 1
  local line key value
  while IFS= read -r line; do
    [[ "$line" =~ ^([a-z]+)=([A-Za-z0-9:._-]*)$ ]] || die "the saved update cannot be read: $STATE_DIR/phase"
    key="${BASH_REMATCH[1]}"
    value="${BASH_REMATCH[2]}"
    [[ " ${P_FIELDS[*]} " == *" $key "* ]] || die "the saved update cannot be read: $STATE_DIR/phase"
    printf -v "P_$key" '%s' "$value"
  done <"$STATE_DIR/phase"
  [[ "$P_phase" =~ ^(build|backup|yield|switch|started|host|watch|record|rollback|ending)$ && "$P_from" =~ ^[0-9a-f]{40}$ && "$P_to" =~ ^[0-9a-f]{40}$ && "$P_started" =~ ^[0-9]+$ ]] ||
    die "the saved update cannot be read: $STATE_DIR/phase"
  [[ "$P_host" =~ ^(|changed|draining|replacing|replaced|resumed)$ ]] || die "the saved update cannot be read: $STATE_DIR/phase"
}

ctl() { # <seconds> <agent-host-ctl arguments...>: the app's control tool for the agent host
  local seconds="$1"
  shift
  compose_ "$seconds" exec -T app node dist/agent-host-ctl.js "$@" >/dev/null
}
login_ok() {
  local code
  code="$(curl_ --proto =http -o /dev/null -w '%{http_code}' "http://127.0.0.1:$HOST_PORT/login")" || return 1
  [[ "$code" == 200 ]]
}
wait_login() { # <seconds>
  local deadline=$(($(now) + $1))
  until login_ok; do
    (($(now) < deadline)) || return 1
    sleep 5
  done
}
# The app container runs this image (an image id) and is running.
app_is() {
  local id state
  id="$(container_of app)" && [[ "$(image_of "$id")" == "$1" ]] && state="$(state_of "$id")" && [[ "${state%% *}" == true ]]
}
app_running() {
  local id state
  id="$(container_of app)" && state="$(state_of "$id")" && [[ "${state%% *}" == true ]]
}
network_check() {
  clean RF_APP_IMAGE="${APP_IMAGE:-$IMAGE_REPO:local}" RF_AGENT_HOST_IMAGE="${HOST_IMAGE:-$IMAGE_REPO:local}" \
    RF_HOST_LOGS_DIR="$DATA_DIR/logs" RF_HOST_UPDATER_STATUS_DIR="$STATUS_DIR" \
    COMPOSE="docker compose --project-name $COMPOSE_PROJECT --project-directory $DEPLOY_CHECKOUT -f $DEPLOY_CHECKOUT/docker-compose.yml" DOCKER=docker \
    timeout --kill-after=10 600 bash "$DEPLOY_CHECKOUT/scripts/check-agent-host-network.sh" >"$STATE_DIR/last-network-check.log" 2>&1
}
# hold-for-rollback in a one-off container of the given image, on the database as it is now, before an app starts on it.
# Fails unless the version's own script held every project's new tasks: it must end with one of <exit codes> and say
# so (HOLD-ALL-OK); an older script that does not know --hold-all ends with 0 and holds nothing, and says nothing.
hold_in_database() { # <image tag> <exit codes that count, such as "0" or "0 2">
  local code try out
  for try in 1 2; do
    code=0
    out="$(APP_IMAGE="$1" compose_ 180 run --rm --no-deps -T --entrypoint node app dist/hold-for-rollback.js --hold-all)" || code=$?
    log "hold-for-rollback in the database with $1 exit=$code"
    if [[ " $2 " == *" $code "* ]] && grep -qE '^HOLD-ALL-OK [0-9]+$' <<<"$out"; then return 0; fi
    # 2 means work that cannot change while the app is stopped (a plan still being written): the same answer again.
    ((try == 1 && code != 2)) || break
    sleep 10
  done
  return 1
}
FAIL=""
# The new app, from its start: running, the login page, the data version, the scheduler, the agent host, the two checks.
checks() {
  local id state deadline running restarts started ran
  deadline=$(($(now) + 60))
  while :; do
    id="$(container_of app)" && state="$(state_of "$id")" && [[ "$(image_of "$id")" == "$P_new" && "${state%% *}" == true ]] && break
    (($(now) < deadline)) || {
      FAIL=start_failed
      return 1
    }
    sleep 5
  done
  read -r running restarts started <<<"$state"
  wait_login 180 || {
    FAIL=login_page
    return 1
  }
  app_state && [[ "$S_VERSION" == "$P_newschema" ]] || {
    FAIL=data_version
    return 1
  }
  deadline=$(($(now) + SCHEDULER_WAIT_SECONDS))
  while :; do
    if [[ -n "$S_SCHEDULER" ]]; then
      ran="$(date -u -d "$S_SCHEDULER" +%s)" || ran=0
      ((ran >= started)) && break
    fi
    (($(now) < deadline)) || {
      FAIL=scheduler
      return 1
    }
    sleep 30
    app_state || {
      FAIL=scheduler
      return 1
    }
  done
  ctl 120 status || {
    FAIL=agent_host
    return 1
  }
  compose_ 300 exec -T app node scripts/check-git-token-isolation.mjs >"$STATE_DIR/last-isolation-check.log" || {
    FAIL=isolation_check
    return 1
  }
  network_check || {
    FAIL=network_check
    return 1
  }
}
# The agent host on the new image, only when its code changed (docs/AGENT_HOST.md, "Updating the host"). The steps are
# draining, replacing, replaced, resumed: each is saved before it runs and can run again. The drain pauses a turn only at
# its end and waits up to 12 hours for it (the unit's limit is longer); resume-all also ends a drain.
host_update() {
  case "$P_host" in
    changed | draining | replacing)
      P_host=draining
      save_phase host
      ctl 43500 drain 43200 || return 1
      P_host=replacing
      save_phase host
      HOST_IMAGE="$(tag_of "$P_new")"
      compose_up agent-host || return 1
      P_host=replaced
      save_phase host
      ;&
    replaced)
      HOST_IMAGE="$(tag_of "$P_new")"
      ctl 180 wait-ready 120 && ctl 600 resume-all || return 1
      P_host=resumed
      save_phase host
      ;&
    resumed)
      HOST_IMAGE="$(tag_of "$P_new")"
      network_check
      ;;
  esac
}
# Ten minutes on probation: the same container keeps running, never restarts, and the login page answers.
watch() {
  local id state deadline
  id="$(container_of app)" || return 1
  save_phase watch
  deadline=$(($(now) + WATCH_MINUTES * 60))
  while (($(now) < deadline)); do
    sleep 60
    [[ "$(container_of app)" == "$id" ]] && state="$(state_of "$id")" && [[ "$state" == "true 0 "* ]] || return 1
    login_ok || {
      sleep 10
      login_ok
    } || return 1
  done
}

# Old images and backups. Copies of the database that a failed version left (failed-*) are never deleted here: they can
# hold records that no other copy has. Their number and size are reported instead.
prune() {
  local keep=() previous list tag out
  keep+=("$(tag_of "$REC_APP")" "$(tag_of "$REC_HOST")")
  previous="$(get previous)"
  if [[ "$previous" =~ ^[0-9a-f]{40}\ (sha256:[0-9a-f]{64})\ (sha256:[0-9a-f]{64})$ ]]; then keep+=("$(tag_of "${BASH_REMATCH[1]}")" "$(tag_of "${BASH_REMATCH[2]}")"); fi
  list="$(docker_ 60 image ls --format '{{.Tag}} {{.CreatedAt}}' "$IMAGE_REPO")" || list=""
  while read -r tag; do keep+=("$IMAGE_REPO:$tag"); done < <(printf '%s\n' "$list" | grep -E '^id-[0-9a-f]{12} ' | sort -r -k2 | head -n 3 | cut -d' ' -f1)
  while read -r tag _; do
    [[ "$tag" =~ ^(id|build)-[0-9a-f]{12}$ ]] || continue
    [[ " ${keep[*]} " == *" $IMAGE_REPO:$tag "* ]] && continue
    docker_ 60 image rm "$IMAGE_REPO:$tag" >/dev/null && log "image untagged: $IMAGE_REPO:$tag" || log "image kept (in use or not removable): $IMAGE_REPO:$tag"
  done <<<"$list"
  if out="$(compose_ 120 exec -T app node -e "$PRUNE_JS" "$(get good_backup)")" && [[ "$out" =~ ^pruned\ ([0-9]+)\ copies\ ([0-9]+)\ bytes\ ([0-9]+)$ ]]; then
    put saved_copies "${BASH_REMATCH[2]} $(((BASH_REMATCH[3] + 999999) / 1000000))"
    log "backups pruned=${BASH_REMATCH[1]}; copies of failed versions kept=${BASH_REMATCH[2]} bytes=${BASH_REMATCH[3]}"
  else
    log "backups were not pruned"
  fi
}
# After a failed rollback nothing is deleted, but the copies of failed versions are counted for the page.
count_copies() {
  local out
  if out="$(compose_ 120 exec -T app node -e "$PRUNE_JS" "" count)" && [[ "$out" =~ ^pruned\ 0\ copies\ ([0-9]+)\ bytes\ ([0-9]+)$ ]]; then
    put saved_copies "${BASH_REMATCH[1]} $(((BASH_REMATCH[2] + 999999) / 1000000))"
  else
    log "the copies of failed versions could not be counted"
  fi
}

# Failed updates in a row, counted once per update: "<count> <update id>".
failure_count() {
  local text
  text="$(get failures)"
  [[ "$text" =~ ^([0-9]{1,6})( .*)?$ ]] && printf '%s' "${BASH_REMATCH[1]}" || printf 0
}
count_failure() { # <result>
  local text count
  text="$(get failures)"
  [[ "$text" == *" $P_id" ]] && return 0
  count="$(($(failure_count) + 1))"
  if [[ "$1" == rollback_failed ]]; then count="$MAX_FAILURES"; fi
  put failures "$count $P_id"
}
# The end of an update, written down first, then each part safe to repeat.
end_update() { # <result> <reason> <restored 0/1> <copy>
  P_result="$1"
  P_reason="$2"
  P_restored="$3"
  P_copy="$4"
  save_phase ending
  record_update "$1" "$2" "$3" "$4"
  if [[ "$1" == deployed ]]; then
    put failures 0
  else
    grep -qxF -- "$P_to" "$STATE_DIR/failed" 2>/dev/null || printf '%s\n' "$P_to" >>"$STATE_DIR/failed"
    count_failure "$1"
  fi
  drop waiting
  drop interrupted
  release
  drop phase
}
# What the pass reports once an update ended. When no version runs, a person is told on the server too: the pass fails
# (systemd shows the unit as failed, the journal has the line) and the app shows it once it runs again.
conclude() {
  case "$P_result" in
    deployed)
      read_record || true
      prune
      candidate=""
      report up_to_date
      ;;
    rolled_back)
      read_record || true
      prune
      if (($(failure_count) >= MAX_FAILURES)); then report stopped_after_failures; else report rolled_back; fi
      ;;
    rollback_failed)
      if app_running; then
        ctl 600 resume-all || log "the agent host's paused conversations could not be resumed"
        count_copies
        report stopped_after_failures
      else
        nothing_running
      fi
      ;;
    *) report rolled_back ;;
  esac
}
nothing_running() {
  report nothing_running
  echo "host-updater: no version of the app is running; a person must deploy by hand (docs/HOST_UPDATER.md)" >&2
  desktop_notice "Recursive Factory is not running" "The factory's app is not running after a failed update, and the server does not start it by itself. Until it runs again the factory is unavailable. Tell the person who looks after the server now." || true
  exit 3
}
# A notice on the desktop of this account, outside the app, for when the app cannot show one: at most one an hour.
# Best effort: without notify-send or a desktop session nothing is shown, and the unit's failure and the log remain.
desktop_notice() { # <title> <text>
  local t last
  t="$(now)"
  last="$(number notified)"
  ((t < last || t - last >= 3600)) || return 0
  put notified "$t"
  if ! command -v notify-send >/dev/null 2>&1; then
    log "no notify-send on this server: no desktop notice"
    return 0
  fi
  clean DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$(id -u)/bus" timeout 10 notify-send --urgency=critical --app-name="Recursive Factory" -- "$1" "$2" >/dev/null 2>&1 ||
    log "the desktop notice could not be shown"
}

# Back to the earlier version, step by step, each step safe to repeat: the newer version holds new tasks while it still
# runs; the app stops, and a running app's database is never touched; the checkout goes back, so that the earlier compose
# file is used; the database goes back to the backup only if its data version changed (the newer one is kept as a copy);
# the earlier version's own image writes the holds into the database before it starts; the earlier app starts; the
# earlier agent host comes back if the new one may have replaced it; the network check runs. When the earlier version
# cannot run, the newer one starts again on hold, so that one of them runs.
# Every switch of versions, back or forward, has the step "main equals rf/integration in every project" (docs/HOST_UPDATER.md,
# "Every switch of versions"). The updater cannot read the projects' branches, so it checks nothing: it says it in its log.
SWITCH_STEP="step of every switch: main must equal rf/integration in every project; the updater does not check it, the operator does (docs/HOST_UPDATER.md, \"Every switch of versions\")"

rollback() { # <reason>
  local db_version id state
  if [[ "$P_phase" != rollback ]]; then
    P_reason="$1"
    save_phase rollback
    log "going back from ${P_to:0:12} to ${P_from:0:12}: $SWITCH_STEP"
  fi
  report updating
  APP_IMAGE="$(tag_of "$P_oldapp")"
  HOST_IMAGE="$(tag_of "$P_oldhost")"
  # A rollback cut after the earlier app started: it has its data and its holds; only the agent host and the check remain.
  if ! { app_is "$P_oldapp" && login_ok; }; then
    if app_is "$P_new"; then
      APP_IMAGE="$(tag_of "$P_new")" compose_ 180 exec -T app node dist/hold-for-rollback.js --hold-all >/dev/null || log "hold-for-rollback by the newer version failed"
    fi
    compose_ 120 stop app >/dev/null || log "the app could not be stopped"
    if app_running; then
      log "the app still runs after it was stopped: the database is left as it is"
      end_update rollback_failed "$P_reason" "${P_restored:-0}" "$P_copy"
      conclude
      return 0
    fi
    git_ checkout --quiet --detach "$P_from" || log "the deploy checkout could not be put back to $P_from"
    # Without a schema change the data version cannot have changed; with one, an unreadable version is put back too.
    if [[ "$P_newschema" == "$P_oldschema" ]]; then
      db_version="$P_oldschema"
    else
      db_version="$(compose_ 120 run --rm --no-deps -T --entrypoint node app -e "$VERSION_JS")" || db_version=""
    fi
    if [[ "$P_restored" != 1 ]]; then
      if [[ "$db_version" != "$P_oldschema" ]]; then
        if [[ -z "$P_copy" ]]; then
          P_copy="failed-$(date -u -d "@$(now)" +%Y%m%dT%H%M%SZ)-${P_to:0:12}.sqlite"
          save_phase rollback
        fi
        if compose_ 300 run --rm --no-deps -T --entrypoint node app -e "$RESTORE_JS" "$P_backup" "$P_copy" >/dev/null; then
          P_restored=1
          save_phase rollback
          log "database put back to $P_backup; what the newer version wrote is in $P_copy"
        else
          log "the database could not be put back: the earlier version is not started on newer data"
          newer_on_hold || true
          # The copy may have been made before the restore failed: named, so that it is counted and kept.
          end_update rollback_failed "$P_reason" 0 "$P_copy"
          conclude
          return 0
        fi
      elif [[ -n "$P_copy" ]]; then
        # Cut after the restore and before it was written down: the data version shows it happened.
        P_restored=1
        save_phase rollback
      fi
    fi
    # Never started without its holds: an earlier version would start the whole queue.
    if ! hold_in_database "$(tag_of "$P_oldapp")" 0; then
      log "the earlier version could not hold new tasks in its database: it is not started"
      newer_on_hold || true
      end_update rollback_failed "$P_reason" "${P_restored:-0}" "$P_copy"
      conclude
      return 0
    fi
    if ! compose_up app || ! wait_login 180; then
      log "the earlier version did not start"
      newer_on_hold || true
      end_update rollback_failed "$P_reason" "${P_restored:-0}" "$P_copy"
      conclude
      return 0
    fi
  fi
  if [[ "$P_host" =~ ^(draining|replacing|replaced|resumed)$ ]] && ! host_back; then
    end_update rollback_failed "$P_reason" "${P_restored:-0}" "$P_copy"
    conclude
    return 0
  fi
  if ! network_check; then
    log "the network check failed after going back"
    end_update rollback_failed "$P_reason" "${P_restored:-0}" "$P_copy"
    conclude
    return 0
  fi
  end_update rolled_back "$P_reason" "${P_restored:-0}" "$P_copy"
  conclude
}
# The earlier agent host: resumed when it still runs the earlier image (resume-all also ends its drain), else drained,
# replaced and resumed.
host_back() {
  local id
  HOST_IMAGE="$(tag_of "$P_oldhost")"
  if id="$(container_of agent-host)" && [[ "$(image_of "$id")" == "$P_oldhost" ]]; then
    ctl 180 wait-ready 120 && ctl 600 resume-all
    return
  fi
  ctl 43500 drain 43200 && compose_up agent-host && ctl 180 wait-ready 120 && ctl 600 resume-all
}
# The last resort when the earlier version cannot run: the newer one again, with new tasks held in its database first.
newer_on_hold() {
  [[ -n "$P_new" ]] || return 1
  # 2 counts here: the projects' own holds are written (--hold-all does that first), and the newer version honours them.
  if ! hold_in_database "$(tag_of "$P_new")" "0 2"; then
    log "the newer version could not hold new tasks either: it is not started"
    return 1
  fi
  if APP_IMAGE="$(tag_of "$P_new")" compose_up app && wait_login 180; then
    log "the newer version runs again, with new tasks held"
    return 0
  fi
  log "the newer version could not be started either"
  return 1
}

# From the start of the new app to "deployed": the checks, the agent host when its code changed, and the watch.
finish() {
  APP_IMAGE="$(tag_of "$P_new")"
  HOST_IMAGE="$(tag_of "$P_oldhost")"
  save_phase started
  checks || {
    rollback "$FAIL"
    return 0
  }
  if [[ -n "$P_host" ]]; then
    host_update || {
      rollback host_update_failed
      return 0
    }
  fi
  watch || {
    rollback crashed_after_start
    return 0
  }
  save_phase record
  finish_record
  conclude
}
# Written down before it runs: a pass cut here records the same again, and `previous` keeps the version before this one.
finish_record() {
  local host="$P_oldhost" current
  if [[ "$P_host" == replaced || "$P_host" == resumed ]]; then host="$P_new"; fi
  current="$(get deployed)"
  if [[ -n "$current" && "${current%% *}" != "$P_to" ]]; then put previous "$current"; fi
  put deployed "$P_to $P_new $host"
  put good_backup "$P_backup"
  docker_ 60 tag "$P_new" "$IMAGE_REPO:local" >/dev/null || log "$IMAGE_REPO:local could not be moved to the new image"
  log "went forward from ${P_from:0:12} to ${P_to:0:12}: $SWITCH_STEP"
  end_update deployed "" 0 ""
}

# Before the switch nothing changed: the checkout goes back; a first cut may be tried once more, a second is a failure.
undo_before_switch() {
  git_ checkout --quiet --detach "$P_from" || log "the deploy checkout could not be put back to $P_from"
  if [[ "$(get interrupted)" == "$P_to "* ]]; then
    drop interrupted
    end_update aborted interrupted 0 ""
    conclude
  else
    put interrupted "$P_to 1"
    drop phase
    release
    report busy
  fi
}
# The app was busy right before the switch: back to the earlier commit and wait again; not a failure of the commit.
yield_back() {
  local t
  git_ checkout --quiet --detach "$P_from" || log "the deploy checkout could not be put back to $P_from"
  # Each attempt took a backup: the old ones go, so that waits do not fill the disk (the newest three and the good one stay).
  compose_ 120 exec -T app node -e "$PRUNE_JS" "$(get good_backup)" >/dev/null || log "backups were not pruned"
  t="$(now)"
  note_waiting "$P_to" "$t"
  if ((t - waiting_since >= (QUIESCE_AFTER_MINUTES + QUIESCE_LIMIT_MINUTES) * 60)); then
    release
    put cooldown "$((t + COOLDOWN_MINUTES * 60))"
    put waiting "$P_to $t"
    drop phase
    report gave_up_waiting
  else
    drop phase
    report quiescing
  fi
}

update() {
  local new_hash old_hash out
  P_id="$(date -u -d "@$(now)" +%Y%m%dT%H%M%SZ)-${candidate:0:12}"
  P_from="$REC_COMMIT"
  P_to="$candidate"
  P_started="$(now)"
  P_oldapp="$REC_APP"
  P_oldhost="$REC_HOST"
  P_oldschema="$S_VERSION"
  P_newschema="$(schema_at "$candidate")"
  P_new=""
  P_backup=""
  P_host=""
  P_reason=""
  P_copy=""
  P_restored=""
  P_result=""
  [[ -n "$P_newschema" ]] || die "the data version of $candidate could not be read"
  # The build and the checks, from now: the app keeps starting nothing new (made longer at each step).
  quiesce $((BUILD_TIMEOUT_MINUTES + WATCH_MINUTES + 30))
  save_phase build
  git_ checkout --quiet --detach "$candidate" || {
    drop phase
    release
    die "the deploy checkout could not be moved to $candidate"
  }
  # A checkout can change the default DATA_DIR (inside it): nothing is built or started on folders that became links.
  if ! mounts_ok; then
    git_ checkout --quiet --detach "$P_from" || log "the deploy checkout could not be put back to $P_from"
    end_update aborted unsafe_mounts 0 ""
    conclude
    return 0
  fi
  if ! clean timeout --kill-after=30 $((BUILD_TIMEOUT_MINUTES * 60)) docker build --target runtime -t "$IMAGE_REPO:build-${candidate:0:12}" "$DEPLOY_CHECKOUT" >"$STATE_DIR/last-build.log" 2>&1 ||
    ! P_new="$(docker_ 60 image inspect --format '{{.Id}}' "$IMAGE_REPO:build-${candidate:0:12}")" || ! [[ "$P_new" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    git_ checkout --quiet --detach "$P_from" || log "the deploy checkout could not be put back to $P_from"
    end_update aborted build_failed 0 ""
    conclude
    return 0
  fi
  docker_ 60 tag "$P_new" "$(tag_of "$P_new")" >/dev/null && docker_ 60 tag "$P_oldapp" "$(tag_of "$P_oldapp")" >/dev/null &&
    docker_ 60 tag "$P_oldhost" "$(tag_of "$P_oldhost")" >/dev/null || die "the images could not be tagged"
  # The agent host is replaced only when its bundle differs (an unreadable bundle counts as changed).
  new_hash="$(docker_ 120 run --rm --network none --entrypoint sha256sum "$(tag_of "$P_new")" /app/dist/agent-host.js)" || new_hash=new
  old_hash="$(docker_ 120 run --rm --network none --entrypoint sha256sum "$(tag_of "$P_oldhost")" /app/dist/agent-host.js)" || old_hash=old
  if [[ "${new_hash%% *}" != "${old_hash%% *}" ]]; then P_host=changed; fi
  P_backup="auto-update-$P_id.sqlite"
  save_phase backup
  out="$(compose_ 600 exec -T app node -e "$BACKUP_JS" "$P_backup")" && [[ "$out" == "ok $P_oldschema" ]] || {
    git_ checkout --quiet --detach "$P_from" || log "the deploy checkout could not be put back to $P_from"
    drop phase
    release
    put cooldown "$(($(now) + 3600))"
    die "the database could not be backed up, or the backup did not check out; nothing was changed"
  }
  # Looked at once more right before the switch, without the quiet time: what started during the build (a merge, a
  # review, a scheduled job, a turn a person started) is waited for, never cut off.
  if ! app_state all || [[ -n "$S_BUSY" ]]; then
    log "busy before the switch: ${S_BUSY:-state unreadable}"
    save_phase yield
    yield_back
    return 0
  fi
  # And the mounted folders once more: one that became a link ends the update with the old app untouched.
  if ! mounts_ok; then
    git_ checkout --quiet --detach "$P_from" || log "the deploy checkout could not be put back to $P_from"
    end_update aborted unsafe_mounts 0 ""
    conclude
    return 0
  fi
  save_phase switch
  APP_IMAGE="$(tag_of "$P_new")"
  HOST_IMAGE="$(tag_of "$P_oldhost")"
  if ! compose_up app; then
    rollback start_failed
    return 0
  fi
  finish
}

# An update a crash, a restart or a power cut interrupted, finished or undone from the step written down last.
recover() {
  log "an interrupted update was found: phase=$P_phase id=$P_id"
  case "$P_phase" in
    build | backup) undo_before_switch ;;
    yield) yield_back ;;
    switch)
      # The switch may not have happened yet: the earlier app still runs, so nothing changed.
      if app_is "$P_oldapp"; then
        undo_before_switch
      elif app_is "$P_new"; then
        finish
      else
        rollback interrupted
      fi
      ;;
    started | host | watch)
      if app_is "$P_new"; then finish; else rollback interrupted; fi
      ;;
    record)
      finish_record
      conclude
      ;;
    rollback) rollback "$P_reason" ;;
    ending)
      end_update "$P_result" "$P_reason" "${P_restored:-0}" "$P_copy"
      conclude
      ;;
  esac
}

resolve() { # <hex>: the full commit, from the checkout's own objects
  local out
  [[ "$1" =~ ^[0-9a-f]{7,40}$ ]] || die "give the commit as 7 to 40 hex digits"
  out="$(git_ rev-parse --quiet --verify "$1^{commit}")" && [[ "$out" =~ ^[0-9a-f]{40}$ && "$out" == "$1"* ]] || die "the deploy checkout has no such commit: $1"
  printf '%s' "$out"
}

# The same lock as scripts/deploy-web.sh and scripts/deploy-agent-host.sh: never beside a deploy by hand. A pass says so
# in the status, so that the page does not show an old outcome meanwhile.
exec 8>>"$DATA_DIR/deploy.lock"
if ! flock -n 8; then
  log "a deploy by hand holds the deploy lock"
  if [[ "$command" != pass ]]; then die "a deploy by hand is running: try again"; fi
  if [[ "$(get deployed)" =~ ^[0-9a-f]{40}\ sha256:[0-9a-f]{64}\ sha256:[0-9a-f]{64}$ ]]; then read_record; fi
  report hand_deploy_running
  exit 0
fi

case "$command" in
  clear-failures)
    drop failures
    drop failed
    drop interrupted
    log "a person cleared the failures"
    echo "Failures cleared: the next pass may try the newest commit of $BRANCH again."
    exit 0
    ;;
  accept)
    sha="$(resolve "$argument")"
    put accepted "$sha"
    log "a person accepted the changes to server files up to $sha"
    echo "Accepted $sha: changes to server files up to it are deployed."
    exit 0
    ;;
  record-deployed)
    sha="$(resolve "$argument")"
    [[ "$(git_ rev-parse --quiet --verify HEAD)" == "$sha" ]] || die "the deploy checkout is not at $sha: check it out there first"
    [[ -z "$(git_ status --porcelain --untracked-files=normal)" ]] || die "the deploy checkout is not clean"
    env_link_ok || die "the deploy checkout's .env must be a link to ENV_FILE (without ENV_FILE, absent), never a copy"
    app="$(container_of app)" && app_image="$(image_of "$app")" || die "no running app container in the compose project"
    host="$(container_of agent-host)" && host_image="$(image_of "$host")" || die "no running agent-host container in the compose project"
    docker_ 60 tag "$app_image" "$(tag_of "$app_image")" >/dev/null && docker_ 60 tag "$host_image" "$(tag_of "$host_image")" >/dev/null || die "the running images could not be tagged"
    [[ -f "$STATE_DIR/phase" ]] && die "an update is unfinished: let a pass finish or undo it first"
    put deployed "$sha $app_image $host_image"
    drop waiting
    log "recorded deployed=$sha app=$app_image host=$host_image"
    echo "Recorded $sha as the running version."
    exit 0
    ;;
esac

# --- One pass ---
REPORTING=1
# Every way a pass ends leaves a report: one that stops early on an error (set -e) says check_failed, with a log line.
on_exit() {
  local code=$?
  # die() reports by itself, and exit 3 comes after nothing_running was reported.
  if ((code != 0 && code != 3 && REPORTING)); then
    REPORTING=0
    log "the pass stopped early (exit $code)"
    report check_failed
  fi
}
trap on_exit EXIT
if load_phase; then
  read_record || true
  candidate="$P_to"
  recover
  exit 0
fi
if [[ -e "$STATE_DIR/off" ]]; then
  release
  report switched_off
  exit 0
fi
if ! read_record; then
  report no_record
  exit 0
fi

# No version runs: a person is needed (the app cannot show it), nothing is started by guess.
app_running || nothing_running
# Stopped after failures, also when a failed rollback left the newer version running on hold (not a deploy by hand).
if (($(failure_count) >= MAX_FAILURES)); then
  candidate="$(tail -n 1 "$STATE_DIR/failed" 2>/dev/null || true)"
  [[ "$candidate" =~ ^[0-9a-f]{40}$ ]] || candidate=""
  release
  report stopped_after_failures
  exit 0
fi
# What runs must be what was recorded: a deploy by hand is not guessed at.
app="$(container_of app)" && app_image="$(image_of "$app")" || die "no running app container in the compose project"
host="$(container_of agent-host)" && host_image="$(image_of "$host")" || die "no running agent-host container in the compose project"
if [[ "$app_image" != "$REC_APP" || "$host_image" != "$REC_HOST" ]]; then
  release
  report hand_deploy_seen
  exit 0
fi
[[ "$(git_ rev-parse --quiet --verify HEAD)" == "$REC_COMMIT" ]] || die "the deploy checkout is not at the recorded version $REC_COMMIT"
status="$(git_ status --porcelain --untracked-files=normal)" || die "git status failed in the deploy checkout"
[[ -z "$status" ]] || die "the deploy checkout is not clean"
env_link_ok || die "the deploy checkout's .env must be a link to ENV_FILE (without ENV_FILE, absent), never a copy"


if ! git_ fetch --quiet --no-tags --no-recurse-submodules "$REMOTE_URL" "+refs/heads/$BRANCH:refs/updater/$BRANCH"; then
  report github_unreachable
  exit 0
fi
tip="$(git_ rev-parse --quiet --verify "refs/updater/$BRANCH^{commit}")" && [[ "$tip" =~ ^[0-9a-f]{40}$ ]] || die "the fetched branch could not be read"
if [[ "$tip" == "$REC_COMMIT" ]]; then
  release
  report up_to_date
  exit 0
fi
# Never backwards, and never over history that main no longer has.
if ! git_ merge-base --is-ancestor "$REC_COMMIT" "$tip"; then
  candidate="$tip"
  release
  report main_rewritten
  exit 0
fi
choose_candidate "$tip"
if [[ -z "$candidate" ]]; then
  # Nothing newer is ready: the status names the tip and why it waits.
  candidate="$tip"
  [[ -z "$held" ]] || log "held files changed since $base: $(printf '%s' "$held" | tr '\n' ' ' | head -c 500)"
  case "$tip_state" in
    # Never the same commit again by itself.
    rolled_back) release; report rolled_back ;;
    needs_person) release; report needs_person ;;
    pending) release; report ci_waiting ;;
    failed) release; report ci_failed ;;
    # An unreachable GitHub keeps a request to the app as it is: the next pass decides with an answer.
    *) report github_unreachable ;;
  esac
  exit 0
fi
new_schema="$(schema_at "$candidate")"
old_schema="$(schema_at "$REC_COMMIT")"
if [[ -n "$new_schema" && -n "$old_schema" ]]; then
  if [[ "$new_schema" == "$old_schema" ]]; then schema_changed=false; else schema_changed=true; fi
fi

app_state || die "the app's state could not be read"
if [[ "$S_DEPLOY" != auto ]]; then
  release
  report policy_off
  exit 0
fi
# Nothing goes live that still waits for a person: the app's own door to main must allow the candidate, every pass.
case "$(door_verdict "$candidate")" in
  allowed) ;;
  waits) release; report door_waiting; exit 0 ;;
  unchecked) release; report door_unchecked; exit 0 ;;
  *) release; report door_unavailable; exit 0 ;;
esac
if [[ -n "$S_BUSY" ]]; then
  log "busy=$S_BUSY"
  t="$(now)"
  note_waiting "$candidate" "$t"
  since="$waiting_since"
  if read_quiesce; then
    # A clock that went back, or a wait past its limit: the app starts work again, and is not asked again for a while.
    if ((t >= Q_UNTIL || t < Q_SINCE || t >= Q_SINCE + QUIESCE_LIMIT_MINUTES * 60)); then
      release
      put cooldown "$((t + COOLDOWN_MINUTES * 60))"
      put waiting "$candidate $t"
      report gave_up_waiting
    else
      report quiescing
    fi
  elif (($(number cooldown) > t)); then
    report busy
  elif ((t - since >= QUIESCE_AFTER_MINUTES * 60)); then
    quiesce "$QUIESCE_LIMIT_MINUTES"
    report quiescing
  else
    report busy
  fi
  exit 0
fi

free="$(free_gb)" || die "the free disk space could not be read"
if ((free < MIN_FREE_GB)); then
  release
  report disk_low
  exit 0
fi
if (($(number cooldown) > $(now))) && ! quiesce_active; then
  report busy
  exit 0
fi
# Asked first, then looked at again: what started in between is waited for. An expired request counts as none.
if ! quiesce_active; then
  quiesce "$QUIESCE_LIMIT_MINUTES"
  app_state || die "the app's state could not be read"
  if [[ -n "$S_BUSY" ]]; then
    log "busy=$S_BUSY"
    note_waiting "$candidate" "$(now)"
    report quiescing
    exit 0
  fi
fi
update
