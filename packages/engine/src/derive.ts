// Per-chunk instance derivation from the doc (render-engine.md, ADR 0024).
//
// The Emitter walks the doc in pre-order (= paint order) with an ancestor stack (world matrix, inherited
// opacity / visibility / selection / lock / remote slot) and writes each node's instances into a staging
// buffer covering STAGE_CHUNKS chunks. Each full chunk is finalized (render + geometry bounds, big
// instances, LOD groups -> impostor quads, live/selected/remote counts) and the stage is uploaded in one
// bufferSubData per buffer. Nothing per instance is kept on the CPU afterwards.
//
// Instances per node: rect/ellipse/polygon/star/line/arrow 1, frame 1 (its box), group/page 0, text one
// glyph per non-space code point (wrapped with @linorahq/doc/text forEachLine, the shared metrics), path one
// line segment per consecutive point pair. Node geometry is parent-relative (doc localMatrix semantics:
// x/y = top-left of the unrotated box, rotation about the box center).
//
// Modes
//   LAYOUT    assign primStart compactly from an anchor node to the end of the doc and derive every chunk
//             from the anchor's chunk on (tail rebuild; drops holes in the tail).
//   REDERIVE  positions fixed: derive chunks c0..c1 from primStart; gaps between nodes (deleted nodes,
//             shrunk text) become hidden empty instances. Returns needLayout if a node outgrew its slot.
//   FLAGS     positions and geometry fixed: rewrite only the flags words (selection / remote slots).
//   HIT       derive one chunk into the stage with owners, for hit testing and marquee (no upload).
//   BOUNDS    render bounds of one node (or subtree) from the doc, nothing written: lets DocSync widen the
//             bounds of a chunk whose re-derivation it defers (ADR 0503).

import { FREE_KIND, KIND_MASK, NodeFlag, NodeKind, TextAlign, TextSizing, type DocCore } from '@linorahq/shared';
import { FONT_METRICS, advanceUnits, forEachLine, lineHeightPx } from '@linorahq/doc/text';
import { FONT, FONT_PX, glyphIndex } from './font.ts';
import {
  BIG_AREA,
  BIG_SLOTS,
  CHUNK,
  CHUNK_SHIFT,
  F_HIDDEN,
  F_SELECTED,
  GROUP_EXTENT,
  GROUP_JUMP,
  GROUP_MAX,
  GLYPH_OVERHANG,
  GROUPS_PER_CHUNK,
  IMP_SLOTS,
  STRIDE,
  T_ARROW,
  T_ELLIPSE,
  T_GLYPH,
  T_LINE,
  T_RECT,
  T_TRIANGLE,
  arrowHeadLen,
  instGeomBounds,
  instRenderBounds,
} from './prims.ts';
import { f32Down, f32Up, type RenderScene } from './scene.ts';

/** Where finished stages go (the renderer). */
export interface GpuSink {
  /** Returns the GPU capacity in instances. */
  ensureCapacity(primCap: number, chunkCap: number, keepPrims: number): number;
  uploadInstances(firstPrim: number, count: number, inst: Uint8Array, flags: Uint8Array): void;
  uploadFlags(firstPrim: number, count: number, flags: Uint8Array): void;
  uploadImpostors(firstChunk: number, nChunks: number, imp: Uint8Array, impFlags: Uint8Array, flagsOnly: boolean): void;
  /**
   * Chunk insertion (ADR 0504): copies the instances, flags and LOD slots of chunks [c, nChunks) to
   * [c + k, nChunks + k) (capacity already ensured) and hides the instances and LOD slots of chunks
   * (c, c + k), which hold no content yet. Chunk c keeps its data (the caller re-derives it).
   */
  moveChunks(c: number, k: number, nChunks: number): void;
  /**
   * TRANSFORM bake (ADR 0505): adds (dx, dy) to the centre of the instances in the [start, end) pairs
   * of `inst` and of the LOD slots of the [c0, c1) chunk pairs of `imp` (f32 add, as the GPU does);
   * with `selectedOnly`, of every instance and LOD slot whose flags have the selected bit instead.
   */
  bakeTranslate(inst: Int32Array, nInst: number, imp: Int32Array, nImp: number, dx: number, dy: number, selectedOnly: boolean): void;
}

export const STAGE_CHUNKS = 32;
const MASK = CHUNK - 1;
const EMPTY_BYTES = new Uint8Array(0);
const UPM = FONT_METRICS.unitsPerEm;

// inherited flag bits on the ancestor stack
const H_HIDDEN = 1;
const H_SELECTED = 2;
const H_LOCKED = 4;

export const MODE_LAYOUT = 0;
export const MODE_REDERIVE = 1;
export const MODE_FLAGS = 2;
export const MODE_HIT = 3;
/** Owners and flags only (no geometry), for chunks a marquee covers completely. */
export const MODE_OWNERS = 4;
/** Render bounds of a node or subtree, nothing written (nodeBounds). */
export const MODE_BOUNDS = 5;

function isContainer(kind: number): boolean {
  return kind === NodeKind.PAGE || kind === NodeKind.FRAME || kind === NodeKind.GROUP;
}

/** Instances a node contributes (must equal what emit() writes). */
export function countOf(doc: DocCore, h: number): number {
  const kind = doc.cols.kindFlags[h] & KIND_MASK;
  switch (kind) {
    case NodeKind.GROUP:
    case NodeKind.PAGE:
    case FREE_KIND:
      return 0;
    case NodeKind.TEXT: {
      const v = doc.textView(h);
      if (!v) return 0;
      const b = v.bytes;
      let n = 0;
      for (let i = v.start; i < v.end; i++) {
        const c = b[i];
        if (c !== 32 && c !== 10 && (c < 0x80 || c >= 0xc0)) n++;
      }
      return n;
    }
    case NodeKind.PATH: {
      const v = doc.pointsView(h);
      if (!v) return 0;
      return Math.max(0, ((v.end - v.start) >> 1) - 1);
    }
    default:
      return 1;
  }
}

