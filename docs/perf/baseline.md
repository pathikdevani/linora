# Perf baseline (P0 Bootstrap)

> **Gate changed (2026-11-27, ADR 0015 amendment).** `npm run bench` is now `tools/bench/run.ts --gate`: the
> before build (default `HEAD`) and the after build (working tree) run interleaved in one session, >= 5 runs
> each, comparing medians (fps fails beyond -5%; headless worst-zoom GPU warns above +10%, fails above +20%).
> The absolute worst-zoom GPU budget (<= 3.6 ms) is a headed check at each milestone. This page stays as the
> P0 record and explains the noise that motivated the change. Memory: [`memory-baseline.md`](memory-baseline.md).
> E0 results: [`e0.md`](e0.md).

Raw results: [`baseline.json`](baseline.json) (before the move; the P0 reference, now informational via `--compare`) and
[`p0-after-move.json`](p0-after-move.json) (after the move). Runner: [`tools/bench/run.ts`](../../tools/bench/run.ts).

## Reference machine
| | |
|---|---|
| Machine | Apple M4 Pro (14 cores, 20-core GPU), 48 GB, macOS (Darwin 24.6.0) |
| Display | ASUS XG27UCS 5K, **160 Hz** (the Oct 2026 numbers were vsync-capped at 120 Hz on a ProMotion screen) |
| Browser | Google Chrome 158.0.8127.37 via Playwright 1.65.1 (`channel: 'chrome'`) |
| GPU string | `ANGLE (Apple, ANGLE Metal Renderer: Apple M4 Pro)`, `EXT_disjoint_timer_query_webgl2` available |
| Node | 26.4.0 |

## Procedure (repeat exactly to compare)
1. Quiet machine if possible (note `uptime` load). Nothing else using the GPU heavily.
2. `npm run bench` = `node tools/bench/run.ts --headless --uncapped --compare docs/perf/baseline.json`.
   It starts its own Vite dev server (`apps/web`, 127.0.0.1:5199), launches headless Chrome with
   `--disable-gpu-vsync --disable-frame-rate-limit --enable-precise-memory-info`, viewport 1600x1000 CSS px at
   DPR 2 (3200x2000 device px).
3. Per scene, in a fresh page load: generate through `window.editor` exactly as the perf panel buttons do
   (`addSite(4000)` = "+4000 pages"; `addStress(5_000_000, 'mixed')` = "+5M", mixed shapes), wait 500 ms, force
   GC over CDP, read memory, then run each in-app benchmark (`runBenchmark`: pan/zoom 6 s, drag-all 4 s, page
   tour 10 s) once as warm-up and 3 times measured. Reported value = median of the 3 runs.
4. Zoom sweep in a second, **vsync-capped** headless browser (same viewport): regenerate the scene, hold 11 zoom
   levels (1x..48x of fit-all, centered) for 250 ms settle + 1.5 s measured each, re-rendering every frame,
   and take the median GPU timer result per level. Worst-zoom GPU = the highest level median.
5. Gate: every benchmark fps >= 97% of baseline, else exit 1. Worst-zoom GPU is reported and prints WARN above
   max(3.6 ms, baseline + 10%); it is not a hard gate because it moves with the GPU clock (see Noise below).
6. Other modes: `node tools/bench/run.ts` (headed, vsync-capped at the display refresh) for the user-facing
   view; `--root <dir>` serves another tree (used below for the pre-move code); `--scenes`, `--runs`, `--out`.

### Why headless + uncapped is the gate
Headed Chrome is capped at the monitor refresh and macOS throttles the window when it is covered: during this
bootstrap the headed rAF rate dropped from 160 Hz to 60 Hz between runs while the machine was in use (load
average 5-15 from parallel agents), which made headed fps meaningless. Uncapped fps is frame throughput (no
vsync), independent of the display and the window. GPU timer values move with the GPU clock (DVFS): ~1.4 ms
uncapped vs ~2.4 ms headed at 60 Hz for the same pan/zoom, and they resolve sparsely when frames are uncapped,
so the zoom sweep runs vsync-capped where every frame is timed. Compare GPU ms only within one mode.

## Results: before vs after the move (headless, uncapped, 1600x1000 @2x)
Before = `baseline.json`: the pre-move code (`ddd3ed3` `src/` + `index.html`, extracted with `git archive`;
`diff -r` identical to `apps/web/src` and `apps/web/index.html`), served with `--root`. After = `p0-after-move.json`
(`npm run bench`, `apps/web`). Production bundles are byte-identical too (`index-JEQw40Mz.js`, `index-Cb6SedH4.css`).

