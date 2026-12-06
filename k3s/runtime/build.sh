#!/usr/bin/env bash
# Build the workerd image and the D1 stand-in image from one pinned commit, composed with stream C's
# k3s/bindings from one pinned commit of PR #900.
#   k3s/runtime/build.sh [<commit>] [--bindings=<commit>] [--out=<dir>] [--dev]
# Source comes from `git archive <commit>`, so local edits never leak in. --dev overlays the
# working tree's k3s/runtime (for iterating on this folder only) and tags the images -dev.
# Timestamps are pinned to the commit time (SOURCE_DATE_EPOCH; context mtimes set to it; rewrite-timestamp),
# so builds of one commit from any checkout give the same digests. Each image is exported as a byte-stable OCI tarball in <dir> (default ./out),
# then loaded into Docker (skip with NO_LOAD=1). type=oci, not type=docker: some engines refuse
# rewrite-timestamp with an unpacking exporter ("rewrite-timestamp conflicts with unpack").
# The script builds whatever <commit> names, so a newer copy of it rebuilds an older commit identically.
set -euo pipefail
umask 022 # context modes are also set explicitly below, whoever runs this (root or not) and with any umask
echo "toolchain: $(docker version --format 'docker {{.Client.Version}}/{{.Server.Version}}'), $(docker buildx version | cut -d" " -f1-2), buildkit $(docker buildx inspect | sed -n 's/^BuildKit version: *//p' | head -1)"
COMMIT=HEAD DEV= BINDINGS=eff22bff6 OUT=out # stream C, PR #900
for a in "$@"; do case "$a" in --dev) DEV=1 ;; --bindings=*) BINDINGS="${a#--bindings=}" ;; --out=*) OUT="${a#--out=}" ;; *) COMMIT="$a" ;; esac; done
mkdir -p "$OUT"; OUT=$(cd "$OUT" && pwd); command -v cygpath >/dev/null && OUT=$(cygpath -m "$OUT") # Git Bash: buildx needs C:/… inside dest=
ROOT=$(git rev-parse --show-toplevel)
SHA=$(git -C "$ROOT" rev-parse --verify "$COMMIT^{commit}")
EPOCH=$(git -C "$ROOT" log -1 --format=%ct "$SHA")
BSHA=$(git -C "$ROOT" rev-parse --verify "$BINDINGS^{commit}")
TAG=${SHA:0:12}-c${BSHA:0:9}${DEV:+-dev}
# git archive also applies attributes from outside the commit (info/attributes, the user's and the system's
# attributes files). Refuse any that can change archive membership or bytes; diff-only attributes are harmless.
for f in "$(git -C "$ROOT" rev-parse --git-path info/attributes)" "$(git -C "$ROOT" var GIT_ATTR_GLOBAL 2>/dev/null || git -C "$ROOT" config --path core.attributesFile || true)" "$(git -C "$ROOT" var GIT_ATTR_SYSTEM 2>/dev/null || true)"; do
  case "$f" in ''|/*|[A-Za-z]:[/\\]*) ;; *) f="$ROOT/$f" ;; esac # git -C answers relative to ROOT, not our cwd
  [ -n "$f" ] && [ -f "$f" ] && grep -Eq '(^|[[:space:]])[-!]?(export-ignore|export-subst|text|eol|crlf|filter|ident|working-tree-encoding)([=[:space:]]|$)' "$f" \
    && { echo "refusing to build: $f sets attributes that change git archive output; build from a clean clone without it" >&2; exit 1; }
done
CTX=$(mktemp -d); trap 'rm -rf "$CTX"' EXIT
git -C "$ROOT" -c core.autocrlf=false -c core.eol=lf archive "$SHA" | tar -x -C "$CTX" # whole tree: apps import each other (e.g. operations -> logs)
if [ -n "$DEV" ]; then rm -rf "$CTX/k3s/runtime"; mkdir -p "$CTX/k3s"; cp -r "$ROOT/k3s/runtime" "$CTX/k3s/runtime"; fi
[ -f "$CTX/k3s/runtime/Dockerfile" ] || { echo "k3s/runtime is not in $SHA; commit it or use --dev" >&2; exit 1; }
RT=$(mktemp -d) BT=$(mktemp -d); trap 'rm -rf "$CTX" "$RT" "$BT"' EXIT
git -C "$ROOT" -c core.autocrlf=false -c core.eol=lf archive "$BSHA" k3s/bindings | tar -x -C "$BT"
[ -f "$BT/k3s/bindings/src/thumbnail-renderer.ts" ] || { echo "k3s/bindings is not in $BSHA" >&2; exit 1; }
mv "$CTX/k3s/runtime"/* "$RT"/ && rm -rf "$CTX/k3s"
# Every context path gets mtime = SOURCE_DATE_EPOCH: rewrite-timestamp only clamps NEWER mtimes, and the
# bindings archive carries C's commit time.
find "$CTX" "$RT" "$BT" -exec touch -h -d "@$EPOCH" {} +
# Fixed modes: git archive writes 664/775 (tar.umask 0002), and tar keeps them as root but applies the umask
# otherwise. Executable in git -> 0755, other files 0644, dirs 0755. (The Dockerfile also fixes final-layer modes.)
find "$CTX" "$RT" "$BT" -type d -exec chmod 0755 {} +
find "$CTX" "$RT" "$BT" -type f -perm /111 -exec chmod 0755 {} +
find "$CTX" "$RT" "$BT" -type f ! -perm /111 -exec chmod 0644 {} +
# --provenance/--sbom off: attestations record build time, so the image index digest would vary.
# --no-cache always: a cached layer built before the commit keeps mtimes older than SOURCE_DATE_EPOCH, which
# rewrite-timestamp does not clamp, so a cached build can differ from a fresh one (seen on 1f4eb1ebe).
for target in workers standin; do
  docker buildx build "$CTX" -f "$RT/Dockerfile" --build-context runtime="$RT" --build-context bindings="$BT/k3s/bindings" --target "$target" \
    --build-arg SOURCE_DATE_EPOCH="$EPOCH" --no-cache \
    --provenance=false --sbom=false \
    --label org.opencontainers.image.revision="$SHA" --label ltds.bindings.revision="$BSHA" --label org.opencontainers.image.source=ledgetoptechnologies/LedgeTop-Ops \
    --output "type=oci,dest=$OUT/ltds-ops-$target-$TAG.oci.tar,name=docker.io/library/ltds-ops-$target:$TAG,rewrite-timestamp=true"
  tar="$OUT/ltds-ops-$target-$TAG.oci.tar"
  [ -n "${NO_LOAD:-}" ] || docker load -q -i "$tar" >/dev/null
  # JSON may be pretty-printed: strip whitespace before matching. Read via stdin: tar -f misparses C:/ paths.
  manifest=$(tar -xO index.json < "$tar" | tr -d ' \n' | grep -o '"digest":"sha256:[0-9a-f]*"' | head -1 | cut -d'"' -f4)
  config=$(tar -xO "blobs/sha256/${manifest#sha256:}" < "$tar" | tr -d ' \n' | grep -o '"config":{[^}]*' | grep -o 'sha256:[0-9a-f]*')
  echo "built ltds-ops-$target:$TAG manifest=$manifest config=$config tar_sha256=$(sha256sum "$tar" | cut -c1-64) bytes=$(wc -c < "$tar")"
done
