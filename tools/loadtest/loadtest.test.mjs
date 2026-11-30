// Unit tests for the load test's pure parts: histogram, room plans, wire parsers (against the reference codec),
// timestamp encoding, and the op generator's expected verdicts (against the real rules, DocCore.apply).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Buffer } from 'node:buffer';
import { ByteWriter, MsgTag, OpKind, Prop, Reject, decodeMsg, encodeMsg } from '@linorahq/shared';
import { createDoc } from '@linorahq/doc';
import { Hist, bucketLow, bucketOf, HIST_BUCKETS } from './hist.ts';
import { planRooms, summarizePlan, offeredLoad, DEFAULT_PROFILE, PROFILE_DEFAULTS, profileOptions, regionOf, hash01, cursorDuty, RoomClass, REGION_SIZE, REGION_STRIDE } from './profile.ts';
import * as wire from './wire.ts';
import { INVALID_KINDS, newEditor, setupOps, steadyBatch } from './batches.ts';
import { parseProm, histQuantile, sumMetric } from './metrics.ts';
import { acceptedPerChunk, rssGrowthPctPerMin, isStress } from './report.ts';

test('hist buckets are monotonic and bound their values', () => {
  let prev = -1;
  for (const v of [0, 1, 2, 15, 16, 17, 31, 32, 33, 100, 999, 1000, 1023, 1024, 5e4, 1e6, 6e7, 2 ** 31]) {
    const b = bucketOf(v);
    assert.ok(b >= prev, `bucket order at ${v}`);
    assert.ok(b < HIST_BUCKETS);
    if (v >= 1 && v < 2 ** 31) {
      assert.ok(bucketLow(b) <= v && v < bucketLow(b + 1), `bounds at ${v}: ${bucketLow(b)}..${bucketLow(b + 1)}`);
      assert.ok((bucketLow(b + 1) - bucketLow(b)) / Math.max(1, bucketLow(b)) <= 0.0625 || v < 16);
    }
    prev = b;
  }
});

test('hist quantiles, merge, snapshot', () => {
  const h = new Hist();
  for (let i = 1; i <= 1000; i++) h.record(i * 100); // 0.1 .. 100 ms
  const p50 = h.quantile(0.5);
  const p99 = h.quantile(0.99);
  assert.ok(p50 >= 50_000 && p50 <= 50_000 * 1.07, `p50 ${p50}`);
  assert.ok(p99 >= 99_000 && p99 <= 100_000, `p99 ${p99}`);
  const g = new Hist();
  g.merge(h.snapshot());
  g.merge(h.snapshot());
  assert.equal(g.n, 2000);
  assert.equal(g.quantile(0.5), p50);
  assert.ok(Number.isNaN(new Hist().quantile(0.5)));
});

test('adr0020 plan at 100k matches ADR 0020 / 0801', () => {
  const rooms = planRooms({ ...DEFAULT_PROFILE, clients: 100_000 });
  const s = summarizePlan(rooms);
  assert.equal(s.clients, 100_000);
  assert.equal(s.editors, 20_000);
  const [small, medium, large] = s.byClass;
  assert.deepEqual([small.rooms, small.clients], [20_000, 60_000]);
  assert.deepEqual([medium.rooms, medium.clients, medium.editors], [1_000, 30_000, 6_000]);
  assert.deepEqual([large.rooms, large.clients, large.editors], [10, 10_000, 20]);
  assert.equal(small.editors, 13_980);
  const load = offeredLoad(rooms, { presenceHz: 20, batchesPerSec: 2, opsPerBatch: 5, viewerPresenceS: 30, pingS: 25, largeTickDiv: 4, largeRoomThreshold: 200, tickHz: 20 });
  assert.equal(load.batches, 40_000);
  assert.equal(load.ops, 200_000);
});

test('adr0020 plan scales down (2k) and keeps every client', () => {
  for (const n of [1, 7, 999, 2000, 10_000]) {
    const s = summarizePlan(planRooms({ ...DEFAULT_PROFILE, clients: n }));
    assert.equal(s.clients, n);
    assert.ok(Math.abs(s.editors - Math.round(n * 0.2)) <= 2, `editors at ${n}: ${s.editors}`);
  }
  const s = summarizePlan(planRooms({ ...DEFAULT_PROFILE, clients: 2000 }));
  assert.deepEqual(s.byClass.map((c) => c.rooms), [400, 20, 1]);
});

