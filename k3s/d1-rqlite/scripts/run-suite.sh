#!/bin/sh
# Run one app's vitest suite on rqlite (or on Miniflare D1 with mode=baseline), writing a JSON report.
# Usage: [SHARD=i/n] [D1_RQLITE_PIN=0] sh k3s/d1-rqlite/scripts/run-suite.sh <operations|client|ops-sync> <rqlite|baseline> <out-dir> [cluster-urls]
# Prints PASS/FAIL per test file and a "SUITE <name> PASS|FAIL" verdict (scripts/suite-summary.mjs, also saved as
# <name>.summary.txt). The verdict, and the exit status, are PASS only if vitest exited 0 AND the report shows every file
# passed with at least one test run and no skipped test outside suites/known-skips.txt; a missing or empty
# report is FAIL. On rqlite, the adapter is pinned (needs rq_pin on every member) unless D1_RQLITE_PIN=0, and node
# divergence after a test file fails that file. Run shards in parallel only with a separate cluster pool each.
set -u
app=$1 mode=$2 out=$3
shard=${SHARD:-}
name="$app-$mode${shard:+-$(echo "$shard" | tr / of)}"
extra=${shard:+--shard=$shard}
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
mkdir -p "$out"
out=$(cd "$out" && pwd)
rm -f "$out/$name.json" "$out/$name-compare.jsonl"
cd "$root/apps/$app" || exit 2
if [ "$mode" = baseline ]; then
  node node_modules/vitest/vitest.mjs run --config vitest.config.ts --reporter=json --outputFile="$out/$name.json" $extra >"$out/$name.log" 2>&1
else
  D1_RQLITE_URLS=${4:-} D1_RQLITE_COMPARE="$out/$name-compare.jsonl" \
    node node_modules/vitest/vitest.mjs run --config ../../k3s/d1-rqlite/suites/vitest.rqlite.config.mts --reporter=json --outputFile="$out/$name.json" $extra >"$out/$name.log" 2>&1
fi
code=$?
node "$here/suite-summary.mjs" "$name" "$out/$name.json" --exit="$code" "$out/$name-compare.jsonl" >"$out/$name.summary.txt"
summary=$?
grep -v '^PASS ' "$out/$name.summary.txt"
echo "$name: vitest exit $code"
[ "$code" -eq 0 ] && [ "$summary" -eq 0 ]
