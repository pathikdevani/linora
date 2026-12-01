// DocCore implementation (document-core.md, ADR 0024): one page as compact structure-of-arrays
// columns indexed by a dense Handle. No JS object or Map entry per node; lazy and interned columns
// for rarely-set props; text and points in arenas. The engine renders straight from `cols`.

import {
  DOC_RULES_VERSION,
  Dirty,
  FREE_KIND,
  GEOMETRY_FIELDS,
  KIND_MASK,
  MAX_COORD,
  MAX_MESSAGE_BYTES,
  MAX_NODES_PER_PAGE,
  NodeFlag,
  NodeKind,
  OpKind,
  Prop,
  ROOT_ID,
  Reject,
  ValueType,
  clientOf,
  type ApplyOptions,
  type ApplyResult,
  type ChangeSet,
  type ChangeTransform,
  type DocCore,
  type DocMemoryReport,
  type Handle,
  type NodeColumns,
  type NodeId,
  type Op,
  type PageId,
  type PointsView,
  type PropValue,
  type Rect,
  type Rejection,
  type Seq,
  type SetGeometryOp,
  type TextView,
  type Value,
} from '@linorahq/shared';
import { Cursor, Writer, bitsToF32, decodeUtf8, f32Bits, grownCapacity, idDeltaZigzag, resized, wellFormed } from './bytes.ts';
import { BLOCK_VERSION, blk, readBlockValue, validateBlock } from './codec/block.ts';
import { IdMap } from './idmap.ts';
import { KeyError, keyBetween as keyBetweenStrings, nKeysBetween, packKey, packKeyBytes, unpackKeyPrefix } from './keys.ts';
import {
  MAX_TOMBSTONES_PER_PAGE,
  PROP_TYPE,
  TOMBSTONE_RETAIN_SEQS,
  isContainer,
  opacityByte,
  propAllowed,
} from './rules.ts';
import {
  CONT_STRIDE,
  Containers,
  ExtStore,
  LongKeys,
  NameStore,
  PointsStore,
  FONT_SIZE_16_BITS,
  TEXT_STRIDE,
  TextStore,
  zeroValue,
} from './stores.ts';
import { IntMap, InternTable } from './table.ts';
import { SNAPSHOT_FORMAT, SNAPSHOT_MAGIC } from './codec/snapshot.ts';
import { encodeStructureOf } from './codec/structure.ts';
import { lastScan, statelessVerdict } from './validate.ts';

export interface DocOptions {
  /**
   * Keep a change feed for drainChanges() (default true). Server-side docs that never drain (doc
   * workers, compactor) pass false: freed handles are then reusable at once and no lists grow.
   */
  trackChanges?: boolean;
}

/** Dirty bits per prop id. */
const PROP_DIRTY = new Uint8Array(1024).fill(Dirty.OTHER);
for (let p = 64; p <= 127; p++) PROP_DIRTY[p] = Dirty.LAYOUT;
PROP_DIRTY[Prop.PARENT_INDEX] = Dirty.STRUCTURE;
PROP_DIRTY[Prop.NAME] = Dirty.NAME;
for (const p of [Prop.VISIBLE, Prop.LOCKED, Prop.CLIP_CONTENT]) PROP_DIRTY[p] = Dirty.VISIBILITY;
for (const p of [Prop.X, Prop.Y, Prop.W, Prop.H, Prop.ROTATION, Prop.POINTS]) PROP_DIRTY[p] = Dirty.GEOMETRY;
for (const p of [Prop.OPACITY, Prop.FILL, Prop.STROKE, Prop.STROKE_WIDTH, Prop.CORNER_RADIUS]) PROP_DIRTY[p] = Dirty.STYLE;
for (const p of [Prop.TEXT, Prop.FONT_SIZE, Prop.FONT_WEIGHT, Prop.TEXT_ALIGN, Prop.LINE_HEIGHT, Prop.TEXT_SIZING]) PROP_DIRTY[p] = Dirty.TEXT;

const KIND_BIT_TEXT = NodeKind.TEXT;
const KIND_BIT_PATH = NodeKind.PATH;

/**
 * A DELETE's inverse groups the deleted roots by parent into RESTORE blocks of about this many nodes, so
 * undoing a delete of millions of nodes costs a few hundred blocks instead of one block per root.
 */
const RESTORE_BLOCK_NODES = 10_000;
/** A RESTORE block above this size is split in two (text and points make nodes large): each one fits a message. */
const RESTORE_BLOCK_BYTES = MAX_MESSAGE_BYTES / 4;

/** Prop ids written as snapshot columns, in id order (unknown ids are merged in by id). */
const KNOWN_COLUMNS: readonly number[] = [
  Prop.NAME, Prop.VISIBLE, Prop.LOCKED, Prop.X, Prop.Y, Prop.W, Prop.H, Prop.ROTATION, Prop.OPACITY, Prop.FILL,
  Prop.STROKE, Prop.STROKE_WIDTH, Prop.CORNER_RADIUS, Prop.CLIP_CONTENT, Prop.POINTS, Prop.TEXT, Prop.FONT_SIZE,
  Prop.FONT_WEIGHT, Prop.TEXT_ALIGN, Prop.LINE_HEIGHT, Prop.TEXT_SIZING,
];

export class CodecError extends Error {}

class Cols implements NodeColumns {
  capacity = 0;
  kindFlags!: Uint8Array;
  parent!: Int32Array;
  nextSibling!: Int32Array;
  prevSibling!: Int32Array;
  x!: Float32Array;
  y!: Float32Array;
  w!: Float32Array;
  h!: Float32Array;
  rotation: Float32Array | null = null;
  opacity: Uint8Array | null = null;
  fillIdx!: Uint16Array | Uint32Array;
  fillTable!: Uint32Array;
  strokeIdx: Uint16Array | Uint32Array | null = null;
  strokeColor!: Uint32Array;
  strokeWidth!: Float32Array;
  radiusIdx: Uint16Array | Uint32Array | null = null;
  radiusTable!: Float32Array;
}

type IdxArray = Uint16Array | Uint32Array;

function widen(a: IdxArray): Uint32Array {
  const b = new Uint32Array(a.length);
  b.set(a);
  return b;
}

const textViewObj: TextView = { bytes: new Uint8Array(0), start: 0, end: 0, fontSize: 16, fontWeight: 400, textAlign: 0, lineHeight: 0, textSizing: 0 };
const pointsViewObj: PointsView = { data: new Float32Array(0), start: 0, end: 0 };

export class Doc implements DocCore {
  readonly pageId: PageId;
  seq: Seq = 0;
  nodeCount = 0;
  /** Handles [0, hwm) have been allocated at least once. */
  hwm = 0;
  cap = 0;

  kindFlags!: Uint8Array;
  parent!: Int32Array;
  next!: Int32Array;
  prev!: Int32Array;
  x!: Float32Array;
  y!: Float32Array;
  w!: Float32Array;
  h!: Float32Array;
  /** Packed sibling keys, 2 words per handle (keys.ts). */
  keys!: Uint32Array;
  rotation: Float32Array | null = null;
  opacity: Uint8Array | null = null;
  fillIdx!: IdxArray;
  strokeIdx: IdxArray | null = null;
  radiusIdx: IdxArray | null = null;
  /** Lazy record index: container record (non-root containers), text record or points record. */
  aux: Int32Array | null = null;
  /** Change feed: handle -> position in chChanged (sparse; sized by in-flight changes, not nodes). */
  private dirtyPos = new IntMap(64);
  private chBits = new Uint8Array(64);
  createdBits!: Uint8Array;

  readonly fills = new InternTable(1);
  readonly strokes = new InternTable(2);
  readonly radii = new InternTable(1);
  ids!: IdMap;
  readonly containers = new Containers();
  readonly text = new TextStore();
  readonly points = new PointsStore();
  readonly names = new NameStore();
  readonly longKeys = new LongKeys();
  readonly ext = new ExtStore();
  /** Deleted id -> doc seq at delete (ADR 0101). */
  readonly tombs = new Map<number, number>();

  readonly track: boolean;
  private chCreated = new Int32Array(64);
  private nCreated = 0;
  private chDeleted = new Int32Array(64);
  private chDeletedIds = new Float64Array(64);
  private nDeleted = 0;
  private chChanged = new Int32Array(64);
  private nChanged = 0;
  /** TRANSFORMs since the last drain (ChangeSet.transforms). */
  private chTransforms: ChangeTransform[] = [];
  private pendingFree = new Int32Array(16);
  private nPendingFree = 0;
  private free = new Int32Array(16);
  private nFree = 0;

  readonly cols = new Cols();

  constructor(pageId: PageId, capacity: number, opts: DocOptions = {}) {
    this.pageId = pageId;
    this.track = opts.trackChanges !== false;
    // the paint tables reallocate when they grow: cols must never keep views of the old arrays
    const paint = () => this.refreshPaint();
    this.fills.onGrow = paint;
    this.strokes.onGrow = paint;
    this.radii.onGrow = paint;
    this.allocColumns(Math.max(1, capacity));
  }

  // ---------------------------------------------------------------- storage

  private allocColumns(cap: number): void {
    this.cap = cap;
    this.kindFlags = new Uint8Array(cap).fill(FREE_KIND);
    this.parent = new Int32Array(cap).fill(-1);
    this.next = new Int32Array(cap).fill(-1);
    this.prev = new Int32Array(cap).fill(-1);
    this.x = new Float32Array(cap);
    this.y = new Float32Array(cap);
    this.w = new Float32Array(cap);
    this.h = new Float32Array(cap);
    this.keys = new Uint32Array(cap * 2);
    this.fillIdx = new Uint16Array(cap);
    this.createdBits = new Uint8Array((cap + 7) >>> 3);
    this.ids = new IdMap(cap);
    this.refreshCols();
  }

