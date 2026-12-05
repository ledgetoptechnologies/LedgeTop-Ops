#!/usr/bin/env bash
# Dry run of step 5 with fake node clock files and a stub kubectl: a failing clock gate must refuse the deploy
# (non-zero exit, kubectl never called); a passing gate must run exactly `kubectl apply -k <deploy>/staging`.
#   bash k3s/deploy/apply-staging.test.sh
set -uo pipefail
APPLY=$(cd "$(dirname "$0")" && pwd)/apply-staging.sh
T=$(mktemp -d); trap 'rm -rf "${T:?}"' EXIT
mkdir -p "$T/bin"
printf '#!/bin/sh\necho "$*" >> "%s/kubectl.calls"\nexit "${KUBECTL_EXIT:-0}"\n' "$T" > "$T/bin/kubectl"
# Fake reader, called as: <reader> <node> cat <file>. Missing node file = unreadable.
printf '#!/bin/sh\n[ -f "%s/$1.prom" ] && cat "%s/$1.prom"\n' "$T" "$T" > "$T/read.sh"
chmod +x "$T/bin/kubectl" "$T/read.sh"
prom() { # node synced source_offset [age_s] [read_ok]
  printf 'ltops_clock_read_ok %s\nltops_clock_synced %s\nltops_clock_source_offset_seconds %s\nltops_clock_updated_timestamp_seconds %s\n' "${5:-1}" "$2" "$3" $(( $(date +%s) - ${4:-10} )) > "$T/$1.prom"; }
fail=0
run() { # name expected_exit expect_kubectl(yes|no)
  rm -f "$T/kubectl.calls"
  PATH="$T/bin:$PATH" CLOCK_GATE_NODES="prod1 prod2 prod3" CLOCK_GATE_READ="sh $T/read.sh" bash "$APPLY" > "$T/out" 2>&1; rc=$?
  called=no; [ -f "$T/kubectl.calls" ] && called=yes
  if [ "$rc" = "$2" ] && [ "$called" = "$3" ]; then echo "ok: $1 (exit $rc, kubectl $called)"
  else echo "FAIL: $1: exit $rc (want $2), kubectl $called (want $3)"; cat "$T/out"; fail=1; fi
}
good() { prom prod1 1 0.0001; prom prod2 1 -0.0049; prom prod3 1 0.0012; }
good;                                   run "all nodes within 5 ms: apply runs" 0 yes
grep -qx "apply -k $(dirname "$APPLY")/staging" "$T/kubectl.calls" || { echo "FAIL: unexpected kubectl args: $(cat "$T/kubectl.calls")"; fail=1; }
good; prom prod2 1 0.0051;              run "prod2 offset 5.1 ms: refused" 1 no
good; prom prod3 0 0.0001;              run "prod3 unsynchronised: refused" 1 no
good; prom prod1 1 0.0001 600;          run "prod1 metrics stale (600 s): refused" 1 no
good; rm "$T/prod2.prom";               run "prod2 unreadable: refused" 1 no
good; prom prod3 1 0.0001 10 0;         run "prod3 chrony query failed (read_ok 0, UNKNOWN): refused" 1 no
good; sed -i /read_ok/d "$T/prod1.prom"; run "prod1 read_ok missing (UNKNOWN): refused" 1 no
good; echo "ltops_clock_source_offset_seconds 0.0001" >> "$T/prod2.prom"; run "prod2 duplicate offset line (ambiguous): refused" 1 no
good; KUBECTL_EXIT=3 run "gate passes but kubectl apply fails: exit passes through" 3 yes
exit $fail
