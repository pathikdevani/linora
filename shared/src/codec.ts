// Binary wire codec: the executable spec of every binary WS frame (docs/decisions/0007-wire-format-binary.md).
//
// Conventions: little-endian; `varuint` = unsigned LEB128 up to 2^53-1; `varint` = zigzag LEB128
// (32-bit); `str` = varuint byte length + UTF-8; `bytes` = varuint length + raw bytes.
//
//   frame       = tag:u8 body
//   OPS         = room:varuint clientSeq:varuint n:varuint op*n
//   ACK         = room:varuint clientSeq:varuint seq:varuint nRej:varuint (index:varuint reason:u8)*nRej
//   BROADCAST   = room:varuint seq:varuint client:varuint n:varuint op*n
//   PRESENCE    = room:varuint presence
//   PRESENCE_BATCH = room:varuint others:varuint n:varuint (client:varuint presence)*n
//   PING / PONG = t:f64
//
//   op          = CREATE      1 id:varuint kind:u8 parent:varuint key:str nProps:varuint prop*
//               | SET         2 id:varuint nProps:varuint prop*
//               | DELETE      3 n:varuint firstId:varuint delta:varuint*(n-1)   (ids sorted, unique)
//               | CREATE_BULK 4 block:bytes                                   (packages/doc codec)
//               | RESTORE     5 block:bytes                    (packages/doc codec; undo of DELETE)
//               | TRANSFORM   6 idlist dx:f64 dy:f64              (parent-space translate; ADR 0103)
//               | SET_GEOMETRY 7 idlist cols:u8 (f32*n)*popcount(cols)   (bits 1 x, 2 y, 4 w, 8 h, 16 rotation,
//                                                                 columns in bit order; other bits = framing error)
//   idlist      = n:varuint firstId:varuint delta:varuint*(n-1)   (strictly increasing: delta >= 1)
//   prop        = propId:varuint type:u8 value
//   value       = F32 f32 | F64 f64 | U32 u32 | BOOL u8 | I32 varint | STRING str | BYTES bytes
//               | NODE_REF varuint | PARENT_INDEX parent:varuint key:str | F32_ARRAY n:varuint f32*n
//
//   presence    = flags:u8 [cursor x:f32 y:f32] [selection] [viewport x,y,w,h:f32] [drag 6*f32] [tool:u8] [follow:varuint]
//     flags: 1 cursor, 2 cursor hidden, 4 selection, 8 viewport, 16 drag, 32 drag ended, 64 tool, 128 follow
//     follow = clientId whose viewport this client follows, 0 = stop following (ADR 0203; never relayed)
//     selection = 0 n:varuint firstId:varuint delta*(n-1) | 1 count:varuint x,y,w,h:f32
//
// The value type travels with every prop so peers skip and preserve prop ids they do not know.
//
// This module is the allocation-heavy reference codec for clients, tests and tools. The realtime
// gateway validates the same layout zero-copy over the received ArrayBuffer (packages/doc
// `scanBatch`, docs/architecture/realtime.md) and never builds Op objects on the hot path.

import { MsgTag, type BinaryMsg } from './messages.ts';
import { GEOMETRY_COLS_ALL, OpKind, type Op, type PropValue, type Rejection, type RejectReason, type SetGeometryOp, type Value } from './ops.ts';
import { ValueType, propInfo, type PropId } from './props.ts';
import type { NodeKind } from './node-kinds.ts';
import type { PresenceUpdate, SelectionPresence } from './presence.ts';
import type { NodeId } from './ids.ts';

export class CodecError extends Error {}

interface Utf8Encoder {
  encode(s: string): Uint8Array;
}
interface Utf8Decoder {
  decode(b: Uint8Array): string;
}
const G = globalThis as unknown as {
  TextEncoder: new () => Utf8Encoder;
  TextDecoder: new (label?: string, opts?: { fatal?: boolean }) => Utf8Decoder;
};
const utf8Enc = new G.TextEncoder();
const utf8Dec = new G.TextDecoder('utf-8', { fatal: true });