  /** Grows every column to hold at least `need` handles (exactly `need` when that is >= 1.25x). */
  reserve(need: number): void {
    if (need <= this.cap) return;
    const cap = grownCapacity(this.cap, need);
    const old = this.cap;
    this.cap = cap;
    this.kindFlags = resized(this.kindFlags, cap);
    this.kindFlags.fill(FREE_KIND, old);
    this.parent = resized(this.parent, cap);
    this.next = resized(this.next, cap);
    this.prev = resized(this.prev, cap);
    this.x = resized(this.x, cap);
    this.y = resized(this.y, cap);
    this.w = resized(this.w, cap);
    this.h = resized(this.h, cap);
    this.keys = resized(this.keys, cap * 2);
    this.fillIdx = resized(this.fillIdx, cap);
    if (this.strokeIdx) this.strokeIdx = resized(this.strokeIdx, cap);
    if (this.radiusIdx) this.radiusIdx = resized(this.radiusIdx, cap);
    if (this.rotation) this.rotation = resized(this.rotation, cap);
    if (this.opacity) {
      this.opacity = resized(this.opacity, cap);
      this.opacity.fill(255, old);
    }
    if (this.aux) {
      this.aux = resized(this.aux, cap);
      this.aux.fill(-1, old);
    }
    this.createdBits = resized(this.createdBits, (cap + 7) >>> 3);
    this.ids.resize(cap);
    this.refreshCols();
  }

  refreshCols(): void {
    const c = this.cols;
    c.capacity = this.cap;
    c.kindFlags = this.kindFlags;
    c.parent = this.parent;
    c.nextSibling = this.next;
    c.prevSibling = this.prev;
    c.x = this.x;
    c.y = this.y;
    c.w = this.w;
    c.h = this.h;
    c.rotation = this.rotation;
    c.opacity = this.opacity;
    c.fillIdx = this.fillIdx;
    c.strokeIdx = this.strokeIdx;
    c.radiusIdx = this.radiusIdx;
    this.refreshPaint();
  }

  /**
   * Points the NodeColumns paint views at the intern tables' current arrays. Runs whenever a table
   * grows (InternTable.onGrow), not only when node columns are allocated: a snapshot decode or one
   * batch can intern new values after the batch's node reserve, and a stale view reads 0
   * (transparent) or a freed entry's old value for every index past the old capacity.
   */
  private refreshPaint(): void {
    const c = this.cols;
    c.fillTable = this.fills.a;
    c.strokeColor = this.strokes.a;
    c.strokeWidth = new Float32Array(this.strokes.b!.buffer, 0, this.strokes.b!.length);
    c.radiusTable = new Float32Array(this.radii.a.buffer, 0, this.radii.a.length);
  }

  private ensureAux(): Int32Array {
    if (!this.aux) {
      this.aux = new Int32Array(this.cap).fill(-1);
    }
    return this.aux;
  }

  private allocHandle(): number {
    let h: number;
    if (this.nFree > 0) h = this.free[--this.nFree];
    else {
      if (this.hwm === this.cap) this.reserve(this.hwm + 1);
      h = this.hwm++;
    }
    return h;
  }

  /** Initialises handle h as a node of kind k with default props (no id, no links). */
  private initNode(h: number, kind: number): void {
    this.kindFlags[h] = kind | NodeFlag.VISIBLE;
    this.parent[h] = -1;
    this.next[h] = -1;
    this.prev[h] = -1;
    this.x[h] = 0;
    this.y[h] = 0;
    this.w[h] = 0;
    this.h[h] = 0;
    this.keys[h * 2] = 0;
    this.keys[h * 2 + 1] = 0;
    this.fillIdx[h] = 0;
    if (this.strokeIdx) this.strokeIdx[h] = 0;
    if (this.radiusIdx) this.radiusIdx[h] = 0;
    if (this.rotation) this.rotation[h] = 0;
    if (this.opacity) this.opacity[h] = 255;
    if (this.aux) this.aux[h] = -1;
    if (kind === NodeKind.FRAME || kind === NodeKind.GROUP) this.ensureAux()[h] = this.containers.alloc();
    else if (kind === KIND_BIT_TEXT) this.ensureAux()[h] = this.text.alloc();
    else if (kind === KIND_BIT_PATH) this.ensureAux()[h] = this.points.alloc();
  }

  /** Releases everything handle h holds and marks it free (reusable after the next drain). */
  private releaseNode(h: number, id: number): void {
    const kind = this.kindFlags[h] & KIND_MASK;
    this.fills.release(this.fillIdx[h]);
    if (this.strokeIdx) this.strokes.release(this.strokeIdx[h]);
    if (this.radiusIdx) this.radii.release(this.radiusIdx[h]);
    if (this.aux && h !== 0) {
      const r = this.aux[h];
      if (r >= 0) {
        if (kind === NodeKind.FRAME || kind === NodeKind.GROUP) this.containers.recs.release(r);
        else if (kind === KIND_BIT_TEXT) this.text.release(r);
        else if (kind === KIND_BIT_PATH) this.points.release(r);
        this.aux[h] = -1;
      }
    }
    if (this.names.byHandle.size > 0) this.names.remove(h);
    if (this.keys[h * 2 + 1] & 1) this.longKeys.remove(h);
    if (this.ext.size > 0) this.ext.remove(h);
    this.ids.remove(id);
    this.kindFlags[h] = FREE_KIND;
    this.nodeCount--;
    if (this.track) {
      if (this.isCreatedInWindow(h)) {
        // created and deleted before a drain: reported in neither list (filtered at drain)
      } else {
        this.pushDeleted(h, id);
      }
      if (this.nPendingFree === this.pendingFree.length) this.pendingFree = resized(this.pendingFree, this.pendingFree.length * 2);
      this.pendingFree[this.nPendingFree++] = h;
    } else {
      if (this.nFree === this.free.length) this.free = resized(this.free, this.free.length * 2);
      this.free[this.nFree++] = h;
    }
  }

  // ---------------------------------------------------------------- change feed

  private isCreatedInWindow(h: number): boolean {
    return (this.createdBits[h >>> 3] & (1 << (h & 7))) !== 0;
  }

  private markCreated(h: number): void {
    if (!this.track) return;
    this.createdBits[h >>> 3] |= 1 << (h & 7);
    if (this.nCreated === this.chCreated.length) this.chCreated = resized(this.chCreated, this.chCreated.length * 2);
    this.chCreated[this.nCreated++] = h;
  }

  private pushDeleted(h: number, id: number): void {
    if (this.nDeleted === this.chDeleted.length) {
      this.chDeleted = resized(this.chDeleted, this.chDeleted.length * 2);
      this.chDeletedIds = resized(this.chDeletedIds, this.chDeletedIds.length * 2);
    }
    this.chDeleted[this.nDeleted] = h;
    this.chDeletedIds[this.nDeleted++] = id;
  }

  markChanged(h: number, bits: number): void {
    if (!this.track || this.isCreatedInWindow(h)) return;
    const pos = this.dirtyPos.get(h);
    if (pos >= 0) {
      this.chBits[pos] |= bits;
      return;
    }
    if (this.nChanged === this.chChanged.length) {
      this.chChanged = resized(this.chChanged, this.chChanged.length * 2);
      this.chBits = resized(this.chBits, this.chBits.length * 2);
    }
    this.dirtyPos.set(h, this.nChanged);
    this.chBits[this.nChanged] = bits;
    this.chChanged[this.nChanged++] = h;
  }

  drainChanges(): ChangeSet {
    const kf = this.kindFlags;
    let nc = 0;
    const created = new Int32Array(this.nCreated);
    for (let i = 0; i < this.nCreated; i++) {
      const h = this.chCreated[i];
      this.createdBits[h >>> 3] &= ~(1 << (h & 7));
      if ((kf[h] & KIND_MASK) !== FREE_KIND) created[nc++] = h;
    }
    let nch = 0;
    const changed = new Int32Array(this.nChanged);
    const bits = new Uint8Array(this.nChanged);
    for (let i = 0; i < this.nChanged; i++) {
      const h = this.chChanged[i];
      const b = this.chBits[i];
      if ((kf[h] & KIND_MASK) === FREE_KIND) continue;
      changed[nch] = h;
      bits[nch++] = b;
    }
    const cs: ChangeSet = {
      created: nc === created.length ? created : created.slice(0, nc),
      deleted: this.chDeleted.slice(0, this.nDeleted),
      deletedIds: this.chDeletedIds.slice(0, this.nDeleted),
      changed: nch === changed.length ? changed : changed.slice(0, nch),
      changedBits: nch === bits.length ? bits : bits.slice(0, nch),
      transforms: this.chTransforms,
    };
    if (this.chTransforms.length > 0) this.chTransforms = [];
    this.nCreated = 0;
    if (this.nChanged > 0) {
      if (this.dirtyPos.keys.length > 65536) this.dirtyPos = new IntMap(64);
      else this.dirtyPos.clear();
    }
    this.nChanged = 0;
    this.nDeleted = 0;
    // freed handles become reusable now that their deletion was reported
    if (this.nFree + this.nPendingFree > this.free.length) this.free = resized(this.free, this.nFree + this.nPendingFree);
    this.free.set(this.pendingFree.subarray(0, this.nPendingFree), this.nFree);
    this.nFree += this.nPendingFree;
    this.nPendingFree = 0;
    if (this.chCreated.length > 65536) this.chCreated = new Int32Array(64);
    if (this.chChanged.length > 65536) {
      this.chChanged = new Int32Array(64);
      this.chBits = new Uint8Array(64);
    }
    if (this.chDeleted.length > 65536) {
      this.chDeleted = new Int32Array(64);
      this.chDeletedIds = new Float64Array(64);
    }
    return cs;
  }

  // ---------------------------------------------------------------- lookups

  handleOf(id: NodeId): Handle {
    if (typeof id !== 'number') return -1;
    const h = this.ids.handleOf(id);
    return h >= 0 && (this.kindFlags[h] & KIND_MASK) !== FREE_KIND ? h : -1;
  }

  idOf(h: Handle): NodeId {
    return h === 0 ? ROOT_ID : this.ids.idOf(h);
  }

  kindAt(h: Handle): number {
    return this.kindFlags[h] & KIND_MASK;
  }

  /** Container record of handle h (h must be a live container). */
  contRec(h: Handle): number {
    return h === 0 ? 0 : this.aux![h];
  }

  firstChild(h: Handle): Handle {
    if (h < 0 || h >= this.hwm || !isContainer(this.kindFlags[h] & KIND_MASK)) return -1;
    return this.containers.recs.data[this.contRec(h) * CONT_STRIDE];
  }