export class Emitter {
  // ---- staging (fixed size; reused by every run)
  readonly su32 = new Uint32Array(STAGE_CHUNKS * CHUNK * STRIDE);
  readonly sf32 = new Float32Array(this.su32.buffer);
  readonly su8 = new Uint8Array(this.su32.buffer);
  readonly sflags = new Uint8Array(STAGE_CHUNKS * CHUNK * 4);
  /** The flags words as u32 (byte 0 = selected/hidden, byte 1 = remote slot; little-endian). */
  private readonly sflags32 = new Uint32Array(this.sflags.buffer);
  /** Owner node and lock bit per instance: queries (HIT / OWNERS) derive one chunk, so one chunk long. */
  readonly sowner = new Int32Array(CHUNK);
  readonly slocked = new Uint8Array(CHUNK);
  readonly simp = new Uint32Array(STAGE_CHUNKS * IMP_SLOTS * STRIDE);
  private readonly simpF = new Float32Array(this.simp.buffer);
  private readonly simpU8 = new Uint8Array(this.simp.buffer);
  readonly simpFlags = new Uint8Array(STAGE_CHUNKS * IMP_SLOTS * 4);
  // ---- per-chunk LOD scratch (POC Scene.flushBounds)
  private readonly fbBox = new Float64Array(CHUNK * 4);
  private readonly fbCol = new Uint32Array(CHUNK);
  private readonly fbW = new Float64Array(CHUNK);
  private readonly grMinX = new Float64Array(GROUPS_PER_CHUNK);
  private readonly grMinY = new Float64Array(GROUPS_PER_CHUNK);
  private readonly grMaxX = new Float64Array(GROUPS_PER_CHUNK);
  private readonly grMaxY = new Float64Array(GROUPS_PER_CHUNK);
  private readonly grImp = new Uint32Array(GROUPS_PER_CHUNK);
  private grSubArea = 0;
  private readonly tmp = new Float64Array(4);

  // ---- ancestor stack
  private depth = 0;
  private stH = new Int32Array(32);
  private stM = new Float64Array(32 * 6);
  private stRot = new Float64Array(32);
  private stOp = new Float64Array(32);
  private stF = new Uint8Array(32);
  private stRem = new Uint8Array(32);
  /** World matrix / rotation of the node being processed (pushed when descending into it). */
  private readonly nm = new Float64Array(6);
  private nRot = 0;
  private nOp = 1;
  private nF = 0;
  private nRem = 0;
  /** The node's flags word (byte 0 selected/hidden, byte 1 remote slot), the same for all its instances. */
  private nWord = 0;

  // ---- run state
  private sc!: RenderScene;
  private doc!: DocCore;
  private gpu: GpuSink | null = null;
  private mode = MODE_LAYOUT;
  /** Next instance position. */
  private p = 0;
  /** Positions below emitStart are computed but not written (before the first derived chunk). */
  private emitStart = 0;
  /** First chunk held in the stage. */
  private stageC0 = 0;
  /** Chunks of the stage finalized and waiting for upload (from stageC0). */
  private stageDone = 0;
  /** First chunk whose cFirst waits for the next node (inside a gap), -1 = none. */
  private pendingFirst = -1;
  private owner = -1;
  private ownerLocked = 0;
  /** Stop after finalizing a chunk >= stopChunk at a node boundary (REDERIVE/FLAGS/HIT). */
  private stopChunk = Infinity;
  private stopped = false;
  /** Past the range, a chunk a gap fill ended in must be completed up to here (-1 = none). */
  private finishTo = -1;
  private needLayoutAt = -1;
  /** Instances written per run (stats). */
  emitted = 0;
  // ---- BOUNDS mode accumulator
  private bx0 = Infinity;
  private by0 = Infinity;
  private bx1 = -Infinity;
  private by1 = -Infinity;

  // ---- per text node (forEachLine callback state, so the callback allocates nothing)
  private tW = 0;
  private tAlign = 0;
  private tSize = 16;
  private tWeight = 400;
  private tBold = false;
  private tLh = 0;
  private tBox = 0;
  private tLine = 0;
  private tFill = 0;
  private tMeta = 0;
  private tFl0 = 0;
  private tBytes: Uint8Array = new Uint8Array(0);
  private readonly lineCb = (ls: number, le: number, lw: number): void => this.textLine(ls, le, lw);

  /** Bytes of the fixed staging and scratch buffers (memory report). */
  bytes(): number {
    let n = 0;
    for (const a of [this.su32, this.sflags, this.sowner, this.slocked, this.simp, this.simpFlags, this.fbBox, this.fbCol, this.fbW]) n += a.byteLength;
    return n + this.stH.byteLength + this.stM.byteLength + this.stRot.byteLength + this.stOp.byteLength + this.stF.byteLength + this.stRem.byteLength;
  }

  // ================================================================= public entry points

  /**
   * Tail rebuild: lays out and derives everything from `anchor` (a live node whose primStart is valid
   * and whose position is unaffected by pending changes) to the end of the doc. Chunks before
   * chunk(primStart[anchor]) are left as they are. Returns the new primCount.
   */
  layout(sc: RenderScene, gpu: GpuSink, anchor: number): number {
    this.begin(sc, gpu, MODE_LAYOUT);
    const start = sc.primStart[anchor];
    const c0 = start >> CHUNK_SHIFT;
    // size the GPU buffers before writing: count from the anchor to the end of the doc
    const total = start + this.countFrom(anchor);
    const chunks = Math.max(1, (total + MASK) >> CHUNK_SHIFT);
    sc.ensureChunks(chunks);
    sc.primCap = gpu.ensureCapacity(total, chunks, c0 << CHUNK_SHIFT);
    this.emitStart = c0 << CHUNK_SHIFT;
    this.stageC0 = c0;
    this.stopChunk = Infinity;
    // Chunk c0 is uploaded whole: instances [chunk start, start) belong to nodes before the anchor and
    // keep their positions; re-derive them into the stage first.
    if (start > this.emitStart) {
      const pre = this.findAnchor(c0);
      this.mode = MODE_REDERIVE;
      this.p = pre === anchor ? start : sc.primStart[pre];
      if (pre !== anchor && this.p < start) this.walk(pre, anchor);
      this.fill(start);
      this.mode = MODE_LAYOUT;
    }
    this.p = start;
    this.walk(anchor, -1);
    const end = this.p;
    if (end & MASK) this.finalizeChunk(end >> CHUNK_SHIFT, end & MASK);
    sc.primCount = end;
    this.flushStage(end);
    return end;
  }

  /** Re-derives chunks c0..c1 (positions fixed). Returns -1, or an instance position to lay out from. */
  rederive(sc: RenderScene, gpu: GpuSink, c0: number, c1: number): number {
    this.begin(sc, gpu, MODE_REDERIVE);
    return this.runFixed(c0, c1);
  }

  /** Rewrites the flags of chunks c0..c1 (selection / remote slot changes). */
  flags(sc: RenderScene, gpu: GpuSink, c0: number, c1: number): void {
    this.begin(sc, gpu, MODE_FLAGS);
    this.runFixed(c0, c1);
  }

  /** Derives chunk c into the stage (stage index 0 = first instance of c) with owners, for queries. Returns the instance count. */
  hit(sc: RenderScene, c: number): number {
    this.begin(sc, null, MODE_HIT);
    this.runFixed(c, c);
    return Math.min(CHUNK, sc.primCount - (c << CHUNK_SHIFT));
  }

  /** Like hit() but only owners, lock bits and flags (no geometry). */
  owners(sc: RenderScene, c: number): number {
    this.begin(sc, null, MODE_OWNERS);
    this.runFixed(c, c);
    return Math.min(CHUNK, sc.primCount - (c << CHUNK_SHIFT));
  }

