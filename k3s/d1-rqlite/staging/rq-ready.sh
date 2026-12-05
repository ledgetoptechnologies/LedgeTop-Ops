#!/bin/sh
# Readiness for one member: rqlite is ready (leader known), this member has replayed the Raft log up to the commit
# index it knows (a restarted member is not ready while it catches up), AND its SQLite has rq_pin v4 loaded.
# Reads RQ_PROBE_USER / RQ_PROBE_PASSWORD (a synthetic user with the "ready", "status" and "query" perms) from the
# environment, if rqlite auth is on. Exit 0 = ready. Prints nothing secret. Worst case about 7 s (probe timeout 8 s).
set -eu
a=127.0.0.1:4001
cred=""
[ -n "${RQ_PROBE_USER:-}" ] && cred="$RQ_PROBE_USER:${RQ_PROBE_PASSWORD:-}@"
# sync: rqlite also waits (up to 3 s) until this node has applied the leader's commit index.
wget -q -T 4 -O /dev/null "http://$cred$a/readyz?sync&timeout=3s" || { echo "not ready (no leader, or still catching up)"; exit 1; }
# And check it explicitly: what this node has applied to its database must reach the commit index it knows.
st=$(wget -q -T 2 -O - "http://$cred$a/status") || { echo "status failed"; exit 1; }
applied=$(printf '%s' "$st" | grep -o '"db_applied_index": *[0-9]*' | head -n 1 | grep -o '[0-9]*$' || true)
commit=$(printf '%s' "$st" | grep -o '"commit_index": *[0-9]*' | head -n 1 | grep -o '[0-9]*$' || true)
if [ -z "$applied" ] || [ -z "$commit" ] || [ "$commit" -eq 0 ] || [ "$applied" -lt "$commit" ]; then
  echo "replaying log (applied ${applied:-?} of commit ${commit:-?})"; exit 1
fi
out=$(wget -q -T 2 -O - "http://$cred$a/db/query?level=none&q=SELECT%20rq_pin_version()") || { echo "query failed"; exit 1; }
case "$out" in *'"values":[[4]]'*) exit 0 ;; esac
echo "rq_pin v4 not loaded"; exit 1
