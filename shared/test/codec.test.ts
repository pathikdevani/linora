// Run: node --test shared/test/   (Node 26 strips types natively)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ByteReader,
  ByteWriter,
  CodecError,
  MsgTag,
  NodeKind,
  OpKind,
  Prop,
  ROOT_ID,
  ValueType,
  decodeMsg,
  encodeMsg,
  formatNodeId,
  hexToColor,
  colorToHex,
  makeNodeId,
  parseNodeId,
  type BinaryMsg,
  type Op,
} from '../src/index.ts';

test('varuint round-trips across the 53-bit range', () => {
  const values = [0, 1, 127, 128, 300, 0x7fffffff, 0x80000000, 2 ** 40 + 7, Number.MAX_SAFE_INTEGER];
  const w = new ByteWriter(4);
  for (const v of values) w.varuint(v);
  const r = new ByteReader(w.finish());
  for (const v of values) assert.equal(r.varuint(), v);
  assert.equal(r.remaining, 0);
});

test('varint zigzag round-trips', () => {
  const values = [0, -1, 1, -64, 63, -0x80000000, 0x7fffffff];
  const w = new ByteWriter();
  for (const v of values) w.varint(v);
  const r = new ByteReader(w.finish());
  for (const v of values) assert.equal(r.varint(), v);
});

test('node ids format and parse', () => {
  const id = makeNodeId(12, 345);
  assert.equal(formatNodeId(id), '12:345');
  assert.equal(parseNodeId('12:345'), id);
  assert.equal(parseNodeId('nope'), null);
  assert.equal(formatNodeId(ROOT_ID), '0:0');
});

test('colors parse and format', () => {
  assert.equal(colorToHex(hexToColor('#0D99FF')!), '#0D99FF');
  assert.equal(colorToHex(hexToColor('#0d99ff80')!), '#0D99FF80');
  assert.equal(hexToColor('none'), 0);
  assert.equal(hexToColor('#12'), null);
});

test('every op kind and value type survives an OPS message', () => {
  const a = makeNodeId(3, 1);
  const b = makeNodeId(3, 2);
  const ops: Op[] = [
    {
      k: OpKind.CREATE,
      id: a,
      kind: NodeKind.FRAME,
      parent: ROOT_ID,
      key: 'a0',
      props: [
        { p: Prop.NAME, v: 'Home ✓' },
        { p: Prop.X, v: 10.5 },
        { p: Prop.W, v: 1440 },
        { p: Prop.FILL, v: 0xffeeddcc },
        { p: Prop.CLIP_CONTENT, v: true },
      ],
    },
    { k: OpKind.CREATE, id: b, kind: NodeKind.PATH, parent: a, key: 'a0', props: [{ p: Prop.POINTS, v: new Float32Array([0, 0, 5.5, 7.25]) }] },
    { k: OpKind.SET, id: b, props: [{ p: Prop.PARENT_INDEX, v: { parent: ROOT_ID, key: 'a1' } }, { p: Prop.FONT_WEIGHT, v: -700 }] },
    // unknown (future layout) prop passes through with its explicit type
    { k: OpKind.SET, id: a, props: [{ p: 70, t: ValueType.F64, v: 0.1 }, { p: 200, t: ValueType.BYTES, v: new Uint8Array([1, 2, 3]) }] },
    { k: OpKind.DELETE, ids: [b, a, b] },
    { k: OpKind.CREATE_BULK, block: new Uint8Array([9, 8, 7]) },
  ];
  const msg: BinaryMsg = { tag: MsgTag.OPS, room: 2, clientSeq: 41, ops };
  const out = decodeMsg(encodeMsg(msg));
  assert.equal(out.tag, MsgTag.OPS);
  if (out.tag !== MsgTag.OPS) return;
  assert.equal(out.clientSeq, 41);
  assert.equal(out.room, 2);
  assert.deepEqual(out.ops[0], ops[0]);
  assert.deepEqual(out.ops[1], ops[1]);
  assert.deepEqual(out.ops[2], ops[2]);
  assert.deepEqual(out.ops[3], ops[3]);
  assert.deepEqual(out.ops[4], { k: OpKind.DELETE, ids: [a, b] }); // sorted + deduped
  assert.deepEqual(out.ops[5], ops[5]);
});

test('RESTORE (undo of DELETE) round-trips its block bytes', () => {
  const ops: Op[] = [
    { k: OpKind.RESTORE, block: new Uint8Array([1, 1, 0, 4, 2, 97, 48, 0]) },
    { k: OpKind.DELETE, ids: [makeNodeId(4, 1)] },
  ];
  const out = decodeMsg(encodeMsg({ tag: MsgTag.OPS, room: 1, clientSeq: 2, ops }));
  assert.equal(out.tag, MsgTag.OPS);
  if (out.tag !== MsgTag.OPS) return;
  assert.deepEqual(out.ops, ops);
});

