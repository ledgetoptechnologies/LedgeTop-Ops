#!/usr/bin/env bash
# Builds the thumbnail renderer image as an OCI tarball for `k3s ctr images import` (no registry, no docker load).
# Usage:  bash k3s/bindings/thumbnail-renderer/build.sh <out-dir> [<commit>]
# Same recipe as stream B's k3s/runtime/build.sh (PR #901): source from `git archive <commit>` with
# autocrlf off, so local edits, checkout mtimes and the user's git config never reach the build; external
# attribute files refused; every context mtime = the commit time (SOURCE_DATE_EPOCH) and modes fixed;
# pinned Dockerfile frontend; type=oci with rewrite-timestamp; attestations off.
# Besides the tarball it writes, for comparing builds across hosts:
#   <tag>.context.tsv   every context entry: type, mode, mtime, size and sha256 (files), path
#   <tag>.manifest.json and <tag>.config.json   the image's manifest and config blobs
#   <tag>.layers.tsv    ordered layers: index, diffID, compressed digest, size, media type
#   <tag>.app.txt       `tar -tv` of every layer entry under app/ (owner, mode, mtime)
set -euo pipefail
umask 022 # context modes are also set explicitly below, whoever runs this and with any umask
root=$(git rev-parse --show-toplevel)
out=$(mkdir -p "${1:?out-dir}" && cd "$1" && pwd); command -v cygpath >/dev/null && out=$(cygpath -m "$out") # Git Bash: docker needs C:/…
rev=$(git -C "$root" rev-parse --verify "${2:-HEAD}^{commit}")
tag=thumbnail-renderer-${rev:0:12}
name="docker.io/ltops-staging/thumbnail-renderer:${rev:0:12}"
tar="$out/$tag.oci.tar"
SOURCE_DATE_EPOCH=$(git -C "$root" log -1 --format=%ct "$rev")
export SOURCE_DATE_EPOCH
# git archive also applies attributes from outside the commit (info/attributes, the user's and the system's
# attributes files). Refuse any that can change archive membership or bytes; diff-only attributes are harmless.
for f in "$(git -C "$root" rev-parse --git-path info/attributes)" "$(git -C "$root" var GIT_ATTR_GLOBAL 2>/dev/null || git -C "$root" config --path core.attributesFile || true)" "$(git -C "$root" var GIT_ATTR_SYSTEM 2>/dev/null || true)"; do
  case "$f" in ''|/*|[A-Za-z]:[/\\]*) ;; *) f="$root/$f" ;; esac # git -C answers relative to root, not our cwd
  [ -n "$f" ] && [ -f "$f" ] && grep -Eq '(^|[[:space:]])[-!]?(export-ignore|export-subst|text|eol|crlf|filter|ident|working-tree-encoding)([=[:space:]]|$)' "$f" \
    && { echo "refusing to build: $f sets attributes that change git archive output; build from a clean clone without it" >&2; exit 1; }
done
ctx=$(mktemp -d); trap 'rm -rf "$ctx"' EXIT
# autocrlf off: a Windows clone would otherwise archive text files with CRLF and change the layer.
git -C "$root" -c core.autocrlf=false -c core.eol=lf archive "$rev" apps/operations/containers/thumbnail-renderer/render-thumbnail.mjs k3s/bindings/thumbnail-renderer | tar -x -C "$ctx"
# rewrite-timestamp only clamps NEWER mtimes, and tar applies the local umask: set every entry exactly.
# (On Windows these modes do not reach the daemon; the Dockerfile sets every final mode itself.)
find "$ctx" -type d -exec chmod 0755 {} +
find "$ctx" -type f -perm /111 -exec chmod 0755 {} +
find "$ctx" -type f ! -perm /111 -exec chmod 0644 {} +
find "$ctx" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +
# Inventory: directory sizes are filesystem-specific (0 on NTFS, 4096 on ext4), so only files get size and sha.
# File modes come from git (100644 -> 644, 100755 -> 755), which is what the chmods above set on Linux: on
# Windows `stat` guesses modes (a shebang reads as 755) and the client sends the daemon none.
modes=$(git -C "$root" ls-tree -r "$rev" -- apps/operations/containers/thumbnail-renderer/render-thumbnail.mjs k3s/bindings/thumbnail-renderer)
(cd "$ctx" && find . -mindepth 1 | LC_ALL=C sort | while IFS= read -r p; do
  if [ -d "$p" ]; then printf 'd\t%s\t%s\t-\t-\t%s\n' 755 "$(stat -c %Y "$p")" "${p#./}"
  else printf 'f\t%s\t%s\t%s\t%s\t%s\n' "$(awk -F'\t' -v p="${p#./}" '$2 == p { print substr($1, 4, 3) }' <<< "$modes")" "$(stat -c %Y "$p")" "$(stat -c %s "$p")" "$(sha256sum < "$p" | cut -c1-64)" "${p#./}"; fi
done) > "$out/$tag.context.tsv"
# Native Windows docker needs C:/… paths for the context too.
dctx=$ctx; command -v cygpath >/dev/null && dctx=$(cygpath -m "$ctx")
docker buildx build --platform linux/amd64 --provenance=false --sbom=false --progress=plain --no-cache \
  --build-arg SOURCE_DATE_EPOCH \
  --label "org.opencontainers.image.revision=$rev" --label org.opencontainers.image.source=ledgetoptechnologies/LedgeTop-Ops \
  --output "type=oci,dest=$tar,name=$name,rewrite-timestamp=true" \
  -f "$dctx/k3s/bindings/thumbnail-renderer/Dockerfile" "$dctx" > "$out/$tag.build.log" 2>&1 || { tail -20 "$out/$tag.build.log" >&2; exit 1; }
blob() { tar -xOf - "blobs/sha256/${1#sha256:}" < "$tar"; } # read via stdin: tar -f misparses C:/ paths
manifest=$(tar -xOf - index.json < "$tar" | tr -d ' \n' | grep -o 'sha256:[0-9a-f]\{64\}' | head -1)
blob "$manifest" > "$out/$tag.manifest.json"
config=$(tr -d ' \n' < "$out/$tag.manifest.json" | grep -o '"config":{[^}]*}' | grep -o 'sha256:[0-9a-f]\{64\}')
blob "$config" > "$out/$tag.config.json"
mapfile -t diffs < <(tr -d ' \n' < "$out/$tag.config.json" | grep -o '"diff_ids":\[[^]]*\]' | grep -o 'sha256:[0-9a-f]\{64\}')
mapfile -t layers < <(tr -d ' \n' < "$out/$tag.manifest.json" | grep -o '"layers":\[.*\]' | grep -o '{[^}]*}')
: > "$out/$tag.layers.tsv"; : > "$out/$tag.app.txt"
for i in "${!layers[@]}"; do
  l=${layers[$i]}; d=$(grep -o 'sha256:[0-9a-f]\{64\}' <<< "$l")
  printf '%s\t%s\t%s\t%s\t%s\n' "$i" "${diffs[$i]}" "$d" "$(grep -o '"size":[0-9]*' <<< "$l" | cut -d: -f2)" "$(grep -o '"mediaType":"[^"]*"' <<< "$l" | cut -d'"' -f4)" >> "$out/$tag.layers.tsv"
  blob "$d" | TZ=UTC tar -tvz --numeric-owner --full-time 2>/dev/null | grep -E ' app/' | sed "s|^|$i ${d:7:12} |" >> "$out/$tag.app.txt" || true
done
echo "commit    $rev"
echo "name      $name"
echo "epoch     $SOURCE_DATE_EPOCH"
echo "context   $(sha256sum < "$out/$tag.context.tsv" | cut -c1-64)  (sha256 of $tag.context.tsv)"
echo "docker    $(docker version --format '{{.Client.Version}}/{{.Server.Version}} {{.Client.Os}}')"
echo "buildx    $(docker buildx version)"
echo "builder   $(docker buildx inspect | grep -m1 -i '^driver' | tr -s ' '), buildkit $(docker buildx inspect | sed -n 's/^BuildKit version: *//p' | head -1)"
echo "arch      $(tr -d ' \n' < "$out/$tag.config.json" | grep -o '"architecture":"[^"]*"' | cut -d'"' -f4)"
echo "manifest  $manifest"
echo "config    $config"
echo "layers    ${#layers[@]}  (sha256 of $tag.layers.tsv: $(sha256sum < "$out/$tag.layers.tsv" | cut -c1-64))"
echo "tarball   $(sha256sum < "$tar" | cut -c1-64)  $(wc -c < "$tar") bytes  $tar"
