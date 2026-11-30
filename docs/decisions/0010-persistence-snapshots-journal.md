# 0010. Persistence: snapshots + structure sections + op journal, compacted out of process

Status: Accepted (2026-11-27, revised for ADRs 0019-0021). Compaction triggers extended by [0312](0312-compact-after-deletes.md) (deletes on large snapshots); the room-close trigger below is not implemented (the age rule covers closed rooms).

## Decision
- **Journal** `page_ops`: one row per accepted batch (`page_id, seq, client_id, client_seq, user_id, rules_version, ops bytea`). Written by each room-owner thread with **COPY (binary)** for all its rooms at most every `GROUP_COMMIT_MS` (10 ms) or 1 MiB, over one dedicated connection per owner. ACK and broadcast only after the commit.
- **Expected writes:** design peak ~40k rows/s at 100k connections (20k active editors x 2 batches/s; ADR 0020), typical 5-10k rows/s, in ~200 COPY statements/s per instance; ~10-16 MB/s journal + WAL at peak.
- **Loss window:** zero for acknowledged ops. Batches waiting for the next commit (<= ~10-20 ms) are lost if the server crashes, but their authors still hold them as pending and resend after reconnect (dedupe by clientId/clientSeq), so data is lost only if author and server die within the same ~20 ms.
- **Backpressure:** if commit latency > 200 ms or an owner's backlog > 64 MiB, new batches get `busy` + `retryAfterMs`. Clients keep editing locally; collaborators see updates late, nothing is dropped.
- **Snapshots:** canonical columnar page encoding, gzip-compressed, plus a separate **structure section** (sorted ids, parent slots, kinds: 13 B/node raw) for the realtime structural index. Both are immutable files in the blob store (`pages/<pageId>/<seq>.snap.gz`, `.struct.gz`; S3-compatible in production, a local directory in dev) with metadata in `page_snapshots`. Postgres keeps a chunked copy (`page_snapshot_chunks`, 1 MiB chunks) as a fallback if no blob store is configured.
- **Load path:** `GET .../snapshot` streams the blob with `Content-Encoding: gzip` (browser inflates natively; `ETag = pageId:seq`; revalidated on every load, since the URL serves the newest seq: ADR 0311), from a separate read pool. Then WS subscribe with `sinceSeq`. Tails come from the owner's in-memory ring (<= 256 KB/room), else from Postgres (one read per room, shared by all waiting subscribers).
- **Compaction** in separate compactor processes (never in the realtime process): claim a page with `FOR UPDATE SKIP LOCKED` when its tail exceeds 20,000 ops or 4 MiB or 10 minutes of age, or when its room closes with a non-empty tail; stream snapshot + journal into a `DocCore` under a hard memory cap; write snapshot + structure; update `pages.snapshot_seq` and `node_count`; exit after N jobs or when RSS exceeds the cap.
- **Retention:** last 3 snapshots + one per day for 30 days (version history later); journal rows older than the oldest kept snapshot and older than 7 days are deleted (reconnect dedupe window).
- **Pools:** realtime 1 connection per owner thread + 1 LISTEN; API service 10-20 (behind PgBouncer when replicated); doc workers 2-4; compactor 1 each. Never one connection per user.

## Alternatives
Row per node (millions of rows, write amplification), snapshot per change, journal-only (unbounded load time), zstd (browsers cannot inflate it via Content-Encoding everywhere; the `codec` column allows a later switch), write-behind with ack-before-commit (lower latency, but acknowledged edits could be lost).

## Consequences
Estimated sizes: ~15-20 B/node gzipped for snapshots (682K nodes ~12 MB), ~7 B/node for structure sections. Postgres stores mainly the journal; snapshots live in the blob store.
