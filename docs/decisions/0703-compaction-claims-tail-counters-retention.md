# 0703. Compaction claims, tail counters, write order and retention

Status: Accepted (2026-11-27). Implements the compactor part of [0010](0010-persistence-snapshots-journal.md); narrow write to `pages.tail_*` (otherwise realtime-owned, [0021](0021-service-topology.md)). **Tail counters amended by [0705](0705-tail-counters-commute-signed-cas-quiet-reconcile.md):** the clamp did not commute with late realtime flushes, and overlapping jobs could double-subtract. Decrements are now exact and signed, saves compare-and-swap on `snapshot_seq`, and quiet pages reconcile to 0. **Qualifying rules extended by [0312](0312-compact-after-deletes.md):** a third counter, `tail_deletes`, and a delete rule for large snapshots.

## Context
ADR 0010 sets the thresholds and retention, but not how a job is claimed without blocking realtime, how the realtime-maintained `tail_ops/tail_bytes` counters are reset, or how readers stay safe while files and rows are written.

## Decision
- **Claim.** One statement inserts a lease, or steals an expired one, for the qualifying page with the largest `tail_bytes`.
  - Qualifying: page and file live, `tail_ops > 0`, and one of: `tail_ops >= 20,000`; `tail_bytes >= 4 MiB`; the first journal row after `snapshot_seq` is older than 10 minutes (a PK lookup; covers idle and closed rooms).
  - The pages row is locked only for that statement (`FOR UPDATE SKIP LOCKED`), so realtime's batched counter updates never wait on a job.
  - The lease is renewed every lease/3. A lost lease abandons the job. Snapshots are canonical, so a duplicate save would be identical anyway and its insert is a no-op.
- **Tail counters.**
  - Realtime adds deltas (`tail_ops += n`). The compactor subtracts exactly what it folded (`greatest(0, tail - compacted)`), so the two writers commute.
  - When a job finds nothing after the snapshot, it zeroes the counters only if `snapshot_seq >= max(page_ops.seq)` in the same statement.
- **Write order.**
  1. Structure blob, then snapshot blob, each written to a temp file, fsynced and renamed.
  2. Then one transaction: `page_snapshots` row (or 1 MiB PG chunks when `LINORA_SNAPSHOT_STORE=pg`) + `pages.snapshot_seq/node_count` + counter decrement. `node_count` follows only a newer snapshot.

  Readers pick the newest row, so they never see unfinished bytes.
- **Tombstones.** Every job loads the previous structure section's tombstones before replay (`loadTombstones`, ADR 0101), so restorable ids survive any number of compactions.
- **Retention** (after each job): keep the newest 3 snapshots plus the newest per UTC day for 30 days. Dropped rows cascade to chunks; their blob files are then removed. Journal rows at or below the oldest kept snapshot and older than 7 days are deleted.
- **Cleanup.** One compactor at a time (transaction advisory lock), each run bounded to 10,000 rows per kind:
  - journal rows and snapshots (+ blobs) of pages or files deleted more than 30 days ago;
  - expired sessions.
- **Memory.**
  - Pages above `(cap - 128 MiB) / 400 B` nodes are not claimed (large pool). A snapshot whose raw size x4 exceeds the cap is abandoned at admission.
  - The process exits with code 75 after `LINORA_COMPACTOR_MAX_JOBS` jobs or when RSS passes the cap.
- **Rules version.** Journal rows with another `DOC_RULES_VERSION` are applied and counted (`linora_compactor_rules_mismatch_total`), not refused. ADR 0019's deploy rule compacts before a bump, and refusing would block compaction forever.

## Alternatives
- **`snapshot_seq`-based counters computed by realtime:** needs a realtime read of compactor state.
- **Listing candidates with a separate SELECT, then locking:** two round trips and a race.
- **Deleting old snapshots synchronously before the new row:** readers could find no snapshot.

## Consequences
- Counters can overcount by about one realtime flush (<= 1 s of ops) after a compaction. They self-correct at the next job.
- The 10-minute age rule compacts every edited page within ~10 minutes of its first uncompacted op.
- Deleted pages keep their data for 30 days.