### Website: 4,000 pages, 682,608 layers, 11,028,450 primitives
| | before | after |
|---|---|---|
| Pan/zoom fps (p95 frame, CPU/frame, GPU/frame) | 640.2 (6.0 ms, 1.32 ms, 1.41 ms) | 647.2 (5.9 ms, 1.26 ms, 1.43 ms) |
| Drag-all fps | 881.6 (3.6 ms, 0.67 ms, 2.73 ms) | 883.3 (3.6 ms, 0.07 ms, 2.75 ms) |
| Page tour fps | 754.1 (2.6 ms, 0.94 ms, 1.27 ms) | 747.6 (2.7 ms, 0.95 ms, 1.52 ms) |
| Worst-zoom GPU (vsync sweep, 60 Hz headless) | 6.59 ms at 6x fit | 6.59 ms at 6x fit |
| Generation (`addSite(4000)`) | 492 ms; first frame uploads 496 MB in 148 ms | 497 ms; 496 MB in 112 ms |
| Page load to `window.editor` | 143 ms | 144 ms |
| Memory after GC | V8 heap 25.6 MB + ArrayBuffer backing stores 619 MB (`performance.memory` 645 MB); scene 541 MB CPU + 489 MB GPU (perf-panel formula) | identical |

### Random shapes: 5,000,000 ("mixed")
| | before | after |
|---|---|---|
| Pan/zoom fps (p95 frame, CPU/frame, GPU/frame) | 789.8 (4.7 ms, 1.02 ms, 1.52 ms) | 783.8 (4.7 ms, 1.01 ms, 1.67 ms) |
| Drag-all fps | 1183.9 (2.5 ms, 0.04 ms, 1.72 ms) | 1172.0 (2.5 ms, 0.04 ms, 1.87 ms) |
| Worst-zoom GPU (vsync sweep, 60 Hz headless) | 6.08 ms at 1x fit | 6.71 ms at 2x fit (WARN vs 6.08; the before tree measured 6.08-7.75 ms across sessions) |
| Generation (`addStress(5M)`) | 254 ms; first frame uploads 225 MB in 64 ms | 257 ms; 225 MB in 66 ms |
| Memory after GC | V8 heap 2.2 MB + ArrayBuffer backing stores 518 MB (`performance.memory` 520 MB); scene 409 MB CPU + 302 MB GPU | identical |

### Noise on this machine, and the A/B that settles it
Every session below ran the same code (load average 4-12: other agents were building and testing in parallel).
Medians of 3 runs, fps:

| time (UTC) | tree | web pan/zoom | web drag | web tour | shapes pan/zoom | shapes drag |
|---|---|---|---|---|---|---|
| 13:31 | before | 639.2 | 885.6 | 760.9 | 786.1 | 1169.7 |
| 13:42 | before | 625.8 | 902.2 | 715.0 | 793.9 | 1156.9 |
| 14:12 | after | 647.5 | 883.8 | 750.3 | 787.9 | 1180.5 |
| 14:28 | before (`baseline.json`) | 640.2 | 881.6 | 754.1 | 789.8 | 1183.9 |
| 14:31 | after | 643.5 | 882.0 | 753.0 | 744.7 | 1120.0 |
| 14:35 | after | 631.0 | 902.2 | 716.4 | 753.5 | 1123.9 |
| 14:46 | after (`p0-after-move.json`) | 647.2 | 883.3 | 747.6 | 783.8 | 1172.0 |

The 14:31 and 14:35 sessions missed the 3% gate on shapes (and tour), so the shapes scene was re-measured as an
interleaved A/B/B/A in one time window (`--scenes shapes`, `--root` for the pre-move tree):

| order | tree | pan/zoom fps | drag-all fps | worst-zoom GPU |
|---|---|---|---|---|
| 1 | before | 786.4 | 1182.9 | 6.66 ms |
| 2 | after | 793.0 | 1184.5 | 6.80 ms |
| 3 | after | 796.2 | 1176.4 | 6.80 ms |
| 4 | before | 784.5 | 1175.8 | 7.75 ms |

So the move changed nothing measurable (after is within +1% in the A/B), while separate sessions on a busy
machine vary by up to ~6% in fps and up to ~27% in the shapes worst-zoom GPU (6.08-7.75 ms on the before tree
alone; the website worst-zoom GPU was stable at 6.58-6.61 ms). The final after-move session (14:46) passes every
fps check (worst: shapes drag-all -1.0%); only the shapes worst-zoom GPU prints WARN, inside that noise band.
**Guidance for later packages:** run the gate on a quiet machine; if it fails by less than that noise band,
re-run, and prove or rule out a regression with an interleaved A/B against the baseline tree, as above.

### Headed, vsync-capped (user-facing view)
The first headed run (13:3x, before the move, display at 160 Hz) held the refresh rate on the website:
pan/zoom 160 fps, drag-all 159.2, tour 159.0 (p95 frame 6.7-6.9 ms), worst-zoom GPU 3.49 ms (early frame-based
sweep that sampled only some zoom levels); shapes pan/zoom 160 fps, drag-all 59.8 (the window was throttled to
60 Hz during that benchmark). Later headed runs were capped at 60 Hz by the desktop (rAF itself at 60 Hz while the window was
covered), so they are not recorded as a baseline. Compared with the Oct 2026 numbers (~120 fps on every
benchmark at 120 Hz, worst-zoom GPU <= 3.6 ms), the website scene holds 160 fps at 160 Hz and its headed GPU
time is within the 3.6 ms budget. Headless GPU times (6-7 ms at 60 Hz) are higher because the GPU clocks down at
60 Hz; they are only comparable with other headless 60 Hz sweeps.
