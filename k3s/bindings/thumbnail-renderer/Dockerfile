# syntax=docker/dockerfile:1.29@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# Build with: bash k3s/bindings/thumbnail-renderer/build.sh <out-dir> [<commit>] (OCI tarball; same commit, same
# digests on any host). The frontend is pinned above: its version shapes the config history and layers.
# Same base and packages as apps/operations/containers/thumbnail-renderer, plus an HTTP server in
# place of the Cloudflare Container exec() calls. The base is pinned by digest and apt reads a dated
# snapshot.debian.org, so a rebuild installs the same package versions.
FROM node:22-bookworm-slim@sha256:d649c27dae7ba0137b3cef5dd75baa422c08dc3d9e3fc0c23dfb172dc3cc6436

ARG DEBIAN_SNAPSHOT=20261201T000000Z
ARG SOURCE_DATE_EPOCH
# Plain http: slim has no CA bundle; apt still verifies the archive signatures. Snapshot Release
# files are past their Valid-Until, hence Check-Valid-Until=false. SOURCE_DATE_EPOCH pins useradd's
# password-change date; the logs and caches removed last are files apt stamps with the build time
# (fontconfig.log lists stale cache files in the builder filesystem's readdir order).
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
  && install -d -m 0755 -o root -g root /app \
  && rm -rf /var/lib/apt/lists/* /var/cache/apt/*.bin /var/log/apt /var/log/dpkg.log /var/log/alternatives.log /var/log/fontconfig.log \
    /var/cache/ldconfig/aux-cache /var/lib/dpkg/*-old /var/cache/debconf/*-old

WORKDIR /app
# Every final mode is set here (/app 0755 above, files 0555): context modes differ by client (a Windows
# client sends none), so none may reach a layer.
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
