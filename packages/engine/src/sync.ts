// Doc -> engine sync, once per rendered frame (render-engine.md "Doc -> engine sync").
//
// drainChanges() gives created / deleted / changed handles. Positions in paint order (primStart) only
// move in a tail layout (Emitter.layout), which runs from the earliest position a change can affect:
//   created node                  -> from its insertion position (appends at the end of the paint
//                                    order, e.g. drawing or pasting on top, only lay out the tail chunk)
//   PARENT_INDEX change (move)    -> from min(old position, new position)
//   text / points that need more instances than the node's slot -> from the node
// Everything else re-derives chunks in place (Emitter.rederive):
//   deleted node                  -> its chunks (its instances become hidden holes; no shift)
//   geometry / style / visibility -> the node's own instances, or its subtree's for containers
//   text / points that still fit  -> the node's slot (unused instances become hidden slack)
// Selection and remote-slot changes rewrite flags only (Emitter.flags).
//
// Deferred derivation (ADR 0503). A chunk marked for re-derivation keeps its GPU contents until it is
// needed: processDirty(view, budget) derives the chunks that can be seen this frame (bounds in the
// view, or moving with a drag preview / remote slot) within a time budget, and the rest later (idle
// work). So that culling stays right meanwhile, a node whose bounds may change is queued for widening:
// processDirty first widens its chunks' render bounds by the node's new bounds (Emitter.nodeBounds),
// within the same budget, before deciding what is visible; the derivation then sets them exactly.
// Flag changes (selection, remote slots) are never deferred: drags and outlines need them.

import { Dirty, FREE_KIND, KIND_MASK, NodeKind, type ChangeSet, type DocCore } from '@linorahq/shared';
import { countOf, type Emitter, type GpuSink } from './derive.ts';
import { CHUNK, CHUNK_SHIFT } from './prims.ts';
import { DIRTY_FLAGS, DIRTY_FULL, DIRTY_LOD, f32Down, f32Up, type RenderScene } from './scene.ts';

const REDRAW_BITS = Dirty.GEOMETRY | Dirty.STYLE | Dirty.VISIBILITY | Dirty.TEXT;
/** Changes that can move a node's render bounds (STYLE only for centered strokes: lines, arrows, paths). */
const BOUNDS_BITS = Dirty.GEOMETRY | Dirty.VISIBILITY | Dirty.TEXT;
/** Chunks derived per pass between budget checks (~0.04 ms each on text-heavy chunks). */
const RUN_CHUNKS = 8;
/** At most this many insertions per apply open chunks in place; more take a tail layout (ADR 0504). */
const MAX_INSERTIONS = 8;
/** A tail of at most this many instances is laid out instead of opening chunks. */
const SMALL_TAIL = 64 * CHUNK;
/** TRANSFORMs moving fewer instances are re-derived (exact, and cheap at that size) instead of baked (ADR 0505). */
const BAKE_MIN_INSTANCES = 64 * CHUNK;
/** More merged instance ranges than this bake by the selection flags, or are re-derived. */
const MAX_BAKE_RANGES = 256;
/** Unsorted roots beyond this count are re-derived rather than sorted. */
const BAKE_SORT_LIMIT = 200_000;
/** Scratch arrays grown past this many entries by one big edit are dropped afterwards (memory). */
const SCRATCH_KEEP = 1 << 16;
const EMPTY = new Int32Array(0);

/** What can be seen this frame (page space, already padded like Renderer.classify). */
export interface DirtyView {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** A local drag preview is live: chunks with selected instances are drawn wherever they are. */
  moving: boolean;
  /** A remote drag slot is live: chunks with remote-slot instances are drawn wherever they are. */
  remote: boolean;
}

const now = () => performance.now();

function isContainer(kind: number): boolean {
  return kind === NodeKind.PAGE || kind === NodeKind.FRAME || kind === NodeKind.GROUP;
}

export interface SyncStats {
  layouts: number;
  layoutFrom: number;
  rederived: number;
  flagChunks: number;
  /** Chunks re-derived while off screen (idle work). */
  offscreen: number;
  /** Nodes whose new bounds widened a deferred chunk. */
  widened: number;
  /** Chunk insertions (openChunks) instead of tail layouts. */
  inserts: number;
  /** Tail layouts over more than SMALL_TAIL instances (the expensive kind). */
  longLayouts: number;
  /** TRANSFORMs baked on the GPU (ADR 0505). */
  bakes: number;
  ms: number;
}

export class DocSync {
  readonly stats: SyncStats = { layouts: 0, layoutFrom: -1, rederived: 0, flagChunks: 0, offscreen: 0, widened: 0, inserts: 0, longLayouts: 0, bakes: 0, ms: 0 };
  /** Set by processDirty when visible chunks are still dirty after the budget ran out (draw again). */
  visiblePending = false;
  /** Set by processDirty when a chunk derived as off-screen turned out to be in view (draw again). */
  revealed = false;
  /** Set when a deleted handle was selected (the engine rebuilds its selection list). */
  selectionDropped = false;
  /** Created / deleted / moved / renamed nodes seen (layers panel). */
  structureChanged = false;
  geometryChanged = false;

  private readonly sc: RenderScene;
  private readonly em: Emitter;
  private readonly gpu: GpuSink;

