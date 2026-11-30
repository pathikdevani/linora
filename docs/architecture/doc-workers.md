# Doc workers and compactor (`apps/docworker`)

Owner: WP-G. ADRs 0021 (topology), 0010 (persistence), 0019 (sequenced apply), 0101 (tombstones), 0304 (query proxy), 0701-0703 (this tier). Contracts: `DocCore`, `DocQueries` in `shared/src/doc-api.ts`; query routes and schemas in `shared/src/api.ts`; `ServiceTokenClaims` in `shared/src/auth-token.ts`.

## Purpose
Every server-side read that needs a full document runs here: API queries (summary, outline, nodes, search, changes), MCP reads, PNG/SVG render, and compaction. The realtime tier never loads a document.

## Current (wave 2)
- Both modes are implemented and tested against Postgres, the real API (proxy end to end) and the real realtime tier (live follow, kill + restart).
- Queries use WP-A's `docQueries` (find, outline, summary, toSvg) from `@linorahq/doc`. This app adds only HTTP shaping, auth, caching, freshness, the changes log and PNG encoding.

```
apps/docworker/src/
  main.ts              --mode=worker|compactor, config, metrics/health port, RSS guard, drain (exit 75 = restart me)
  config.ts            LINORA_DOCWORKER_* / LINORA_COMPACTOR_* env
  store.ts, blob.ts    snapshot reads (blob store or PG chunks, inflated into one exactly sized buffer), journal cursor, snapshot blob keys
  materialize.ts       snapshot + journal -> Doc, shared by worker and compactor (origin 'sequenced', doc.seq = row seq)
  changes.ts           per-page change ring + journal fallback
  worker/              server.ts (routes, svc-token auth, freshness), cache.ts (LRU), page.ts (cached page), follow.ts (realtime)
  queries/             handlers.ts, format.ts (rows, outline text), render.ts (resvg), regex.ts (ReDoS guard), provider.ts
  compactor/           compactor.ts (loop), compact.ts (one page), writes.ts (snapshots, leases, retention), cleanup.ts
```

## Doc worker (`--mode=worker`)
- **Placement and auth.**
  - Two pools of processes on a private interface (`LINORA_DOCWORKER_HOST`, default 127.0.0.1): regular workers and an optional large-memory pool for big pages (ADR 0706). The API picks the worker by rendezvous hash of pageId within a pool (ADR 0304), so a page stays warm in one worker.
  - Every request needs a service token with `svc === 'api'` whose `fid` equals the path's fileId, checked before any body read or DB access: 401 for missing/forged/expired/user tokens, 403 for another service or file.
- **Materialize on demand.**
  - Newest snapshot (blob store or PG chunks) + journal tail -> `Doc` with the change feed on.
  - Every response carries `X-Linora-Seq`.
- **Freshness** (ADR 0701).
  - Cached pages follow live batches as hidden read-only realtime subscribers: one socket per file, up to 16 rooms, service token `svc: 'docworker'`.
  - A page that is not live (follower down, disabled, room full) catches up from the journal at most every 250 ms per request.
  - `minSeq`: wait for the follower (<= 500 ms), then a journal catch-up, then wait out the rest of 2 s. Still short -> `503 unavailable` + `Retry-After: 1`.
- **LRU with a hard cap** (ADR 0701).
  - Accounted bytes = sum of `doc.bytes()` + change-ring bytes + reservations of loads in flight. They never exceed `LINORA_DOCWORKER_MAX_BYTES` (default 2 GiB).
  - A load is admitted after evicting LRU pages for its estimate (2.5x raw snapshot bytes), then re-measured.
  - A page larger than the cap answers `503` with the internal header `x-linora-page-too-large`. The API sends such pages to the large-memory pool (`LINORA_DOCWORKER_LARGE_URLS`): by estimated size up front, or by retrying once after this 503 (ADR 0706). The estimate formula (`estimatePageBytes`, server-common) is shared with the API.
  - The process exits with code 75 when RSS exceeds `LINORA_DOCWORKER_RSS_LIMIT` (default 1.5x cap + 256 MiB; fragmentation guard).
