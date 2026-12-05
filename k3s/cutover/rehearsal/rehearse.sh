#!/usr/bin/env bash
# Cutover + rollback rehearsal on this PC: source D1 -> 3-node rqlite -> (simulated K3s
# write) -> fresh LOCAL D1. The source is either
# - a synthetic local D1 built from the repo's migration chain (default), or
# - SOURCE=remote STAGING_CFG=<wrangler config naming ltds-ops-staging and client-data-staging>:
#   the real staging D1s, READ ONLY (export, rowids, readback). Never production: cutover.py
#   refuses any database without "staging" in its name or with a production id.
#
#   WRANGLER="node <path>/wrangler.js" [SOURCE=remote STAGING_CFG=...] rehearse.sh <workdir> <run-id>
#
# Compose projects are cut-<run-id>-ops / -delivery: this script only ever creates and
# removes its own run's projects. Ports: BASE (default 4201) and BASE+100.
set -euo pipefail
WORK=${1:?workdir}; RUN=${2:?run-id}
RID=$(printf %s "$RUN" | tr "A-Z" "a-z" | tr -c "a-z0-9\n" "-")  # names: lowercase only
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../../.." && (pwd -W 2>/dev/null || pwd))  # native path for wrangler on Windows
PY=${PY:-"C:/Users/fstor/AppData/Local/Programs/Python/Python313/python.exe"}
WRANGLER=${WRANGLER:?set WRANGLER="node <path>/wrangler.js"}
BASE=${BASE:-4201}
SOURCE=${SOURCE:-local}
case $SOURCE in local|remote) ;; *) echo "SOURCE must be local or remote"; exit 1 ;; esac
if [ "$SOURCE" = remote ]; then
  STAGING_CFG=${STAGING_CFG:?set STAGING_CFG to the staging wrangler config}
  ids() {  # the database_id the config binds to name $1
    "$PY" -I -c 'import json,re,sys
c=json.loads(re.sub(r"^\s*//.*$","",open(sys.argv[1],encoding="utf-8").read(),flags=re.M))
print(next(d["database_id"] for d in c["d1_databases"] if d["database_name"]==sys.argv[2]))' "$STAGING_CFG" "$1"
  }
  OPS_SRC=(--db ltds-ops-staging --database-id "$(ids ltds-ops-staging)" --config "$STAGING_CFG" --remote)
  DEL_SRC=(--db client-data-staging --database-id "$(ids client-data-staging)" --config "$STAGING_CFG" --remote)
  SRC_DBS='"ltds-ops-staging", "client-data-staging"'
else
  OPS_SRC=(--db "src-ops-staging-$RID" --database-id 00000000-0000-4000-8000-0000000000a1 --config d1.wrangler.jsonc --local)
  DEL_SRC=(--db "src-delivery-staging-$RID" --database-id 00000000-0000-4000-8000-0000000000b1 --config d1.wrangler.jsonc --local)
  SRC_DBS="\"src-ops-staging-$RID\", \"src-delivery-staging-$RID\""
fi
CUT="$HERE/../cutover.py"
[ -e "$WORK/$RUN" ] && { echo "$WORK/$RUN exists: pick a new run id"; exit 1; }
mkdir -p "$WORK/$RUN"; cd "$WORK/$RUN"
LOG="$WORK/$RUN/rehearsal.log"

step() {  # step <name> <cutover.py args...>
  local name=$1; shift
  printf '%s %-28s ' "$(date -u +%H:%M:%S)" "$name" | tee -a "$LOG"
  "$PY" -I "$CUT" "$@" | tee -a "$LOG"
}

# Synthetic source and fresh rollback targets, all local. Fixed fake ids never match
# production (cutover.py checks the repo's production configs).
cat > d1.wrangler.jsonc <<EOF
{ "name": "cutover-rehearsal-$RID", "main": "w.js", "compatibility_date": "2026-07-22",
  "d1_databases": [
    { "binding": "S1", "database_name": "src-ops-staging-$RID", "database_id": "00000000-0000-4000-8000-0000000000a1", "migrations_dir": "$REPO/apps/operations/migrations" },
    { "binding": "S2", "database_name": "src-delivery-staging-$RID", "database_id": "00000000-0000-4000-8000-0000000000b1", "migrations_dir": "$REPO/apps/client/migrations" },
    { "binding": "R1", "database_name": "rollback-ops-staging-$RID", "database_id": "00000000-0000-4000-8000-0000000000a2" },
    { "binding": "R2", "database_name": "rollback-delivery-staging-$RID", "database_id": "00000000-0000-4000-8000-0000000000b2" } ] }
EOF
echo "export default {}" > w.js
if [ "$SOURCE" = local ]; then  # never write to a remote source
  for db in "src-ops-staging-$RID" "src-delivery-staging-$RID"; do
    CI=1 $WRANGLER d1 migrations apply "$db" --local --config d1.wrangler.jsonc >/dev/null
  done
  # A rowid gap in a table without INTEGER PRIMARY KEY, so the export renumbers it and
  # d1-rowids/build --rowids are exercised (staging had three such tables).
  CI=1 $WRANGLER d1 execute "src-ops-staging-$RID" --local --config d1.wrangler.jsonc \
    --command "DELETE FROM role_permissions WHERE rowid = (SELECT min(rowid) FROM role_permissions)" >/dev/null
