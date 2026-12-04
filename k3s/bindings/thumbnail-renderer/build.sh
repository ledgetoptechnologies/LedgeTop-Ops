#!/bin/sh
# Builds the thumbnail renderer image as an OCI tarball for `k3s ctr images import` (no registry, no docker load).
# Usage:  sh k3s/bindings/thumbnail-renderer/build.sh <out-dir> [<commit>]
# Same export as stream A's k3s/d1-rqlite/staging/build-image.sh: type=oci needs no image unpack, so
# rewrite-timestamp works on the default docker driver too. Source comes from `git archive <commit>`, so local
# edits never leak in; every timestamp comes from the commit; attestations are off. Same commit => same
# manifest and config digests and the same tarball bytes. Prints the docker and buildx versions used.
set -eu
root=$(git rev-parse --show-toplevel)
out=$(mkdir -p "${1:?out-dir}" && cd "$1" && { pwd -W 2>/dev/null || pwd; })  # pwd -W: Git Bash, so docker gets a Windows path
rev=$(git -C "$root" rev-parse --verify "${2:-HEAD}^{commit}")
short=${rev%"${rev#????????????}"}
name="docker.io/ltops-staging/thumbnail-renderer:$short"
tar="$out/thumbnail-renderer-$short.oci.tar"
SOURCE_DATE_EPOCH=$(git -C "$root" log -1 --format=%ct "$rev")
export SOURCE_DATE_EPOCH
ctx=$(mktemp -d); trap 'rm -rf "$ctx"' EXIT
git -C "$root" -c core.autocrlf=false -c core.eol=lf archive "$rev" apps/operations/containers/thumbnail-renderer/render-thumbnail.mjs k3s/bindings/thumbnail-renderer | tar -x -C "$ctx"
# core.autocrlf=false: a Windows clone would otherwise archive text files with CRLF and change the layer.
# rewrite-timestamp does not lower mtimes older than SOURCE_DATE_EPOCH, and tar applies the local umask, so set
# every context entry's mtime and mode exactly (the Dockerfile's COPY --chmod fixes the image modes on top).
find "$ctx" -type d -exec chmod 0755 {} +
find "$ctx" -type f -exec chmod 0644 {} +
find "$ctx" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +
context=$(cd "$ctx" && find . -printf '%m %T@ %s %p\n' | LC_ALL=C sort | sha256sum | cut -d' ' -f1)  # mode, mtime, size, path
docker buildx build --platform linux/amd64 --provenance=false --sbom=false --progress=plain --no-cache \
  --build-arg SOURCE_DATE_EPOCH \
  --label "org.opencontainers.image.revision=$rev" --label org.opencontainers.image.source=ledgetoptechnologies/LedgeTop-Ops \
  --output "type=oci,dest=$tar,name=$name,rewrite-timestamp=true" \
  -f "$ctx/k3s/bindings/thumbnail-renderer/Dockerfile" "$ctx" > "$out/build.log" 2>&1 || { tail -20 "$out/build.log" >&2; exit 1; }
blob() { tar -xOf - "blobs/sha256/${1#sha256:}" < "$tar" | tr -d ' \n'; }  # blobs may be pretty-printed
manifest=$(tar -xOf - index.json < "$tar" | grep -o 'sha256:[0-9a-f]\{64\}' | head -1)
config=$(blob "$manifest" | grep -o '"config":{[^}]*}' | grep -o 'sha256:[0-9a-f]\{64\}')
echo "commit    $rev"
echo "name      $name"
echo "epoch     $SOURCE_DATE_EPOCH"
echo "context   $context  (sha256 of sorted mode/mtime/size/path; must match across checkouts)"
echo "docker    $(docker version --format '{{.Server.Version}}')"
echo "buildx    $(docker buildx version)"
echo "builder   $(docker buildx inspect | grep -m1 -i '^driver')"
echo "arch      $(blob "$config" | grep -o '"architecture":"[^"]*"' | cut -d'"' -f4)"
echo "manifest  $manifest"
echo "config    $config"
echo "tarball   $(sha256sum "$tar" | cut -d' ' -f1)  $(wc -c < "$tar") bytes  $tar"
