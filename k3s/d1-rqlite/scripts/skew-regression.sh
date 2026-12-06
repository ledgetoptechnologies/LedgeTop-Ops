#!/bin/sh
# Regression for the two-clocks blocker: the Ops invite-mail joined acceptance test compares a stored write time with a
# read-time 'now'. With rq_pin v4 both come from the app's clock, so it must pass with the app clock 100 ms behind
# AND 100 ms ahead of the rqlite nodes (before v4 it failed ahead). Exit 0 only if both runs PASS.
# Usage: sh k3s/d1-rqlite/scripts/skew-regression.sh <out-dir> <cluster-urls>
set -u
out=$1 urls=$2
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$out" && out=$(cd "$out" && pwd)
cd "$here/../../../apps/operations" || exit 2
preload=$(cd "$here/../test" && pwd)/skew-clock.mjs
case "$preload" in /[a-zA-Z]/*) preload=$(cd "$here/../test" && pwd -W)/skew-clock.mjs ;; esac # Git Bash: Windows path
preload=$(printf %s "${preload#/}" | sed "s/ /%20/g") # a file: URL; NODE_OPTIONS splits on spaces
fail=0
for skew in -100 100; do
  name="skew$skew"
  rm -f "$out/$name.json"
  SKEW_MS=$skew NODE_OPTIONS="--import=file:///$preload" D1_RQLITE_URLS=$urls \
    node node_modules/vitest/vitest.mjs run --config ../../k3s/d1-rqlite/suites/vitest.rqlite.config.mts --reporter=json \
    --outputFile="$out/$name.json" test/client-onboarding-invite-mail-joined-acceptance.test.ts >"$out/$name.log" 2>&1
  code=$?
  node "$here/suite-summary.mjs" "$name" "$out/$name.json" --exit="$code" >"$out/$name.summary.txt" || fail=1
  tail -1 "$out/$name.summary.txt"
done
exit $fail