  lastChild(h: Handle): Handle {
    if (h < 0 || h >= this.hwm || !isContainer(this.kindFlags[h] & KIND_MASK)) return -1;
    return this.containers.recs.data[this.contRec(h) * CONT_STRIDE + 1];
  }

  textView(h: Handle): TextView | null {
    if (h < 0 || h >= this.hwm || (this.kindFlags[h] & KIND_MASK) !== KIND_BIT_TEXT) return null;
    const r = this.aux![h] * TEXT_STRIDE;
    const d = this.text.recs.data;
    const v = textViewObj;
    v.bytes = this.text.arena;
    v.start = d[r];
    v.end = d[r] + d[r + 1];
    const st = this.text.styles;
    const s = d[r + 2];
    const c = st.c![s];
    v.fontSize = bitsToF32(st.a[s] ^ FONT_SIZE_16_BITS);
    v.lineHeight = bitsToF32(st.b![s]);
    v.fontWeight = (c & 0xffff) ^ 400;
    v.textAlign = (c >>> 16) & 0xff;
    v.textSizing = (c >>> 24) & 0xff;
    return v;
  }

  pointsView(h: Handle): PointsView | null {
    if (h < 0 || h >= this.hwm || (this.kindFlags[h] & KIND_MASK) !== KIND_BIT_PATH) return null;
    const r = this.aux![h] * 2;
    const d = this.points.recs.data;
    const v = pointsViewObj;
    v.data = this.points.arena;
    v.start = d[r];
    v.end = d[r] + d[r + 1];
    return v;
  }

  has(id: NodeId): boolean {
    return this.handleOf(id) >= 0;
  }

  kindOf(id: NodeId): -1 | NodeKind {
    const h = this.handleOf(id);
    return h < 0 ? -1 : ((this.kindFlags[h] & KIND_MASK) as NodeKind);
  }

  parentOf(id: NodeId): NodeId | -1 {
    const h = this.handleOf(id);
    if (h < 0 || this.parent[h] < 0) return -1;
    return this.idOf(this.parent[h]);
  }

  children(id: NodeId): NodeId[] {
    const out: NodeId[] = [];
    for (let c = this.firstChild(this.handleOf(id)); c >= 0; c = this.next[c]) out.push(this.idOf(c));
    return out;
  }

  childCount(id: NodeId): number {
    const h = this.handleOf(id);
    if (h < 0 || !isContainer(this.kindFlags[h] & KIND_MASK)) return 0;
    return this.containers.recs.data[this.contRec(h) * CONT_STRIDE + 2];
  }

  keyAt(h: Handle): string {
    const lo = this.keys[h * 2 + 1];
    if (lo & 1) return this.longKeys.get(h);
    return unpackKeyPrefix(this.keys[h * 2], lo);
  }

  keyOf(id: NodeId): string {
    const h = this.handleOf(id);
    return h < 0 ? '' : this.keyAt(h);
  }

  /** Sibling order: (key, id). */
  cmpNodes(a: Handle, b: Handle): number {
    const k = this.keys;
    const ha = k[a * 2];
    const hb = k[b * 2];
    if (ha !== hb) return ha < hb ? -1 : 1;
    const la = k[a * 2 + 1];
    const lb = k[b * 2 + 1];
    if (la !== lb) return la < lb ? -1 : 1;
    if (la & 1) {
      const sa = this.longKeys.get(a);
      const sb = this.longKeys.get(b);
      if (sa !== sb) return sa < sb ? -1 : 1;
    }
    const ia = this.idOf(a);
    const ib = this.idOf(b);
    return ia < ib ? -1 : ia > ib ? 1 : 0;
  }

  private setKey(h: Handle, key: string): void {
    if (this.keys[h * 2 + 1] & 1) this.longKeys.remove(h);
    packKey(key, this.keys, h * 2);
    if (key.length > 10) this.longKeys.set(h, key);
  }

  private setKeyBytes(h: Handle, b: Uint8Array, start: number, len: number): void {
    packKeyBytes(b, start, len, this.keys, h * 2);
    if (len > 10) this.longKeys.set(h, decodeUtf8(b, start, start + len));
  }

  // ---------------------------------------------------------------- tree links

  /** Inserts h into p's child list at its (key, id) position, scanning from `hint` if it is a child of p. */
  private link(h: Handle, p: Handle, hint: Handle): void {
    const d = this.containers.recs.data;
    const r = this.contRec(p) * CONT_STRIDE;
    const first = d[r];
    const last = d[r + 1];
    const next = this.next;
    const prev = this.prev;
    this.parent[h] = p;
    d[r + 2]++;
    if (last < 0) {
      d[r] = d[r + 1] = h;
      next[h] = prev[h] = -1;
      return;
    }
    if (this.cmpNodes(last, h) < 0) {
      next[last] = h;
      prev[h] = last;
      next[h] = -1;
      d[r + 1] = h;
      return;
    }
    if (this.cmpNodes(h, first) < 0) {
      prev[first] = h;
      next[h] = first;
      prev[h] = -1;
      d[r] = h;
      return;
    }
    // first < h < last: walk from the hint (or the end) to the insertion point
    let c = hint >= 0 && this.parent[hint] === p && hint !== h ? hint : last;
    if (this.cmpNodes(c, h) < 0) {
      while (next[c] >= 0 && this.cmpNodes(next[c], h) < 0) c = next[c];
      // insert after c
      const n = next[c];
      next[c] = h;
      prev[h] = c;
      next[h] = n;
      prev[n] = h; // n >= 0 because h < last
    } else {
      while (prev[c] >= 0 && this.cmpNodes(h, prev[c]) < 0) c = prev[c];
      // insert before c
      const pv = prev[c];
      prev[c] = h;
      next[h] = c;
      prev[h] = pv;
      next[pv] = h; // pv >= 0 because first < h
    }
  }

  private unlink(h: Handle): void {
    const p = this.parent[h];
    if (p < 0) return;
    const d = this.containers.recs.data;
    const r = this.contRec(p) * CONT_STRIDE;
    const n = this.next[h];
    const pv = this.prev[h];
    if (pv >= 0) this.next[pv] = n;
    else d[r] = n;
    if (n >= 0) this.prev[n] = pv;
    else d[r + 1] = pv;
    d[r + 2]--;
    this.parent[h] = this.next[h] = this.prev[h] = -1;
  }

  /** Next handle in pre-order after h within the subtree of `root` (descend = visit h's children). */
  nextPreorder(h: Handle, root: Handle, descend: boolean): Handle {
    if (descend && isContainer(this.kindFlags[h] & KIND_MASK)) {
      const f = this.containers.recs.data[this.contRec(h) * CONT_STRIDE];
      if (f >= 0) return f;
    }
    while (h !== root) {
      const n = this.next[h];
      if (n >= 0) return n;
      h = this.parent[h];
    }
    return -1;
  }

  forEachPreorder(root: NodeId, visit: (h: Handle, depth: number) => boolean | void): void {
    const r = this.handleOf(root);
    if (r < 0) return;
    let h = r;
    let depth = 0;
    const kf = this.kindFlags;
    const d = this.containers.recs.data;
    while (h >= 0) {
      const descend = visit(h, depth) !== false;
      // inline nextPreorder with depth tracking
      if (descend && isContainer(kf[h] & KIND_MASK)) {
        const f = d[this.contRec(h) * CONT_STRIDE];
        if (f >= 0) {
          h = f;
          depth++;
          continue;
        }
      }
      while (h !== r && this.next[h] < 0) {
        h = this.parent[h];
        depth--;
      }
      h = h === r ? -1 : this.next[h];
    }
  }

  /** True when `anc` is h or an ancestor of h. */
  private isAncestorOrSelf(anc: Handle, h: Handle): boolean {
    for (let c = h; c >= 0; c = this.parent[c]) if (c === anc) return true;
    return false;
  }

  // ---------------------------------------------------------------- props

  /** Writes a validated value of prop p to handle h; returns the Dirty bits. */
  writeProp(h: Handle, p: number, t: number, v: Value): number {
    switch (p) {
      case Prop.NAME:
        this.names.set(h, wellFormed(v as string));
        break;
      case Prop.VISIBLE:
        if (v) this.kindFlags[h] |= NodeFlag.VISIBLE;
        else this.kindFlags[h] &= ~NodeFlag.VISIBLE;
        break;
      case Prop.LOCKED:
        if (v) this.kindFlags[h] |= NodeFlag.LOCKED;
        else this.kindFlags[h] &= ~NodeFlag.LOCKED;
        break;
      case Prop.CLIP_CONTENT:
        if (v) this.kindFlags[h] |= NodeFlag.CLIP;
        else this.kindFlags[h] &= ~NodeFlag.CLIP;
        break;
      case Prop.X:
        this.x[h] = Math.fround(v as number) || 0;
        break;
      case Prop.Y:
        this.y[h] = Math.fround(v as number) || 0;
        break;
      case Prop.W:
        this.w[h] = Math.fround(v as number) || 0;
        break;
      case Prop.H:
        this.h[h] = Math.fround(v as number) || 0;
        break;
      case Prop.ROTATION: {
        const f = Math.fround(v as number) || 0;
        if (f !== 0 || this.rotation) this.ensureRotation()[h] = f;
        break;
      }
      case Prop.OPACITY: {
        const b = opacityByte(Math.fround(v as number));
        if (b !== 255 || this.opacity) this.ensureOpacity()[h] = b;
        break;
      }
      case Prop.FILL:
        this.setFillIdx(h, this.fills.acquire((v as number) >>> 0));
        break;
      case Prop.STROKE:
      case Prop.STROKE_WIDTH: {
        const old = this.strokeIdx ? this.strokeIdx[h] : 0;
        const color = p === Prop.STROKE ? (v as number) >>> 0 : this.strokes.a[old];
        const wbits = p === Prop.STROKE_WIDTH ? f32Bits(Math.fround(v as number) || 0) : this.strokes.b![old];
        const idx = this.strokes.acquire(color, wbits);
        this.strokes.release(old);
        if (idx !== 0 || this.strokeIdx) this.setIdx('strokeIdx', h, idx);
        break;
      }
      case Prop.CORNER_RADIUS: {
        const old = this.radiusIdx ? this.radiusIdx[h] : 0;
        const idx = this.radii.acquire(f32Bits(Math.fround(v as number) || 0));
        this.radii.release(old);
        if (idx !== 0 || this.radiusIdx) this.setIdx('radiusIdx', h, idx);
        break;
      }
      case Prop.POINTS: {
        const a = v as Float32Array;
        const r = this.aux![h];
        const off = this.points.replace(r, a.length);
        const arena = this.points.arena;
        for (let i = 0; i < a.length; i++) arena[off + i] = a[i] || 0;
        break;
      }
      case Prop.TEXT:
        this.text.setString(this.aux![h], v as string);
        break;
      case Prop.FONT_SIZE:
      case Prop.LINE_HEIGHT:
      case Prop.FONT_WEIGHT:
      case Prop.TEXT_ALIGN:
      case Prop.TEXT_SIZING: {
        const r = this.aux![h];
        const st = this.text.styles;
        const s = this.text.recs.data[r * TEXT_STRIDE + 2];
        let a = st.a[s];
        let b = st.b![s];
        let c = st.c![s];
        const n = v as number;
        if (p === Prop.FONT_SIZE) a = (f32Bits(Math.fround(n) || 0) ^ FONT_SIZE_16_BITS) >>> 0;
        else if (p === Prop.LINE_HEIGHT) b = f32Bits(Math.fround(n) || 0);
        else if (p === Prop.FONT_WEIGHT) c = (c & ~0xffff) | ((n ^ 400) & 0xffff);
        else if (p === Prop.TEXT_ALIGN) c = (c & ~(0xff << 16)) | ((n & 0xff) << 16);
        else c = (c & 0x00ffffff) | ((n & 0xff) << 24);
        this.text.setStyle(r, a, b, c);
        break;
      }
      default:
        this.ext.set(h, p, t, normalizeExt(t, v));
        break;
    }
    return PROP_DIRTY[p];
  }

