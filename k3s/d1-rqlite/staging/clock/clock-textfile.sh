#!/bin/sh
# Writes this node's clock observations for node-exporter's textfile collector, every 30 s (clock-textfile.timer).
# From chrony itself (not node_timex_*, the kernel's view, which misses a stopped chronyd for hours):
#   ltops_clock_synced 1|0                                0 if chronyc fails or tracking is not Normal
#   ltops_clock_offset_seconds <s>                        tracking: offset from its own upstream (informational)
#   ltops_clock_peer_up{peer} 1|0                         1 if chrony has a sample from that staging node
#   ltops_clock_peer_offset_seconds{peer} <s>             this node's offset to that node (chrony, adjusted)
#   ltops_clock_peer_error_seconds{peer} <s>              chrony's error estimate for that measurement
#   ltops_clock_peer_age_seconds{peer} <s>                age of the last sample
#   ltops_clock_updated_timestamp_seconds <t>             when this file was written (staleness)
# |offset| + error bounds the node-to-node clock difference at that sample (NTP's error model).
# Usage: LTOPS_CLOCK_NODES="ip ip ip" clock-textfile.sh [dir]   (this node's own addresses are skipped)
set -u
dir=${1:-/var/lib/node_exporter/textfile_collector}
nodes=${LTOPS_CLOCK_NODES:-192.168.70.20 192.168.70.21 192.168.70.22}
self=" $(hostname -I 2>/dev/null) "
num='^-?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?$'
tracking=$(chronyc -n -c tracking 2>/dev/null)
sources=$(chronyc -n -c sources 2>/dev/null)
offset=$(printf %s "$tracking" | cut -d, -f5)
leap=$(printf %s "$tracking" | cut -d, -f14)
synced=0
[ "$leap" = Normal ] && printf %s "$offset" | grep -Eq "$num" && synced=1
tmp="$dir/ltops_clock.prom.$$"
{
  echo "ltops_clock_synced $synced"
  [ "$synced" = 1 ] && echo "ltops_clock_offset_seconds $offset"
  for peer in $nodes; do
    case "$self" in *" $peer "*) continue ;; esac
    # chronyc -c sources: mode,state,address,stratum,poll,reach,lastRx,adjusted offset,measured offset,error
    row=$(printf '%s\n' "$sources" | awk -F, -v p="$peer" '$3 == p { print; exit }')
    reach=$(printf %s "$row" | cut -d, -f6); age=$(printf %s "$row" | cut -d, -f7)
    po=$(printf %s "$row" | cut -d, -f8); pe=$(printf %s "$row" | cut -d, -f10)
    if [ -n "$row" ] && [ "$reach" != 0 ] && printf %s "$po" | grep -Eq "$num" && printf %s "$pe" | grep -Eq "$num" \
      && printf %s "$age" | grep -Eq '^[0-9]+$'; then
      echo "ltops_clock_peer_up{peer=\"$peer\"} 1"
      echo "ltops_clock_peer_offset_seconds{peer=\"$peer\"} $po"
      echo "ltops_clock_peer_error_seconds{peer=\"$peer\"} $pe"
      echo "ltops_clock_peer_age_seconds{peer=\"$peer\"} $age"
    else
      echo "ltops_clock_peer_up{peer=\"$peer\"} 0"
    fi
  done
  echo "ltops_clock_updated_timestamp_seconds $(date +%s)"
} >"$tmp" && mv "$tmp" "$dir/ltops_clock.prom" # atomic: node-exporter never reads a partial file
