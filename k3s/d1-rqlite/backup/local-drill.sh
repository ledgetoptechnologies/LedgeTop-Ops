#!/usr/bin/env bash
# Local backup + restore drill, Docker only (test only; nothing leaves this PC):
#   bash k3s/d1-rqlite/backup/local-drill.sh <db> <synthetic.sqlite> [python]
# 1. A source cluster (../manifests/local-pods.sh, SVC=rqlite-<db>) gets the synthetic database via /db/load.
# 2. backup.sh runs as in the CronJob (same image, uid 1000, read-only root) with a Docker volume as the NAS.
# 3. A fresh cluster (SVC=rqlite-drill) gets that backup through restore-drill.py, which checks every member
#    against the backup, and the backup against the synthetic source.
# Prints each step's seconds. Every name it uses has this run's random prefix; it refuses to start if any of
# them exists, and its cleanup removes exactly what this run acquired (recorded by local-pods.sh by ID or verified
# name), nothing found by search. It never pulls: the pinned image must be local.
set -euo pipefail
export MSYS_NO_PATHCONV=1
db=$1 src=$2 py=${3:-C:/Users/fstor/AppData/Local/Programs/Python/Python313/python.exe}
here=$(cd "$(dirname "$0")" && pwd)
pods=$here/../manifests/local-pods.sh
IMG=$(sed -n "s|^ *image: ||p" "$here/../manifests/base/rqlite.yaml" | head -1)
rnd=$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
[[ $rnd =~ ^[0-9a-f]{8}$ ]] || { echo "no random prefix" >&2; exit 1; }
export PFX=rqd$rnd  # this run's own name prefix and label value (local-pods.sh)
NAS=$PFX-nas
work=$(mktemp -d)
export ACQ=$work/acquired  # local-pods.sh appends "<kind> <id>" for each container, volume and network it acquires
cleanup() {  # exactly what this run recorded: containers and the network by ID; volumes by name, only while they
  local x    # still carry this run's label. Installed before any refusal, so every path cleans up.
  for x in $(awk '$1 == "container" { print $2 }' "$ACQ" 2>/dev/null | sort -u); do
    docker rm -f "$x" >/dev/null 2>&1 || echo "cleanup: container $x not removed" >&2
  done
  for x in $(awk '$1 == "volume" { print $2 }' "$ACQ" 2>/dev/null | sort -u); do
    [ "$(docker volume inspect -f '{{index .Labels "ltops.run"}}' "$x" 2>/dev/null)" = "$PFX" ] &&
      docker volume rm "$x" >/dev/null 2>&1 || echo "cleanup: volume $x kept" >&2
  done
  for x in $(awk '$1 == "network" { print $2 }' "$ACQ" 2>/dev/null | sort -u); do
    docker network rm "$x" >/dev/null 2>&1 || echo "cleanup: network $x not removed" >&2
  done
  rm -rf "$work"
}
trap cleanup EXIT  # before the first write, so even a failed ledger leaves no scratch directory
: > "$ACQ"
now() { date +%s%3N; }
step() { local ms=$(($(now) - $2)); printf '%-28s %4d.%01d s\n' "$1" $((ms / 1000)) $((ms % 1000 / 100)); }
ready() {  # ready <svc>: every member passes A's rq-ready.sh (the startup/readiness probe), within READY_S (180 s)
  local b=${READY_S:-180} end i t
  end=$((SECONDS + b))
  for i in 0 1 2; do
    while :; do
      # An attempt runs only with more than 1 s left; it gets at most 10 s and 1 s less than what is left, so
      # with timeout's 1 s kill grace it ends within the budget. The killed CLI does not prove the in-container
      # probe stopped; A's rq-ready.sh bounds itself (its wget timeouts, about 7 s at most).
      t=$((end - SECONDS)); [ $t -gt 1 ] || { echo "$1-$i not ready within $b s" >&2; return 1; }
      if timeout -k 1 $((t - 1 < 10 ? t - 1 : 10)) docker exec "$PFX-$1-$i" /usr/local/bin/rq-ready.sh >/dev/null 2>&1; then
        [ $SECONDS -lt $end ] || { echo "$1-$i ready only after $b s" >&2; return 1; }
        break
      fi
      [ $((end - SECONDS)) -gt 2 ] || { echo "$1-$i not ready within $b s" >&2; return 1; }  # no sleep past it
      sleep 1
    done
  done
}
# Everything this run creates: local-pods.sh's names for both clusters and the NAS volume, all under this run's
# random prefix. Refuse if any exists anyway, so cleanup removes exactly what this run created.
docker image inspect "$IMG" >/dev/null 2>&1 || { echo "image $IMG is not local; this drill never pulls" >&2; exit 1; }
for s in "rqlite-$db" rqlite-drill; do
  for i in 0 1 2; do
    ! docker container inspect "$PFX-$s-$i" >/dev/null 2>&1 || { echo "container $PFX-$s-$i exists" >&2; exit 1; }
    ! docker volume inspect "$PFX-data-$s-$i" >/dev/null 2>&1 || { echo "volume $PFX-data-$s-$i exists" >&2; exit 1; }
  done
  ! docker volume inspect "$PFX-auth-$s" >/dev/null 2>&1 || { echo "volume $PFX-auth-$s exists" >&2; exit 1; }
