// Columnar node block (document-core.md#node-block-format): CREATE_BULK payloads and snapshot bodies.
//
//   block = version:u8(1) n:varuint rootParent:varuint
//           ids     n x varuint  (first absolute, then zigzag deltas wrapped to +-2^52, see bytes.ts)
//           kinds   n x u8
//           parents n x varuint  (0 = rootParent, k = k-th node of the block, 1-based, k <= own index)
//           keys    n x str
//           nCols:varuint col*  (prop ids strictly ascending)
//   col   = propId:varuint type:u8 presence:u8 (0 = every node, 1 = bitmap) [bitmap ceil(n/8)] values
//
// validateBlock is the single stateless block rule set used by ScanBatch (gateway) and DocCore
// (local/sequenced apply), so their verdicts cannot drift. It allocates nothing in steady state:
// results land in the module-level `blk` scratch, valid until the next call.

import { MAX_NODES_PER_PAGE, Prop, Reject, ValueType, clientOf, type NodeId, type PropValue, type Value } from '@linorahq/shared';
import { Cursor, Writer, decodeUtf8, idDeltaZigzag, idFromZigzag, isValidUtf8, startsWithBom } from '../bytes.ts';
import { isValidKeyBytes } from '../keys.ts';
import {
  PROP_MAX,
  PROP_MAX_BYTES,
  PROP_MIN,
  PROP_TYPE,
  isContainer,
  isCreatable,
  isValidPropId,
  numberOk,
  pointCountOk,
  pointOk,
  propAllowed,
} from '../rules.ts';

export const BLOCK_VERSION = 1;

/** Decoded header of the last validated block (reused; valid until the next validateBlock call). */
export interface BlockScratch {
  n: number;
  rootParent: number;
  ids: Float64Array;
  kinds: Uint8Array;
  /** 0 = rootParent, else 1-based index of the parent inside the block. */
  parentRef: Int32Array;
  /** Resolved parent id (rootParent or the id of the in-block parent). */
  parentId: Float64Array;
  keyStart: Uint32Array;
  keyLen: Uint32Array;
  /** Byte offset of nCols. */
  colStart: number;
  end: number;
  /** Total TEXT bytes and POINTS floats in the block (decoders size arenas exactly). */
  textBytes: number;
  pointFloats: number;
}

export const blk: BlockScratch = {
  n: 0,
  rootParent: 0,
  ids: new Float64Array(64),
  kinds: new Uint8Array(64),
  parentRef: new Int32Array(64),
  parentId: new Float64Array(64),
  keyStart: new Uint32Array(64),
  keyLen: new Uint32Array(64),
  colStart: 0,
  end: 0,
  textBytes: 0,
  pointFloats: 0,
};

function ensureScratch(n: number): void {
  if (blk.ids.length >= n) return;
  const cap = Math.max(n, blk.ids.length * 2);
  blk.ids = new Float64Array(cap);
  blk.kinds = new Uint8Array(cap);
  blk.parentRef = new Int32Array(cap);
  blk.parentId = new Float64Array(cap);
  blk.keyStart = new Uint32Array(cap);
  blk.keyLen = new Uint32Array(cap);
}

const cur = new Cursor();

export function presenceAt(bytes: Uint8Array, bitmap: number, i: number): boolean {
  return (bytes[bitmap + (i >>> 3)] & (1 << (i & 7))) !== 0;
}

/**
 * Skips one value of type `t` at the cursor (framing only). Returns false on a framing error.
 */
export function skipValue(c: Cursor, t: number): boolean {
  switch (t) {
    case ValueType.F32:
    case ValueType.U32:
      return c.skip(4);
    case ValueType.F64:
      return c.skip(8);
    case ValueType.BOOL:
      return c.skip(1);
    case ValueType.I32:
      c.varint();
      return !c.err;
    case ValueType.STRING:
      c.str();
      return !c.err;
    case ValueType.BYTES: {
      const n = c.varuint();
      return !c.err && c.skip(n);
    }
    case ValueType.NODE_REF:
      c.varuint();
      return !c.err;
    case ValueType.PARENT_INDEX:
      c.varuint();
      c.str();
      return !c.err;
    case ValueType.F32_ARRAY: {
      const n = c.varuint();
      if (c.err) return false;
      // a length past the end is a framing error (sets err), exactly as for the other types
      if (n > (c.end - c.pos) / 4) {
        c.fail();
        return false;
      }
      return c.skip(n * 4);
    }
    default:
      c.fail();
      return false;
  }
}

