# rqlite 10.6.6 (SQLite 3.53.4) with the rq_pin extension, for ltops-staging (linux/amd64).
# Build from the repository root:  sh k3s/d1-rqlite/staging/build-image.sh
# Every input is pinned: both base images by digest, the compiler packages by version, rq_pin by source commit.
FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS build
RUN apk add --no-cache gcc=15.2.0-r5 binutils=2.45.1-r1 musl-dev=1.2.6-r3 sqlite-dev=3.53.4-r0
COPY ext/rqpin.c ext/test_rqpin.c /src/
# Same flags as ext/build.sh; the native tests run against the exact .so that ships.
RUN gcc -O2 -Wall -Wextra -Werror -fPIC -shared -Wl,-z,nodelete -Wl,--build-id=none /src/rqpin.c -o /src/rqpin.so \
 && gcc -O2 -Wall -Wextra /src/test_rqpin.c -lsqlite3 -o /tmp/test_rqpin && /tmp/test_rqpin /src/rqpin.so \
 && sha256sum /src/rqpin.so  && install -d -m 0555 /out/ext && install -m 0444 /src/rqpin.so /out/ext/rqpin.so

FROM rqlite/rqlite:10.6.6@sha256:e98baaf915dcbb0abb43f6ef0c1ba7c1dc35efb3d0e63ecd42f313f7fecb7f0d
# Root-owned and read-only, alone in /ext (rqlite loads every file there); rqlite copies it into <data dir>/extensions at start (the data volume must allow exec).
COPY --from=build --chown=0:0 /out/ext /ext
COPY --chown=0:0 --chmod=0555 staging/rq-ready.sh /usr/local/bin/rq-ready.sh
ENV CUSTOM_SQLITE_EXTENSIONS_PATH=/ext ENABLE_FK=1
USER 1000:1000
