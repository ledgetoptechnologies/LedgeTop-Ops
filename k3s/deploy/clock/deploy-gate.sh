#!/bin/sh
# Vendored from stream A: PR #902 @ 3a177a2c3, k3s/d1-rqlite/staging/clock/deploy-gate.sh. Do not edit here; replace with A's copy once it merges.
# Deploy gate for the clock bound (Hub decision dbf5847a): wraps the real deploy command and runs it only if every
# staging node passes check-clock.sh. Usage, as the deploy entrypoint:
#   sh deploy-gate.sh -- kubectl apply -k k3s/deploy/staging      (or whatever the deploy command is)
# For each node in CLOCK_GATE_NODES (default prod1-3), it reads the node's metrics file with CLOCK_GATE_READ (default:
# ssh <node> cat <file>). If the read fails, comes back empty, or check-clock.sh fails for any node, the deploy does
# not run and the gate exits 1. Unknown never passes.
set -u
here=$(cd "$(dirname "$0")" && pwd)
[ "${1:-}" = "--" ] && shift
[ $# -gt 0 ] || { echo "deploy-gate: no deploy command given" >&2; exit 2; }
nodes=${CLOCK_GATE_NODES:-prod1 prod2 prod3}
file=/var/lib/node_exporter/textfile_collector/ltops_clock.prom
read_cmd=${CLOCK_GATE_READ:-ssh -o BatchMode=yes -o ConnectTimeout=10}
failed=0
for n in $nodes; do
  if ! out=$($read_cmd "$n" cat "$file"); then echo "clock $n FAIL unreadable"; failed=1; continue; fi
  [ -n "$out" ] || { echo "clock $n FAIL empty"; failed=1; continue; }
  printf '%s\n' "$out" | sh "$here/check-clock.sh" "$n" || failed=1
done
[ "$failed" = 0 ] || { echo "deploy-gate: clock check failed; deploy NOT run" >&2; exit 1; }
echo "deploy-gate: clock ok on all nodes; running: $*"
exec "$@"
