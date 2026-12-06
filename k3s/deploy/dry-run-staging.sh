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
# CLOUDFLARED_CONFIG names cloudflared's config.yaml (or the manifest holding its ConfigMap): its keepAliveTimeout
# for ltds-ops-workers must be under workerd's 5 s idle close (check-origin-keepalive.py). Not B's file; checked only.
set -euo pipefail
DIR=$(cd "$(dirname "$0")" && pwd)
PY=${PYTHON:-python3}
T=$(mktemp -d); trap 'rm -rf "${T:?}"' EXIT
kubectl kustomize "$DIR/staging" > "$T/b.yaml"
renders=("$T/b.yaml")
if [ -n "${RQLITE_OVERLAY:-}" ]; then
  kubectl kustomize "$RQLITE_OVERLAY" > "$T/rqlite.yaml"; renders+=("$T/rqlite.yaml")
else
  echo "dry run: RQLITE_OVERLAY not set; stream A's rqlite is counted from constants, its policies not checked"
fi
if [ -n "${FILES_SYNC_MANIFEST:-}" ]; then
  [[ "${FILES_SYNC_TAG:-}" =~ ^[0-9a-f]{12}$ ]] || { echo "dry run: FILES_SYNC_TAG must be the 12-hex image tag" >&2; exit 1; }
  sed "s|files-sync:TAG|files-sync:$FILES_SYNC_TAG|" "$FILES_SYNC_MANIFEST" > "$T/files-sync.yaml"
  ! grep -q 'files-sync:TAG' "$T/files-sync.yaml" || { echo "dry run: files-sync image tag not set" >&2; exit 1; }
  renders+=("$T/files-sync.yaml")
fi
bash "$DIR/check-staging.sh"
"$PY" -I "$DIR/check-env-allowlist.py" "$T/b.yaml" "$DIR/staging/env-allowlist.txt"
"$PY" -I "$DIR/check-render.py" "${renders[@]}"
if [ -n "${CLOUDFLARED_CONFIG:-}" ]; then "$PY" -I "$DIR/check-origin-keepalive.py" "$CLOUDFLARED_CONFIG"
else echo "dry run: CLOUDFLARED_CONFIG not set; cloudflared's origin keepAliveTimeout (must be under 5 s) not checked"; fi
[ "${1:-}" = --server ] && kubectl apply --dry-run=server -k "$DIR/staging"
echo "dry run: ok"
