#!/usr/bin/env bash
# Dry run of the staging apply: every check that runs before anything reaches the cluster.
#   k3s/deploy/dry-run-staging.sh            local only: render, production-value denylist, env allowlist,
#                                            structure, both ends of every flow, and namespace quota
#   k3s/deploy/dry-run-staging.sh --server   also `kubectl apply --dry-run=server` of the verified render of the
#                                            composition (needs the staging cluster); with --cloudflared, of the
#                                            add-on's too. Exactly the overlays apply-staging.sh would apply.
# SNAPSHOT_DIR, when set, receives the selected verified renders (staging.yaml, and cloudflared.yaml with
# --cloudflared) once every check and the pins pass: apply-staging.sh applies those files, never a fresh render.
# RQLITE_OVERLAY names stream A/E's rqlite overlay (k3s/d1-rqlite/manifests/staging in their checkout). With it,
# its real objects are checked with B's (quota counted once, flows checked from both sides); without it, A is
# counted from constants. It is checked here, never applied by B. PYTHON names a Python with PyYAML (default python3).
# FILES_SYNC_MANIFEST names the Files session's apps/files-sync/deploy/staging.yaml and FILES_SYNC_TAG its image
# tag; checked with the rest (quota, both ends of its flows), never applied by B.
# The optional cloudflared add-on (k3s/deploy/cloudflared) is rendered and checked on every run, with the composition
# (quota counted with it), though apply-staging.sh applies it only with --cloudflared. Its keepAliveTimeout for
# ltds-ops-workers must be under workerd's 5 s idle close (check-origin-keepalive.py), checked in the config its
# Deployment mounts, with every Worker route; CLOUDFLARED_CONFIG adds a check of another file, never instead.
# Each render is checked as its own tier (check-render.py: composition, addon=, fsync=), not by object labels.
# Last, both renders must hash to composition.sha256: the pinned composition Hermes verifies (COMPOSITION.md).
# The files-sync manifest input (raw, before the tag) must hash to its line there too.
set -euo pipefail
DIR=$(cd "$(dirname "$0")" && pwd)
PY=${PYTHON:-python3}
server=no; selected=(staging)
for a; do case "$a" in
  --server) server=yes ;;
  --cloudflared) selected=(staging cloudflared) ;;
  *) echo "usage: dry-run-staging.sh [--server] [--cloudflared]" >&2; exit 2 ;;
esac; done
T=$(mktemp -d); trap 'rm -rf "${T:?}"' EXIT
kubectl kustomize "$DIR/staging" > "$T/staging.yaml"
kubectl kustomize "$DIR/cloudflared" > "$T/cloudflared.yaml"
renders=("$T/staging.yaml" "addon=$T/cloudflared.yaml")
if [ -n "${RQLITE_OVERLAY:-}" ]; then
  kubectl kustomize "$RQLITE_OVERLAY" > "$T/rqlite.yaml"; renders+=("$T/rqlite.yaml")
else
  echo "dry run: RQLITE_OVERLAY not set; PARTIAL: stream A/E's rqlite is counted from constants, its policies not checked (no composed verdict)"
fi
if [ -n "${FILES_SYNC_MANIFEST:-}" ]; then
  [[ "${FILES_SYNC_TAG:-}" =~ ^[0-9a-f]{12}$ ]] || { echo "dry run: FILES_SYNC_TAG must be the 12-hex image tag" >&2; exit 1; }
  cp "$FILES_SYNC_MANIFEST" "$T/files-sync.raw" # read once: the bytes hashed are the bytes rendered
  [ "$(sha256sum < "$T/files-sync.raw" | cut -d' ' -f1)  files-sync" = "$(grep ' files-sync$' "$DIR/composition.sha256")" ] \
    || { echo "dry run: FILES_SYNC_MANIFEST is not the pinned files-sync manifest (composition.sha256)" >&2; exit 1; }
  [ "$FILES_SYNC_TAG" = "$(sed -n 's/^# files-sync image: files-sync:\([0-9a-f]\{12\}\) .*/\1/p' "$DIR/composition.sha256")" ] \
    || { echo "dry run: FILES_SYNC_TAG is not the pinned files-sync image (composition.sha256)" >&2; exit 1; }
  sed "s|files-sync:TAG|files-sync:$FILES_SYNC_TAG|" "$T/files-sync.raw" > "$T/files-sync.yaml"
  ! grep -q 'files-sync:TAG' "$T/files-sync.yaml" || { echo "dry run: files-sync image tag not set" >&2; exit 1; }
  renders+=("fsync=$T/files-sync.yaml")
fi
bash "$DIR/check-staging.sh" "$T/staging.yaml" "$T/cloudflared.yaml" # the same bytes pinned and submitted below
"$PY" -I "$DIR/check-env-allowlist.py" "$T/staging.yaml" "$DIR/staging/env-allowlist.txt"
"$PY" -I "$DIR/check-env-allowlist.py" "$T/cloudflared.yaml" "$DIR/cloudflared/env-allowlist.txt"
"$PY" -I "$DIR/check-render.py" "${renders[@]}"
"$PY" -I "$DIR/check-origin-keepalive.py" "$T/cloudflared.yaml"
[ -z "${CLOUDFLARED_CONFIG:-}" ] || "$PY" -I "$DIR/check-origin-keepalive.py" --detached "$CLOUDFLARED_CONFIG"
pins=$(for o in staging cloudflared; do printf '%s  %s\n' "$(sha256sum < "$T/$o.yaml" | cut -d' ' -f1)" "$o"; done)
echo "$pins"
[ "$pins" = "$(grep -E '  (staging|cloudflared)$' "$DIR/composition.sha256")" ] \
  || { echo "dry run: the render is not the pinned composition (composition.sha256); review the change, then re-pin it" >&2; exit 1; }
if [ -n "${SNAPSHOT_DIR:-}" ]; then for o in "${selected[@]}"; do cp "$T/$o.yaml" "$SNAPSHOT_DIR/$o.yaml"; done; fi
if [ "$server" = yes ]; then for o in "${selected[@]}"; do kubectl apply --dry-run=server -f "$T/$o.yaml"; done; fi
echo "dry run: ok"
