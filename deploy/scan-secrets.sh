#!/usr/bin/env bash
# Looks for the plaintext value of every server secret in everything the stack writes: container logs, a data-only dump
# of the database, the Redis files, the engine journal and the files under $ASTRA_ROOT. Run it on the server as root:
#
#   sudo bash scan-secrets.sh
#
# Prints counts per source; a value or a matching line is never printed, stored or sent anywhere. The patterns are the
# files in $ASTRA_ROOT/secrets (`requirepass` in redis.conf by value); values shorter than 16 characters are skipped. A
# value that starts with 0x is also searched without the prefix. The pattern file lives in a private tmpfs directory
# and is removed on exit. Exit code: 0 = clean, 1 = at least one match, 2 = the scan itself failed.
set -euo pipefail
umask 077

ROOT="${ASTRA_ROOT:-/opt/astra}"
PROJECT="${COMPOSE_PROJECT_NAME:-astra}"
die() { echo "scan failed: $*" >&2; exit 2; }

dir="$(mktemp -d -p /dev/shm astra-scan.XXXXXX)" || die "no tmpfs directory"
trap 'rm -rf "$dir"' EXIT
pat="$dir/patterns"
: > "$pat"

add() { # add <value>
  local v="$1"
  [[ "${#v}" -ge 16 ]] || return 0
  printf '%s\n' "$v" >> "$pat"
  if [[ "$v" == 0x* ]]; then
    v="${v#0x}"
    printf '%s\n' "$v" "${v,,}" >> "$pat"
  fi
}

files=0
for f in "$ROOT"/secrets/*; do
  [[ -f "$f" ]] || continue
  files=$((files + 1))
  case "$(basename "$f")" in
    redis.conf) add "$(sed -n 's/^requirepass //p' "$f")" ;;
    *) add "$(tr -d '\n' < "$f")" ;;
  esac
done
sort -u -o "$pat" "$pat"
[[ -s "$pat" ]] || die "no secrets found in $ROOT/secrets"
echo "patterns: $(wc -l < "$pat") values from $files files in $ROOT/secrets"

hits=0
report() { # report <source> <count>
  local result=clean
  [[ "$2" -eq 0 ]] || result="$2 MATCHING LINES"
  printf '%-44s %s\n' "$1" "$result"
  hits=$((hits + $2))
}
count() { # matching lines on stdin; grep exits 1 for none
  local rc=0
  grep -a -c -F -f "$pat" || rc=$?
  [[ "$rc" -le 1 ]]
}
containers() { docker ps "$@" --filter "label=com.docker.compose.project=$PROJECT" --format '{{.Names}}'; }

names="$(containers -a)" || die "docker is not reachable"
[[ -n "$names" ]] || die "no containers of the compose project '$PROJECT'"
for c in $names; do
  n="$(docker logs "$c" 2>&1 | count)" || die "logs of $c"
  report "docker logs $c" "$n"
done

pg="$(containers --filter label=com.docker.compose.service=postgres | head -1)"
[[ -n "$pg" ]] || die "postgres is not running"
n="$(docker exec "$pg" pg_dump -U astra -d astra --data-only | count)" || die "pg_dump"
report "postgres data" "$n"

for v in redisdata journal; do
  m="$(docker volume inspect -f '{{.Mountpoint}}' "${PROJECT}_$v")" || die "volume ${PROJECT}_$v"
  [[ -r "$m" ]] || die "volume ${PROJECT}_$v is not readable (run as root)"
  n="$(find "$m" -type f -exec cat {} + | count)" || die "volume ${PROJECT}_$v"
  report "volume ${PROJECT}_$v" "$n"
done

n="$(find "$ROOT" -path "$ROOT/secrets" -prune -o -type f -exec cat {} + | count)" || die "$ROOT"
report "$ROOT (except secrets/)" "$n"

if [[ "$hits" -gt 0 ]]; then
  echo "RESULT: $hits matching lines"
  exit 1
fi
echo "RESULT: clean"