  constructor(sc: RenderScene, em: Emitter, gpu: GpuSink) {
    this.sc = sc;
    this.em = em;
    this.gpu = gpu;
  }

  private get doc(): DocCore {
    return this.sc.doc!;
  }

  /** Lays out and derives the whole doc (first frame, doc swap). */
  rebuild() {
    const sc = this.sc;
    this.widenN = this.widenAt = 0;
    sc.ensureNodes(this.doc.cols.capacity);
    sc.primStart.fill(-1);
    sc.primStart[0] = 0;
    sc.primCount = 0;
    sc.cFirst.fill(-1);
    sc.cDirty.fill(0);
    this.layoutFrom(0);
    sc.liveCount = this.doc.nodeCount - 1;
    sc.structVersion++;
    sc.geomVersion++;
    sc.changeVersion++;
  }

  // ---------------------------------------------------------------- ranges in paint order

  /** Next node in pre-order after h (into h's children when `descend`), -1 at the end. */
  private nextNode(h: number, descend: boolean): number {
    const doc = this.doc;
    const cols = doc.cols;
    if (descend && isContainer(cols.kindFlags[h] & KIND_MASK)) {
      const f = doc.firstChild(h);
      if (f >= 0) return f;
    }
    while (h >= 0 && cols.nextSibling[h] < 0) h = cols.parent[h];
    return h < 0 ? -1 : cols.nextSibling[h];
  }

  /**
   * primStart of the first laid-out node from n on in pre-order, or primCount. Nodes not laid out yet
   * (created this frame) are skipped with their subtrees, and the answer is memoized in their primStart
   * as -(pos + 2) by a second walk over the same path (no buffer), so a bulk create (662K nodes) costs
   * linear time, not one walk to the end per node. Every reader treats a negative primStart as "not laid
   * out"; the layout pass overwrites them in this same apply.
   */
  private positionFrom(n: number): number {
    const ps = this.sc.primStart;
    let result = this.sc.primCount;
    let x = n;
    let stop = -1;
    while (x >= 0) {
      const s = ps[x];
      if (s >= 0) {
        result = s;
        stop = x;
        break;
      }
      if (s < -1) {
        result = -s - 2;
        stop = x;
        break;
      }
      x = this.nextNode(x, false);
    }
    for (x = n; x >= 0 && x !== stop; x = this.nextNode(x, false)) ps[x] = -result - 2;
    return result;
  }

  /** End of h's own instances (start of the next laid-out node, children included). */
  ownEnd(h: number): number {
    return this.positionFrom(this.nextNode(h, true));
  }

  /** End of h's subtree's instances. */
  subtreeEnd(h: number): number {
    return this.positionFrom(this.nextNode(h, false));
  }

  /** Some chunk has a pending DIRTY mark (lets idle frames skip the chunk scan). */
  private anyDirty = false;

  /** Marks chunks of instances [s, e) with `kind` (DIRTY_FLAGS / DIRTY_FULL bits). */
  markRange(s: number, e: number, kind: number) {
    if (e <= s) return;
    this.anyDirty = true;
    const sc = this.sc;
    const c1 = Math.min((e - 1) >> CHUNK_SHIFT, sc.chunkCap - 1);
    for (let c = s >> CHUNK_SHIFT; c <= c1; c++) sc.cDirty[c] |= kind;
  }

  markAll(kind: number) {
    this.anyDirty = true;
    const sc = this.sc;
    for (let c = 0; c < sc.chunkCount; c++) sc.cDirty[c] |= kind;
  }

  private readonly nb = new Float64Array(4);
  /** Nodes whose chunks' bounds must be widened by their new bounds: h * 2 + (subtree ? 1 : 0). */
  private widenQ = new Int32Array(256);
  private widenN = 0;
  private widenAt = 0;

  /**
   * Marks [s, e) for full re-derivation of node h and, when the change can move h's render bounds,
   * queues h for widening (processDirty), so a deferred chunk is still drawn, hit and derived when
   * its new content is in view.
   */
  private markNode(h: number, s: number, e: number, subtree: boolean, widen: boolean) {
    if (e <= s) return;
    this.markRange(s, e, DIRTY_FULL);
    if (widen) this.queueWiden(h, subtree);
  }

  /**
   * Widens the render bounds of queued nodes' chunks by their new bounds, until `deadline`. Chunks
   * that are visible already (they are derived this frame or the next) and chunks no longer waiting
   * for derivation are skipped. Returns true when the queue is empty.
   */
  private widen(view: DirtyView | null, deadline: number): boolean {
    const sc = this.sc;
    const q = this.widenQ;
    const kf = this.doc.cols.kindFlags;
    const b = this.nb;
    let i = this.widenAt;
    for (; i < this.widenN; i++) {
      if ((i & 15) === 0 && i > this.widenAt && now() >= deadline) break;
      const h = q[i] >> 1;
      const subtree = (q[i] & 1) === 1;
      if (h >= sc.nodeCap || (kf[h] & KIND_MASK) === FREE_KIND) continue;
      const s = sc.primStart[h];
      if (s < 0) continue;
      const e = subtree ? this.subtreeEnd(h) : this.ownEnd(h);
      if (e <= s) continue;
      const c0 = s >> CHUNK_SHIFT;
      const c1 = Math.min((e - 1) >> CHUNK_SHIFT, sc.chunkCap - 1);
      let need = false;
      for (let c = c0; c <= c1 && !need; c++) need = (sc.cDirty[c] & DIRTY_FULL) !== 0 && (view === null || !this.inView(c, view));
      if (!need) continue;
      this.stats.widened++;
      if (!this.em.nodeBounds(sc, h, subtree, b)) continue;
      for (let c = c0; c <= c1; c++) {
        if (b[0] < sc.cMinX[c]) sc.cMinX[c] = f32Down(b[0]);
        if (b[1] < sc.cMinY[c]) sc.cMinY[c] = f32Down(b[1]);
        if (b[2] > sc.cMaxX[c]) sc.cMaxX[c] = f32Up(b[2]);
        if (b[3] > sc.cMaxY[c]) sc.cMaxY[c] = f32Up(b[3]);
      }
    }
    this.widenAt = i;
    if (i < this.widenN) return false;
    this.clearWiden();
    return true;
  }

