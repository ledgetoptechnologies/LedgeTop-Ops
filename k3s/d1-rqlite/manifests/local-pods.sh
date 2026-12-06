#!/usr/bin/env bash
# Local stand-in for one cluster of base/rqlite.yaml: the same image (read from it), args, member names,
# uid, read-only root, dropped caps, limits, GOMEMLIMIT, data mount, auth file and probes. Docker only.
#   bash k3s/d1-rqlite/manifests/local-pods.sh up|check|secret <key>|restart1|stop1|down
#   SVC=rqlite-delivery for the other cluster; PORT=<base> (default 4301) maps members to PORT, +10, +20.
# `up` writes a throwaway synthetic auth file (random passwords) into a Docker volume; nothing leaves Docker.
# `check` runs the readiness and liveness probes in every member and prints the voters as `operator`.
# PFX (default rqm) prefixes every container, volume and network name and labels each one it creates
# ltops.run=$PFX. A volume or network that exists without that label is refused, never used; containers attach
# to the verified network's ID. With ACQ=<file>, each acquired resource is recorded there ("<kind> <id or name>"),
# so a caller removes exactly those and nothing found by search.
# Every docker run uses --pull never: the pinned image must already be local.
set -euo pipefail
export MSYS_NO_PATHCONV=1
IMG=$(sed -n "s|^ *image: ||p" "$(dirname "$0")/base/rqlite.yaml" | head -1)
PFX=${PFX:-rqm}
[[ $PFX =~ ^[a-z][a-z0-9]{1,15}$ ]] || { echo "bad PFX '$PFX'" >&2; exit 1; }
LBL=ltops.run=$PFX
acq() { [ -z "${ACQ:-}" ] || echo "$1 $2" >> "$ACQ"; }  # acq <kind> <id>: record what this PFX acquired
own_volume() {  # create, or reuse only if this PFX created it (docker volume create reuses any existing name)
  docker volume create --label "$LBL" "$1" >/dev/null
  [ "$(docker volume inspect -f '{{index .Labels "ltops.run"}}' "$1")" = "$PFX" ] ||
    { echo "volume $1 exists and is not $PFX's: refusing it" >&2; exit 1; }
  acq volume "$1"
}
own_network() {  # prints the ID of $NET, created now or earlier by this PFX (both clusters share it); else refuses
  docker network create --label "$LBL" "$NET" >/dev/null 2>&1 || true  # fails if the name exists: checked below
  local id lbl
  read -r id lbl <<<"$(docker network inspect -f '{{.Id}} {{index .Labels "ltops.run"}}' "$NET")"
  [ -n "$id" ] && [ "$lbl" = "$PFX" ] || { echo "network $NET exists and is not $PFX's: refusing it" >&2; exit 1; }
  acq network "$id"
  echo "$id"
}
NET=$PFX-ltops-staging
SVC=${SVC:-rqlite-ops}
DOM=$SVC.ltops-staging.svc.cluster.local
JOIN="$SVC-0.$SVC:4002,$SVC-1.$SVC:4002,$SVC-2.$SVC:4002"
AUTH=$PFX-auth-$SVC
PORT=${PORT:-4301}
secret() { docker run --rm --pull never -v "$AUTH:/a" --entrypoint cat "$IMG" "/a/$1"; }
start() {  # start <i>
  local n=$SVC-$1 net id
  net=$(own_network)
  id=$(docker run -d --pull never --label "$LBL" --name "$PFX-$n" --network "$net" --hostname "$n" --domainname "$DOM" \
    --network-alias "$n.$SVC" --network-alias "$n.$DOM" \
    --user 1000:1000 --read-only --cap-drop ALL --security-opt no-new-privileges \
    --cpus 0.4 --memory 448m -e KUBERNETES_SERVICE_HOST=10.43.0.1 -e GOMEMLIMIT=320MiB \
    -e RQ_PROBE_USER=probe -e "RQ_PROBE_PASSWORD=$(secret probe-password)" \
    -v "$PFX-data-$n:/rqlite/file" -v "$AUTH:/etc/rqlite:ro" -p "127.0.0.1:$((PORT + $1 * 10)):4001" \
    "$IMG" -bootstrap-expect=3 "-join=$JOIN" -join-as=peer -auth=/etc/rqlite/auth.json)
  acq container "$id"
}
case $1 in
  up)
    own_network >/dev/null  # shared by both clusters
    own_volume "$AUTH"; for i in 0 1 2; do own_volume "$PFX-data-$SVC-$i"; done
    pw() { head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
    app=$(pw) peer=$(pw) probe=$(pw) op=$(pw) bk=$(pw) rs=$(pw) fs=$(pw)
    printf '%s' "[{\"username\":\"app\",\"password\":\"$app\",\"perms\":[\"query\",\"execute\"]},
{\"username\":\"peer\",\"password\":\"$peer\",\"perms\":[\"join\",\"status\",\"nodes\",\"ready\"]},
{\"username\":\"probe\",\"password\":\"$probe\",\"perms\":[\"query\",\"status\",\"ready\"]},
{\"username\":\"operator\",\"password\":\"$op\",\"perms\":[\"query\",\"execute\",\"nodes\",\"status\",\"ready\",\"remove\"]},
{\"username\":\"backup\",\"password\":\"$bk\",\"perms\":[\"backup\",\"ready\"]},
{\"username\":\"restore\",\"password\":\"$rs\",\"perms\":[\"load\",\"backup\",\"query\",\"nodes\",\"status\",\"ready\"]},
{\"username\":\"files-sync\",\"password\":\"$fs\",\"perms\":[\"query\"]},
{\"username\":\"*\",\"perms\":[\"ready\"]}]" |
      docker run --rm -i --pull never --user 0 -v "$AUTH:/a" --entrypoint sh "$IMG" -c \
        "cat > /a/auth.json; printf %s $probe > /a/probe-password; printf %s $op > /a/operator-password; printf %s $app > /a/app-password; printf %s $bk > /a/backup-password; printf %s $rs > /a/restore-password; printf %s $fs > /a/files-sync-password; chown -R 0:1000 /a; chmod 0440 /a/*"
    for i in 0 1 2; do  # named volumes start root-owned; fsGroup 1000 does this in Kubernetes
      docker run --rm --pull never --user 0 -v "$PFX-data-$SVC-$i:/rqlite/file" --entrypoint chown "$IMG" 1000:1000 /rqlite/file
    done
    for i in 0 1 2; do start $i; done ;;
  check)
    for i in 0 1 2; do
      printf '%s ready: ' "$SVC-$i"; docker exec "$PFX-$SVC-$i" /usr/local/bin/rq-ready.sh && echo yes || true
      printf '%s live: ' "$SVC-$i"; docker exec "$PFX-$SVC-$i" wget -q -T 3 -O /dev/null "http://127.0.0.1:4001/readyz?noleader" && echo yes || echo no
    done
    curl -s --noproxy '*' -u "operator:$(secret operator-password)" "localhost:$PORT/nodes" | tr -d ' '; echo ;;
  secret)
    secret "$2" ;;
  restart1)
    docker rm -f "$PFX-$SVC-1" >/dev/null; start 1 ;;
  stop1)
    docker rm -f "$PFX-$SVC-1" >/dev/null ;;
  down)
    for i in 0 1 2; do docker rm -f "$PFX-$SVC-$i" >/dev/null 2>&1 || true; docker volume rm "$PFX-data-$SVC-$i" >/dev/null 2>&1 || true; done
    docker volume rm "$AUTH" >/dev/null 2>&1 || true
    docker network rm $NET >/dev/null 2>&1 || true ;;
esac
