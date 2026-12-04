#!/bin/sh
# Builds the ltops-staging rqlite image and saves it as a tarball for containerd import (no registry).
# Usage (repo root, clean tree):  sh k3s/d1-rqlite/staging/build-image.sh <out-dir>
# Prints the source commit, image id (config digest), rqpin.so sha256 and tarball sha256.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
out=${1:?out-dir}
mkdir -p "$out"
rev=$(git -C "$here" rev-parse HEAD)
git -C "$here" diff --quiet HEAD -- . || { echo "k3s/d1-rqlite has uncommitted changes; build from a commit" >&2; exit 1; }
tag="ltops-staging/rqlite:10.6.6-rqpin3-${rev%"${rev#????????????}"}"
DOCKER_BUILDKIT=1 docker build --platform linux/amd64 --provenance=false --sbom=false \
  --label "org.opencontainers.image.revision=$rev" --label org.opencontainers.image.source=k3s/d1-rqlite/staging \
  -f "$here/staging/Dockerfile" -t "$tag" "$here"
tar="$out/rqlite-10.6.6-rqpin3-${rev%"${rev#????????????}"}.tar"
docker save -o "$tar" "$tag"
echo "commit   $rev"
echo "tag      $tag"
echo "image id $(docker image inspect "$tag" --format '{{.Id}}')"
echo "arch     $(docker image inspect "$tag" --format '{{.Os}}/{{.Architecture}}')"
echo "rqpin.so $(docker run --rm --entrypoint sha256sum "$tag" /ext/rqpin.so | cut -d' ' -f1)"
echo "tarball  $(sha256sum "$tar" | cut -d' ' -f1)  $tar"
