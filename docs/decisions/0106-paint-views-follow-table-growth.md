# 0106. NodeColumns paint views follow intern-table growth

Status: Accepted (2026-11-30). Amends [0102](0102-doc-core-storage-details.md) (interned paint) and the `NodeColumns` contract of [0024](0024-single-copy-client-memory.md).

## Context
Fill, stroke style and corner radius are interned (ADR 0024): each node stores a small index, and `doc.cols` exposes the tables as `fillTable`, `strokeColor`, `strokeWidth` and `radiusTable`. Three readers use them:
- the engine, to derive instances;
- the editor's selection summary (the Properties panel);
- colour edits (`Commands.setColor`), which keep the channel not being changed: alpha when a colour is picked, RGB when only the opacity changes.

The tables are `InternTable`s that start at 16 entries and reallocate their arrays as they grow (x1.5). `doc.cols` took its views in `refreshCols()`, which ran only when the node columns were allocated or grown. A table that grew afterwards left `cols` pointing at the old array. Every index past the old capacity then read 0, which is a transparent fill and no stroke. Freed and reused slots kept the old values, so some nodes showed another node's stroke.

- **Snapshot load (every page open):** `Doc.decode` allocated the columns first and interned the paint afterwards. So on any page with more than 15 distinct fills or stroke styles, the shapes whose values were interned later rendered empty after a reload. This was reported on 2026-11-30. On a page with an agent-drawn screen (about 30 alpha fills and 25 stroke styles), the dev panel's 2M random shapes were all transparent after reopening the page. Selection outlines still drew, because the outline pass ignores paint. On a page with only the random shapes, the 16th palette colour (1/16 of the shapes) vanished and many strokes were wrong. Server renders were correct throughout, because the SVG/PNG path reads the tables directly.
- **In a session:** a batch whose new paint values grew a table after the batch's node reserve. Examples are one CREATE batch of many differently coloured layers, or a single CREATE_BULK block (the "+10K" button). Such a batch rendered wrongly until some later edit happened to grow the node columns.

## Decision
`InternTable` gets an `onGrow` hook, called after its arrays are replaced. `Doc` sets it on `fills`, `strokes` and `radii` to `refreshPaint()`, which re-points the four views; `refreshCols()` calls it too. So `doc.cols` always holds the tables' current arrays. Readers keep reading `cols.fillTable[...]` and must not cache those arrays across edits, which is the rule they already follow for every other column.

## Alternatives
- **Getters on `cols`** (`get fillTable() { return doc.fills.a }`): always right, but an accessor call on the engine's per-node derivation path (`emit` reads paint for every instance) and in the selection summary loop. Rejected: the hook costs nothing per read.
- **A pointer check after each paint write** (`if (cols.fillTable !== fills.a) refresh()`): needs the check at every intern site (SET, block columns, decode). Each new site is a chance to forget it. Rejected for the single hook at the source.
- **Pre-size the tables on decode** (count distinct values first): fixes the load path only, not in-session growth. Rejected.

## Consequences
- Before the fix, a colour edit on an affected node read 0 as its current colour. Picking a colour stored it with alpha 0 (a persisted transparent fill), and changing only the opacity stored black. Pages are safe as long as no such edit was made; the reported page's sampled fills are intact.
- After the fix, a reload renders the same instances as the session that built the page: a browser check of an agent screen plus 2M shapes and 100 website pages gave pixel-identical screenshots, session vs reload. Apart from such colour edits, nothing persisted was wrong: snapshots, journals and server renders always held the right colours.
- No memory change, and the render path is unchanged: same shaders, buffers and derivation code. Growth is rare (log1.5 of the distinct values), and each call creates two small views. Snapshot decode, measured in one process with both doc cores alternating on the same snapshots (ABBA, 15 runs each, on the development Mac): 4,000 pages 198.3 -> 201.8 ms (+1.7%), 5M shapes 1,160 -> 1,154 ms (-0.5%), both within noise. `node packages/doc/bench/run.ts --only memory,apply`, interleaved 5 rounds: apply 100K SETs 8.0 / 8.1 ms, 5M-shape apply and encode within 1.5%. Bytes per node are identical (47.13 / 43.21 B).
- Tests: `packages/doc/test/paint-views.test.ts` (decode, a generated page after a many-colour screen, in-session SET growth, one CREATE_BULK block) and the engine test "reloaded snapshot: instances keep their fills and strokes" (`packages/engine/test/derive.test.ts`). Both failed before the fix.
