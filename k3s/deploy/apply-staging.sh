#!/usr/bin/env bash
# Step 5: apply the staging overlay. First every local check (dry-run-staging.sh); then, only through stream A's
# clock gate (Hub decision dbf5847a), kubectl's server-side dry run and the apply itself. Any failure refuses
# with a non-zero exit, and nothing is applied unless the checks, the gate and the server dry run all pass.
set -euo pipefail
DIR=$(cd "$(dirname "$0")" && pwd)
bash "$DIR/dry-run-staging.sh" || { echo "apply-staging: REFUSED, local checks failed; nothing applied" >&2; exit 1; }
sh "$DIR/clock/deploy-gate.sh" -- sh -c 'kubectl apply --dry-run=server -k "$1" && kubectl apply -k "$1"' sh "$DIR/staging" \
  || { rc=$?; echo "apply-staging: REFUSED, exit $rc (clock gate, server dry run or kubectl apply failed)" >&2; exit "$rc"; }
