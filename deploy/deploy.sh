#!/usr/bin/env bash
# Deploys one git sha of Astra on this server. Setup and usage: deploy/README.md.
#
#   deploy.sh <sha> < /dev/null          the images are already on this host (built here, redeploy, rollback)
#   deploy.sh <sha> <registry-user>      pull them first, with the registry token on stdin (the Deploy workflow)
#
# Steps: pull → schema floor (no image older than the data) → migrate → api + caddy → engine (graceful restart, the
# new instance takes the lock) → checks: the images of <sha> run, /readyz is ok inside (engine heartbeat included),
# and from outside https://$DOMAIN/ → 200, /api/v1/auth/me → 401, /healthz and /metrics → 404.
# A failed step or check rolls back to the sha in $ROOT/.deployed and exits non-zero. ASTRA_DOMAIN and ASTRA_REGISTRY
# come from $ROOT/astra.env; without them the script stops before it touches anything.
set -euo pipefail

SHA="${1:-}"
REGISTRY_USER="${2:-}"
export ASTRA_ROOT="${ASTRA_ROOT:-/opt/astra}" # the compose file reads it too
ROOT="$ASTRA_ROOT"
KEEP_RELEASES=5
# Rollback floor (DEC-047): once paper rows exist, only images labelled `astra.schema` >= this may start: older code
# would load, sync and redeem paper rows as live ones. The label is set in apps/backend/Dockerfile.
SCHEMA_FLOOR=5