fi

cleanup() { ( cd "$HERE"; for c in ops delivery; do docker compose -p "cut-$RID-$c" down -v >/dev/null 2>&1 || true; done ); }
trap cleanup EXIT
( cd "$HERE"
  B=$BASE  # prefix assignments apply left to right: never derive from a BASE set on the same line
  CLUSTER=ops BASE=$B BASE2=$((B+10)) BASE3=$((B+20)) docker compose -p "cut-$RID-ops" up -d >/dev/null 2>&1
  CLUSTER=delivery BASE=$((B+100)) BASE2=$((B+110)) BASE3=$((B+120)) docker compose -p "cut-$RID-delivery" up -d >/dev/null 2>&1 )
for u in $BASE $((BASE+100)); do
  for _ in $(seq 30); do curl -sf "localhost:$u/readyz" >/dev/null && break; sleep 1; done
done

# The fence record the operator writes after the freeze steps (RUNBOOK). Here nothing
# writes to the synthetic source, so its evidence fields say so; the tool binds every
# live receipt to this run id and these exact bytes.
cat > fence.json <<FENCE
{ "run_id": "$RID", "fenced_at": "$(date -u +%FT%TZ)",
  "dbs": [$SRC_DBS],
  "hosts_503": ["rehearsal: $SOURCE source, staging Workers not fenced"], "cron_deploys": ["rehearsal: none"],
  "queues_drained_at": "$(date -u +%FT%TZ)", "workflows_running": 0,
  "release_workflow_disabled": true, "hub_ref": "rehearsal $RID (not a production fence)" }
FENCE
T0=$(date +%s)
for pair in "ops:a2:$BASE" "delivery:b2:$((BASE+100))"; do
  IFS=: read -r name rb port <<<"$pair"
  nodes="http://localhost:$port,http://localhost:$((port+10)),http://localhost:$((port+20))"
  voters="$name-1,$name-2,$name-3"
  if [ "$name" = ops ]; then D1=("${OPS_SRC[@]}"); else D1=("${DEL_SRC[@]}"); fi
  D1+=(--wrangler "$WRANGLER")
  step "$name export A"      d1-export "${D1[@]}" --out "$name-a.sql"
  step "$name export B"      d1-export "${D1[@]}" --out "$name-b.sql"
  step "$name build A"       build "$name-a.sql" "$name-a.sqlite"
  step "$name build B"       build "$name-b.sql" "$name-b.sqlite"
  step "$name exports equal" compare "$name-a.sqlite.manifest.json" "$name-b.sqlite.manifest.json"
  step "$name d1 rowids"     d1-rowids "${D1[@]}" --copy "$name-b.sqlite" --out "$name-rowids.json"
  step "$name build copy"    build "$name-b.sql" "$name-copy.sqlite" --rowids "$name-rowids.json"
  step "$name live readback" d1-counts "${D1[@]}" --expect "$name-copy.sqlite.manifest.json" --run-id "$RID" --fence fence.json
  step "$name rqlite load"   rqlite-load "$name-copy.sqlite" --url "http://localhost:$port" --voters "$voters" --run-id "$RID" --fence fence.json
  step "$name verify nodes"  rqlite-verify --nodes "$nodes" --voters "$voters" --expect "$name-copy.sqlite.manifest.json"
  # Stand-in for writes accepted on K3s after cutover (explicit value: no rqlite clock rewrite).
  curl -sf -XPOST "localhost:$port/db/execute" -H 'Content-Type: application/json' \
    -d "[[\"INSERT INTO d1_migrations(name, applied_at) VALUES(?, ?)\", \"9999_k3s_rehearsal_$RID.sql\", \"2026-12-04 00:00:00\"]]" >/dev/null
  step "$name rqlite backup" rqlite-backup --url "http://localhost:$port" --out "$name-rollback.sqlite"
  step "$name reconcile list" compare "$name-copy.sqlite.manifest.json" "$name-rollback.sqlite.manifest.json" --report-only
  step "$name d1-sql"        d1-sql "$name-rollback.sqlite" "$name-rollback"
  RB=(--db "rollback-$name-staging-$RID" --database-id "00000000-0000-4000-8000-0000000000$rb"
      --config d1.wrangler.jsonc --wrangler "$WRANGLER" --local)
  step "$name d1 import"     d1-import "${RB[@]}" --parts "$name-rollback.parts.json" --source "$name-rollback.sqlite"
  step "$name d1 re-export"  d1-export "${RB[@]}" --out "$name-rollback-check.sql"
  step "$name build check"   build "$name-rollback-check.sql" "$name-rollback-check.sqlite"
  step "$name check rowids"  d1-rowids "${RB[@]}" --copy "$name-rollback-check.sqlite" --out "$name-rollback-rowids.json"
  step "$name build check2"  build "$name-rollback-check.sql" "$name-rollback-final.sqlite" --rowids "$name-rollback-rowids.json"
  step "$name rollback verify" compare "$name-rollback.sqlite.manifest.json" "$name-rollback-final.sqlite.manifest.json"
done
echo "total_s=$(( $(date +%s) - T0 ))" | tee -a "$LOG"
