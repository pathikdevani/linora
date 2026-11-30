# Client memory baseline (WP-E0)

Raw data: [`memory-baseline.json`](memory-baseline.json). This is the reference for the ADR 0024 memory gate: client total <= 1.10x at E1 and <= 1.00x at E2, for both scenes. Recorded 2026-11-27 on the reference machine (Apple M4 Pro, 48 GB, Chrome 158 via Playwright, headless, 1600x1000 CSS px at DPR 2).

## What was measured
The code before any engine change: commit `c162f48` (P0 Bootstrap, `apps/web`), extracted with `git archive` and built with Vite (unminified, so heap snapshot owners keep their names):

```
node tools/bench/run.ts --memory --ref c162f48 --out docs/perf/memory-baseline.json
```

Per scene, in a fresh page served cross-origin isolated (COOP `same-origin` + COEP `require-corp`):
1. Generate the scene through `window.editor` like the perf panel buttons (`addSite(4000)`, `addStress(5_000_000, 'mixed')`), wait 500 ms.
2. `performance.measureUserAgentSpecificMemory()` (UASM) twice, 10 s apart, each after a forced GC; the minimum counts. Chrome runs with `--enable-blink-features=ForceEagerMeasureMemory`, so a reading resolves at once. UASM includes ArrayBuffer backing stores and canvas backbuffers.
3. Engine parts by reflection over the scene and renderer typed arrays (the pre-split code has no `memoryReport()`; after E0, `engine.memoryReport()` returns the same parts and the bench checks they agree). GPU bytes are the renderer's `bufferData`/`texImage2D` sizes.
4. A CDP heap snapshot: JS object count, string bytes, ArrayBuffer backing stores by owner (`tools/bench/heap.ts`).

**Client total = UASM + engine GPU bytes.** Bytes per node use live layers (682,608 and 5,000,000).

## Results

| Scene | Client total | UASM | GPU | Engine CPU | JS objects (heap snapshot) |
|---|---:|---:|---:|---:|---:|
| Website: 4,000 pages, 682,608 nodes, 11,028,450 primitives | **1,204.9 MB** (1,850.9 B/node) | 677.2 MB | 527.7 MB | 612.5 MB (940.8 B/node, 58.2 B/prim) | 382,640 (363,690 strings, 16.4 MB) |
| Shapes: 5,000,000 nodes = primitives | **879.1 MB** (184.3 B/node) | 552.2 MB | 326.8 MB | 477.8 MB (100.2 B/node) | 24,821 |

UASM splits into JavaScript (website 643.2 MB, shapes 518.2 MB, of which ArrayBuffers 618.5 / 516.8 MB), Canvas 33.4 MB (the 3200x2000 WebGL and overlay backbuffers) and < 1 MB DOM/shared.

### Per part, website (capacity: 11,645,952 primitives, 720,406 objects, 11,373 chunks)
| Part | MB | B/node | B/primitive |
|---|---:|---:|---:|
| CPU primitive mirror (`Scene.u8/f32/u32`, 40 B) | 444.3 | 682.44 | 42.24 |
| CPU flags (`Scene.flags`, 4 B) | 44.4 | 68.24 | 4.22 |
| CPU primitive -> object (`Scene.primObj`) | 44.4 | 68.24 | 4.22 |
| CPU LOD staging (`Renderer.impData/impFlags/impSrc`) | 41.6 | 63.98 | 3.96 |
| CPU chunk metadata (bounds, LOD groups, big slots, dirty bits, counters) | 26.7 | 40.99 | 2.54 |
| CPU object table (start, len, kind, alive, sel, mark) | 8.2 | 12.66 | 0.78 |
| CPU selection + z-order cache | 2.6 | 4.00 | 0.25 |
| CPU scratch | 0.2 | 0.29 | 0.02 |
| GPU instances | 444.3 | 682.44 | 42.24 |
| GPU instance flags | 44.4 | 68.24 | 4.22 |
| GPU LOD impostors + flags | 38.2 | 58.65 | 3.63 |
| GPU font atlas | 0.8 | 1.28 | 0.08 |
| Outside the engine: layer names `Map` (408,274 entries, 7.4M chars) | ~23 (heap) | ~34 | - |
| Outside the engine: undo ids (2.6 MB), layers panel list (2.6 MB) | 5.2 | 8.00 | - |

### Per part, shapes (capacity: 7,205,888 primitives, 7,553,996 objects, 7,037 chunks)
| Part | MB | B/node |
|---|---:|---:|
| CPU primitive mirror | 274.9 | 57.65 |
| CPU object table | 86.5 | 18.13 |
| CPU flags | 27.5 | 5.76 |
| CPU primitive -> object | 27.5 | 5.76 |
| CPU LOD staging | 25.8 | 5.40 |
| CPU selection + z-order cache | 19.1 | 4.00 |
| CPU chunk metadata | 16.5 | 3.46 |
| GPU instances | 274.9 | 57.65 |
| GPU instance flags | 27.5 | 5.76 |
| GPU LOD impostors + flags | 23.6 | 4.95 |
| GPU font atlas | 0.8 | 0.17 |
| Outside the engine: undo ids, layers panel list | 38.1 | 8.00 |

## Compared with the ADR 0024 "Today" estimates
| Scene | ADR 0024 estimate | Measured | Why it differs |
|---|---:|---:|---|
| Website | ~1,106 MB (CPU 585 + GPU 521) | 1,204.9 MB (UASM 677 + GPU 528) | canvas backbuffers 33 MB, LOD staging 42 MB, per-node editor arrays 5 MB, capacity slack 5.6% |
| Shapes | ~549 MB (CPU 312 + GPU 237) | 879.1 MB (UASM 552 + GPU 327) | capacity slack: arrays grow by 1.6x, so 5M primitives sit in 7.2M slots and 5M objects in 7.55M (+44% / +51%); plus LOD staging 26 MB, canvas 33 MB, per-node editor arrays 38 MB |

Findings for the E1/E2 budgets:
- The ADR 0024 tables omit the renderer's CPU copy of the LOD buffer (`impData` + `impFlags` + `impSrc`: 3.75 B per primitive of capacity), the z-order cache and the editor's per-node arrays (layers panel list, undo ids: 4 B/node each). E1 has to drop or bound these too to reach its per-part numbers.
- Growth slack dominates the 5M-shape baseline. Target code that sizes exactly on load (ADR 0024: "<= 1.25x on edits") gets a large part of its saving there, so the expected E1 ratio for shapes is well below the ~0.99x in the ADR.
- JS objects: the website scene has 383K heap objects today, almost all layer-name strings. The < 100K target applies from E1 (interned names in the doc).
