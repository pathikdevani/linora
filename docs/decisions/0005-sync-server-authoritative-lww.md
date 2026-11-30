# 0005. Sync: server-authoritative, per-(node, prop) last-writer-wins

Status: **Superseded by [0019](0019-authoritative-sequencer-structural-index.md)** (2026-11-27).

## What changed
This version had the server keep every open page document in memory to validate ops (cycles, existence). The user rejected that: server memory must not grow with document size, and one server must serve 100k+ connections. 0019 keeps the parts that still hold:
- server order decides; per-(node, prop) last-writer-wins; absolute values only;
- optimistic clients with pending keys and shadow values;
- reconnect by `sinceSeq` with journal tail; dedupe by (clientId, clientSeq);
- Yjs/Automerge rejected for memory (ADR 0003).

It replaces in-memory documents with a 14 B/node structural index (no properties), loaded lazily and evicted when idle. Validation stays authoritative, with explicit per-op verdicts.
