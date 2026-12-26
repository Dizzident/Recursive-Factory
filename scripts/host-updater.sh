#!/bin/bash
# Host updater (docs/decisions/0061-unattended-updates.md): brings the server to the newest commit of `main` that passed
# GitHub CI, by itself, when the app is idle, and goes back to the earlier version when the new one fails a check.
# What it does, minute by minute, and how to install and stop it: docs/HOST_UPDATER.md.
#
# Runs as the operator's own account (in the docker group, not root), from a copy installed outside every checkout, on a
# timer of that account (systemd --user). Never by an agent, a session or the app: none of them can write the copy, the
# config or the state folder, or reach this account's timer. What a commit on `main` changes reaches the server only
# through the image it builds and the files listed in HELD below (anything under .data included, whose folders compose
# mounts), and a change to those waits for a person (--accept); the mounted folders are checked again before any start.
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
MAX_FAILURES=3
[[ -f "$config" ]] && private_to_us "$config" || die "the config file must exist, belong to this user and not be writable by others: $config"
while IFS= read -r line || [[ -n "$line" ]]; do
  [[ -z "$line" || "$line" == \#* ]] && continue
  [[ "$line" =~ ^([A-Z_]+)=(.*)$ ]] || die "the config file has a line that is not KEY=VALUE"
  key="${BASH_REMATCH[1]}"
  value="${BASH_REMATCH[2]}"
  case "$key" in
    DEPLOY_CHECKOUT | STATE_DIR) [[ "$value" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "$key must be an absolute path" ;;
    COMPOSE_PROJECT) [[ "$value" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || die "COMPOSE_PROJECT is not a compose project name" ;;
    GITHUB_REPO) [[ "$value" =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$ ]] || die "GITHUB_REPO must be owner/name" ;;
    HOST_PORT) [[ "$value" =~ ^[1-9][0-9]{0,4}$ ]] || die "HOST_PORT is not a port" ;;
    BRANCH) [[ "$value" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ && "$value" != *..* ]] || die "BRANCH is not a branch name" ;;
    FACTORY_PROJECT_ID) [[ "$value" =~ ^p-[a-z0-9_-]+$ ]] || die "FACTORY_PROJECT_ID is not a project id" ;;
    REMOTE_URL) [[ "$value" =~ ^(https://github\.com/[A-Za-z0-9._/-]+\.git|/[A-Za-z0-9._/-]+)$ ]] || die "REMOTE_URL must be a github.com address or an absolute path" ;;
    API_URL) [[ "$value" =~ ^https://[A-Za-z0-9.-]+$ ]] || die "API_URL must be an https address" ;;
    IMAGE_REPO) [[ "$value" =~ ^[a-z0-9][a-z0-9._-]*$ ]] || die "IMAGE_REPO is not an image name" ;;
    CI_WORKFLOW) [[ "$value" =~ ^\.github/workflows/[A-Za-z0-9._-]+\.ya?ml$ ]] || die "CI_WORKFLOW must be a workflow file" ;;
    MIN_FREE_GB | QUIESCE_AFTER_MINUTES | QUIESCE_LIMIT_MINUTES | COOLDOWN_MINUTES | WATCH_MINUTES | BUILD_TIMEOUT_MINUTES | SCHEDULER_WAIT_SECONDS | MAX_FAILURES)
      [[ "$value" =~ ^[0-9]{1,6}$ ]] || die "$key must be a number"
      ;;
    *) die "the config file has an unknown key: $key" ;;
  esac
  printf -v "$key" '%s' "$value"
done <"$config"
[[ -n "$DEPLOY_CHECKOUT" && -n "$COMPOSE_PROJECT" && -n "$GITHUB_REPO" && -n "$HOST_PORT" ]] || die "DEPLOY_CHECKOUT, COMPOSE_PROJECT, GITHUB_REPO and HOST_PORT must be set"
[[ -n "$REMOTE_URL" ]] || REMOTE_URL="https://github.com/$GITHUB_REPO.git"
# The app asks for no longer than three hours (lib/host-updater/quiesce.ts): the wait, the build and the checks fit.
((QUIESCE_LIMIT_MINUTES + BUILD_TIMEOUT_MINUTES + WATCH_MINUTES + 20 <= 180)) || die "QUIESCE_LIMIT_MINUTES, BUILD_TIMEOUT_MINUTES and WATCH_MINUTES add up to more than the app accepts"

