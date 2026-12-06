#!/usr/bin/env bash
# Roll back one staging apply: return exactly the objects apply-staging.sh attempted to their state just before it,
# from the record it wrote (rollback-record.py). An object the attempt created is deleted, one it changed is
# replaced by its recorded state (a Deployment by its recorded pod template, so its recorded generated ConfigMap),
# one it never reached is left alone. Then every object is re-read and must match the record, and each restored
# Deployment is waited for. Nothing outside that inventory is touched: the namespace, its quota and policies, the
# Secrets, rqlite (A/E), the renderer (C), files-sync, and the add-on when the attempt did not include it. No relative
# `rollout undo`, no delete -k, no label-wide delete. Not atomic: it stops at the first failure, and running it again
# continues from wherever the cluster is. Nothing here writes data, so no clock gate.
#   k3s/deploy/rollback-staging.sh RECORD      RECORD: the path apply-staging.sh printed (ROLLBACK_RECORD)
set -euo pipefail
DIR=$(cd "$(dirname "$0")" && pwd)
PY=${PYTHON:-python3}
[ $# = 1 ] && [ -f "$1" ] || { echo "usage: rollback-staging.sh RECORD   (the rollback record apply-staging.sh printed)" >&2; exit 2; }
W=$(mktemp -d); trap 'rm -rf "${W:?}"' EXIT
"$PY" -I "$DIR/rollback-record.py" inventory "$1" "$W/inventory.json"
kubectl get -o json --ignore-not-found -f "$W/inventory.json" > "$W/now.json"
"$PY" -I "$DIR/rollback-record.py" plan "$1" "$W/now.json" "$W"
[ ! -f "$W/delete.json" ] || kubectl delete --ignore-not-found=true --wait=true -f "$W/delete.json"
[ ! -f "$W/replace.json" ] || kubectl replace -f "$W/replace.json"
[ ! -f "$W/create.json" ] || kubectl create -f "$W/create.json"
kubectl get -o json --ignore-not-found -f "$W/inventory.json" > "$W/after.json"
"$PY" -I "$DIR/rollback-record.py" verify "$1" "$W/after.json"
while read -r ns name; do kubectl -n "$ns" rollout status "deployment/$name" --timeout=300s; done < "$W/deployments.txt"
echo "rollback: done"
