#!/bin/sh
# Readiness for one member: rqlite is ready (leader known), this member has replayed every committed SQL command it
# knows of (a restarted member is not ready while it catches up), AND its SQLite has rq_pin v4 loaded.
# Reads RQ_PROBE_USER / RQ_PROBE_PASSWORD (a synthetic user with the "ready", "status" and "query" perms) from the
# environment, if rqlite auth is on. Exit 0 = ready. Prints nothing secret. Worst case about 7 s (probe timeout 8 s).
set -eu
a=127.0.0.1:4001
cred=""
[ -n "${RQ_PROBE_USER:-}" ] && cred="$RQ_PROBE_USER:${RQ_PROBE_PASSWORD:-}@"
# sync: rqlite also waits (up to 3 s) until this node's Raft commit index reaches the leader's.
wget -q -T 4 -O /dev/null "http://$cred$a/readyz?sync&timeout=3s" || { echo "not ready (no leader, or still catching up)"; exit 1; }
st=$(wget -q -T 2 -O - "http://$cred$a/status") || { echo "status failed"; exit 1; }
n() { printf '%s' "$st" | grep -o "\"$1\": *[0-9]*" | head -n 1 | grep -o '[0-9]*$' || true; }
# db_applied_index counts only SQL commands; config and no-op entries (a fresh cluster's first 2) never reach SQLite.
# So compare it with command_commit_index: the newest committed command a follower has received from the leader
# (rqlite reports 0 there on the leader). And Raft must have handed every committed entry to the FSM
# (applied_index >= commit_index, nothing queued in fsm_pending): that covers the leader.
# shortcut: Raft counts a batch applied as it hands it to the FSM, so a leader elected while its own FSM lags could pass
# while applying that one last batch; rqlite exposes no command index on the leader. Upgrade if rqlite adds one.
db=$(n db_applied_index); cmd=$(n command_commit_index); ap=$(n applied_index); commit=$(n commit_index); pend=$(n fsm_pending)
if [ -z "$db" ] || [ -z "$cmd" ] || [ -z "$ap" ] || [ -z "$commit" ] || [ -z "$pend" ] || [ "$commit" -eq 0 ] \
  || [ "$db" -lt "$cmd" ] || [ "$ap" -lt "$commit" ] || [ "$pend" -ne 0 ]; then
  echo "replaying log (sql applied ${db:-?} of command ${cmd:-?}; raft applied ${ap:-?} of commit ${commit:-?}, pending ${pend:-?})"; exit 1
fi
out=$(wget -q -T 2 -O - "http://$cred$a/db/query?level=none&q=SELECT%20rq_pin_version()") || { echo "query failed"; exit 1; }
case "$out" in *'"values":[[4]]'*) exit 0 ;; esac
echo "rq_pin v4 not loaded"; exit 1
