FROM python:3.14.9-slim-trixie@sha256:b347e2dcbc7f0b6f9fb7182e9da6a187fb10ae715e0692518c1aed0eec94a700 AS base

# Modes and times are set here, inside the build, so the host's file system (Windows or Linux) can't change the digest.
FROM base AS source
ARG SOURCE_DATE_EPOCH
COPY files_sync /out/files_sync
RUN test -n "$SOURCE_DATE_EPOCH" \
 && find /out -type d -exec chmod 0755 {} + \
 && find /out -type f -exec chmod 0644 {} + \
 && find /out -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +

FROM base
# Installed into site-packages: `python -I` never puts the working directory on sys.path.
COPY --from=source /out/files_sync /usr/local/lib/python3.14/site-packages/files_sync
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["python", "-I", "-m", "files_sync"]
CMD ["--config", "/config/files-sync.json"]
