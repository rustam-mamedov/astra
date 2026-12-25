#!/usr/bin/env bash
# Tests of deploy.sh: the rollback, its schema floor and the required settings. docker / curl / flock / sleep are
# stubbed on PATH and ASTRA_ROOT points at a temp dir, so nothing real is touched. Plain bash, no bats.
#
#   deploy/test-deploy.sh
#
# deploy.sh needs bash >= 4 (mapfile); on an older bash (macOS) this re-runs itself in node:24-slim.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if ((BASH_VERSINFO[0] < 4)); then
  exec docker run --rm -v "$HERE:/deploy:ro" "${TEST_IMAGE:-node:24-slim}" bash /deploy/test-deploy.sh
fi

OLD="$(printf 'a%.0s' {1..40})" # a release from before the label
NEW="$(printf 'b%.0s' {1..40})" # astra.schema=6
MID="$(printf 'c%.0s' {1..40})" # astra.schema=5 (= SCHEMA_FLOOR)
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT

# ---------------------------------------------------------------- stubs
mkdir -p "$T/bin"
cat > "$T/bin/docker" <<'EOF'
#!/usr/bin/env bash
# State in $STUB: labels/<sha> (absent = no such image), paper_table, paper_rows (t|f), psql_fail, fail_engine_<sha>.
if [[ "${1:-}" == compose ]]; then
  shift
  args=()
  while (($#)); do
    case "$1" in
      -f | --env-file) shift 2 ;;
      *) args+=("$1"); shift ;;
    esac
  done
  echo "$ASTRA_TAG ${args[*]}" >> "$STUB/calls"
  case "${args[*]}" in
    "exec -T postgres psql"*)
      [[ -f "$STUB/psql_fail" ]] && { echo "psql: error: connection refused" >&2; exit 2; }
      if [[ "${args[-1]}" == *to_regclass* ]]; then cat "$STUB/paper_table"; else cat "$STUB/paper_rows"; fi
      ;;
    "ps --status running"*) echo "registry.test/you/astra-${args[-1]}:$ASTRA_TAG" ;;
    "up -d --wait --no-deps engine") [[ -f "$STUB/fail_engine_$ASTRA_TAG" ]] && exit 1 ;;
  esac
  exit 0
fi
if [[ "${1:-} ${2:-}" == "image inspect" ]]; then
  ref="${!#}"
  echo "inspect $ref" >> "$STUB/calls"
  [[ -f "$STUB/labels/${ref##*:}" ]] || { echo "Error: No such image: $ref" >&2; exit 1; }
  cat "$STUB/labels/${ref##*:}"
  exit 0
fi
exit 0 # login / logout / image rm
EOF
cat > "$T/bin/curl" <<'EOF'
#!/usr/bin/env bash
url="${!#}"
case "$url" in
  */api/v1/auth/me) printf 401 ;;
  */healthz | */metrics) printf 404 ;;
  *) printf 200 ;;
esac
EOF
printf '#!/usr/bin/env bash\nexit 0\n' > "$T/bin/flock"
printf '#!/usr/bin/env bash\nexit 0\n' > "$T/bin/sleep"
chmod +x "$T/bin/"*

# ---------------------------------------------------------------- harness
FAILS=0
CASE=""
ROOT=""
STUB=""
RC=0

# new_case <name> <deployed sha> — fresh /opt/astra with all releases uploaded; OLD unlabelled, MID at 5, NEW at 6.
new_case() {
  CASE="$1"
  ROOT="$T/$RANDOM$RANDOM/root"
  STUB="$ROOT/../stub"
  mkdir -p "$ROOT/releases/$OLD" "$ROOT/releases/$MID" "$ROOT/releases/$NEW" "$STUB/labels"
  touch "$ROOT/releases/$OLD/docker-compose.yml" "$ROOT/releases/$MID/docker-compose.yml" \
    "$ROOT/releases/$NEW/docker-compose.yml" "$STUB/calls"
  printf '%s\n' "$2" > "$ROOT/.deployed"
  printf 'ASTRA_DOMAIN=astra.test\nASTRA_REGISTRY="registry.test/you"\n' > "$ROOT/astra.env"
  : > "$STUB/labels/$OLD"
  echo 5 > "$STUB/labels/$MID"
  echo 6 > "$STUB/labels/$NEW"
  echo t > "$STUB/paper_table"
  echo f > "$STUB/paper_rows"
  echo "$CASE"
}

deploy() { # deploy <sha>; settings come from the case's astra.env, not from the caller's environment (CI sets both)
  RC=0
  env -u ASTRA_DOMAIN -u ASTRA_REGISTRY ASTRA_ROOT="$ROOT" STUB="$STUB" PATH="$T/bin:$PATH" \
    bash "$HERE/deploy.sh" "$1" < /dev/null > "$STUB/out" 2>&1 || RC=$?
}

check() { # check <description> <cmd...>
  local what="$1"
  shift
  if "$@"; then
    echo "  ok    $what"
  else
    echo "  FAIL  $what"
    FAILS=$((FAILS + 1))
    sed 's/^/        | /' "$STUB/out"
  fi
}
rc_is() { [[ "$RC" == "$1" ]]; }
has() { grep -qF -- "$2" "$1"; }
lacks() { ! grep -qF -- "$2" "$1"; }
deployed_is() { [[ "$(cat "$ROOT/.deployed")" == "$1" ]]; }