  private clearWiden() {
    this.widenN = this.widenAt = 0;
    if (this.widenQ.length > SCRATCH_KEEP) this.widenQ = new Int32Array(256);
  }

  private inView(c: number, view: DirtyView): boolean {
    const sc = this.sc;
    return (
      (sc.cMaxX[c] >= view.x0 && sc.cMinX[c] <= view.x1 && sc.cMaxY[c] >= view.y0 && sc.cMinY[c] <= view.y1) ||
      (view.moving && sc.cSel[c] > 0) ||
      (view.remote && sc.cRem[c] > 0)
    );
  }

  /** Flags of h and its subtree (selection or remote slot of h changed). */
  markFlags(h: number) {
    const s = this.sc.primStart[h];
    if (s >= 0) this.markRange(s, this.subtreeEnd(h), DIRTY_FLAGS);
  }

  /**
   * Replaces the selection (Engine.setSelection; dead handles and the root are ignored). Only nodes
   * that join or leave it get their flags rewritten, so a marquee over millions of nodes re-flags the
   * band it swept since the last move, not every chunk.
   */
  select(handles: ArrayLike<number>) {
    const sc = this.sc;
    const old = sc.selection;
    if (handles.length === 0 && old.length === 0) return;
    const kf = this.doc.cols.kindFlags;
    // the new set is built in the all-zero spare bitset, then the two swap
    if (sc.selSpare.length !== sc.selBits.length) sc.selSpare = new Uint32Array(sc.selBits.length);
    const next = sc.selSpare;
    // above this many changed nodes (an eighth of the instances), re-flagging every chunk is cheaper
    const limit = Math.max(sc.chunkCount, sc.primCount >> 3);
    let changed = 0;
    const out = new Int32Array(handles.length);
    let k = 0;
    for (let i = 0; i < handles.length; i++) {
      const h = handles[i];
      if (h <= 0 || h >= sc.nodeCap || (kf[h] & 31) === 31) continue;
      const w = h >>> 5;
      const bit = 1 << (h & 31);
      if (next[w] & bit) continue;
      next[w] |= bit;
      out[k++] = h;
      if (!sc.isSelected(h) && changed++ < limit) this.markFlags(h);
    }
    for (let i = 0; i < old.length; i++) {
      const h = old[i];
      if ((next[h >>> 5] & (1 << (h & 31))) === 0 && changed++ < limit) this.markFlags(h);
    }
    if (changed > limit) this.markAll(DIRTY_FLAGS);
    // every set bit of the old bitset belongs to a handle in `old` (elsewhere bits are only cleared):
    // clearing their words zeroes it for the next call
    const prev = sc.selBits;
    for (let i = 0; i < old.length; i++) prev[old[i] >>> 5] = 0;
    sc.selBits = next;
    sc.selSpare = prev;
    sc.selection = k === out.length ? out : out.slice(0, k);
    sc.selCount = k;
    sc.selVersion++;
  }

  // ---------------------------------------------------------------- change sets

