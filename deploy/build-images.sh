#!/usr/bin/env bash
# Builds the images of the checked-out commit and tags them $ASTRA_REGISTRY/astra-{api,engine,migrate,caddy}:<sha>.
#
#   ASTRA_REGISTRY=ghcr.io/your-account deploy/build-images.sh           build only (they stay on this host)
#   ASTRA_REGISTRY=ghcr.io/your-account deploy/build-images.sh --push    also push (after `docker login`)
#
# api, engine and migrate are one image under three names. The tag is the commit, so the tree must be clean.
# ASTRA_SOURCE_URL (optional) becomes the image's source label; GHCR links the package to that repository by it.
set -euo pipefail

die() { echo "build-images: $*" >&2; exit 1; }

[[ $# -eq 0 || ($# -eq 1 && "$1" == --push) ]] || die "usage: build-images.sh [--push]"
registry="${ASTRA_REGISTRY:?ASTRA_REGISTRY is required, for example ghcr.io/your-account}"
cd "$(git rev-parse --show-toplevel)"
[[ -z "$(git status --porcelain)" ]] || die "the working tree has changes; commit them first"
sha="$(git rev-parse HEAD)"

labels=(--label "org.opencontainers.image.revision=$sha")
[[ -z "${ASTRA_SOURCE_URL:-}" ]] || labels+=(--label "org.opencontainers.image.source=$ASTRA_SOURCE_URL")

docker build -f apps/backend/Dockerfile "${labels[@]}" \
  -t "$registry/astra-api:$sha" -t "$registry/astra-engine:$sha" -t "$registry/astra-migrate:$sha" .
docker build -f deploy/caddy.Dockerfile "${labels[@]}" -t "$registry/astra-caddy:$sha" .

if [[ "${1:-}" == --push ]]; then
  for name in api engine migrate caddy; do docker push --quiet "$registry/astra-$name:$sha"; done
fi
echo "images of $sha are ready"
