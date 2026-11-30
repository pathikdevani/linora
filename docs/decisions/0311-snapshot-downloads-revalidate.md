# 0311. Snapshot downloads revalidate (no-cache + ETag), and the prod-like stack runs a large compactor

Status: Accepted (2026-11-28). Amends the load path of [0010](0010-persistence-snapshots-journal.md) ("immutable caching") and applies [0706](0706-large-page-docworker-pool.md) to `docker-compose.prod.yml`.

## Context
A user on the prod-like stack saw every reload "sync again": the Layers count climbed to about 6,000 while the pill said "Syncing…", then dropped to 1. The count is the Layers panel's row count (top-level layers while collapsed). It came from the doc as it was rebuilt: an old snapshot with thousands of generated frames, then a journal replay that ended with "Clear canvas" and one new page. Nothing was unsent. Every open repeated the replay, for two reasons:
1. **Stale browser copy.** `GET .../snapshot` names the page, not a seq, so its content changes with each compaction. It was served `Cache-Control: private, max-age=31536000, immutable`. A browser keeps the first copy it gets for a year and never asks again. The client then loads that old seq and replays the whole journal since it on every open. On the throwaway stack the first copy was the empty page (38 B), so each reload replayed 27 MB over the socket. Once retention prunes the journal, the client loops: realtime answers SNAPSHOT_STALE, and the client refetches the same cached copy.
2. **No compactor for big pages.** The stack's only compactor has `LINORA_COMPACTOR_MAX_BYTES` = 256 MiB, so it never claims pages above 335,544 nodes, and the stack had no large-memory compactor. The page's last compaction took it from 308,532 nodes to 463,465, and everything after that (78 rows, 10.6 MB) stayed in the tail for good. `pages.node_count` changes only on compaction, so the page stayed listed at 463,465 nodes even after it shrank to 310.

## Decision
- **The API sends `Cache-Control: private, no-cache`.** The ETag `"pageId:seq"` stays, so an unchanged snapshot costs a 304 with no body.
- **The client fetches with `cache: 'no-cache'`** (`RemoteSyncClient.loadSnapshot`, used for opens and SNAPSHOT_STALE reloads). Browsers that still hold an `immutable` copy from an older server revalidate it instead of using it.
- **`docker-compose.prod.yml` adds `compactor-large`:** `LINORA_COMPACTOR_MAX_BYTES` 3.5 GiB, which covers `MAX_NODES_PER_PAGE`, and `LINORA_COMPACTOR_MIN_NODES` 300,000, below the regular ceiling, so no page size is left between the two. Its memory limit is 4 GiB, and idle RSS is about 75 MiB.

## Alternatives
- **Seq in the URL (`?seq=N`), immutable:** the client would need the seq first (one more round trip on every open). Revalidation costs a 304, and only when the copy is current.
- **Server header only:** copies that browsers already hold stay in use until they expire, a year later.
- **Let the regular compactor take oversized pages after a grace period:** a page that really needs more memory than its container has gets OOM-killed, and the lease is retried forever.
- **Raise the one compactor's cap:** works, but the stack would stop matching the production topology (ADR 0706), where regular compactors stay small.

## Consequences
- Every open makes one conditional request, and a current copy costs a 304. On the throwaway stack, a reload of the repro page went from 646 KB over the socket (or 27 MB with the empty first copy) to 644 B, with no "Syncing…" phase. The stuck page was compacted from seq 8 to 11 (310 nodes) within a second of the large compactor starting.
- Tests: `packages/sync-client/test/connection.test.ts` reopens a page after a compaction and a journal trim, through a browser cache that serves its stored copy unless the request asks to revalidate. It fails without the client change. `apps/api/test/resources.test.ts` asserts the header. `apps/docworker/test/compose-compactors.test.ts` checks that the compose compactors cover every page size up to `MAX_NODES_PER_PAGE` and that each `mem_limit` is above its cap.
- Follow-up: nothing reports a page that no running compactor can claim. A metric or warning for pages whose tail qualifies but which have waited much longer than `LINORA_COMPACTOR_TAIL_AGE_S` would make such a gap visible in other deployments.