  apply(cs: ChangeSet) {
    const sc = this.sc;
    const doc = this.doc;
    const kf = doc.cols.kindFlags;
    sc.changeVersion++;
    sc.ensureNodes(doc.cols.capacity);
    const ps = sc.primStart;
    this.unlaidN = 0;
    this.growN = 0;
    // TRANSFORMs first, on the GPU, while every position is still the old one (ADR 0505)
    this.bakeTransforms(cs);
    for (let i = 0; i < cs.deleted.length; i++) {
      const h = cs.deleted[i];
      const s = ps[h];
      if (s >= 0) this.markHole(h, s);
      ps[h] = -1;
      if (sc.isSelected(h)) {
        sc.setSelBit(h, false);
        this.selectionDropped = true;
      }
      if (sc.remote) sc.remote[h] = 0;
    }
    this.created = cs.created;
    for (let i = 0; i < cs.created.length; i++) {
      const h = cs.created[i];
      ps[h] = -1;
      sc.setSelBit(h, false);
      if (sc.remote) sc.remote[h] = 0;
    }
    // moves: the old place becomes holes and the subtree is laid out again where it is now
    for (let i = 0; i < cs.changed.length; i++) {
      const h = cs.changed[i];
      if (!(cs.changedBits[i] & Dirty.STRUCTURE) || ps[h] < 0 || (kf[h] & KIND_MASK) === FREE_KIND) continue;
      this.unlaySubtree(h);
    }
    // TRANSFORM roots (ADR 0505): their subtrees moved rigidly; re-derive them where they are now
    const tfs = cs.transforms;
    for (let t = 0; t < tfs.length; t++) {
      if (this.baked[t]) continue;
      const roots = tfs[t].roots;
      for (let i = 0; i < roots.length; i++) {
        const h = roots[i];
        if (h <= 0 || h >= sc.nodeCap || ps[h] < 0 || (kf[h] & KIND_MASK) === FREE_KIND) continue;
        this.markNode(h, ps[h], this.subtreeEnd(h), true, true);
      }
    }
    for (let i = 0; i < cs.changed.length; i++) {
      const h = cs.changed[i];
      const bits = cs.changedBits[i];
      const s = ps[h];
      if (s < 0) continue;
      const kind = kf[h] & KIND_MASK;
      if (kind === FREE_KIND) continue;
      if (!(bits & REDRAW_BITS)) continue;
      const widen = (bits & BOUNDS_BITS) !== 0 || ((bits & Dirty.STYLE) !== 0 && (kind === NodeKind.LINE || kind === NodeKind.ARROW || kind === NodeKind.PATH));
      // a text node's instance count depends on its content only; a path's on its points (GEOMETRY)
      if ((kind === NodeKind.TEXT && bits & Dirty.TEXT) || (kind === NodeKind.PATH && bits & Dirty.GEOMETRY)) {
        const end = this.ownEnd(h);
        if (countOf(doc, h) > end - s) this.pushGrow(h);
        else this.markNode(h, s, end, false, widen);
        continue;
      }
      if (isContainer(kind)) this.markNode(h, s, this.subtreeEnd(h), true, widen);
      else this.markNode(h, s, this.ownEnd(h), false, widen);
    }
    this.place();
    if (cs.created.length || cs.deleted.length) this.structureChanged = true;
    for (let i = 0; i < cs.changed.length; i++) {
      const b = cs.changedBits[i];
      if (b & (Dirty.STRUCTURE | Dirty.NAME | Dirty.VISIBILITY)) this.structureChanged = true;
      if (b & (Dirty.GEOMETRY | Dirty.STRUCTURE | Dirty.TEXT)) this.geometryChanged = true;
    }
    if (cs.created.length || cs.deleted.length || tfs.length) this.geometryChanged = true;
    sc.liveCount = doc.nodeCount - 1;
  }

  // ---------------------------------------------------------------- TRANSFORM bake (ADR 0505)

  /** Per transform of the current change set: 1 = baked on the GPU, 0 = re-derived. */
  private baked = new Uint8Array(8);
  private rng = new Int32Array(64);
  private impRuns = new Int32Array(64);

  private bakeTransforms(cs: ChangeSet) {
    const tfs = cs.transforms;
    if (this.baked.length < tfs.length) this.baked = new Uint8Array(tfs.length * 2);
    this.baked.fill(0);
    if (!tfs.length) return;
    // a move in the same change set shifts positions under the ranges: re-derive everything instead
    for (let i = 0; i < cs.changed.length; i++) if (cs.changedBits[i] & Dirty.STRUCTURE) return;
    for (let t = 0; t < tfs.length; t++) if (this.bakeOne(tfs[t].roots, tfs[t].dx, tfs[t].dy)) this.baked[t] = 1;
    if (this.rng.length > SCRATCH_KEEP) this.rng = new Int32Array(64);
  }

  /** True when some ancestor of h (below the page) is rotated: its parent-space delta is not the page delta. */
  private rotatedAbove(h: number): boolean {
    const cols = this.doc.cols;
    const rot = cols.rotation;
    if (!rot) return false;
    for (let a = cols.parent[h]; a > 0; a = cols.parent[a]) if (rot[a] !== 0) return true;
    return false;
  }