  /**
   * Page-space render bounds of node h's own instances (subtree: with every descendant) as the doc
   * describes them now, into out[0..3] (minX, minY, maxX, maxY); false when nothing would be visible.
   * The same math as instRenderBounds on the f32 instance values, so a later derivation of the
   * node lies inside. Costs what deriving the node costs without writing (a shape ~0.1 us, a text
   * node its line layout), plus the walk up its ancestors.
   */
  nodeBounds(sc: RenderScene, h: number, subtree: boolean, out: Float64Array): boolean {
    this.begin(sc, null, MODE_BOUNDS);
    this.bx0 = this.by0 = Infinity;
    this.bx1 = this.by1 = -Infinity;
    const cols = this.doc.cols;
    if (subtree) {
      this.enter(h);
      let after = h;
      while (after >= 0 && cols.nextSibling[after] < 0) after = cols.parent[after];
      this.walk(h, after < 0 ? -1 : cols.nextSibling[after]);
    } else if (cols.rotation === null) {
      if (!this.placeUnrotated(h)) return false;
      this.emit(h);
    } else {
      this.enter(h);
      this.computeNode(h);
      this.emit(h);
    }
    // f32 rounding of world coordinates (text bounds are computed per line in f64)
    const pad = 1e-3 + 2.4e-7 * Math.max(Math.abs(this.bx0), Math.abs(this.bx1), Math.abs(this.by0), Math.abs(this.by1));
    out[0] = this.bx0 - pad;
    out[1] = this.by0 - pad;
    out[2] = this.bx1 + pad;
    out[3] = this.by1 + pad;
    return this.bx0 <= this.bx1;
  }

  /**
   * BOUNDS fast path when no node is rotated: node h's world matrix is a translation by the sum of
   * x/y down its ancestor chain (added top-down, as computeNode does). False when h or an ancestor
   * is hidden (nothing to bound).
   */
  private placeUnrotated(h: number): boolean {
    const cols = this.doc.cols;
    const kf = cols.kindFlags;
    if (!(kf[h] & NodeFlag.VISIBLE)) return false;
    let d = 0;
    for (let a = cols.parent[h]; a > 0; a = cols.parent[a]) {
      if (!(kf[a] & NodeFlag.VISIBLE)) return false;
      if (d === this.stH.length) this.reserveStack(d + 1);
      this.stH[d++] = a;
    }
    let tx = 0;
    let ty = 0;
    for (let i = d - 1; i >= 0; i--) {
      tx = cols.x[this.stH[i]] + tx;
      ty = cols.y[this.stH[i]] + ty;
    }
    const m = this.nm;
    m[0] = 1;
    m[1] = 0;
    m[2] = 0;
    m[3] = 1;
    m[4] = cols.x[h] + tx;
    m[5] = cols.y[h] + ty;
    this.nRot = 0;
    this.nF = 0;
    this.nOp = 1;
    this.nRem = 0;
    this.depth = 0;
    return true;
  }

  /** A live node to start a walk for chunk c from, with primStart <= limit (default: the chunk start). */
  anchorFor(sc: RenderScene, c: number): number {
    this.sc = sc;
    this.doc = sc.doc!;
    return this.findAnchor(c);
  }

  // ================================================================= run machinery

  private begin(sc: RenderScene, gpu: GpuSink | null, mode: number) {
    this.sc = sc;
    this.doc = sc.doc!;
    this.gpu = gpu;
    this.mode = mode;
    this.stageDone = 0;
    this.pendingFirst = -1;
    this.needLayoutAt = -1;
    this.emitted = 0;
  }

  private runFixed(c0: number, c1: number): number {
    const sc = this.sc;
    const anchor = this.findAnchor(c0);
    this.emitStart = c0 << CHUNK_SHIFT;
    this.stageC0 = c0;
    this.stopChunk = c1;
    this.stopped = false;
    this.finishTo = -1;
    this.p = sc.primStart[anchor];
    this.walk(anchor, -1);
    const end = sc.primCount;
    if (this.needLayoutAt >= 0) {
      this.flushStage(end);
      return this.needLayoutAt;
    }
    if (!this.stopped) {
      // ran off the end of the doc: everything after the last node is a hole (deleted at the tail)
      const query = this.mode === MODE_HIT || this.mode === MODE_OWNERS;
      const to = query ? Math.min(end, (c0 + 1) << CHUNK_SHIFT) : end;
      this.fill(to);
      if (to & MASK && !query) this.finalizeChunk(to >> CHUNK_SHIFT, to & MASK);
    }
    this.flushStage(end);
    return -1;
  }

  /**
   * A live node to start a walk for chunk c from: cFirst of c or of an earlier chunk, valid while its
   * primStart is set and not after the chunk start. Falls back to the root (position 0).
   */
  private findAnchor(c: number): number {
    const sc = this.sc;
    const kf = this.doc.cols.kindFlags;
    const limit = c << CHUNK_SHIFT;
    for (let k = Math.min(c, sc.chunkCap - 1); k >= 0; k--) {
      const h = sc.cFirst[k];
      if (h <= 0 || h >= sc.nodeCap || (kf[h] & KIND_MASK) === FREE_KIND) continue;
      const s = sc.primStart[h];
      if (s >= 0 && s <= limit) return h;
    }
    return 0;
  }

  /** Counts instances of every node in pre-order from h (inclusive) to the end of the doc. */
  private countFrom(h: number): number {
    const doc = this.doc;
    const cols = doc.cols;
    const kf = cols.kindFlags;
    let n = 0;
    let x = h;
    while (x >= 0) {
      n += countOf(doc, x);
      const kind = kf[x] & KIND_MASK;
      if (isContainer(kind)) {
        const f = doc.firstChild(x);
        if (f >= 0) {
          x = f;
          continue;
        }
      }
      while (x >= 0 && cols.nextSibling[x] < 0) x = cols.parent[x];
      if (x < 0) break;
      x = cols.nextSibling[x];
    }
    return n;
  }

  /** Rebuilds the ancestor stack of h (root .. parent) with world matrices and inherited state. */
  private enter(h: number) {
    const cols = this.doc.cols;
    // collect ancestors
    let d = 0;
    for (let a = cols.parent[h]; a >= 0; a = cols.parent[a]) d++;
    this.reserveStack(d + 1);
    let a = cols.parent[h];
    for (let i = d - 1; i >= 0; i--) {
      this.stH[i] = a;
      a = cols.parent[a];
    }
    this.depth = 0;
    for (let i = 0; i < d; i++) {
      this.computeNode(this.stH[i]);
      this.push(this.stH[i]);
    }
  }

  private reserveStack(n: number) {
    if (n <= this.stH.length) return;
    const cap = Math.max(n, this.stH.length * 2);
    const g = <T extends Int32Array | Float64Array | Uint8Array>(a: T, len: number): T => {
      const C = a.constructor as new (n: number) => T;
      const b = new C(len);
      b.set(a as never);
      return b;
    };
    this.stH = g(this.stH, cap);
    this.stM = g(this.stM, cap * 6);
    this.stRot = g(this.stRot, cap);
    this.stOp = g(this.stOp, cap);
    this.stF = g(this.stF, cap);
    this.stRem = g(this.stRem, cap);
  }

