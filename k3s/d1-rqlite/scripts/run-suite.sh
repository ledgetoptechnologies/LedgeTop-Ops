#!/bin/sh
# Run one app's vitest suite on rqlite (or on Miniflare D1 with mode=baseline), writing a JSON report.
# Usage: [SHARD=i/n] sh k3s/d1-rqlite/scripts/run-suite.sh <operations|client|ops-sync> <rqlite|baseline> <out-dir> [cluster-urls]
# Run shards in parallel only with a separate cluster pool each.
set -u
app=$1 mode=$2 out=$3
shard=${SHARD:-}
name="$app-$mode${shard:+-$(echo "$shard" | tr / of)}"
extra=${shard:+--shard=$shard}
root=$(cd "$(dirname "$0")/../../.." && pwd)
mkdir -p "$out"
cd "$root/apps/$app"
if [ "$mode" = baseline ]; then
  node node_modules/vitest/vitest.mjs run --config vitest.config.ts --reporter=json --outputFile="$out/$name.json" $extra >"$out/$name.log" 2>&1
else
  D1_RQLITE_URLS=${4:-} D1_RQLITE_COMPARE="$out/$name-compare.jsonl" \
    node node_modules/vitest/vitest.mjs run --config ../../k3s/d1-rqlite/suites/vitest.rqlite.config.mts --reporter=json --outputFile="$out/$name.json" $extra >"$out/$name.log" 2>&1
fi
echo "$name exit $?"
