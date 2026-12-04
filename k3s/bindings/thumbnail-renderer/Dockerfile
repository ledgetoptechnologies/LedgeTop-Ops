# Build with: sh k3s/bindings/thumbnail-renderer/build.sh <out-dir> [<commit>] (OCI tarball; same commit, same digests).
# Same base and packages as apps/operations/containers/thumbnail-renderer, plus an HTTP server in
# place of the Cloudflare Container exec() calls. The base is pinned by digest and apt reads a dated
# snapshot.debian.org, so a rebuild installs the same package versions.
FROM node:22-bookworm-slim@sha256:d649c27dae7ba0137b3cef5dd75baa422c08dc3d9e3fc0c23dfb172dc3cc6436

ARG DEBIAN_SNAPSHOT=20261201T000000Z
ARG SOURCE_DATE_EPOCH
# Plain http: slim has no CA bundle; apt still verifies the archive signatures. Snapshot Release
# files are past their Valid-Until, hence Check-Valid-Until=false. SOURCE_DATE_EPOCH pins useradd's
# password-change date; the logs and caches removed last are files apt stamps with the build time.
RUN printf 'Types: deb\nURIs: http://snapshot.debian.org/archive/debian/%s\nSuites: bookworm bookworm-updates\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\n\nTypes: deb\nURIs: http://snapshot.debian.org/archive/debian-security/%s\nSuites: bookworm-security\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\n' \
    "$DEBIAN_SNAPSHOT" "$DEBIAN_SNAPSHOT" > /etc/apt/sources.list.d/debian.sources \
  && apt-get -o Acquire::Check-Valid-Until=false update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    libvips-tools \
    poppler-utils \
    webp \
    ffmpeg \
    tini \
  && useradd --system --uid 10001 --create-home --home-dir /home/renderer renderer \
  && rm -rf /var/lib/apt/lists/* /var/cache/apt/*.bin /var/log/apt /var/log/dpkg.log /var/log/alternatives.log \
    /var/cache/ldconfig/aux-cache /var/lib/dpkg/*-old /var/cache/debconf/*-old

WORKDIR /app
# --chmod fixes the layer's file modes, whatever umask the build context was extracted with.
COPY --chown=root:root --chmod=0555 apps/operations/containers/thumbnail-renderer/render-thumbnail.mjs /app/render-thumbnail.mjs
COPY --chown=root:root --chmod=0555 k3s/bindings/thumbnail-renderer/server.mjs /app/server.mjs

USER 10001:10001
ENV HOME=/home/renderer \
    TMPDIR=/tmp/ltds-renderer \
    RENDER_ROOT=/tmp/ltds-renderer \
    VIPS_CONCURRENCY=2 \
    MALLOC_ARENA_MAX=2 \
    PORT=8080
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "/app/server.mjs"]