  private push(h: number) {
    const d = this.depth;
    if (d + 1 > this.stH.length) this.reserveStack(d + 1);
    this.stH[d] = h;
    const m = this.nm;
    const o = d * 6;
    this.stM[o] = m[0];
    this.stM[o + 1] = m[1];
    this.stM[o + 2] = m[2];
    this.stM[o + 3] = m[3];
    this.stM[o + 4] = m[4];
    this.stM[o + 5] = m[5];
    this.stRot[d] = this.nRot;
    this.stOp[d] = this.nOp;
    this.stF[d] = this.nF;
    this.stRem[d] = this.nRem;
    this.depth = d + 1;
  }

  /** Computes node h's world matrix (of its own coordinate space), rotation and inherited state from the stack top. */
  private computeNode(h: number) {
    const cols = this.doc.cols;
    const sc = this.sc;
    const d = this.depth;
    const m = this.nm;
    const kf = cols.kindFlags[h];
    let pf = 0;
    let prem = 0;
    let pop = 1;
    let prot = 0;
    if (d > 0) {
      pf = this.stF[d - 1];
      prem = this.stRem[d - 1];
      pop = this.stOp[d - 1];
      prot = this.stRot[d - 1];
    }
    let f = pf;
    if (!(kf & NodeFlag.VISIBLE)) f |= H_HIDDEN;
    if (kf & NodeFlag.LOCKED) f |= H_LOCKED;
    if (h < sc.nodeCap && sc.isSelected(h)) f |= H_SELECTED;
    this.nF = f;
    this.nRem = prem || (sc.remote ? sc.remote[h] : 0);
    this.nWord = (f & H_HIDDEN ? F_HIDDEN : 0) | (f & H_SELECTED ? F_SELECTED : 0) | (this.nRem << 8);
    this.nOp = cols.opacity ? (pop * cols.opacity[h]) / 255 : pop;
    // flags and owner passes need only the inherited flags, not the world matrix
    if (this.mode === MODE_FLAGS || this.mode === MODE_OWNERS) return;
    if (h === 0) {
      m[0] = 1;
      m[1] = 0;
      m[2] = 0;
      m[3] = 1;
      m[4] = 0;
      m[5] = 0;
      this.nRot = 0;
      return;
    }
    // local matrix (doc localMatrix): rotation r about the box center, origin at the box top-left
    const r = cols.rotation ? cols.rotation[h] : 0;
    const x = cols.x[h];
    const y = cols.y[h];
    let la = 1;
    let lb = 0;
    let lc = 0;
    let ld = 1;
    let le = x;
    let lf = y;
    if (r !== 0) {
      const cx = cols.w[h] / 2;
      const cy = cols.h[h] / 2;
      const cos = Math.cos(r);
      const sin = Math.sin(r);
      la = cos;
      lb = sin;
      lc = -sin;
      ld = cos;
      le = x + cx - cos * cx + sin * cy;
      lf = y + cy - sin * cx - cos * cy;
    }
    this.nRot = prot + r;
    if (d === 0) {
      m[0] = la;
      m[1] = lb;
      m[2] = lc;
      m[3] = ld;
      m[4] = le;
      m[5] = lf;
      return;
    }
    const o = (d - 1) * 6;
    const P = this.stM;
    const pa = P[o];
    const pb = P[o + 1];
    const pc = P[o + 2];
    const pd = P[o + 3];
    m[0] = pa * la + pc * lb;
    m[1] = pb * la + pd * lb;
    m[2] = pa * lc + pc * ld;
    m[3] = pb * lc + pd * ld;
    m[4] = pa * le + pc * lf + P[o + 4];
    m[5] = pb * le + pd * lf + P[o + 5];
  }

  /**
   * Walks pre-order from `start` until `stopBefore` (exclusive, -1 = end of doc) or the mode's stop
   * condition, processing every node.
   */
  private walk(start: number, stopBefore: number) {
    const doc = this.doc;
    const cols = doc.cols;
    const kf = cols.kindFlags;
    this.enter(start);
    let x = start;
    while (x >= 0 && x !== stopBefore) {
      if (!this.visit(x)) return;
      const kind = kf[x] & KIND_MASK;
      if (isContainer(kind)) {
        const f = doc.firstChild(x);
        if (f >= 0) {
          this.push(x);
          x = f;
          continue;
        }
      }
      while (x >= 0 && cols.nextSibling[x] < 0) {
        x = cols.parent[x];
        if (x >= 0) this.depth--;
      }
      if (x < 0) break;
      x = cols.nextSibling[x];
    }
  }

  /** Processes node h; false = stop the walk. */
  private visit(h: number): boolean {
    const sc = this.sc;
    const mode = this.mode;
    if (mode === MODE_BOUNDS) {
      this.computeNode(h);
      this.emit(h);
      return true;
    }
    if (mode === MODE_LAYOUT) {
      sc.primStart[h] = this.p;
    } else {
      const s = sc.primStart[h];
      if (s < 0) {
        // a node never laid out (created in the middle of the paint order): needs a layout pass
        if (this.needLayoutAt < 0) this.needLayoutAt = this.p;
        return false;
      }
      if (s < this.p) {
        // the previous node outgrew its slot
        if (this.needLayoutAt < 0) this.needLayoutAt = this.lastNodeStart;
        return false;
      }
      // Past the last requested chunk, stop at this node boundary: a chunk the previous node overshot
      // into is left as it is (not finalized, not uploaded; its GPU copy is still valid). Exception: a
      // gap (deleted content) that started inside the range and ended mid-chunk past it has hidden part
      // of that chunk in the stage, so that chunk is completed first (finishTo).
      const stopAt = (this.stopChunk + 1) * CHUNK;
      if (this.p >= stopAt && (!(this.p & MASK) || this.finishTo < 0 || this.p >= this.finishTo)) {
        this.stopped = true;
        return false;
      }
      if (s > this.p) {
        this.fill(s);
        if (this.p >= stopAt) {
          if (!(this.p & MASK)) {
            this.stopped = true;
            return false;
          }
          this.finishTo = Math.max(this.finishTo, ((this.p >> CHUNK_SHIFT) + 1) << CHUNK_SHIFT);
        }
      }
    }
    this.lastNodeStart = this.p;
    this.computeNode(h);
    if (this.pendingFirst >= 0 && mode <= MODE_REDERIVE) this.resolveFirst(h);
    this.owner = h;
    this.ownerLocked = this.nF & H_LOCKED ? 1 : 0;
    // skip nodes entirely before the first derived chunk (positions only)
    if (mode !== MODE_LAYOUT && this.p < this.emitStart) {
      const n = countOf(this.doc, h);
      if (this.p + n <= this.emitStart) {
        this.p += n;
        return true;
      }
    }
    if (mode === MODE_FLAGS || mode === MODE_OWNERS) this.emitFlags(h);
    else this.emit(h);
    return true;
  }
  private lastNodeStart = 0;