done
! docker volume inspect $NAS >/dev/null 2>&1 || { echo "volume $NAS exists" >&2; exit 1; }
! docker network inspect "$PFX-ltops-staging" >/dev/null 2>&1 || { echo "network $PFX-ltops-staging exists" >&2; exit 1; }
# One network for the whole run, by ID: both clusters and the backup runner attach to it, never by name.
NETID=$(docker network create --label "ltops.run=$PFX" "$PFX-ltops-staging")
echo "network $NETID" >> "$ACQ" || { docker network rm "$NETID" >/dev/null; echo "cannot record network $NETID" >&2; exit 1; }
export NETID

t=$(now); SVC=rqlite-$db PORT=4501 bash "$pods" up; ready "rqlite-$db"; step "source cluster up" "$t"
t=$(now)
curl -sf --noproxy '*' --max-time 120 -u "restore:$(SVC=rqlite-$db bash "$pods" secret restore-password)" -H 'Content-Type: application/octet-stream' \
  --data-binary "@$src" localhost:4501/db/load >/dev/null
step "source loaded" "$t"

t=$(now)
# Removed on a failed record only if a successful exact-name lookup showed it absent and this run created it.
names=$(docker volume ls -q --filter "name=$NAS") || { echo "cannot look up volume $NAS" >&2; exit 1; }
rc=0; grep -qxF -- "$NAS" <<<"$names" || rc=$?
if [ $rc != 1 ]; then echo "volume $NAS exists or cannot be matched (grep $rc): refusing, left as it is" >&2; exit 1; fi
docker volume create --label "ltops.run=$PFX" $NAS >/dev/null
[ "$(docker volume inspect -f '{{index .Labels "ltops.run"}}' $NAS)" = "$PFX" ] || { echo "volume $NAS is not this run's" >&2; exit 1; }
echo "volume $NAS" >> "$ACQ" || { docker volume rm $NAS >/dev/null; echo "cannot record volume $NAS" >&2; exit 1; }
docker run --rm --pull never --user 0 -v $NAS:/nas --entrypoint chown "$IMG" 1000:1000 /nas
docker run --rm --pull never --network "$NETID" --user 1000:1000 --read-only --cap-drop ALL --security-opt no-new-privileges \
  --cpus 0.2 --memory 128m -v $NAS:/nas -v "$(cygpath -w "$here/base/backup.sh"):/scripts/backup.sh:ro" \
  -e DB="$db" -e DEST=/nas -e RQ_USER=backup -e "RQ_PASSWORD=$(SVC=rqlite-$db bash "$pods" secret backup-password)" \
  -e MEMBERS="http://rqlite-$db-0.rqlite-$db:4001 http://rqlite-$db-1.rqlite-$db:4001 http://rqlite-$db-2.rqlite-$db:4001" \
  --entrypoint sh "$IMG" /scripts/backup.sh
step "backup (CronJob stand-in)" "$t"
docker run --rm --pull never -v $NAS:/nas --entrypoint tar "$IMG" -C /nas -cf - "$db" metrics | tar -xf - -C "$work"
cat "$work/metrics/$db-rqlite.prom" "$work/metrics/$db-rqlite-attempt.prom" | grep -v "^#"
bk=$(ls "$work/$db"/*/*.sqlite.gz)

# The startup probe on an empty cluster (A's 275b3b938 fix) must pass with zero writes.
t=$(now); SVC=rqlite-drill PORT=4401 bash "$pods" up; ready rqlite-drill; step "fresh cluster up (rq-ready)" "$t"
t=$(now)
RQLITE_USER=restore RQLITE_PASSWORD="$(SVC=rqlite-drill bash "$pods" secret restore-password)" \
  "$py" -I "$(cygpath -w "$here/restore-drill.py")" "$(cygpath -w "$bk")" localhost:4401,localhost:4411,localhost:4421 --source "$(cygpath -w "$src")"
step "restore + verify" "$t"
