# Build from the repository root:
#   docker build -f k3s/bindings/thumbnail-renderer/Dockerfile .
# Same pinned base and packages as apps/operations/containers/thumbnail-renderer,
# plus an HTTP server in place of the Cloudflare Container exec() calls.
FROM node:22-bookworm-slim@sha256:d649c27dae7ba0137b3cef5dd75baa422c08dc3d9e3fc0c23dfb172dc3cc6436

RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    libvips-tools \
    poppler-utils \
    webp \
    ffmpeg \
    tini \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --system --uid 10001 --create-home --home-dir /home/renderer renderer

WORKDIR /app
COPY --chown=root:root apps/operations/containers/thumbnail-renderer/render-thumbnail.mjs /app/render-thumbnail.mjs
COPY --chown=root:root k3s/bindings/thumbnail-renderer/server.mjs /app/server.mjs
RUN chmod 0555 /app/render-thumbnail.mjs /app/server.mjs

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
