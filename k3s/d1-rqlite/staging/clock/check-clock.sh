#!/bin/sh
# Pre-deploy clock check (Hub decision dbf5847a). Reads one node's ltops_clock.prom (written by clock-textfile.sh) on
# stdin and exits non-zero, blocking the deploy, if that node:
#   - is not synchronised (synced missing or not 1: chronyc failed, leap not Normal, old reference, high upstream error);
#   - has a stale (> 120 s old), missing or future (> 5 s ahead of this host) file timestamp;
#   - has fewer than EXPECTED_PEERS fresh peer measurements (sample age <= 300 s);
#   - has any peer with |offset| + error > BOUND (default 10 ms: the node-to-node skew bound).
# Usage, for every node, before every deploy:
#   ssh <node> cat /var/lib/node_exporter/textfile_collector/ltops_clock.prom | sh check-clock.sh <node> [expected_peers] [bound_s]
# Prints "clock <node> ok|FAIL <reasons>" and one line per peer.
set -u
node=${1:?node name}
expected=${2:-2}
bound=${3:-0.010}
now=${CHECK_NOW:-$(date +%s)}
awk -v node="$node" -v expected="$expected" -v bound="$bound" -v now="$now" '
  function num(v) { return v ~ /^-?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?$/ }
  function peer(l) { match(l, /peer="[^"]*"/); return substr(l, RSTART + 6, RLENGTH - 7) }
  $1 == "ltops_clock_synced" { synced = $2 }
  $1 == "ltops_clock_updated_timestamp_seconds" { updated = $2 }
  $1 ~ /^ltops_clock_peer_up\{/ { p = peer($1); up[p] = $2; peers[p] = 1 }
  $1 ~ /^ltops_clock_peer_offset_seconds\{/ { off[peer($1)] = $2 }
  $1 ~ /^ltops_clock_peer_error_seconds\{/ { err[peer($1)] = $2 }
  $1 ~ /^ltops_clock_peer_age_seconds\{/ { age[peer($1)] = $2 }
  END {
    why = ""
    if (synced != "1") why = why " unsynchronised"
    if (!num(updated) || now - updated > 120) why = why " stale"
    else if (updated - now > 5) why = why " future"
    fresh = 0
    for (p in peers) {
      if (up[p] == "1" && num(off[p]) && num(err[p]) && num(age[p]) && age[p] >= 0 && age[p] <= 300) {
        fresh++; s = (off[p] < 0 ? -off[p] : off[p]) + err[p]
        over = s > bound + 0
        printf "  peer %s offset=%s error=%s bound_used=%.6f %s\n", p, off[p], err[p], s, over ? "OVER" : "ok"
        if (over) why = why " skew:" p
      } else printf "  peer %s no fresh measurement\n", p
    }
    if (fresh < expected) why = why " peers:" fresh "/" expected
    printf "clock %s %s%s\n", node, why == "" ? "ok" : "FAIL", why
    exit why == "" ? 0 : 1
  }'
