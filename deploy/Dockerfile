# syntax=docker/dockerfile:1.7
# Linora images: one Dockerfile, one target per tier (ADR 0903). Build from the repo root:
#   docker build -f deploy/Dockerfile --target api -t linora/api .
# Targets: api, realtime, docworker (worker and compactor: --mode=worker|compactor), mcp, web; edge and db-roles
# for docker-compose.prod.yml.
# docker-compose.prod.yml builds all of them. Behind a TLS-intercepting proxy, pass its root CA as a secret:
#   docker build --secret id=extra_ca,src=/path/ca.pem ...      (compose: LINORA_BUILD_CA=/path/ca.pem)
#
# Server images: distroless Node 26 (glibc, which uWebSockets.js needs; no shell or package manager), user
# nonroot (65532), compiled JS from deploy/build.mjs (no TypeScript at runtime, ADR 0902), and only that tier's
# production dependencies. Web image: unprivileged nginx serving the Vite build, precompressed.

ARG NODE_VERSION=26.4.0
ARG RUNTIME=gcr.io/distroless/nodejs26-debian13:nonroot
ARG NGINX=nginxinc/nginx-unprivileged:1.29-alpine
ARG POSTGRES=postgres:18-alpine

# ---- manifests: package.json files, the lockfile and .npmrc only, so the npm layers below stay cached until a
# dependency changes (this stage reruns on any source change, but its output is identical).
FROM node:${NODE_VERSION}-trixie-slim AS manifests
WORKDIR /src
COPY . .
RUN mkdir /out && cp package.json package-lock.json .npmrc /out/ \
 && for p in shared packages/* apps/*; do mkdir -p "/out/$p" && cp "$p/package.json" "/out/$p/"; done

# ---- deps: every dependency, dev included, for the builds. Only fsevents (macOS) has an install script.
FROM node:${NODE_VERSION}-trixie-slim AS deps
WORKDIR /src
COPY --from=manifests /out/ ./
RUN --mount=type=cache,target=/root/.npm,sharing=locked --mount=type=secret,id=extra_ca \
    if [ -s /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    npm ci --ignore-scripts --no-audit --no-fund

# ---- build-server: tsc 7 emit -> dist/ with package manifests, @linorahq links, migrations and fonts.
FROM deps AS build-server
COPY . .
RUN node deploy/build.mjs && mkdir -p /out-data/blobs

# ---- build-web: Vite production build; text assets also gzipped for nginx gzip_static (no per-request CPU).
FROM deps AS build-web
COPY . .
RUN cd apps/web && ../../node_modules/.bin/vite build \
 && find dist -type f \( -name '*.js' -o -name '*.css' -o -name '*.html' -o -name '*.svg' -o -name '*.json' \) -size +1k -exec gzip -9 -k -n {} +

# ---- prod-deps-<tier>: one workspace's runtime dependencies (npm ci -w, --omit=dev), without @linorahq links
# (dist/ brings its own) and without type declarations, maps and docs.
FROM node:${NODE_VERSION}-trixie-slim AS prod-deps
WORKDIR /src
COPY --from=manifests /out/ ./
COPY --chmod=755 <<'EOF' /usr/local/bin/install-prod-deps
#!/bin/sh
# install-prod-deps <workspace>: npm ci of that workspace's runtime dependencies, then drop what Node never loads.
set -eu
if [ -s /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi
npm ci --omit=dev --ignore-scripts --no-audit --no-fund --workspace="$1"
rm -rf node_modules/@linorahq node_modules/.package-lock.json
find node_modules -type f \( -name '*.ts' -o -name '*.mts' -o -name '*.cts' -o -name '*.map' -o -name '*.md' \) -delete
EOF

FROM prod-deps AS prod-deps-api
RUN --mount=type=cache,target=/root/.npm,sharing=locked --mount=type=secret,id=extra_ca install-prod-deps @linorahq/api

# uWebSockets.js ships binaries for 5 platforms x 3 Node ABIs (90 MB); keep the one this image runs.
FROM prod-deps AS prod-deps-realtime
RUN --mount=type=cache,target=/root/.npm,sharing=locked --mount=type=secret,id=extra_ca install-prod-deps @linorahq/realtime \
 && node -e "const fs=require('node:fs'),d='node_modules/uWebSockets.js',keep='uws_linux_'+process.arch+'_'+process.versions.modules+'.node';if(!fs.existsSync(d+'/'+keep))throw new Error('missing '+keep);for(const f of fs.readdirSync(d))if(f.endsWith('.node')&&f!==keep)fs.rmSync(d+'/'+f)"

FROM prod-deps AS prod-deps-docworker
RUN --mount=type=cache,target=/root/.npm,sharing=locked --mount=type=secret,id=extra_ca install-prod-deps @linorahq/docworker

FROM prod-deps AS prod-deps-mcp
RUN --mount=type=cache,target=/root/.npm,sharing=locked --mount=type=secret,id=extra_ca install-prod-deps @linorahq/mcp

# ---- server: shared runtime layer for the four Node tiers.
FROM ${RUNTIME} AS server
WORKDIR /app
# SR-17: production defaults (Secure cookies, HSTS, no default origins, info logs) whatever the orchestrator sets.
ENV NODE_ENV=production
COPY --from=build-server /src/dist/ /app/
COPY deploy/healthcheck.mjs /app/healthcheck.mjs
# Local blob store (LINORA_BLOB_DIR=/data/blobs) until the S3 client is configured; a named volume mounted here
# inherits the nonroot owner.
COPY --from=build-server --chown=65532:65532 /out-data/ /data/
USER 65532:65532

FROM server AS api
COPY --from=prod-deps-api /src/node_modules/ /app/node_modules/
EXPOSE 8787 9465
HEALTHCHECK --interval=30s --timeout=3s --start-period=30s --start-interval=2s --retries=3 CMD ["/nodejs/bin/node", "/app/healthcheck.mjs", "api"]
# --no-strip-types: a stray .ts fails at startup instead of silently loading the TypeScript stripper.
CMD ["--no-strip-types", "apps/api/src/main.js"]

FROM server AS realtime
COPY --from=prod-deps-realtime /src/node_modules/ /app/node_modules/
EXPOSE 8788 9464
HEALTHCHECK --interval=30s --timeout=3s --start-period=30s --start-interval=2s --retries=3 CMD ["/nodejs/bin/node", "/app/healthcheck.mjs", "realtime"]
CMD ["--no-strip-types", "apps/realtime/src/main.js"]

# Doc workers and the compactor are one image: CMD --mode=worker (default) or --mode=compactor. The
# compactor's healthcheck argument is "compactor" (docker-compose.prod.yml overrides it).
FROM server AS docworker
COPY --from=prod-deps-docworker /src/node_modules/ /app/node_modules/
EXPOSE 8790 9466 9467
HEALTHCHECK --interval=30s --timeout=3s --start-period=30s --start-interval=2s --retries=3 CMD ["/nodejs/bin/node", "/app/healthcheck.mjs", "docworker"]
CMD ["--no-strip-types", "apps/docworker/src/main.js", "--mode=worker"]

FROM server AS mcp
COPY --from=prod-deps-mcp /src/node_modules/ /app/node_modules/
ENV LINORA_MCP_TRANSPORT=http
EXPOSE 8789
HEALTHCHECK --interval=30s --timeout=3s --start-period=30s --start-interval=2s --retries=3 CMD ["/nodejs/bin/node", "/app/healthcheck.mjs", "mcp"]
CMD ["--no-strip-types", "apps/mcp/src/main.js"]

# ---- edge: the prod-like stack's single-origin proxy (deploy/nginx/edge.conf baked in, so a deployment
# never depends on files outside its images). Production uses a managed LB instead (docs/ops/deploy.md).
FROM ${NGINX} AS edge
ENV NGINX_ENTRYPOINT_WORKER_PROCESSES_AUTOTUNE=1
COPY deploy/nginx/edge.conf /etc/nginx/conf.d/default.conf
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --start-interval=2s --retries=3 CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/healthz"]

# ---- db-roles: psql + deploy/postgres/roles.sql, the one-shot per-tier login setup (SR-07).
FROM ${POSTGRES} AS db-roles
COPY deploy/postgres/roles.sql /roles.sql

# ---- web: static app with the security headers (SR-11), nginx as uid 101 on :8080.
FROM ${NGINX} AS web
# Templated at start by the nginx entrypoint (only LINORA_WEB_* are substituted). LINORA_WEB_CONNECT_SRC must list the
# realtime origin when it is not this origin; LINORA_WEB_HSTS="" drops HSTS (plain-HTTP local stacks only).
ENV NGINX_ENVSUBST_FILTER=^LINORA_WEB_ \
    NGINX_ENTRYPOINT_WORKER_PROCESSES_AUTOTUNE=1 \
    LINORA_WEB_CONNECT_SRC="'self'" \
    LINORA_WEB_HSTS="max-age=63072000; includeSubDomains"
COPY deploy/nginx/web.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build-web /src/apps/web/dist/ /usr/share/nginx/html/
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --start-interval=2s --retries=3 CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/healthz"]
