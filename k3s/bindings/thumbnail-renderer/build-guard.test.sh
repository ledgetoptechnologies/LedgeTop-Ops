#!/usr/bin/env bash
# Regression test: build.sh must refuse an archive-changing .git/info/attributes when run from the
# repository root AND from a nested directory (git -C ROOT rev-parse --git-path answers relative to ROOT).
#   bash k3s/bindings/thumbnail-renderer/build-guard.test.sh   (from stream B, k3s/runtime/build-guard.test.sh)
set -euo pipefail
BUILD=${BUILD:-$(cd "$(dirname "$0")" && pwd)/build.sh}
REPO=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
T=$(mktemp -d); trap 'rm -rf "${T:?}"' EXIT
git clone -q --shared --no-checkout "$REPO" "$T/c"
mkdir -p "$T/c/nested/deeper" "$T/bin" "$T/c/.git/info"
printf '#!/bin/sh\nexit 0\n' > "$T/bin/docker"; chmod +x "$T/bin/docker" # never reached a real build
echo 'README.md export-ignore' > "$T/c/.git/info/attributes"
fail=0
for cwd in "$T/c" "$T/c/nested/deeper"; do
  if (cd "$cwd" && PATH="$T/bin:$PATH" bash "$BUILD" "$T/out" HEAD) > "$T/log" 2>&1; then
    echo "FAIL: build.sh passed the guard from ${cwd#"$T"/}"; fail=1
  elif grep -q 'refusing to build: .*info/attributes' "$T/log"; then
    echo "ok: refused from ${cwd#"$T"/}"
  else
    echo "FAIL: build.sh failed for another reason from ${cwd#"$T"/}:"; cat "$T/log"; fail=1
  fi
done
exit $fail
