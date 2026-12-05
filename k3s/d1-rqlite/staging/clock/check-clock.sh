#!/bin/sh
# Pre-deploy clock check (Hub decision dbf5847a). Reads `chronyc -c tracking` output for one node on stdin and exits
# non-zero if that node is not synchronised or its offset from the time source is over the bound (default 5 ms).
# Usage, once per node, before every deploy; any non-zero exit blocks the deploy:
#   <run `chronyc -c tracking` on NODE> | sh check-clock.sh NODE [bound_seconds]
# Prints one line per node: "clock NODE ok|FAIL offset=<s> leap=<status> bound=<s>".
set -u
node=${1:?node name}
bound=${2:-0.005}
line=$(cat)
# CSV fields: 1 ref id, 2 name, 3 stratum, 4 ref time, 5 system time offset (s, signed), ..., 14 leap status
offset=$(printf %s "$line" | cut -d, -f5)
leap=$(printf %s "$line" | cut -d, -f14)
verdict=$(awk -v o="$offset" -v b="$bound" -v l="$leap" 'BEGIN {
  if (o !~ /^-?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?$/ || l != "Normal") { print "FAIL"; exit }
  a = o < 0 ? -o : o; print (a <= b + 0 ? "ok" : "FAIL") }')
echo "clock $node $verdict offset=${offset:-?} leap=${leap:-?} bound=$bound"
[ "$verdict" = ok ]
