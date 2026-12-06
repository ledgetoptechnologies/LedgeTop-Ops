#!/usr/bin/env bash
# Roll the staging Workers back. Nothing here writes data, so it does not wait for the clock gate. Pass
# --cloudflared only if apply-staging.sh applied the add-on (--cloudflared): without it, the add-on is never touched.
#   k3s/deploy/rollback-staging.sh --remove [--cloudflared]   first deploy: delete exactly what apply-staging.sh
#                       created (the composition's objects; with --cloudflared, first the add-on's, every generated
#                       cloudflared-config-* included). The namespace, its quota and policies, the Secrets, rqlite
#                       (A/E), the renderer (C) and files-sync are not touched.
#   k3s/deploy/rollback-staging.sh --undo [--cloudflared]     later deploys: return the Deployments to their previous
#                       revision (each old pod template still names its old, kept generated ConfigMaps), then wait
#                       for each; with --cloudflared, the connector too.
set -euo pipefail
DIR=$(cd "$(dirname "$0")" && pwd)
NS=ltops-staging
usage() { echo "usage: rollback-staging.sh --remove [--cloudflared] | --undo [--cloudflared]" >&2; exit 2; }
case "${2:-}" in "") cf=no ;; --cloudflared) cf=yes ;; *) usage ;; esac
[ $# -le 2 ] || usage
case "${1:-}" in
  --remove)
    if [ "$cf" = yes ]; then
      kubectl delete -k "$DIR/cloudflared" --ignore-not-found=true --wait=true
      kubectl -n "$NS" delete configmap -l app.kubernetes.io/name=cloudflared --ignore-not-found=true --wait=true
    fi
    kubectl delete -k "$DIR/staging" --ignore-not-found=true --wait=true ;;
  --undo)
    deps=(ltds-ops-workers ltds-d1-standin); [ "$cf" = no ] || deps+=(cloudflared)
    for d in "${deps[@]}"; do kubectl -n "$NS" rollout undo "deployment/$d"; done
    for d in "${deps[@]}"; do kubectl -n "$NS" rollout status "deployment/$d" --timeout=300s; done ;;
  *) usage ;;
esac
