#!/usr/bin/env bash
# Scans exactly the files git would track (tracked + untracked, minus .gitignore) with gitleaks.
# Ignored files (.env, secrets/, *.key) are never part of a commit, so they are left out; CI scans the git history.
set -euo pipefail
root="$(git rev-parse --show-toplevel)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
cd "$root"
git ls-files -co --exclude-standard -z | while IFS= read -r -d '' f; do
  [ -f "$f" ] || continue
  mkdir -p "$tmp/$(dirname "$f")"
  cp "$f" "$tmp/$f"
done
gitleaks detect --no-git --source "$tmp" --redact --no-banner