const f32Box = new Float32Array(1);
const u32Box = new Uint32Array(f32Box.buffer);

/**
 * Reads an f32 and checks it against prop p's bounds in one function, so the double never crosses a
 * call boundary (V8 would box it: one HeapNumber per value on the gateway hot path).
 */
function f32InRange(c: Cursor, p: number): number {
  const pos = c.pos;
  if (pos + 4 > c.end) {
    c.fail();
    return 0;
  }
  const b = c.buf;
  u32Box[0] = b[pos] | (b[pos + 1] << 8) | (b[pos + 2] << 16) | (b[pos + 3] << 24);
  c.pos = pos + 4;
  const v = f32Box[0];
  return v >= PROP_MIN[p] && v <= PROP_MAX[p] ? 0 : Reject.BAD_VALUE;
}

/**
 * Validates one value of known prop `p` (type already matched) at the cursor and advances.
 * Returns 0 or a RejectReason; framing errors set c.err (the caller maps them to BAD_BLOCK or a
 * protocol error).
 */
export function checkKnownValue(c: Cursor, p: number, t: number): number {
  switch (t) {
    case ValueType.F32:
      return f32InRange(c, p);
    case ValueType.I32: {
      const v = c.varint();
      if (c.err) return 0;
      return numberOk(p, v) ? 0 : Reject.BAD_VALUE;
    }
    case ValueType.STRING: {
      const n = c.str();
      if (c.err) return 0;
      return n <= PROP_MAX_BYTES[p] && !startsWithBom(c.buf, c.pos - n, n) ? 0 : Reject.BAD_VALUE;
    }
    case ValueType.F32_ARRAY: {
      const n = c.varuint();
      if (c.err) return 0;
      if (n > (c.end - c.pos) / 4) {
        c.fail();
        return 0;
      }
      let verdict = pointCountOk(n) ? 0 : Reject.BAD_VALUE;
      for (let i = 0; i < n; i++) {
        const v = c.f32();
        if (verdict === 0 && !pointOk(v)) verdict = Reject.BAD_VALUE;
      }
      return verdict;
    }
    default:
      // U32, BOOL: every encodable value is valid
      skipValue(c, t);
      return 0;
  }
}

/**
 * Validates one value of an unknown prop (any type, no range rules) and advances: only the rule that
 * strings must not start with a BOM applies (they would not survive the wire decoder).
 */
export function checkUnknownValue(c: Cursor, t: number): number {
  if (t === ValueType.STRING) {
    const n = c.str();
    return !c.err && startsWithBom(c.buf, c.pos - n, n) ? Reject.BAD_VALUE : 0;
  }
  if (t === ValueType.PARENT_INDEX) {
    c.varuint();
    const n = c.str();
    return !c.err && startsWithBom(c.buf, c.pos - n, n) ? Reject.BAD_VALUE : 0;
  }
  skipValue(c, t);
  return 0;
}

/**
 * Stateless validation of a block in bytes[start, end) for author `client` (document-core.md#rules).
 * `ownership` = require clientOf(id) === client (CREATE_BULK in local apply and on the server; RESTORE
 * defers foreign ids to the structural tombstone check, sequenced apply skips it).
 * Returns 0 or the first RejectReason in canonical order:
 *   1. framing (truncation, version, n = 0 or above MAX_NODES_PER_PAGE, forward parent refs, bad
 *      presence byte, unknown value type, column ids not ascending, invalid UTF-8, trailing bytes) -> BAD_BLOCK
 *   2. per node in order: BAD_KIND, FOREIGN_ID, BAD_KEY, BAD_PARENT (in-block parent cannot contain)
 *   3. columns: BAD_VALUE (prop id 0, PARENT_INDEX column, known prop with the wrong type, bad value)
 *   4. NOT_ALLOWED (a known prop present on a node of a kind it does not apply to)
 * On success `blk` holds the decoded header (ids, kinds, parents, key ranges).
 * `snapshot` = the block is a snapshot body (our own canonical output): node 0 is the page root (no
 * kind/key checks for it), every other node must have an in-block parent, and only framing, types,
 * kinds, keys, parents and applicability are checked (no per-value ranges or text UTF-8).
 */
