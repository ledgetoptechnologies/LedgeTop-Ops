#!/bin/sh
# Vendored from stream A: PR #902 @ 3a177a2c3, k3s/d1-rqlite/staging/clock/check-clock.sh. Do not edit here; replace with A's copy once it merges.
# Pre-deploy clock check (Hub decision dbf5847a). Reads one node's ltops_clock.prom (written by clock-textfile.sh) on
# stdin and exits non-zero, blocking the deploy, unless that node:
#   - had chrony read successfully (ltops_clock_read_ok 1; a failed read is unknown, and unknown never passes);
#   - is synchronised (ltops_clock_synced 1: leap Normal, fresh reference, low upstream error, and a reachable, fresh
#     selected source that tracking agrees on);
#   - has a measured offset to that selected source within SOURCE_BOUND (default 5 ms): the primary gate;
#   - has a file timestamp at most 120 s old and at most 5 s in the future;
#   - has each of those lines exactly once (a duplicate is ambiguous, so unknown).
# Diagnostic only (printed, never fails the check): each peer's node-to-node |offset| + error against PAIR_BOUND
# (default 10 ms), and how many peers are freshly measured.
# Usage, for every node, before every deploy (deploy-gate.sh does this):
#   ssh <node> cat /var/lib/node_exporter/textfile_collector/ltops_clock.prom | sh check-clock.sh <node> [source_bound_s] [pair_bound_s]
# Prints the source offset, one diagnostic line per peer, then "clock <node> ok|FAIL <reasons>".
set -u
node=${1:?node name}
bound=${2:-0.005}
pairbound=${3:-0.010}
now=${CHECK_NOW:-$(date +%s)}
awk -v node="$node" -v bound="$bound" -v pairbound="$pairbound" -v now="$now" '
  function num(v) { return v ~ /^-?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?$/ }
  function abs(v) { return v < 0 ? -v : v }
  function peer(l) { match(l, /peer="[^"]*"/); return substr(l, RSTART + 6, RLENGTH - 7) }
  function one(k, v) { seen[k]++; val[k] = v }
  $1 == "ltops_clock_read_ok" { one("read_ok", $2) }
  $1 == "ltops_clock_synced" { one("synced", $2) }
  $1 == "ltops_clock_source_offset_seconds" { one("src", $2) }
  $1 == "ltops_clock_updated_timestamp_seconds" { one("updated", $2) }
  $1 ~ /^ltops_clock_peer_up\{/ { p = peer($1); up[p] = $2; peers[p] = 1 }
  $1 ~ /^ltops_clock_peer_offset_seconds\{/ { off[peer($1)] = $2 }
  $1 ~ /^ltops_clock_peer_error_seconds\{/ { err[peer($1)] = $2 }
  $1 ~ /^ltops_clock_peer_age_seconds\{/ { age[peer($1)] = $2 }
  END {
    why = ""
    for (k in seen) if (seen[k] > 1) { why = why " duplicate:" k; delete val[k] }
    if (val["read_ok"] != "1") why = why " unknown:chrony-read-failed"
    else {
      if (val["synced"] != "1") why = why " unsynchronised"
      src = val["src"]
      if (!num(src)) why = why " source-offset:unknown"
      else {
        over = abs(src) > bound + 0
        printf "  source offset=%s bound=%s %s\n", src, bound, (over ? "OVER" : "ok")
        if (over) why = why " source-offset:" src
      }
    }
    updated = val["updated"]
    if (!num(updated) || now - updated > 120) why = why " stale"
    else if (updated - now > 5) why = why " future"
    fresh = 0
    for (p in peers) {
      if (up[p] == "1" && num(off[p]) && num(err[p]) && num(age[p]) && age[p] >= 0 && age[p] <= 300) {
        fresh++; s = abs(off[p]) + err[p]
        printf "  diagnostic peer %s offset=%s error=%s bound_used=%.6f %s\n", p, off[p], err[p], s, ((s > pairbound + 0) ? "OVER pair bound" : "ok")
      } else printf "  diagnostic peer %s no fresh measurement\n", p
    }
    printf "  diagnostic peers measured: %d\n", fresh
    printf "clock %s %s%s\n", node, (why == "" ? "ok" : "FAIL"), why
    exit why == "" ? 0 : 1
  }'
