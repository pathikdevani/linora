# 0003. Headless document core in typed arrays (no object per node)

Status: **Superseded by [0024](0024-single-copy-client-memory.md)** for the storage layout and memory numbers (2026-11-27). Still valid: one headless typed-array doc core shared by browser, doc workers, compactor and (via ScanBatch/StructIndex) the realtime tier; no JS object per node; change feed via `drainChanges()`; rejection of JS-object, Yjs and Automerge stores.

## Context
`src/scene.ts` is a render store: primitives in z-order with world coordinates, objects as primitive ranges, no ids, no tree, text stored only as glyph primitives. A product needs a document (stable ids, tree, pages, text content) that the server and MCP can load without WebGL. Scale targets: 682K layers (11M primitives) and 5M flat shapes in one page.

Measured/estimated CPU memory today: ~48 B per primitive + ~12 B per object + ~2 B chunk metadata: website 4,000 pages ~560 MB, 5M shapes ~310 MB.

## Decision
`packages/doc` holds one page (used by browsers and doc workers/compactor; the realtime tier uses only its 14 B/node structural index, ADR 0019) as structure-of-arrays columns indexed by a dense `Handle` (contract: `shared/src/doc-api.ts`):
- id `Float64Array` 8 B, kind/flags 2 B, parent/first/last/next/prev `Int32Array` 20 B, fractional key in a byte arena ~10 B, x/y/w/h/rotation/opacity/strokeWidth/cornerRadius `Float32Array` 32 B, fill/stroke `Uint32Array` 8 B. About **80 B per node**, of which ~40 B is doc-only overhead (budget: 48 B).
- Strings (names, text), path points and unknown/future props live in sparse `Map<Handle, ...>` side tables.
- Id -> handle lookup: per-clientId `Int32Array` indexed by counter (ids from one session are dense), ~4 B/node.
- Changes are reported through `drainChanges()` (dirty bit column + dedup list), never through callbacks per write.

## Alternatives (per node at 682K / 5M nodes)
- JS object per node with a props object: ~250-400 B, ~0.2 GB / ~1.5 GB, plus millions of GC-traced objects (major GC pauses visible as dropped frames).
- Yjs `Y.Map` per node: ~12 props x ~100-150 B per Item ~1.5 KB, ~1 GB / ~7 GB, and history/tombstones grow with every drag.
- Automerge: compact columnar storage but every property write is an op with actor/seq metadata kept in history; drags and nudges grow the document indefinitely; WASM heap is opaque to our budget.
- Keep the engine's primitive buffer as the store: zero extra bytes, but world coordinates, glyph-only text and render ordering leak into server and MCP.

## Consequences
- One implementation of document semantics for browser, doc workers, compactor and (via `ScanBatch`/`StructIndex`, which share its rule tables) the realtime tier.
- Client memory in engine phase E1 (engine keeps its CPU primitive mirror): website ~615 MB (+10%), 5M shapes ~710 MB (+130%). Phase E2 (ADR 0013) removes the CPU mirror: website ~170 MB (-70%), 5M shapes ~490 MB (+58%). These are estimates; WP-A and WP-E must report measured bytes/node.
- Sync adds no per-node memory on clients (pending keys only for in-flight edits, ADR 0019).