test('realistic plan at 100k: ADR 0020 rooms, 5% editors (ADR 0803)', () => {
  const rooms = planRooms(profileOptions('realistic', 100_000));
  const s = summarizePlan(rooms);
  assert.equal(s.clients, 100_000);
  assert.equal(s.editors, 5_000);
  const [small, medium, large] = s.byClass;
  assert.deepEqual([small.rooms, small.clients, small.editors, small.editorRooms], [20_000, 60_000, 2_980, 2_980]);
  assert.deepEqual([medium.rooms, medium.clients, medium.editors], [1_000, 30_000, 2_000]);
  assert.deepEqual([large.rooms, large.clients, large.editors], [10, 10_000, 20]);
  for (const n of [1000, 2000, 10_000]) {
    const t = summarizePlan(planRooms(profileOptions('realistic', n)));
    assert.equal(t.clients, n);
    assert.ok(Math.abs(t.editors - Math.round(n * 0.05)) <= 2, `editors at ${n}: ${t.editors}`);
  }
  // the stress profile is ADR 0020's mix exactly
  const st = summarizePlan(planRooms(profileOptions('adr0020', 100_000)));
  assert.deepEqual(st.byClass.map((c) => c.editors), [13_980, 6_000, 20]);
});

test('activity: cursor duty and offered load per profile', () => {
  const r = PROFILE_DEFAULTS.realistic;
  assert.ok(Math.abs(cursorDuty(r) - 3.5 / 12.5) < 1e-9, 'moving 2-5 s, idle 3-15 s: 28% duty');
  assert.equal(cursorDuty(PROFILE_DEFAULTS.adr0020), 1, 'stress cursors never stop');
  const base = { opsPerBatch: 5, pingS: 25, largeTickDiv: 4, largeRoomThreshold: 200, tickHz: 20 };
  const real = offeredLoad(planRooms(profileOptions('realistic', 100_000)), { ...r, ...base });
  assert.equal(real.batches, 2_500);
  assert.ok(real.presenceIn > 50_000 && real.presenceIn < 70_000, `presence in ${real.presenceIn}`);
  const stress = offeredLoad(planRooms(profileOptions('adr0020', 100_000)), { ...PROFILE_DEFAULTS.adr0020, ...base });
  assert.equal(stress.batches, 40_000);
  assert.ok(stress.presenceSends > 4 * real.presenceSends, `sends: stress ${stress.presenceSends} vs realistic ${real.presenceSends}`);
});

test('regions: editors in 0, viewers in view with the given probability, deterministic', () => {
  let inView = 0;
  let n = 0;
  for (let room = 0; room < 400; room++) {
    for (let k = 0; k < 30; k++) {
      const g = regionOf(room, k, false, RoomClass.MEDIUM, 0.5, 0.9);
      assert.ok(g >= 0 && g <= 3);
      assert.equal(g, regionOf(room, k, false, RoomClass.MEDIUM, 0.5, 0.9));
      if (g === 0) inView++;
      n++;
    }
    assert.equal(regionOf(room, 0, true, RoomClass.MEDIUM, 0.5, 0.9), 0);
    assert.equal(regionOf(room, 5, false, RoomClass.SMALL, 1, 1), 0, 'stress: everyone in view');
  }
  assert.ok(Math.abs(inView / n - 0.5) < 0.03, `in view ${inView / n}`);
  assert.ok(hash01(1, 2) >= 0 && hash01(1, 2) < 1 && hash01(1, 2) !== hash01(2, 1));
});

