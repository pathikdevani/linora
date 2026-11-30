# 0007. Wire format: binary ops and presence, JSON control, per-frame batching

Status: Accepted (2026-11-27, revised for ADRs 0019-0020)

## Context
A bulk move of 10K nodes, a 1,000-node paste from an agent and 30 Hz cursors from many peers must stay cheap to encode, send and apply.

## Decision
- Binary frames for ops, ACKs (with per-op verdicts), broadcasts and presence; layout pinned in `shared/src/codec.ts` (varints, f32 values, type tag per prop, sorted delta-coded id lists). A SET of x+y on one node is ~19 bytes vs ~90 in JSON.
- The realtime gateway validates frames zero-copy (`ScanBatch`) and never builds op objects; accepted ops are re-framed by slicing byte ranges. Every message names a server-assigned `room`, identical for all subscribers, so each broadcast is encoded once and the same buffer goes to N sockets.
- JSON text frames for rare control messages (`hello`, `subscribe`, `welcome`, `synced`, errors) - easy to debug.
- Bulk creates (paste, generators, imports) use `CREATE_BULK` with the same columnar node block as snapshots.
- Batching: the client collects ops and flushes once per animation frame (max 50 ms delay), coalescing to the latest value per (node, prop). Max 4 MiB per message, 64 batches in flight.
- **Drags send no doc ops while moving**: the selection's live affine travels in presence (`drag`), and receivers draw it with the same GPU preview the local editor uses. Pointer-up commits one batch.
- Presence: clients send at most once per 50 ms tick (cursor, drag), selection only when it changes (ids up to 1,000, otherwise count + bounds). The server keeps the latest state per peer and emits one coalesced `PRESENCE_BATCH` per room per tick. Large rooms (> 200 subscribers) tick at 5 Hz and relay at most 50 recently active cursors plus an `others` count; receivers filter by their own viewport and interpolate. Never journaled; dropped first under backpressure.

## Alternatives
- JSON everywhere: 4-5x bytes and slower parsing for bulk ops.
- Protobuf/flatbuffers: schema tooling and a dependency for ~400 lines of codec.
- Live doc ops during drags: 10K-node drags would send ~200 KB per frame.

## Consequences
The codec is the contract all packages use; changing it means bumping `PROTOCOL_VERSION`.