  /**
   * Bakes one TRANSFORM on the GPU: the roots' subtrees are instance ranges in paint order; the
   * merged ranges are translated by transform feedback, and chunks the ranges cover completely
   * have their bounds and LOD slots translated too (nothing is derived). Chunks covered in part get
   * bounds that hold both places and wait for re-derivation (their LOD groups mix moved and unmoved
   * instances). With many ranges (a scattered selection) the bake moves the selected instances
   * instead, when the roots are exactly the selection. False = re-derive this transform.
   */
  private bakeOne(roots: Int32Array, dx: number, dy: number): boolean {
    const sc = this.sc;
    const kf = this.doc.cols.kindFlags;
    const ps = sc.primStart;
    if (dx === 0 && dy === 0) return true;
    if (this.rng.length < roots.length * 2) this.rng = new Int32Array(roots.length * 2);
    const rng = this.rng;
    let n = 0;
    let total = 0;
    let sorted = true;
    let last = -1;
    let valid = 0;
    let allSel = true;
    for (let i = 0; i < roots.length; i++) {
      const h = roots[i];
      if (h <= 0 || h >= sc.nodeCap || ps[h] < 0 || (kf[h] & KIND_MASK) === FREE_KIND) continue;
      if (this.rotatedAbove(h)) return false;
      valid++;
      if (!sc.isSelected(h)) allSel = false;
      const s = ps[h];
      const e = this.subtreeEnd(h);
      if (e <= s) continue;
      if (s < last) sorted = false;
      last = s;
      rng[n * 2] = s;
      rng[n * 2 + 1] = e;
      n++;
      total += e - s;
    }
    if (n === 0) return true;
    if (total < BAKE_MIN_INSTANCES) return false;
    if (!sorted) {
      if (n > BAKE_SORT_LIMIT) return false;
      const order = new Float64Array(n);
      // start * 2^18 + index stays exact in a double (start < 2^27, index < BAKE_SORT_LIMIT < 2^18)
      for (let i = 0; i < n; i++) order[i] = rng[i * 2] * 262144 + i;
      order.sort();
      const copy = rng.slice(0, n * 2);
      for (let i = 0; i < n; i++) {
        const j = order[i] % 262144;
        rng[i * 2] = copy[j * 2];
        rng[i * 2 + 1] = copy[j * 2 + 1];
      }
    }
    // merge touching ranges; an overlap means a root inside another root's subtree (moved twice)
    let m = 0;
    for (let i = 0; i < n; i++) {
      const s = rng[i * 2];
      const e = rng[i * 2 + 1];
      if (m > 0 && s < rng[m * 2 - 1]) return false;
      if (m > 0 && s === rng[m * 2 - 1]) rng[m * 2 - 1] = e;
      else {
        rng[m * 2] = s;
        rng[m * 2 + 1] = e;
        m++;
      }
    }
    const bySel = m > MAX_BAKE_RANGES;
    if (bySel) {
      // the selected flags on the GPU must be exactly these subtrees, and current
      if (!allSel || valid !== sc.selCount) return false;
      for (let c = 0; c < sc.chunkCount; c++) if (sc.cDirty[c] & DIRTY_FLAGS) return false;
    }
    const pad = (v: number) => 1e-3 + 2.4e-7 * Math.abs(v);
    const lo = (v: number, d: number) => f32Down(v + d - pad(v + d));
    const hi = (v: number, d: number) => f32Up(v + d + pad(v + d));
    const shift = (c: number) => {
      sc.cMinX[c] = lo(sc.cMinX[c], dx);
      sc.cMaxX[c] = hi(sc.cMaxX[c], dx);
      sc.cMinY[c] = lo(sc.cMinY[c], dy);
      sc.cMaxY[c] = hi(sc.cMaxY[c], dy);
      sc.gMinX[c] = lo(sc.gMinX[c], dx);
      sc.gMaxX[c] = hi(sc.gMaxX[c], dx);
      sc.gMinY[c] = lo(sc.gMinY[c], dy);
      sc.gMaxY[c] = hi(sc.gMaxY[c], dy);
    };
    const both = (c: number) => {
      // moved and unmoved instances: bounds over both places, then re-derive (LOD groups, exact bounds)
      if (sc.cMinX[c] <= sc.cMaxX[c]) {
        sc.cMinX[c] = Math.min(sc.cMinX[c], lo(sc.cMinX[c], dx));
        sc.cMaxX[c] = Math.max(sc.cMaxX[c], hi(sc.cMaxX[c], dx));
        sc.cMinY[c] = Math.min(sc.cMinY[c], lo(sc.cMinY[c], dy));
        sc.cMaxY[c] = Math.max(sc.cMaxY[c], hi(sc.cMaxY[c], dy));
      }
      sc.cDirty[c] |= DIRTY_FULL;
      this.anyDirty = true;
    };
    let k = 0;
    const full = (c: number) => {
      if (k > 0 && this.impRuns[k * 2 - 1] === c) this.impRuns[k * 2 - 1] = c + 1;
      else {
        if (this.impRuns.length < (k + 1) * 2) {
          const a = new Int32Array(this.impRuns.length * 2);
          a.set(this.impRuns);
          this.impRuns = a;
        }
        this.impRuns[k * 2] = c;
        this.impRuns[k * 2 + 1] = c + 1;
        k++;
      }
    };
    if (bySel) {
      for (let c = 0; c < sc.chunkCount; c++) {
        if (sc.cSel[c] === 0) continue;
        if (sc.cSel[c] === sc.cLive[c] && !(sc.cDirty[c] & DIRTY_FULL)) shift(c);
        else both(c);
      }
    } else {
      for (let i = 0; i < m; i++) {
        const s = rng[i * 2];
        const e = rng[i * 2 + 1];
        for (let c = s >> CHUNK_SHIFT; c <= (e - 1) >> CHUNK_SHIFT; c++) {
          const covered = c << CHUNK_SHIFT >= s && Math.min((c + 1) << CHUNK_SHIFT, sc.primCount) <= e;
          if (covered && !(sc.cDirty[c] & DIRTY_FULL)) {
            shift(c);
            full(c);
          } else both(c);
        }
      }
    }
    this.gpu.bakeTranslate(rng, m, this.impRuns, k, dx, dy, bySel);
    this.stats.bakes++;
    sc.geomVersion++;
    return true;
  }

  // ---------------------------------------------------------------- insertion (ADR 0504)

  /** Nodes without a position this apply: the change set's created ones, and those taken out by a move. */
  private created: Int32Array = new Int32Array(0);
  private unlaid = new Int32Array(64);
  private unlaidN = 0;
  /** Starts of unlaid runs (only the first MAX_INSERTIONS + 1 are kept). */
  private readonly runs = new Int32Array(MAX_INSERTIONS + 1);
  /** Text / path nodes that outgrew their slot this apply. */
  private grow = new Int32Array(16);
  private growN = 0;

