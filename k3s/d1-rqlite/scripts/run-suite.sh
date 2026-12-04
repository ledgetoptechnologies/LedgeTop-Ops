#!/bin/sh
# Run one app's vitest suite on rqlite (or on Miniflare D1 with mode=baseline), writing a JSON report.
# Usage: sh k3s/d1-rqlite/scripts/run-suite.sh <operations|client|ops-sync> <rqlite|baseline> <out-dir> [cluster-urls]
set -u
app=$1 mode=$2 out=$3
root=$(cd "$(dirname "$0")/../../.." && pwd)
mkdir -p "$out"
cd "$root/apps/$app"
if [ "$mode" = baseline ]; then
  node node_modules/vitest/vitest.mjs run --config vitest.config.ts --reporter=json --outputFile="$out/$app-$mode.json" >"$out/$app-$mode.log" 2>&1
else
  D1_RQLITE_URLS=${4:-} D1_RQLITE_COMPARE="$out/$app-compare.jsonl" \
    node node_modules/vitest/vitest.mjs run --config ../../k3s/d1-rqlite/suites/vitest.rqlite.config.mts --reporter=json --outputFile="$out/$app-$mode.json" >"$out/$app-$mode.log" 2>&1
fi
echo "$app $mode exit $?"
