#!/usr/bin/env bash
# Roll the staging Workers back. Nothing here writes data, so it does not wait for the clock gate.
#   k3s/deploy/rollback-staging.sh --remove   first deploy: delete exactly what apply-staging.sh created (the
#                                             overlay's objects). The namespace, its quota and policies, the
#                                             Secrets, rqlite (A) and the renderer (C) are not touched. The
#                                             cloudflared add-on goes first, if it was applied.
#   k3s/deploy/rollback-staging.sh --undo     later deploys: return both Deployments to their previous revision
#                                             (the old pod template still names its old, kept ConfigMaps).
set -euo pipefail
DIR=$(cd "$(dirname "$0")" && pwd)
NS=ltops-staging
case "${1:-}" in
  --remove) for k in cloudflared staging; do kubectl delete -k "$DIR/$k" --ignore-not-found=true --wait=true; done ;;
  --undo)
    for d in ltds-ops-workers ltds-d1-standin; do kubectl -n "$NS" rollout undo "deployment/$d"; done
    for d in ltds-ops-workers ltds-d1-standin; do kubectl -n "$NS" rollout status "deployment/$d" --timeout=300s; done ;;
  *) echo "usage: rollback-staging.sh --remove | --undo" >&2; exit 2 ;;
esac