# ---------------------------------------------------------------- cases
new_case "failed deploy, no paper rows: auto-rollback to the unlabelled release" "$OLD"
touch "$STUB/fail_engine_$NEW"
deploy "$NEW"
check "exits 1" rc_is 1
check "rolled back" has "$ROOT/.deployed.history" "rollback $OLD (failed $NEW)"
check "old release migrated and started" has "$STUB/calls" "$OLD up -d --wait --no-deps engine"
check "nothing refused" lacks "$ROOT/.deployed.history" "refused"
check ".deployed unchanged" deployed_is "$OLD"

new_case "failed deploy of a database without paper tables: auto-rollback, paper rows never queried" "$OLD"
echo f > "$STUB/paper_table"
echo garbage > "$STUB/paper_rows"
touch "$STUB/fail_engine_$NEW"
deploy "$NEW"
check "rolled back" has "$ROOT/.deployed.history" "rollback $OLD (failed $NEW)"
check "paper rows not queried (their garbage answer would refuse)" lacks "$ROOT/.deployed.history" "refused"

new_case "paper rows + old image: the automatic rollback is refused" "$OLD"
echo t > "$STUB/paper_rows"
touch "$STUB/fail_engine_$NEW"
deploy "$NEW"
check "exits 1" rc_is 1
check "refusal in history" has "$ROOT/.deployed.history" "refused $OLD (paper rows present and image schema 0 < 5)"
check "refusal logged" has "$STUB/out" "REFUSED $OLD"
check "rollback reported failed" has "$STUB/out" "ROLLBACK FAILED"
check "old release never migrated" lacks "$STUB/calls" "$OLD run --rm --no-deps migrate"
check "old engine never started" lacks "$STUB/calls" "$OLD up -d --wait --no-deps engine"

new_case "manual deploy of an old sha with paper rows is refused (then back to the current one)" "$NEW"
echo t > "$STUB/paper_rows"
echo '<no value>' > "$STUB/labels/$OLD"
deploy "$OLD"
check "exits 1" rc_is 1
check "refusal in history" has "$ROOT/.deployed.history" "refused $OLD (paper rows present and image schema 0 < 5)"
check "old release never migrated" lacks "$STUB/calls" "$OLD run --rm --no-deps migrate"
check "current release restored" has "$ROOT/.deployed.history" "rollback $NEW (failed $OLD)"
check ".deployed unchanged" deployed_is "$NEW"

new_case "paper rows + labelled image: deploys" "$OLD"
echo t > "$STUB/paper_rows"
deploy "$NEW"
check "exits 0" rc_is 0
check "floor ok logged" has "$STUB/out" "schema floor ok for $NEW (image schema 6, paper rows: t)"
check ".deployed is the new sha" deployed_is "$NEW"

new_case "paper rows + failed deploy: auto-rollback to a release at the floor (schema 5) is allowed" "$MID"
echo t > "$STUB/paper_rows"
touch "$STUB/fail_engine_$NEW"
deploy "$NEW"
check "exits 1" rc_is 1
check "floor ok for the previous release" has "$STUB/out" "schema floor ok for $MID (image schema 5, paper rows: t)"
check "rolled back" has "$ROOT/.deployed.history" "rollback $MID (failed $NEW)"
check "previous engine started" has "$STUB/calls" "$MID up -d --wait --no-deps engine"
check "nothing refused" lacks "$ROOT/.deployed.history" "refused"
check ".deployed unchanged" deployed_is "$MID"

new_case "paper check query failing refuses" "$OLD"
touch "$STUB/psql_fail"
deploy "$NEW"
check "exits 1" rc_is 1
check "refusal in history" has "$ROOT/.deployed.history" "refused $NEW (paper check query failed)"
check "never migrated" lacks "$STUB/calls" "run --rm --no-deps migrate"

new_case "image inspect failing refuses, even without paper rows" "$OLD"
rm "$STUB/labels/$NEW"
deploy "$NEW"
check "exits 1" rc_is 1
check "refusal in history" has "$ROOT/.deployed.history" "refused $NEW (cannot inspect the engine image)"
check "new release never migrated" lacks "$STUB/calls" "$NEW run --rm --no-deps migrate"
check "rolled back to the old one" has "$ROOT/.deployed.history" "rollback $OLD (failed $NEW)"

for name in ASTRA_DOMAIN ASTRA_REGISTRY; do
  new_case "$name missing: stops before anything is touched" "$OLD"
  grep -v "^$name=" "$ROOT/astra.env" > "$ROOT/astra.env.new"
  mv "$ROOT/astra.env.new" "$ROOT/astra.env"
  deploy "$NEW"
  check "exits 1" rc_is 1
  check "names the setting" has "$STUB/out" "$name is not set"
  check "docker never called" test ! -s "$STUB/calls"
  check ".deployed unchanged" deployed_is "$OLD"
done

new_case "images come from the configured registry" "$OLD"
deploy "$NEW"
check "exits 0" rc_is 0
check "engine image inspected there" has "$STUB/calls" "inspect registry.test/you/astra-engine:$NEW"

echo
if ((FAILS > 0)); then
  echo "$FAILS check(s) failed"
  exit 1
fi
echo "all checks passed"
