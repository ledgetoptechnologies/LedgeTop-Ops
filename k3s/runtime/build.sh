#!/usr/bin/env bash
# Build the workerd image and the D1 stand-in image from one pinned commit.
#   k3s/runtime/build.sh [<commit>] [--dev]
# Source comes from `git archive <commit>`, so local edits never leak in. --dev overlays the
# working tree's k3s/runtime (for iterating on this folder only) and tags the images -dev.
# Timestamps are pinned to the commit time (SOURCE_DATE_EPOCH + rewrite-timestamp), so two
# builds of one commit give the same image layers. Check: NO_CACHE=1 build.sh <commit>, then
# compare `docker image inspect --format '{{.RootFS.Layers}}'` before and after.
set -euo pipefail
COMMIT=HEAD DEV=
for a in "$@"; do case "$a" in --dev) DEV=1 ;; *) COMMIT="$a" ;; esac; done
ROOT=$(git rev-parse --show-toplevel)
SHA=$(git -C "$ROOT" rev-parse --verify "$COMMIT^{commit}")
EPOCH=$(git -C "$ROOT" log -1 --format=%ct "$SHA")
TAG=${SHA:0:12}${DEV:+-dev}
CTX=$(mktemp -d); trap 'rm -rf "$CTX"' EXIT
git -C "$ROOT" archive "$SHA" | tar -x -C "$CTX" # whole tree: apps import each other (e.g. operations -> logs)
if [ -n "$DEV" ]; then rm -rf "$CTX/k3s/runtime"; mkdir -p "$CTX/k3s"; cp -r "$ROOT/k3s/runtime" "$CTX/k3s/runtime"; fi
[ -f "$CTX/k3s/runtime/Dockerfile" ] || { echo "k3s/runtime is not in $SHA; commit it or use --dev" >&2; exit 1; }
RT=$(mktemp -d); trap 'rm -rf "$CTX" "$RT"' EXIT
mv "$CTX/k3s/runtime"/* "$RT"/ && rm -rf "$CTX/k3s"
# --provenance/--sbom off: attestations record build time, so the image index digest would vary.
for target in workers standin; do
  docker buildx build "$CTX" -f "$RT/Dockerfile" --build-context runtime="$RT" --target "$target" \
    --build-arg SOURCE_DATE_EPOCH="$EPOCH" ${NO_CACHE:+--no-cache} \
    --provenance=false --sbom=false \
    --label org.opencontainers.image.revision="$SHA" --label org.opencontainers.image.source=ledgetoptechnologies/LedgeTop-Ops \
    --output "type=docker,name=ltds-ops-$target:$TAG,rewrite-timestamp=true"
  echo "built ltds-ops-$target:$TAG"
done
