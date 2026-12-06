#!/usr/bin/env bash
# Dry run of the staging apply: every check that runs before anything reaches the cluster.
#   k3s/deploy/dry-run-staging.sh            local only: render, production-value denylist, env allowlist,
#                                            structure, both ends of every flow, and namespace quota
#   k3s/deploy/dry-run-staging.sh --server   also `kubectl apply --dry-run=server` (needs the staging cluster)
# RQLITE_OVERLAY names stream A/E's rqlite overlay (k3s/d1-rqlite/manifests/staging in their checkout). With it,
# its real objects are checked with B's (quota counted once, flows checked from both sides); without it, A is
# counted from constants. It is checked here, never applied by B. PYTHON names a Python with PyYAML (default python3).
# FILES_SYNC_MANIFEST names the Files session's apps/files-sync/deploy/staging.yaml and FILES_SYNC_TAG its image
# tag; checked with the rest (quota, both ends of its flows), never applied by B.
# The optional cloudflared add-on (k3s/deploy/cloudflared) is rendered and checked on every run, with the composition
# (quota counted with it), though apply-staging.sh applies it only with --cloudflared. Its keepAliveTimeout for
# ltds-ops-workers must be under workerd's 5 s idle close (check-origin-keepalive.py); CLOUDFLARED_CONFIG checks another file.
# Last, both renders must hash to composition.sha256: the pinned composition Hermes verifies (COMPOSITION.md).
# The files-sync manifest input (raw, before the tag) must hash to its line there too.
set -euo pipefail
DIR=$(cd "$(dirname "$0")" && pwd)
PY=${PYTHON:-python3}
T=$(mktemp -d); trap 'rm -rf "${T:?}"' EXIT
kubectl kustomize "$DIR/staging" > "$T/staging.yaml"
kubectl kustomize "$DIR/cloudflared" > "$T/cloudflared.yaml"
renders=("$T/staging.yaml" "$T/cloudflared.yaml")
if [ -n "${RQLITE_OVERLAY:-}" ]; then
  kubectl kustomize "$RQLITE_OVERLAY" > "$T/rqlite.yaml"; renders+=("$T/rqlite.yaml")
else
  echo "dry run: RQLITE_OVERLAY not set; stream A's rqlite is counted from constants, its policies not checked"
fi
if [ -n "${FILES_SYNC_MANIFEST:-}" ]; then
  [[ "${FILES_SYNC_TAG:-}" =~ ^[0-9a-f]{12}$ ]] || { echo "dry run: FILES_SYNC_TAG must be the 12-hex image tag" >&2; exit 1; }
  [ "$(sha256sum < "$FILES_SYNC_MANIFEST" | cut -d' ' -f1)  files-sync" = "$(grep ' files-sync$' "$DIR/composition.sha256")" ]     || { echo "dry run: FILES_SYNC_MANIFEST is not the pinned files-sync manifest (composition.sha256)" >&2; exit 1; }
  sed "s|files-sync:TAG|files-sync:$FILES_SYNC_TAG|" "$FILES_SYNC_MANIFEST" > "$T/files-sync.yaml"
  ! grep -q 'files-sync:TAG' "$T/files-sync.yaml" || { echo "dry run: files-sync image tag not set" >&2; exit 1; }
  renders+=("$T/files-sync.yaml")
fi
bash "$DIR/check-staging.sh"
"$PY" -I "$DIR/check-env-allowlist.py" "$T/staging.yaml" "$DIR/staging/env-allowlist.txt"
"$PY" -I "$DIR/check-env-allowlist.py" "$T/cloudflared.yaml" "$DIR/cloudflared/env-allowlist.txt"
"$PY" -I "$DIR/check-render.py" "${renders[@]}"
"$PY" -I "$DIR/check-origin-keepalive.py" "${CLOUDFLARED_CONFIG:-$T/cloudflared.yaml}"
pins=$(for o in staging cloudflared; do printf '%s  %s\n' "$(sha256sum < "$T/$o.yaml" | cut -d' ' -f1)" "$o"; done)
echo "$pins"
[ "$pins" = "$(grep -E '  (staging|cloudflared)$' "$DIR/composition.sha256")" ] \
  || { echo "dry run: the render is not the pinned composition (composition.sha256); review the change, then re-pin it" >&2; exit 1; }
[ "${1:-}" = --server ] && for k in staging cloudflared; do kubectl apply --dry-run=server -k "$DIR/$k"; done
echo "dry run: ok"
