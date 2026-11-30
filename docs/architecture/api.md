# Public API and API service (`apps/api`)

Owner: WP-C. ADRs 0022 (API-first), 0011 (auth), 0023 (security), 0021 (topology), 0301-0305 (service design). Contracts: `shared/src/api.ts` (route table + schemas), `schema.ts`, `auth-token.ts`, realtime half in `messages.ts`/`codec.ts`. Generated spec: [`docs/api/openapi.json`](../api/openapi.json).

## Current (wave 1)
Every route in `API` is implemented.
- Auth, sessions, PATs, projects, members, audit, files, pages and snapshots are complete against Postgres.
- Op forwarding and clientId allocation run through WP-B's realtime tier in writer mode. They are tested end to end against `apps/realtime` and against a protocol-level peer for error paths.
- Query routes proxy to doc workers and answer `503 unavailable` until the wave-2 tier exists (`LINORA_DOCWORKER_URLS` empty).
- Document helpers come from `@linorahq/doc/json`, `/keys` and `/empty`, through `src/doc-interop.ts`.

## The API
One versioned surface, `/v1`, used by the web app, the MCP adapter, scripts and future integrations alike.

| Area | Routes (see `API` in `shared/src/api.ts`) | Tier |
|---|---|---|
| Auth | signup, login, logout, me, realtimeToken | api |
| Sessions | listSessions, revokeSession, revokeOtherSessions (browser session only; ADR 0307) | api |
| Tokens | listTokens, createToken (scopes, project allow-list, expiry), revokeToken | api |
| Projects & members | list/create/update/delete project, list/add/update/remove member, listAudit | api |
| Files & pages | list/create/get/update/delete file, allocClientId, create/update/delete page | api |
| Content | snapshot (gzip binary), applyOps (JSON or `application/vnd.linora.ops`) | api / realtime |
| Queries | summary, outline, getNodes, searchNodes, changes, render (PNG/SVG) | docworker |
| Realtime | WS `/v1/realtime?file=` : ops, ACK verdicts, broadcasts, presence | realtime |

Conventions:
- JSON bodies are validated against the route schema (unknown fields rejected), plus `format: uuid|email`.
- Errors are `ApiError` with stable codes. `fields` maps JSON paths to messages.
- Node ids are `"client:counter"`. Query results are paged with opaque cursors, field selection, depth limits, and `minSeq` for read-your-writes. Timestamps are ISO-8601.
- OpenAPI 3.1 is generated into `docs/api/openapi.json` by `tools/gen-openapi.mjs` (`--check` fails when stale; `apps/api/test/openapi.test.ts` runs it). Each operation carries `x-linora-scope`, `x-linora-role` and `x-linora-tier`.

### Client rules (web app, MCP, scripts)
- **Browser session:** `linora_session` cookie (HttpOnly, SameSite=Lax, 30-day sliding; `__Host-linora_session` + Secure in production). The variant is chosen per request from `Host`: in production, only a host listed in `LINORA_COOKIE_INSECURE_ORIGINS` (plain-HTTP LAN origins, where browsers drop Secure cookies) gets `linora_session` without Secure, and only that host reads it (ADR 0905).
  - Every non-GET request needs `X-CSRF-Token` and an allowed `Origin` (`LINORA_ALLOWED_ORIGINS`, or same origin as `Host`).
  - The token comes in the `X-CSRF-Token` response header of signup, login and `GET /v1/me`, and in the readable `linora_csrf` cookie.
  - JSON bodies must be `Content-Type: application/json`.
- **PAT:** `Authorization: Bearer linora_pat_...`. An Authorization header always wins over cookies. PATs cannot call `logout`, token routes or session routes (`SESSION_ONLY`), so a leaked PAT cannot mint others or sign its owner out. A PAT with a project allow-list cannot create projects.
- **Visibility:**
  - A non-member, a deleted resource, or a PAT whose allow-list excludes the project all get `404`.
  - A member below the route's role, or a PAT without the scope, gets `403`.
  - Any malformed id in a path is `404`.
