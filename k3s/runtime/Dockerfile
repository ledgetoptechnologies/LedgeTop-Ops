# syntax=docker/dockerfile:1.29@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# Build context: a `git archive` of one pinned commit (see build.sh), never a working tree.
# This folder arrives as the separate `runtime` context, so editing it does not rebuild the apps.
# Targets:
#   workers  workerd + the three Ops Workers (ledgetop-ops, ledgetop-clients, ledgetop-ops-sync)
#   standin  D1 + rate-limit stand-in (staging only, until streams A and C land)
ARG NODE_IMAGE=node:24.16.0-bookworm-slim@sha256:2c87ef9bd3c6a3bd4b472b4bec2ce9d16354b0c574f736c476489d09f560a203
ARG RUNTIME_IMAGE=gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f

FROM ${NODE_IMAGE} AS build
ARG SOURCE_DATE_EPOCH
ENV SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH} npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false
WORKDIR /src
COPY . .
# Lockfile installs; each app builds exactly as its production deploy does.
RUN --mount=type=cache,target=/root/.npm \
    set -e; for app in ops-sync client operations; do (cd apps/$app && npm ci --loglevel=error && npm run build); done
COPY --from=runtime . /runtime
# Stream C's k3s/bindings (PR #900), a separate pinned context: its adapters are compiled into the image.
COPY --from=bindings . /bindings
RUN node /runtime/gen-config.mjs --src /src --bindings /bindings --out /out \
 && mkdir /bin-out && cp apps/operations/node_modules/@cloudflare/workerd-linux-64/bin/workerd /bin-out/workerd \
 && /bin-out/workerd --version \
 && find /out -type d -exec chmod 0755 {} + && find /out -type f -exec chmod 0644 {} + && chmod 0755 /bin-out/workerd
# Fixed modes above and in standin-files: context modes depend on the client (Windows vs Linux, umask) and
# copyFileSync keeps them, so no context mode may reach a final layer.

FROM ${RUNTIME_IMAGE} AS workers
COPY --from=build /bin-out/workerd /usr/local/bin/workerd
COPY --from=build /out /srv/ltds
USER nonroot
# 8080 ledgetop-ops, 8081 ledgetop-clients, 8082 ledgetop-ops-sync
EXPOSE 8080 8081 8082
# Override with args, e.g. ["-ed1-ops=rqlite-adapter:4001", "/srv/ltds/workerd.capnp"]; options go before the file.
ENTRYPOINT ["/usr/local/bin/workerd", "serve"]
CMD ["/srv/ltds/workerd.capnp"]

FROM ${NODE_IMAGE} AS standin-files
COPY --from=runtime standin/server.mjs /s/app/
COPY apps/operations/migrations /s/migrations/ops
COPY apps/client/migrations /s/migrations/delivery
RUN find /s -type d -exec chmod 0755 {} + && find /s -type f -exec chmod 0644 {} +

FROM ${NODE_IMAGE} AS standin
WORKDIR /app
COPY --from=standin-files /s/app/ ./
COPY --from=standin-files /s/migrations /migrations
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 8787
CMD ["node", "server.mjs"]
