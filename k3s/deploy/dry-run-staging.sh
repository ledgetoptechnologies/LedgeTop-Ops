#!/usr/bin/env bash
# Dry run of the staging apply: every check that runs before anything reaches the cluster.
#   k3s/deploy/dry-run-staging.sh            local only: render, production-value denylist, env allowlist,
#                                            structure, both ends of every flow, and namespace quota
#   k3s/deploy/dry-run-staging.sh --server   also `kubectl apply --dry-run=server` (needs the staging cluster)
# RQLITE_OVERLAY names stream A/E's rqlite overlay (k3s/d1-rqlite/manifests/staging in their checkout). With it,
# its real objects are checked with B's (quota counted once, flows checked from both sides); without it, A is
# counted from constants. It is checked here, never applied by B. PYTHON names a Python with PyYAML (default python3).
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
bash "$DIR/check-staging.sh"
"$PY" -I "$DIR/check-env-allowlist.py" "$T/b.yaml" "$DIR/staging/env-allowlist.txt"
"$PY" -I "$DIR/check-render.py" "${renders[@]}"
[ "${1:-}" = --server ] && kubectl apply --dry-run=server -k "$DIR/staging"
echo "dry run: ok"
