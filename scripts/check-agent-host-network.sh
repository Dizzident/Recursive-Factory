#!/usr/bin/env bash
# Checks on the running containers that the agent host cannot connect to the web app's port (by the app's addresses,
# its own Docker gateways, and every non-loopback published address), and still has outbound access. Fails on anything it
# cannot read: only a real network result counts as blocked. One published address and port may connect (below).
# Run by the operator on the server, never by an agent (the deploy scripts call it). See docs/AGENT_HOST.md.
#   COMPOSE   compose command (default "docker compose")
#   DOCKER    docker command (default "docker")
set -euo pipefail
cd "$(dirname "$0")/.."

COMPOSE="${COMPOSE:-docker compose}"
DOCKER="${DOCKER:-docker}"
APP_PORT=3000
OUTBOUND_HOST=registry.npmjs.org
STEP_TIMEOUT=30
# The project owner accepted on 2026-12-25 that agent sessions can connect to this published address and port, and to no other.
# Fixed here on purpose, not a setting: another address or port needs a person's yes and a change to this file.
readonly ACCEPTED_ADDRESS=10.67.67.251
readonly ACCEPTED_PORT=3100

# Run by node inside a container. Prints CONNECTED or BLOCKED <code> for a network result, anything else is an error.
PROBE='
const [host, port] = process.argv.slice(1);
const done = (line, status) => { console.log(line); process.exit(status); };
const socket = require("net").connect({ host, port: Number(port) });
socket.setTimeout(5000, () => done("BLOCKED ETIMEDOUT", 0));
socket.on("connect", () => done("CONNECTED", 0));
socket.on("error", (error) => ["ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH"].includes(error.code)
  ? done("BLOCKED " + error.code, 0)
  : done("ERROR " + error.code, 1));
'

die() {
  echo "FAIL: $1"
  echo "Agent host network check FAILED: it could not show that the agent host is kept off the app's port."
  exit 1
}

# docker inspect prints "invalid IP" or nothing for an unset address on some versions: keep only addresses.
is_address() { [[ "$1" =~ ^[0-9]+(\.[0-9]+){3}$ || "$1" =~ ^[0-9a-fA-F]*:[0-9a-fA-F:.]*$ ]]; }

container_of() {
  local id
  id="$(timeout "$STEP_TIMEOUT" $COMPOSE ps -q "$1")" || die "could not ask compose for the $1 container"
  [[ "$id" =~ ^[0-9a-zA-Z_.-]+$ ]] || die "expected exactly one running $1 container"
  echo "$id"
}

inspect() {
  timeout "$STEP_TIMEOUT" $DOCKER inspect --format "$1" "$2" || die "docker inspect failed"
}

app_id="$(container_of app)" || { echo "$app_id"; exit 1; }
host_id="$(container_of agent-host)" || { echo "$host_id"; exit 1; }

app_image="$(inspect '{{.Image}}' "$app_id")" || { echo "$app_image"; exit 1; }
[[ -n "$app_image" ]] || die "docker inspect gave no image for the app container"

app_networks="$(inspect '{{range $name, $net := .NetworkSettings.Networks}}{{$name}} {{$net.IPAddress}} {{$net.GlobalIPv6Address}}{{"\n"}}{{end}}' "$app_id")" ||
  { echo "$app_networks"; exit 1; }
targets=() # "<network> <address>" for every address of the app
while read -r network rest; do
  [[ -n "$network" ]] || continue
  found=0
  for address in $rest; do
    if is_address "$address"; then
      targets+=("$network $address")
      found=1
    fi
  done
  (( found )) || die "docker inspect gave no address for the app on network $network"