log() { printf '[deploy %s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
die() { log "ERROR: $*"; exit 1; }

[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || die "usage: deploy.sh <40-char sha> [registry-user]"
# A known cwd: run as `sudo -u deploy` from another user's home, compose fails on `stat .`.
cd "$ROOT"
[[ -f "$ROOT/releases/$SHA/docker-compose.yml" ]] || die "release $SHA is not uploaded"

setting() { # setting <NAME> — as compose resolves it: the environment, else the last line of astra.env
  local v="${!1:-}"
  [[ -n "$v" ]] || v="$( { sed -n "s/^$1=//p" "$ROOT/astra.env" 2>/dev/null || true; } | tail -1)"
  v="${v%\"}"; printf '%s' "${v#\"}"
}
DOMAIN="$(setting ASTRA_DOMAIN)"
REGISTRY="$(setting ASTRA_REGISTRY)"
[[ -n "$DOMAIN" ]] || die "ASTRA_DOMAIN is not set in $ROOT/astra.env"
[[ -n "$REGISTRY" ]] || die "ASTRA_REGISTRY is not set in $ROOT/astra.env"
[[ "$DOMAIN" =~ ^[a-z0-9.-]+$ ]] || die "invalid ASTRA_DOMAIN"
[[ "$REGISTRY" =~ ^[a-z0-9][a-z0-9._:/-]*[a-z0-9]$ ]] || die "invalid ASTRA_REGISTRY (lower case, no trailing slash)"
REGISTRY_HOST="${REGISTRY%%/*}"

exec 9>"$ROOT/.deploy.lock"
flock -n 9 || die "another deploy is running"

PREV="$(cat "$ROOT/.deployed" 2>/dev/null || true)"

# Registry credentials only for the duration of the pull, in a throw-away docker config.
DOCKER_CONFIG="$(mktemp -d)"
export DOCKER_CONFIG
cleanup() { docker logout "$REGISTRY_HOST" >/dev/null 2>&1 || true; rm -rf "$DOCKER_CONFIG"; }
trap cleanup EXIT
if [[ ! -t 0 ]]; then
  TOKEN="$(cat)"
  if [[ -n "$TOKEN" ]]; then
    [[ -n "$REGISTRY_USER" ]] || die "a registry user is required with a token"
    printf '%s' "$TOKEN" | docker login "$REGISTRY_HOST" -u "$REGISTRY_USER" --password-stdin >/dev/null
    unset TOKEN
  fi
fi

dc() { # dc <sha> <compose args...>
  local sha="$1"; shift
  local env_args=()
  [[ -f "$ROOT/astra.env" ]] && env_args=(--env-file "$ROOT/astra.env")
  ASTRA_TAG="$sha" docker compose -f "$ROOT/releases/$sha/docker-compose.yml" "${env_args[@]}" "$@"
}

retry() { # retry <attempts> <sleep> <cmd...>
  local n="$1" s="$2"; shift 2
  for ((i = 1; i <= n; i++)); do "$@" && return 0; sleep "$s"; done
  return 1
}

http_code() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$1" || true; }
expect_code() { [[ "$(http_code "$1")" == "$2" ]]; }
readyz() { dc "$1" exec -T api node -e "fetch('http://127.0.0.1:3000/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"; }

psql_q() { dc "$1" exec -T postgres psql -U astra -d astra -v ON_ERROR_STOP=1 -tAc "$2"; }

refuse() { # refuse <sha> <reason> — logged and kept in .deployed.history
  log "REFUSED $1: $2 (rollback floor: deploy a release built with astra.schema >= $SCHEMA_FLOOR)"
  printf '%s refused %s (%s)\n' "$(date -u +%FT%TZ)" "$1" "$2" >> "$ROOT/.deployed.history"
  return 1
}

schema_floor_ok() { # schema_floor_ok <sha> — before migrate: may the images of <sha> run against this database?
  local sha="$1" tbl paper=f label
  # `to_regclass` is null (not an error) before migration 0005; the paper tables are read only once they exist.
  tbl="$(psql_q "$sha" "select to_regclass('public.paper_wallets') is not null")" || { refuse "$sha" "paper check query failed"; return 1; }
  if [[ "$tbl" == t ]]; then
    paper="$(psql_q "$sha" "select exists (select 1 from paper_wallets) or exists (select 1 from accounts where kind <> 'live') or exists (select 1 from bots where mode <> 'live')")" ||
      { refuse "$sha" "paper check query failed"; return 1; }
  fi
  [[ "$tbl" =~ ^[tf]$ && "$paper" =~ ^[tf]$ ]] || { refuse "$sha" "paper check returned '$tbl' / '$paper'"; return 1; }
  label="$(docker image inspect -f '{{index .Config.Labels "astra.schema"}}' "$REGISTRY/astra-engine:$sha")" ||
    { refuse "$sha" "cannot inspect the engine image"; return 1; }
  label="${label:-0}"
  [[ "$label" =~ ^[0-9]+$ ]] || label=0 # an image without labels prints `<no value>`: older than the floor
  if [[ "$paper" == t ]] && ((10#$label < SCHEMA_FLOOR)); then
    refuse "$sha" "paper rows present and image schema $label < $SCHEMA_FLOOR"
    return 1
  fi
  log "schema floor ok for $sha (image schema $label, paper rows: $paper)"
}

# `set -e` is off inside functions called from an `if` condition: every step checks its own status.
rollout() { # rollout <sha> <pull|local>
  local sha="$1"
  log "rollout $sha"
  # Rollback uses the images already on the host (the registry login may be gone by then).
  if [[ "$2" == pull ]]; then dc "$sha" pull --quiet || { log "pull failed"; return 1; }; fi
  dc "$sha" up -d --wait postgres redis || { log "postgres/redis failed"; return 1; }
  schema_floor_ok "$sha" || return 1
  dc "$sha" run --rm --no-deps migrate || { log "migrate failed"; return 1; }
  dc "$sha" up -d --wait --no-deps api caddy || { log "api/caddy failed"; return 1; }
  # Recreate = SIGTERM to the old engine (graceful shutdown releases the lock), then the new one starts.
  dc "$sha" up -d --wait --no-deps engine || { log "engine failed"; return 1; }
}

running_images_are() { # running_images_are <sha> — api, engine and caddy run the images of <sha>
  local sha="$1" svc img
  for svc in api engine caddy; do
    img="$(dc "$sha" ps --status running --format '{{.Image}}' "$svc" 2>/dev/null)" || return 1
    [[ "$img" == "$REGISTRY/astra-$svc:$sha" ]] || { log "$svc runs '${img:-nothing}', expected $sha"; return 1; }
  done
}

verify() { # verify <sha> [basic] — `basic` (rollback): the previous release is judged by liveness only,
  # not by edge checks added after it was built.
  local sha="$1" mode="${2:-full}"
  running_images_are "$sha" || return 1
  retry 30 2 readyz "$sha" || { log "readyz failed"; return 1; }
  retry 45 2 expect_code "https://$DOMAIN/" 200 || { log "https://$DOMAIN/ is not 200"; return 1; }
  retry 10 2 expect_code "https://$DOMAIN/api/v1/auth/me" 401 || { log "/api/v1/auth/me is not 401"; return 1; }
  [[ "$mode" == basic ]] && { log "basic checks passed for $sha"; return 0; }
  local p
  for p in /healthz /metrics; do
    expect_code "https://$DOMAIN$p" 404 || { log "$p is reachable from outside"; return 1; }
  done
  log "checks passed for $sha"
}

if rollout "$SHA" "$([[ -n "$REGISTRY_USER" ]] && echo pull || echo local)" && verify "$SHA"; then
  printf '%s\n' "$SHA" > "$ROOT/.deployed"
  printf '%s %s\n' "$(date -u +%FT%TZ)" "$SHA" >> "$ROOT/.deployed.history"
  # Keep the newest releases (by mtime) plus the current one; drop older images with them.
  mapfile -t old < <(ls -1t "$ROOT/releases" | tail -n +$((KEEP_RELEASES + 1)))
  for r in "${old[@]}"; do
    [[ "$r" == "$SHA" || "$r" == "$PREV" ]] && continue
    for img in caddy api engine migrate; do docker image rm "$REGISTRY/astra-$img:$r" >/dev/null 2>&1 || true; done
    rm -rf "${ROOT:?}/releases/$r"
  done
  log "deployed $SHA"
  exit 0
fi

log "deploy of $SHA failed"
if [[ -n "$PREV" && "$PREV" != "$SHA" && -f "$ROOT/releases/$PREV/docker-compose.yml" ]]; then
  log "rolling back to $PREV"
  if rollout "$PREV" local && verify "$PREV" basic; then
    printf '%s rollback %s (failed %s)\n' "$(date -u +%FT%TZ)" "$PREV" "$SHA" >> "$ROOT/.deployed.history"
    log "rolled back to $PREV"
  else
    log "ROLLBACK FAILED — manual action required"
  fi
fi
exit 1
