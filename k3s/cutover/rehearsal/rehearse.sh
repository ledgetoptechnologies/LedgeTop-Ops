#!/usr/bin/env bash
# Full cutover + rollback rehearsal on this PC: D1 -> 3-node rqlite -> (simulated K3s
# write) -> fresh D1. Every step prints one JSON line; the log keeps them with times.
#
#   rehearse.sh <workdir> <run-id> <remote|local> <d1-config> <ops-db> <delivery-db>
#
# remote = read-only export of real staging D1 (never production; cutover.py refuses).
# The rollback target is always a fresh LOCAL D1 (Miniflare) named rollback-*-<run-id>.
set -euo pipefail
WORK=${1:?workdir}; RUN=${2:?run-id}; MODE=${3:?remote|local}; CFG=${4:?d1 config}
OPS_DB=${5:?ops db}; DEL_DB=${6:?delivery db}
RID=$(printf %s "$RUN" | tr "A-Z" "a-z")  # wrangler names: lowercase only
HERE=$(cd "$(dirname "$0")" && pwd)
PY=${PY:-"C:/Users/fstor/AppData/Local/Programs/Python/Python313/python.exe"}
WRANGLER=${WRANGLER:?set WRANGLER="node <path>/wrangler.js"}
CUT="$HERE/../cutover.py"
mkdir -p "$WORK/$RUN"; cd "$WORK/$RUN"
LOG="$WORK/$RUN/rehearsal.log"
LOCAL=(); [ "$MODE" = local ] && LOCAL=(--local)

step() {  # step <name> <cutover.py args...>
  local name=$1; shift
  printf '%s %-28s ' "$(date -u +%H:%M:%S)" "$name" | tee -a "$LOG"
  "$PY" -I "$CUT" "$@" | tee -a "$LOG"
}

# Fresh clusters so every run starts from an empty rqlite.
( cd "$HERE"
  docker compose -p cut-ops down -v >/dev/null 2>&1 || true
  docker compose -p cut-delivery down -v >/dev/null 2>&1 || true
  docker compose -p cut-ops up -d >/dev/null 2>&1
  BASE=4301 BASE2=4311 BASE3=4321 docker compose -p cut-delivery up -d >/dev/null 2>&1 )
for u in 4201 4301; do
  for _ in $(seq 30); do curl -sf "localhost:$u/readyz" >/dev/null && break; sleep 1; done
done

cat > rollback.wrangler.jsonc <<EOF
{ "name": "cutover-rollback-$RID", "main": "w.js", "compatibility_date": "2026-07-22",
  "d1_databases": [
    { "binding": "OPS_DB", "database_name": "rollback-ops-staging-$RID", "database_id": "00000000-0000-4000-8000-00000000000a" },
    { "binding": "DELIVERY_DB", "database_name": "rollback-delivery-staging-$RID", "database_id": "00000000-0000-4000-8000-00000000000b" } ] }
EOF
echo "export default {}" > w.js

T0=$(date +%s)
for pair in "ops:$OPS_DB:4201" "delivery:$DEL_DB:4301"; do
  IFS=: read -r name db port <<<"$pair"
  nodes="http://localhost:$port,http://localhost:$((port+10)),http://localhost:$((port+20))"
  D1=(--config "$CFG" --wrangler "$WRANGLER" "${LOCAL[@]}")
  # Freeze proof: two exports a little apart must be identical.
  step "$name export A"      d1-export --db "$db" "${D1[@]}" --out "$name-a.sql"
  sleep "${FREEZE_GAP_S:-30}"
  step "$name export B"      d1-export --db "$db" "${D1[@]}" --out "$name-b.sql"
  step "$name build A"       build "$name-a.sql" "$name-a.sqlite"
  step "$name build B"       build "$name-b.sql" "$name-b.sqlite"
  step "$name freeze check"  compare "$name-a.sqlite.manifest.json" "$name-b.sqlite.manifest.json"
  # D1's export drops rowids; restore them from live D1 (content checked row by row).
  step "$name d1 rowids"     d1-rowids --db "$db" "${D1[@]}" --copy "$name-b.sqlite" --out "$name-rowids.json"
  step "$name build copy"    build "$name-b.sql" "$name-copy.sqlite" --rowids "$name-rowids.json"
  step "$name live counts"   d1-counts --db "$db" "${D1[@]}" --expect "$name-copy.sqlite.manifest.json"
  step "$name rqlite load"   rqlite-load "$name-copy.sqlite" --url "http://localhost:$port"
  step "$name verify nodes"  rqlite-verify --nodes "$nodes" --expect "$name-copy.sqlite.manifest.json"
  # Stand-in for writes accepted on K3s after cutover (explicit value: no rqlite clock rewrite).
  curl -sf -XPOST "localhost:$port/db/execute" -H 'Content-Type: application/json' \
    -d "[[\"INSERT INTO d1_migrations(name, applied_at) VALUES(?, ?)\", \"9999_k3s_rehearsal_$RUN.sql\", \"2026-12-04 00:00:00\"]]" >/dev/null
  step "$name rqlite backup" rqlite-backup --url "http://localhost:$port" --out "$name-rollback.sqlite"
  step "$name reconcile list" compare "$name-copy.sqlite.manifest.json" "$name-rollback.sqlite.manifest.json" --report-only
  step "$name d1-sql"        d1-sql "$name-rollback.sqlite" "$name-rollback"
  RB=(--db "rollback-$name-staging-$RID" --config rollback.wrangler.jsonc --wrangler "$WRANGLER" --local)
  step "$name d1 import"     d1-import "${RB[@]}" --parts "$name-rollback.parts.json"
  step "$name d1 re-export"  d1-export "${RB[@]}" --out "$name-rollback-check.sql"
  step "$name build check"   build "$name-rollback-check.sql" "$name-rollback-check.sqlite"
  step "$name check rowids"  d1-rowids "${RB[@]}" --copy "$name-rollback-check.sqlite" --out "$name-rollback-rowids.json"
  step "$name build check2"  build "$name-rollback-check.sql" "$name-rollback-final.sqlite" --rowids "$name-rollback-rowids.json"
  step "$name rollback verify" compare "$name-rollback.sqlite.manifest.json" "$name-rollback-final.sqlite.manifest.json"
done
echo "total_s=$(( $(date +%s) - T0 ))" | tee -a "$LOG"
