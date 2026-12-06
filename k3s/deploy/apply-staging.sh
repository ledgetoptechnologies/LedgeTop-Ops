#!/usr/bin/env bash
# Step 5: apply the staging overlay. First every local check (dry-run-staging.sh); then, only through stream A's
# clock gate (Hub decision dbf5847a), kubectl's server-side dry run and the apply itself. Any failure refuses
# with a non-zero exit, and nothing is applied unless the checks, the gate and the server dry run all pass.
# What reaches the cluster is the render the checks verified and composition.sha256 pins (a snapshot in a
# private temporary directory), never a second render of the source.
#   apply-staging.sh                 the synthetic composition (staging/) only; needs no tunnel
#   apply-staging.sh --cloudflared   also the cloudflared add-on, once Beau's Secret cloudflared-tunnel exists
# Just before the gate it records the state and identity of every object in those snapshots (rollback-record.py) at
# ROLLBACK_RECORD (default ~/.ltops-staging/rollback-<UTC time>-<pid>.json, never overwritten), and after the attempt,
# whatever its outcome, each object's identity then (the attempt's effects): rollback-staging.sh RECORD undoes those.
set -euo pipefail
DIR=$(cd "$(dirname "$0")" && pwd)
case "${1:-}" in
  "") sel=() ;;
  --cloudflared) sel=(--cloudflared) ;;
  *) echo "usage: apply-staging.sh [--cloudflared]" >&2; exit 2 ;;
esac
S=$(mktemp -d); trap 'rm -rf "${S:?}"' EXIT
SNAPSHOT_DIR=$S bash "$DIR/dry-run-staging.sh" "${sel[@]}" || { echo "apply-staging: REFUSED, local checks failed; nothing applied" >&2; exit 1; }
set -- "$S/staging.yaml"; [ ${#sel[@]} = 0 ] || set -- "$@" "$S/cloudflared.yaml"
for f; do o=$(basename "$f" .yaml)
  [ "$(sha256sum < "$f" | cut -d' ' -f1)  $o" = "$(grep "  $o\$" "$DIR/composition.sha256")" ] \
    || { echo "apply-staging: REFUSED, the $o snapshot is not the pinned render; nothing applied" >&2; exit 1; }
done
[ $# = 1 ] || kubectl -n ltops-staging get secret cloudflared-tunnel -o name >/dev/null \
  || { echo "apply-staging: REFUSED, Secret cloudflared-tunnel is missing (Beau creates it); nothing applied" >&2; exit 1; }
REC=${ROLLBACK_RECORD:-$HOME/.ltops-staging/rollback-$(date -u +%Y%m%dT%H%M%SZ)-$$.json}
mkdir -p "$(dirname "$REC")"; pairs=()
for f; do kubectl get -o json --ignore-not-found -f "$f" > "$f.live" \
  || { echo "apply-staging: REFUSED, could not read the pre-apply state; nothing applied" >&2; exit 1; }; pairs+=("$f" "$f.live"); done
"${PYTHON:-python3}" -I "$DIR/rollback-record.py" capture "$REC" "${pairs[@]}" \
  || { echo "apply-staging: REFUSED, could not record the pre-apply state; nothing applied" >&2; exit 1; }
rc=0
# shellcheck disable=SC2016
sh "$DIR/clock/deploy-gate.sh" -- sh -c 'for f; do kubectl apply --dry-run=server -f "$f" || exit; done; for f; do kubectl apply -f "$f" || exit; done' sh "$@" || rc=$?
post=(); for f; do kubectl get -o json --ignore-not-found -f "$f" > "$f.post" && post+=("$f" "$f.post"); done
[ ${#post[@]} = $(( 2 * $# )) ] && "${PYTHON:-python3}" -I "$DIR/rollback-record.py" effects "$REC" "${post[@]}" \
  || echo "apply-staging: WARNING, the attempt's effects were not recorded; rollback-staging.sh $REC will refuse: reconcile by hand" >&2
[ "$rc" = 0 ] || { echo "apply-staging: FAILED, exit $rc (clock gate, a server dry run or an apply). If an apply had started, what it applied stays: check, then rollback-staging.sh $REC" >&2; exit "$rc"; }
echo "apply-staging: applied; rollback record $REC"
