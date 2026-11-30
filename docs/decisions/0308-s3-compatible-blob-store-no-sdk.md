# 0308. S3-compatible blob store without an SDK (SigV4 on node:crypto)

Status: Accepted (2026-11-28). Implements the PLAN follow-up "S3-compatible blob client" for [0010](0010-persistence-snapshots-journal.md). Hosting stays cloud-agnostic (wave-3 default): AWS S3, MinIO, Versity, R2, Ceph and the GCS XML API all speak this protocol.

## Context
Snapshots went to a local directory (`LINORA_BLOB_DIR`), which ties every tier to one host's disk. Production needs an S3-compatible bucket. Every reader (API snapshot route, doc workers, compactor, realtime's structure loads) must use the same three-call interface, and no new dependency is allowed. The AWS SDK alone would add tens of MB and a large transitive tree.

## Decision
- **One interface in `@linorahq/server-common` (`blob/`)**, shared by every tier:
  - `read(key) -> Readable`: emits `'ready'` when open; fails with `BlobNotFound` (`ENOENT`).
  - `write(key, parts)`: atomic.
  - `remove(key)`: missing keys are fine.

  `createBlobStore(cfg.server.blob)` picks `LocalBlobStore` (temp + fsync + rename) or `S3BlobStore`. Both refuse keys outside `[A-Za-z0-9._-]` segments (no `..`, no absolute paths, at most 1024 chars).
- **Config:** `LINORA_BLOB_STORE=local|s3` (default local).
  - `LINORA_S3_ENDPOINT` (default `https://s3.<region>.amazonaws.com`), `LINORA_S3_REGION` (us-east-1), `LINORA_S3_BUCKET`.
  - Credentials are secrets, from env only: `LINORA_S3_ACCESS_KEY_ID`, `LINORA_S3_SECRET_ACCESS_KEY`, optional `LINORA_S3_SESSION_TOKEN`.
  - `LINORA_S3_FORCE_PATH_STYLE` (default on when an endpoint is given), `LINORA_S3_PREFIX`, `LINORA_S3_PART_SIZE` (8 MiB), `LINORA_S3_MULTIPART_THRESHOLD` (16 MiB).
- **SigV4** with node:crypto. The signing key is cached per day, region and secret. The payload SHA-256 is always signed, so the store verifies integrity; no `UNSIGNED-PAYLOAD`.
- **Writes** stream the given in-memory parts into the request with backpressure, never concatenated.
  - Up to the threshold: one PUT.
  - Above it: multipart. Parts are subarray views across the inputs, 4 in flight, each signed and retried. A failed upload is aborted, and an error document in a 200 Complete response is detected.
- **Reads:** a lazy GET with a 64 KiB high-water mark and pause/resume backpressure.
  - Failures before the first byte are retried.
  - A connection lost mid-body resumes with `Range: bytes=<n>-` and `If-Match: <etag>`, so the object cannot change underneath.
- **Retries:** network errors, 5xx, 429 and SlowDown/InternalError/RequestTimeout, with full-jitter exponential backoff (4 attempts). One keep-alive agent per store (32 sockets). 30 s socket timeout.

## Alternatives
- **AWS SDK v3:** a large dependency tree and memory per process; not allowed (no new deps).
- **Presigned redirects for snapshot downloads:** they offload bandwidth from the API, but need bucket CORS and `Content-Encoding` object metadata. Possible later; the API streams today.
- **UNSIGNED-PAYLOAD:** saves one SHA-256 pass (about 1 GB/s), but loses the store-side integrity check.

## Consequences
- Tiers on different hosts share snapshots. The API, doc workers and compactor use the store now. Realtime's structure-section read switches to `readBlob(createBlobStore(cfg.server.blob), key, cap)` (R1).
- Measured against Versity on the dev machine: a 15 MiB multipart write took 71 ms and its read 56 ms. The API's memory per S3 download is bounded by the 64 KiB stream buffer plus the socket buffers.
- Tests:
  - `packages/server-common/test/sigv4.test.ts`: the four worked examples from the AWS S3 docs.
  - `blob.test.ts`, against a fault-injecting fake that verifies every signature: 500s, dropped connections, two mid-body cuts (resumed), a failing multipart part (retried), a permanently failing part (aborted). Also a real S3-compatible store with a per-run bucket.
  - `apps/docworker/test/s3-e2e.test.ts`: compactor -> bucket -> doc worker -> API snapshot route, byte-identical; a missing blob gives 503.
- `LINORA_REQUIRE_S3=1` (CI) turns a missing or unreachable store into failures, like `LINORA_REQUIRE_DB` (ADR 0309).