  private ensureRotation(): Float32Array {
    if (!this.rotation) {
      this.rotation = new Float32Array(this.cap);
      this.cols.rotation = this.rotation;
    }
    return this.rotation;
  }

  private ensureOpacity(): Uint8Array {
    if (!this.opacity) {
      this.opacity = new Uint8Array(this.cap).fill(255);
      this.cols.opacity = this.opacity;
    }
    return this.opacity;
  }

  private setFillIdx(h: Handle, idx: number): void {
    this.fills.release(this.fillIdx[h]);
    if (idx > 0xffff && this.fillIdx instanceof Uint16Array) {
      this.fillIdx = widen(this.fillIdx);
      this.cols.fillIdx = this.fillIdx;
    }
    this.fillIdx[h] = idx;
  }

  private setIdx(which: 'strokeIdx' | 'radiusIdx', h: Handle, idx: number): void {
    let a = this[which];
    if (!a) a = this[which] = new Uint16Array(this.cap);
    if (idx > 0xffff && a instanceof Uint16Array) a = this[which] = widen(a);
    a[h] = idx;
    this.cols[which] = a;
  }

  /** Current value of prop p on live handle h (defaults for unset known props; undefined for unset unknown ones). */
  getAt(h: Handle, p: number): Value | undefined {
    const kind = this.kindFlags[h] & KIND_MASK;
    switch (p) {
      case Prop.PARENT_INDEX:
        return this.parent[h] < 0 ? undefined : { parent: this.idOf(this.parent[h]), key: this.keyAt(h) };
      case Prop.NAME:
        return this.names.get(h);
      case Prop.VISIBLE:
        return (this.kindFlags[h] & NodeFlag.VISIBLE) !== 0;
      case Prop.LOCKED:
        return (this.kindFlags[h] & NodeFlag.LOCKED) !== 0;
      case Prop.CLIP_CONTENT:
        return (this.kindFlags[h] & NodeFlag.CLIP) !== 0;
      case Prop.X:
        return this.x[h];
      case Prop.Y:
        return this.y[h];
      case Prop.W:
        return this.w[h];
      case Prop.H:
        return this.h[h];
      case Prop.ROTATION:
        return this.rotation ? this.rotation[h] : 0;
      case Prop.OPACITY:
        return this.opacity ? Math.fround(this.opacity[h] / 255) : 1;
      case Prop.FILL:
        return this.fills.a[this.fillIdx[h]];
      case Prop.STROKE:
        return this.strokeIdx ? this.strokes.a[this.strokeIdx[h]] : 0;
      case Prop.STROKE_WIDTH:
        return this.strokeIdx ? bitsToF32(this.strokes.b![this.strokeIdx[h]]) : 0;
      case Prop.CORNER_RADIUS:
        return this.radiusIdx ? bitsToF32(this.radii.a[this.radiusIdx[h]]) : 0;
      case Prop.POINTS: {
        if (kind !== KIND_BIT_PATH) return new Float32Array(0);
        const r = this.aux![h] * 2;
        const d = this.points.recs.data;
        return this.points.arena.slice(d[r], d[r] + d[r + 1]);
      }
      case Prop.TEXT:
        return kind === KIND_BIT_TEXT ? this.text.getString(this.aux![h]) : '';
      case Prop.FONT_SIZE:
      case Prop.LINE_HEIGHT:
      case Prop.FONT_WEIGHT:
      case Prop.TEXT_ALIGN:
      case Prop.TEXT_SIZING: {
        if (kind !== KIND_BIT_TEXT) return p === Prop.FONT_SIZE ? 16 : p === Prop.FONT_WEIGHT ? 400 : 0;
        const st = this.text.styles;
        const s = this.text.recs.data[this.aux![h] * TEXT_STRIDE + 2];
        if (p === Prop.FONT_SIZE) return bitsToF32(st.a[s] ^ FONT_SIZE_16_BITS);
        if (p === Prop.LINE_HEIGHT) return bitsToF32(st.b![s]);
        if (p === Prop.FONT_WEIGHT) return (st.c![s] & 0xffff) ^ 400;
        if (p === Prop.TEXT_ALIGN) return (st.c![s] >>> 16) & 0xff;
        return (st.c![s] >>> 24) & 0xff;
      }
      default:
        return this.ext.size > 0 ? this.ext.get(h, p)?.v : undefined;
    }
  }

  /** True when known prop p of handle h differs from its default (snapshot presence). */
  hasProp(h: Handle, p: number): boolean {
    const kf = this.kindFlags[h];
    switch (p) {
      case Prop.NAME:
        return this.names.byHandle.size > 0 && this.names.byHandle.get(h) > 0;
      case Prop.VISIBLE:
        return (kf & NodeFlag.VISIBLE) === 0;
      case Prop.LOCKED:
        return (kf & NodeFlag.LOCKED) !== 0;
      case Prop.CLIP_CONTENT:
        return (kf & NodeFlag.CLIP) !== 0;
      case Prop.X:
        return this.x[h] !== 0;
      case Prop.Y:
        return this.y[h] !== 0;
      case Prop.W:
        return this.w[h] !== 0;
      case Prop.H:
        return this.h[h] !== 0;
      case Prop.ROTATION:
        return this.rotation !== null && this.rotation[h] !== 0;
      case Prop.OPACITY:
        return this.opacity !== null && this.opacity[h] !== 255;
      case Prop.FILL:
        return this.fillIdx[h] !== 0;
      case Prop.STROKE:
        return this.strokeIdx !== null && this.strokes.a[this.strokeIdx[h]] !== 0;
      case Prop.STROKE_WIDTH:
        return this.strokeIdx !== null && this.strokes.b![this.strokeIdx[h]] !== 0;
      case Prop.CORNER_RADIUS:
        return this.radiusIdx !== null && this.radiusIdx[h] !== 0;
      case Prop.POINTS:
        return (kf & KIND_MASK) === KIND_BIT_PATH && this.points.recs.data[this.aux![h] * 2 + 1] > 0;
      default: {
        if ((kf & KIND_MASK) !== KIND_BIT_TEXT) return false;
        const d = this.text.recs.data;
        const r = this.aux![h] * TEXT_STRIDE;
        if (p === Prop.TEXT) return d[r + 1] > 0;
        const st = this.text.styles;
        const s = d[r + 2];
        switch (p) {
          case Prop.FONT_SIZE:
            return st.a[s] !== 0;
          case Prop.LINE_HEIGHT:
            return st.b![s] !== 0;
          case Prop.FONT_WEIGHT:
            return (st.c![s] & 0xffff) !== 0;
          case Prop.TEXT_ALIGN:
            return ((st.c![s] >>> 16) & 0xff) !== 0;
          case Prop.TEXT_SIZING:
            return ((st.c![s] >>> 24) & 0xff) !== 0;
        }
        return false;
      }
    }
  }

  get(id: NodeId, prop: number): Value | undefined {
    const h = this.handleOf(id);
    return h < 0 ? undefined : this.getAt(h, prop);
  }

  getAll(id: NodeId): PropValue[] {
    const h = this.handleOf(id);
    if (h < 0) return [];
    const out: PropValue[] = [];
    for (const p of KNOWN_COLUMNS) if (this.hasProp(h, p)) out.push({ p, v: this.getAt(h, p)! });
    if (this.ext.size > 0) for (const e of this.ext.list(h)) out.push(e);
    out.sort((a, b) => a.p - b.p);
    return out;
  }

  // ---------------------------------------------------------------- keys + bounds

  keyBetween(parent: NodeId, before: NodeId | null, after: NodeId | null): string {
    const p = this.handleOf(parent);
    if (p < 0 || !isContainer(this.kindAt(p))) throw new KeyError('parent is not a container');
    let lo: Handle;
    let hi: Handle;
    if (before === null && after === null) {
      lo = this.lastChild(p);
      hi = -1;
    } else if (before === null) {
      hi = this.handleOf(after!);
      lo = hi >= 0 ? this.prev[hi] : -1;
    } else {
      lo = this.handleOf(before);
      hi = after === null ? (lo >= 0 ? this.next[lo] : -1) : this.handleOf(after);
    }
    const a = lo >= 0 ? this.keyAt(lo) : null;
    let bh = hi;
    // skip siblings whose key equals the lower key (ties are ordered by id)
    while (bh >= 0 && a !== null && this.keyAt(bh) <= a) bh = this.next[bh];
    const b = bh >= 0 ? this.keyAt(bh) : null;
    return keyBetweenStrings(a, b);
  }