  private pushUnlaid(h: number) {
    if (this.unlaidN === this.unlaid.length) {
      const a = new Int32Array(this.unlaid.length * 2);
      a.set(this.unlaid);
      this.unlaid = a;
    }
    this.unlaid[this.unlaidN++] = h;
  }

  private pushGrow(h: number) {
    if (this.growN === this.grow.length) {
      const a = new Int32Array(this.grow.length * 2);
      a.set(this.grow);
      this.grow = a;
    }
    this.grow[this.growN++] = h;
  }

  /** Takes h's subtree out of the layout (every node gets primStart -1); its old place becomes holes. */
  private unlaySubtree(h: number) {
    const ps = this.sc.primStart;
    const after = this.nextNode(h, false);
    for (let x = h; x >= 0 && x !== after; x = this.nextNode(x, true)) {
      if (ps[x] >= 0) this.markHole(x, ps[x]);
      if (ps[x] !== -1) this.pushUnlaid(x);
      ps[x] = -1;
    }
  }

  /**
   * Node x (deleted or moved) leaves its instances at s: re-derive its chunk and every following
   * chunk its instances continue into (their anchor is x), so no stale part of it stays on screen
   * while others are deferred. Anchors naming x are dropped (it is no longer there).
   */
  private markHole(x: number, s: number) {
    const sc = this.sc;
    let c = s >> CHUNK_SHIFT;
    if (c >= sc.chunkCap) return;
    this.markRange(s, s + 1, DIRTY_FULL);
    if (sc.cFirst[c] === x) sc.cFirst[c] = -1;
    for (c++; c < sc.chunkCount && sc.cFirst[c] === x; c++) {
      sc.cDirty[c] |= DIRTY_FULL;
      sc.cFirst[c] = -1;
    }
  }

  /** primStart of the first laid-out node from n on in pre-order, or primCount (no memo; see positionFrom). */
  private laidStartFrom(n: number): number {
    const ps = this.sc.primStart;
    for (let x = n; x >= 0; x = this.nextNode(x, false)) if (ps[x] >= 0) return ps[x];
    return this.sc.primCount;
  }

  /** The node before h in pre-order, -1 before the root. */
  private prevNode(h: number): number {
    const doc = this.doc;
    const cols = doc.cols;
    const p = cols.prevSibling[h];
    if (p < 0) return cols.parent[h];
    let y = p;
    while (isContainer(cols.kindFlags[y] & KIND_MASK)) {
      const l = doc.lastChild(y);
      if (l < 0) break;
      y = l;
    }
    return y;
  }

  /** Instances of h's subtree. */
  private subtreeCount(h: number): number {
    const after = this.nextNode(h, false);
    let n = 0;
    for (let x = h; x >= 0 && x !== after; x = this.nextNode(x, true)) n += countOf(this.doc, x);
    return n;
  }

  /**
   * Gives every unlaid node and every grown node room in the paint order. A few insertions (a create,
   * a paste, a move, a text that outgrew its slot) are placed in the gap before the next laid-out
   * node, opening whole chunks there when the gap is too small (openChunks: later positions shift by
   * whole chunks, so their chunks move on the GPU instead of being re-derived) with slack for later
   * growth. Many insertions, or a short tail, take a tail layout instead (it also compacts holes).
   */
  private place() {
    try {
      this.placeUnlaid();
    } finally {
      this.created = EMPTY;
      this.unlaidN = 0;
      if (this.unlaid.length > SCRATCH_KEEP) this.unlaid = new Int32Array(64); // after moving a huge subtree
    }
  }

  /** Unlaid node i of this apply (created ones first, then moved ones). */
  private unlaidAt(i: number): number {
    const n = this.created.length;
    return i < n ? this.created[i] : this.unlaid[i - n];
  }

  /** Starts a run: unlaid, under a laid-out parent, and its previous sibling (if any) is laid out. */
  private isRunStart(h: number): boolean {
    const ps = this.sc.primStart;
    const cols = this.doc.cols;
    const p = cols.parent[h];
    if ((cols.kindFlags[h] & KIND_MASK) === FREE_KIND || p < 0 || ps[p] < 0) return false;
    const prev = cols.prevSibling[h];
    return prev < 0 || ps[prev] >= 0;
  }

  private placeUnlaid() {
    const ps = this.sc.primStart;
    const total = this.created.length + this.unlaidN;
    for (let i = 0; i < total; i++) ps[this.unlaidAt(i)] = -1; // drop positionFrom memos
    // runs of unlaid siblings under a laid-out parent (a paste, a drop of many layers): one insertion each
    let roots = 0;
    for (let i = 0; i < total; i++) {
      const h = this.unlaidAt(i);
      if (!this.isRunStart(h)) continue;
      if (roots <= MAX_INSERTIONS) this.runs[roots] = h;
      roots++;
    }
    const events = roots + this.growN;
    if (events === 0) return;
    let from = Infinity;
    for (let i = 0; i < this.growN; i++) from = Math.min(from, ps[this.grow[i]]);
    if (events > MAX_INSERTIONS) {
      // bulk creates (generators, big pastes): the memoized walk keeps this linear
      for (let i = 0; i < total; i++) {
        const h = this.unlaidAt(i);
        if (this.isRunStart(h)) from = Math.min(from, this.positionFrom(this.nextNode(h, false)));
      }
      this.layoutFrom(from);
      return;
    }
    for (let i = 0; i < roots; i++) from = Math.min(from, this.laidStartFrom(this.nextNode(this.runs[i], false)));
    if (this.sc.primCount - from <= SMALL_TAIL) {
      this.layoutFrom(from);
      return;
    }
    for (let i = 0; i < this.growN; i++) this.insertGrow(this.grow[i]);
    for (let i = 0; i < roots; i++) this.insertRun(this.runs[i]);
    this.sc.structVersion++;
    this.sc.geomVersion++;
  }

