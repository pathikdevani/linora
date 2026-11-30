// Unit tests: SAB ring (wrap, fragmentation, overflow, cross-thread order), presence merge/validation,
// scan-summary transport, auth helpers, journal COPY encoding.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { ByteReader, ByteWriter, MsgTag, NodeKind, OpKind, Prop, ROOT_ID, decodeMsg, encodeMsg, makeNodeId, readPresence, writeOps, writePresence, type Op, type PresenceUpdate } from '@linorahq/shared';
import { generateTokenKey, parseTokenKeys, signToken } from '@linorahq/server-common';
import { createRing, RingReader, RingWriter } from '../src/ring.ts';
import { PresenceTable, alignedInterval, nextBoundary } from '../src/presence.ts';
import { createBatchScan, readSummary, scanBatch, summaryLength, writeSummary } from '../src/validation.ts';
import { authenticate, ConnCaps, Denylist, tokenFromProtocols } from '../src/auth.ts';
import { encodeCopy } from '../src/owner/journal.ts';

test('ring: wrap-around, padding and in-order delivery in one thread', () => {
  const sab = createRing(4096);
  const w = new RingWriter(sab);
  const r = new RingReader(sab);
  const got: number[] = [];
  for (let round = 0; round < 200; round++) {
    for (let k = 0; k < 7; k++) {
      const len = (round * 7 + k) % 300;
      const off = w.reserve(1, round * 7 + k, len, len);
      for (let i = 0; i < len; i++) w.target[off + i] = (round + k + i) & 255;
      w.commit();
    }
    r.drain((type, a, b, buf, off, len) => {
      assert.equal(type, 1);
      assert.equal(len, b);
      for (let i = 0; i < len; i++) assert.equal(buf[off + i], (Math.floor(a / 7) + (a % 7) + i) & 255);
      got.push(a);
    });
  }
  assert.equal(got.length, 1400);
  assert.deepEqual(got, Array.from({ length: 1400 }, (_, i) => i));
});

test('ring: full ring queues locally (order kept), oversize messages are fragmented and reassembled', async () => {
  const sab = createRing(4096);
  const w = new RingWriter(sab);
  const r = new RingReader(sab);
  const sizes = [100, 3000, 20000, 5, 1500, 70000, 0, 12];
  for (let n = 0; n < sizes.length; n++) {
    const off = w.reserve(2, n, 0, sizes[n]);
    for (let i = 0; i < sizes[n]; i++) w.target[off + i] = (n * 31 + i) & 255;
    w.commit();
  }
  assert.ok(w.backlogBytes > 0, 'ring overflowed into the local queue');
  const got: number[] = [];
  const deadline = Date.now() + 5000;
  while (got.length < sizes.length && Date.now() < deadline) {
    r.drain((_t, a, _b, buf, off, len) => {
      assert.equal(len, sizes[a]);
      for (let i = 0; i < len; i++) if (buf[off + i] !== ((a * 31 + i) & 255)) assert.fail(`byte ${i} of message ${a}`);
      got.push(a);
    });
    await new Promise((res) => setTimeout(res, 1));
  }
  assert.deepEqual(got, sizes.map((_, i) => i));
  assert.equal(w.backlogBytes, 0);
});

test('ring: cross-thread producer, 200k messages incl. fragmented ones, consumer sleeping on waitAsync', async () => {
  const sab = createRing(64 * 1024);
  const count = 200_000;
  const r = new RingReader(sab);
  let next = 0;
  let bad = '';
  const done = new Promise<void>((resolve) => {
    void r.run((type, a, b, buf, off, len) => {
      if (type !== 7 || a !== next || len !== b) bad ||= `message ${a} (expected ${next}) len ${len}/${b}`;
      for (let i = 0; i < len; i += 97) if (buf[off + i] !== ((a + i) & 255)) bad ||= `payload of ${a}`;
      next++;
      if (next === count) resolve();
    });
  });
  const worker = new Worker(new URL('./fixtures/ring-producer.ts', import.meta.url), { workerData: { sab, count, big: 50_000 } });
  await done;
  r.stop();
  await worker.terminate();
  assert.equal(bad, '');
  assert.equal(next, count);
});

