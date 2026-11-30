// Structure section for the realtime tier's structural index (ADR 0019, ADR 0101):
//   structure = magic "CFST" format:u16(2) seq:varuint n:varuint
//               ids:f64*n (ascending) parentSlot:i32*n (-1 for the root) kind:u8*n
//               nTomb:varuint tombIds:f64*nTomb (ascending) tombAge:u32*nTomb
// 13 B per live node plus 12 B per retained tombstone (age = seq - seq at delete). Arrays are copied
// into typed arrays with one memcpy each on little-endian hosts. Format 1 (no tombstone section) is
// still read.

import type { NodeKind } from '@linorahq/shared';
import { NodeKind as NK } from '@linorahq/shared';
import { Cursor, LITTLE_ENDIAN, Writer } from '../bytes.ts';
import type { Doc } from '../doc.ts';
import { MAX_TOMBSTONES_PER_PAGE, TOMBSTONE_RETAIN_SEQS } from '../rules.ts';

export const STRUCTURE_MAGIC = new Uint8Array([0x43, 0x46, 0x53, 0x54]); // "CFST"
export const STRUCTURE_FORMAT = 2;

export class StructureError extends Error {}

export interface Structure {
  seq: number;
  /** Live node ids, ascending (position = slot). */
  ids: Float64Array;
  /** Parent slot per slot (-1 for the root). */
  parent: Int32Array;
  kind: Uint8Array;
  /** Restorable tombstones, ascending ids, with their age (seq - seq at delete). */
  tombIds: Float64Array;
  tombAge: Uint32Array;
}

export interface StructureHeader {
  format: number;
  seq: number;
  nodeCount: number;
}

function readHeader(c: Cursor): StructureHeader {
  for (let i = 0; i < 4; i++) if (c.u8() !== STRUCTURE_MAGIC[i]) throw new StructureError('not a CFST structure section');
  const format = c.u8() | (c.u8() << 8);
  if (format !== 1 && format !== 2) throw new StructureError(`unsupported structure format ${format}`);
  const seq = c.varuint();
  const nodeCount = c.varuint();
  if (c.err) throw new StructureError('truncated structure header');
  return { format, seq, nodeCount };
}

/** Header only (seq and node count) without copying arrays. Throws StructureError when malformed. */
export function decodeStructureHeader(bytes: Uint8Array): StructureHeader {
  return readHeader(new Cursor().reset(bytes, 0, bytes.length));
}

function readF64s(bytes: Uint8Array, pos: number, n: number): Float64Array {
  const out = new Float64Array(n);
  if (LITTLE_ENDIAN) new Uint8Array(out.buffer).set(bytes.subarray(pos, pos + n * 8));
  else {
    const dv = new DataView(bytes.buffer, bytes.byteOffset + pos, n * 8);
    for (let i = 0; i < n; i++) out[i] = dv.getFloat64(i * 8, true);
  }
  return out;
}

function readI32s(bytes: Uint8Array, pos: number, n: number): Int32Array {
  const out = new Int32Array(n);
  if (LITTLE_ENDIAN) new Uint8Array(out.buffer).set(bytes.subarray(pos, pos + n * 4));
  else {
    const dv = new DataView(bytes.buffer, bytes.byteOffset + pos, n * 4);
    for (let i = 0; i < n; i++) out[i] = dv.getInt32(i * 4, true);
  }
  return out;
}

/** Full decode with validation (ascending ids, parent slots in range, root first). */
export function decodeStructure(bytes: Uint8Array): Structure {
  const c = new Cursor().reset(bytes, 0, bytes.length);
  const hdr = readHeader(c);
  const n = hdr.nodeCount;
  if (n < 1 || n * 13 > bytes.length - c.pos) throw new StructureError('structure arrays truncated');
  let pos = c.pos;
  const ids = readF64s(bytes, pos, n);
  pos += n * 8;
  const parent = readI32s(bytes, pos, n);
  pos += n * 4;
  const kind = bytes.slice(pos, pos + n);
  pos += n;
  if (ids[0] !== 0 || parent[0] !== -1 || kind[0] !== NK.PAGE) throw new StructureError('slot 0 must be the page root');
  for (let i = 1; i < n; i++) {
    if (!(ids[i] > ids[i - 1]) || !Number.isSafeInteger(ids[i])) throw new StructureError('ids not ascending');
    const p = parent[i];
    if (p < 0 || p >= n || p === i) throw new StructureError('parent slot out of range');
  }
  let tombIds: Float64Array = new Float64Array(0);
  let tombAge: Uint32Array = new Uint32Array(0);
  if (hdr.format >= 2) {
    c.pos = pos;
    const nt = c.varuint();
    if (c.err || nt * 12 > bytes.length - c.pos) throw new StructureError('tombstones truncated');
    pos = c.pos;
    tombIds = readF64s(bytes, pos, nt);
    pos += nt * 8;
    tombAge = new Uint32Array(readI32s(bytes, pos, nt).buffer);
    pos += nt * 4;
    for (let i = 1; i < nt; i++) if (!(tombIds[i] > tombIds[i - 1])) throw new StructureError('tombstones not ascending');
  }
  if (pos !== bytes.length) throw new StructureError('trailing bytes in structure section');
  return { seq: hdr.seq, ids, parent, kind, tombIds, tombAge };
}