  private resolveFirst(h: number) {
    const sc = this.sc;
    const last = this.p >> CHUNK_SHIFT;
    for (let c = this.pendingFirst; c <= last && c < sc.chunkCap; c++) if (sc.cFirst[c] < 0) sc.cFirst[c] = h;
    this.pendingFirst = -1;
  }

  // ================================================================= emission

  /** Writes one instance at p (unless before emitStart) and advances, finalizing full chunks. */
  private put(type: number, cx: number, cy: number, w: number, h: number, rot: number, sw: number, radius: number, fill: number, stroke: number, opb: number) {
    if (this.mode === MODE_BOUNDS) {
      if (!(this.nF & H_HIDDEN)) this.addBounds(type, cx, cy, w, h, rot, sw);
      return;
    }
    const p = this.p;
    if (p >= this.emitStart) {
      if (!(p & MASK) && this.mode <= MODE_REDERIVE) this.sc.cFirst[p >> CHUNK_SHIFT] = this.owner;
      const i = p - (this.stageC0 << CHUNK_SHIFT);
      const o = i * STRIDE;
      const f = this.sf32;
      const u = this.su32;
      f[o] = cx;
      f[o + 1] = cy;
      f[o + 2] = w;
      f[o + 3] = h;
      f[o + 4] = rot;
      f[o + 5] = sw;
      f[o + 6] = radius;
      u[o + 7] = fill;
      u[o + 8] = stroke;
      u[o + 9] = (type & 255) | (opb << 8);
      this.sflags32[i] = this.nWord;
      // owners and lock bits are read by queries only
      if (this.mode === MODE_HIT) {
        this.sowner[i] = this.owner;
        this.slocked[i] = this.ownerLocked;
      }
      this.emitted++;
    }
    this.p = p + 1;
    if (!((p + 1) & MASK) && p >= this.emitStart) this.chunkFull(p >> CHUNK_SHIFT);
  }

  /** BOUNDS mode: instRenderBounds of the instance put() would write (same f32 rounding). */
  private addBounds(type: number, cx: number, cy: number, w0: number, h0: number, rot0: number, sw0: number) {
    const w = Math.fround(w0);
    const h = Math.fround(h0);
    const rot = Math.fround(rot0);
    const sw = Math.fround(sw0);
    let hw: number;
    let hh: number;
    if (type === T_LINE) {
      hw = (w + sw) * 0.5;
      hh = sw * 0.5;
    } else if (type === T_ARROW) {
      hw = (w + sw) * 0.5;
      hh = Math.max(sw, arrowHeadLen(sw) + sw) * 0.5;
    } else if (type === T_GLYPH) {
      hw = w * 0.5 + h * GLYPH_OVERHANG;
      hh = h * 0.5;
    } else {
      hw = w * 0.5;
      hh = h * 0.5;
    }
    let ex = hw;
    let ey = hh;
    if (rot !== 0) {
      const cs = Math.abs(Math.cos(rot));
      const sn = Math.abs(Math.sin(rot));
      ex = cs * hw + sn * hh;
      ey = sn * hw + cs * hh;
    }
    const x = Math.fround(cx);
    const y = Math.fround(cy);
    if (x - ex < this.bx0) this.bx0 = x - ex;
    if (y - ey < this.by0) this.by0 = y - ey;
    if (x + ex > this.bx1) this.bx1 = x + ex;
    if (y + ey > this.by1) this.by1 = y + ey;
  }

  /** Hidden empty instances up to position `to` (holes). */
  private fill(to: number) {
    while (this.p < to) {
      const p = this.p;
      if (p < this.emitStart) {
        this.p = Math.min(to, this.emitStart);
        continue;
      }
      const c = p >> CHUNK_SHIFT;
      if (!(p & MASK) && this.mode <= MODE_REDERIVE) {
        this.sc.cFirst[c] = -1;
        if (this.pendingFirst < 0) this.pendingFirst = c;
      }
      const end = Math.min(to, (c + 1) << CHUNK_SHIFT);
      const i0 = p - (this.stageC0 << CHUNK_SHIFT);
      const i1 = end - (this.stageC0 << CHUNK_SHIFT);
      if (this.mode !== MODE_FLAGS && this.mode !== MODE_OWNERS) this.su32.fill(0, i0 * STRIDE, i1 * STRIDE);
      for (let i = i0; i < i1; i++) {
        this.sflags[i * 4] = F_HIDDEN;
        this.sflags[i * 4 + 1] = 0;
      }
      if (this.mode === MODE_HIT || this.mode === MODE_OWNERS) this.sowner.fill(-1, i0, i1);
      this.p = end;
      if (!(end & MASK)) this.chunkFull(c);
    }
  }

  private opByte(): number {
    const v = Math.round(this.nOp * 255);
    return v < 0 ? 0 : v > 255 ? 255 : v;
  }

  private emit(h: number) {
    const doc = this.doc;
    const cols = doc.cols;
    const kind = cols.kindFlags[h] & KIND_MASK;
    if (kind === NodeKind.GROUP || kind === NodeKind.PAGE) return;
    const m = this.nm;
    const w = cols.w[h];
    const hh = cols.h[h];
    if (kind === NodeKind.TEXT) return this.emitText(h, w);
    const si = cols.strokeIdx ? cols.strokeIdx[h] : 0;
    const sw = si ? cols.strokeWidth[si] : 0;
    const stroke = si ? cols.strokeColor[si] : 0;
    if (kind === NodeKind.PATH) return this.emitPath(h, sw, stroke);
    // box center (local (w/2, h/2)) in page space
    const cx = m[0] * (w / 2) + m[2] * (hh / 2) + m[4];
    const cy = m[1] * (w / 2) + m[3] * (hh / 2) + m[5];
    const opb = this.opByte();
    const fill = cols.fillTable[cols.fillIdx[h]];
    if (kind === NodeKind.LINE || kind === NodeKind.ARROW) {
      this.put(kind, cx, cy, w, hh, this.nRot, sw, 0, 0, stroke, opb);
      return;
    }
    const ri = cols.radiusIdx ? cols.radiusIdx[h] : 0;
    const radius = ri ? cols.radiusTable[ri] : 0;
    const type = kind === NodeKind.FRAME ? T_RECT : kind === NodeKind.POLYGON ? T_TRIANGLE : kind;
    this.put(type, cx, cy, w, hh, this.nRot, sw, radius, fill, stroke, opb);
  }

