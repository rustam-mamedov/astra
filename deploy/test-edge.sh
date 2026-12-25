#!/usr/bin/env bash
# Runs the edge image alone, hardened as in docker-compose.yml, and checks what it answers from outside: internal paths,
# the SPA fallback, the redirect to HTTPS, foreign Host headers and the IP allowlist. Needs docker, curl and jq.
#
#   deploy/test-edge.sh <edge image>          (EDGE_HTTPS_PORT / EDGE_HTTP_PORT, default 8443 / 8080)
set -euo pipefail

IMAGE="${1:?usage: test-edge.sh <edge image>}"
HTTPS_PORT="${EDGE_HTTPS_PORT:-8443}"
HTTP_PORT="${EDGE_HTTP_PORT:-8080}"
NAME="astra-edge-test-$$"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

fail() { echo "FAIL  $*" >&2; exit 1; }
cleanup() { docker rm -f -v "$NAME" > /dev/null 2>&1 || true; }
trap cleanup EXIT

https() { curl -sk --max-time 10 --resolve "localhost:$HTTPS_PORT:127.0.0.1" "$@"; }
code() { https -o /dev/null -w '%{http_code}' "https://localhost:$HTTPS_PORT$1" || true; }
expect() { # expect <path> <status>
  local got
  got="$(code "$1")"
  [[ "$got" == "$2" ]] || fail "$1: expected $2, got $got"
  echo "ok    $1 → $2"
}
start() { # start <ALLOWED_IPS> <status of / once it is up>
  cleanup
  docker run -d --name "$NAME" --read-only --tmpfs /tmp -v /data -v /config --cap-drop ALL \
    --security-opt no-new-privileges:true --sysctl net.ipv4.ip_unprivileged_port_start=0 \
    -e ASTRA_DOMAIN=localhost -e ALLOWED_IPS="$1" \
    -p "127.0.0.1:$HTTPS_PORT:443" -p "127.0.0.1:$HTTP_PORT:80" "$IMAGE" > /dev/null
  for _ in $(seq 30); do
    [[ "$(code /)" == "$2" ]] && return
    sleep 1
  done
  docker logs "$NAME" >&2
  fail "/ never answered $2"
}

# The allowlist exactly as compose resolves it when ALLOWED_IPS is not set.
allowed="$(env -u ALLOWED_IPS ASTRA_TAG=x ASTRA_REGISTRY=x ASTRA_DOMAIN=localhost \
  docker compose -f "$HERE/docker-compose.yml" config --format json | jq -r '.services.caddy.environment.ALLOWED_IPS')"
[[ -n "$allowed" && "$allowed" != null ]] || fail "compose resolves ALLOWED_IPS to an empty list"

start "$allowed" 200
[[ "$(docker exec "$NAME" id -u)" == 10001 ]] || fail "caddy does not run as uid 10001"
expect / 200
expect /bots/some-id 200
for p in /healthz /readyz /metrics /api/healthz /api/internal/x; do expect "$p" 404; done
expect /assets/missing.js 404

headers="$(https -D - -o /dev/null "https://localhost:$HTTPS_PORT/")"
! grep -qi '^server:' <<< "$headers" || fail "the Server header is sent"
for h in strict-transport-security content-security-policy x-content-type-options; do
  grep -qi "^$h:" <<< "$headers" || fail "header $h is missing"
done
echo "ok    security headers"

got="$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' -H 'Host: localhost' "http://127.0.0.1:$HTTP_PORT/x?y=1")"
[[ "$got" == "308 https://localhost/x?y=1" ]] || fail "http does not redirect to https: $got"
echo "ok    http redirects to https"
rc=0
curl -s -o /dev/null -H 'Host: foreign.example' "http://127.0.0.1:$HTTP_PORT/" || rc=$?
[[ "$rc" == 52 ]] || fail "a foreign Host is not closed (curl exit $rc)"
echo "ok    a foreign Host is closed"

start 192.0.2.1/32 403
expect / 403