test('presence cursor timestamps: f32-exact, inside the region viewport (+ margin never reaches a neighbour), wrap', () => {
  for (const rel of [0, 0.4, 9_999.9, 10_000, 12_345_678.9, 99_999_999.5, 100_000_000.2, 3.6e9 + 7.7]) {
    for (const rx of [0, 1, 3]) {
      const c = wire.cursorTs(rel, rx);
      assert.equal(Math.fround(c.x), c.x);
      assert.equal(Math.fround(c.y), c.y);
      const vp = wire.regionViewport(rx, 500, -500);
      const m = 0.2;
      // inside the viewport (pan jitter included) ...
      assert.ok(c.x >= rx * REGION_STRIDE && c.x < rx * REGION_STRIDE + REGION_SIZE && c.y >= 0 && c.y < REGION_SIZE);
      assert.ok(c.x >= vp.x - 500 && c.x <= vp.x + vp.w + 500);
      // ... and every other region's interest rect (viewport grown by the margin) excludes it
      for (const other of [0, 1, 2, 3]) {
        if (other === rx) continue;
        const o = wire.regionViewport(other, -500, 500);
        assert.ok(c.x < o.x - m * o.w || c.x > o.x + o.w * (1 + m), `region ${rx} cursor in region ${other}'s view`);
      }
      const lat = wire.cursorLatencyMs(c.x, c.y, rel + 37.25);
      assert.ok(lat >= 37.25 - 1e-6 && lat < 38.25 + 1e-6, `latency at ${rel} in region ${rx}: ${lat}`);
    }
  }
  // the encoding wraps every 1e8 ms (27.7 h): latency stays right across the wrap
  const c = wire.cursorTs(99_999_990, 2);
  assert.ok(Math.abs(wire.cursorLatencyMs(c.x, c.y, 100_000_005.5) - 15.5) < 1);
});

test('timestamps survive f32 and wrap', () => {
  for (const rel of [0, 0.5, 12.345, 999_999.999, 1_000_000.25, 3_600_000.7]) {
    const [x, y] = wire.tsSplit(rel);
    const fx = Math.fround(x);
    const fy = Math.fround(y);
    assert.equal(fx, x);
    assert.equal(fy, y);
    assert.ok(Math.abs(x) <= 1e6);
    const lat = wire.tsLatencyMs(fx, fy, rel + 7.25);
    assert.ok(Math.abs(lat - 7.25) < 0.002, `latency at ${rel}: ${lat}`);
  }
});

const strip = (frame) => {
  // masked client frame -> payload (zero mask key)
  const b = Buffer.from(frame);
  let len = b[1] & 0x7f;
  let h = 2;
  if (len === 126) {
    len = b.readUInt16BE(2);
    h = 4;
  }
  assert.equal(b[1] & 0x80, 0x80, 'masked');
  assert.equal(b.readUInt32BE(h), 0);
  return new Uint8Array(b.subarray(h + 4, h + 4 + len));
};

test('outgoing frames decode with the reference codec', () => {
  const w = new ByteWriter(64);
  const ed = newEditor(9);
  const b = steadyBatch(ed, 123, 456, 5, 0.99, 0.1, 0.05);
  const list = wire.encodeOpList(w, b.ops);
  const m = decodeMsg(strip(wire.opsFrame(w, 77, 3, list)));
  assert.equal(m.tag, MsgTag.OPS);
  assert.equal(m.room, 77);
  assert.equal(m.clientSeq, 3);
  assert.equal(m.ops.length, 5);
  const p = decodeMsg(strip(wire.presenceFrame(w, 5, { cursor: { x: 1, y: 2 }, viewport: { x: 0, y: 0, w: 10, h: 10 } })));
  assert.deepEqual(p, { tag: MsgTag.PRESENCE, room: 5, presence: { cursor: { x: 1, y: 2 }, viewport: { x: 0, y: 0, w: 10, h: 10 } } });
  assert.deepEqual(decodeMsg(strip(wire.pingFrame(w, 42.5))), { tag: MsgTag.PING, t: 42.5 });
  // 16-bit length header
  const big = wire.encodeOpList(w, [{ k: OpKind.SET, id: 1, props: [{ p: Prop.NAME, v: 'x'.repeat(300) }] }]);
  assert.equal(decodeMsg(strip(wire.opsFrame(w, 1, 1, big))).ops[0].props[0].v.length, 300);
});

