# 0004. Node ids, property ids and parent-relative coordinates

Status: Accepted (2026-11-27)

## Context
Ops must name nodes created offline by many peers, carry property changes compactly, and accept future properties (layout, effects, components) without protocol changes. The deprecated `layout-feature` branch showed layout needs ~42 style fields and a parent/child tree.

## Decision
- **NodeId** = 53-bit integer `clientId * 2^29 + counter` (`shared/src/ids.ts`). The realtime tier assigns `clientId` per connection, unique per file (reserved in blocks of 1,024 from `files.next_client_id`, so one DB write per 1,024 connections), bound to the user by a signed clientId grant; clients allocate counters locally. External form `"client:counter"`. `ROOT_ID = 0` is each page's root.
- **Kinds** (`node-kinds.ts`) are fixed at creation; numeric values match the engine's primitive/object kinds.
- **Properties** (`props.ts`): numeric `PropId` with a fixed `ValueType`. Ranges: 1-63 core, 64-127 reserved for the layout module, 128-1023 extensions. The wire carries the value type with every prop, so peers skip and preserve unknown ids; the doc stores them in a side table and writes them back into snapshots.
- **Tree order**: `PARENT_INDEX = {parent, key}` (one prop, so parent and position change atomically) with fractional-index keys; ties broken by node id. Sibling order = paint order = future flow order.
- **Coordinates are parent-relative** (x/y top-left of the unrotated box; rotation radians clockwise about the center; lines: w = length). Moving a frame is one op, not one per descendant.
- **Text** is content + font props; glyphs are derived. **Paths** store points relative to the node box.

## Alternatives
- UUID strings: 36+ B in memory and on the wire per reference.
- Server-assigned ids: a round trip before drawing; breaks offline.
- World coordinates (as the engine stores today): moving a 1,000-layer frame would be 2,000 prop writes and conflicts with layout.
- Separate PARENT and INDEX props: concurrent edits could combine one user's parent with another's key.

## Consequences
- Adding layout later = define prop ids 64+ and their types, plus a `packages/layout` module; no protocol version bump.
- The engine must compute world transforms (ADR 0013).
