// Queries without a CPU instance copy (render-engine.md "query.ts"): a candidate chunk (by its cached
// bounds) is re-derived into the emitter's stage with the owner node of every instance, then tested
// exactly as the POC tested its primitive mirror. Deriving a chunk costs ~10-40 us; a point query
// touches a handful of chunks. A chunk whose re-derivation is deferred (ADR 0503) has widened render
// bounds and stale counts: it stays a candidate whatever its counts say, and the query derives it
// from the doc like any other.

import { KIND_MASK, NodeKind, type DocCore } from '@linorahq/shared';
import type { Emitter } from './derive.ts';
import { CHUNK, CHUNK_SHIFT, F_HIDDEN, F_SELECTED, instGeomBounds, instHit, instRenderBounds, type Box } from './prims.ts';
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
  for (let c = 0; c < sc.chunkCount; c++) {
    if (!touches(sc, c, x0, y0, x1, y1)) continue;
    if (out.length - k < CHUNK) out = grown(out, k, k + CHUNK);
    // a node continuing from the previous chunk is listed once
    k = chunkOwners(sc, em, c, x0, y0, x1, y1, out, k, k > 0 ? out[k - 1] : -1);
  }
  return out.subarray(0, k);
}

/** Chunk c can hold instances (or waits for re-derivation) and its render bounds meet the rect. */
function touches(sc: RenderScene, c: number, x0: number, y0: number, x1: number, y1: number): boolean {
  if (!sc.cLive[c] && !(sc.cDirty[c] & DIRTY_FULL)) return false;
  return !(sc.cMaxX[c] < x0 || sc.cMinX[c] > x1 || sc.cMaxY[c] < y0 || sc.cMinY[c] > y1);
}

/**
 * Appends to out[k..] the owners of chunk c with a visible, unlocked instance whose render bounds meet the
 * rect, in paint order, each once (`last`: an owner already listed just before). `out` has room for CHUNK
 * more. Returns the new length.
 */
function chunkOwners(sc: RenderScene, em: Emitter, c: number, x0: number, y0: number, x1: number, y1: number, out: Int32Array, k: number, last: number): number {
  const full = sc.cMinX[c] >= x0 && sc.cMaxX[c] <= x1 && sc.cMinY[c] >= y0 && sc.cMaxY[c] <= y1;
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
    out[k++] = id;
  }
  return k;
}

function grown(a: Int32Array<ArrayBuffer>, used: number, need: number): Int32Array<ArrayBuffer> {
  const b = new Int32Array(Math.max(need, a.length * 2));
  b.set(a.subarray(0, used));
  return b;
}

/**
 * A rect query kept across the moves of one marquee (Engine.rectQuery). Per chunk it keeps the rect clipped
 * to the chunk's render bounds and the owners found with it. An update re-derives only the chunks whose
 * clipped rect changed, the band the rect swept since the last move; the others copy their owners. That is
 * exact: a chunk's instances lie inside its bounds, so equal clipped rects meet the same instances. A change
 * set applied since (RenderScene.changeVersion) or another chunk count re-derives every chunk.
 */
export class RectQuery {
  /** Frames among the owners of the last update (zero lets a marquee skip its frame rule). */
  frames = 0;
  /** Chunks re-derived by the last update. */
  derived = 0;
  private readonly sc: RenderScene;
  private readonly em: Emitter;
  private version = -1;
  private chunks = -1;
  /** Per chunk: 1 when the rect met it at the last update, and the clipped rect then (x0, y0, x1, y1). */
  private met = new Uint8Array(0);
  private clip = new Float64Array(0);
  /** Per chunk: its owners at [start, start + len) of `cur`, and the frames among them. */
  private start = new Int32Array(0);
  private len = new Int32Array(0);
  private nFrames = new Int32Array(0);
  /** Owners of the last update by chunk; `spare` is the next update's buffer. */
  private cur = new Int32Array(0);
  private spare = new Int32Array(0);
  private kinds: Uint8Array | null = null;

  constructor(sc: RenderScene, em: Emitter) {
    this.sc = sc;
    this.em = em;
  }

  /**
   * Nodes with a visible, unlocked instance whose render bounds meet the rect, like queryRect but in chunk
   * order with a node that spans chunks listed once per chunk. The view is valid until the next update.
   */
  update(x0: number, y0: number, x1: number, y1: number): Int32Array {
    const sc = this.sc;
    const doc = sc.doc;
    const n = sc.chunkCount;
    this.derived = 0;
    this.frames = 0;
    if (!doc) return new Int32Array(0);
    const fresh = this.version !== sc.changeVersion || this.chunks !== n;
    if (fresh) {
      this.version = sc.changeVersion;
      this.chunks = n;
      if (this.met.length < n) {
        this.met = new Uint8Array(n);
        this.clip = new Float64Array(n * 4);
        this.start = new Int32Array(n);
        this.len = new Int32Array(n);
        this.nFrames = new Int32Array(n);
      }
    }
    const kf = doc.cols.kindFlags;
    const cur = this.cur;
    let out = this.spare;
    let k = 0;
    for (let c = 0; c < n; c++) {
      const met = touches(sc, c, x0, y0, x1, y1) ? 1 : 0;
      const o = c * 4;
      const qx0 = met ? Math.max(x0, sc.cMinX[c]) : 0;
      const qy0 = met ? Math.max(y0, sc.cMinY[c]) : 0;
      const qx1 = met ? Math.min(x1, sc.cMaxX[c]) : 0;
      const qy1 = met ? Math.min(y1, sc.cMaxY[c]) : 0;
      const clip = this.clip;
      const same = !fresh && this.met[c] === met && (!met || (clip[o] === qx0 && clip[o + 1] === qy0 && clip[o + 2] === qx1 && clip[o + 3] === qy1));
      if (same) {
        const s = this.start[c];
        const l = this.len[c];
        if (out.length - k < l) out = grown(out, k, k + l);
        out.set(cur.subarray(s, s + l), k);
        this.start[c] = k;
        k += l;
        this.frames += this.nFrames[c];
        continue;
      }
      this.met[c] = met;
      clip[o] = qx0;
      clip[o + 1] = qy0;
      clip[o + 2] = qx1;
      clip[o + 3] = qy1;
      this.start[c] = k;
      let frames = 0;
      if (met) {
        if (out.length - k < CHUNK) out = grown(out, k, k + CHUNK);
        const k0 = k;
        k = chunkOwners(sc, this.em, c, x0, y0, x1, y1, out, k, -1);
        for (let i = k0; i < k; i++) if ((kf[out[i]] & KIND_MASK) === NodeKind.FRAME) frames++;
        this.derived++;
      }
      this.len[c] = k - this.start[c];
      this.nFrames[c] = frames;
      this.frames += frames;
    }
    this.spare = cur;
    this.cur = out;
    this.kinds = kf;
    return out.subarray(0, k);
  }

  /** The frames among the last update's owners (once per chunk they span): only chunks holding one are read. */
  frameHandles(): Int32Array {
    const out = new Int32Array(this.frames);
    if (!this.frames || !this.kinds) return out;
    const kf = this.kinds;
    let k = 0;
    for (let c = 0; c < this.chunks && k < out.length; c++) {
      if (!this.nFrames[c]) continue;
      const s = this.start[c];
      for (let i = s; i < s + this.len[c]; i++) if ((kf[this.cur[i]] & KIND_MASK) === NodeKind.FRAME) out[k++] = this.cur[i];
    }
    return out.subarray(0, k);
  }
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