  /** Local -> parent affine of handle h: [a, b, c, d, e, f] with x' = a x + c y + e, y' = b x + d y + f. */
  private localMatrix(h: Handle, out: Float64Array, o: number): void {
    const r = this.rotation ? this.rotation[h] : 0;
    const x = this.x[h];
    const y = this.y[h];
    if (r === 0) {
      out[o] = 1;
      out[o + 1] = 0;
      out[o + 2] = 0;
      out[o + 3] = 1;
      out[o + 4] = x;
      out[o + 5] = y;
      return;
    }
    const cx = this.w[h] / 2;
    const cy = this.h[h] / 2;
    const cos = Math.cos(r);
    const sin = Math.sin(r);
    out[o] = cos;
    out[o + 1] = sin;
    out[o + 2] = -sin;
    out[o + 3] = cos;
    out[o + 4] = x + cx - cos * cx + sin * cy;
    out[o + 5] = y + cy - sin * cx - cos * cy;
  }

  /** Page-space matrix of handle h's coordinate space (the product of its ancestors' and its own local matrices). */
  worldMatrix(h: Handle, out: Float64Array): void {
    out[0] = 1;
    out[1] = 0;
    out[2] = 0;
    out[3] = 1;
    out[4] = 0;
    out[5] = 0;
    const m = new Float64Array(6);
    for (let c = h; c > 0; c = this.parent[c]) {
      this.localMatrix(c, m, 0);
      // out = m * out
      const a = m[0] * out[0] + m[2] * out[1];
      const b = m[1] * out[0] + m[3] * out[1];
      const cc = m[0] * out[2] + m[2] * out[3];
      const d = m[1] * out[2] + m[3] * out[3];
      const e = m[0] * out[4] + m[2] * out[5] + m[4];
      const f = m[1] * out[4] + m[3] * out[5] + m[5];
      out[0] = a;
      out[1] = b;
      out[2] = cc;
      out[3] = d;
      out[4] = e;
      out[5] = f;
    }
  }

  /** Accumulates the AABB (in the space given by matrix m) of node h's own box or, for groups/pages, its children. */
  private accumBounds(h: Handle, m: Float64Array, acc: Float64Array): void {
    const kind = this.kindAt(h);
    if (kind === NodeKind.GROUP || kind === NodeKind.PAGE) {
      const cm = new Float64Array(6);
      const lm = new Float64Array(6);
      for (let c = this.firstChild(h); c >= 0; c = this.next[c]) {
        this.localMatrix(c, lm, 0);
        cm[0] = m[0] * lm[0] + m[2] * lm[1];
        cm[1] = m[1] * lm[0] + m[3] * lm[1];
        cm[2] = m[0] * lm[2] + m[2] * lm[3];
        cm[3] = m[1] * lm[2] + m[3] * lm[3];
        cm[4] = m[0] * lm[4] + m[2] * lm[5] + m[4];
        cm[5] = m[1] * lm[4] + m[3] * lm[5] + m[5];
        this.accumBounds(c, cm, acc);
      }
      return;
    }
    const w = this.w[h];
    const hh = this.h[h];
    for (let i = 0; i < 4; i++) {
      const px = i & 1 ? w : 0;
      const py = i & 2 ? hh : 0;
      const X = m[0] * px + m[2] * py + m[4];
      const Y = m[1] * px + m[3] * py + m[5];
      if (X < acc[0]) acc[0] = X;
      if (Y < acc[1]) acc[1] = Y;
      if (X > acc[2]) acc[2] = X;
      if (Y > acc[3]) acc[3] = Y;
    }
  }

  boundsAt(h: Handle, space: 'parent' | 'page'): Rect | null {
    const m = new Float64Array(6);
    if (space === 'page') this.worldMatrix(h, m);
    else this.localMatrix(h, m, 0);
    if (h === 0) {
      m.set([1, 0, 0, 1, 0, 0]);
    }
    const acc = new Float64Array([Infinity, Infinity, -Infinity, -Infinity]);
    this.accumBounds(h, m, acc);
    if (acc[0] > acc[2]) return null;
    return { x: acc[0], y: acc[1], w: acc[2] - acc[0], h: acc[3] - acc[1] };
  }

  bounds(id: NodeId, space: 'parent' | 'page'): Rect | null {
    const h = this.handleOf(id);
    return h < 0 ? null : this.boundsAt(h, space);
  }

  // ---------------------------------------------------------------- apply