test('incoming parsers agree with encodeMsg', () => {
  const ed = newEditor(4);
  const b = steadyBatch(ed, 777, 12, 5, 0.9, 0.1, 0.05);
  const bc = Buffer.from(encodeMsg({ tag: MsgTag.BROADCAST, room: 300, seq: 123456, client: 4, ops: b.ops }));
  assert.ok(wire.parseBroadcast(bc, 0, bc.length));
  assert.deepEqual([wire.parsed.room, wire.parsed.seq, wire.parsed.client, wire.parsed.tsX, wire.parsed.tsY], [300, 123456, 4, 777, 12]);
  const plain = Buffer.from(encodeMsg({ tag: MsgTag.BROADCAST, room: 1, seq: 2, client: 3, ops: setupOps(newEditor(3)) }));
  assert.ok(wire.parseBroadcast(plain, 0, plain.length));
  assert.ok(Number.isNaN(wire.parsed.tsX));

  const ack = Buffer.from(encodeMsg({ tag: MsgTag.ACK, room: 9, clientSeq: 70000, seq: 5, rejected: [{ index: 4, reason: Reject.NODE_MISSING }, { index: 2, reason: Reject.BAD_KEY }] }));
  assert.ok(wire.parseAck(ack, 0, ack.length));
  assert.deepEqual([wire.parsed.room, wire.parsed.clientSeq, wire.parsed.seq, wire.parsed.nRej, wire.rejIndex[0], wire.rejReason[0], wire.rejIndex[1], wire.rejReason[1]], [9, 70000, 5, 2, 4, Reject.NODE_MISSING, 2, Reject.BAD_KEY]);

  const entries = [
    { client: 1, presence: { cursor: { x: 5, y: 6 } } },
    { client: 200, presence: { selection: { mode: 'ids', ids: [1, 5, 9000] }, viewport: { x: 1, y: 2, w: 3, h: 4 }, drag: { ax: 0, ay: 0, sx: 1, sy: 1, tx: 2, ty: 3 }, tool: 2 } },
    { client: 3, presence: { cursor: null, selection: { mode: 'bounds', count: 5000, bounds: { x: 0, y: 0, w: 1, h: 1 } }, cursor: { x: 9, y: 10 } } },
    { client: 4, presence: { drag: null } },
  ];
  const pb = Buffer.from(encodeMsg({ tag: MsgTag.PRESENCE_BATCH, room: 2, others: 7, entries }));
  assert.ok(wire.parsePresenceBatch(pb, 0, pb.length));
  assert.equal(wire.parsed.nEntries, 4);
  assert.equal(wire.parsed.others, 7);
  assert.deepEqual([...wire.entClient.subarray(0, 4)], [1, 200, 3, 4]);
  assert.deepEqual([...wire.entHasCursor.subarray(0, 4)], [1, 0, 1, 0]);
  assert.deepEqual([wire.entX[0], wire.entY[0], wire.entX[2], wire.entY[2]], [5, 6, 9, 10]);
  assert.equal(wire.parsePong(Buffer.from(encodeMsg({ tag: MsgTag.PONG, t: 1234.5 })), 0), 1234.5);
  // region cursor through the codec and the in-place parser
  const cur = wire.cursorTs(5_432_109.8, 1);
  const pc = Buffer.from(encodeMsg({ tag: MsgTag.PRESENCE_BATCH, room: 3, others: 0, entries: [{ client: 8, presence: { cursor: cur, viewport: wire.regionViewport(1) } }] }));
  assert.ok(wire.parsePresenceBatch(pc, 0, pc.length));
  const lat = wire.cursorLatencyMs(wire.entX[0], wire.entY[0], 5_432_109.8 + 20);
  assert.ok(lat >= 20 && lat < 21, `latency ${lat}`);
});