test('presence: merge semantics (later fields win, hidden/ended replace) and full-state encoding', () => {
  const t = new PresenceTable(2);
  const enc = (p: PresenceUpdate) => {
    const w = new ByteWriter();
    writePresence(w, p);
    return w.finish();
  };
  const merge = (p: PresenceUpdate) => {
    const b = enc(p);
    return t.merge(5, b, 0, b.length);
  };
  assert.ok(merge({ cursor: { x: 1, y: 2 }, tool: 3 }));
  assert.ok(merge({ selection: { mode: 'ids', ids: [4, 9, 100] }, drag: { ax: 0, ay: 0, sx: 1, sy: 1, tx: 5, ty: 6 } }));
  assert.ok(merge({ cursor: null, drag: null, viewport: { x: 0, y: 0, w: 100, h: 50 } }));
  const out = new Uint8Array(256);
  const n = t.encode(5, out, 0);
  assert.equal(n, t.encodedLength(5));
  const p = readPresence(new ByteReader(out.subarray(0, n)));
  assert.deepEqual(p, { cursor: null, selection: { mode: 'ids', ids: [4, 9, 100] }, viewport: { x: 0, y: 0, w: 100, h: 50 }, drag: null, tool: 3 });
  const nf = t.encode(5, out, 0, true);
  assert.deepEqual(readPresence(new ByteReader(out.subarray(0, nf))), { selection: { mode: 'ids', ids: [4, 9, 100] }, viewport: { x: 0, y: 0, w: 100, h: 50 }, tool: 3 });
});

test('presence tick: alignedInterval runs once per wall-clock boundary, never before it, when timers fire early', (t) => {
  // Timers run on the monotonic clock in whole ms, Date.now() on the wall clock; their sub-ms phases differ, so a timer
  // due on a boundary can fire while Date.now() still reads 1 ms before it. Modelled here: at the timer instants that
  // fall on a boundary, the wall clock reads 1 ms behind. The old code ran `fn` there (before the boundary) and again
  // 1 ms later: twice for one boundary.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const timerNow = Date.now.bind(Date);
  t.mock.method(Date, 'now', () => {
    const T = timerNow();
    return (T - 8) % 50 === 0 ? T - 1 : T;
  });
  const at: number[] = [];
  const stop = alignedInterval(50, 8, () => at.push(Date.now()));
  for (let i = 0; i < 1000; i++) t.mock.timers.tick(1); // 1 ms steps: callbacks see their own due time
  stop();
  assert.equal(at.length, 20, `${at.length} ticks in 1000 ms at 50 ms: ${at.join(',')}`);
  const slots = at.map((w) => Math.floor((w - 8) / 50));
  for (const w of at) assert.ok((w - 8) % 50 <= 2, `tick at ${w}: before its boundary or late`);
  for (let i = 1; i < slots.length; i++) assert.equal(slots[i] - slots[i - 1], 1, `one tick per boundary: ${at.join(',')}`);
  assert.equal(nextBoundary(1_000_008, 50, 8), 1_000_058, 'strictly after a boundary');
  assert.equal(nextBoundary(1_000_007, 50, 8), 1_000_008);
  assert.equal(nextBoundary(3, 50, 8), 8);
});

test('presence: invalid frames are refused without changing state', () => {
  const t = new PresenceTable(1);
  const ok = new Uint8Array([1, 0, 0, 128, 63, 0, 0, 0, 64]); // cursor (1, 2)
  assert.ok(t.merge(0, ok, 0, ok.length));
  const nan = new Uint8Array([1, 0, 0, 192, 127, 0, 0, 0, 64]);
  const bad: Uint8Array[] = [
    nan,
    new Uint8Array([128]), // unknown flag
    new Uint8Array([3, 0, 0, 0, 0, 0, 0, 0, 0]), // cursor + hidden
    new Uint8Array([64, 99]), // tool out of range
    new Uint8Array([1, 0, 0]), // truncated
    new Uint8Array([4, 0, 2, 5, 0]), // selection ids not increasing
    new Uint8Array([8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 128, 191, 0, 0, 0, 0]), // viewport w < 0
    new Uint8Array([1, 0, 0, 128, 63, 0, 0, 0, 64, 7]), // trailing byte
  ];
  for (const b of bad) assert.equal(t.merge(0, b, 0, b.length), false, `refused ${[...b]}`);
  const out = new Uint8Array(32);
  const n = t.encode(0, out, 0);
  assert.deepEqual(readPresence(new ByteReader(out.subarray(0, n))), { cursor: { x: 1, y: 2 } });
  // selection id cap
  const w = new ByteWriter();
  writePresence(w, { selection: { mode: 'ids', ids: Array.from({ length: 1001 }, (_, i) => i + 1) } });
  const big = w.finish();
  assert.equal(t.merge(0, big, 0, big.length), false);
});

