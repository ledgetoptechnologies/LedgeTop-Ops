#!/usr/bin/env bash
# Step 5: apply the staging overlay. First every local check (dry-run-staging.sh); then, only through stream A's
# clock gate (Hub decision dbf5847a), kubectl's server-side dry run and the apply itself. Any failure refuses
# with a non-zero exit, and nothing is applied unless the checks, the gate and the server dry run all pass.
# What reaches the cluster is the render the checks verified and composition.sha256 pins (a snapshot in a
# private temporary directory), never a second render of the source.
#   apply-staging.sh                 the synthetic composition (staging/) only; needs no tunnel
#   apply-staging.sh --cloudflared   also the cloudflared add-on, once Beau's Secret cloudflared-tunnel exists
# Every attempt leaves a receipt (apply-receipt.py) at APPLY_RECEIPT (default ~/.ltops-staging/apply-<UTC time>-<pid>.json,
# never overwritten): each object's identity before the gate, then the attempt's effects, taken only from the
# acknowledged `kubectl apply -o json` responses. There is no automatic rollback. On any failure, or any effect it
# cannot account for (UNKNOWN: writes may be live), it prints a reconciliation report and exits non-zero, keeping an
# earlier failure's exit code (else 3); recovery is manual (ACCEPTANCE.md section 7). After a clean apply it records
# the overlay as the last good one (last-good beside the receipts), which the next failure's report names.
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
REC=${APPLY_RECEIPT:-$HOME/.ltops-staging/apply-$(date -u +%Y%m%dT%H%M%SZ)-$$.json}
STATE=$(dirname "$REC"); mkdir -p "$STATE"; pairs=()
for f; do kubectl get -o json --ignore-not-found -f "$f" > "$f.live" \
  || { echo "apply-staging: REFUSED, could not read the pre-apply state; nothing applied" >&2; exit 1; }; pairs+=("$f" "$f.live"); done
"${PYTHON:-python3}" -I "$DIR/apply-receipt.py" capture "$REC" "${pairs[@]}" \
  || { echo "apply-staging: REFUSED, could not write the receipt; nothing applied" >&2; exit 1; }
rc=0
# A snapshot is marked started only once the gate and every server dry run have passed, just before its apply.
# shellcheck disable=SC2016
sh "$DIR/clock/deploy-gate.sh" -- sh -c 'for f; do kubectl apply --dry-run=server -f "$f" || exit; done
  for f; do : > "$f.started"; kubectl apply -o json -f "$f" > "$f.applied" || exit; done' sh "$@" || rc=$?
erc=0; "${PYTHON:-python3}" -I "$DIR/apply-receipt.py" effects "$REC" "$@" || erc=$?
if [ "$rc" != 0 ] || [ "$erc" != 0 ]; then
  "${PYTHON:-python3}" -I "$DIR/apply-receipt.py" report "$REC" "$STATE/last-good" || true
  [ "$rc" != 0 ] || rc=3
  echo "apply-staging: FAILED, exit $rc ($([ "$erc" = 0 ] || echo 'effects unresolved, writes may be live; ')clock gate, a server dry run or an apply). Nothing is rolled back: reconcile by hand from the report (ACCEPTANCE.md section 7)" >&2
  exit "$rc"
fi
{ echo "commit $(git -C "$DIR" rev-parse HEAD 2>/dev/null || echo unknown)  selection: ${sel[*]:-composition only}"
  for f; do echo "$(sha256sum < "$f" | cut -d' ' -f1)  $(basename "$f" .yaml)"; done; echo "receipt $REC"; } > "$STATE/last-good.tmp"
mv "$STATE/last-good.tmp" "$STATE/last-good"
echo "apply-staging: applied; receipt $REC"
