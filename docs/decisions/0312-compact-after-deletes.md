# 0312. Compact soon after deletes: `tail_deletes` and a delete rule for large snapshots

Status: Accepted (2026-11-29). Extends the claim rules of [0703](0703-compaction-claims-tail-counters-retention.md) and the thresholds of [0010](0010-persistence-snapshots-journal.md). The new counter follows the exact, signed, quiet-reconciled scheme of [0705](0705-tail-counters-commute-signed-cas-quiet-reconcile.md). Migration `0005_tail_deletes.sql`.

## Context
On the prod-like stack a user generated a site (9 CREATE_BULK batches, 36 MB) and then deleted everything. Each reload of that page spent about a second in "Connecting…" and "Syncing…" even though the page was empty. The page row (page `6ca1ffb1`):
- `snapshot_seq` 101 with 659,941 nodes: 6.18 MB gzip, 37.2 MB raw. `head_seq` 107.
- The tail was 6 DELETE ops, 26,721 bytes in total. They listed 23,670 top-level ids and removed 659,940 nodes. The head was the empty page.

A DELETE removes each listed node with its whole subtree, so a tail of a few kilobytes can remove almost the entire snapshot. The claim rules measure only the tail's size: 20,000 ops, 4 MiB, or a first uncompacted row older than 10 minutes. So the page waited for the age rule. It was compacted at 20:50:40, 10 minutes and 2 seconds after its first delete. Until then every open:
- downloaded and decoded the 660K-node snapshot (in Node: 33 ms gunzip and 250 ms decode; plus engine derivation in the browser),
- then replayed the deletes (134 ms in Node), and the engine removed every node again.

Headless Chrome on the same stack, with a 618K-node snapshot and the same select-all delete in the tail: "Connecting…" until about 1.0 s, "Syncing…" until 1.5-1.6 s. After compaction the page was a 38-byte snapshot with no tail.

Other causes were measured and ruled out:
- Tombstones are not in the client snapshot (ADR 0101). They are carried in the structure section: 700 KB gzip for 659,940 tombstones. The realtime index loads that in about 10 ms, the same as for the fast control page `e4e7ca6b` (783 KB, 310 live nodes).
- `node_count` counts live nodes only: it went from 659,941 to 1 after compaction.
- Compaction was not stuck: no lease was held and there were no failures. `compactor-large` (ADR 0311) claimed the page as soon as the age rule let it.

## Decision
- **New counter `pages.tail_deletes`.** It counts accepted DELETE ops since `snapshot_seq` (migration 0005, which adds the column and grants UPDATE to `linora_realtime` and `linora_compactor`).
  - The realtime owner counts DELETE ops with verdict 0 per batch, where it already counts accepted ops. It adds them in the existing batched pages update (at most once per second).
  - The compactor counts DELETE ops in the rows it folds (`ReplayStats.deletes`) and subtracts exactly that, in the same compare-and-swap statement as `tail_ops/tail_bytes`. Quiet pages and `clearTail` set it to 0 (ADR 0705).
- **Delete rule in the claim** (one more `OR` in the same single statement). A page qualifies when all of these hold:
  - `tail_deletes > 0`;
  - `node_count >= LINORA_COMPACTOR_DELETE_MIN_NODES` (default 20,000). This is the snapshot's node count, which is what a loader pays for. 20,000 matches the `tail_ops` threshold: a stale snapshot that size costs a loader about what a 20,000-op tail would;
  - `last_op_at` older than `LINORA_COMPACTOR_DELETE_QUIET_S` (default 2 s), so the job runs when the user stops, not in the middle of a burst;
  - the newest snapshot is older than max(`LINORA_COMPACTOR_DELETE_INTERVAL_S`, node count x `LINORA_COMPACTOR_DELETE_INTERVAL_US_PER_NODE` µs). The defaults are 5 s and 15 µs/node, checked with a primary-key probe of `page_snapshots`. A job costs about 1.5 µs per node, so delete-driven jobs use at most about 10% of one compactor per page. The interval is 10 s at 660K nodes and 120 s at 8M nodes. A fixed 30 s was tried first: on the stack, a delete 8 s after generating a site (whose last compaction ran during generation) was still uncompacted 20 s later.
- Both compactor pools apply the rule within their own node ranges (ADR 0706). No compose change is needed.

## Alternatives
- **Weight deletes by the number of nodes they remove.** Realtime's StructIndex flags only the deleted root and has no child links, so the count needs an O(n) walk on the owner thread: about 50-100 ms for an 8M-node page. That stall would hit every room on the owner. The client knows the exact count, but the server cannot trust it.
- **Count the listed ids.** That is a lower bound on the nodes removed, but deleting one frame with 600K descendants lists a single id. It adds nothing to "at least one DELETE" for this rule.
- **Compact any large page once it is quiet.** This needs no new column, but every pause in editing a large page would recompact it (about 1.5 µs per node), even when nothing shrank. Deletes are the only op whose effect can be much larger than its bytes: CREATE_BULK and RESTORE carry every node, and TRANSFORM and SET_GEOMETRY list every id.
- **Compactor reads the tail and looks for DELETEs (no schema change).** This needs a second query and a per-process memory of pages already checked, and breaks ADR 0703's single-statement claim. The counter is one integer that realtime and the compactor already know how to keep exact.
- **Compact when a room closes** (in ADR 0010's list, never implemented). It does not help while another user keeps the room open, and it races the reload that closed the room.

## Consequences
- After a large delete, the page is compacted about 2-5 s after the last op: 2 s quiet, plus up to 1 s of realtime flush and a 2 s poll, plus the job (0.7 s for 660K nodes). If the previous snapshot is younger than the interval (10 s at 660K nodes), the job waits until it is not. A reload after that downloads the current, small snapshot and has no tail to replay.
- Cost: one extra compaction per quiet period, only for pages of 20,000+ nodes that received a DELETE, and within the interval above. A small delete on a large page can trigger a compaction that frees little. That costs about 1.5 µs per node on the compactor (0.7-1.2 s for a 660K-node page), and the interval keeps it to about 10% of one compactor per page.
- Realtime: one comparison per accepted op and 4 more bytes per page in the 1 s pages update. No memory per room.
- An undercount (a realtime delta lost in a crash) only delays the page to the regular rules. An overcount can cause at most one extra compaction, and the quiet reconcile repairs both.
- Tests:
  - `apps/docworker/test/compaction.test.ts` "delete rule": a 1,241-node snapshot and one DELETE (under 1 KB) is not claimed while edits continue, while the snapshot is younger than the interval (also when the per-node term sets it), or below the node floor. It is claimed once quiet, while a control page with a SET tail is not. The compactor loop then leaves it at 1 node with every counter at 0. The test fails without the rule.
  - `test/tail-counters.test.ts`: the property test for commuting counters now covers `tail_deletes`, including the quiet reconcile.
  - `test/roles.test.ts`: the column grants.
  - `apps/realtime/test/durability.test.ts`: only accepted DELETEs are counted.
