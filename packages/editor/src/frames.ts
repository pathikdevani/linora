// Frames as screens (editor.md "Frame tool"): the page's top-level frames, kept as one Int32Array of handles
// (no per-node objects) and rebuilt when the structure changes (at most every 300 ms on pages with more
// than 200K root children). Used for frame name labels on the overlay, label clicks, and finding the
// frame a new or dropped layer goes into. Bounds are read from the doc columns on demand.

import { KIND_MASK, NodeFlag, NodeKind, type DocCore } from '@linorahq/shared';
import type { Editor } from './editor.ts';

const BIG_ROOT = 200_000;

/** Screen-space label rects drawn in the last overlay frame (for clicks). */
export interface LabelHits {
  n: number;
  h: Int32Array;
  r: Float32Array; // x, y, w, h per label
}

export class FrameIndex {
  private readonly ed: Editor;
  private list = new Int32Array(16);
  private n = 0;
  private builtStruct = -1;
  private builtDoc: DocCore | null = null;
  private builtAt = -Infinity;
  private rootBig = false;
  readonly labels: LabelHits = { n: 0, h: new Int32Array(64), r: new Float32Array(256) };

  constructor(ed: Editor) {
    this.ed = ed;
  }

  /** Top-level frames in paint order (bottom first). Valid until the next call. */
  topLevel(): { list: Int32Array; n: number } {
    const ed = this.ed;
    const doc = ed.doc;
    if (doc !== this.builtDoc || ed.structVersion !== this.builtStruct) {
      const now = performance.now();
      // huge flat pages (5M shapes): the walk is O(root children); throttle it while the structure churns
      if (doc === this.builtDoc && this.rootBig && now - this.builtAt < 300) return { list: this.list, n: this.n };
      this.rebuild(doc);
      this.builtDoc = doc;
      this.builtStruct = ed.structVersion;
      this.builtAt = now;
    }
    return { list: this.list, n: this.n };
  }

  private rebuild(doc: DocCore) {
    const c = doc.cols;
    const kf = c.kindFlags;
    const next = c.nextSibling;
    let n = 0;
    let count = 0;
    let list = this.list;
    for (let h = doc.firstChild(0); h >= 0; h = next[h]) {
      count++;
      if ((kf[h] & KIND_MASK) !== NodeKind.FRAME) continue;
      if (n === list.length) {
        const l2 = new Int32Array(n * 2);
        l2.set(list);
        list = l2;
      }
      list[n++] = h;
    }
    this.list = list;
    this.n = n;
    this.rootBig = count > BIG_ROOT;
  }

  /** Frame whose label (drawn last frame) is under the screen point, or -1. */
  labelAt(sx: number, sy: number): number {
    const L = this.labels;
    for (let i = L.n - 1; i >= 0; i--) {
      const x = L.r[i * 4];
      const y = L.r[i * 4 + 1];
      if (sx >= x && sx <= x + L.r[i * 4 + 2] && sy >= y && sy <= y + L.r[i * 4 + 3]) return L.h[i];
    }
    return -1;
  }

  /** @internal overlay: records a drawn label. */
  pushLabel(h: number, x: number, y: number, w: number, hh: number) {
    const L = this.labels;
    if (L.n === L.h.length) {
      const h2 = new Int32Array(L.n * 2);
      h2.set(L.h);
      L.h = h2;
      const r2 = new Float32Array(L.n * 8);
      r2.set(L.r);
      L.r = r2;
    }
    L.h[L.n] = h;
    L.r.set([x, y, w, hh], L.n * 4);
    L.n++;
  }

  /**
   * Deepest visible frame containing the page point (top-most first at each level), or 0 for the page.
   * `skip(h)` excludes nodes (and their subtrees), e.g. the layers being dragged.
   */
  frameAt(px: number, py: number, skip: ((h: number) => boolean) | null = null): number {
    const doc = this.ed.doc;
    const { list, n } = this.topLevel();
    let found = 0;
    for (let i = n - 1; i >= 0; i--) {
      const h = list[i];
      if (skip?.(h) || !visible(doc, h)) continue;
      const local = toLocal(doc, h, px, py);
      if (inside(doc, h, local[0], local[1])) {
        found = h;
        break;
      }
    }
    if (found <= 0) return 0;
    // descend into nested frames (children are in the frame's local space)
    let cur = found;
    const l0 = toLocal(doc, found, px, py);
    let lx = l0[0];
    let ly = l0[1];
    outer: for (;;) {
      const c = doc.cols;
      for (let ch = doc.lastChild(cur); ch >= 0; ch = c.prevSibling[ch]) {
        if ((c.kindFlags[ch] & KIND_MASK) !== NodeKind.FRAME || skip?.(ch) || !visible(doc, ch)) continue;
        const l = toLocal(doc, ch, lx, ly);
        if (inside(doc, ch, l[0], l[1])) {
          cur = ch;
          lx = l[0];
          ly = l[1];
          continue outer;
        }
      }
      return cur;
    }
  }
}

function visible(doc: DocCore, h: number): boolean {
  return (doc.cols.kindFlags[h] & NodeFlag.VISIBLE) !== 0;
}

function inside(doc: DocCore, h: number, lx: number, ly: number): boolean {
  const c = doc.cols;
  return lx >= 0 && ly >= 0 && lx <= c.w[h] && ly <= c.h[h];
}

const tmp: [number, number] = [0, 0];

/** Point (px, py) in h's parent space -> h's local box space (rotation about the box center). Reused tuple. */
export function toLocal(doc: DocCore, h: number, px: number, py: number): [number, number] {
  const c = doc.cols;
  const r = c.rotation ? c.rotation[h] : 0;
  const x = c.x[h];
  const y = c.y[h];
  if (r === 0) {
    tmp[0] = px - x;
    tmp[1] = py - y;
    return tmp;
  }
  const cx = x + c.w[h] / 2;
  const cy = y + c.h[h] / 2;
  const cos = Math.cos(r);
  const sin = Math.sin(r);
  const dx = px - cx;
  const dy = py - cy;
  tmp[0] = cos * dx + sin * dy + c.w[h] / 2;
  tmp[1] = -sin * dx + cos * dy + c.h[h] / 2;
  return tmp;
}