  private emitPath(h: number, sw: number, stroke: number) {
    const v = this.doc.pointsView(h);
    if (!v) return;
    const d = v.data;
    const m = this.nm;
    const opb = this.opByte();
    const n = (v.end - v.start) >> 1;
    let px = m[0] * d[v.start] + m[2] * d[v.start + 1] + m[4];
    let py = m[1] * d[v.start] + m[3] * d[v.start + 1] + m[5];
    for (let k = 1; k < n; k++) {
      const o = v.start + k * 2;
      const qx = m[0] * d[o] + m[2] * d[o + 1] + m[4];
      const qy = m[1] * d[o] + m[3] * d[o + 1] + m[5];
      const dx = qx - px;
      const dy = qy - py;
      this.put(T_LINE, (px + qx) * 0.5, (py + qy) * 0.5, Math.hypot(dx, dy), 0, dx !== 0 || dy !== 0 ? Math.atan2(dy, dx) : 0, sw, 0, 0, stroke, opb);
      px = qx;
      py = qy;
    }
  }

  private emitText(h: number, w: number) {
    const v = this.doc.textView(h);
    if (!v || v.end <= v.start) return;
    const cols = this.doc.cols;
    this.tW = w;
    this.tAlign = v.textAlign;
    this.tSize = v.fontSize;
    this.tWeight = v.fontWeight;
    this.tBold = v.fontWeight >= 600;
    this.tLh = lineHeightPx(v.fontSize, v.lineHeight);
    this.tBox = (FONT.line * v.fontSize) / FONT_PX;
    this.tLine = 0;
    this.tFill = cols.fillTable[cols.fillIdx[h]];
    this.tMeta = this.opByte();
    this.tBytes = v.bytes;
    const maxW = v.textSizing === TextSizing.AUTO_WIDTH ? null : w;
    forEachLine(v.bytes, v.start, v.end, v.fontSize, v.fontWeight, maxW, this.lineCb);
    this.tBytes = EMPTY_BYTES; // never keep the doc's text arena alive past its own growth
  }

  /** One laid-out line of the current text node: a glyph per non-space code point. */
  private textLine(ls: number, le: number, lw: number) {
    if (this.mode === MODE_BOUNDS) return this.textLineBounds(ls, le, lw);
    const b = this.tBytes;
    const m = this.nm;
    const size = this.tSize;
    const k = size / UPM;
    let x = this.tAlign === TextAlign.CENTER ? (this.tW - lw) / 2 : this.tAlign === TextAlign.RIGHT ? this.tW - lw : 0;
    const y = this.tLine * this.tLh + this.tLh / 2;
    this.tLine++;
    const box = this.tBox;
    const rot = this.nRot;
    for (let i = ls; i < le; i++) {
      const c = b[i];
      if (c >= 0x80 && c < 0xc0) continue; // UTF-8 continuation: same code point
      const adv = advanceUnits(c, this.tWeight) * k;
      if (c !== 32) {
        const gx = x + adv / 2;
        this.put(T_GLYPH, m[0] * gx + m[2] * y + m[4], m[1] * gx + m[3] * y + m[5], adv, box, rot, 0, glyphIndex(c, this.tBold), this.tFill, 0, this.tMeta);
      }
      x += adv;
    }
  }

  /**
   * BOUNDS mode: the glyphs of a line lie in [x0 - overhang, x0 + lw + overhang] x the glyph box around
   * the line's centre (textLine places them there), so bound the line rectangle instead of each glyph.
   */
  private textLineBounds(ls: number, le: number, lw: number) {
    const x0 = this.tAlign === TextAlign.CENTER ? (this.tW - lw) / 2 : this.tAlign === TextAlign.RIGHT ? this.tW - lw : 0;
    const yc = this.tLine * this.tLh + this.tLh / 2;
    this.tLine++;
    if (le <= ls || this.nF & H_HIDDEN) return;
    const ov = this.tBox * GLYPH_OVERHANG + 1e-3;
    const lx0 = x0 - ov;
    const lx1 = x0 + lw * (1 + 1e-9) + ov;
    const ly0 = yc - this.tBox / 2 - 1e-3;
    const ly1 = yc + this.tBox / 2 + 1e-3;
    const m = this.nm;
    for (let k = 0; k < 4; k++) {
      const lx = k & 1 ? lx1 : lx0;
      const ly = k & 2 ? ly1 : ly0;
      const x = m[0] * lx + m[2] * ly + m[4];
      const y = m[1] * lx + m[3] * ly + m[5];
      if (x < this.bx0) this.bx0 = x;
      if (y < this.by0) this.by0 = y;
      if (x > this.bx1) this.bx1 = x;
      if (y > this.by1) this.by1 = y;
    }
  }

  /**
   * FLAGS / OWNERS mode: the node's flags words (geometry untouched), written with one native fill per
   * segment (a node's flags are the same for all its instances; segments never cross a chunk boundary,
   * and emitStart is chunk-aligned, so a segment is either wholly before it or wholly after).
   */
  private emitFlags(h: number) {
    const n = countOf(this.doc, h);
    const word = (this.nF & H_HIDDEN ? F_HIDDEN : 0) | (this.nF & H_SELECTED ? F_SELECTED : 0) | (this.nRem << 8);
    const owners = this.mode === MODE_OWNERS;
    let k = 0;
    while (k < n) {
      const p = this.p;
      const seg = Math.min(n - k, (((p >> CHUNK_SHIFT) + 1) << CHUNK_SHIFT) - p);
      if (p >= this.emitStart) {
        const i0 = p - (this.stageC0 << CHUNK_SHIFT);
        if (seg === 1) {
          // most nodes have one instance: plain stores beat three fill() calls
          this.sflags32[i0] = word;
          if (owners) {
            this.sowner[i0] = this.owner;
            this.slocked[i0] = this.ownerLocked;
          }
        } else {
          this.sflags32.fill(word, i0, i0 + seg);
          if (owners) {
            this.sowner.fill(this.owner, i0, i0 + seg);
            this.slocked.fill(this.ownerLocked, i0, i0 + seg);
          }
        }
      }
      this.p = p + seg;
      k += seg;
      if (!(this.p & MASK) && p >= this.emitStart) this.chunkFull(p >> CHUNK_SHIFT);
    }
  }

  // ================================================================= chunks and stages

  private chunkFull(c: number) {
    if (this.mode === MODE_HIT || this.mode === MODE_OWNERS) return;
    this.finalizeChunk(c, CHUNK);
  }

