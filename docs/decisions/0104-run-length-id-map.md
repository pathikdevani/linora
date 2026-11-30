# 0104. Run-length id map (memory E2, doc part)

Status: Accepted (2026-11-28, DC2). Supersedes decision 1 of [0102](0102-doc-core-storage-details.md) (ids, 8 B/node). Implements the E2 id step of [0024](0024-single-copy-client-memory.md).

## Context
The E1 id map stored a Uint32 counter per handle plus a per-client dense counter -> handle table: 8 B per node, the largest part of the doc left to cut (ADR 0024 projects ~0 B for generated content). Gates: `memoryReport()` bytes/node must drop or hold for both bench scenes; decode/encode, ScanBatch and StructIndex must not regress; canonical snapshots stay byte-stable.

## Decision
`packages/doc/src/idmap.ts`; same interface, in memory only, so snapshots and the wire are unchanged.
1. **Client per handle:** unchanged (sorted handle runs per client switch, ~0 B/node).
2. **Counter per handle in chunks of 1,024 handles.**
   - An *affine* chunk stores one base: counter = base + offset.
   - The first counter off that line (handle reuse, interleaved creates, counter gaps) turns the chunk *explicit*: a 4 KB Uint32 block.
   - Bulk creates and snapshot loads of generated content are affine.
3. **id -> handle:**
   - Per client, sorted non-overlapping affine segments (counter range -> handle range), extended in O(1) on appends.
   - Ids placed at explicit positions use the E1 dense/sparse table.
   - A lookup tries the explicit table first (only when it holds entries), then the client's last-extended segment, then a binary search.
   - After any handle reuse, a segment hit is verified against the handle's current id, so a freed and reused handle never aliases a deleted id. The doc already treats free handles as absent.
4. **Decode duplicate check:** `insertUnique` reports a repeated id through segment overlap, without a lookup per node.

## Measured (`node packages/doc/bench/run.ts`, shared M4 Pro; codec times are medians of 5)
| | E1 | E2 |
|---|---:|---:|
| idMap, both scenes | 8.00 B/node | 0.01 B/node |
| 5M shapes after snapshot load | 55.13 B/node | 47.13 B/node |
| 5M shapes after generation (1.25x slack) | 62.57 B/node | 53.59 B/node |
| 4,000 pages, nodes (content counted separately) | 51.20 B/node | 43.21 B/node |
| decodeSnapshot 5M / 4,000 pages | 1,216 / 236 ms | 1,078 / 212 ms |
| encodeSnapshot 5M / 4,000 pages | 1,597 / 251 ms | 1,577 / 244 ms |
| ScanBatch / StructIndex.check | 47 / 111 ns | 48 / 96 ns (no id map involved) |
| apply 100K SETs (2 lookups each) | 7.4 ms | 8.0 ms |

The lookup costs ~3 ns more on the SET path. That is the only regression, and it is far inside the 50 ms target; the memory win was judged worth it.

## Alternatives
- **Run-length forward runs (handle range -> counter range) without chunks:** edited docs fragment into many short runs at 12 B per run, worse than 8 B/node. Rejected; chunks bound the worst case to E1's cost.
- **Per-handle counters kept, reverse map replaced by runs:** saves only 4 B/node.
- **Override table for reused handles inside a run:** equivalent to the explicit chunks but with a hash lookup per reused handle. Rejected for simplicity.

## Consequences
- Worst case (every chunk explicit, as in heavily edited pages) costs what E1 did plus 8 B per 1,024 handles.
- A chunk never goes back to affine (re-encode via snapshot reload restores it).
- Tested by `packages/doc/test/idmap.test.ts`: a Map-reference property test with bulk and single creates, removes, handle reuse, restores into old or new handles, and counter gaps. Also by the 100K-batch rule equivalence, the inverse round trips and the codec fuzz (`npm test -w @linorahq/doc`).
