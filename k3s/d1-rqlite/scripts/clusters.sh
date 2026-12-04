#!/bin/sh
# Start or stop local 3-node rqlite clusters for the suites: cluster i serves on 127.0.0.1:(5001+100i) (nodes +0, +10, +20).
# PIN=1 loads the rq_pin extension (build it first with ext/build.sh).
# Usage: sh k3s/d1-rqlite/scripts/clusters.sh up|down [N=4] [FIRST=0]
set -eu
here=$(dirname "$0")/..
n=${2:-4}
i=${3:-0}
end=$((i + n))
while [ "$i" -lt "$end" ]; do
  p=$((5001 + i * 100))
  if [ "$1" = up ]; then
    RQ_PORT=$p RQ_PORT_2=$((p + 10)) RQ_PORT_3=$((p + 20)) docker compose -p "d1rq-$i" -f "$here/compose.yaml" ${PIN:+-f "$here/compose.pin.yaml"} up -d --wait >/dev/null 2>&1
    echo "cluster $i: http://127.0.0.1:$p"
  else
    docker compose -p "d1rq-$i" -f "$here/compose.yaml" down -v >/dev/null 2>&1
  fi
  i=$((i + 1))
done
