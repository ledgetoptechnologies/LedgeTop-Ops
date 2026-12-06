#!/usr/bin/env bash
# Step 5: apply the staging overlay. First every local check (dry-run-staging.sh); then, only through stream A's
# clock gate (Hub decision dbf5847a), kubectl's server-side dry run and the apply itself. Any failure refuses
# with a non-zero exit, and nothing is applied unless the checks, the gate and the server dry run all pass.
#   apply-staging.sh                 the synthetic composition (staging/) only; needs no tunnel
#   apply-staging.sh --cloudflared   also the cloudflared add-on, once Beau's Secret cloudflared-tunnel exists
set -euo pipefail
DIR=$(cd "$(dirname "$0")" && pwd)
case "${1:-}" in
  "") set -- "$DIR/staging" ;;
  --cloudflared) set -- "$DIR/staging" "$DIR/cloudflared" ;;
  *) echo "usage: apply-staging.sh [--cloudflared]" >&2; exit 2 ;;
esac
bash "$DIR/dry-run-staging.sh" || { echo "apply-staging: REFUSED, local checks failed; nothing applied" >&2; exit 1; }
[ $# = 1 ] || kubectl -n ltops-staging get secret cloudflared-tunnel -o name >/dev/null \
  || { echo "apply-staging: REFUSED, Secret cloudflared-tunnel is missing (Beau creates it); nothing applied" >&2; exit 1; }
# shellcheck disable=SC2016
sh "$DIR/clock/deploy-gate.sh" -- sh -c 'for k; do kubectl apply --dry-run=server -k "$k" || exit; done; for k; do kubectl apply -k "$k" || exit; done' sh "$@" \
  || { rc=$?; echo "apply-staging: REFUSED, exit $rc (clock gate, server dry run or kubectl apply failed)" >&2; exit "$rc"; }