test('ack, broadcast, presence and ping round-trip', () => {
  const msgs: BinaryMsg[] = [
    { tag: MsgTag.ACK, room: 0, clientSeq: 7, seq: 123456789012, rejected: [{ index: 3, reason: 4 }] },
    { tag: MsgTag.ACK, room: 3, clientSeq: 8, seq: 0, rejected: [] },
    { tag: MsgTag.BROADCAST, room: 1, seq: 9, client: 5, ops: [{ k: OpKind.SET, id: 1, props: [{ p: Prop.VISIBLE, v: false }] }] },
    {
      tag: MsgTag.PRESENCE_BATCH,
      room: 1,
      others: 1200,
      entries: [
        { client: 5, presence: { cursor: { x: 1.5, y: -2 }, selection: { mode: 'ids', ids: [3, 9, 27] }, drag: null, tool: 2 } },
        { client: 6, presence: { drag: { ax: 0, ay: 0, sx: 1, sy: 1, tx: 4, ty: -8 } } },
      ],
    },
    { tag: MsgTag.PRESENCE, room: 0, presence: { cursor: null, selection: { mode: 'bounds', count: 5000, bounds: { x: 0, y: 0, w: 10, h: 20 } }, viewport: { x: 1, y: 2, w: 3, h: 4 } } },
    { tag: MsgTag.PING, t: 1234.5 },
  ];
  for (const m of msgs) assert.deepEqual(decodeMsg(encodeMsg(m)), m);
});

test('decoder rejects garbage instead of misreading it', () => {
  assert.throws(() => decodeMsg(new Uint8Array([0x77])), CodecError);
  assert.throws(() => decodeMsg(new Uint8Array([MsgTag.OPS, 0, 0, 5])), CodecError);
  const ok = encodeMsg({ tag: MsgTag.PING, t: 1 });
  const extra = new Uint8Array(ok.length + 1);
  extra.set(ok);
  assert.throws(() => decodeMsg(extra), CodecError);
});

test('TRANSFORM and SET_GEOMETRY round-trip (ADR 0103)', () => {
  const ids = new Float64Array([makeNodeId(4, 1), makeNodeId(4, 2), makeNodeId(4, 900), makeNodeId(9, 0)]);
  const ops: Op[] = [
    { k: OpKind.TRANSFORM, ids, dx: 12.375, dy: -0.1 },
    { k: OpKind.TRANSFORM, ids: new Float64Array(0), dx: 0, dy: 0 },
    { k: OpKind.SET_GEOMETRY, ids, x: new Float32Array([1, 2, 3, 4]), rotation: new Float32Array([0, 0.5, -1, 0]) },
    { k: OpKind.SET_GEOMETRY, ids: ids.subarray(0, 2), x: new Float32Array(2), y: new Float32Array([5, 6]), w: new Float32Array([7, 8]), h: new Float32Array([9, 10]), rotation: new Float32Array([1, 2]) },
    { k: OpKind.SET_GEOMETRY, ids: new Float64Array([5]) },
  ];
  const out = decodeMsg(encodeMsg({ tag: MsgTag.OPS, room: 1, clientSeq: 2, ops }));
  assert.equal(out.tag, MsgTag.OPS);
  if (out.tag !== MsgTag.OPS) return;
  assert.deepEqual(out.ops, ops.map((op) => (op.k === OpKind.SET_GEOMETRY ? { ...op, ids: Float64Array.from(op.ids) } : op)));
  // 1 B per consecutive id delta: 200K contiguous ids cost ~200 KB plus 16 B of deltas
  const big = new Float64Array(200_000);
  for (let i = 0; i < big.length; i++) big[i] = makeNodeId(4, i + 1);
  const bytes = encodeMsg({ tag: MsgTag.OPS, room: 1, clientSeq: 3, ops: [{ k: OpKind.TRANSFORM, ids: big, dx: 1, dy: 1 }] });
  assert.ok(bytes.length < 200_000 + 32, `${bytes.length}`);
});

test('TRANSFORM / SET_GEOMETRY encoder and decoder refuse what the wire cannot carry', () => {
  const enc = (op: Op) => encodeMsg({ tag: MsgTag.OPS, room: 0, clientSeq: 1, ops: [op] });
  assert.throws(() => enc({ k: OpKind.TRANSFORM, ids: new Float64Array([3, 2]), dx: 0, dy: 0 }), CodecError);
  assert.throws(() => enc({ k: OpKind.TRANSFORM, ids: new Float64Array([3, 3]), dx: 0, dy: 0 }), CodecError);
  assert.throws(() => enc({ k: OpKind.SET_GEOMETRY, ids: new Float64Array([1, 2]), x: new Float32Array(1) }), CodecError);
  // unknown column bits are a framing error (the payload size would be ambiguous)
  const ok = enc({ k: OpKind.SET_GEOMETRY, ids: new Float64Array([1]), x: new Float32Array(1) });
  const bad = ok.slice();
  bad[bad.length - 5] = 0x20;
  assert.throws(() => decodeMsg(bad), CodecError);
  // a zero delta (repeated id) is a framing error, as for DELETE
  const t = enc({ k: OpKind.TRANSFORM, ids: new Float64Array([1, 2]), dx: 0, dy: 0 });
  const dup = t.slice();
  dup[t.length - 17] = 0;
  assert.throws(() => decodeMsg(dup), CodecError);
});

test('presence follow: set, null (stop) and absent round-trip', () => {
  const msgs: BinaryMsg[] = [
    { tag: MsgTag.PRESENCE, room: 2, presence: { tool: 1, follow: 4242 } },
    { tag: MsgTag.PRESENCE, room: 2, presence: { cursor: { x: 1, y: 2 }, follow: null } },
    { tag: MsgTag.PRESENCE, room: 2, presence: { viewport: { x: 0, y: 0, w: 100, h: 50 } } },
    { tag: MsgTag.PRESENCE_BATCH, room: 2, others: 0, entries: [{ client: 3, presence: { follow: 2 ** 24 - 1, tool: 0 } }] },
  ];
  for (const m of msgs) assert.deepEqual(decodeMsg(encodeMsg(m)), m);
  const absent = decodeMsg(encodeMsg(msgs[2]));
  assert.ok(absent.tag === MsgTag.PRESENCE && !('follow' in absent.presence));
});
