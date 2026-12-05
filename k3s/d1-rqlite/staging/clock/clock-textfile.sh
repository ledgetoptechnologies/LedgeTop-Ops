#!/bin/sh
# Writes this node's clock observations for node-exporter's textfile collector, every 30 s (clock-textfile.timer).
# From chrony itself (not node_timex_*, the kernel's view, which misses a stopped chronyd for hours):
#   ltops_clock_synced 1|0                         1 only if `chronyc tracking` exited 0, its output parses, leap is
#                                                  Normal, the reference was updated within REF_MAX_AGE, the
#                                                  upstream error estimate is within UPSTREAM_MAX_ERROR, and
#                                                  `chronyc sources` exited 0 with a selected (*) source
#   ltops_clock_source_offset_seconds              chrony's measured offset to its selected source (sources "last
#                                                  sample", adjusted): the primary gate, |x| <= 5 ms (Hub dbf5847a)
#   ltops_clock_offset_seconds, ltops_clock_reference_age_seconds, ltops_clock_upstream_error_seconds
#                                                  the tracking values (when they parse), for visibility
#   ltops_clock_peer_up{peer} 1|0                  1 only if `chronyc sources` exited 0 and has a fresh sample of that node
#   ltops_clock_peer_offset_seconds{peer}, _error_seconds{peer}, _age_seconds{peer}
#                                                  this node's offset to that node, chrony's error estimate, sample age
#   ltops_clock_updated_timestamp_seconds <t>      when this file was written (staleness)
# |offset| + error bounds the node-to-node clock difference at that sample (NTP's error model).
# Usage: LTOPS_CLOCK_NODES="ip ip ip" clock-textfile.sh [dir]   (this node's own addresses are skipped)
set -u
dir=${1:-/var/lib/node_exporter/textfile_collector}
nodes=${LTOPS_CLOCK_NODES:-192.168.70.20 192.168.70.21 192.168.70.22}
ref_max_age=${REF_MAX_AGE:-1200}              # chrony polls the NTS servers at most every 1024 s
upstream_max_error=${UPSTREAM_MAX_ERROR:-0.1} # root delay/2 + root dispersion; observed ~0.042 s over internet NTP
self=" $(hostname -I 2>/dev/null) "
now=$(date +%s)
num='^-?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?$'
isnum() { printf %s "$1" | grep -Eq "$num"; }
tracking=$(chronyc -n -c tracking 2>/dev/null) && tracking_ok=1 || tracking_ok=0
sources=$(chronyc -n -c sources 2>/dev/null) || sources=""
srcoff=$(printf '%s\n' "$sources" | awk -F, '$2 == "*" { print $8; exit }')
# tracking CSV: 1 ref id, 2 address, 3 stratum, 4 ref time, 5 system offset, ..., 11 root delay, 12 root dispersion, 14 leap
f() { printf %s "$tracking" | head -n 1 | cut -d, -f"$1"; }
offset=$(f 5) reftime=$(f 4) rdelay=$(f 11) rdisp=$(f 12) leap=$(f 14)
synced=0 refage="" uperr=""
if isnum "$reftime" && isnum "$rdelay" && isnum "$rdisp"; then
  refage=$(awk -v n="$now" -v r="$reftime" 'BEGIN { printf "%.0f", n - r }')
  uperr=$(awk -v d="$rdelay" -v s="$rdisp" 'BEGIN { printf "%.6f", d / 2 + s }')
fi
if [ "$tracking_ok" = 1 ] && [ "$leap" = Normal ] && isnum "$offset" && [ -n "$refage" ] && isnum "$srcoff" \
  && awk -v a="$refage" -v e="$uperr" -v ma="$ref_max_age" -v me="$upstream_max_error" 'BEGIN { exit !(a >= 0 && a <= ma && e <= me) }'; then
  synced=1
fi
tmp="$dir/ltops_clock.prom.$$"
{
  echo "ltops_clock_synced $synced"
  isnum "$srcoff" && echo "ltops_clock_source_offset_seconds $srcoff"
  isnum "$offset" && echo "ltops_clock_offset_seconds $offset"
  [ -n "$refage" ] && echo "ltops_clock_reference_age_seconds $refage" && echo "ltops_clock_upstream_error_seconds $uperr"
  for peer in $nodes; do
    case "$self" in *" $peer "*) continue ;; esac
    # chronyc -c sources: mode,state,address,stratum,poll,reach,lastRx,adjusted offset,measured offset,error
    row=$(printf '%s\n' "$sources" | awk -F, -v p="$peer" '$3 == p { print; exit }')
    reach=$(printf %s "$row" | cut -d, -f6); age=$(printf %s "$row" | cut -d, -f7)
    po=$(printf %s "$row" | cut -d, -f8); pe=$(printf %s "$row" | cut -d, -f10)
    if [ -n "$row" ] && [ "$reach" != 0 ] && isnum "$po" && isnum "$pe" && printf %s "$age" | grep -Eq '^[0-9]+$'; then
      echo "ltops_clock_peer_up{peer=\"$peer\"} 1"
      echo "ltops_clock_peer_offset_seconds{peer=\"$peer\"} $po"
      echo "ltops_clock_peer_error_seconds{peer=\"$peer\"} $pe"
      echo "ltops_clock_peer_age_seconds{peer=\"$peer\"} $age"
    else
      echo "ltops_clock_peer_up{peer=\"$peer\"} 0"
    fi
  done
  echo "ltops_clock_updated_timestamp_seconds $now"
} >"$tmp" && mv "$tmp" "$dir/ltops_clock.prom" # atomic: node-exporter never reads a partial file