export function validateBlock(bytes: Uint8Array, start: number, end: number, client: number, ownership: boolean, snapshot = false): number {
  const c = cur.reset(bytes, start, end);
  if (c.u8() !== BLOCK_VERSION || c.err) return Reject.BAD_BLOCK;
  const n = c.varuint();
  const rootParent = c.varuint();
  // each node needs >= 4 header bytes (id, kind, parent, key length)
  if (c.err || n === 0 || n > MAX_NODES_PER_PAGE || n > (end - c.pos) / 4) return Reject.BAD_BLOCK;
  ensureScratch(n);
  const ids = blk.ids;
  const kinds = blk.kinds;
  const pref = blk.parentRef;
  const pid = blk.parentId;
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const v = c.varuint();
    prev = i === 0 ? v : idFromZigzag(prev, v);
    ids[i] = prev;
  }
  if (c.err || n > end - c.pos) return Reject.BAD_BLOCK;
  for (let i = 0; i < n; i++) kinds[i] = bytes[c.pos + i];
  c.pos += n;
  for (let i = 0; i < n; i++) {
    const r = c.varuint();
    if (r > i) return Reject.BAD_BLOCK;
    pref[i] = r;
    pid[i] = r === 0 ? rootParent : ids[r - 1];
  }
  for (let i = 0; i < n; i++) {
    const len = c.str();
    blk.keyStart[i] = c.pos - len;
    blk.keyLen[i] = len;
  }
  if (c.err) return Reject.BAD_BLOCK;
  const colStart = c.pos;
  // framing pass over the columns (+ arena sizes; snapshots also check types/applicability here)
  const nCols = c.varuint();
  let lastProp = 0;
  let textBytes = 0;
  let pointFloats = 0;
  let snapVerdict = 0;
  const bitmapBytes = (n + 7) >>> 3;
  for (let k = 0; k < nCols && !c.err; k++) {
    const p = c.varuint();
    const t = c.u8();
    const presence = c.u8();
    if (c.err || p <= lastProp || presence > 1) return Reject.BAD_BLOCK;
    lastProp = p;
    let bitmap = -1;
    if (presence === 1) {
      bitmap = c.pos;
      if (!c.skip(bitmapBytes)) return Reject.BAD_BLOCK;
      if ((n & 7) !== 0 && bytes[bitmap + bitmapBytes - 1] >>> (n & 7) !== 0) return Reject.BAD_BLOCK;
    }
    const isText = p === Prop.TEXT && t === ValueType.STRING;
    const isPoints = p === Prop.POINTS && t === ValueType.F32_ARRAY;
    const known = isValidPropId(p) && PROP_TYPE[p] !== 0;
    if (snapshot && snapVerdict === 0 && (!isValidPropId(p) || p === Prop.PARENT_INDEX || (known && PROP_TYPE[p] !== t))) snapVerdict = Reject.BAD_VALUE;
    const checkKinds = snapshot && known;
    for (let i = 0; i < n; i++) {
      if (bitmap >= 0 && (bytes[bitmap + (i >>> 3)] & (1 << (i & 7))) === 0) continue;
      if (isText) {
        const len = c.varuint();
        if (c.err || len > end - c.pos) return Reject.BAD_BLOCK;
        // op blocks validate UTF-8 here; snapshots (our own output) skip it, text reads are lenient
        if (!snapshot && !isValidUtf8(bytes, c.pos, c.pos + len)) return Reject.BAD_BLOCK;
        c.pos += len;
        textBytes += len;
      } else if (isPoints) {
        const m = c.varuint();
        if (c.err || m > (end - c.pos) / 4) return Reject.BAD_BLOCK;
        c.pos += m * 4;
        pointFloats += m;
      } else if (!skipValue(c, t)) return Reject.BAD_BLOCK;
      if (checkKinds && snapVerdict === 0 && !propAllowed(p, kinds[i])) snapVerdict = Reject.NOT_ALLOWED;
    }
  }
  if (c.err || c.pos !== end) return Reject.BAD_BLOCK;
  blk.n = n;
  blk.rootParent = rootParent;
  blk.colStart = colStart;
  blk.end = end;
  blk.textBytes = textBytes;
  blk.pointFloats = pointFloats;

  // 2. per-node checks
  for (let i = snapshot ? 1 : 0; i < n; i++) {
    const k = kinds[i];
    if (snapshot && pref[i] === 0) return Reject.BAD_BLOCK;
    if (!isCreatable(k)) return Reject.BAD_KIND;
    if (ownership && clientOf(ids[i]) !== client) return Reject.FOREIGN_ID;
    if (!isValidKeyBytes(bytes, blk.keyStart[i], blk.keyLen[i])) return Reject.BAD_KEY;
    const r = pref[i];
    if (r !== 0 && !isContainer(kinds[r - 1])) return Reject.BAD_PARENT;
  }
  // snapshots stop here: value ranges were checked when the ops were accepted
  if (snapshot) return snapVerdict;

  // 3. values, 4. applicability
  let notAllowed = false;
  c.reset(bytes, colStart, end);
  const nc = c.varuint();
  for (let k = 0; k < nc; k++) {
    const p = c.varuint();
    const t = c.u8();
    const presence = c.u8();
    let bitmap = -1;
    if (presence === 1) {
      bitmap = c.pos;
      c.pos += bitmapBytes;
    }
    const known = isValidPropId(p) && PROP_TYPE[p] !== 0;
    if (!isValidPropId(p) || p === Prop.PARENT_INDEX || (known && PROP_TYPE[p] !== t)) return Reject.BAD_VALUE;
    for (let i = 0; i < n; i++) {
      if (bitmap >= 0 && (bytes[bitmap + (i >>> 3)] & (1 << (i & 7))) === 0) continue;
      if (known) {
        if (checkKnownValue(c, p, t) !== 0) return Reject.BAD_VALUE;
        if (!notAllowed && !propAllowed(p, kinds[i])) notAllowed = true;
      } else if (checkUnknownValue(c, t) !== 0) return Reject.BAD_VALUE;
    }
  }
  return notAllowed ? Reject.NOT_ALLOWED : 0;
}

