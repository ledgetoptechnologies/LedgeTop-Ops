#!/bin/sh
# Builds rqpin.so for the rqlite image (Alpine 3.24, musl, SQLite 3.53.4 as in rqlite 10.6.6, x86_64) into k3s/d1-rqlite/ext/build/, then runs the native
# tests (test_rqpin.c) against that exact .so on real SQLite.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$here/build"
MSYS_NO_PATHCONV=1 docker run --rm -v "$here:/src" alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf sh -ec '
  apk add --no-cache gcc musl-dev sqlite-dev >/dev/null
  gcc -O2 -Wall -Wextra -Werror -fPIC -shared -Wl,-z,nodelete -Wl,--build-id=none /src/rqpin.c -o /src/build/rqpin.so
  gcc -O2 -Wall -Wextra /src/test_rqpin.c -lsqlite3 -o /tmp/test_rqpin
  echo "sqlite $(sqlite3 --version 2>/dev/null | cut -c1-6 || true)"; /tmp/test_rqpin /src/build/rqpin.so
  sha256sum /src/build/rqpin.so'