const TWO_POW_32 = 2 ** 32;

export class ByteWriter {
  buf: Uint8Array;
  private view: DataView;
  len = 0;

  constructor(initial = 256) {
    this.buf = new Uint8Array(initial);
    this.view = new DataView(this.buf.buffer);
  }

  private ensure(n: number) {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.len + n) cap *= 2;
    const b = new Uint8Array(cap);
    b.set(this.buf.subarray(0, this.len));
    this.buf = b;
    this.view = new DataView(b.buffer);
  }

  u8(v: number) {
    this.ensure(1);
    this.buf[this.len++] = v;
  }

  varuint(v: number) {
    if (!(v >= 0 && Number.isSafeInteger(v))) throw new CodecError(`varuint out of range: ${v}`);
    this.ensure(8);
    if (v < 0x80000000) {
      while (v > 0x7f) {
        this.buf[this.len++] = (v & 0x7f) | 0x80;
        v >>>= 7;
      }
    } else {
      while (v > 0x7f) {
        this.buf[this.len++] = (v % 128) | 0x80;
        v = Math.floor(v / 128);
      }
    }
    this.buf[this.len++] = v;
  }

  varint(v: number) {
    if (!(Number.isInteger(v) && v >= -0x80000000 && v <= 0x7fffffff)) throw new CodecError(`varint out of range: ${v}`);
    this.varuint(((v << 1) ^ (v >> 31)) >>> 0);
  }

  u32(v: number) {
    this.ensure(4);
    this.view.setUint32(this.len, v >>> 0, true);
    this.len += 4;
  }

  f32(v: number) {
    this.ensure(4);
    this.view.setFloat32(this.len, v, true);
    this.len += 4;
  }

  f64(v: number) {
    this.ensure(8);
    this.view.setFloat64(this.len, v, true);
    this.len += 8;
  }

  raw(b: Uint8Array) {
    this.ensure(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  }

  bytes(b: Uint8Array) {
    this.varuint(b.length);
    this.raw(b);
  }

  str(s: string) {
    this.bytes(utf8Enc.encode(s));
  }

  f32array(a: Float32Array) {
    this.varuint(a.length);
    this.f32s(a);
  }

  /** The floats of `a`, without a length prefix. */
  f32s(a: Float32Array) {
    this.ensure(a.length * 4);
    for (let i = 0; i < a.length; i++) {
      this.view.setFloat32(this.len, a[i], true);
      this.len += 4;
    }
  }

  /** Copy of the written bytes. */
  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

export class ByteReader {
  pos = 0;
  readonly buf: Uint8Array;
  private view: DataView;

  constructor(buf: Uint8Array) {
    this.buf = buf;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  get remaining(): number {
    return this.buf.length - this.pos;
  }

  private need(n: number) {
    if (this.pos + n > this.buf.length) throw new CodecError('unexpected end of message');
  }

  u8(): number {
    this.need(1);
    return this.buf[this.pos++];
  }

  varuint(): number {
    let result = 0;
    let mul = 1;
    for (let i = 0; i < 8; i++) {
      const b = this.u8();
      result += (b & 0x7f) * mul;
      if (!(b & 0x80)) {
        if (!Number.isSafeInteger(result)) throw new CodecError('varuint exceeds 2^53');
        return result;
      }
      mul *= 128;
    }
    throw new CodecError('varuint too long');
  }

  varint(): number {
    const z = this.varuint();
    if (z >= TWO_POW_32) throw new CodecError('varint exceeds 32 bits');
    return (z >>> 1) ^ -(z & 1);
  }

  u32(): number {
    this.need(4);
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  f32(): number {
    this.need(4);
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  f64(): number {
    this.need(8);
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  bytes(): Uint8Array {
    const n = this.varuint();
    this.need(n);
    const b = this.buf.slice(this.pos, this.pos + n);
    this.pos += n;
    return b;
  }

  str(): string {
    const n = this.varuint();
    this.need(n);
    let s: string;
    try {
      s = utf8Dec.decode(this.buf.subarray(this.pos, this.pos + n));
    } catch {
      throw new CodecError('invalid UTF-8');
    }
    this.pos += n;
    return s;
  }

  f32array(): Float32Array {
    return this.f32s(this.varuint());
  }

  /** `n` floats without a length prefix. */
  f32s(n: number): Float32Array {
    this.need(n * 4);
    const a = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      a[i] = this.view.getFloat32(this.pos, true);
      this.pos += 4;
    }
    return a;
  }
}

// ---------------------------------------------------------------- values

function typeOf(pv: PropValue): ValueType {
  const t = pv.t ?? propInfo(pv.p)?.type;
  if (t === undefined) throw new CodecError(`unknown prop ${pv.p} without explicit type`);
  return t;
}

export function writeValue(w: ByteWriter, t: ValueType, v: Value) {
  switch (t) {
    case ValueType.F32:
    case ValueType.F64:
      if (typeof v !== 'number') throw new CodecError('expected number');
      if (t === ValueType.F32) w.f32(v);
      else w.f64(v);
      return;
    case ValueType.U32:
      if (typeof v !== 'number') throw new CodecError('expected number');
      w.u32(v);
      return;
    case ValueType.BOOL:
      if (typeof v !== 'boolean') throw new CodecError('expected boolean');
      w.u8(v ? 1 : 0);
      return;
    case ValueType.I32:
      if (typeof v !== 'number') throw new CodecError('expected number');
      w.varint(v);
      return;
    case ValueType.STRING:
      if (typeof v !== 'string') throw new CodecError('expected string');
      w.str(v);
      return;
    case ValueType.BYTES:
      if (!(v instanceof Uint8Array)) throw new CodecError('expected Uint8Array');
      w.bytes(v);
      return;
    case ValueType.NODE_REF:
      if (typeof v !== 'number') throw new CodecError('expected node id');
      w.varuint(v);
      return;
    case ValueType.PARENT_INDEX:
      if (typeof v !== 'object' || v === null || v instanceof Uint8Array || v instanceof Float32Array) {
        throw new CodecError('expected {parent, key}');
      }
      w.varuint(v.parent);
      w.str(v.key);
      return;
    case ValueType.F32_ARRAY:
      if (!(v instanceof Float32Array)) throw new CodecError('expected Float32Array');
      w.f32array(v);
      return;
    default:
      throw new CodecError(`unknown value type ${t as number}`);
  }
}

export function readValue(r: ByteReader, t: number): Value {
  switch (t) {
    case ValueType.F32:
      return r.f32();
    case ValueType.F64:
      return r.f64();
    case ValueType.U32:
      return r.u32();
    case ValueType.BOOL:
      return r.u8() !== 0;
    case ValueType.I32:
      return r.varint();
    case ValueType.STRING:
      return r.str();
    case ValueType.BYTES:
      return r.bytes();
    case ValueType.NODE_REF:
      return r.varuint();
    case ValueType.PARENT_INDEX: {
      const parent = r.varuint();
      return { parent, key: r.str() };
    }
    case ValueType.F32_ARRAY:
      return r.f32array();
    default:
      throw new CodecError(`unknown value type ${t}`);
  }
}

function writeProps(w: ByteWriter, props: readonly PropValue[]) {
  w.varuint(props.length);
  for (const pv of props) {
    const t = typeOf(pv);
    w.varuint(pv.p);
    w.u8(t);
    writeValue(w, t, pv.v);
  }
}

function readProps(r: ByteReader): PropValue[] {
  const n = r.varuint();
  if (n > r.remaining) throw new CodecError('prop count exceeds message');
  const out: PropValue[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const p: PropId = r.varuint();
    const t = r.u8() as ValueType;
    const v = readValue(r, t);
    // keep the explicit type only for props this build does not know (pass-through)
    out[i] = propInfo(p) ? { p, v } : { p, v, t };
  }
  return out;
}

function writeIdList(w: ByteWriter, ids: readonly NodeId[]) {
  const sorted = Array.from(new Set(ids)).sort((a, b) => a - b);
  w.varuint(sorted.length);
  let prev = 0;
  for (let i = 0; i < sorted.length; i++) {
    w.varuint(i === 0 ? sorted[0] : sorted[i] - prev);
    prev = sorted[i];
  }
}

function readIdList(r: ByteReader): NodeId[] {
  const n = r.varuint();
  if (n > r.remaining) throw new CodecError('id count exceeds message');
  const ids: NodeId[] = new Array(n);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const d = r.varuint();
    prev = i === 0 ? d : prev + d;
    if (i > 0 && d === 0) throw new CodecError('id list not strictly increasing');
    ids[i] = prev;
  }
  return ids;
}

/** TRANSFORM / SET_GEOMETRY id list: the ids must already be strictly ascending (columns are aligned to them). */
function writeIdArray(w: ByteWriter, ids: Float64Array) {
  w.varuint(ids.length);
  let prev = 0;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (i > 0 && !(id > prev)) throw new CodecError('id list not strictly increasing');
    w.varuint(i === 0 ? id : id - prev);
    prev = id;
  }
}

function readIdArray(r: ByteReader): Float64Array {
  const n = r.varuint();
  if (n > r.remaining) throw new CodecError('id count exceeds message');
  const ids = new Float64Array(n);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const d = r.varuint();
    if (i > 0 && d === 0) throw new CodecError('id list not strictly increasing');
    prev = i === 0 ? d : prev + d;
    ids[i] = prev;
  }
  return ids;
}

/** SetGeometryOp fields in GeometryCol bit order. */
export const GEOMETRY_FIELDS = ['x', 'y', 'w', 'h', 'rotation'] as const;

// ---------------------------------------------------------------- ops

export function writeOp(w: ByteWriter, op: Op) {
  w.u8(op.k);
  switch (op.k) {
    case OpKind.CREATE:
      w.varuint(op.id);
      w.u8(op.kind);
      w.varuint(op.parent);
      w.str(op.key);
      writeProps(w, op.props);
      return;
    case OpKind.SET:
      w.varuint(op.id);
      writeProps(w, op.props);
      return;
    case OpKind.DELETE:
      writeIdList(w, op.ids);
      return;
    case OpKind.CREATE_BULK:
    case OpKind.RESTORE:
      w.bytes(op.block);
      return;
    case OpKind.TRANSFORM:
      writeIdArray(w, op.ids);
      w.f64(op.dx);
      w.f64(op.dy);
      return;
    case OpKind.SET_GEOMETRY: {
      writeIdArray(w, op.ids);
      let cols = 0;
      for (let b = 0; b < GEOMETRY_FIELDS.length; b++) {
        const a = op[GEOMETRY_FIELDS[b]];
        if (a === undefined) continue;
        if (a.length !== op.ids.length) throw new CodecError(`${GEOMETRY_FIELDS[b]} has ${a.length} values for ${op.ids.length} ids`);
        cols |= 1 << b;
      }
      w.u8(cols);
      for (let b = 0; b < GEOMETRY_FIELDS.length; b++) {
        const a = op[GEOMETRY_FIELDS[b]];
        if (a !== undefined) w.f32s(a);
      }
      return;
    }
  }
}

export function readOp(r: ByteReader): Op {
  const k = r.u8();
  switch (k) {
    case OpKind.CREATE: {
      const id = r.varuint();
      const kind = r.u8() as NodeKind;
      const parent = r.varuint();
      const key = r.str();
      return { k: OpKind.CREATE, id, kind, parent, key, props: readProps(r) };
    }
    case OpKind.SET: {
      const id = r.varuint();
      return { k: OpKind.SET, id, props: readProps(r) };
    }
    case OpKind.DELETE:
      return { k: OpKind.DELETE, ids: readIdList(r) };
    case OpKind.CREATE_BULK:
      return { k: OpKind.CREATE_BULK, block: r.bytes() };
    case OpKind.RESTORE:
      return { k: OpKind.RESTORE, block: r.bytes() };
    case OpKind.TRANSFORM: {
      const ids = readIdArray(r);
      const dx = r.f64();
      return { k: OpKind.TRANSFORM, ids, dx, dy: r.f64() };
    }
    case OpKind.SET_GEOMETRY: {
      const ids = readIdArray(r);
      const cols = r.u8();
      if (cols & ~GEOMETRY_COLS_ALL) throw new CodecError(`unknown geometry columns 0x${cols.toString(16)}`);
      const op: SetGeometryOp = { k: OpKind.SET_GEOMETRY, ids };
      for (let b = 0; b < GEOMETRY_FIELDS.length; b++) if (cols & (1 << b)) op[GEOMETRY_FIELDS[b]] = r.f32s(ids.length);
      return op;
    }
    default:
      throw new CodecError(`unknown op kind ${k}`);
  }
}

export function writeOps(w: ByteWriter, ops: readonly Op[]) {
  w.varuint(ops.length);
  for (const op of ops) writeOp(w, op);
}

export function readOps(r: ByteReader): Op[] {
  const n = r.varuint();
  if (n > r.remaining) throw new CodecError('op count exceeds message');
  const ops: Op[] = new Array(n);
  for (let i = 0; i < n; i++) ops[i] = readOp(r);
  return ops;
}

// ---------------------------------------------------------------- presence

const PF_CURSOR = 1;
const PF_CURSOR_HIDDEN = 2;
const PF_SELECTION = 4;
const PF_VIEWPORT = 8;
const PF_DRAG = 16;
const PF_DRAG_END = 32;
const PF_TOOL = 64;
const PF_FOLLOW = 128;

export function writePresence(w: ByteWriter, p: PresenceUpdate) {
  let flags = 0;
  if (p.cursor) flags |= PF_CURSOR;
  else if (p.cursor === null) flags |= PF_CURSOR_HIDDEN;
  if (p.selection) flags |= PF_SELECTION;
  if (p.viewport) flags |= PF_VIEWPORT;
  if (p.drag) flags |= PF_DRAG;
  else if (p.drag === null) flags |= PF_DRAG_END;
  if (p.tool !== undefined) flags |= PF_TOOL;
  if (p.follow !== undefined) flags |= PF_FOLLOW;
  w.u8(flags);
  if (p.cursor) {
    w.f32(p.cursor.x);
    w.f32(p.cursor.y);
  }
  if (p.selection) {
    const s = p.selection;
    if (s.mode === 'ids') {
      w.u8(0);
      writeIdList(w, s.ids);
    } else {
      w.u8(1);
      w.varuint(s.count);
      w.f32(s.bounds.x);
      w.f32(s.bounds.y);
      w.f32(s.bounds.w);
      w.f32(s.bounds.h);
    }
  }
  if (p.viewport) {
    w.f32(p.viewport.x);
    w.f32(p.viewport.y);
    w.f32(p.viewport.w);
    w.f32(p.viewport.h);
  }
  if (p.drag) {
    const d = p.drag;
    w.f32(d.ax);
    w.f32(d.ay);
    w.f32(d.sx);
    w.f32(d.sy);
    w.f32(d.tx);
    w.f32(d.ty);
  }
  if (p.tool !== undefined) w.u8(p.tool);
  if (p.follow !== undefined) w.varuint(p.follow ?? 0);
}

export function readPresence(r: ByteReader): PresenceUpdate {
  const flags = r.u8();
  const p: PresenceUpdate = {};
  if (flags & PF_CURSOR) p.cursor = { x: r.f32(), y: r.f32() };
  else if (flags & PF_CURSOR_HIDDEN) p.cursor = null;
  if (flags & PF_SELECTION) {
    const mode = r.u8();
    let s: SelectionPresence;
    if (mode === 0) s = { mode: 'ids', ids: readIdList(r) };
    else if (mode === 1) {
      const count = r.varuint();
      s = { mode: 'bounds', count, bounds: { x: r.f32(), y: r.f32(), w: r.f32(), h: r.f32() } };
    } else throw new CodecError(`bad selection mode ${mode}`);
    p.selection = s;
  }
  if (flags & PF_VIEWPORT) p.viewport = { x: r.f32(), y: r.f32(), w: r.f32(), h: r.f32() };
  if (flags & PF_DRAG) p.drag = { ax: r.f32(), ay: r.f32(), sx: r.f32(), sy: r.f32(), tx: r.f32(), ty: r.f32() };
  else if (flags & PF_DRAG_END) p.drag = null;
  if (flags & PF_TOOL) p.tool = r.u8();
  if (flags & PF_FOLLOW) {
    const f = r.varuint();
    p.follow = f === 0 ? null : f;
  }
  return p;
}

// ---------------------------------------------------------------- messages

export function encodeMsg(m: BinaryMsg, w = new ByteWriter()): Uint8Array {
  w.u8(m.tag);
  switch (m.tag) {
    case MsgTag.OPS:
      w.varuint(m.room);
      w.varuint(m.clientSeq);
      writeOps(w, m.ops);
      break;
    case MsgTag.PRESENCE:
      w.varuint(m.room);
      writePresence(w, m.presence);
      break;
    case MsgTag.PING:
    case MsgTag.PONG:
      w.f64(m.t);
      break;
    case MsgTag.ACK:
      w.varuint(m.room);
      w.varuint(m.clientSeq);
      w.varuint(m.seq);
      w.varuint(m.rejected.length);
      for (const rj of m.rejected) {
        w.varuint(rj.index);
        w.u8(rj.reason);
      }
      break;
    case MsgTag.BROADCAST:
      w.varuint(m.room);
      w.varuint(m.seq);
      w.varuint(m.client);
      writeOps(w, m.ops);
      break;
    case MsgTag.PRESENCE_BATCH:
      w.varuint(m.room);
      w.varuint(m.others);
      w.varuint(m.entries.length);
      for (const e of m.entries) {
        w.varuint(e.client);
        writePresence(w, e.presence);
      }
      break;
  }
  return w.finish();
}

export function decodeMsg(buf: Uint8Array): BinaryMsg {
  const r = new ByteReader(buf);
  const tag = r.u8();
  let m: BinaryMsg;
  switch (tag) {
    case MsgTag.OPS: {
      const room = r.varuint();
      const clientSeq = r.varuint();
      m = { tag, room, clientSeq, ops: readOps(r) };
      break;
    }
    case MsgTag.PRESENCE: {
      const room = r.varuint();
      m = { tag, room, presence: readPresence(r) };
      break;
    }
    case MsgTag.PING:
    case MsgTag.PONG:
      m = { tag, t: r.f64() };
      break;
    case MsgTag.ACK: {
      const room = r.varuint();
      const clientSeq = r.varuint();
      const seq = r.varuint();
      const n = r.varuint();
      if (n > r.remaining) throw new CodecError('rejection count exceeds message');
      const rejected: Rejection[] = new Array(n);
      for (let i = 0; i < n; i++) {
        const index = r.varuint();
        rejected[i] = { index, reason: r.u8() as RejectReason };
      }
      m = { tag, room, clientSeq, seq, rejected };
      break;
    }
    case MsgTag.BROADCAST: {
      const room = r.varuint();
      const seq = r.varuint();
      const client = r.varuint();
      m = { tag, room, seq, client, ops: readOps(r) };
      break;
    }
    case MsgTag.PRESENCE_BATCH: {
      const room = r.varuint();
      const others = r.varuint();
      const n = r.varuint();
      if (n > r.remaining) throw new CodecError('presence count exceeds message');
      const entries: { client: number; presence: PresenceUpdate }[] = new Array(n);
      for (let i = 0; i < n; i++) {
        const client = r.varuint();
        entries[i] = { client, presence: readPresence(r) };
      }
      m = { tag, room, others, entries };
      break;
    }
    default:
      throw new CodecError(`unknown message tag 0x${tag.toString(16)}`);
  }
  if (r.remaining !== 0) throw new CodecError(`${r.remaining} trailing bytes`);
  return m;
}