  apply(ops: readonly Op[], opts: ApplyOptions): ApplyResult {
    const rejected: Rejection[] = [];
    const inv: Op[][] | null = opts.inverse ? [] : null;
    const local = opts.origin === 'local';
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      let verdict = statelessVerdict(op, opts.client, local);
      if (verdict === 0) verdict = this.structuralVerdict(op, opts.client, local);
      if (verdict !== 0) {
        rejected.push({ index: i, reason: verdict as Rejection['reason'] });
        continue;
      }
      const undo = this.applyValid(op, opts.client, inv !== null);
      if (inv && undo) inv.push(undo);
    }
    let inverse: Op[] | null = null;
    if (inv) {
      inverse = [];
      for (let i = inv.length - 1; i >= 0; i--) for (const op of inv[i]) inverse.push(op);
    }
    return { rejected, inverse };
  }

  /** Structural checks (rules.ts order). Uses `lastScan`/`blk` from the stateless phase. */
  private structuralVerdict(op: Op, client: number, local: boolean): number {
    switch (op.k) {
      case OpKind.CREATE: {
        if (this.handleOf(op.id) >= 0) return Reject.NODE_EXISTS;
        const p = this.handleOf(op.parent);
        if (p < 0) return Reject.PARENT_MISSING;
        if (!isContainer(this.kindAt(p))) return Reject.BAD_PARENT;
        if (this.nodeCount + 1 > MAX_NODES_PER_PAGE) return Reject.BAD_VALUE;
        return 0;
      }
      case OpKind.SET: {
        const h = this.handleOf(op.id);
        if (h < 0) return Reject.NODE_MISSING;
        if ((lastScan.allowedKinds & (1 << this.kindAt(h))) === 0) return Reject.NOT_ALLOWED;
        if (lastScan.newParent >= 0) {
          const p = this.handleOf(lastScan.newParent);
          if (p < 0) return Reject.PARENT_MISSING;
          if (!isContainer(this.kindAt(p))) return Reject.BAD_PARENT;
          if (this.isAncestorOrSelf(h, p)) return Reject.CYCLE;
        }
        return 0;
      }
      case OpKind.DELETE: {
        for (const id of op.ids) if (this.handleOf(id) >= 0) return 0;
        return Reject.NODE_MISSING;
      }
      case OpKind.TRANSFORM:
      case OpKind.SET_GEOMETRY: {
        const ids = op.ids;
        for (let i = 0; i < ids.length; i++) if (this.handleOf(ids[i]) >= 0) return 0;
        return Reject.NODE_MISSING;
      }
      case OpKind.CREATE_BULK:
      case OpKind.RESTORE: {
        const n = blk.n;
        const ids = blk.ids;
        const restore = op.k === OpKind.RESTORE && local;
        // node 0: exists, then the block's parent
        if (this.handleOf(ids[0]) >= 0) return Reject.NODE_EXISTS;
        if (restore && !this.restorable(ids[0], client)) return Reject.FOREIGN_ID;
        const p = this.handleOf(blk.rootParent);
        if (p < 0) return Reject.PARENT_MISSING;
        if (!isContainer(this.kindAt(p))) return Reject.BAD_PARENT;
        for (let i = 1; i < n; i++) {
          if (this.handleOf(ids[i]) >= 0) return Reject.NODE_EXISTS;
          if (restore && !this.restorable(ids[i], client)) return Reject.FOREIGN_ID;
        }
        if (blockHasDuplicateIds(ids, n)) return Reject.NODE_EXISTS;
        if (this.nodeCount + n > MAX_NODES_PER_PAGE) return Reject.BAD_VALUE;
        return 0;
      }
    }
    return Reject.BAD_VALUE;
  }

  /** RESTORE rule (ADR 0101): own ids always; another client's ids only while tombstoned and retained. */
  private restorable(id: number, client: number): boolean {
    if (clientOf(id) === client) return true;
    const s = this.tombs.get(id);
    return s !== undefined && this.seq - s <= TOMBSTONE_RETAIN_SEQS;
  }

  /** Applies an op that passed validation. Returns its inverse ops when requested. */
  private applyValid(op: Op, client: number, wantInverse: boolean): Op[] | null {
    switch (op.k) {
      case OpKind.CREATE: {
        const p = this.handleOf(op.parent);
        const h = this.allocHandle();
        this.initNode(h, op.kind);
        this.ids.insert(op.id, h);
        this.tombs.delete(op.id);
        this.setKey(h, op.key);
        this.nodeCount++;
        this.link(h, p, -1);
        for (const pv of op.props) this.writeProp(h, pv.p, pv.t ?? PROP_TYPE[pv.p], pv.v);
        this.markCreated(h);
        return wantInverse ? [{ k: OpKind.DELETE, ids: [op.id] }] : null;
      }
      case OpKind.SET: {
        const h = this.handleOf(op.id);
        let undo: PropValue[] | null = null;
        if (wantInverse) {
          undo = [];
          const seen = new Set<number>();
          for (const pv of op.props) {
            if (seen.has(pv.p)) continue;
            seen.add(pv.p);
            const known = PROP_TYPE[pv.p];
            const t = known || pv.t!;
            const prev = this.getAt(h, pv.p);
            undo.push(known ? { p: pv.p, v: prev! } : { p: pv.p, t: pv.t, v: prev ?? zeroValue(t) });
          }
        }
        let bits = 0;
        for (const pv of op.props) {
          if (pv.p === Prop.PARENT_INDEX) {
            const pi = pv.v as { parent: number; key: string };
            const hint = this.next[h] >= 0 ? this.next[h] : this.prev[h];
            const oldParent = this.parent[h];
            this.unlink(h);
            this.setKey(h, pi.key);
            const np = this.handleOf(pi.parent);
            this.link(h, np, np === oldParent ? hint : -1);
            bits |= Dirty.STRUCTURE;
          } else bits |= this.writeProp(h, pv.p, pv.t ?? PROP_TYPE[pv.p], pv.v);
        }
        this.markChanged(h, bits);
        return undo ? [{ k: OpKind.SET, id: op.id, props: undo }] : null;
      }
      case OpKind.DELETE: {
        const ids = Array.from(new Set(op.ids)).sort((a, b) => a - b);
        const undo = wantInverse ? this.restoreOps(ids) : null;
        for (const id of ids) {
          const h = this.handleOf(id);
          if (h >= 0) this.deleteSubtree(h);
        }
        return undo;
      }
      case OpKind.CREATE_BULK:
      case OpKind.RESTORE: {
        const roots: NodeId[] = [];
        if (wantInverse) for (let i = 0; i < blk.n; i++) if (blk.parentRef[i] === 0) roots.push(blk.ids[i]);
        this.insertBlock(op.block, this.handleOf(blk.rootParent));
        return wantInverse ? [{ k: OpKind.DELETE, ids: roots }] : null;
      }
      case OpKind.TRANSFORM:
        return this.applyTransform(op.ids, op.dx, op.dy, wantInverse);
      case OpKind.SET_GEOMETRY:
        return this.applySetGeometry(op, wantInverse);
    }
    return null;
  }

  /**
   * TRANSFORM (ADR 0103): x/y of every listed live node += (dx, dy), f32-rounded and clamped. The
   * exact inverse is a SET_GEOMETRY of the old x/y (it shares `ids` when every id was live). The
   * change feed gets one ChangeTransform; the roots are not marked changed.
   */
  private applyTransform(ids: Float64Array, dx: number, dy: number, wantInverse: boolean): Op[] | null {
    const n = ids.length;
    const xs = this.x;
    const ys = this.y;
    const roots = this.track ? new Int32Array(n) : null;
    let nr = 0;
    const invIds = wantInverse ? new Float64Array(n) : null;
    const invX = wantInverse ? new Float32Array(n) : null;
    const invY = wantInverse ? new Float32Array(n) : null;
    let k = 0;
    for (let i = 0; i < n; i++) {
      const h = this.handleOf(ids[i]);
      if (h < 0) continue;
      const ox = xs[h];
      const oy = ys[h];
      if (invIds) {
        invIds[k] = ids[i];
        invX![k] = ox;
        invY![k] = oy;
      }
      k++;
      xs[h] = translated(ox, dx);
      ys[h] = translated(oy, dy);
      if (roots && !this.isCreatedInWindow(h)) roots[nr++] = h;
    }
    if (roots && nr > 0) this.chTransforms.push({ roots: nr === n ? roots : roots.slice(0, nr), dx, dy });
    if (!invIds) return null;
    return [{ k: OpKind.SET_GEOMETRY, ids: k === n ? ids : invIds.slice(0, k), x: k === n ? invX! : invX!.slice(0, k), y: k === n ? invY! : invY!.slice(0, k) }];
  }

  /** SET_GEOMETRY: writes the present columns of every listed live node; inverse = old values of the same columns. */
  private applySetGeometry(op: SetGeometryOp, wantInverse: boolean): Op[] | null {
    const ids = op.ids;
    const n = ids.length;
    const inv: SetGeometryOp | null = wantInverse ? { k: OpKind.SET_GEOMETRY, ids } : null;
    const invIds = wantInverse ? new Float64Array(n) : null;
    let k = 0;
    // pass 1: handles (and old values), so a partial id list keeps its columns aligned
    const handles = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const h = this.handleOf(ids[i]);
      handles[i] = h;
      if (h < 0) continue;
      if (invIds) invIds[k] = ids[i];
      k++;
    }
    for (let b = 0; b < GEOMETRY_FIELDS.length; b++) {
      const src = op[GEOMETRY_FIELDS[b]];
      if (src === undefined) continue;
      const old = inv ? new Float32Array(k) : null;
      let col: Float32Array | null = b === 0 ? this.x : b === 1 ? this.y : b === 2 ? this.w : b === 3 ? this.h : this.rotation;
      let j = 0;
      for (let i = 0; i < n; i++) {
        const h = handles[i];
        if (h < 0) continue;
        if (old) old[j] = col ? col[h] : 0;
        j++;
        const v = src[i] || 0;
        if (col === null) {
          if (v === 0) continue; // rotation column stays lazy while every value is 0
          col = this.ensureRotation();
        }
        col[h] = v;
      }
      if (inv && old) inv[GEOMETRY_FIELDS[b]] = old;
    }
    for (let i = 0; i < n; i++) if (handles[i] >= 0) this.markChanged(handles[i], Dirty.GEOMETRY);
    if (!inv) return null;
    if (k !== n) inv.ids = invIds!.slice(0, k);
    return [inv];
  }

  /** Deletes h and its subtree; tombstones every removed id (ADR 0101). */
  private deleteSubtree(root: Handle): void {
    this.unlink(root);
    const stamp = this.seq;
    // post-order release so children go before parents
    let h = root;
    // descend to the first leaf
    for (;;) {
      const f = isContainer(this.kindAt(h)) ? this.containers.recs.data[this.contRec(h) * CONT_STRIDE] : -1;
      if (f < 0) break;
      h = f;
    }
    for (;;) {
      const next = this.next[h];
      const parent = this.parent[h];
      const id = this.idOf(h);
      this.tombs.set(id, stamp);
      this.releaseNode(h, id);
      if (h === root) break;
      if (next >= 0) {
        h = next;
        for (;;) {
          const f = isContainer(this.kindAt(h)) ? this.containers.recs.data[this.contRec(h) * CONT_STRIDE] : -1;
          if (f < 0) break;
          h = f;
        }
      } else h = parent;
    }
    if (this.tombs.size > 2 * MAX_TOMBSTONES_PER_PAGE) this.gcTombstones();
  }

  /** Drops tombstones outside the retention window and keeps at most MAX_TOMBSTONES_PER_PAGE newest. */
  gcTombstones(): void {
    const entries: [number, number][] = [];
    for (const [id, s] of this.tombs) if (this.seq - s <= TOMBSTONE_RETAIN_SEQS) entries.push([id, s]);
    entries.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    this.tombs.clear();
    for (let i = 0; i < entries.length && i < MAX_TOMBSTONES_PER_PAGE; i++) this.tombs.set(entries[i][0], entries[i][1]);
  }

  /**
   * Inserts the nodes of the block last validated into `blk` (validateBlock must have run on
   * `bytes` just before), under `parentHandle`.
   */
  private insertBlock(bytes: Uint8Array, parentHandle: Handle): void {
    const n = blk.n;
    const handles = new Int32Array(n);
    const needNew = n - this.nFree;
    if (needNew > 0 && this.hwm + needNew > this.cap) this.reserve(this.hwm + needNew);
    // dense id range per client (single client in CREATE_BULK; restores may mix)
    const c0 = clientOf(blk.ids[0]);
    let lo = Infinity;
    let hi = -1;
    let single = true;
    for (let i = 0; i < n; i++) {
      const id = blk.ids[i];
      if (clientOf(id) !== c0) {
        single = false;
        break;
      }
      const c = id - c0 * 2 ** 29;
      if (c < lo) lo = c;
      if (c > hi) hi = c;
    }
    if (single) this.ids.reserve(c0, lo, hi, n);
    // roots are linked starting from the previous root: blocks list their roots in sibling order, so a
    // block of roots between existing siblings costs O(n + gaps), not a walk from the end per root
    let prevRoot = -1;
    for (let i = 0; i < n; i++) {
      const h = this.allocHandle();
      handles[i] = h;
      const kind = blk.kinds[i];
      this.initNode(h, kind);
      const id = blk.ids[i];
      this.ids.insert(id, h);
      if (this.tombs.size > 0) this.tombs.delete(id);
      this.setKeyBytes(h, bytes, blk.keyStart[i], blk.keyLen[i]);
      this.nodeCount++;
      const r = blk.parentRef[i];
      if (r === 0) {
        this.link(h, parentHandle, prevRoot);
        prevRoot = h;
      } else this.link(h, handles[r - 1], -1);
    }
    this.applyColumns(bytes, blk.colStart, blk.end, handles, n);
    for (let i = 0; i < n; i++) this.markCreated(handles[i]);
  }

  /** Decodes the column section at [colStart, end) into the given handles (block already validated). */
  applyColumns(bytes: Uint8Array, colStart: number, end: number, handles: Int32Array, n: number): void {
    const c = new Cursor().reset(bytes, colStart, end);
    const nCols = c.varuint();
    const bitmapBytes = (n + 7) >>> 3;
    for (let k = 0; k < nCols; k++) {
      const p = c.varuint();
      const t = c.u8();
      const presence = c.u8();
      let bitmap = -1;
      if (presence === 1) {
        bitmap = c.pos;
        c.pos += bitmapBytes;
      }
      const known = PROP_TYPE[p] !== 0;
      // fast paths for dense geometry columns
      if (known && (p === Prop.X || p === Prop.Y || p === Prop.W || p === Prop.H)) {
        const col = p === Prop.X ? this.x : p === Prop.Y ? this.y : p === Prop.W ? this.w : this.h;
        for (let i = 0; i < n; i++) {
          if (bitmap >= 0 && (bytes[bitmap + (i >>> 3)] & (1 << (i & 7))) === 0) continue;
          col[handles[i]] = c.f32() || 0;
        }
        continue;
      }
      if (known && p === Prop.TEXT) {
        for (let i = 0; i < n; i++) {
          if (bitmap >= 0 && (bytes[bitmap + (i >>> 3)] & (1 << (i & 7))) === 0) continue;
          const len = c.varuint();
          const s = c.pos;
          c.pos += len;
          this.text.setBytes(this.aux![handles[i]], bytes, s, s + len);
        }
        continue;
      }
      for (let i = 0; i < n; i++) {
        if (bitmap >= 0 && (bytes[bitmap + (i >>> 3)] & (1 << (i & 7))) === 0) continue;
        const v = readBlockValue(c, t);
        this.writeProp(handles[i], p, t, v);
      }
    }
  }

  // ---------------------------------------------------------------- encoding

  /**
   * RESTORE ops undoing a DELETE of `ids` (unique, ascending), encoded before the delete. A listed node
   * under another listed node travels in that node's block. The other roots are grouped by parent, in
   * sibling order, into blocks of about RESTORE_BLOCK_NODES nodes, listed in sibling order too: each
   * restored root then links next to the one before it (insertBlock), so undo is linear.
   */
  private restoreOps(ids: readonly NodeId[]): Op[] {
    const hs: Handle[] = [];
    for (const id of ids) {
      const h = this.handleOf(id);
      if (h >= 0) hs.push(h);
    }
    let roots = hs;
    if (hs.length > 1) {
      const listed = new Uint8Array(this.hwm);
      for (const h of hs) listed[h] = 1;
      roots = hs.filter((h) => {
        for (let a = this.parent[h]; a > 0; a = this.parent[a]) if (listed[a]) return false;
        return true;
      });
    }
    const byParent = new Map<Handle, Handle[]>();
    for (const h of roots) {
      const p = this.parent[h];
      const g = byParent.get(p);
      if (g) g.push(h);
      else byParent.set(p, [h]);
    }
    const out: Op[] = [];
    for (const [p, group] of byParent) {
      // ids usually follow sibling order (new layers go on top); sort only when they do not
      for (let i = 1; i < group.length; i++) {
        if (this.cmpNodes(group[i - 1], group[i]) > 0) {
          group.sort((a, b) => this.cmpNodes(a, b));
          break;
        }
      }
      const pid = this.idOf(p);
      let start = 0;
      let nodes = 0;
      for (let i = 0; i < group.length; i++) {
        for (let h = group[i]; h >= 0; h = this.nextPreorder(h, group[i], true)) nodes++;
        if (nodes >= RESTORE_BLOCK_NODES || i === group.length - 1) {
          this.pushRestore(group.slice(start, i + 1), pid, out);
          start = i + 1;
          nodes = 0;
        }
      }
    }
    return out;
  }

  /** One RESTORE of `roots` (siblings under `parentId`), halved until each block fits RESTORE_BLOCK_BYTES. */
  private pushRestore(roots: Handle[], parentId: NodeId, out: Op[]): void {
    const block = this.encodeBlockFrom(roots, parentId, null);
    if (block.length <= RESTORE_BLOCK_BYTES || roots.length === 1) {
      out.push({ k: OpKind.RESTORE, block });
      return;
    }
    const mid = roots.length >> 1;
    this.pushRestore(roots.slice(0, mid), parentId, out);
    this.pushRestore(roots.slice(mid), parentId, out);
  }

  /**
   * Encodes subtrees as a node block. `roots` are live handles (disjoint subtrees) in output order;
   * rootParent is written as given. `remap` (encodeSubtrees) supplies fresh ids, root keys and a root
   * offset; null keeps original ids and keys (snapshots, DELETE inverses).
   */
  encodeBlockFrom(roots: readonly Handle[], rootParent: NodeId, remap: { newId: () => NodeId; rootKeys: string[]; dx: number; dy: number } | null, header?: (w: Writer) => void): Uint8Array {
    // 1. pre-order list
    let order = new Int32Array(64);
    let n = 0;
    for (const r of roots) {
      for (let h = r; h >= 0; h = this.nextPreorder(h, r, true)) {
        if (n === order.length) order = resized(order, order.length * 2);
        order[n++] = h;
      }
    }
    return this.encodeOrder(order, n, rootParent, roots, remap, header);
  }

  private encodeOrder(order: Int32Array, n: number, rootParent: NodeId, roots: readonly Handle[], remap: { newId: () => NodeId; rootKeys: string[]; dx: number; dy: number } | null, header?: (w: Writer) => void): Uint8Array {
    // size estimate: ~36 B per node plus, for the whole page, the text and points content, so a
    // snapshot is written into one buffer without growth copies
    const whole = roots.length === 1 && roots[0] === 0;
    const content = whole ? this.text.used - this.text.garbage + (this.points.used - this.points.garbage) * 4 + this.ext.payloadBytes : 0;
    const w = new Writer(64 + n * (whole ? 36 : 40) + content);
    if (header) header(w);
    w.u8(BLOCK_VERSION);
    w.varuint(n);
    w.varuint(rootParent);
    const isRoot = roots.length === 1 ? null : new Set(roots);
    const ids = new Float64Array(n);
    for (let i = 0; i < n; i++) ids[i] = remap ? remap.newId() : this.idOf(order[i]);
    let prev = 0;
    for (let i = 0; i < n; i++) {
      w.varuint(i === 0 ? ids[i] : idDeltaZigzag(prev, ids[i]));
      prev = ids[i];
    }
    w.ensure(n);
    for (let i = 0; i < n; i++) w.buf[w.len++] = this.kindFlags[order[i]] & KIND_MASK;
    let rootIdx = 0;
    const rootFlags = new Uint8Array(n);
    // parent refs (1-based positions, 0 for a root). In pre-order a node's parent is on the path from its
    // root, kept as a stack: no handle-sized position map per block (a DELETE inverse writes many blocks).
    let pathH = new Int32Array(32);
    let pathPos = new Int32Array(32);
    let depth = 0;
    for (let i = 0; i < n; i++) {
      const h = order[i];
      let ref = 0;
      if (isRoot ? isRoot.has(h) : i === 0) {
        rootFlags[i] = 1;
        depth = 0;
      } else {
        const p = this.parent[h];
        while (depth > 0 && pathH[depth - 1] !== p) depth--;
        if (depth > 0) ref = pathPos[depth - 1];
      }
      if (depth === pathH.length) {
        pathH = resized(pathH, depth * 2);
        pathPos = resized(pathPos, depth * 2);
      }
      pathH[depth] = h;
      pathPos[depth++] = i + 1;
      w.varuint(ref);
    }
    for (let i = 0; i < n; i++) {
      const h = order[i];
      if (remap && rootFlags[i]) {
        w.str(remap.rootKeys[rootIdx++]);
        continue;
      }
      const lo = this.keys[h * 2 + 1];
      if (lo & 1) w.str(this.longKeys.get(h));
      else this.writePackedKey(w, this.keys[h * 2], lo);
    }
    // columns: known + unknown ids in ascending order
    let colIds: number[] = KNOWN_COLUMNS as number[];
    if (this.ext.size > 0) {
      const extIds = new Set<number>();
      for (let i = 0; i < n; i++) for (const e of this.ext.list(order[i])) extIds.add(e.p);
      if (extIds.size > 0) colIds = [...KNOWN_COLUMNS, ...extIds].sort((a, b) => a - b);
    }
    const nColsAt = w.len;
    w.u8(0); // placeholder for nCols (patched below; < 128 columns keeps it one byte)
    let nCols = 0;
    const bitmapBytes = (n + 7) >>> 3;
    const bm = new Uint8Array(bitmapBytes);
    for (const p of colIds) {
      const known = PROP_TYPE[p] !== 0;
      bm.fill(0);
      let count = 0;
      let t = PROP_TYPE[p];
      const offsets = remap && (p === Prop.X || p === Prop.Y);
      for (let i = 0; i < n; i++) {
        const h = order[i];
        let present: boolean;
        if (known) present = this.hasProp(h, p) || (offsets === true && rootFlags[i] === 1 && (p === Prop.X ? remap!.dx : remap!.dy) !== 0);
        else {
          const e = this.ext.get(h, p);
          present = e !== undefined;
          if (e) t = e.t!;
        }
        if (present) {
          bm[i >>> 3] |= 1 << (i & 7);
          count++;
        }
      }
      if (count === 0) continue;
      nCols++;
      w.varuint(p);
      w.u8(t);
      if (count === n) w.u8(0);
      else {
        w.u8(1);
        w.raw(bm);
      }
      for (let i = 0; i < n; i++) {
        if (count !== n && (bm[i >>> 3] & (1 << (i & 7))) === 0) continue;
        const h = order[i];
        if (offsets && rootFlags[i]) {
          w.f32((p === Prop.X ? this.x[h] + remap!.dx : this.y[h] + remap!.dy) || 0);
          continue;
        }
        this.writeColumnValue(w, h, p, t);
      }
    }
    if (nCols >= 128) {
      // re-encode with a 2-byte varuint (never happens with < 128 prop columns in practice)
      const tail = w.buf.slice(nColsAt + 1, w.len);
      w.len = nColsAt;
      w.varuint(nCols);
      w.raw(tail);
    } else w.buf[nColsAt] = nCols;
    return w.finishTight();
  }

  private writePackedKey(w: Writer, hi: number, lo: number): void {
    // decode up to 10 chars straight into the writer
    const s = unpackKeyPrefix(hi, lo);
    w.varuint(s.length);
    w.ensure(s.length);
    for (let i = 0; i < s.length; i++) w.buf[w.len++] = s.charCodeAt(i);
  }

  private writeColumnValue(w: Writer, h: Handle, p: number, t: number): void {
    switch (p) {
      case Prop.X:
        w.f32(this.x[h]);
        return;
      case Prop.Y:
        w.f32(this.y[h]);
        return;
      case Prop.W:
        w.f32(this.w[h]);
        return;
      case Prop.H:
        w.f32(this.h[h]);
        return;
      case Prop.FILL:
        w.u32(this.fills.a[this.fillIdx[h]]);
        return;
      case Prop.TEXT: {
        const d = this.text.recs.data;
        const r = this.aux![h] * TEXT_STRIDE;
        w.bytes(this.text.arena, d[r], d[r] + d[r + 1]);
        return;
      }
      case Prop.POINTS: {
        const d = this.points.recs.data;
        const r = this.aux![h] * 2;
        const off = d[r];
        const len = d[r + 1];
        w.varuint(len);
        for (let i = 0; i < len; i++) w.f32(this.points.arena[off + i]);
        return;
      }
    }
    const v = this.getAt(h, p)!;
    writeValueOfType(w, t, v);
  }

  encodeSnapshot(): Uint8Array {
    // header and body share one buffer (no second copy of the body)
    return this.encodeBlockFrom([0], 0, null, (w) => {
      w.raw(SNAPSHOT_MAGIC);
      w.u16(SNAPSHOT_FORMAT);
      w.u16(DOC_RULES_VERSION);
      w.varuint(this.seq);
      w.varuint(this.nodeCount);
    });
  }

  encodeStructure(): Uint8Array {
    return encodeStructureOf(this);
  }

  encodeSubtrees(roots: readonly NodeId[], target: { parent: NodeId; afterKey: string | null; newId: () => NodeId; dx: number; dy: number }): Uint8Array {
    const set = new Set<number>();
    for (const id of roots) {
      const h = this.handleOf(id);
      if (h > 0) set.add(h);
    }
    // drop roots nested in other roots
    const hs = [...set].filter((h) => {
      for (let c = this.parent[h]; c >= 0; c = this.parent[c]) if (set.has(c)) return false;
      return true;
    });
    if (hs.length === 0) throw new Error('encodeSubtrees: no live roots');
    // document order
    const sameParent = hs.every((h) => this.parent[h] === this.parent[hs[0]]);
    if (sameParent) hs.sort((a, b) => this.cmpNodes(a, b));
    else {
      const rank = new Map<number, number>();
      let i = 0;
      this.forEachPreorder(ROOT_ID, (h) => {
        if (set.has(h)) rank.set(h, i);
        i++;
      });
      hs.sort((a, b) => rank.get(a)! - rank.get(b)!);
    }
    const p = this.handleOf(target.parent);
    if (p < 0 || !isContainer(this.kindAt(p))) throw new Error('encodeSubtrees: target parent is not a container');
    let upper: string | null = null;
    for (let c = this.firstChild(p); c >= 0; c = this.next[c]) {
      const k = this.keyAt(c);
      if (target.afterKey === null || k > target.afterKey) {
        upper = k;
        break;
      }
    }
    const rootKeys = nKeysBetween(target.afterKey, upper, hs.length);
    return this.encodeBlockFrom(hs, target.parent, { newId: target.newId, rootKeys, dx: target.dx, dy: target.dy });
  }

  // ---------------------------------------------------------------- memory

  memoryReport(): DocMemoryReport {
    const byPart: Record<string, number> = {
      tree: this.parent.byteLength + this.next.byteLength + this.prev.byteLength + this.containers.recs.bytes,
      keys: this.keys.byteLength + this.longKeys.bytes,
      kindFlags: this.kindFlags.byteLength,
      geometry: this.x.byteLength + this.y.byteLength + this.w.byteLength + this.h.byteLength,
      rotation: this.rotation ? this.rotation.byteLength : 0,
      opacity: this.opacity ? this.opacity.byteLength : 0,
      paint:
        this.fillIdx.byteLength +
        (this.strokeIdx ? this.strokeIdx.byteLength : 0) +
        (this.radiusIdx ? this.radiusIdx.byteLength : 0) +
        this.fills.bytes +
        this.strokes.bytes +
        this.radii.bytes,
      idMap: this.ids.bytes,
      recordIndex: this.aux ? this.aux.byteLength : 0,
      text: this.text.bytes,
      points: this.points.bytes,
      names: this.names.bytes,
      ext: this.ext.bytes,
      tombstones: this.tombs.size * 24,
      changes:
        this.dirtyPos.bytes +
        this.chBits.byteLength +
        this.createdBits.byteLength +
        this.chCreated.byteLength +
        this.chChanged.byteLength +
        this.chDeleted.byteLength +
        this.chDeletedIds.byteLength +
        this.pendingFree.byteLength +
        this.free.byteLength,
    };
    let total = 0;
    for (const k in byPart) total += byPart[k];
    return { total, byPart, nodes: this.nodeCount };
  }

  bytes(): number {
    return this.memoryReport().total;
  }

  // ---------------------------------------------------------------- construction

  /** Empty page: the root node (id 0, PAGE) at handle 0. */
  static empty(pageId: PageId, opts?: DocOptions): Doc {
    const d = new Doc(pageId, 16, opts);
    const h = d.allocHandle();
    d.initNode(h, NodeKind.PAGE);
    d.ids.insert(ROOT_ID, h);
    d.nodeCount = 1;
    return d;
  }

  /**
   * Decodes a canonical snapshot (throws CodecError when malformed). Columns are sized exactly to
   * the node count; the change feed starts empty (consumers do a full build after load).
   */
  static decode(pageId: PageId, bytes: Uint8Array, opts?: DocOptions): Doc {
    const c = new Cursor().reset(bytes, 0, bytes.length);
    for (let i = 0; i < 4; i++) if (c.u8() !== SNAPSHOT_MAGIC[i]) throw new CodecError('not a CFPS snapshot');
    const format = c.u8() | (c.u8() << 8);
    if (format !== SNAPSHOT_FORMAT) throw new CodecError(`unsupported snapshot format ${format}`);
    c.u8();
    c.u8(); // rules version (informational; snapshots are re-validated below)
    const seq = c.varuint();
    const nodeCount = c.varuint();
    if (c.err) throw new CodecError('truncated snapshot header');
    const start = c.pos;
    // the same block rules as ops, with node 0 as the page root and ownership off
    const v = validateBlock(bytes, start, bytes.length, 0, false, true);
    if (v !== 0) throw new CodecError(`bad snapshot block (reject reason ${v})`);
    const n = blk.n;
    if (n !== nodeCount) throw new CodecError('node count mismatch');
    if (blk.ids[0] !== ROOT_ID || blk.kinds[0] !== NodeKind.PAGE || blk.keyLen[0] !== 0 || blk.rootParent !== 0) throw new CodecError('snapshot root must be node 0 (PAGE, no key)');
    const d = new Doc(pageId, n, opts);
    try {
      d.decodeNodes(bytes, n);
    } catch (e) {
      throw e instanceof CodecError ? e : new CodecError(`bad snapshot: ${(e as Error).message}`);
    }
    d.seq = seq;
    return d;
  }

  private decodeNodes(bytes: Uint8Array, n: number): void {
    // exact sizes: handles = pre-order positions
    let nContainers = 0;
    let nText = 0;
    let nPaths = 0;
    for (let i = 1; i < n; i++) {
      const k = blk.kinds[i];
      if (k === NodeKind.FRAME || k === NodeKind.GROUP) nContainers++;
      else if (k === KIND_BIT_TEXT) nText++;
      else if (k === KIND_BIT_PATH) nPaths++;
    }
    this.containers.recs.reserveExact(nContainers + 1);
    this.text.recs.reserveExact(nText);
    this.points.recs.reserveExact(nPaths);
    if (nContainers + nText + nPaths > 0) this.ensureAux();
    const handles = new Int32Array(n);
    const kf = this.kindFlags;
    const d = this.containers.recs.data;
    for (let i = 0; i < n; i++) {
      const h = this.hwm++;
      handles[i] = h;
      this.initNode(h, blk.kinds[i]);
      const id = blk.ids[i];
      if (!this.ids.insertUnique(id, h)) throw new CodecError(`duplicate id ${id}`);
      if (i === 0) continue;
      this.setKeyBytes(h, bytes, blk.keyStart[i], blk.keyLen[i]);
      const p = handles[blk.parentRef[i] - 1];
      if (!isContainer(kf[p] & KIND_MASK)) throw new CodecError('parent cannot contain');
      // canonical order: children appear in increasing (key, id) order, so this is an append
      const r = this.contRec(p) * CONT_STRIDE;
      const last = d[r + 1];
      if (last >= 0 && this.cmpNodes(last, h) >= 0) throw new CodecError('children out of order');
      this.parent[h] = p;
      this.prev[h] = last;
      this.next[h] = -1;
      if (last >= 0) this.next[last] = h;
      else d[r] = h;
      d[r + 1] = h;
      d[r + 2]++;
    }
    this.nodeCount = n;
    // arenas sized exactly to the content (no growth slack after load)
    if (blk.textBytes > 0) this.text.reserveExact(blk.textBytes);
    if (blk.pointFloats > 0) this.points.reserveExact(blk.pointFloats);
    this.applyColumns(bytes, blk.colStart, blk.end, handles, n);
  }


}

