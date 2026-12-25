#!/usr/bin/env bash
# Generates the server's secrets. Run it on the server as root, with the argon2id hash of the login password on stdin
# (deploy/README.md shows how to make one):
#   sudo bash bootstrap-secrets.sh < admin_password_hash
# Idempotent: existing keys and passwords are kept (a new master key could not decrypt the stored account secrets);
# a hash on stdin replaces the old one. Values are never printed.
set -euo pipefail
umask 077
DIR="${ASTRA_ROOT:-/opt/astra}/secrets"
NODE_UID=1000   # `node` in the backend image (`deploy` on a host set up with cloud-init.yaml)
DATA_UID=999    # `postgres` / `redis` in the official images

install -d -m 0700 -o "$NODE_UID" "$DIR"

gen() { # gen <file> <owner> <generator...>
  local f="$DIR/$1" owner="$2"; shift 2
  if [[ -s "$f" ]]; then echo "keep $f"; return; fi
  "$@" | tr -d '\n' > "$f"
  chown "$owner" "$f"; chmod 0600 "$f"
  echo "created $f"
}

gen astra_master_key "$NODE_UID" openssl rand -base64 32
gen astra_command_transit_key "$NODE_UID" openssl rand -base64 32
gen astra_postgres_password "$NODE_UID" openssl rand -hex 32
gen astra_redis_password "$NODE_UID" openssl rand -hex 32

# Copies for the data containers (same values, owned by uid 999, still 0600).
copy() { # copy <src> <dst> <owner>
  local s="$DIR/$1" d="$DIR/$2"
  if [[ -s "$d" ]] && cmp -s "$s" "$d"; then echo "keep $d"; return; fi
  install -m 0600 -o "$3" "$s" "$d"
  echo "created $d"
}
copy astra_postgres_password pg_password "$DATA_UID"
redis_conf="$DIR/redis.conf"
{
  printf 'requirepass %s\n' "$(cat "$DIR/astra_redis_password")"
  printf 'appendonly yes\nappendfsync everysec\nprotected-mode yes\n'
} > "$redis_conf.tmp"
if [[ -s "$redis_conf" ]] && cmp -s "$redis_conf.tmp" "$redis_conf"; then rm -f "$redis_conf.tmp"; echo "keep $redis_conf"
else mv "$redis_conf.tmp" "$redis_conf"; chown "$DATA_UID" "$redis_conf"; chmod 0600 "$redis_conf"; echo "created $redis_conf"; fi

# Admin password hash from stdin (only when provided).
if [[ ! -t 0 ]]; then
  hash="$(tr -d '\n')"
  if [[ -n "$hash" ]]; then
    [[ "$hash" == '$argon2id$'* ]] || { echo "stdin is not an argon2id hash" >&2; exit 1; }
    printf '%s' "$hash" > "$DIR/astra_admin_password_hash"
    chown "$NODE_UID" "$DIR/astra_admin_password_hash"; chmod 0600 "$DIR/astra_admin_password_hash"
    echo "written $DIR/astra_admin_password_hash"
  fi
fi
ls -l "$DIR" | awk 'NR>1 {print $1, $3, $NF}'