- **Change log.**
  - A ring per cached page of (seq, client, created, changed, deleted ids) from the doc's change feed: exact, including whole deleted subtrees. At most 4,096 batches / 64K ids.
  - Older ranges are read from the journal (op targets only: a DELETE lists its roots).
  - `since` older than the kept journal -> 400 `fields.since`.
  - `changes` has no `minSeq`, so each call reads the durable journal head (one PK index lookup) and catches up to it: every acknowledged batch is included.
- **Queries** (ADR 0702).
  - Shapes agreed with WP-F: rows in JSON-op form (`propsFromJson` round-trips), f32 values as the shortest round-tripping decimal, non-applicable fields null, unknown ids as `[id, null...]`.
  - `nodes/get` pages at 10,000 rows with an opaque pre-order cursor.
  - Outline text `<indent><id> <type> "<name>" x,y wxh [+N: ...]`; on the first page a root with hidden children gets a trailing `  [+N: ...]` line.
  - `nameRegex` runs only on V8's linear engine and sees the first 256 chars of each name. `checkRegex` delegates to packages/doc's `checkNameRegex` (the same rule find() applies); anything else is 400 (ADR 0704, SR-01).
  - Search has a time budget (`LINORA_DOCWORKER_FIND_BUDGET_MS`, 100 ms). When it runs out the answer is `truncated: true` with a `nextCursor` that resumes the scan (`total` is then a lower bound).
