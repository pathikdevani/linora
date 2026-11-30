# 0706. Large-page doc-worker pool, routed by estimated page size

Status: Accepted (2026-11-28). Extends [0304](0304-docworker-query-proxy.md) (rendezvous hashing) and [0701](0701-docworker-freshness-and-memory.md) (byte-accounted LRU).

## Context
A doc worker refuses a page whose estimated load (2.5x raw snapshot + 8 B/node) exceeds its `LINORA_DOCWORKER_MAX_BYTES` (2 GiB default) with 503, so pages near the 8M-node limit could not be queried at all. A page that fits but uses most of the cap is almost as bad: loading it evicts every other page of that worker, again and again. Making every worker big would multiply memory for the many small pages.

## Decision
- **Two pools.** `LINORA_DOCWORKER_URLS` (regular) and `LINORA_DOCWORKER_LARGE_URLS` (the same binary with a bigger `LINORA_DOCWORKER_MAX_BYTES`). Rendezvous hashing picks a worker within each pool.
- **One estimate formula** (`estimatePageBytes` in `@linorahq/server-common`), used by both the worker's admission and the API's routing: `2.5 x raw_bytes(newest snapshot) + 8 x node_count + 2.5 x tail_bytes`. Counting the not-yet-compacted journal catches growth since the snapshot.
- **Routing in the API proxy.** When a large pool is configured, the existing page-belongs-to-file query also returns those three inputs (one more PK probe on `page_snapshots`, same round trip). Pages estimated at or above `LINORA_DOCWORKER_LARGE_PAGE_BYTES` go to the large pool. The default 1 GiB is half the regular cap, so one page never fills a regular worker.
- **Fallback.** A regular worker that still refuses a page (the estimate missed) answers 503 with the internal header `x-linora-page-too-large: 1`. The API retries once on the large pool and remembers the page for 10 min (bounded cache, 10k pages), so its next requests go there directly. Without a large pool the 503 passes through. The internal header never reaches clients.
- **Compactors.** A large-memory compactor sets a bigger `LINORA_COMPACTOR_MAX_BYTES` and `LINORA_COMPACTOR_MIN_NODES`, so it claims only the pages regular compactors leave alone (they never claim above `(cap - 128 MiB) / 400 B` nodes).
- **Metrics:** `linora_api_docworker_large_routed_total`, `linora_api_docworker_large_retried_total`, `linora_docworker_page_too_large_total`.

## Alternatives
- **Route only on the worker's 503:** every first request to a large page pays a failed load attempt, and the page keeps evicting a regular worker's cache until it is refused.
- **Bigger caps everywhere:** memory scales with the worst page instead of the working set.
- **Streaming or partial materialization of huge pages:** the right long-term answer for 8M-node pages, but a doc-core change (P4).

## Consequences
- Cost on the query path: one extra index probe in an existing query, and only when a large pool is configured.
- Big pages stay warm in a few big workers, and regular workers keep their cache for everyone else.
- Tests: `apps/api/test/queries.test.ts` covers routing by estimate (snapshot and tail), fallback with retry and memory, pass-through without a pool, and that the header is never exposed. `apps/docworker/test/worker.test.ts` checks the worker's header and counter.