  /** Bounds, counts, big instances, LOD groups and impostors of chunk c (n instances) from the stage. */
  private finalizeChunk(c: number, n: number) {
    const sc = this.sc;
    const lc = c - this.stageC0;
    const base = lc << CHUNK_SHIFT;
    const fl = this.sflags;
    if (this.mode === MODE_FLAGS) {
      let live = 0;
      let sel = 0;
      let rem = 0;
      for (let i = base; i < base + n; i++) {
        const v = fl[i * 4];
        if (fl[i * 4 + 1]) rem++;
        if (v & F_HIDDEN) continue;
        live++;
        if (v & F_SELECTED) sel++;
      }
      sc.cLive[c] = live;
      sc.cSel[c] = sel;
      sc.cRem[c] = rem;
      this.writeImpostorFlags(c, lc);
      this.stageDone = lc + 1;
      if (this.stageDone === STAGE_CHUNKS) this.flushStage(Infinity);
      return;
    }
    const f = this.sf32;
    const u = this.su32;
    const box = this.fbBox;
    const cols = this.fbCol;
    const ws = this.fbW;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    let gx0 = Infinity;
    let gy0 = Infinity;
    let gx1 = -Infinity;
    let gy1 = -Infinity;
    let nBig = 0;
    let ns = 0;
    let live = 0;
    let sel = 0;
    let rem = 0;
    const bigBase = c * BIG_SLOTS;
    for (let i = base; i < base + n; i++) {
      const v = fl[i * 4];
      if (fl[i * 4 + 1]) rem++;
      if (v & F_HIDDEN) continue;
      live++;
      if (v & F_SELECTED) sel++;
      // render and geometric bounds: instRenderBounds / instGeomBounds inlined (same expressions)
      const o = i * STRIDE;
      const type = u[o + 9] & 255;
      const w = f[o + 2];
      const h = f[o + 3];
      const rot = f[o + 4];
      const sw = f[o + 5];
      const cx = f[o];
      const cy = f[o + 1];
      let hw: number;
      let hh: number;
      const line = type === T_LINE || type === T_ARROW;
      if (type === T_LINE) {
        hw = (w + sw) * 0.5;
        hh = sw * 0.5;
      } else if (type === T_ARROW) {
        hw = (w + sw) * 0.5;
        hh = Math.max(sw, arrowHeadLen(sw) + sw) * 0.5;
      } else if (type === T_GLYPH) {
        hw = w * 0.5 + h * GLYPH_OVERHANG;
        hh = h * 0.5;
      } else {
        hw = w * 0.5;
        hh = h * 0.5;
      }
      let ex = hw;
      let ey = hh;
      let gex: number;
      let gey: number;
      if (rot !== 0) {
        const cs = Math.abs(Math.cos(rot));
        const sn = Math.abs(Math.sin(rot));
        ex = cs * hw + sn * hh;
        ey = sn * hw + cs * hh;
        if (line) {
          gex = cs * w * 0.5;
          gey = sn * w * 0.5;
        } else {
          gex = (cs * w + sn * h) * 0.5;
          gey = (sn * w + cs * h) * 0.5;
        }
      } else if (line) {
        gex = w * 0.5; // |cos 0| * w * 0.5
        gey = 0 * w * 0.5;
      } else {
        gex = w * 0.5;
        gey = h * 0.5;
      }
      const rx0 = cx - ex;
      const ry0 = cy - ey;
      const rx1 = cx + ex;
      const ry1 = cy + ey;
      if (rx0 < x0) x0 = rx0;
      if (ry0 < y0) y0 = ry0;
      if (rx1 > x1) x1 = rx1;
      if (ry1 > y1) y1 = ry1;
      if (cx - gex < gx0) gx0 = cx - gex;
      if (cy - gey < gy0) gy0 = cy - gey;
      if (cx + gex > gx1) gx1 = cx + gex;
      if (cy + gey > gy1) gy1 = cy + gey;
      if ((rx1 - rx0) * (ry1 - ry0) >= BIG_AREA) {
        if (nBig < BIG_SLOTS) sc.cBig[bigBase + nBig] = i - base;
        nBig++;
        continue;
      }
      // impostor color: area-weighted average of what this instance paints
      const op = ((u[o + 9] >>> 8) & 255) / 255;
      let col = u[o + 7];
      let area: number;
      if (type === T_LINE || type === 3) {
        col = u[o + 8];
        area = w * sw;
      } else if (type === T_GLYPH) {
        area = w * h * FONT.ink[f[o + 6]];
      } else {
        area = w * h * (type === T_RECT ? 1 : type === T_ELLIPSE ? 0.785 : type === T_TRIANGLE ? 0.5 : 0.35);
        if (col >>> 24 === 0) {
          col = u[o + 8];
          area *= sw > 0 ? 0.25 : 0;
        }
      }
      const k4 = ns * 4;
      box[k4] = rx0;
      box[k4 + 1] = ry0;
      box[k4 + 2] = rx1;
      box[k4 + 3] = ry1;
      cols[ns] = col;
      ws[ns++] = area * op * ((col >>> 24) / 255);
    }
    let ext = GROUP_EXTENT;
    while (!this.buildGroups(ns, ext)) ext = ext >= 4096 ? Infinity : ext * 2;
    // f32, rounded outward (ADR 0506)
    sc.cMinX[c] = f32Down(x0);
    sc.cMinY[c] = f32Down(y0);
    sc.cMaxX[c] = f32Up(x1);
    sc.cMaxY[c] = f32Up(y1);
    sc.gMinX[c] = f32Down(gx0);
    sc.gMinY[c] = f32Down(gy0);
    sc.gMaxX[c] = f32Up(gx1);
    sc.gMaxY[c] = f32Up(gy1);
    sc.cBigN[c] = nBig;
    sc.cSubArea[c] = f32Up(this.grSubArea);
    sc.cLive[c] = live;
    sc.cSel[c] = sel;
    sc.cRem[c] = rem;
    // impostor instances: big instances verbatim, then one averaged rect per LOD group
    const ib = lc * IMP_SLOTS;
    const iu = this.simp;
    const iff = this.simpF;
    const nb = Math.min(nBig, BIG_SLOTS);
    let m0 = 0;
    let m1 = 0;
    for (let j = 0; j < BIG_SLOTS; j++) {
      const o = (ib + j) * STRIDE;
      if (j < nb) {
        const so = (base + sc.cBig[bigBase + j]) * STRIDE;
        for (let k = 0; k < STRIDE; k++) iu[o + k] = u[so + k];
      } else iu.fill(0, o, o + STRIDE);
    }
    for (let j = 0; j < GROUPS_PER_CHUNK; j++) {
      const o = (ib + BIG_SLOTS + j) * STRIDE;
      const empty = !(this.grMinX[j] <= this.grMaxX[j]) || this.grImp[j] === 0;
      iff[o] = empty ? 0 : (this.grMinX[j] + this.grMaxX[j]) * 0.5;
      iff[o + 1] = empty ? 0 : (this.grMinY[j] + this.grMaxY[j]) * 0.5;
      iff[o + 2] = empty ? 0 : this.grMaxX[j] - this.grMinX[j];
      iff[o + 3] = empty ? 0 : this.grMaxY[j] - this.grMinY[j];
      iff[o + 4] = 0;
      iff[o + 5] = 0;
      iff[o + 6] = 0;
      iu[o + 7] = empty ? 0 : this.grImp[j];
      iu[o + 8] = 0;
      iu[o + 9] = T_RECT | (255 << 8);
      if (!empty) {
        if (j < 32) m0 |= 1 << j;
        else m1 |= 1 << (j - 32);
      }
    }
    sc.cGroups[c * 2] = m0 >>> 0;
    sc.cGroups[c * 2 + 1] = m1 >>> 0;
    this.writeImpostorFlags(c, lc);
    this.stageDone = lc + 1;
    if (this.stageDone === STAGE_CHUNKS) this.flushStage(Infinity);
  }

