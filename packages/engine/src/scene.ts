// Render-side state of one page (render-engine.md, ADR 0024). The doc's columns are the only CPU copy
// of node data: this class keeps no instance data at all, only
//   per node:  primStart (Int32: first instance of the node in paint order, -1 = not laid out),
//              a selection bit, and (lazily, while peers drag) a remote drag slot byte;
//   per chunk: render/geometry bounds, LOD sub-area, big-instance indexes, live/selected/remote counts,
//              the non-empty LOD group mask and the first node whose instances reach into the chunk.
// Instances are derived per chunk from the doc into a small staging buffer and uploaded (derive.ts);
// the GPU buffers are the only full copy of them.

import type { DocCore } from '@linorahq/shared';
import { BIG_SLOTS, CHUNK, CHUNK_SHIFT, type Box } from './prims.ts';

function grow<T extends Float32Array | Int32Array | Uint32Array | Uint16Array | Uint8Array>(a: T, n: number, fill?: number): T {
  const C = a.constructor as new (n: number) => T;
  const b = new C(n);
  b.set(a.subarray(0, Math.min(a.length, n)) as never);
  if (fill !== undefined && n > a.length) b.fill(fill as never, a.length);
  return b;
}

export const DIRTY_FLAGS = 1;
export const DIRTY_FULL = 2;
/** Instances are current, only the LOD impostors are stale (font load changed glyph ink): idle work only. */
export const DIRTY_LOD = 4;

const F = new Float32Array(1);
const U = new Uint32Array(F.buffer);

/** The largest f32 <= v (chunk bounds are stored in f32, rounded outward: ADR 0506). */
export function f32Down(v: number): number {
  const f = Math.fround(v);
  if (f <= v || f !== f) return f;
  if (f === 0) return -1.401298464324817e-45;
  F[0] = f;
  U[0] += f > 0 ? -1 : 1;
  return F[0];
}

/** The smallest f32 >= v. */
export function f32Up(v: number): number {
  const f = Math.fround(v);
  if (f >= v || f !== f) return f;
  if (f === 0) return 1.401298464324817e-45;
  F[0] = f;
  U[0] += f > 0 ? 1 : -1;
  return F[0];
}

export class RenderScene {
  doc: DocCore | null = null;

  // ---- per node (indexed by doc handle; sized to the doc's capacity)
  nodeCap = 0;
  primStart = new Int32Array(0);
  /** Selection bitset by handle (the editor's selection, mirrored here so flags can be derived). */
  selBits = new Uint32Array(0);
  /** All-zero spare for selBits: DocSync.select builds the next selection in it, then swaps the two. */
  selSpare = new Uint32Array(0);
  /** 1 + remote drag slot per handle (ADR 0501), allocated on first use. */
  remote: Uint8Array | null = null;

  // ---- instances
  primCount = 0;
  /** GPU capacity in instances (a multiple of CHUNK). */
  primCap = 0;

  // ---- chunks
  chunkCap = 0;
  cMinX = new Float32Array(0);
  cMinY = new Float32Array(0);
  cMaxX = new Float32Array(0);
  cMaxY = new Float32Array(0);
  /** Geometric bounds per chunk (no stroke / arrow heads): selection box of fully selected chunks. */
  gMinX = new Float32Array(0);
  gMinY = new Float32Array(0);
  gMaxX = new Float32Array(0);
  gMaxY = new Float32Array(0);
  /** Largest LOD group area per chunk (world units²): bounds how much an impostor smears. */
  cSubArea = new Float32Array(0);
  /** Big instances per chunk (index within the chunk, BIG_SLOTS per chunk) and their count (may exceed BIG_SLOTS). */
  cBig = new Uint16Array(0);
  cBigN = new Uint16Array(0);
  /** Visible / selected+visible / remote-slot instances per chunk. */
  cLive = new Uint16Array(0);
  cSel = new Uint16Array(0);
  cRem = new Uint16Array(0);
  /** Non-empty LOD groups per chunk (64-bit mask as 2 x u32). */
  cGroups = new Uint32Array(0);
  /** First node whose instance range reaches into the chunk (derivation anchor), -1 = none. */
  cFirst = new Int32Array(0);
  /** DIRTY_FLAGS / DIRTY_FULL per chunk (sync.ts). */
  cDirty = new Uint8Array(0);

  /** Live nodes excluding the page root. */
  liveCount = 0;
  selCount = 0;
  /** Selected handles (unordered). */
  selection = new Int32Array(0);
  /** Hidden instances in holes (deleted nodes, shrunk text) since the last compaction. */
  holes = 0;

  // ---- change counters for panels and caches
  structVersion = 0;
  geomVersion = 0;
  selVersion = 0;
  /** Bumped by every change set applied and every rebuild: caches of derived content (RectQuery) compare it. */
  changeVersion = 0;

  /** Node capacity (tools/bench name). */
  get objCap(): number {
    return this.nodeCap;
  }

  get chunkCount(): number {
    return (this.primCount + CHUNK - 1) >> CHUNK_SHIFT;
  }

  reset(doc: DocCore | null) {
    this.doc = doc;
    this.nodeCap = 0;
    this.primStart = new Int32Array(0);
    this.selBits = new Uint32Array(0);
    this.selSpare = new Uint32Array(0);
    this.remote = null;
    this.primCount = 0;
    this.selCount = 0;
    this.selection = new Int32Array(0);
    this.liveCount = 0;
    this.holes = 0;
    if (doc) this.ensureNodes(doc.cols.capacity);
    this.structVersion++;
    this.geomVersion++;
    this.selVersion++;
    this.changeVersion++;
  }

