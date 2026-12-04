#!/bin/sh
# Builds rqpin.so for the rqlite image (Alpine, musl, x86_64) into k3s/d1-rqlite/ext/build/.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$here/build"
MSYS_NO_PATHCONV=1 docker run --rm -v "$here:/src" alpine:3.22 sh -c \
  'apk add --no-cache gcc musl-dev sqlite-dev >/dev/null && gcc -O2 -Wall -Wextra -fPIC -shared -Wl,-z,nodelete /src/rqpin.c -o /src/build/rqpin.so && sha256sum /src/build/rqpin.so'
