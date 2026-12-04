#!/usr/bin/env bash
# Build the thumbnail renderer image from one pinned commit, reproducibly (same method as k3s/runtime/build.sh).
#   k3s/bindings/thumbnail-renderer/build.sh [<commit>]
# Source comes from `git archive <commit>`, so local edits never leak in. Timestamps are pinned to the
# commit time (SOURCE_DATE_EPOCH + rewrite-timestamp) and attestations are off, so two builds of one
# commit give the same image. Check: NO_CACHE=1 build.sh <commit> twice, then compare
# `docker image inspect --format '{{.Id}} {{.RootFS.Layers}}'`.
set -euo pipefail
COMMIT=${1:-HEAD}
ROOT=$(git rev-parse --show-toplevel)
SHA=$(git -C "$ROOT" rev-parse --verify "$COMMIT^{commit}")
EPOCH=$(git -C "$ROOT" log -1 --format=%ct "$SHA")
TAG=${SHA:0:12}
CTX=$(mktemp -d); trap 'rm -rf "$CTX"' EXIT
git -C "$ROOT" archive "$SHA" apps/operations/containers/thumbnail-renderer/render-thumbnail.mjs k3s/bindings/thumbnail-renderer | tar -x -C "$CTX"
docker buildx build "$CTX" -f "$CTX/k3s/bindings/thumbnail-renderer/Dockerfile" \
  --platform linux/amd64 --build-arg SOURCE_DATE_EPOCH="$EPOCH" ${NO_CACHE:+--no-cache} \
  --provenance=false --sbom=false \
  --label org.opencontainers.image.revision="$SHA" --label org.opencontainers.image.source=ledgetoptechnologies/LedgeTop-Ops \
  --output "type=docker,name=ltds-thumbnail-renderer:$TAG,rewrite-timestamp=true"
echo "built ltds-thumbnail-renderer:$TAG"
