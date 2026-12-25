#!/usr/bin/env bash
# No Polymarket SDK and no ethers (incl. v5 sub-packages, git-URL installs) anywhere in the graph: the venue client,
# signing and transactions are implemented here on top of viem.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
[ -f pnpm-lock.yaml ] || { echo "pnpm-lock.yaml missing" >&2; exit 1; }

scan() { # grep that fails the script on I/O errors (exit 2) and reports matches (exit 0)
  local rc=0
  grep "$@" || rc=$?
  [ "$rc" -le 1 ] || { echo "grep failed ($rc)" >&2; exit 2; }
  return "$rc"
}

if scan -nE "(^|[[:space:]'\"/])(@polymarket/[a-z0-9._-]+|@ethersproject/[a-z0-9._-]+|ethers)@" pnpm-lock.yaml ||
  scan -niE "polymarket/(clob-client|client|builder-relayer-client|real-time-data-client)" pnpm-lock.yaml; then
  echo "Forbidden dependency found in pnpm-lock.yaml" >&2
  exit 1
fi
if git ls-files -co --exclude-standard -- '*package.json' | xargs -r grep -nE "\"(@polymarket/[^\"]+|@ethersproject/[^\"]+|ethers)\"[[:space:]]*:"; then
  echo "Forbidden dependency declared in package.json" >&2
  exit 1
fi
echo "OK: no @polymarket/*, ethers or @ethersproject/*"
