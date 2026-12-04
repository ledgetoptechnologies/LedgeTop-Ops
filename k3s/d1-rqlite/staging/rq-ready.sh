#!/bin/sh
# Readiness for one member: rqlite is ready (leader known) AND this member's SQLite has rq_pin v3 loaded.
# Reads RQ_PROBE_USER / RQ_PROBE_PASSWORD (a synthetic user with the "query" and "ready" perms) from the environment.
# Exit 0 = ready. Prints nothing secret.
set -eu
a=127.0.0.1:4001
cred=""
[ -n "${RQ_PROBE_USER:-}" ] && cred="$RQ_PROBE_USER:${RQ_PROBE_PASSWORD:-}@"
wget -q -T 3 -O /dev/null "http://$cred$a/readyz" || { echo "not ready"; exit 1; }
out=$(wget -q -T 3 -O - "http://$cred$a/db/query?level=none&q=SELECT%20rq_pin_version()") || { echo "query failed"; exit 1; }
case "$out" in *'"values":[[3]]'*) exit 0 ;; esac
echo "rq_pin v3 not loaded"; exit 1
