ARG NODE_RUNTIME_IMAGE=node:22-alpine

FROM ${NODE_RUNTIME_IMAGE} AS deps
WORKDIR /app
COPY src/cmdbdependencies2kafka/package*.json ./
RUN node -e 'const [major,minor] = process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 13)) throw Error("Node >=22.13 required"); require("node:sqlite")' \
 && npm ci --omit=dev

FROM ${NODE_RUNTIME_IMAGE} AS runtime
WORKDIR /app
RUN if ! command -v groupadd >/dev/null || ! command -v useradd >/dev/null; then apk add --no-cache shadow; fi \
 && groupadd --system --gid 10001 appgroup \
 && useradd --system --uid 10001 --gid appgroup --no-create-home --shell /usr/sbin/nologin appuser \
 && mkdir -p /app/state \
 && chown appuser:appgroup /app/state \
 && chmod 0700 /app/state

COPY --from=deps /app/node_modules ./node_modules
COPY src/cmdbdependencies2kafka/package*.json src/cmdbdependencies2kafka/*.mjs ./
COPY deploy/dockerfiles/node-ready.mjs ./scripts/ready.mjs
COPY src/monitoring-ui-api/public/lib/condition-expression.js src/monitoring-ui-api/public/lib/ipv4-set.js /monitoring-ui-api/public/lib/
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080 STATE_DIR=/app/state \
    LOGS_ENABLED=false DEBUG_ENABLED=false DEBUG_LEVEL=Basic
EXPOSE 8080
USER appuser
RUN node --check server.mjs && node -e 'require("kafkajs"); require("node:sqlite")' && test -w /app/state
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD ["node", "/app/scripts/ready.mjs"]
CMD ["node", "server.mjs"]

FROM runtime AS gkm-runtime-canonical
ARG APPLICATION_VERSION
ARG GIT_REVISION
ARG BUILD_PROVENANCE=verified
ARG SOURCE_STATE=clean
USER root
RUN test "$BUILD_PROVENANCE" = verified && test "$SOURCE_STATE" = clean \
 && test "${#GIT_REVISION}" -eq 40 && echo "$GIT_REVISION" | grep -Eq '^[0-9a-fA-F]{40}$' \
 && case "$APPLICATION_VERSION" in [0-9][0-9].[0-9][0-9].[0-9][0-9].[0-9][0-9]) ;; *) exit 1 ;; esac \
 && printf '%s\n' "$APPLICATION_VERSION" > /app/VERSION
ENV APPLICATION_VERSION=$APPLICATION_VERSION GIT_REVISION=$GIT_REVISION \
    BUILD_PROVENANCE=$BUILD_PROVENANCE SOURCE_STATE=$SOURCE_STATE
LABEL org.opencontainers.image.version="$APPLICATION_VERSION" \
    org.opencontainers.image.revision="$GIT_REVISION" \
    org.opencontainers.image.provenance="$BUILD_PROVENANCE" \
    org.opencontainers.image.source-state="$SOURCE_STATE"
USER appuser

FROM runtime AS gkm-runtime
ARG APPLICATION_VERSION=0.0.0.0
ARG GIT_REVISION=unknown
ARG BUILD_PROVENANCE=unverified-local
ARG SOURCE_STATE=dirty-or-unverified
USER root
RUN test "$BUILD_PROVENANCE" = unverified-local && test "$SOURCE_STATE" = dirty-or-unverified \
 && case "$APPLICATION_VERSION" in 0.0.0.0|[0-9][0-9].[0-9][0-9].[0-9][0-9].[0-9][0-9]) ;; *) exit 1 ;; esac \
 && printf '%s\n' "$APPLICATION_VERSION" > /app/VERSION
ENV APPLICATION_VERSION=$APPLICATION_VERSION GIT_REVISION=$GIT_REVISION \
    BUILD_PROVENANCE=$BUILD_PROVENANCE SOURCE_STATE=$SOURCE_STATE
LABEL org.opencontainers.image.version="$APPLICATION_VERSION" \
    org.opencontainers.image.revision="$GIT_REVISION" \
    org.opencontainers.image.provenance="$BUILD_PROVENANCE" \
    org.opencontainers.image.source-state="$SOURCE_STATE"
USER appuser
