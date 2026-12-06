#!/usr/bin/env bash
# check-env-allowlist.py --secrets on made-up names and values (never a real Secret). PYTHON as for dry-run-staging.sh.
set -uo pipefail
CHECK=$(cd "$(dirname "$0")" && pwd)/check-env-allowlist.py
T=$(mktemp -d); trap 'rm -rf "${T:?}"' EXIT
printf 'ALPHA_KEY\nBETA_KEY\n' > "$T/names"
hex=$(printf 'a%.0s' $(seq 64))
fail=0
run() { # name expected_exit env-file-content
  printf '%b' "$3" > "$T/env"
  out=$("${PYTHON:-python3}" -I "$CHECK" --secrets "$T/names" "$T/env" 2>&1); rc=$?
  if [ "$rc" != "$2" ]; then echo "FAIL: $1: exit $rc (want $2): $out"; fail=1
  elif grep -q "$hex\|not-hex-secret" <<<"$out"; then echo "FAIL: $1: printed a value"; fail=1
  else echo "ok: $1 (exit $rc)"; fi
}
run "exact names, synthetic 32-byte hex values" 0 "ALPHA_KEY=$hex\nBETA_KEY=$hex\n"
run "a value that is not 32-byte hex: refused, value not printed" 1 "ALPHA_KEY=not-hex-secret\nBETA_KEY=$hex\n"
run "a name the image does not use: refused" 1 "ALPHA_KEY=$hex\nBETA_KEY=$hex\nGAMMA_KEY=$hex\n"
run "a missing name: refused" 1 "ALPHA_KEY=$hex\n"
run "a name set twice: refused" 1 "ALPHA_KEY=$hex\nALPHA_KEY=$hex\nBETA_KEY=$hex\n"
exit $fail