/** Writes a structure section from arrays (ids ascending; tombstones ascending). */
export function writeStructure(seq: number, ids: Float64Array, parent: Int32Array, kind: Uint8Array, n: number, tombIds: Float64Array, tombAge: Uint32Array, nt: number): Uint8Array {
  const w = new Writer(32 + n * 13 + nt * 12);
  w.raw(STRUCTURE_MAGIC);
  w.u16(STRUCTURE_FORMAT);
  w.varuint(seq);
  w.varuint(n);
  if (LITTLE_ENDIAN) {
    w.raw(new Uint8Array(ids.buffer, ids.byteOffset, n * 8));
    w.raw(new Uint8Array(parent.buffer, parent.byteOffset, n * 4));
  } else {
    for (let i = 0; i < n; i++) w.f64(ids[i]);
    for (let i = 0; i < n; i++) w.u32(parent[i]);
  }
  w.raw(kind, 0, n);
  w.varuint(nt);
  if (LITTLE_ENDIAN) w.raw(new Uint8Array(tombIds.buffer, tombIds.byteOffset, nt * 8));
  else for (let i = 0; i < nt; i++) w.f64(tombIds[i]);
  for (let i = 0; i < nt; i++) w.u32(tombAge[i]);
  return w.finish();
}

/**
 * Keeps tombstones whose age is inside the retention window, at most MAX_TOMBSTONES_PER_PAGE
 * (youngest first, ties by id), sorted by id. Used by the doc (compaction) and the index (merge).
 */
export function retainTombstones(ids: ArrayLike<number>, ages: ArrayLike<number>, n: number): { ids: Float64Array; ages: Uint32Array } {
  const keep: number[] = [];
  for (let i = 0; i < n; i++) if (ages[i] <= TOMBSTONE_RETAIN_SEQS) keep.push(i);
  if (keep.length > MAX_TOMBSTONES_PER_PAGE) {
    keep.sort((a, b) => ages[a] - ages[b] || ids[a] - ids[b]);
    keep.length = MAX_TOMBSTONES_PER_PAGE;
  }
  keep.sort((a, b) => ids[a] - ids[b]);
  const oi = new Float64Array(keep.length);
  const oa = new Uint32Array(keep.length);
  for (let k = 0; k < keep.length; k++) {
    oi[k] = ids[keep[k]];
    oa[k] = ages[keep[k]];
  }
  return { ids: oi, ages: oa };
}

/** Structure section of a doc: live nodes sorted by id, plus retained tombstones. */
export function encodeStructureOf(doc: Doc): Uint8Array {
  const n = doc.nodeCount;
  const ids = new Float64Array(n);
  let k = 0;
  const kf = doc.kindFlags;
  for (let h = 0; h < doc.hwm; h++) if ((kf[h] & 31) !== 31) ids[k++] = doc.idOf(h);
  ids.sort();
  const slotOf = new Int32Array(doc.hwm);
  for (let i = 0; i < n; i++) slotOf[doc.handleOf(ids[i])] = i;
  const parent = new Int32Array(n);
  const kind = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const h = doc.handleOf(ids[i]);
    const p = doc.parent[h];
    parent[i] = p < 0 ? -1 : slotOf[p];
    kind[i] = (kf[h] & 31) as NodeKind;
  }
  const tIds = new Float64Array(doc.tombs.size);
  const tAge = new Float64Array(doc.tombs.size);
  let t = 0;
  for (const [id, s] of doc.tombs) {
    tIds[t] = id;
    tAge[t++] = Math.max(0, doc.seq - s);
  }
  const kept = retainTombstones(tIds, tAge, t);
  return writeStructure(doc.seq, ids, parent, kind, n, kept.ids, kept.ages, kept.ids.length);
}

/** Loads tombstones from a previous structure section into a doc (compactor carry-over, ADR 0101). */
export function loadTombstones(doc: Doc, structure: Uint8Array): void {
  const s = decodeStructure(structure);
  for (let i = 0; i < s.tombIds.length; i++) {
    const id = s.tombIds[i];
    if (doc.handleOf(id) < 0 && !doc.tombs.has(id)) doc.tombs.set(id, s.seq - s.tombAge[i]);
  }
}