/** Duplicate ids inside a block (fast path for strictly increasing ids). */
/** One TRANSFORM coordinate: f32 rounding of v + d, clamped to +-MAX_COORD, -0 stored as +0. */
export function translated(v: number, d: number): number {
  const r = Math.fround(v + d);
  return r > MAX_COORD ? MAX_COORD : r < -MAX_COORD ? -MAX_COORD : r || 0;
}

export function blockHasDuplicateIds(ids: Float64Array, n: number): boolean {
  let increasing = true;
  for (let i = 1; i < n; i++) {
    if (ids[i] <= ids[i - 1]) {
      increasing = false;
      break;
    }
  }
  if (increasing) return false;
  const s = ids.slice(0, n).sort();
  for (let i = 1; i < n; i++) if (s[i] === s[i - 1]) return true;
  return false;
}

function normalizeExt(t: number, v: Value): Value {
  if (t === ValueType.STRING) return wellFormed(v as string);
  if (t === ValueType.U32) return (v as number) >>> 0;
  if (t === ValueType.F32) return Math.fround(v as number);
  return v;
}

function writeValueOfType(w: Writer, t: number, v: Value): void {
  switch (t) {
    case ValueType.F32:
      w.f32(v as number);
      return;
    case ValueType.F64:
      w.f64(v as number);
      return;
    case ValueType.U32:
      w.u32(v as number);
      return;
    case ValueType.BOOL:
      w.u8(v ? 1 : 0);
      return;
    case ValueType.I32:
      w.varint(v as number);
      return;
    case ValueType.STRING:
      w.str(v as string);
      return;
    case ValueType.BYTES:
      w.bytes(v as Uint8Array);
      return;
    case ValueType.NODE_REF:
      w.varuint(v as number);
      return;
    case ValueType.PARENT_INDEX: {
      const pi = v as { parent: number; key: string };
      w.varuint(pi.parent);
      w.str(pi.key);
      return;
    }
    case ValueType.F32_ARRAY: {
      const a = v as Float32Array;
      w.varuint(a.length);
      for (let i = 0; i < a.length; i++) w.f32(a[i]);
      return;
    }
  }
}

