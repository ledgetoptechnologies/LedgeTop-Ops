#!/usr/bin/env bash
# Dry run of the staging apply: every check that runs before anything reaches the cluster.
#   k3s/deploy/dry-run-staging.sh            local only: render, production-value denylist, env allowlist,
#                                            structure and namespace quota (no cluster needed)
#   k3s/deploy/dry-run-staging.sh --server   also `kubectl apply --dry-run=server` (needs the staging cluster)
# PYTHON names a Python with PyYAML (default python3).
set -euo pipefail
DIR=$(cd "$(dirname "$0")" && pwd)
PY=${PYTHON:-python3}
OUT=$(kubectl kustomize "$DIR/staging")
bash "$DIR/check-staging.sh"
"$PY" -I "$DIR/check-env-allowlist.py" - "$DIR/staging/env-allowlist.txt" <<<"$OUT"
"$PY" -I "$DIR/check-render.py" - <<<"$OUT"
[ "${1:-}" = --server ] && kubectl apply --dry-run=server -k "$DIR/staging"
echo "dry run: ok"