/** Ids of the block's top-level nodes (parent ref 0), for inverse ops. Throws on a bad block. */
export function blockRoots(block: Uint8Array): NodeId[] {
  const c = new Cursor().reset(block, 0, block.length);
  if (c.u8() !== BLOCK_VERSION) throw new Error('bad block version');
  const n = c.varuint();
  c.varuint();
  if (c.err || n > block.length) throw new Error('bad block');
  const ids = new Array<number>(n);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const v = c.varuint();
    ids[i] = prev = i === 0 ? v : idFromZigzag(prev, v);
  }
  c.skip(n);
  const roots: NodeId[] = [];
  for (let i = 0; i < n; i++) if (c.varuint() === 0) roots.push(ids[i]);
  if (c.err) throw new Error('bad block');
  return roots;
}

/** Reads one value of type t (validated or trusted input). */
export function readBlockValue(c: Cursor, t: number): Value {
  switch (t) {
    case ValueType.F32:
      return c.f32();
    case ValueType.F64:
      return c.f64();
    case ValueType.U32:
      return c.u32();
    case ValueType.BOOL:
      return c.u8() !== 0;
    case ValueType.I32:
      return c.varint();
    case ValueType.STRING: {
      const n = c.str();
      return decodeUtf8(c.buf, c.pos - n, c.pos);
    }
    case ValueType.BYTES: {
      const n = c.varuint();
      const s = c.pos;
      c.skip(n);
      return c.buf.slice(s, s + n);
    }
    case ValueType.NODE_REF:
      return c.varuint();
    case ValueType.PARENT_INDEX: {
      const parent = c.varuint();
      const n = c.str();
      return { parent, key: decodeUtf8(c.buf, c.pos - n, c.pos) };
    }
    case ValueType.F32_ARRAY: {
      const n = c.varuint();
      const a = new Float32Array(n);
      for (let i = 0; i < n; i++) a[i] = c.f32();
      return a;
    }
    default:
      skipValue(c, t);
      return 0;
  }
}

// ---------------------------------------------------------------- generic builder

/** One node for BlockBuilder; `parent` is a NodeId (the block parent or an earlier node of the block). */
export interface BlockNode {
  id: NodeId;
  kind: number;
  parent: NodeId;
  key: string;
  props: readonly PropValue[];
}

/** Writes one value of type `t` (column encoding equals the wire encoding). */
export function writeBlockValue(w: Writer, t: number, v: Value): void {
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
    default:
      throw new Error(`unknown value type ${t}`);
  }
}

/**
 * Builds a block from nodes in pre-order (parents before children). Allocation-heavy; for API/MCP
 * helpers, tests and inverse ops of small edits. Bulk paths (snapshots, generators) write columns
 * directly. Throws if a node's parent is neither `rootParent` nor an earlier node.
 */