test('scan summary survives the gateway -> owner transport', () => {
  const w = new ByteWriter();
  const c = 3;
  writeOps(w, [
    { k: OpKind.CREATE, id: makeNodeId(c, 1), kind: NodeKind.FRAME, parent: ROOT_ID, key: 'a0', props: [{ p: Prop.X, v: 1 }] },
    { k: OpKind.SET, id: makeNodeId(c, 1), props: [{ p: Prop.PARENT_INDEX, v: { parent: ROOT_ID, key: 'b00' } }] },
    { k: OpKind.DELETE, ids: [makeNodeId(c, 1), makeNodeId(c, 5), makeNodeId(c, 9)] },
  ]);
  const frame = new Uint8Array([9, 9, 9, ...w.finish()]); // op list at offset 3
  const s = createBatchScan(1, 1);
  assert.deepEqual(scanBatch(frame, 3, frame.length, c, s), { ok: true });
  const out = new Uint8Array(summaryLength(s.count, s.extraCount) + 5);
  const end = writeSummary(out, 5, s, 3);
  assert.equal(end, out.length);
  const r = createBatchScan(1, 1);
  const { base } = readSummary(out, 5, r);
  assert.equal(base, 3);
  for (const k of ['opKind', 'verdict', 'nodeKind', 'allowedKinds', 'offset', 'length', 'extraStart', 'extraLen', 'id', 'parent'] as const) {
    assert.deepEqual([...r[k].subarray(0, s.count)], [...s[k].subarray(0, s.count)], k);
  }
  for (const k of ['extraId', 'extraParent', 'extraKind'] as const) assert.deepEqual([...r[k].subarray(0, s.extraCount)], [...s[k].subarray(0, s.extraCount)], k);
  assert.equal(r.count, 3);
  assert.equal(r.extraCount, 3);
});

test('auth: subprotocol parsing, token checks, denylist by iat, service tokens', () => {
  const ring = parseTokenKeys(generateTokenKey('k'));
  assert.equal(tokenFromProtocols('linora.v1, linora-rt.abc'), 'abc');
  assert.equal(tokenFromProtocols('linora-rt.abc'), null);
  assert.equal(tokenFromProtocols('linora.v1'), null);
  const fid = '11111111-1111-4111-8111-111111111111';
  const now = 1_800_000_000;
  const claims = { typ: 'rt' as const, v: 1 as const, uid: '22222222-2222-4222-8222-222222222222', fid, pid: '33333333-3333-4333-8333-333333333333', role: 'editor' as const, sid: 's.abc', name: 'n', kind: 'human' as const, iat: now - 10, exp: now + 290 };
  const deny = new Denylist();
  const tok = signToken(ring, claims);
  const ok = authenticate(ring, `linora.v1, linora-rt.${tok}`, fid, now, deny);
  assert.ok('uid' in ok && ok.role === 1);
  assert.deepEqual(authenticate(ring, `linora.v1, linora-rt.${tok}`, '44444444-4444-4444-8444-444444444444', now, deny), { status: 403, reason: 'wrong_file' });
  assert.deepEqual(authenticate(ring, `linora.v1, linora-rt.${tok}`, fid, now + 1000, deny), { status: 401, reason: 'expired' });
  assert.deepEqual(authenticate(ring, `linora.v1, linora-rt.${tok.slice(0, -2)}xx`, fid, now, deny), { status: 401, reason: 'bad_signature' });
  deny.apply({ kind: 'role_changed', userId: claims.uid, projectId: claims.pid, role: 'viewer' }, now - 5);
  const clamped = authenticate(ring, `linora.v1, linora-rt.${tok}`, fid, now, deny);
  assert.ok('uid' in clamped && clamped.role === 0, 'role clamped for tokens minted before the change');
  deny.apply({ kind: 'cred_revoked', userId: claims.uid, sid: 's.abc' }, now - 5);
  assert.deepEqual(authenticate(ring, `linora.v1, linora-rt.${tok}`, fid, now, deny), { status: 403, reason: 'revoked' });
  const fresh = signToken(ring, { ...claims, iat: now - 1 });
  assert.ok('uid' in authenticate(ring, `linora.v1, linora-rt.${fresh}`, fid, now, deny), 'a token minted after the revocation works');
  const svc = signToken(ring, { typ: 'svc', v: 1, svc: 'docworker', fid, iat: now, exp: now + 300 });
  const s = authenticate(ring, `linora.v1, linora-rt.${svc}`, fid, now, deny);
  assert.ok('uid' in s && s.service && s.role === 0);
  const api = signToken(ring, { typ: 'svc', v: 1, svc: 'api', fid, iat: now, exp: now + 300 });
  assert.deepEqual(authenticate(ring, `linora.v1, linora-rt.${api}`, fid, now, deny), { status: 403, reason: 'wrong_service' });
  const grant = signToken(ring, { typ: 'cg', v: 1, fid, uid: claims.uid, cid: 5, exp: now + 100 });
  assert.equal(authenticate(ring, `linora.v1, linora-rt.${grant}`, fid, now, deny).constructor, Object);
  assert.ok(!('uid' in authenticate(ring, `linora.v1, linora-rt.${grant}`, fid, now, deny)), 'a clientId grant is not a realtime token');
});