# --- State folder, log and locks ---
mkdir -p -m 700 -- "$STATE_DIR"
private_to_us "$STATE_DIR" || die "the state folder must belong to this user and not be writable by others: $STATE_DIR"
mkdir -p -m 700 -- "$STATE_DIR/home" "$STATE_DIR/docker"
: >>"$STATE_DIR/updater.log"
chmod 600 "$STATE_DIR/updater.log"
if (($(stat -c %s -- "$STATE_DIR/updater.log") > 5000000)); then mv -f -- "$STATE_DIR/updater.log" "$STATE_DIR/updater.log.1"; fi
LOG="$STATE_DIR/updater.log"

[[ -d "$DEPLOY_CHECKOUT/.git" && ! -L "$DEPLOY_CHECKOUT" ]] && private_to_us "$DEPLOY_CHECKOUT" || die "the deploy checkout must be a git checkout of this user that others cannot write"
DATA_DIR="$DEPLOY_CHECKOUT/.data"
STATUS_DIR="$DATA_DIR/updater-status"
if [[ ! -e "$DATA_DIR" ]]; then mkdir -m 755 -- "$DATA_DIR"; fi
if [[ ! -e "$STATUS_DIR" ]]; then mkdir -m 700 -- "$STATUS_DIR"; fi
private_to_us "$DATA_DIR" && private_to_us "$STATUS_DIR" || die "the checkout's .data and .data/updater-status must be folders of this user that others cannot write"
# The folders compose mounts from the checkout (docker-compose.yml): the updater's own, and never links. A commit that
# tracks one is held (HELD); this looks again after every checkout and before every container starts.
mounts_ok() {
  local sub
  private_to_us "$DATA_DIR" && private_to_us "$STATUS_DIR" || return 1
  for sub in logs test-logs updater-status; do
    [[ ! -L "$DATA_DIR/$sub" ]] || return 1
    [[ ! -e "$DATA_DIR/$sub" || -d "$DATA_DIR/$sub" ]] || return 1
  done
}

exec 9>>"$STATE_DIR/lock"
if ! flock -n 9; then
  log "another pass holds the lock"
  if [[ "$command" != pass ]]; then die "another pass holds the lock: try again"; fi
  exit 0
