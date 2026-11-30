// Queries without a CPU instance copy (render-engine.md "query.ts"): a candidate chunk (by its cached
// bounds) is re-derived into the emitter's stage with the owner node of every instance, then tested
// exactly as the POC tested its primitive mirror. Deriving a chunk costs ~10-40 us; a point query
// touches a handful of chunks. A chunk whose re-derivation is deferred (ADR 0503) has widened render
// bounds and stale counts: it stays a candidate whatever its counts say, and the query derives it
// from the doc like any other.

import type { DocCore } from '@linorahq/shared';
import type { Emitter } from './derive.ts';
import { CHUNK_SHIFT, F_HIDDEN, F_SELECTED, instGeomBounds, instHit, instRenderBounds, type Box } from './prims.ts';
import { DIRTY_FULL, type RenderScene } from './scene.ts';

const tmp = new Float64Array(4);

/** Topmost node under the point (hidden and locked nodes are skipped), or -1. */
export function hitTest(sc: RenderScene, em: Emitter, x: number, y: number, tol: number): number {
  for (let c = sc.chunkCount - 1; c >= 0; c--) {
    if (!sc.cLive[c] && !(sc.cDirty[c] & DIRTY_FULL)) continue;
    if (x < sc.cMinX[c] - tol || x > sc.cMaxX[c] + tol || y < sc.cMinY[c] - tol || y > sc.cMaxY[c] + tol) continue;
    const n = em.hit(sc, c);
    for (let i = n - 1; i >= 0; i--) {
      if (em.sflags[i * 4] & F_HIDDEN || em.slocked[i]) continue;
      const owner = em.sowner[i];
      if (owner < 0) continue;
      if (instHit(em.sf32, em.su32, i, x, y, tol)) return owner;
    }
  }
  return -1;
}

/** Nodes with a visible, unlocked instance whose render bounds intersect the rect (paint order, unique). */
export function queryRect(sc: RenderScene, em: Emitter, x0: number, y0: number, x1: number, y1: number): Int32Array {
  let out = new Int32Array(256);
  let k = 0;
  let last = -1;
  for (let c = 0; c < sc.chunkCount; c++) {
    const stale = (sc.cDirty[c] & DIRTY_FULL) !== 0;
    if (!sc.cLive[c] && !stale) continue;
    const cx0 = sc.cMinX[c];
    const cy0 = sc.cMinY[c];
    const cx1 = sc.cMaxX[c];
    const cy1 = sc.cMaxY[c];
    if (cx1 < x0 || cx0 > x1 || cy1 < y0 || cy0 > y1) continue;
    const full = cx0 >= x0 && cx1 <= x1 && cy0 >= y0 && cy1 <= y1;
    const n = full ? em.owners(sc, c) : em.hit(sc, c);
    for (let i = 0; i < n; i++) {
      if (em.sflags[i * 4] & F_HIDDEN || em.slocked[i]) continue;
      const id = em.sowner[i];
      if (id < 0 || id === last) continue;
      if (!full) {
        instRenderBounds(em.sf32, em.su32, i, tmp);
        if (tmp[2] < x0 || tmp[0] > x1 || tmp[3] < y0 || tmp[1] > y1) continue;
      }
      last = id;
      if (k === out.length) {
        const o2 = new Int32Array(k * 2);
        o2.set(out);
        out = o2;
      }
      out[k++] = id;
    }
  }
  return out.subarray(0, k);
}

/** Selections above this size use per-chunk geometry instead of per-node doc bounds. */
export const LARGE_SELECTION = 20_000;

/** Page-space bounds of the selection (geometric: line endpoints, boxes). */
export function selectionBounds(sc: RenderScene, em: Emitter, doc: DocCore): Box | null {
  const sel = sc.selection;
  if (!sel.length) return null;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  if (sel.length <= LARGE_SELECTION) {
    for (let i = 0; i < sel.length; i++) {
      const r = doc.bounds(doc.idOf(sel[i]), 'page');
      if (!r) continue;
      if (r.x < x0) x0 = r.x;
      if (r.y < y0) y0 = r.y;
      if (r.x + r.w > x1) x1 = r.x + r.w;
      if (r.y + r.h > y1) y1 = r.y + r.h;
    }
  } else {
    for (let c = 0; c < sc.chunkCount; c++) {
      const ns = sc.cSel[c];
      const stale = (sc.cDirty[c] & DIRTY_FULL) !== 0;
      if (ns === 0 && !stale) continue;
      if (ns === sc.cLive[c] && !stale) {
        if (sc.gMinX[c] < x0) x0 = sc.gMinX[c];
        if (sc.gMinY[c] < y0) y0 = sc.gMinY[c];
        if (sc.gMaxX[c] > x1) x1 = sc.gMaxX[c];
        if (sc.gMaxY[c] > y1) y1 = sc.gMaxY[c];
        continue;
      }
      const n = em.hit(sc, c);
      for (let i = 0; i < n; i++) {
        const f = em.sflags[i * 4];
        if (f & F_HIDDEN || !(f & F_SELECTED)) continue;
        instGeomBounds(em.sf32, em.su32, i, tmp);
        if (tmp[0] < x0) x0 = tmp[0];
        if (tmp[1] < y0) y0 = tmp[1];
        if (tmp[2] > x1) x1 = tmp[2];
        if (tmp[3] > y1) y1 = tmp[3];
      }
    }
  }
  return x0 <= x1 ? { minX: x0, minY: y0, maxX: x1, maxY: y1 } : null;
}

/** Instance range [start, end) of node h's own instances (empty when not laid out). */
export function chunkOf(p: number): number {
  return p >> CHUNK_SHIFT;
}
