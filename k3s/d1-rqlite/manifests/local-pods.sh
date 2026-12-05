#!/usr/bin/env bash
# Local stand-in for one cluster of base/rqlite.yaml: the same image (read from it), args, member names,
# uid, read-only root, dropped caps, limits, data mount and readiness script. Docker only, nothing applied.
#   bash k3s/d1-rqlite/manifests/local-pods.sh up|check|restart1|stop1|down   (SVC=rqlite-delivery for the other)
set -euo pipefail
export MSYS_NO_PATHCONV=1
IMG=$(sed -n "s|^ *image: ||p" "$(dirname "$0")/base/rqlite.yaml" | head -1)
NET=rqm-ltops-staging
SVC=${SVC:-rqlite-ops}
DOM=$SVC.ltops-staging.svc.cluster.local
JOIN="$SVC-0.$SVC:4002,$SVC-1.$SVC:4002,$SVC-2.$SVC:4002"
start() {  # start <i>
  local n=$SVC-$1
  docker run -d --name "rqm-$n" --network $NET --hostname "$n" --domainname "$DOM" \
    --network-alias "$n.$SVC" --network-alias "$n.$DOM" \
    --user 1000:1000 --read-only --cap-drop ALL --security-opt no-new-privileges \
    --cpus 0.4 --memory 448m -e KUBERNETES_SERVICE_HOST=10.43.0.1 \
    -v "rqm-data-$n:/rqlite/file" -p "127.0.0.1:$((4301 + $1 * 10)):4001" \
    "$IMG" -bootstrap-expect 3 -join "$JOIN" >/dev/null
}
case $1 in
  up)
    docker network create $NET >/dev/null
    for i in 0 1 2; do  # named volumes start root-owned; fsGroup 1000 does this in Kubernetes
      docker run --rm --user 0 -v "rqm-data-$SVC-$i:/rqlite/file" --entrypoint chown "$IMG" 1000:1000 /rqlite/file
    done
    for i in 0 1 2; do start $i; done ;;
  check)
    for i in 0 1 2; do
      printf '%s ready: ' "$SVC-$i"; docker exec "rqm-$SVC-$i" /usr/local/bin/rq-ready.sh && echo yes || true
    done
    curl -s localhost:4301/nodes | tr -d ' ' ;;
  restart1)
    docker rm -f "rqm-$SVC-1" >/dev/null; start 1 ;;
  stop1)
    docker rm -f "rqm-$SVC-1" >/dev/null ;;
  down)
    for i in 0 1 2; do docker rm -f "rqm-$SVC-$i" >/dev/null 2>&1 || true; docker volume rm "rqm-data-$SVC-$i" >/dev/null 2>&1 || true; done
    docker network rm $NET >/dev/null 2>&1 || true ;;
esac
