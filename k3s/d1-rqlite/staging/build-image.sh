#!/bin/sh
# Builds the ltops-staging rqlite image as an OCI tarball for `k3s ctr images import` (no registry, no docker load).
# Usage (repo root, clean tree):  sh k3s/d1-rqlite/staging/build-image.sh <out-dir>
# Works on the default docker driver and on a docker-container builder: the OCI exporter needs no image unpack,
# so rewrite-timestamp applies. Prints the commit, manifest and config digests, the added layers, rqpin.so and
# tarball sha256. Same commit => same digests and same tarball bytes, whatever the checkout's file mtimes (BuildKit v0.30.0, v0.34.2).
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
out=$(mkdir -p "${1:?out-dir}" && cd "$1" && { pwd -W 2>/dev/null || pwd; })  # pwd -W: Git Bash, so docker gets a Windows path
rev=$(git -C "$here" rev-parse HEAD)
git -C "$here" diff --quiet HEAD -- . || { echo "k3s/d1-rqlite has uncommitted changes; build from a commit" >&2; exit 1; }
short=${rev%"${rev#????????????}"}
name="docker.io/ltops-staging/rqlite:10.6.6-rqpin4-$short"
tar="$out/rqlite-10.6.6-rqpin4-$short.oci.tar"
# Every timestamp (config, history, layer file mtimes) comes from the commit, never from the build clock.
SOURCE_DATE_EPOCH=$(git -C "$here" log -1 --format=%ct)
export SOURCE_DATE_EPOCH
# Context = git archive of the commit: every mtime is the commit time. rewrite-timestamp only clamps mtimes newer than
# the epoch, so an older checkout mtime would leak into the COPY layer. Modes in the image are set by the Dockerfile.
ctx=$(mktemp -d)
trap 'rm -rf "$ctx"' EXIT
git -C "$here" archive "$rev" . | tar -x -C "$ctx"
cd "$ctx"
docker buildx build --platform linux/amd64 --provenance=false --sbom=false --progress=plain --no-cache \
  --build-arg SOURCE_DATE_EPOCH \
  --label "org.opencontainers.image.revision=$rev" --label org.opencontainers.image.source=k3s/d1-rqlite/staging \
  --output "type=oci,dest=$tar,name=$name,rewrite-timestamp=true" \
  -f staging/Dockerfile . > "$out/build.log" 2>&1 || { tail -20 "$out/build.log" >&2; exit 1; }
blob() { tar -xOf - "blobs/sha256/${1#sha256:}" < "$tar" | tr -d ' \n'; }  # blobs may be pretty-printed
manifest=$(tar -xOf - index.json < "$tar" | grep -o 'sha256:[0-9a-f]\{64\}' | head -1)
config=$(blob "$manifest" | grep -o '"config":{[^}]*}' | grep -o 'sha256:[0-9a-f]\{64\}')
echo "commit    $rev"
echo "name      $name"
echo "epoch     $SOURCE_DATE_EPOCH"
echo "tests     $(grep -c '^#[0-9]* [0-9.]* ok ' "$out/build.log") native checks ok, $(grep -o 'all passed' "$out/build.log" | head -1)"
echo "manifest  $manifest"
echo "config    $config"
echo "added     $(blob "$config" | grep -o '"diff_ids":\[[^]]*\]' | grep -o 'sha256:[0-9a-f]\{64\}' | tail -2 | tr '\n' ' ')"
echo "rqpin.so  $(grep -o '[0-9a-f]\{64\}  /src/rqpin.so' "$out/build.log" | cut -d' ' -f1)"
echo "tarball   $(sha256sum "$tar" | cut -d' ' -f1)  $(wc -c < "$tar") bytes  $tar"
