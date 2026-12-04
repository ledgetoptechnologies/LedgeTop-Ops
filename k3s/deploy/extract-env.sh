#!/usr/bin/env bash
# Copy the production `vars` baked into a workers image into base/generated/, so the ConfigMaps
# always match the image they run with. The secret NAME lists come along for reference.
#   k3s/deploy/extract-env.sh ltds-ops-workers:<tag>
set -euo pipefail
IMAGE=${1:?usage: extract-env.sh <workers image>}
OUT="$(cd "$(dirname "$0")" && pwd)/base/generated"
id=$(docker create "$IMAGE"); trap 'docker rm "$id" >/dev/null' EXIT
rm -rf "$OUT"; mkdir -p "$OUT"
docker cp "$id:/srv/ltds/env/." - | tar -x -C "$OUT"
ls "$OUT"
