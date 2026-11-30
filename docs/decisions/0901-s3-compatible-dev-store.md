# 0901. S3-compatible store for dev, CI and the prod-like stack: Versity S3 Gateway

Status: Accepted (2026-11-28, O1)

## Context
Production keeps snapshots in an S3-compatible bucket (ADR 0010, persistence.md). S1's S3 client (SigV4, no new dependency) needs a real S3 endpoint in dev, in CI (with `LINORA_REQUIRE_S3=1`, so S3 tests fail instead of skipping) and in `docker-compose.prod.yml`. The obvious choice, MinIO, is no longer usable: as of 2026-11, `minio/minio` on Docker Hub refuses every tag ("denied"), and `quay.io/minio/minio` requires authentication. MinIO stopped publishing community images in late 2025. Only a frozen third-party rebuild (`bitnamilegacy/minio:2025.7.23`) remains, with known unpatched CVEs.

## Decision
Use **Versity S3 Gateway** (`versity/versitygw`, Apache-2.0, Go), pinned to `v1.11.0`, with its posix backend: buckets are directories and objects are files.
- Dev: service `s3` in `docker-compose.yml`. It listens on `127.0.0.1:9000`, region `us-east-1`, root key `linora` with `${LINORA_DEV_S3_PASSWORD:-linoradevsecret}`, path-style addressing, volume `s3data`, and health at `GET /health`. Start it with `npm run s3:up`.
- CI: the same image as a GitHub Actions service container. It is configured entirely through env (`VGW_BACKEND=posix`, `VGW_BACKEND_ARG=/tmp`), which matters because service containers cannot take a command.
- Prod-like stack: a service `s3` plus a one-shot `s3-init` that creates the bucket `linora-blobs`. S3 bucket names need at least 3 characters.
- Verified with curl `--aws-sigv4`: create bucket, put, get, ListObjectsV2, delete object, delete bucket, and a bad signature gets 403. Idle RSS is 15 MiB.

Production uses any S3-compatible service (deploy.md). The gateway is a stand-in for dev and test, not a recommendation for production storage.

## Alternatives
- **`bitnamilegacy/minio`:** frozen, carries CVEs, and the name says legacy.
- **Garage:** needs an init step to assign a layout and create keys before the first request, so there's no fixed root key.
- **SeaweedFS:** heavier, and needs an S3 config file for credentials.
- **RustFS:** MinIO-compatible env, but the image is 139 MB against versitygw's 37 MB.
- **LocalStack:** a much larger footprint, and S3 is only one of its many services.

## Consequences
- Small behaviour differences from MinIO are possible. The client must stick to the core S3 API: SigV4 auth, path-style URLs, single-part PUT/GET/DELETE and ListObjectsV2.
- The health path is `/health`, not `/minio/health/live`.
- If MinIO publishes again, switching is just an image and env change.