test('generated batches get exactly the expected verdicts from the real rules', () => {
  const client = 5;
  const doc = createDoc('00000000-0000-0000-0000-000000000001');
  const ed = newEditor(client);
  assert.deepEqual(doc.apply(setupOps(ed), { origin: 'local', client }).rejected, []);
  const seen = new Set();
  const kinds = { plain: 0, structural: 0, invalid: 0 };
  for (let i = 0; i < 3000; i++) {
    const b = steadyBatch(ed, i % 1000, 7, 5, ((i * 7919) % 1000) / 1000, 0.1, 0.05);
    kinds[b.kind]++;
    const res = doc.apply(b.ops, { origin: 'local', client });
    const exp = b.expIndex >= 0 ? [{ index: b.expIndex, reason: b.expReason }] : [];
    assert.deepEqual(res.rejected, exp, `batch ${i} (${b.kind} ${b.invalidKind >= 0 ? INVALID_KINDS[b.invalidKind] : ''})`);
    if (b.invalidKind >= 0) seen.add(b.invalidKind);
  }
  assert.equal(seen.size, INVALID_KINDS.length, 'every invalid kind exercised');
  assert.ok(kinds.structural > 200 && kinds.invalid > 100, JSON.stringify(kinds));
  // scratch nodes are created, reparented and deleted: the doc stays small
  assert.ok(doc.nodeCount < 20, `nodes ${doc.nodeCount}`);
});

test('prometheus parsing and histogram quantiles', () => {
  const text = [
    '# HELP x',
    'linora_rt_connections{thread="gw0"} 10',
    'linora_rt_connections{thread="gw1"} 5',
    'process_resident_memory_bytes 1000',
    'linora_rt_scan_ns_per_op_bucket{thread="gw0",le="100"} 5',
    'linora_rt_scan_ns_per_op_bucket{thread="gw0",le="200"} 9',
    'linora_rt_scan_ns_per_op_bucket{thread="gw0",le="+Inf"} 10',
    'linora_rt_scan_ns_per_op_bucket{thread="gw1",le="100"} 0',
    'linora_rt_scan_ns_per_op_bucket{thread="gw1",le="200"} 10',
    'linora_rt_scan_ns_per_op_bucket{thread="gw1",le="+Inf"} 10',
  ].join('\n');
  const m = parseProm(text);
  assert.equal(sumMetric(m, 'linora_rt_connections'), 15);
  assert.equal(sumMetric(m, 'process_resident_memory_bytes'), 1000);
  assert.equal(histQuantile(m, 'linora_rt_scan_ns_per_op', 0.25), 100);
  assert.equal(histQuantile(m, 'linora_rt_scan_ns_per_op', 0.5), 200);
  const base = parseProm(text);
  assert.ok(Number.isNaN(histQuantile(m, 'linora_rt_scan_ns_per_op', 0.5, base)), 'empty window');
});

test('stress survival helpers: RSS slope over the last half, ops accepted per slice', () => {
  const mk = (t, rss, acc) => ({ t, phase: 'steady', v: { rss, opsAccepted: acc } });
  // flat RSS with GC noise: ~0%/min; +10 MB/s from 1 GB: ~18%/min of the last half's mean
  const flat = Array.from({ length: 61 }, (_, i) => mk(i * 5, 1e9 + (i % 2 ? 2e7 : -2e7), i * 5000));
  assert.ok(Math.abs(rssGrowthPctPerMin(flat)) < 1, `flat ${rssGrowthPctPerMin(flat)}`);
  const growing = Array.from({ length: 61 }, (_, i) => mk(i * 5, 1e9 + i * 5 * 1e7, i * 5000));
  assert.ok(rssGrowthPctPerMin(growing) > 15 && rssGrowthPctPerMin(growing) < 25, `growing ${rssGrowthPctPerMin(growing)}`);
  assert.ok(Number.isNaN(rssGrowthPctPerMin(flat.slice(0, 10))), 'too short a window is n/a');
  // no op accepted between t = 120 s and t = 240 s (two 60 s slices)
  const stalled = flat.map((x, i) => (i >= 24 && i <= 48 ? { ...x, v: { ...x.v, opsAccepted: 120_000 } } : x));
  assert.ok(Math.min(...acceptedPerChunk(flat, 60)) > 0);
  assert.equal(Math.min(...acceptedPerChunk(stalled, 60)), 0);
  assert.equal(isStress({ config: { profile: 'adr0020' } }), true);
  assert.equal(isStress({ config: { profile: 'realistic' } }), false);
});
