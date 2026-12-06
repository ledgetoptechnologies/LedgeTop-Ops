#!/usr/bin/env bash
# Reproducible OCI tarball of files-sync from one commit, in the pattern of k3s/runtime/build.sh (stream B).
#   apps/files-sync/build.sh [<commit>] [--out=<dir>]
# Source comes from `git archive <commit> apps/files-sync` (LF line endings). The Dockerfile sets modes and mtimes inside
# the build, every build runs without the cache (a cached layer keeps the times of whatever commit built it first), and
# attestations are off, so Windows and Linux hosts give the same digests for one commit. Nothing is pushed; NO_LOAD=1
# skips docker load.
set -euo pipefail
umask 022
COMMIT=HEAD OUT=out
for a in "$@"; do case "$a" in --out=*) OUT="${a#--out=}" ;; *) COMMIT="$a" ;; esac; done
mkdir -p "$OUT"; OUT=$(cd "$OUT" && pwd); command -v cygpath >/dev/null && OUT=$(cygpath -m "$OUT")
ROOT=$(git rev-parse --show-toplevel)
SHA=$(git -C "$ROOT" rev-parse --verify "$COMMIT^{commit}")
EPOCH=$(git -C "$ROOT" log -1 --format=%ct "$SHA")
TAG=${SHA:0:12}
CTX=$(mktemp -d); trap 'rm -rf "$CTX"' EXIT
git -C "$ROOT" -c core.autocrlf=false -c core.eol=lf archive "$SHA" apps/files-sync | tar -x -C "$CTX"
CTX="$CTX/apps/files-sync"
docker buildx build "$CTX" --build-arg SOURCE_DATE_EPOCH="$EPOCH" --provenance=false --sbom=false --no-cache \
  --label org.opencontainers.image.revision="$SHA" --label org.opencontainers.image.source=ledgetoptechnologies/LedgeTop-Ops \
  --output "type=oci,dest=$OUT/files-sync-$TAG.oci.tar,name=docker.io/library/files-sync:$TAG,rewrite-timestamp=true"
tar="$OUT/files-sync-$TAG.oci.tar"
[ -n "${NO_LOAD:-}" ] || docker load -q -i "$tar" >/dev/null
manifest=$(tar -xO index.json < "$tar" | tr -d ' \n' | grep -o '"digest":"sha256:[0-9a-f]*"' | head -1 | cut -d'"' -f4)
config=$(tar -xO "blobs/sha256/${manifest#sha256:}" < "$tar" | tr -d ' \n' | grep -o '"config":{[^}]*' | grep -o 'sha256:[0-9a-f]*')
echo "built files-sync:$TAG manifest=$manifest config=$config tar_sha256=$(sha256sum "$tar" | cut -c1-64) bytes=$(wc -c < "$tar")"
