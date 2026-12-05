#!/bin/sh
# Writes chrony's own view of the clock for node-exporter's textfile collector, every 30 s (clock-textfile.timer).
# node-exporter's node_timex_* metrics are the kernel's: with chrony the kernel offset stays near 0, and after chronyd
# stops the kernel can report "synchronised" for hours. These metrics come from `chronyc -c tracking` instead.
#   ltops_clock_synced 1|0                     0 if chronyc fails or the leap status is not Normal
#   ltops_clock_offset_seconds <s>             system time offset from the source (signed); absent if unknown
#   ltops_clock_updated_timestamp_seconds <t>  when this file was written (staleness)
# Usage: clock-textfile.sh [dir]   (default /var/lib/node_exporter/textfile_collector)
set -u
dir=${1:-/var/lib/node_exporter/textfile_collector}
line=$(chronyc -c tracking 2>/dev/null)
offset=$(printf %s "$line" | cut -d, -f5)
leap=$(printf %s "$line" | cut -d, -f14)
synced=0
[ "$leap" = Normal ] && printf %s "$offset" | grep -Eq '^-?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?$' && synced=1
tmp="$dir/ltops_clock.prom.$$"
{
  echo "ltops_clock_synced $synced"
  [ "$synced" = 1 ] && echo "ltops_clock_offset_seconds $offset"
  echo "ltops_clock_updated_timestamp_seconds $(date +%s)"
} >"$tmp" && mv "$tmp" "$dir/ltops_clock.prom" # atomic: node-exporter never reads a partial file
