// Perf gate rules (docs/decisions/0015-testing-and-perf-gates.md, amended 2026-11-27): the "before" and
// "after" builds run interleaved in one session (>= 5 runs each, ABBA order so slow drift cancels), and
// the medians are compared:
//   fps (every benchmark):           FAIL if the after median is more than 5% below the before median
//   worst-zoom GPU (headless sweep): WARN above +10%, FAIL above +20%
// The absolute worst-zoom GPU budget (<= 3.6 ms) is a headed check recorded at each milestone, not here.
// Pure functions: unit-tested in gate.test.mjs.

export type TreeId = 'before' | 'after';

export const GATE_RULES = { minRuns: 5, fpsTolerance: 0.05, gpuWarn: 0.1, gpuFail: 0.2 } as const;
export type GateRules = { minRuns: number; fpsTolerance: number; gpuWarn: number; gpuFail: number };

export interface GateSample {
  tree: TreeId;
  /** Order in the session (0-based). */
  index: number;
  fps: Record<string, number>;
  /** Worst-zoom GPU ms of this run's sweep, or -1 when the GPU timer gave too few samples. */
  worstGpuMs: number;
}

export type Verdict = 'ok' | 'warn' | 'fail' | 'n/a';

export interface GateRow {
  check: string;
  before: number;
  after: number;
  /** after / before - 1 */
  delta: number;
  verdict: Verdict;
  /** Per-run values in session order, for the report. */
  beforeRuns: number[];
  afterRuns: number[];
}

/** A B B A A B B A ...: `runs` of each tree, alternating, with the pair order flipped every pair. */
export function interleaveOrder(runs: number): TreeId[] {
  const out: TreeId[] = [];
  for (let i = 0; out.length < runs * 2; i++) out.push(...((i % 2 === 0 ? ['before', 'after'] : ['after', 'before']) as TreeId[]));
  return out;
}

export function median(v: number[]): number {
  if (!v.length) return NaN;
  const s = [...v].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const r3 = (v: number) => Math.round(v * 1000) / 1000;

/** Compares one scene's interleaved samples. */
export function decideScene(scene: string, samples: GateSample[], rules: GateRules = GATE_RULES): GateRow[] {
  const by = (t: TreeId) => samples.filter((s) => s.tree === t).sort((a, b) => a.index - b.index);
  const before = by('before');
  const after = by('after');
  const rows: GateRow[] = [];
  const modes = [...new Set(samples.flatMap((s) => Object.keys(s.fps)))];
  for (const mode of modes) {
    const b = before.map((s) => s.fps[mode]).filter((v) => v !== undefined);
    const a = after.map((s) => s.fps[mode]).filter((v) => v !== undefined);
    const mb = median(b);
    const ma = median(a);
    const delta = ma / mb - 1;
    rows.push({ check: `${scene}/${mode} fps`, before: r3(mb), after: r3(ma), delta: r3(delta), verdict: !(delta >= -rules.fpsTolerance) ? 'fail' : 'ok', beforeRuns: b, afterRuns: a });
  }
  const gb = before.map((s) => s.worstGpuMs).filter((v) => v >= 0);
  const ga = after.map((s) => s.worstGpuMs).filter((v) => v >= 0);
  if (gb.length && ga.length) {
    const mb = median(gb);
    const ma = median(ga);
    const delta = ma / mb - 1;
    const verdict: Verdict = delta > rules.gpuFail ? 'fail' : delta > rules.gpuWarn ? 'warn' : 'ok';
    rows.push({ check: `${scene} worst-zoom GPU ms`, before: r3(mb), after: r3(ma), delta: r3(delta), verdict, beforeRuns: gb, afterRuns: ga });
  } else {
    rows.push({ check: `${scene} worst-zoom GPU ms`, before: -1, after: -1, delta: 0, verdict: 'n/a', beforeRuns: gb, afterRuns: ga });
  }
  return rows;
}