test('connection caps are shared and never looser than the limit', () => {
  const caps = new ConnCaps(ConnCaps.buffer());
  const s = caps.slots(0, 'user-a');
  for (let i = 0; i < 3; i++) assert.ok(caps.tryAcquire(s, 3));
  assert.equal(caps.tryAcquire(s, 3), false);
  caps.release(s[0], s[1]);
  assert.ok(caps.tryAcquire(s, 3));
  assert.ok(caps.tryAcquire(caps.slots(0, 'user-b'), 3), 'other users unaffected');
});

test('journal COPY encoding: header, one tuple per journaled batch, trailer', () => {
  const page = new Uint8Array(16).fill(1);
  const user = new Uint8Array(16).fill(2);
  const ops = new Uint8Array([1, 2, 3]);
  const b = encodeCopy([
    { pageBytes: page, seq: 2 ** 40 + 5, clientId: 7, clientSeq: 9, userBytes: user, ops, t0: 0 },
    { pageBytes: page, seq: 0, clientId: 7, clientSeq: 10, userBytes: user, ops: new Uint8Array(0), t0: 0 },
  ]);
  assert.equal(b.subarray(0, 11).toString('latin1'), 'PGCOPY\n\xff\r\n\0');
  assert.equal(b.readInt16BE(19), 7);
  assert.equal(b.readUInt32BE(19 + 2 + 20 + 4), 2 ** 8); // high word of seq
  assert.equal(b.readUInt32BE(19 + 2 + 20 + 8), 5);
  assert.equal(b.readInt16BE(b.length - 2), -1);
  assert.equal(b.length, 19 + 2 + 20 + 12 * 3 + 20 + 6 + 4 + 3 + 2);
});

test('codec cross-check: a reference OPS frame scans with matching offsets', () => {
  const ops: Op[] = [
    { k: OpKind.CREATE, id: makeNodeId(1, 1), kind: NodeKind.TEXT, parent: ROOT_ID, key: 'a0', props: [{ p: Prop.TEXT, v: 'héllo' }] },
    { k: OpKind.SET, id: makeNodeId(1, 1), props: [{ p: Prop.X, v: 3 }] },
  ];
  const frame = encodeMsg({ tag: MsgTag.OPS, room: 300, clientSeq: 2, ops });
  const m = decodeMsg(frame);
  assert.equal(m.tag, MsgTag.OPS);
  const s = createBatchScan();
  const start = 1 + 2 + 1;
  assert.deepEqual(scanBatch(frame, start, frame.length, 1, s), { ok: true });
  assert.equal(s.offset[0], start + 1);
  assert.equal(s.offset[1] + s.length[1], frame.length);
});
