#!/usr/bin/env bash
# Local backup + restore drill, Docker only (test only; nothing leaves this PC):
#   bash k3s/d1-rqlite/backup/local-drill.sh <db> <synthetic.sqlite> [python]
# 1. A source cluster (../manifests/local-pods.sh, SVC=rqlite-<db>) gets the synthetic database via /db/load.
# 2. backup.sh runs as in the CronJob (same image, uid 1000, read-only root) with a Docker volume as the NAS.
# 3. A fresh cluster (SVC=rqlite-drill) gets that backup through restore-drill.py, which checks every member
#    against the backup, and the backup against the synthetic source.
# Prints each step's seconds. Leaves nothing behind (both clusters and the NAS volume are removed).
set -euo pipefail
export MSYS_NO_PATHCONV=1
db=$1 src=$2 py=${3:-C:/Users/fstor/AppData/Local/Programs/Python/Python313/python.exe}
here=$(cd "$(dirname "$0")" && pwd)
pods=$here/../manifests/local-pods.sh
IMG=$(sed -n "s|^ *image: ||p" "$here/../manifests/base/rqlite.yaml" | head -1)
NAS=rqm-nas-drill
work=$(mktemp -d)
now() { date +%s%3N; }
step() { local ms=$(($(now) - $2)); printf '%-28s %4d.%01d s\n' "$1" $((ms / 1000)) $((ms % 1000 / 100)); }
ready() {  # ready <base port>: all three members see a leader (the empty restore cluster also runs rq-ready.sh)
  for _ in $(seq 120); do
    n=0; for i in 0 10 20; do curl -sf "localhost:$(($1 + i))/readyz" >/dev/null && n=$((n + 1)); done
    [ $n = 3 ] && return 0; sleep 1
  done
  echo "cluster on $1 not ready" >&2; return 1
}
cleanup() {
  SVC=rqlite-drill bash "$pods" down; SVC=rqlite-$db PORT=4501 bash "$pods" down
  docker volume rm $NAS >/dev/null 2>&1 || true; rm -rf "$work"
}
trap cleanup EXIT

t=$(now); SVC=rqlite-$db PORT=4501 bash "$pods" up; ready 4501; step "source cluster up" "$t"
t=$(now)
curl -sf -u "restore:$(SVC=rqlite-$db bash "$pods" secret restore-password)" -H 'Content-Type: application/octet-stream' \
  --data-binary "@$src" localhost:4501/db/load >/dev/null
step "source loaded" "$t"

t=$(now)
docker run --rm --user 0 -v $NAS:/nas --entrypoint chown "$IMG" 1000:1000 /nas
docker run --rm --network rqm-ltops-staging --user 1000:1000 --read-only --cap-drop ALL --security-opt no-new-privileges \
  --cpus 0.2 --memory 128m -v $NAS:/nas -v "$(cygpath -w "$here/base/backup.sh"):/scripts/backup.sh:ro" \
  -e DB="$db" -e DEST=/nas -e RQ_USER=backup -e "RQ_PASSWORD=$(SVC=rqlite-$db bash "$pods" secret backup-password)" \
  -e MEMBERS="http://rqlite-$db-0.rqlite-$db:4001 http://rqlite-$db-1.rqlite-$db:4001 http://rqlite-$db-2.rqlite-$db:4001" \
  --entrypoint sh "$IMG" /scripts/backup.sh
step "backup (CronJob stand-in)" "$t"
docker run --rm -v $NAS:/nas --entrypoint tar "$IMG" -C /nas -cf - "$db" metrics | tar -xf - -C "$work"
cat "$work/metrics/$db-rqlite.prom" "$work/metrics/$db-rqlite-attempt.prom" | grep -v "^#"
bk=$(ls "$work/$db"/*.sqlite.gz)

t=$(now); SVC=rqlite-drill PORT=4401 bash "$pods" up; ready 4401
for i in 0 1 2; do  # the startup probe on an empty cluster (A's 275b3b938 fix): must pass with zero writes
  for _ in $(seq 120); do docker exec rqm-rqlite-drill-$i /usr/local/bin/rq-ready.sh >/dev/null 2>&1 && break; sleep 1; done
  docker exec rqm-rqlite-drill-$i /usr/local/bin/rq-ready.sh >/dev/null || { echo "rqlite-drill-$i: rq-ready fails while empty" >&2; exit 1; }
done
step "fresh cluster up (rq-ready)" "$t"
t=$(now)
RQLITE_USER=restore RQLITE_PASSWORD="$(SVC=rqlite-drill bash "$pods" secret restore-password)" \
  "$py" -I "$(cygpath -w "$here/restore-drill.py")" "$(cygpath -w "$bk")" localhost:4401,localhost:4411,localhost:4421 --source "$(cygpath -w "$src")"
step "restore + verify" "$t"