  /** A text / path node needs more instances than its slot: open chunks after it. */
  private insertGrow(h: number) {
    const ps = this.sc.primStart;
    const s = ps[h];
    if (s < 0) return;
    const q0 = this.laidStartFrom(this.nextNode(h, true));
    const n = countOf(this.doc, h);
    let q = q0;
    let lo = s;
    if (n > q - s) {
      q += this.openChunks(q0, n - (q0 - s), n, h);
      lo = Math.min(s, (q0 >> CHUNK_SHIFT) << CHUNK_SHIFT);
    }
    this.markRange(lo, q, DIRTY_FULL);
    this.queueWiden(h, false);
  }

  /**
   * Lays out the run of unlaid siblings starting at r (with their subtrees) in the gap after the
   * laid-out node before it.
   */
  private insertRun(r: number) {
    const ps = this.sc.primStart;
    const sib = this.doc.cols.nextSibling;
    if (ps[r] >= 0) return;
    let last = r;
    let n = this.subtreeCount(r);
    while (sib[last] >= 0 && ps[sib[last]] < 0) {
      last = sib[last];
      n += this.subtreeCount(last);
    }
    const q0 = this.laidStartFrom(this.nextNode(last, false));
    let prev = this.prevNode(r);
    while (prev >= 0 && ps[prev] < 0) prev = this.prevNode(prev);
    let p0 = prev < 0 ? 0 : ps[prev] + countOf(this.doc, prev);
    if (p0 > q0) p0 = q0;
    let q = q0;
    let lo = p0;
    if (n > q - p0) {
      q += this.openChunks(q0, n - (q0 - p0), n, prev);
      lo = Math.min(p0, (q0 >> CHUNK_SHIFT) << CHUNK_SHIFT);
    }
    const after = this.nextNode(last, false);
    let p = p0;
    for (let x = r; x >= 0 && x !== after; x = this.nextNode(x, true)) {
      ps[x] = p;
      p += countOf(this.doc, x);
    }
    this.markRange(lo, q, DIRTY_FULL);
    for (let x = r; ; x = sib[x]) {
      this.queueWiden(x, true);
      if (x === last) break;
    }
  }

  /**
   * Opens whole chunks at the chunk of position q (the start of the first node that must move):
   * enough for `deficit` more instances plus slack for later growth (max(32, n / 2) of an n-instance
   * node). Positions >= q shift by the opened chunks; the chunks from q's chunk on move on the GPU
   * and in the chunk metadata (q's chunk is kept in place too, for the nodes before q in it; the
   * caller re-derives it). `before` is the last laid-out node before the insertion point in pre-order:
   * nodes up to it keep their positions even when they sit exactly at q (no instances of their own:
   * the root, groups, an empty text). Returns the shift in instances.
   */
  private openChunks(q: number, deficit: number, n: number, before: number): number {
    const sc = this.sc;
    const k = Math.ceil((deficit + Math.max(32, n >> 1)) / CHUNK);
    const shift = k << CHUNK_SHIFT;
    const cb = q >> CHUNK_SHIFT;
    const oldChunks = sc.chunkCount;
    sc.ensureChunks(oldChunks + k);
    sc.primCap = this.gpu.ensureCapacity(sc.primCount + shift, oldChunks + k, sc.primCount);
    const ps = sc.primStart;
    for (let x = 0; x < sc.nodeCap; x++) if (ps[x] >= q) ps[x] += shift;
    // positions are monotonic in pre-order: the nodes before the insertion point that sat at q are the
    // laid-out ones just before it
    for (let x = before; x >= 0; x = this.prevNode(x)) {
      if (ps[x] < 0) continue;
      if (ps[x] !== q + shift) break;
      ps[x] = q;
    }
    sc.shiftChunks(cb, k, oldChunks);
    if (cb < oldChunks) this.gpu.moveChunks(cb, k, oldChunks);
    sc.primCount += shift;
    sc.holes += shift - deficit;
    this.stats.inserts++;
    this.anyDirty = true;
    return shift;
  }

  private queueWiden(h: number, subtree: boolean) {
    if (this.widenN === this.widenQ.length) {
      const q = new Int32Array(this.widenQ.length * 2);
      q.set(this.widenQ);
      this.widenQ = q;
    }
    this.widenQ[this.widenN++] = h * 2 + (subtree ? 1 : 0);
  }