- **Wall-clock guard** (ADR 0704).
  - The synchronous work of every query (summary, outline, nodes/get, nodes/search, render's toSvg) runs under a `vm` timeout of `LINORA_DOCWORKER_QUERY_TIMEOUT_MS` (2 s). V8 preempts it, the worker answers 503 + `Retry-After: 5` and counts `linora_docworker_query_timeouts_total{route}`. `changes` checks the same deadline between journal batches.
  - The page stays cached, because queries never write to the Doc.
  - About 0.12 ms per query.
  - The guard's vm context is created before the linear-regex V8 flag is set; a vm context created after it crashes V8, so the worker creates no others.
  - Render: `toSvg` (WP-A culls off-region and sub-pixel nodes, caps at 200K elements) -> resvg on a libuv thread.
    - Bundled Inter TTFs, no system fonts.
    - Longest side <= `maxSize` (default 768), upscaling <= 4x.
    - One render at a time plus a queue of 4, then 503; 5 s budget, then 503; SVG > 32 MB -> 400.

## Compactor (`--mode=compactor`)
- **Process.** Separate processes, never in the realtime process. One job at a time.
- **Claims** (ADR 0703).
  - One SQL statement inserts or steals an expired `compaction_leases` row for the qualifying page with the largest `tail_bytes`.
  - Qualifies when live, file live, `tail_ops >= 20,000`, `tail_bytes >= 4 MiB`, or the first journal row after `snapshot_seq` older than 10 minutes. The age rule also catches closed rooms.
  - Delete rule (ADR 0312): also qualifies when `tail_deletes > 0` (accepted DELETE ops in the tail), the snapshot has `>= LINORA_COMPACTOR_DELETE_MIN_NODES` nodes, `last_op_at` is older than `LINORA_COMPACTOR_DELETE_QUIET_S` and the newest snapshot is older than max(`LINORA_COMPACTOR_DELETE_INTERVAL_S`, node count x `LINORA_COMPACTOR_DELETE_INTERVAL_US_PER_NODE` µs). That keeps delete-driven jobs to about 10% of one compactor per page. A DELETE removes whole subtrees: 6 ops (26 KB) once emptied a 660K-node page, which otherwise waited 10 minutes while every open decoded the old snapshot.
  - The pages row is locked only for that statement (`SKIP LOCKED`). The lease is renewed every `leaseS/3` while the job runs.
- **Job.**
  1. Newest snapshot + **tombstones of its structure section** (`loadTombstones`, ADR 0101 carry-forward) + journal rows up to the head at start, in seq order.
  2. Canonical snapshot + structure section, sha256, gzip (libuv threads).
  3. Blob files written atomically (structure first, then snapshot), then one transaction: `page_snapshots` row (or PG chunks when `LINORA_SNAPSHOT_STORE=pg`) + `pages.snapshot_seq/node_count` + `tail_ops/tail_bytes/tail_deletes -= compacted` (exact, signed), applied only if `snapshot_seq` still equals the job's base. Otherwise the job lost a race: rollback, and its blob files are removed. Quiet pages (nothing after the snapshot, newest row > 60 s old) get their counters set to 0 (ADR 0705).
  4. Retention: 3 newest + newest per UTC day for 30 days; blob files of dropped rows removed; journal rows at or below the oldest kept snapshot and older than 7 days deleted.
  5. Release the lease.
- **Memory.**
  - Pages above `(LINORA_COMPACTOR_MAX_BYTES - 128 MiB) / 400 B` nodes are never claimed. A large-memory compactor (bigger cap, `LINORA_COMPACTOR_MIN_NODES` set) takes them (ADR 0706).
  - The process exits (code 75) after `LINORA_COMPACTOR_MAX_JOBS` jobs (default 500) or when RSS passes the cap.
- **Cleanup** (one compactor at a time, advisory lock, bounded batches, every `LINORA_COMPACTOR_CLEANUP_MS`):
  - journal rows and snapshots (+ blobs) of pages or files deleted more than 30 days ago;
  - expired sessions.

## Running
- `npm run dev:docworker`: port 8790, metrics 9466.
- `npm run dev:compactor`: metrics 9467.

Both need `DATABASE_URL` and `LINORA_BLOB_DIR` (shared with the API and realtime). In production each connects as its own tier role (`linora_docworker` read-only, `linora_compactor`; ADR 0310). The worker also needs token keys for `svc:api` (verify) and `svc:docworker` (sign): `LINORA_TOKEN_KEYS_SVC_API` + `LINORA_TOKEN_KEYS_SVC_DOCWORKER`, or the dev master `LINORA_TOKEN_KEYS`. It never holds the user-token key. The API needs `LINORA_DOCWORKER_URLS=http://127.0.0.1:8790`.

| Env | Default | Meaning |
|---|---|---|
| `LINORA_DOCWORKER_HOST` / `LINORA_DOCWORKER_PORT` / `LINORA_DOCWORKER_METRICS_PORT` | 127.0.0.1 / 8790 / 9466 | private bind; 0 = ephemeral, metrics -1 = off |
| `LINORA_DOCWORKER_MAX_BYTES` | 2 GiB | LRU cap |
| `LINORA_DOCWORKER_RSS_LIMIT` | 1.5 x cap + 256 MiB | exit-75 guard |
| `LINORA_DOCWORKER_DB_POOL` | 4 | Postgres connections |
| `LINORA_DOCWORKER_FIND_BUDGET_MS` | 100 | time budget of one search walk (then truncated + cursor) |
| `LINORA_DOCWORKER_QUERY_TIMEOUT_MS` | 2000 | wall-clock guard per query (503); 0 = off; must exceed the find budget |
| `LINORA_REALTIME_INTERNAL_URL` (else `LINORA_REALTIME_URL`) | unset | live follow; unset = journal catch-up only |
| `LINORA_COMPACTOR_MAX_BYTES` / `LINORA_COMPACTOR_MAX_JOBS` | 2 GiB / 500 | memory cap, jobs per process |
| `LINORA_COMPACTOR_MIN_NODES` | 0 | claim only pages with at least this many nodes (large-memory compactors) |
| `LINORA_DOCWORKER_RASTER_RSS_LIMIT` | 512 MiB | RSS cap of the PNG rasterizer child (SR-08) |
| `LINORA_DOCWORKER_METRICS_HOST` / `LINORA_COMPACTOR_METRICS_HOST` | 127.0.0.1 | metrics bind address (SR-18) |
| `LINORA_SNAPSHOT_STORE` | blob | `blob` (the blob store) or `pg` (chunks) |
| `LINORA_BLOB_STORE` + `LINORA_S3_*` | local | `local` (LINORA_BLOB_DIR) or `s3` (S3-compatible bucket; ADR 0308) |
| `LINORA_COMPACTOR_TAIL_OPS` / `_TAIL_BYTES` / `_TAIL_AGE_S` | 20000 / 4 MiB / 600 | thresholds |
| `LINORA_COMPACTOR_DELETE_MIN_NODES` / `_DELETE_QUIET_S` / `_DELETE_INTERVAL_S` / `_DELETE_INTERVAL_US_PER_NODE` | 20000 / 2 / 5 / 15 | delete rule (ADR 0312): snapshot node floor, seconds without ops, minimum age of the newest snapshot = max(interval, nodes x µs/node) |
| `LINORA_COMPACTOR_POLL_MS` / `_LEASE_S` / `_CLEANUP_MS` / `_ID` | 2000 / 120 / 600000 / random | loop knobs |
| `LINORA_COMPACTOR_METRICS_PORT` | 9467 | |

## Measured (M4 Pro; `npm run bench -w @linorahq/docworker`; `generateSite(4000)` = 662,191 nodes, raw snapshot 35.6 MiB, gzip 5.9 MiB)
- **Compaction**, each in a fresh process:
  - Empty snapshot + 4,000 CREATE_BULK rows: 1.60 s, peak RSS 513 MB.
  - 662K snapshot + 20,000-op tail: 1.18 s, peak RSS 456 MB. Phases: load 340 / replay 30 / encode 331 / gzip 430 / save 21 ms.
  - Content hash equals the in-memory replay in both cases.
- **Cold materialization** (snapshot + 2,000-op tail) via HTTP: 339 ms. The cached page's `doc.bytes()` is 52 MiB (82.8 B/node incl. 17 MB text).
- **Warm p99** (HTTP, single client, 200 runs):
  - summary 5.5 ms; outline (depth 2, 200) 13.5 ms
  - search: name 16.8 ms, regex 18.3 ms, region 25.4 ms, types 12.1 ms, text 31.8 ms
  - getNodes 100 ids 1.9 ms; frame subtree with all fields 3.9 ms; changes 2.6 ms
  - PNG render of one frame at 512 px: ~120 ms
- **Worker RSS:** 142 MB idle, 283 MB with the page cached, 372 MB max under 8-way concurrent load (120 req/s mixed incl. render). About 25 MB of each figure is Node's .ts type stripping (PLAN follow-up: ship compiled JS).
- **Outline size with MCP defaults:** 201 lines / 13.4K chars. With maxNodes 100 (the MCP's default call): 101 lines / 6.6K chars (~1,840 tokens).
- **Recovery after a realtime kill + restart:** live again in ~320 ms (`test/follow.test.ts`).

## Acceptance (WP-G)
- Compaction equivalence: met.
  - Two-step == one-step == reference replay (content hash and structure bytes) on random 3-client pages with every op kind (`test/compaction.test.ts`).
  - Content hash == in-memory replay at 662K nodes (bench).
- 662K-node page: compaction 1.2-1.6 s (< 5 s), peak RSS 456-513 MB (< 600 MB); outline/search p99 <= 31.8 ms warm (< 50 ms); cold materialization 339 ms (< 1.5 s): met.
- LRU never exceeds the cap (accounted bytes and peak asserted while cycling 6 pages through a 2.5-page cap): met. Workers recover after a realtime restart (resubscribe + catch-up): met.
