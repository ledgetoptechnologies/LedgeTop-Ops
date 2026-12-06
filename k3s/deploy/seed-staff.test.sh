#!/usr/bin/env bash
# seed-staff.mjs against one local rq_pin v4 member holding the migrated ops schema (Docker; no cluster).
#   bash k3s/deploy/seed-staff.test.sh [<workers/standin tag>] [<rqlite image>]
set -uo pipefail
TAG=${1:-1f4eb1ebeebd-ceff22bff6} RQ=${2:-ltops-staging/rqlite:10.6.6-rqpin4-571d3df9df9e} PORT=48101
SEED=$(cd "$(dirname "$0")" && pwd)/seed-staff.mjs
name=ltds-seed-staff-test-$$
trap 'docker rm -f "$name" >/dev/null 2>&1' EXIT
docker run -d --name "$name" --tmpfs /rqlite/file:mode=1777,exec -e ENABLE_FK=1 -p "127.0.0.1:$PORT:4001" "$RQ" >/dev/null || exit 1
for _ in $(seq 60); do curl -sf "http://127.0.0.1:$PORT/readyz" >/dev/null && break; sleep 1; done
# The stand-in image applies the ops migration chain to SQLite; rqlite loads that file whole (as the smoke does).
MSYS_NO_PATHCONV=1 docker run --rm --entrypoint node "ltds-ops-standin:$TAG" --input-type=module -e '
  const { DatabaseSync } = await import("node:sqlite"); const { migrate } = await import("file://" + process.cwd() + "/server.mjs");
  const db = new DatabaseSync("/tmp/m.sqlite"); migrate(db, "/migrations/ops"); db.exec("VACUUM INTO \x27/tmp/o.sqlite\x27");
  process.stdout.write((await import("node:fs")).readFileSync("/tmp/o.sqlite").toString("base64"));' \
  | base64 -d | curl -sf -X POST -H 'content-type: application/octet-stream' --data-binary @- "http://127.0.0.1:$PORT/db/load" >/dev/null \
  || { echo "FAIL: could not load the ops schema"; exit 1; }
fail=0
run() { # name expected_exit args...
  local want=$2; shift 2
  out=$(node "$SEED" --url "http://127.0.0.1:$PORT" "$@" 2>&1); rc=$?
  if [ "$rc" = "$want" ]; then echo "ok: $label (exit $rc)"; else echo "FAIL: $label: exit $rc (want $want): $out"; fail=1; fi
}
S1=6f1c2d3e-0000-4000-8000-000000000001 S2=6f1c2d3e-0000-4000-8000-000000000002
label="seeds the synthetic staff member, subject pre-bound, pinned write"; run x 0 --email tester@ltops-staging.test --sub $S1
label="re-run with the same email and subject is a no-op";               run x 0 --email tester@ltops-staging.test --sub $S1
label="same email, another subject: refused";                             run x 1 --email tester@ltops-staging.test --sub $S2
label="same subject, another email: refused";                             run x 1 --email other@ltops-staging.test --sub $S1
label="non-synthetic email: refused before any write";                    run x 1 --email someone@ledgetop.app --sub $S2
label="subject that is not a UUID: refused before any write";             run x 1 --email tester2@ltops-staging.test --sub not-a-uuid
rows=$(curl -sf -G "http://127.0.0.1:$PORT/db/query" --data-urlencode "q=SELECT count(*) FROM staff_users WHERE email LIKE '%@ltops-staging.test' OR access_subject IN ('$S1','$S2')" | grep -o '"values":\[\[[0-9]*' | grep -o '[0-9]*$')
[ "$rows" = 1 ] && echo "ok: exactly one seeded staff row" || { echo "FAIL: staff rows = $rows (want 1)"; fail=1; }
exit $fail