- **Ops over HTTP:**
  - Without a `clientGrant`, the batch runs in the API's own id space (SET/DELETE only; CREATEs would be `foreign_id`).
  - Creating nodes requires `POST .../client-ids` first. Then send `clientGrant` with a strictly increasing `clientSeq`; `clientSeq` without a grant (or a grant without it) is `400`.
  - Resending the same (grant, clientSeq) returns the original verdicts.
  - After `503 busy` / `429` on clientSeq k, resend k and every later batch, in order (realtime ordering rule).
  - Binary bodies carry the grant and seq in `X-Linora-Client-Grant` / `X-Linora-Client-Seq`.
- **Snapshot:** `ETag: "pageId:seq"`, `X-Linora-Seq`, `Content-Encoding: gzip`, `Cache-Control: private, no-cache` (the URL serves the newest seq, so copies are revalidated; ADR 0311); `If-None-Match` gives `304`.

## The op pipeline (one, whatever the transport)
`POST /v1/files/:fileId/pages/:pageId/ops`:
1. **Authenticate** (session + CSRF, or PAT) and **authorize** (`files:write` scope, editor role on the file's project). The page must belong to the file (cached page -> file map).
2. Convert JSON ops to the binary op list (`@linorahq/doc/json` + the shared codec); a binary body is passed through byte for byte.
3. Submit over a pooled internal realtime connection to the owning instance (ADR 0303).
   - The connection is authenticated with a realtime token minted **for the calling user**: same claims as a browser token; `kind: 'agent'` and `scp` for PATs.
   - It subscribes pages with `mode: 'write'`: no tail, broadcasts or presence, invisible to peers.
4. The realtime gateway runs the same stages as for any socket: role/scope, `ScanBatch`, owner `StructIndex.check`, sequence, journal, broadcast.
5. Respond with `{seq, applied, rejected: [{index, reason, hint}]}` after the ACK.
   - `reason` is the `Reject` name (`NODE_MISSING`, ...). `hint` is an op-aware fix suggestion from `@linorahq/doc/json`, the same text the MCP shows.
   - Realtime errors map to HTTP: busy -> 503 + Retry-After, rate_limited -> 429, read_only -> 403, protocol_error -> 400, too_large -> 413.

## Service internals
```
apps/api/src/
  main.ts            process entry: config (refuses to start without secrets), /v1 server, metrics + health port, drain
  server.ts          createApi: App wiring, node:http server, security/CORS headers, error mapping, timers
  router.ts          route table -> matcher; pipeline: CORS -> IP limit -> authn -> session-only -> CSRF ->
                     user/PAT limits -> scope -> tenant/role -> body/query limits + schema -> handler
  context.ts         App (deps), Ctx (per request), authorize() (tenant isolation)
  config.ts          API env (ports, origins, cookies, limits, realtime/doc-worker URLs)
  http.ts            HttpError, cookies, bounded body reader + process-wide body budget, query coercion
  access.ts          membership/file/page caches (TTL, invalidated by linora_auth)
  ratelimit.ts       token buckets + global sync (RateSync), in-flight gate, TTL cache (bounded)
  events.ts          NOTIFY senders (in-transaction) + linora_auth listener (cache invalidation)
  audit.ts           audit_log writes, rate-aggregated login failures
  doc-interop.ts     the only @linorahq/doc bridge: JSON -> op list, page keys, empty snapshot, reject names/hints
  auth/              password.ts (argon2id, capped), credentials.ts (sessions, PATs, caches),
                     realtime-token.ts (claims + minting)
  routes/            auth, sessions (list/revoke own), tokens, projects (+members, audit), files (+pages)
  content/           snapshot.ts (streaming), ops.ts (applyOps), realtime-link.ts (writer-mode WS pool)
  queries/           routes.ts (proxy handlers), docworker.ts (rendezvous hash, svc token, streaming)
```
- **Stateless:** any number of replicas behind the LB. Per-replica caches (ADR 0301), invalidated on every replica by `linora_auth` (LISTEN). A LISTEN reconnect clears them. The API also applies its own events locally right after commit.
  - Sessions and PATs: 30 s TTL.
  - Memberships (`user|project` -> role, including "not a member"), file -> project, page -> file: 30 s TTL.
  - Sizes are bounded by `LINORA_API_CACHE_MAX` (50k entries each).
- **Writes kept off the request path:**
  - Session sliding expiry is written at most once per hour per session.
  - PAT `last_used_at` is flushed in one UPDATE every 30 s.
  - Login failures are aggregated per (email, IP) per minute.
- **Rate limits** (token buckets, **global across replicas**, `LINORA_API_RATE_*`; ADR 0306):
  - Each replica takes from local buckets (19 ns, no I/O) and syncs the touched keys with `api_rate_buckets` (UNLOGGED) in one statement every `LINORA_API_RATE_SYNC_MS` (250). Overshoot is bounded by one tick and repaid as debt. If Postgres fails, limits fall back to per replica. `LINORA_API_RATE_STORE=local` disables the sync.
  - Client address: the socket peer, or the right-most untrusted X-Forwarded-For hop when the peer is in `LINORA_TRUSTED_PROXIES` (IPs/CIDRs: the edge, the hosted MCP). IP keys bucket IPv6 by /64 (SR-06, SR-10).
  - IP 100/s, burst 200. User 50/s, burst 100, shared by all of the user's sessions and PATs. PAT 50/s, burst 100.
  - signup/login: 10 burst, then 1 per 6 s per IP.
  - Failed logins (SR-13): 10, then 1 per minute per (account, client /64), plus 100 per hour per account from anywhere (only failures count).
  - Full bucket maps refuse new keys instead of evicting depleted buckets.
  - addMember lookups by email: 1/s, burst 30 per user (`LINORA_API_RATE_MEMBER_LOOKUP_*`; SR-19 enumeration).
- **Sign-up** (SR-21): `LINORA_SIGNUP=open|invite`. The default is invite in production and open in dev/test. Invite admits only `LINORA_SIGNUP_ALLOWLIST` entries (exact addresses or `@domain`), checked before any account lookup.
- **Rejected binary batches** over 256 KiB are not decoded for op-aware hints (reason-only hints, SR-14).
  - nodes/search (SR-01, ADR 0704): 5/s, burst 20 per user (`LINORA_API_RATE_SEARCH_*`), plus at most 1 search in flight per user and 4 per IP on each replica (`LINORA_API_SEARCH_USER_INFLIGHT`, `LINORA_API_SEARCH_IP_INFLIGHT`); 429 + Retry-After beyond.
- **Body limits:**
  - Default 16 KiB. signup/login 4 KiB. getNodes 512 KiB. applyOps 8 MiB JSON / 4 MiB binary. Bodies on routes that take none are ignored up to 1 KiB.
  - A process-wide budget (`LINORA_API_BODY_BUDGET`, 64 MiB) bounds buffered bodies over 64 KiB; when it is full, requests get `503`.
  - After a `413`, a declared body up to 8 MiB is drained (not buffered) so clients see the response; larger or undeclared bodies close the connection.
- **argon2id:** at most `LINORA_ARGON2_CONCURRENCY` (default 2) hashes at once (64 MiB each), queue bounded (`LINORA_ARGON2_QUEUE`), then `503`. Unknown accounts run a dummy verify so timing does not reveal them. Weaker hashes are re-hashed on login.
- **HTTP server:** headers timeout 10 s, request timeout 30 s, keep-alive 5 s, 16 KiB headers.
- **Response headers:**
  - Every response: `nosniff`, `CSP default-src 'none'; frame-ancestors 'none'`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `CORP same-site`; HSTS in production.
  - JSON responses: `Cache-Control: no-store`.
- **Files and pages:**
  - Creating a file inserts the file, a first page and the empty canonical snapshot (seq 0, PG chunks) in one transaction. Every new page gets the same empty snapshot (ADR 0305).
  - Page create, rename, reorder and delete lock the file row, update the rows, and `NOTIFY linora_file` (`pages_changed`); realtime pushes `file_event`. File rename sends `file_renamed`.
  - File deletion, project deletion and membership changes `NOTIFY linora_auth`.
- **Snapshot streaming:**
  - Blobs stream from the blob store (local directory or S3-compatible bucket, `LINORA_BLOB_STORE`; ADR 0308) through a 64 KiB buffer with backpressure. A missing blob is 503.
  - PG chunks are read in 128 KiB `substring` slices (STORAGE EXTERNAL); the next slice is fetched only after the socket drains.
  - Invalid blob keys (anything outside `[A-Za-z0-9._-]` segments) are refused by the store.
- **Queries:**
  - Pages whose estimated load is at least `LINORA_DOCWORKER_LARGE_PAGE_BYTES` (1 GiB) go to the large-memory pool `LINORA_DOCWORKER_LARGE_URLS`. So does a page a regular worker refused as too large: it is retried once and remembered for 10 min (ADR 0706).
  - The proxy picks the doc worker by rendezvous hash of pageId. It authenticates with a 60 s HMAC service token `{typ:'svc', svc:'api', fid}` (ADR 0304).
  - It forwards the public path, query and body unchanged, and streams status, body, `Retry-After` and `X-Linora-Seq` back. Timeout 10 s.
- **Metrics:** `LINORA_API_METRICS_PORT` (default 9465) serves `/metrics` and `/healthz`, kept off the public port.
  - `linora_api_request_ms{route}` histograms and `linora_api_responses_total{class}`.
  - Process RSS, heap and CPU; pooled realtime links; body budget in use.

Token keys (ADR 0310): the API holds `rt` (user realtime tokens) and `svc:api` (doc-worker calls): `LINORA_TOKEN_KEYS_RT` + `LINORA_TOKEN_KEYS_SVC_API`, or the dev master `LINORA_TOKEN_KEYS`. Database: the `linora_api` role.

Env: `LINORA_API_PORT` (8787), `LINORA_API_HOST`, `LINORA_ALLOWED_ORIGINS` (normalised like an Origin header: lower-case, no default port), `LINORA_COOKIE_SECURE`, `LINORA_COOKIE_INSECURE_ORIGINS` (plain-HTTP, non-loopback origins that are also allowed; ADR 0905), `LINORA_REALTIME_URL` (public base in `RealtimeTokenRes.url`), `LINORA_REALTIME_SAME_ORIGIN` (1 = a token requested from an allowed origin carries that origin's own ws(s) URL; others get `LINORA_REALTIME_URL`; ADR 0905), `LINORA_REALTIME_INTERNAL_URL` (default = public), `LINORA_DOCWORKER_URLS`, `LINORA_DOCWORKER_LARGE_URLS`, `LINORA_DOCWORKER_LARGE_PAGE_BYTES` (1 GiB), `LINORA_TRUSTED_PROXIES` (IPs/CIDRs whose X-Forwarded-For is honoured), `LINORA_API_RATE_STORE` (pg), `LINORA_API_RATE_SYNC_MS` (250), `LINORA_API_DB_POOL` (16), `LINORA_API_RATE_{IP,USER,TOKEN}_{PER_SEC,BURST}`, `LINORA_API_AUTH_BURST`, `LINORA_ARGON2_CONCURRENCY`, `LINORA_ARGON2_QUEUE`, `LINORA_API_BODY_BUDGET`, `LINORA_API_CACHE_TTL_MS`, `LINORA_API_CACHE_MAX`, `LINORA_API_METRICS_PORT`.

## How it protects the targets
- **Hot reads:** 0-2 indexed queries per request. Membership and credentials are cached, with prepared statements and no per-request writes.
- **Memory:** bounded caches, buckets, body budget and argon2 slots. Snapshot downloads hold under 1 MiB each.
- **CPU:** ~0.2 ms of API CPU per metadata request (measured: 17-20% of one core at 1k RPS).

## Acceptance (WP-C)
- `docs/api/openapi.json` is generated and current. Every route has auth, scope and role, and a test for 401/403/404 (foreign tenant): `test/tenancy.test.ts` walks the whole route table.
- Auth flows:
  - argon2id hashes and cookie flags.
  - CSRF enforced on every mutating route.
  - PAT scopes and project allow-lists enforced.
  - Revocation reaches every API replica in < 1 s (tested). It closes realtime sockets minted from the credential: 14 ms end to end with WP-B's tier (`test/pipeline.test.ts`).
- HTTP op batches produce the same verdicts as the WS path for the same ops. `test/pipeline.test.ts` runs `apps/realtime` and sends one batch both ways; it covers 7 different rejection reasons, identical on both paths.
- p99 < 20 ms for metadata routes at 1k RPS on one instance. Measured with `npm run bench -w @linorahq/api`: p99 5.6 ms, p50 2.3 ms, 0 errors (median of 3 runs, M4 Pro, API and Postgres on one machine).
- Snapshot streaming uses <= 1 MiB of memory per concurrent download. Measured over 64 slow downloads of 8 MiB: 0.6-0.7 MiB RSS and 0.4-0.5 MiB ArrayBuffers per download.