fi
# The same lock as scripts/deploy-web.sh and scripts/deploy-agent-host.sh: never beside a deploy by hand.
exec 8>>"$DATA_DIR/deploy.lock"
if ! flock -n 8; then
  log "a deploy by hand holds the deploy lock"
  if [[ "$command" != pass ]]; then die "a deploy by hand is running: try again"; fi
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
  clean RF_APP_IMAGE="${APP_IMAGE:-$IMAGE_REPO:local}" RF_AGENT_HOST_IMAGE="${HOST_IMAGE:-$IMAGE_REPO:local}" timeout --kill-after=10 "$seconds" \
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
  local tmp
  tmp="$(mktemp "$STATUS_DIR/.status.XXXXXX")" || fatal "the status file could not be saved"
  printf '{"time":"%s","outcome":"%s","candidate":%s,"deployed":%s,"schemaChanged":%s}\n' \
    "$(iso "$(now)")" "$1" "$(quoted "$candidate")" "$(quoted "$REC_COMMIT")" "$schema_changed" >"$tmp" &&
    chmod 600 "$tmp" && mv -f -T -- "$tmp" "$STATUS_DIR/status.json" || {
    rm -f -- "$tmp"
    fatal "the status file could not be saved"
  }
  log "outcome=$1 candidate=${candidate:-none} deployed=${REC_COMMIT:-none}"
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
    "$([[ "$P_host" == replaced ]] && echo 1 || echo 0)" "$3" "$4" >"$STATE_DIR/history.json.tmp" || die "the list of updates could not be written"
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
compose_up() { # <service>: started on $APP_IMAGE / $HOST_IMAGE, only while the mounted folders are safe
  mounts_ok || {
    log "a folder compose mounts from the checkout is a link or not the updater's own: nothing is started"
    return 1
  }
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
app_state() { # [all]: with "all", turns that ended during the quiet time count too
  local out state
  APP_ID="$(container_of app)" || return 1
  state="$(state_of "$APP_ID")" || return 1
  APP_STARTED="${state##* }"
  local args=(--project "$FACTORY_PROJECT_ID" --since "$(iso "$APP_STARTED")" --format 2)
  if [[ "${1:-}" != all ]] && read_quiesce; then args+=(--quiet-since "$(iso "$Q_SINCE")"); fi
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
}
# Files that run on the server itself, outside the image: compose reads the compose file and .env files, docker builds
# with the Dockerfile and .dockerignore, this updater and the deploy scripts run here, the network check runs here, and
# the CI workflows decide what "passed CI" means. Anything tracked under .data could replace a folder compose mounts
# from the checkout (a link to a host folder, mounted read-write by the root Docker daemon). A change to any of them is
# deployed only after a person's --accept.
HELD='^(docker-compose[^/]*\.ya?ml|compose[^/]*\.ya?ml|Dockerfile[^/]*|\.dockerignore|scripts/host-updater[^/]*|scripts/deploy-[^/]*|scripts/check-agent-host-network\.sh|\.github/.*|\.data(/.*)?)$|(^|/)\.env[^/]*$'
held_changes() { # <from> <to>: prints the held files that differ; fails when git cannot tell
  local names
  names="$(git_ diff --name-only --no-renames -z "$1" "$2" | tr '\0' '\n')" || return 1
  printf '%s\n' "$names" | grep -E "$HELD" || true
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
# Our own backups only: the newest three, and the one to keep (the last known good); copies of failed versions, three.
PRUNE_JS='const fs=require("fs"),path=require("path");const keep=process.argv[1]||"";const dir=path.join(path.dirname(process.env.RF_DB_PATH),"backups");let n=0;for(const re of[/^auto-update-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}\.sqlite$/,/^failed-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}\.sqlite$/]){const names=fs.readdirSync(dir).filter(f=>re.test(f)).sort().reverse();for(const f of names.slice(3))if(f!==keep){fs.unlinkSync(path.join(dir,f));n++}}console.log("pruned "+n)'

# --- An update in progress: "<key>=<value>" lines, rewritten whole at each step ---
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
P_attempt=""
P_reason=""
P_FIELDS=(phase id from to started new oldapp oldhost backup oldschema newschema host attempt reason)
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
  [[ "$P_phase" =~ ^(build|backup|switch|started|host|watch|rollback)$ && "$P_from" =~ ^[0-9a-f]{40}$ && "$P_to" =~ ^[0-9a-f]{40}$ && "$P_started" =~ ^[0-9]+$ ]] ||
    die "the saved update cannot be read: $STATE_DIR/phase"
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
network_check() {
  clean RF_APP_IMAGE="${APP_IMAGE:-$IMAGE_REPO:local}" RF_AGENT_HOST_IMAGE="${HOST_IMAGE:-$IMAGE_REPO:local}" \
    COMPOSE="docker compose --project-name $COMPOSE_PROJECT --project-directory $DEPLOY_CHECKOUT -f $DEPLOY_CHECKOUT/docker-compose.yml" DOCKER=docker \
    timeout --kill-after=10 600 bash "$DEPLOY_CHECKOUT/scripts/check-agent-host-network.sh" >"$STATE_DIR/last-network-check.log" 2>&1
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
# The agent host on the new image, only when its code changed: drain (no turn runs: the app was idle and starts nothing),
# replace, wait, resume (docs/AGENT_HOST.md, "Updating the host"). The drain waits up to 12 hours for a turn, so none is
# cut off in practice.
host_update() {
  P_host=drained
  save_phase host
  ctl 43500 drain 43200 || return 1
  HOST_IMAGE="$(tag_of "$P_new")"
  # Saved before the replace: a crash in between is known to have may-be replaced it (host_back looks at the image).
  P_host=replacing
  save_phase host
  compose_up agent-host || return 1
  P_host=replaced
  save_phase host
  ctl 180 wait-ready 120 && ctl 600 resume-all && network_check
}
# Ten minutes on probation: the same container keeps running, never restarts, and the login page answers.
watch() {
  local id state deadline
  id="$(container_of app)" || return 1
  P_phase=watch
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

prune() {
  local keep=() previous list tag
  keep+=("$(tag_of "$REC_APP")" "$(tag_of "$REC_HOST")")
  previous="$(get previous)"
  if [[ "$previous" =~ ^[0-9a-f]{40}\ (sha256:[0-9a-f]{64})\ (sha256:[0-9a-f]{64})$ ]]; then keep+=("$(tag_of "${BASH_REMATCH[1]}")" "$(tag_of "${BASH_REMATCH[2]}")"); fi
  list="$(docker_ 60 image ls --format '{{.Tag}} {{.CreatedAt}}' "$IMAGE_REPO")" || return 0
  while read -r tag; do keep+=("$IMAGE_REPO:$tag"); done < <(printf '%s\n' "$list" | grep -E '^id-[0-9a-f]{12} ' | sort -r -k2 | head -n 3 | cut -d' ' -f1)
  while read -r tag _; do
    [[ "$tag" =~ ^(id|build)-[0-9a-f]{12}$ ]] || continue
    [[ " ${keep[*]} " == *" $IMAGE_REPO:$tag "* ]] && continue
    docker_ 60 image rm "$IMAGE_REPO:$tag" >/dev/null && log "image untagged: $IMAGE_REPO:$tag" || log "image kept (in use or not removable): $IMAGE_REPO:$tag"
  done <<<"$list"
  compose_ 120 exec -T app node -e "$PRUNE_JS" "$(get good_backup)" >/dev/null || log "backups were not pruned"
}

end_update() { # <result> <reason> <restored> <copy>
  record_update "$@"
  if [[ "$1" != deployed ]]; then
    printf '%s\n' "$P_to" >>"$STATE_DIR/failed"
    put failures "$(($(number failures) + 1))"
    if [[ "$1" == rollback_failed ]]; then put failures "$MAX_FAILURES"; fi
  fi
  drop phase
  drop waiting
  release
}

# Back to the earlier version. The newer version writes the holds first while it still runs; once the app is stopped (and
# only then) the database goes back to the backup if its data version changed; the checkout goes back, so that the
# earlier compose file starts the earlier app; then the earlier agent host if the new one may have replaced it, and the
# network check. When the earlier version cannot start, the newer one starts again on hold, so that one of them runs.
rollback() { # <reason>
  local code restored=0 copy="" db_version id state
  P_reason="$1"
  save_phase rollback
  report updating
  if id="$(container_of app)" && [[ "$(image_of "$id")" == "$P_new" ]]; then
    code=0
    compose_ 180 exec -T app node dist/hold-for-rollback.js --hold-all >/dev/null || code=$?
    log "hold-for-rollback by the newer version exit=$code"
  fi
  compose_ 120 stop app >/dev/null || log "the app could not be stopped"
  if id="$(container_of app)" && state="$(state_of "$id")" && [[ "${state%% *}" == true ]]; then
    log "the app still runs after it was stopped: the database is left as it is"
    end_update rollback_failed "$P_reason" 0 ""
    report stopped_after_failures
    return 0
  fi
  git_ checkout --quiet --detach "$P_from" || log "the deploy checkout could not be put back to $P_from"
  APP_IMAGE="$(tag_of "$P_oldapp")"
  HOST_IMAGE="$(tag_of "$P_oldhost")"
  db_version="$(compose_ 120 run --rm --no-deps -T --entrypoint node app -e "$VERSION_JS")" || db_version=""
  if [[ "$db_version" != "$P_oldschema" ]]; then
    copy="failed-$(date -u -d "@$(now)" +%Y%m%dT%H%M%SZ)-${P_to:0:12}.sqlite"
    if compose_ 300 run --rm --no-deps -T --entrypoint node app -e "$RESTORE_JS" "$P_backup" "$copy" >/dev/null; then
      restored=1
      log "database put back to $P_backup; what the newer version wrote is in $copy"
    else
      log "the database could not be put back: the earlier version is not started on newer data"
      newer_on_hold
      end_update rollback_failed "$P_reason" 0 ""
      report stopped_after_failures
      return 0
    fi
  fi
  if ! compose_up app || ! wait_login 180; then
    log "the earlier version did not start"
    newer_on_hold
    end_update rollback_failed "$P_reason" "$restored" "$copy"
    report stopped_after_failures
    return 0
  fi
  code=0
  compose_ 180 exec -T app node dist/hold-for-rollback.js --hold-all >/dev/null || code=$?
  log "hold-for-rollback by the earlier version exit=$code"
  if [[ "$P_host" =~ ^(drained|replacing|replaced)$ ]] && ! host_back; then
    end_update rollback_failed "$P_reason" "$restored" "$copy"
    report stopped_after_failures
    return 0
  fi
  if ! network_check; then
    log "the network check failed after going back"
    end_update rollback_failed "$P_reason" "$restored" "$copy"
    report stopped_after_failures
    return 0
  fi
  end_update rolled_back "$P_reason" "$restored" "$copy"
  prune
  if (($(number failures) >= MAX_FAILURES)); then report stopped_after_failures; else report rolled_back; fi
}
# The earlier agent host: resumed when it still runs the earlier image, else drained, replaced and resumed.
host_back() {
  local id
  if id="$(container_of agent-host)" && [[ "$(image_of "$id")" == "$P_oldhost" ]]; then
    ctl 600 resume-all || log "the drained agent host could not be resumed"
    return 0
  fi
  ctl 43500 drain 43200 && compose_up agent-host && ctl 180 wait-ready 120 && ctl 600 resume-all
}
# The last resort when the earlier version cannot run: the newer one again, on its own data, with new tasks held.
newer_on_hold() {
  local code=0
  [[ -n "$P_new" ]] || return 0
  APP_IMAGE="$(tag_of "$P_new")"
  if compose_up app && wait_login 180; then
    compose_ 180 exec -T app node dist/hold-for-rollback.js --hold-all >/dev/null || code=$?
    log "the newer version runs again, with new tasks held (exit=$code)"
  else
    log "neither version could be started"
  fi
}

# From the start of the new app to "deployed": the checks, the agent host when its code changed, and the watch.
finish() {
  APP_IMAGE="$(tag_of "$P_new")"
  HOST_IMAGE="$(tag_of "$P_oldhost")"
  if [[ "$P_host" == replaced ]]; then HOST_IMAGE="$APP_IMAGE"; fi
  P_phase=started
  save_phase started
  checks || {
    rollback "$FAIL"
    return 0
  }
  if [[ "$P_host" == drained || "$P_host" == changed || "$P_host" == replacing ]]; then
    host_update || {
      rollback host_update_failed
      return 0
    }
  fi
  watch || {
    rollback crashed_after_start
    return 0
  }
  local host="$P_oldhost"
  if [[ "$P_host" == replaced ]]; then host="$P_new"; fi
  [[ -z "$(get deployed)" ]] || put previous "$(get deployed)"
  put deployed "$P_to $P_new $host"
  put good_backup "$P_backup"
  docker_ 60 tag "$P_new" "$IMAGE_REPO:local" >/dev/null || log "$IMAGE_REPO:local could not be moved to the new image"
  read_record
  put failures 0
  end_update deployed "" 0 ""
  prune
  candidate=""
  report up_to_date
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
  P_attempt="$(($(number "interrupted") + 1))"
  [[ -n "$P_newschema" ]] || die "the data version of $candidate could not be read"
  # The wait, the build and the checks, from now: the app keeps starting nothing new.
  quiesce $((BUILD_TIMEOUT_MINUTES + WATCH_MINUTES + 30))
  save_phase build
  report updating
  git_ checkout --quiet --detach "$candidate" || {
    drop phase
    release
    die "the deploy checkout could not be moved to $candidate"
  }
  if ! mounts_ok; then
    git_ checkout --quiet --detach "$P_from" || log "the deploy checkout could not be put back to $P_from"
    end_update aborted unsafe_mounts 0 ""
    report rolled_back
    return 0
  fi
  if ! clean timeout --kill-after=30 $((BUILD_TIMEOUT_MINUTES * 60)) docker build --target runtime -t "$IMAGE_REPO:build-${candidate:0:12}" "$DEPLOY_CHECKOUT" >"$STATE_DIR/last-build.log" 2>&1 ||
    ! P_new="$(docker_ 60 image inspect --format '{{.Id}}' "$IMAGE_REPO:build-${candidate:0:12}")" || ! [[ "$P_new" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    git_ checkout --quiet --detach "$P_from" || log "the deploy checkout could not be put back to $P_from"
    end_update aborted build_failed 0 ""
    report rolled_back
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
    git_ checkout --quiet --detach "$P_from" || log "the deploy checkout could not be put back to $P_from"
    drop phase
    local waiting t
    waiting="$(get waiting)"
    t="$(now)"
    if ! [[ "$waiting" =~ ^$P_to\ ([0-9]+)$ ]] || ((BASH_REMATCH[1] > t)); then
      waiting="$P_to $t"
      put waiting "$waiting"
    fi
    if ((t - ${waiting##* } >= (QUIESCE_AFTER_MINUTES + QUIESCE_LIMIT_MINUTES) * 60)); then
      release
      put cooldown "$((t + COOLDOWN_MINUTES * 60))"
      report gave_up_waiting
    else
      report quiescing
    fi
    return 0
  fi
  # And the mounted folders once more: a link that appeared during the build ends the update with the old app untouched.
  if ! mounts_ok; then
    git_ checkout --quiet --detach "$P_from" || log "the deploy checkout could not be put back to $P_from"
    end_update aborted unsafe_mounts 0 ""
    report rolled_back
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

# An update a crash, a restart or a power cut interrupted: before the switch nothing changed, so it is undone and may be
# tried once more; after it, a new app that runs is checked from the start, anything else is rolled back.
recover() {
  log "an interrupted update was found: phase=$P_phase id=$P_id"
  case "$P_phase" in
    build | backup)
      git_ checkout --quiet --detach "$P_from" || log "the deploy checkout could not be put back to $P_from"
      if [[ "$(get interrupted)" == "$P_to "* ]]; then
        end_update aborted interrupted 0 ""
        drop interrupted
        report rolled_back
      else
        put interrupted "$P_to 1"
        drop phase
        release
        report busy
      fi
      ;;
    switch | started | host | watch)
      local id state
      if id="$(container_of app)" && [[ "$(image_of "$id")" == "$P_new" ]] && state="$(state_of "$id")" && [[ "${state%% *}" == true ]]; then
        finish
      else
        rollback interrupted
      fi
      ;;
    rollback) rollback "${P_reason:-interrupted}" ;;
  esac
}

resolve() { # <hex>: the full commit, from the checkout's own objects
  local out
  [[ "$1" =~ ^[0-9a-f]{7,40}$ ]] || die "give the commit as 7 to 40 hex digits"
  out="$(git_ rev-parse --quiet --verify "$1^{commit}")" && [[ "$out" =~ ^[0-9a-f]{40}$ && "$out" == "$1"* ]] || die "the deploy checkout has no such commit: $1"
  printf '%s' "$out"
}

case "$command" in
  off)
    put off "$(iso "$(now)")"
    log "switched off on the server"
    echo "Automatic updates are off. An update already running finishes or is undone first."
    exit 0
    ;;
  on)
    drop off
    log "switched on on the server"
    echo "Automatic updates are on."
    exit 0
    ;;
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
    app="$(container_of app)" && app_image="$(image_of "$app")" || die "no running app container in the compose project"
    host="$(container_of agent-host)" && host_image="$(image_of "$host")" || die "no running agent-host container in the compose project"
    docker_ 60 tag "$app_image" "$(tag_of "$app_image")" >/dev/null && docker_ 60 tag "$host_image" "$(tag_of "$host_image")" >/dev/null || die "the running images could not be tagged"
    [[ -f "$STATE_DIR/phase" ]] && die "an update is unfinished: let a pass finish or undo it first"
    put deployed "$sha $app_image $host_image"
    log "recorded deployed=$sha app=$app_image host=$host_image"
    echo "Recorded $sha as the running version."
    exit 0
    ;;
esac

# --- One pass ---
REPORTING=1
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

if (($(number failures) >= MAX_FAILURES)); then
  candidate="$(tail -n 1 "$STATE_DIR/failed" 2>/dev/null || true)"
  [[ "$candidate" =~ ^[0-9a-f]{40}$ ]] || candidate=""
  release
  report stopped_after_failures
  exit 0
fi

if ! git_ fetch --quiet --no-tags --no-recurse-submodules "$REMOTE_URL" "+refs/heads/$BRANCH:refs/updater/$BRANCH"; then
  report github_unreachable
  exit 0
fi
candidate="$(git_ rev-parse --quiet --verify "refs/updater/$BRANCH^{commit}")" && [[ "$candidate" =~ ^[0-9a-f]{40}$ ]] || die "the fetched branch could not be read"
if [[ "$candidate" == "$REC_COMMIT" ]]; then
  candidate=""
  release
  report up_to_date
  exit 0
fi
new_schema="$(schema_at "$candidate")"
old_schema="$(schema_at "$REC_COMMIT")"
if [[ -n "$new_schema" && -n "$old_schema" ]]; then
  if [[ "$new_schema" == "$old_schema" ]]; then schema_changed=false; else schema_changed=true; fi
fi
# Never backwards, and never over history that main no longer has.
if ! git_ merge-base --is-ancestor "$REC_COMMIT" "$candidate"; then
  release
  report main_rewritten
  exit 0
fi
# Never the same commit again by itself.
if grep -qxF -- "$candidate" "$STATE_DIR/failed" 2>/dev/null; then
  release
  report rolled_back
  exit 0
fi
base="$REC_COMMIT"
accepted="$(get accepted)"
if [[ "$accepted" =~ ^[0-9a-f]{40}$ ]] && git_ merge-base --is-ancestor "$REC_COMMIT" "$accepted" && git_ merge-base --is-ancestor "$accepted" "$candidate"; then
  base="$accepted"
fi
held="$(held_changes "$base" "$candidate")" || die "git could not list the changed files"
if [[ -n "$held" ]]; then
  log "held files changed since $base: $(printf '%s' "$held" | tr '\n' ' ' | head -c 500)"
  release
  report needs_person
  exit 0
fi
case "$(ci_state "$candidate")" in
  success) ;;
  pending)
    release
    report ci_waiting
    exit 0
    ;;
  failed)
    release
    report ci_failed
    exit 0
    ;;
  *)
    report github_unreachable
    exit 0
    ;;
esac

app_state || die "the app's state could not be read"
if [[ "$S_DEPLOY" != auto ]]; then
  release
  report policy_off
  exit 0
fi
if [[ -n "$S_BUSY" ]]; then
  log "busy=$S_BUSY"
  waiting="$(get waiting)"
  t="$(now)"
  if ! [[ "$waiting" =~ ^$candidate\ ([0-9]+)$ ]] || ((BASH_REMATCH[1] > t)); then
    put waiting "$candidate $t"
    waiting="$candidate $t"
  fi
  since="${waiting##* }"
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
if (($(number cooldown) > $(now))) && ! read_quiesce; then
  report busy
  exit 0
fi
# Asked first, then looked at again: what started in between is waited for.
if ! read_quiesce; then
  quiesce "$QUIESCE_LIMIT_MINUTES"
  app_state || die "the app's state could not be read"
  if [[ -n "$S_BUSY" ]]; then
    log "busy=$S_BUSY"
    put waiting "$candidate $(now)"
    report quiescing
    exit 0
  fi
fi
update