done <<< "$app_networks"
(( ${#targets[@]} )) || die "docker inspect gave no network for the app container"

host_gateways="$(inspect '{{range .NetworkSettings.Networks}}{{.Gateway}} {{.IPv6Gateway}} {{end}}' "$host_id")" ||
  { echo "$host_gateways"; exit 1; }
gateways=()
for address in $host_gateways; do
  if is_address "$address"; then gateways+=("$address"); fi
done
(( ${#gateways[@]} )) || die "docker inspect gave no gateway for the agent host"

# Every address the port is published on, one per line ("compose port" names only one). docker-compose.yml publishes
# the app on RF_HOST_BIND and on loopback; all of them must be on one port.
published="$(timeout "$STEP_TIMEOUT" $DOCKER port "$app_id" "$APP_PORT/tcp")" || die "docker could not tell where the app's port is published"
published_port=""
published_addresses=()
while IFS= read -r line; do
  [[ -n "$line" ]] || continue
  [[ "$line" =~ ^(.+):([1-9][0-9]*)$ ]] || die "docker gave no published address and port for the app"
  [[ -z "$published_port" || "$published_port" == "${BASH_REMATCH[2]}" ]] || die "the app's port is published on more than one port"
  published_port="${BASH_REMATCH[2]}"
  address="${BASH_REMATCH[1]#[}"
  published_addresses+=("${address%]}")
done <<< "$published"
(( ${#published_addresses[@]} )) || die "docker gave no published address and port for the app"

failed=0
accepted=0

# check <CONNECTED|BLOCKED|EITHER> <label> <address> <port> <docker arguments that run node ...>
check() {
  local expected="$1" label="$2" address="$3" port="$4" result
  shift 4
  if ! result="$(timeout "$STEP_TIMEOUT" $DOCKER "$@" -e "$PROBE" "$address" "$port")" ||
     ! [[ "$result" == CONNECTED || "$result" =~ ^BLOCKED\ (ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)$ ]]; then
    echo "FAIL: $label ($address port $port): the probe did not run or gave no network result"
    failed=1
  elif [[ "$expected" != EITHER && "${result%% *}" != "$expected" ]]; then
    echo "FAIL: $label ($address port $port): $result"
    failed=1
  else
    echo "PASS: $label ($address port $port): $result"
  fi
}

# The control: from the app's own network the port must answer, or a blocked probe below would prove nothing.
# A throwaway container with no volumes and no environment; --entrypoint keeps the app's data upgrades from running.
for target in "${targets[@]}"; do
  read -r network address <<< "$target"
  check CONNECTED "control, a container on network $network reaches the app" "$address" "$APP_PORT" \
    run --rm --entrypoint node --network "$network" "$app_image"
done
(( failed )) && die "the control could not connect, so this check would prove nothing"

from_host=(exec "$host_id" node)
for target in "${targets[@]}"; do
  read -r network address <<< "$target"
  check BLOCKED "agent host cannot reach the app" "$address" "$APP_PORT" "${from_host[@]}"
done
for address in "${gateways[@]}"; do
  check BLOCKED "agent host cannot reach the published port through its gateway" "$address" "$published_port" "${from_host[@]}"
done
for published_address in "${published_addresses[@]}"; do
  case "$published_address" in
    127.* | ::1 | 0.0.0.0 | ::) ;; # loopback cannot be reached from a container; a wildcard is what the gateways show
    *)
      if [[ "$published_address" == "$ACCEPTED_ADDRESS" && "$published_port" == "$ACCEPTED_PORT" ]]; then
        accepted=1
        check EITHER "the project owner accepted that the agent host may reach the published address" "$published_address" "$published_port" "${from_host[@]}"
      else
        check BLOCKED "agent host cannot reach the published address" "$published_address" "$published_port" "${from_host[@]}"
      fi
      ;;
  esac
done
check CONNECTED "agent host still has outbound access" "$OUTBOUND_HOST" 443 "${from_host[@]}"

echo "Not checked, and still open: code running inside the app container (one-shots, finished-work and integration"
echo "checks) reaches the app directly; other services of this server may be reachable through the Docker gateway or"
echo "the server's addresses; anyone who can reach the app's port can try the default passwords."
if (( failed )); then
  echo "Agent host network check FAILED: read the FAIL lines above."
  exit 1
fi
if (( accepted )); then
  echo "Agent host network check passed with the one accepted exception: agent sessions may connect to the app at $ACCEPTED_ADDRESS port $ACCEPTED_PORT."
else
  echo "Agent host network check passed: the agent host's path to the app is reduced, not closed."
fi
