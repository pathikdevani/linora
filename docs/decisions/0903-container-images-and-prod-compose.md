# 0903. Container images and the prod-like stack

Status: Accepted (2026-11-28, O1). Extended by [0905](0905-lan-mode-prod-like-stack.md) (LAN mode).

## Context
Hosting is cloud-agnostic (PLAN wave 3): every tier ships as a Docker image. The images must be small, run as non-root, have healthchecks, and carry only each tier's runtime dependencies. uWebSockets.js ships glibc-only binaries for 5 platforms x 3 Node ABIs (90 MB). A local stack shaped like production is needed to try the product and to smoke-test images in CI.

## Decision
**One multi-target `deploy/Dockerfile`** (targets `api`, `realtime`, `docworker`, `mcp`, `web`), built from the repo root. Its build context is filtered by `deploy/Dockerfile.dockerignore`.
- Stages:
  - `manifests`: package.json files and the lockfile only, so npm layers stay cached until dependencies change;
  - `deps`: `npm ci --ignore-scripts`; only fsevents has an install script;
  - `build-server`: `deploy/build.mjs` (ADR 0902);
  - `build-web`: `vite build`, then gzip text assets for nginx `gzip_static`;
  - `prod-deps-<tier>`: `npm ci --omit=dev --workspace=@linorahq/<tier>`, then drop `.d.ts`, `.map`, `.md` and the `@linorahq` links. realtime also keeps only `uws_linux_<arch>_<abi>.node`.
- Server runtime: `gcr.io/distroless/nodejs26-debian13:nonroot`. It's glibc, which uWS needs, and has no shell or package manager. It runs as uid 65532 with `NODE_ENV=production` (SR-17).
  - Layout: `/app` holds dist plus that tier's node_modules; `/data/blobs` is owned by nonroot for the local blob fallback.
  - Start: `CMD ["--no-strip-types", "apps/<tier>/src/main.js"]`.
  - Healthcheck: `deploy/healthcheck.mjs <tier>` (node:http to the tier's `/healthz`, 2 s timeout).
- The doc workers and the compactor share one image; the compactor runs `--mode=compactor` and is checked with `healthcheck.mjs compactor`.
- Web: `nginxinc/nginx-unprivileged` (uid 101, :8080) serving the Vite build. Every header is set at server level from a template (SR-11):
  - CSP: `default-src 'self'; script-src 'self'; style-src 'self'; connect-src ${LINORA_WEB_CONNECT_SRC}; frame-ancestors 'none'; ...`;
  - X-Frame-Options DENY, nosniff, `Referrer-Policy: no-referrer`, Permissions-Policy, COOP, and HSTS (`LINORA_WEB_HSTS`);
  - caching: `/assets/*` for good (hashed names); `index.html` revalidates on every load.
- Build-time CA for TLS-intercepting proxies: an optional BuildKit secret `extra_ca`, never baked into a layer.

**`docker-compose.prod.yml`** (`npm run prod:env` once, then `prod:up` and `prod:down`):
- Services: Postgres 18, versitygw S3 (ADR 0901) and `s3-init`, `db-roles` (`deploy/postgres/roles.sql`, SR-07), `migrate` (owner role, compiled migrate.js), realtime, api, docworker, compactor and `compactor-large` (ADR 0706, 0311), mcp, web, and an nginx `edge` (`deploy/nginx/edge.conf`).
- The edge is the only published port (127.0.0.1). It routes `/v1/realtime` to realtime, hashing on `?file`; `/v1/*` to the api; `/mcp` to mcp; everything else to web.
- Least privilege:
  - each tier has its own DB login and only the token keyrings it needs (no master key; generated into the gitignored `.env.prod`);
  - containers are `read_only`, `cap_drop: ALL` and `no-new-privileges`;
  - `internal` is an `internal: true` network holding Postgres, S3, doc workers, the compactor and every metrics port, so the edge cannot reach them (SR-18);
  - the edge network has a pinned subnet, which `LINORA_TRUSTED_PROXIES` trusts for X-Forwarded-For.
- `mem_limit` per tier is sized from the measured RSS. Logs rotate (json-file, 3 x 10 MB).

## Alternatives
- **One Dockerfile per app** (apps/*/Dockerfile): duplicates the build stages, and those dirs belong to other packages.
- **`node:26-alpine`:** uWS has no musl build.
- **`node:26-trixie-slim` runtime:** similar size, but adds a shell and npm to the attack surface.
- **nginx as root, or Caddy:** the unprivileged image is smaller and non-root, and `gzip_static` covers precompression.
- **MinIO:** no longer pullable (ADR 0901).

## Consequences
- Measured 2026-11-28 on arm64: each server image is ~61-63 MB compressed, of which our layers are 3-20 MB on the shared distroless base; web is 23.5 MB. Production idle RSS in the image: api 69.5 MiB.
- Base images are pinned by tag. Production pipelines should pin digests and refresh them on a schedule.
- The distroless Node patch version (26.13) can run ahead of the build stage's (26.4); the native ABI (147) is the same across Node 26.
- `deploy/smoke.mjs` checks a running stack end to end (headers, auth, ops through realtime, doc-worker queries and render, snapshot, WebSocket via the edge, MCP), and CI runs it.
