#!/bin/sh
# Builds the ltops-staging rqlite image and saves it as a tarball for containerd import (no registry).
# Usage (repo root, clean tree):  sh k3s/d1-rqlite/staging/build-image.sh <out-dir>
# Prints the source commit, image id (config digest), manifest digest, rqpin.so sha256 and tarball sha256.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
out=${1:?out-dir}
mkdir -p "$out"
rev=$(git -C "$here" rev-parse HEAD)
git -C "$here" diff --quiet HEAD -- . || { echo "k3s/d1-rqlite has uncommitted changes; build from a commit" >&2; exit 1; }
short=${rev%"${rev#????????????}"}
tag="ltops-staging/rqlite:10.6.6-rqpin3-$short"
# Timestamps come from the commit, so a no-cache rebuild of the same commit gives the same image.
SOURCE_DATE_EPOCH=$(git -C "$here" log -1 --format=%ct)
export SOURCE_DATE_EPOCH
cd "$here"
docker buildx build --platform linux/amd64 --provenance=false --sbom=false --build-arg SOURCE_DATE_EPOCH \
  --label "org.opencontainers.image.revision=$rev" --label org.opencontainers.image.source=k3s/d1-rqlite/staging \
  --output "type=docker,name=$tag,rewrite-timestamp=true" ${NO_CACHE:+--no-cache} \
  -f staging/Dockerfile .
tar="$out/rqlite-10.6.6-rqpin3-$short.tar"
docker save -o "$tar" "$tag"
echo "commit   $rev"
echo "tag      $tag"
echo "image id $(docker image inspect "$tag" --format '{{.Id}}')"
echo "arch     $(docker image inspect "$tag" --format '{{.Os}}/{{.Architecture}}')"
echo "manifest $(tar -xOf - index.json < "$tar" | grep -o 'sha256:[0-9a-f]*' | head -1)"
echo "rqpin.so $(MSYS_NO_PATHCONV=1 docker run --rm --entrypoint sha256sum "$tag" /ext/rqpin.so | cut -d' ' -f1)"
echo "tarball  $(sha256sum "$tar" | cut -d' ' -f1)  $tar"