  /** LOD flags of chunk c (stage chunk lc): big slots follow their instance, averaged quads the whole chunk. */
  private writeImpostorFlags(c: number, lc: number) {
    const sc = this.sc;
    const fl = this.simpFlags;
    const mf = this.sflags;
    const ib = lc * IMP_SLOTS;
    const nb = Math.min(sc.cBigN[c], BIG_SLOTS);
    const live = sc.cLive[c];
    const v = live === 0 ? F_HIDDEN : sc.cSel[c] === live ? F_SELECTED : 0;
    for (let j = 0; j < BIG_SLOTS; j++) {
      const o = (ib + j) * 4;
      if (j < nb) {
        const si = (lc << CHUNK_SHIFT) + sc.cBig[c * BIG_SLOTS + j];
        fl[o] = mf[si * 4] & (F_SELECTED | F_HIDDEN);
        fl[o + 1] = mf[si * 4 + 1];
      } else {
        fl[o] = F_HIDDEN;
        fl[o + 1] = 0;
      }
    }
    const m0 = sc.cGroups[c * 2];
    const m1 = sc.cGroups[c * 2 + 1];
    for (let j = 0; j < GROUPS_PER_CHUNK; j++) {
      const o = (ib + BIG_SLOTS + j) * 4;
      const on = j < 32 ? (m0 >>> j) & 1 : (m1 >>> (j - 32)) & 1;
      fl[o] = on ? v : F_HIDDEN;
      fl[o + 1] = 0;
    }
  }

  /** Uploads the finalized chunks of the stage (instances up to `end`) and moves the stage past them. */
  private flushStage(end: number) {
    const done = this.stageDone;
    if (done > 0 && this.gpu) {
      const c0 = this.stageC0;
      const first = c0 << CHUNK_SHIFT;
      const count = Math.max(0, Math.min(done << CHUNK_SHIFT, end - first));
      if (this.mode === MODE_FLAGS) {
        this.gpu.uploadFlags(first, count, this.sflags);
        this.gpu.uploadImpostors(c0, done, this.simpU8, this.simpFlags, true);
      } else {
        this.gpu.uploadInstances(first, count, this.su8, this.sflags);
        this.gpu.uploadImpostors(c0, done, this.simpU8, this.simpFlags, false);
      }
    }
    if (done === STAGE_CHUNKS) this.stageC0 += STAGE_CHUNKS; // the run continues in a fresh stage
    this.stageDone = 0;
  }

  /**
   * Splits the chunk's `ns` small instances (fbBox/fbCol/fbW) into LOD groups no wider or taller than
   * `ext` (POC Scene.buildGroups). False if that needs more than GROUPS_PER_CHUNK groups (unless ext
   * is unbounded, in which case the last group takes the rest).
   */
  private buildGroups(ns: number, ext: number): boolean {
    const box = this.fbBox;
    const cols = this.fbCol;
    const ws = this.fbW;
    const grMinX = this.grMinX;
    const grMinY = this.grMinY;
    const grMaxX = this.grMaxX;
    const grMaxY = this.grMaxY;
    const grImp = this.grImp;
    const gLast = GROUPS_PER_CHUNK - 1;
    // the last group takes the rest only when the extent is unbounded
    const capped = ext !== Infinity;
    let g = 0;
    let subArea = 0;
    let sx0 = Infinity;
    let sy0 = Infinity;
    let sx1 = -Infinity;
    let sy1 = -Infinity;
    let ar = 0;
    let ag = 0;
    let ab = 0;
    let aw = 0;
    let cnt = 0;
    for (let i = 0; i <= ns; i++) {
      let rx0 = 0;
      let ry0 = 0;
      let rx1 = 0;
      let ry1 = 0;
      if (i < ns) {
        const k4 = i << 2;
        rx0 = box[k4];
        ry0 = box[k4 + 1];
        rx1 = box[k4 + 2];
        ry1 = box[k4 + 3];
      }
      if (cnt > 0) {
        // same rule as before: close at the end, at GROUP_MAX, past a jump or past the extent limit
        let close = i === ns;
        if (!close && (capped || g < gLast)) {
          if (cnt >= GROUP_MAX) close = true;
          else {
            const ux0 = rx0 < sx0 ? rx0 : sx0;
            const uy0 = ry0 < sy0 ? ry0 : sy0;
            const ux1 = rx1 > sx1 ? rx1 : sx1;
            const uy1 = ry1 > sy1 ? ry1 : sy1;
            close = rx0 - sx1 > GROUP_JUMP || sx0 - rx1 > GROUP_JUMP || ry0 - sy1 > GROUP_JUMP || sy0 - ry1 > GROUP_JUMP || ux1 - ux0 > ext || uy1 - uy0 > ext;
          }
        }
        if (close) {
          if (g > gLast) return false;
          grMinX[g] = sx0;
          grMinY[g] = sy0;
          grMaxX[g] = sx1;
          grMaxY[g] = sy1;
          const area = (sx1 - sx0) * (sy1 - sy0);
          if (area > subArea) subArea = area;
          if (aw > 0) {
            const cover = Math.min(1, aw / Math.max(1e-9, area));
            grImp[g] =
              ((Math.round(ar / aw) & 255) |
                ((Math.round(ag / aw) & 255) << 8) |
                ((Math.round(ab / aw) & 255) << 16) |
                (Math.round(cover * 255) << 24)) >>>
              0;
          } else {
            grImp[g] = 0;
          }
          g++;
          sx0 = sy0 = Infinity;
          sx1 = sy1 = -Infinity;
          ar = ag = ab = aw = 0;
          cnt = 0;
        }
      }
      if (i === ns) break;
      cnt++;
      if (rx0 < sx0) sx0 = rx0;
      if (ry0 < sy0) sy0 = ry0;
      if (rx1 > sx1) sx1 = rx1;
      if (ry1 > sy1) sy1 = ry1;
      const col = cols[i];
      const wa = ws[i];
      ar += (col & 255) * wa;
      ag += ((col >>> 8) & 255) * wa;
      ab += ((col >>> 16) & 255) * wa;
      aw += wa;
    }
    for (; g <= gLast; g++) {
      grMinX[g] = Infinity;
      grMinY[g] = Infinity;
      grMaxX[g] = -Infinity;
      grMaxY[g] = -Infinity;
      grImp[g] = 0;
    }
    this.grSubArea = subArea;
    return true;
  }
}
