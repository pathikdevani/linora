-- 0005_tail_deletes.sql
--
-- Compaction trigger for deletes (ADR 0312). A DELETE removes each listed node with its whole subtree, so a few
-- bytes of journal can empty a page whose snapshot still holds hundreds of thousands of nodes. tail_ops and
-- tail_bytes measure the tail, not its effect, so such a page waited for the 10-minute age rule, and every open in
-- between downloaded and decoded the old snapshot and then replayed the deletes.
-- `tail_deletes` counts accepted DELETE ops since snapshot_seq. Realtime adds deltas in its batched pages update
-- (with tail_ops/tail_bytes); the compactor subtracts exactly what it folded and zeroes it on quiet pages, like the
-- other tail counters (ADR 0703/0705). The default 0 is right for every existing row: the counter only makes a
-- page qualify earlier, and an undercount falls back to the age rule.
ALTER TABLE pages ADD COLUMN tail_deletes integer NOT NULL DEFAULT 0;

GRANT UPDATE (tail_deletes) ON pages TO linora_realtime;
GRANT UPDATE (tail_deletes) ON pages TO linora_compactor;