  /** Tail layout from instance position `from` (every chunk from its anchor's chunk on is rebuilt). */
  layoutFrom(from: number) {
    const sc = this.sc;
    const doc = this.doc;
    const kf = doc.cols.kindFlags;
    // anchor: a laid-out node strictly before `from` (unaffected by construction), else the root
    let anchor = 0;
    const limit = Math.min(from - 1, (from >> CHUNK_SHIFT) << CHUNK_SHIFT);
    for (let k = Math.min(from >> CHUNK_SHIFT, sc.chunkCap - 1); k >= 0 && limit >= 0; k--) {
      const h = sc.cFirst[k];
      if (h <= 0 || h >= sc.nodeCap || (kf[h] & KIND_MASK) === FREE_KIND) continue;
      const s = sc.primStart[h];
      if (s >= 0 && s <= limit) {
        anchor = h;
        break;
      }
    }
    if (anchor === 0) sc.primStart[0] = 0;
    const c0 = sc.primStart[anchor] >> CHUNK_SHIFT;
    if (sc.primCount - from > SMALL_TAIL) this.stats.longLayouts++;
    const end = this.em.layout(sc, this.gpu, anchor);
    for (let c = c0; c < sc.chunkCap; c++) sc.cDirty[c] = 0;
    this.stats.layouts++;
    this.stats.layoutFrom = from;
    sc.structVersion++;
    sc.geomVersion++;
    return end;
  }

  /**
   * Derives dirty chunks. Without a view: all of them, now (tests, rebuild-like callers). With a view:
   *   1. flag-only work everywhere (selection and remote slots must be current for drags), and the
   *      flags of off-screen chunks that also wait for a full re-derivation;
   *   2. chunks that can be seen (DirtyView), full re-derivation, until `budgetMs` is used up
   *      (visiblePending tells the caller to draw again);
   *   3. with `offscreen`, the remaining chunks within what is left of the budget (idle work).
   * A tail layout (a node outgrew its slot) always runs to completion.
   */
  processDirty(view: DirtyView | null = null, budgetMs = Infinity, offscreen = true) {
    this.visiblePending = false;
    if (!this.anyDirty) {
      this.clearWiden();
      return;
    }
    const sc = this.sc;
    const t0 = now();
    // 0. widen deferred chunks by their nodes' new bounds (everything is derived without a view)
    if (view === null) this.clearWiden();
    else if (!this.widen(view, t0 + budgetMs)) this.visiblePending = true;
    const vis = (c: number) => view === null || this.inView(c, view);
    // 1. flags (never deferred)
    let c = 0;
    while (c < sc.chunkCount) {
      const k = sc.cDirty[c];
      if (!(k & DIRTY_FLAGS) || (k & DIRTY_FULL && vis(c))) {
        c++;
        continue;
      }
      let e = c;
      while (e < sc.chunkCount && sc.cDirty[e] & DIRTY_FLAGS && !(sc.cDirty[e] & DIRTY_FULL && vis(e))) e++;
      for (let i = c; i < e; i++) sc.cDirty[i] &= ~DIRTY_FLAGS;
      this.em.flags(sc, this.gpu, c, e - 1);
      this.stats.flagChunks += e - c;
      c = e;
    }
    // 2. visible full re-derivations, then 3. off-screen ones
    let left = false;
    for (let pass = 0; pass < 2; pass++) {
      if (pass === 1 && (!offscreen || view === null)) break;
      // pass 0: visible chunks waiting for a full derivation; pass 1 (idle): off-screen ones, and
      // chunks whose instances are current but whose impostors are stale (DIRTY_LOD) wherever they are
      const want = (c: number) => {
        const k = sc.cDirty[c];
        if (k & DIRTY_FULL) return vis(c) === (pass === 0);
        return (pass === 1 || view === null) && (k & DIRTY_LOD) !== 0;
      };
      c = 0;
      while (c < sc.chunkCount) {
        if (!want(c)) {
          c++;
          continue;
        }
        if (now() - t0 >= budgetMs) {
          left = true;
          if (pass === 0) this.visiblePending = true;
          break;
        }
        let e = c;
        while (e < sc.chunkCount && e - c < RUN_CHUNKS && want(e)) e++;
        for (let i = c; i < e; i++) sc.cDirty[i] = 0;
        const need = this.em.rederive(sc, this.gpu, c, e - 1);
        this.stats.rederived += e - c;
        if (pass === 1) {
          this.stats.offscreen += e - c;
          // its bounds were not widened yet and the new content is in view after all
          for (let i = c; i < e && view !== null && !this.revealed; i++) if (this.inView(i, view)) this.revealed = true;
        }
        if (need >= 0) {
          this.layoutFrom(need);
          continue;
        }
        sc.geomVersion++;
        c = e;
      }
      if (left) break;
    }
    this.anyDirty = left || this.scanDirty();
    if (!this.anyDirty) this.clearWiden();
  }

  private scanDirty(): boolean {
    const sc = this.sc;
    for (let c = 0; c < sc.chunkCount; c++) if (sc.cDirty[c]) return true;
    return false;
  }

  /** Chunks still waiting for derivation (deferred off-screen work, or visible work past the budget). */
  pendingWork(): boolean {
    return this.anyDirty;
  }

  /** Nodes still waiting for their chunks' bounds to be widened (until then, culling may lag a frame). */
  get widenPending(): number {
    return this.widenN - this.widenAt;
  }

  /** True when chunk c waits for a full re-derivation (its GPU contents and metadata are stale). */
  isStale(c: number): boolean {
    return (this.sc.cDirty[c] & DIRTY_FULL) !== 0;
  }

  get pendingChunks(): number {
    let n = 0;
    for (let c = 0; c < this.sc.chunkCount; c++) if (this.sc.cDirty[c]) n++;
    return n;
  }
}

export { CHUNK };
