# 0303. HTTP op batches and clientIds through pooled writer-mode realtime connections

Status: Accepted (2026-11-27). Implements [0022](0022-api-first.md) "one op pipeline"; protocol field `ClientSubscribe.mode` agreed with WP-B.

## Context
`POST .../ops` must give exactly the WebSocket verdicts, so it has to run the realtime gateway's own stages. `POST .../client-ids` must allocate from the same per-file blocks the realtime owners manage (`files.next_client_id` is realtime-owned, ADR 0021). The API is stateless and must not leak connections or block on a refused batch.

## Decision
- **Connection setup:** the API connects to the realtime tier with the public protocol (`linora.v1, linora-rt.<token>`). The token is minted for the calling user, with the same claims as `POST /v1/realtime/token`; `kind: 'agent'` and `scp` for PATs. Pages are subscribed with `mode: 'write'`: no tail, no broadcasts or presence, invisible to peers. The server answers `subscribed` + `synced` at once and then only ACKs or errors.
- **Pooling:** per (credential, file, clientId grant); idle connections close after 10 s; at most 1,000 connections per replica (LRU among idle).
  - **allocClientId:** opens a connection without a grant and returns `welcome{clientId, clientGrant}`. The connection stays pooled under that grant, so the caller's next batch reuses it.
  - **Grant-less batches:** go through a per-(credential, file) default connection whose clientId and clientSeq counter belong to the API (no CREATEs possible).
- **Idempotency is per clientId:**
  - `clientGrant` requires `clientSeq`, and `clientSeq` requires `clientGrant`. Mixing caller and API sequence numbers on one clientId could make dedupe drop a batch.
  - The same (grant, clientSeq) returns the original ACK.
- **Ordering rule:** after `busy`/`rate_limited` on clientSeq k, realtime refuses later batches of that clientId until k is resent. Callers with their own grant must resend k and the batches after it. The API's default connection is dropped instead, abandoning its clientId, so it can never stay blocked.
- **Error mapping:** busy -> 503 + Retry-After, rate_limited -> 429, read_only -> 403, protocol_error -> 400, too_large -> 413. A closed connection or a timeout -> 503; resending with the same clientSeq is safe.
- **Defense in depth:** the API checks that the page belongs to the file before forwarding. The realtime owner checks again.

## Alternatives
- **API writes `page_ops` itself:** a second validation path and sequencer. Rejected by ADR 0019/0022.
- **A private internal RPC:** a second protocol to secure and keep in sync.
- **Live subscriptions for the API socket:** every broadcast of busy pages would be fanned out to the API for nothing.

## Consequences
HTTP and WS share every validation stage by construction (verified end to end against `apps/realtime`: identical verdicts for 7 rejection reasons). A burst of HTTP batches costs one connection per (credential, file) per replica. Each allocated clientId keeps its own connection for 10 s.
