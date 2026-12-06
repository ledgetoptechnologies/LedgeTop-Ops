#!/usr/bin/env bash
# Local stand-in for one cluster of base/rqlite.yaml: the same image (read from it), args, member names,
# uid, read-only root, dropped caps, limits, GOMEMLIMIT, data mount, auth file and probes. Docker only.
#   bash k3s/d1-rqlite/manifests/local-pods.sh up|check|secret <key>|restart1|stop1|down
#   restart1 needs NETID=<the ID `up` printed>, verified before member 1 is removed.
#   SVC=rqlite-delivery for the other cluster; PORT=<base> (default 4301) maps members to PORT, +10, +20.
# `up` writes a throwaway synthetic auth file (random passwords) into a Docker volume; nothing leaves Docker.
# `check` runs the readiness and liveness probes in every member and prints the voters as `operator`.
# PFX (default rqm) prefixes every container, volume and network name and labels each one it creates
# ltops.run=$PFX. A volume that exists without that label is refused, never used. The network is used only by
# ID: NETID=<id> (a network labelled for this PFX, verified), or one created now (its ID is printed: pass it as
# NETID to the second cluster). It is never looked up by name. With ACQ=<file>, each acquired resource is
# recorded there ("<kind> <id or name>") before it is used or started; a volume this run did not create (reused,
# same label) is recorded as "kept-volume", which cleanup leaves alone. If a record cannot be written, the script
# stops and removes the resource only if this run positively created it: a volume only when a successful lookup
# showed it absent before a successful create. Anything else is left as it is and reported.
# Every docker run uses --pull never: the pinned image must already be local.
set -euo pipefail
export MSYS_NO_PATHCONV=1
IMG=$(sed -n "s|^ *image: ||p" "$(dirname "$0")/base/rqlite.yaml" | head -1)
PFX=${PFX:-rqm}
[[ $PFX =~ ^[a-z][a-z0-9]{1,15}$ ]] || { echo "bad PFX '$PFX'" >&2; exit 1; }
LBL=ltops.run=$PFX
acq() {  # acq <kind> <id> new|kept: record what this PFX acquired; no recording, no use
  local rec="$1 $2"
  if [ "${3:-}" != new ]; then rec="kept-$1 $2"; fi  # anything not positively new is never removed by cleanup
  if [ -z "${ACQ:-}" ]; then return 0; fi
  if echo "$rec" 2>/dev/null >> "$ACQ"; then return 0; fi
  if [ "${3:-}" != new ]; then
    echo "cannot record $1 $2 in $ACQ: this run did not create it, so it is left as it is" >&2; exit 1
  fi
  echo "cannot record $1 $2 in $ACQ: removing it (created by this run)" >&2
  case $1 in
    network) docker network rm "$2" ;;
    volume) docker volume rm "$2" ;;
    container) docker rm -f "$2" ;;
  esac >/dev/null 2>&1 || echo "could not remove $1 $2" >&2
  exit 1
}
own_volume() {  # create, or reuse only if this PFX created it (docker volume create reuses any existing name)
  local names rc=0 state  # create succeeds for an existing name too, so existence is looked up first
  names=$(docker volume ls -q --filter "name=$1") ||  # a failed lookup is not absence: stop, touch nothing
    { echo "cannot look up volume $1: refusing to go on" >&2; exit 1; }
  grep -qxF -- "$1" <<<"$names" || rc=$?  # the filter matches substrings; only the exact name counts
  case $rc in
    0) state=kept ;;  # existed before this run: used only if labelled for this PFX, never removed
    1) state=new ;;   # positively absent
    *) echo "cannot match volume $1 in the lookup (grep $rc): refusing to go on" >&2; exit 1 ;;
  esac
  docker volume create --label "$LBL" "$1" >/dev/null  # a failed create stops the script (set -e)
  [ "$(docker volume inspect -f '{{index .Labels "ltops.run"}}' "$1")" = "$PFX" ] ||
    { echo "volume $1 is not $PFX's, or its label cannot be read: refusing it, left as it is" >&2; exit 1; }
  acq volume "$1" "$state"
}
own_network() {  # sets NETID: the caller's, verified, or one created now by this PFX; never resolved by name
  local id lbl new=
  if [ -z "${NETID:-}" ]; then
    NETID=$(docker network create --label "$LBL" "$NET") ||
      { echo "network $NET exists and is not $PFX's to reuse here: refusing it (pass NETID=<its id> if it is)" >&2; exit 1; }
    acq network "$NETID" new; new=1  # a successful create returns a new network's ID
  fi
  read -r id lbl <<<"$(docker network inspect -f '{{.Id}} {{index .Labels "ltops.run"}}' "$NETID")"
  [ "$id" = "$NETID" ] && [ "$lbl" = "$PFX" ] || { echo "network $NETID is not $PFX's: refusing it" >&2; exit 1; }
  [ -z "$new" ] || echo "NETID=$NETID" >&2
}
NET=$PFX-ltops-staging
SVC=${SVC:-rqlite-ops}
DOM=$SVC.ltops-staging.svc.cluster.local
JOIN="$SVC-0.$SVC:4002,$SVC-1.$SVC:4002,$SVC-2.$SVC:4002"
AUTH=$PFX-auth-$SVC
PORT=${PORT:-4301}
secret() { docker run --rm --pull never -v "$AUTH:/a" --entrypoint cat "$IMG" "/a/$1"; }
start() {  # start <i>: created, recorded, then started
  local n=$SVC-$1 id
  own_network
  id=$(docker create --pull never --label "$LBL" --name "$PFX-$n" --network "$NETID" --hostname "$n" --domainname "$DOM" \
    --network-alias "$n.$SVC" --network-alias "$n.$DOM" \
    --user 1000:1000 --read-only --cap-drop ALL --security-opt no-new-privileges \
    --cpus 0.4 --memory 448m -e KUBERNETES_SERVICE_HOST=10.43.0.1 -e GOMEMLIMIT=320MiB \
    -e RQ_PROBE_USER=probe -e "RQ_PROBE_PASSWORD=$(secret probe-password)" \
    -v "$PFX-data-$n:/rqlite/file" -v "$AUTH:/etc/rqlite:ro" -p "127.0.0.1:$((PORT + $1 * 10)):4001" \
    "$IMG" -bootstrap-expect=3 "-join=$JOIN" -join-as=peer -auth=/etc/rqlite/auth.json)
  acq container "$id" new  # a successful create returns a new container's ID
  docker start "$id" >/dev/null
}
case $1 in
  up)
    own_network  # shared by both clusters, by ID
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
  restart1)  # the network is verified by the ID `up` printed before the member is removed
    [ -n "${NETID:-}" ] || { echo "restart1 needs NETID=<the ID up printed>" >&2; exit 1; }
    own_network
    docker rm -f "$PFX-$SVC-1" >/dev/null; start 1 ;;
  stop1)
    docker rm -f "$PFX-$SVC-1" >/dev/null ;;
  down)
    for i in 0 1 2; do docker rm -f "$PFX-$SVC-$i" >/dev/null 2>&1 || true; docker volume rm "$PFX-data-$SVC-$i" >/dev/null 2>&1 || true; done
    docker volume rm "$AUTH" >/dev/null 2>&1 || true
    docker network rm $NET >/dev/null 2>&1 || true ;;
esac
