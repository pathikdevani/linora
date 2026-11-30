# 0304. Query proxy: rendezvous hashing and short-lived service tokens

Status: Accepted (2026-11-27). Implements the API side of [0021](0021-service-topology.md) for the doc-worker tier (WP-G, wave 2). Contract: `ServiceTokenClaims.svc = 'api'`.

## Context
Queries need full documents, so doc workers answer them. They must keep a page warm in one worker, accept only internal callers, and trust the API's authorization decision. The worker tier does not exist in wave 1.

## Decision
- **Authorization:** the API runs the full pipeline (authn, `files:read`, viewer role, tenant), schema-validates the query, and checks that the page belongs to the file.
- **Worker choice:** the worker is picked by rendezvous (highest random weight) hashing of pageId over `LINORA_DOCWORKER_URLS`. Ownership is stable, and adding a worker moves about 1/N of the pages.
- **Forwarding:**
  - The public path, query string and JSON body go through unchanged, with `Authorization: Bearer <svc token>`.
  - The svc token is `{typ:'svc', v:1, svc:'api', fid, iat, exp: iat+60}`, HMAC-signed with `LINORA_TOKEN_KEYS` and minted per request, only after authorization passed.
  - Workers accept only `svc === 'api'` and check `fid` against the path.
  - Status, body (JSON, PNG or SVG), `Retry-After`, `X-Linora-Seq`, `ETag` and `Cache-Control` stream back without buffering. Timeout 10 s.
- **Until the tier is deployed:** with no worker configured, the routes answer `503 unavailable` ("query tier (doc workers) is not deployed yet") with `Retry-After`.

## Alternatives
- **Shared static secret (`LINORA_INTERNAL_TOKEN`):** no expiry, no rotation, not bound to a file.
- **mTLS:** heavier; later per security.md.
- **Modulo hashing:** reshuffles every page when a worker is added.

## Consequences
WP-G implements `GET|POST /v1/files/:fileId/pages/:pageId/<query>` with the public query schemas, verifies the svc token, and handles `minSeq` (503 + Retry-After). No new secret is needed.
