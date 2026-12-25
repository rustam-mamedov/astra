#!/usr/bin/env bash
# Runs a Polymarket probe from the backend image, in a locked-down container.
#   scripts/probes/run.sh <latency|P1..P9|all|reconcile> [run.js flags…]
#   LIVE_SMOKE=1 scripts/probes/run.sh smoke
#
#   PROBE_IMAGE     backend image (default astra-backend; build it with
#                   `docker build -f apps/backend/Dockerfile -t astra-backend .`)
#   PROBE_ENV_FILE  file with the probe account, KEY=value per line (default .env.probes)
#   PROBE_OUT_DIR   directory for the results (default probe-results)
#
# Credentials never pass through this script or the shell: the docker CLI reads the env file itself.
# See README.md in this directory for what every probe does and can spend.
set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "usage: $0 <latency|P1|P2|P3|P4|P5|P6|P7|P8|P9|all|smoke|reconcile> [flags]" >&2
  exit 2
fi

image="${PROBE_IMAGE:-astra-backend}"
env_file="${PROBE_ENV_FILE:-.env.probes}"
out_dir="${PROBE_OUT_DIR:-probe-results}"

args=()
if [[ -r "$env_file" ]]; then
  args+=(--env-file "$env_file")
elif [[ -e "$env_file" ]]; then
  echo "$env_file exists but is not readable by this user" >&2
  exit 2
else
  case "$1" in
    latency | [Pp]8 | -h | --help) ;;
    *)
      echo "$env_file is missing: only latency and P8 run without an account" >&2
      exit 2
      ;;
  esac
fi

# The live smoke trades with the key the bots use, so run.js refuses it unless LIVE_SMOKE=1 reaches the container.
if [[ "${LIVE_SMOKE:-}" == "1" ]]; then args+=(-e LIVE_SMOKE=1); fi

mkdir -p "$out_dir"
out_dir="$(cd "$out_dir" && pwd)"

# The calling user, a read-only root file system, no capabilities. `--pull never`: the keys only ever reach an image
# that is already on this machine. Host network, so `latency` measures the host's own path.
exec docker run --rm --pull never --network host ${args[@]+"${args[@]}"} \
  --user "$(id -u):$(id -g)" \
  --read-only --tmpfs /tmp:rw,noexec,nosuid,size=16m --cap-drop ALL --security-opt no-new-privileges \
  -v "${out_dir}:/results" \
  "$image" node dist/probes/run.js "$@" --out /results