  ensureNodes(cap: number) {
    if (cap <= this.nodeCap) return;
    this.primStart = grow(this.primStart, cap, -1);
    this.selBits = grow(this.selBits, (cap + 31) >>> 5);
    if (this.remote) this.remote = grow(this.remote, cap);
    this.nodeCap = cap;
  }

  /** Chunk metadata for `chunks` chunks (GPU capacity is managed by the renderer). */
  ensureChunks(chunks: number) {
    if (chunks <= this.chunkCap) return;
    const n = chunks;
    this.cMinX = grow(this.cMinX, n, Infinity);
    this.cMinY = grow(this.cMinY, n, Infinity);
    this.cMaxX = grow(this.cMaxX, n, -Infinity);
    this.cMaxY = grow(this.cMaxY, n, -Infinity);
    this.gMinX = grow(this.gMinX, n, Infinity);
    this.gMinY = grow(this.gMinY, n, Infinity);
    this.gMaxX = grow(this.gMaxX, n, -Infinity);
    this.gMaxY = grow(this.gMaxY, n, -Infinity);
    this.cSubArea = grow(this.cSubArea, n);
    this.cBig = grow(this.cBig, n * BIG_SLOTS);
    this.cBigN = grow(this.cBigN, n);
    this.cLive = grow(this.cLive, n);
    this.cSel = grow(this.cSel, n);
    this.cRem = grow(this.cRem, n);
    this.cGroups = grow(this.cGroups, n * 2);
    this.cFirst = grow(this.cFirst, n, -1);
    this.cDirty = grow(this.cDirty, n);
    this.chunkCap = n;
  }

  /**
   * Chunk insertion (ADR 0504): the metadata of chunks [cb, oldChunks) moves to [cb + k, oldChunks + k)
   * (big-instance indexes are relative to their chunk, so they move as they are); chunks (cb, cb + k) are
   * empty; chunk cb keeps its metadata until it is re-derived (it still bounds what is drawn there).
   */
  shiftChunks(cb: number, k: number, oldChunks: number) {
    if (cb < oldChunks) {
      for (const a of [this.cMinX, this.cMinY, this.cMaxX, this.cMaxY, this.gMinX, this.gMinY, this.gMaxX, this.gMaxY, this.cSubArea]) a.copyWithin(cb + k, cb, oldChunks);
      for (const a of [this.cBigN, this.cLive, this.cSel, this.cRem, this.cFirst]) a.copyWithin(cb + k, cb, oldChunks);
      this.cDirty.copyWithin(cb + k, cb, oldChunks);
      this.cGroups.copyWithin((cb + k) * 2, cb * 2, oldChunks * 2);
      this.cBig.copyWithin((cb + k) * BIG_SLOTS, cb * BIG_SLOTS, oldChunks * BIG_SLOTS);
    }
    for (let c = cb + 1; c < cb + k; c++) {
      this.cMinX[c] = this.cMinY[c] = this.gMinX[c] = this.gMinY[c] = Infinity;
      this.cMaxX[c] = this.cMaxY[c] = this.gMaxX[c] = this.gMaxY[c] = -Infinity;
      this.cSubArea[c] = 0;
      this.cBigN[c] = this.cLive[c] = this.cSel[c] = this.cRem[c] = 0;
      this.cGroups[c * 2] = this.cGroups[c * 2 + 1] = 0;
      this.cFirst[c] = -1;
      this.cDirty[c] = 0;
    }
  }

  // ---------------------------------------------------------------- selection / remote slots

  isSelected(h: number): boolean {
    return (this.selBits[h >>> 5] & (1 << (h & 31))) !== 0;
  }

  setSelBit(h: number, on: boolean) {
    if (on) this.selBits[h >>> 5] |= 1 << (h & 31);
    else this.selBits[h >>> 5] &= ~(1 << (h & 31));
  }

  remoteOf(h: number): number {
    return this.remote ? this.remote[h] : 0;
  }

  ensureRemote(): Uint8Array {
    if (!this.remote) this.remote = new Uint8Array(this.nodeCap);
    return this.remote;
  }

  // ---------------------------------------------------------------- bounds

  contentBounds(): Box | null {
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (let c = 0; c < this.chunkCount; c++) {
      if (!this.cLive[c]) continue;
      if (this.cMinX[c] < x0) x0 = this.cMinX[c];
      if (this.cMinY[c] < y0) y0 = this.cMinY[c];
      if (this.cMaxX[c] > x1) x1 = this.cMaxX[c];
      if (this.cMaxY[c] > y1) y1 = this.cMaxY[c];
    }
    return x0 <= x1 ? { minX: x0, minY: y0, maxX: x1, maxY: y1 } : null;
  }

  // ---------------------------------------------------------------- memory accounting

  /** Bytes held in typed arrays by part, for Engine.memoryReport() (whole backing stores). */
  memoryParts(): Record<string, number> {
    const b = (...arrays: (ArrayBufferView | null)[]) => {
      let n = 0;
      for (const a of arrays) if (a) n += a.buffer.byteLength;
      return n;
    };
    return {
      primStart: b(this.primStart),
      selection: b(this.selBits, this.selSpare, this.selection, this.remote),
      chunkMeta: b(
        this.cMinX, this.cMinY, this.cMaxX, this.cMaxY, this.gMinX, this.gMinY, this.gMaxX, this.gMaxY, this.cSubArea,
        this.cBig, this.cBigN, this.cLive, this.cSel, this.cRem, this.cGroups, this.cFirst, this.cDirty,
      ),
    };
  }
}
