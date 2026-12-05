#!/usr/bin/env bash
# Step 5: apply the staging overlay only through stream A's clock gate (Hub decision dbf5847a). The gate reads every
# node's ltops_clock.prom and runs the apply only if each node is synchronised, fresh and within 5 ms of its chrony
# source. Any failure or unknown refuses the deploy: nothing is applied and this exits non-zero.
#   k3s/deploy/apply-staging.sh            (CLOCK_GATE_NODES / CLOCK_GATE_READ as in clock/deploy-gate.sh)
set -euo pipefail
DIR=$(cd "$(dirname "$0")" && pwd)
sh "$DIR/clock/deploy-gate.sh" -- kubectl apply -k "$DIR/staging" || { rc=$?; echo "apply-staging: REFUSED, exit $rc (clock gate failed, or kubectl apply failed)" >&2; exit "$rc"; }