export function encodeBlock(rootParent: NodeId, nodes: readonly BlockNode[]): Uint8Array {
  const n = nodes.length;
  const w = new Writer(64 + n * 24);
  w.u8(BLOCK_VERSION);
  w.varuint(n);
  w.varuint(rootParent);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const id = nodes[i].id;
    w.varuint(i === 0 ? id : idDeltaZigzag(prev, id));
    prev = id;
  }
  for (let i = 0; i < n; i++) w.u8(nodes[i].kind);
  // parent refs resolve to the latest earlier node with that id, else the block parent
  const index = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const p = nodes[i].parent;
    const ref = index.get(p) ?? (p === rootParent ? 0 : -1);
    if (ref < 0) throw new Error(`block parent ${p} of node ${nodes[i].id} is not earlier in the block`);
    w.varuint(ref);
    index.set(nodes[i].id, i + 1);
  }
  for (let i = 0; i < n; i++) w.str(nodes[i].key);
  // columns by prop id; last write of a prop on a node wins
  const cols = new Map<number, { t: number; vals: (Value | undefined)[] }>();
  for (let i = 0; i < n; i++) {
    for (const pv of nodes[i].props) {
      const t = pv.t ?? PROP_TYPE[pv.p];
      if (!t) throw new Error(`unknown prop ${pv.p} without explicit type`);
      let col = cols.get(pv.p);
      if (!col) cols.set(pv.p, (col = { t, vals: new Array(n) }));
      col.vals[i] = pv.v;
    }
  }
  const ids = [...cols.keys()].sort((a, b) => a - b);
  w.varuint(ids.length);
  for (const p of ids) {
    const col = cols.get(p)!;
    w.varuint(p);
    w.u8(col.t);
    let all = true;
    for (let i = 0; i < n; i++) if (col.vals[i] === undefined) all = false;
    w.u8(all ? 0 : 1);
    if (!all) {
      const bm = new Uint8Array((n + 7) >>> 3);
      for (let i = 0; i < n; i++) if (col.vals[i] !== undefined) bm[i >>> 3] |= 1 << (i & 7);
      w.raw(bm);
    }
    for (let i = 0; i < n; i++) if (col.vals[i] !== undefined) writeBlockValue(w, col.t, col.vals[i]!);
  }
  return w.finish();
}

/**
 * Decodes a block into node objects (pre-order). Allocation-heavy: for JSON conversion, the MCP and
 * tests. Throws Error when the block does not frame (validate first for rule checks).
 */
export function decodeBlock(block: Uint8Array): { rootParent: NodeId; nodes: BlockNode[] } {
  const c = new Cursor().reset(block, 0, block.length);
  if (c.u8() !== BLOCK_VERSION) throw new Error('bad block version');
  const n = c.varuint();
  const rootParent = c.varuint();
  if (c.err || n > block.length) throw new Error('bad block header');
  const nodes: BlockNode[] = new Array(n);
  let prev = 0;
  const ids = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const v = c.varuint();
    ids[i] = prev = i === 0 ? v : idFromZigzag(prev, v);
  }
  const kinds = new Array<number>(n);
  for (let i = 0; i < n; i++) kinds[i] = c.u8();
  const parents = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const r = c.varuint();
    if (r > i) throw new Error('forward parent ref');
    parents[i] = r === 0 ? rootParent : ids[r - 1];
  }
  for (let i = 0; i < n; i++) {
    const len = c.str();
    nodes[i] = { id: ids[i], kind: kinds[i], parent: parents[i], key: decodeUtf8(block, c.pos - len, c.pos), props: [] };
  }
  const nCols = c.varuint();
  const bitmapBytes = (n + 7) >>> 3;
  for (let k = 0; k < nCols && !c.err; k++) {
    const p = c.varuint();
    const t = c.u8();
    const presence = c.u8();
    let bitmap = -1;
    if (presence === 1) {
      bitmap = c.pos;
      c.skip(bitmapBytes);
    }
    for (let i = 0; i < n; i++) {
      if (bitmap >= 0 && !presenceAt(block, bitmap, i)) continue;
      const v = readBlockValue(c, t);
      (nodes[i].props as PropValue[]).push(PROP_TYPE[p] ? { p, v } : { p, t: t as PropValue['t'], v });
    }
  }
  if (c.err || c.pos !== block.length) throw new Error('bad block');
  return { rootParent, nodes };
}
