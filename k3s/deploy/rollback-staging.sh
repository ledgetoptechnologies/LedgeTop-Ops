#!/usr/bin/env bash
# Undo exactly what one staging apply attempt did, from the record apply-staging.sh wrote (rollback-record.py):
# what it created is deleted and what it changed is replaced by its recorded state, each only while its live UID and
# generation/resourceVersion are still what the attempt left; what it did not touch is left alone. Any mismatch or
# unknown outcome refuses before any write, with a reconciliation report: no blanket delete, no relative
# `rollout undo`, no delete -k, no label-wide delete. PVCs are never deleted or replaced, only reported (exit 4).
# Then every undone object is re-read and must match the record, and every Deployment the attempt changed must pass
# `rollout status`. Not atomic: a run that stops part way can be run again; the retry re-checks the same targets.
# Nothing here writes data, so no clock gate.
#   k3s/deploy/rollback-staging.sh RECORD      RECORD: the path apply-staging.sh printed (ROLLBACK_RECORD)
set -euo pipefail
DIR=$(cd "$(dirname "$0")" && pwd)
PY=${PYTHON:-python3}
[ $# = 1 ] && [ -f "$1" ] || { echo "usage: rollback-staging.sh RECORD   (the rollback record apply-staging.sh printed)" >&2; exit 2; }
W=$(mktemp -d); trap 'rm -rf "${W:?}"' EXIT
"$PY" -I "$DIR/rollback-record.py" inventory "$1" "$W/inventory.json"
kubectl get -o json --ignore-not-found -f "$W/inventory.json" > "$W/now.json"
"$PY" -I "$DIR/rollback-record.py" plan "$1" "$W/now.json" "$W"
# shortcut: kubectl delete takes no UID precondition, so a delete is fenced only by the read just above; a
# server-side precondition needs a raw DELETE with DeleteOptions, if staging ever has a concurrent writer.
[ ! -f "$W/delete.json" ] || kubectl delete --ignore-not-found=true --wait=true -f "$W/delete.json"
[ ! -f "$W/replace.json" ] || kubectl replace -f "$W/replace.json"
kubectl get -o json --ignore-not-found -f "$W/inventory.json" > "$W/after.json"
"$PY" -I "$DIR/rollback-record.py" verify "$1" "$W/after.json"
while read -r ns name; do
  kubectl -n "$ns" rollout status "deployment/$name" --timeout=300s \
    || { echo "rollback: deployment/$name restored but not healthy; run again to re-check the same targets" >&2; exit 1; }
done < "$W/targets.txt"
[ ! -s "$W/pvc.txt" ] || { echo "rollback: done except these PVCs, left for reconciliation by hand:" >&2; cat "$W/pvc.txt" >&2; exit 4; }
echo "rollback: done"
