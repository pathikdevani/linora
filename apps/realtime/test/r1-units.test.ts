// Unit regressions for wave 3 (R1): catch-up byte logs (bug 3, owner CPU creep), droppable ring writes (bug 1),
// presence diffs and per-recipient frames (ADR 0203), allocation-free fan-out, summary transport of big id lists
// (SR-03), client addresses (SR-05, SR-10), denylist skew (SR-09), applyAuth skipping the slot scan (S2-S3).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { queryObjects, getHeapSpaceStatistics, setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { PerformanceObserver } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { MAX_VISIBLE_CURSORS, MsgTag, ROOM_RING_BYTES, decodeMsg, type PresenceUpdate, ByteWriter, writePresence } from '@linorahq/shared';
import { FrameLog } from '../src/owner/framelog.ts';
import { createRing, RingReader, RingWriter } from '../src/ring.ts';
import {
  CAT_MOTION,
  CAT_STATE,
  CAT_VIEWPORT,
  CAT_VIEWPORT_ALL,
  PF_CURSOR,
  PF_CURSOR_HIDDEN,
  PF_FOLLOW,
  PF_RELAY,
  PF_SELECTION,
  PF_VIEWPORT,
  PresenceTable,
  ROOM_HEADER,
  buildFrame,
  putU16,
  putU32,
  writeEntry,
  type Recipient,
} from '../src/presence.ts';
import { capKey, clientAddress, parseCidrs, parseIp } from '../src/net.ts';
import { ConnCaps, Denylist, DENY_SKEW_S, type ConnAuth } from '../src/auth.ts';
import { createBatchScan, readSummary, scanBatch, summaryLength, SUMMARY_EXTRAS_MAX, writeSummary } from '../src/validation.ts';
import { encodeMsg, OpKind } from '@linorahq/shared';
import { createLogger, generateTokenKey } from '@linorahq/server-common';
import { Gateway } from '../src/gateway/gateway.ts';
import type { Conns, Intern } from '../src/gateway/conns.ts';
import { controlBuffer } from '../src/msgs.ts';
import { GATEWAY_STATS, Stats } from '../src/stats.ts';

// ---------------------------------------------------------------- FrameLog (bug 3)

test('catch-up log: 200k frames live in one byte buffer, not 200k typed arrays (owner CPU creep)', () => {
  const log = new FrameLog(1 << 16, ROOM_RING_BYTES);
  const frame = new Uint8Array(100).fill(7);
  const before = queryObjects(Uint8Array, { format: 'count' }) as number;
  for (let seq = 1; seq <= 200_000; seq++) {
    frame[0] = seq & 0xff;
    log.append(seq, 0, frame);
  }
  const after = queryObjects(Uint8Array, { format: 'count' }) as number;
  assert.ok(after - before <= 4, `retained Uint8Arrays grew by ${after - before}`);
  assert.ok(log.frameBytes <= ROOM_RING_BYTES);
  assert.ok(log.allocated <= ROOM_RING_BYTES + (1 << 16) * 24);
  // the newest frames are kept, contiguous up to the head
  assert.equal(log.lastKey(), 200_000);
  const first = log.firstKey();
  assert.equal(log.count, 200_000 - first + 1);
  const i = log.firstAfter(199_998);
  assert.equal(log.key(i), 199_999);
  assert.equal(log.frameBuf()[log.frameOff(i)], 199_999 & 0xff);
  assert.equal(log.frameLen(i), 100);
});

test('catch-up log: find, values, compaction, an oversize frame empties it, clear frees everything', () => {
  const log = new FrameLog(8, 4096);
  for (let k = 1; k <= 20; k++) log.append(k * 10, k, k % 3 ? new Uint8Array(k * 10).fill(k) : undefined);
  assert.equal(log.count, 8, 'entry cap');
  assert.equal(log.firstKey(), 130);
  const i = log.find(170);
  assert.equal(log.val(i), 17);
  assert.equal(log.frameLen(i), 170);
  assert.equal(log.frameBuf()[log.frameOff(i) + 169], 17);
  assert.equal(log.find(175), -1);
  assert.equal(log.find(180), log.find(180)); // zero-length entry (k % 3 === 0) is still found
  assert.equal(log.frameLen(log.find(180)), 0);
  assert.equal(log.append(100, 0), 0, 'keys must ascend');
  log.append(300, 0, new Uint8Array(5000));
  assert.equal(log.count, 0, 'a frame above maxBytes empties the log (callers keep contiguity)');
  log.append(310, 1, new Uint8Array(10));
  assert.equal(log.firstKey(), 310);
  assert.ok(log.clear() > 0);
  assert.equal(log.allocated, 0);
});

// ---------------------------------------------------------------- rings (bug 1)

test('ring: droppable writes go straight in or are shed, never into the overflow list', () => {
  const sab = createRing(4096);
  const w = new RingWriter(sab);
  const r = new RingReader(sab);
  let ok = 0;
  let shed = 0;
  for (let i = 0; i < 1000; i++) {
    const off = w.reserveDirect(5, i, 0, 100);
    if (off < 0) shed++;
    else {
      w.target[off] = i & 0xff;
      w.commit();
      ok++;
    }
  }
  assert.ok(ok > 0 && shed > 0);
  assert.equal(w.backlogBytes, 0, 'nothing queued on the heap');
  assert.equal(w.shed, shed);
  // essential messages still queue in order behind a full ring, droppable ones keep being shed
  w.write(4, 1, 0, new Uint8Array(200));
  assert.ok(w.backlogBytes > 0);
  let got = 0;
  r.drain(() => got++, 10_000);
  assert.equal(got, ok);
});

// ---------------------------------------------------------------- presence (ADR 0203)

function body(p: PresenceUpdate): Uint8Array {
  const w = new ByteWriter(64);
  writePresence(w, p);
  return w.buf.slice(0, w.len);
}

test('presence: mergeDiff reports what changed; an idle resend changes nothing; follow is parsed, not relayed', () => {
  const t = new PresenceTable(4);
  const b1 = body({ cursor: { x: 1, y: 2 }, viewport: { x: 0, y: 0, w: 10, h: 10 } });
  assert.equal(t.mergeDiff(0, b1, 0, b1.length), PF_CURSOR | PF_VIEWPORT);
  assert.equal(t.mergeDiff(0, b1, 0, b1.length), 0, 'same cursor and viewport: idle');
  const b2 = body({ cursor: { x: 1, y: 3 } });
  assert.equal(t.mergeDiff(0, b2, 0, b2.length), PF_CURSOR);
  const b3 = body({ cursor: null });
  assert.equal(t.mergeDiff(0, b3, 0, b3.length), PF_CURSOR_HIDDEN);
  assert.equal(t.mergeDiff(0, b3, 0, b3.length), 0, 'already hidden');
  const b4 = body({ selection: { mode: 'ids', ids: [5, 9] } });
  assert.equal(t.mergeDiff(0, b4, 0, b4.length), PF_SELECTION);
  assert.equal(t.mergeDiff(0, b4, 0, b4.length), 0);
  const b5 = body({ follow: 42 });
  assert.equal(t.mergeDiff(0, b5, 0, b5.length), PF_FOLLOW);
  assert.equal(t.follow[0], 42);
  const b6 = body({ follow: null });
  assert.equal(t.mergeDiff(0, b6, 0, b6.length), PF_FOLLOW);
  assert.equal(t.follow[0], 0);
  const out = new Uint8Array(256);
  const n = t.encode(0, out, 0, true, PF_RELAY);
  assert.equal(out[0] & PF_FOLLOW, 0, 'follow never relayed');
  assert.ok(n > 1);
  assert.equal(t.mergeDiff(0, new Uint8Array([0x80, 0x80]), 0, 2), -1, 'truncated follow varuint is invalid');
});

/** A room record with the given entries (each: client, presence, cat, test pos, prev pos). */
function record(entries: { client: number; p: PresenceUpdate; cat: number; test?: [number, number]; prev?: [number, number] }[], groups: { conn: number; entries: { client: number; p: PresenceUpdate }[] }[] = [], others = 0): Uint8Array {
  const t = new PresenceTable(8);
  const out = new Uint8Array(8192);
  let p = ROOM_HEADER;
  let slot = 0;
  for (const e of entries) {
    const b = body(e.p);
    t.mergeDiff(slot, b, 0, b.length);
    p = writeEntry(out, p, e.client, t, slot, t.flags[slot], e.cat, e.test?.[0] ?? NaN, e.test?.[1] ?? NaN, e.prev?.[0] ?? NaN, e.prev?.[1] ?? NaN);
    slot++;
  }
  for (const g of groups) {
    const head = p;
    p += 8;
    for (const e of g.entries) {
      const b = body(e.p);
      t.mergeDiff(slot, b, 0, b.length);
      p = writeEntry(out, p, e.client, t, slot, t.flags[slot], CAT_MOTION | CAT_STATE | CAT_VIEWPORT | CAT_VIEWPORT_ALL, NaN, NaN, NaN, NaN);
      slot++;
    }
    putU32(out, head, g.conn);
    putU16(out, head + 4, g.entries.length);
    putU16(out, head + 6, 0);
  }
  putU32(out, 0, others);
  putU16(out, 4, entries.length);
  putU16(out, 6, groups.length);
  return out.slice(0, p);
}

function groupAt(rec: Uint8Array, nE: number): number {
  let p = ROOM_HEADER;
  for (let i = 0; i < nE; i++) p += 28 + (rec[p + 8] | (rec[p + 9] << 8));
  return p + 8;
}

const recip = (o: Partial<Recipient> = {}): Recipient => ({ client: 1, conn: 77, hasVp: true, vx: 0, vy: 0, vw: 100, vh: 100, follow: 0, ...o });

function frame(rec: Uint8Array, r: Recipient, nE: number, group?: { off: number; n: number }) {
  const out = new Uint8Array(8192);
  const n = buildFrame(rec, 0, 9, r, nE, group?.off ?? 0, group?.n ?? 0, out, new Uint8Array(256), new Int32Array(256));
  if (!n) return null;
  const m = decodeMsg(out.slice(0, n));
  assert.equal(m.tag, MsgTag.PRESENCE_BATCH);
  return m.tag === MsgTag.PRESENCE_BATCH ? m : null;
}

test('presence frames: never the own entry; cursors only in view (+ margin), exit updates, follow, state to all', () => {
  const M = CAT_MOTION;
  const rec = record([
    { client: 1, p: { cursor: { x: 50, y: 50 } }, cat: M, test: [50, 50] }, // own
    { client: 2, p: { cursor: { x: 50, y: 50 } }, cat: M, test: [50, 50] }, // in view
    { client: 3, p: { cursor: { x: 115, y: 50 } }, cat: M, test: [115, 50] }, // in the 20% margin
    { client: 4, p: { cursor: { x: 500, y: 500 } }, cat: M, test: [500, 500] }, // out of view
    { client: 5, p: { cursor: { x: 500, y: 500 } }, cat: M, test: [500, 500], prev: [50, 50] }, // exit update
    { client: 6, p: { selection: { mode: 'ids', ids: [3] } }, cat: CAT_STATE }, // state: to everyone
    { client: 7, p: { cursor: { x: 900, y: 900 } }, cat: M, test: [900, 900] }, // followed
  ]);
  const m = frame(rec, recip({ follow: 7 }), 7)!;
  assert.deepEqual(m.entries.map((e) => e.client), [2, 3, 5, 6, 7]);
  assert.deepEqual(m.entries.find((e) => e.client === 5)!.presence, { cursor: { x: 500, y: 500 } });
  const noVp = frame(rec, recip({ hasVp: false }), 7)!;
  assert.deepEqual(noVp.entries.map((e) => e.client), [2, 3, 4, 5, 6, 7], 'no viewport yet: sees everything but itself');
  const solo = record([{ client: 1, p: { cursor: { x: 1, y: 1 } }, cat: M, test: [1, 1] }]);
  assert.equal(frame(solo, recip(), 1), null, 'a sole editor gets no echo of its own cursor');
});

test('presence frames: viewports to followers every tick, to others only on the relay tick; cursor cap; refresh groups', () => {
  const rec = record([
    { client: 2, p: { viewport: { x: 1, y: 2, w: 3, h: 4 } }, cat: CAT_VIEWPORT },
    { client: 3, p: { viewport: { x: 5, y: 6, w: 7, h: 8 } }, cat: CAT_VIEWPORT | CAT_VIEWPORT_ALL },
  ]);
  assert.deepEqual(frame(rec, recip(), 2)!.entries.map((e) => e.client), [3]);
  assert.deepEqual(frame(rec, recip({ follow: 2 }), 2)!.entries.map((e) => e.client), [2, 3]);
  const many = record(Array.from({ length: 40 }, (_, i) => ({ client: 10 + i, p: { cursor: { x: 10, y: 10 } }, cat: CAT_MOTION, test: [10, 10] as [number, number] })));
  assert.equal(frame(many, recip(), 40)!.entries.length, MAX_VISIBLE_CURSORS);
  const withGroups = record([{ client: 2, p: { cursor: { x: 10, y: 10 } }, cat: CAT_MOTION, test: [10, 10] }], [
    { conn: 77, entries: [{ client: 2, p: { cursor: { x: 10, y: 10 } } }, { client: 4, p: { cursor: { x: 20, y: 20 }, tool: 1 } }] },
    { conn: 78, entries: [{ client: 5, p: { cursor: { x: 30, y: 30 } } }] },
  ]);
  const g = frame(withGroups, recip(), 1, { off: groupAt(withGroups, 1), n: 2 })!;
  assert.deepEqual(g.entries.map((e) => e.client), [2, 4], 'refresh entries for this recipient, without duplicating a peer already in the frame');
  assert.deepEqual(g.entries[1].presence, { cursor: { x: 20, y: 20 }, tool: 1 });
});

test("presence fan-out allocates nothing per recipient", (t) => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  const rec = record(Array.from({ length: 12 }, (_, i) => ({ client: 10 + i, p: { cursor: { x: 10 * i, y: 10 }, selection: { mode: 'ids', ids: [i + 1] } }, cat: CAT_MOTION | CAT_STATE, test: [10 * i, 10] as [number, number] })));
  const out = new Uint8Array(8192);
  const inc = new Uint8Array(256);
  const entOff = new Int32Array(256);
  const r = recip();
  let sink = 0;
  for (let i = 0; i < 20_000; i++) sink += buildFrame(rec, 0, 9, r, 12, 0, 0, out, inc, entOff); // warm up (JIT)
  let gcs = 0;
  const obs = new PerformanceObserver((l) => (gcs += l.getEntries().length));
  obs.observe({ entryTypes: ['gc'] });
  gc();
  const used = () => getHeapSpaceStatistics().find((s) => s.space_name === 'new_space')!.space_used_size;
  const u0 = used();
  const N = 100_000;
  for (let i = 0; i < N; i++) {
    r.client = 10 + (i % 12);
    sink += buildFrame(rec, 0, 9, r, 12, 0, 0, out, inc, entOff);
  }
  const u1 = used();
  obs.disconnect();
  assert.ok(sink > 0);
  t.diagnostic(`new-space growth ${u1 - u0} B over ${N} frames, ${gcs} GCs`);
  if (gcs <= 1) assert.ok(u1 - u0 < 64 * 1024, `${u1 - u0} bytes allocated over ${N} frames`);
});

// ---------------------------------------------------------------- SR-03: big id lists

test('scan summary: big id lists travel as a header only and the owner re-scans (no 17 B/id ring payload)', () => {
  const ids = Float64Array.from({ length: SUMMARY_EXTRAS_MAX + 10 }, (_, i) => 2 ** 29 * 3 + 100 + i);
  const msg = encodeMsg({ tag: MsgTag.OPS, room: 1, clientSeq: 1, ops: [{ k: OpKind.DELETE, ids: [...ids] }] });
  const start = 3; // tag, room 1, clientSeq 1
  const scan = createBatchScan();
  assert.ok(scanBatch(msg, start, msg.length, 3, scan).ok);
  assert.equal(scan.extraCount, ids.length);
  assert.equal(summaryLength(scan.count, scan.extraCount), 16);
  const buf = new Uint8Array(64);
  writeSummary(buf, 0, scan, start);
  const s2 = createBatchScan();
  const r = readSummary(buf, 0, s2);
  assert.equal(r.rescan, true);
  assert.equal(r.base, start);
  // small batches keep the full summary
  const small = encodeMsg({ tag: MsgTag.OPS, room: 1, clientSeq: 1, ops: [{ k: OpKind.DELETE, ids: [2 ** 29 * 3 + 1, 2 ** 29 * 3 + 2] }] });
  assert.ok(scanBatch(small, 3, small.length, 3, scan).ok);
  const sb = new Uint8Array(summaryLength(scan.count, scan.extraCount));
  writeSummary(sb, 0, scan, 3);
  assert.equal(readSummary(sb, 0, s2).rescan, false);
  assert.equal(s2.extraCount, 2);
});

// ---------------------------------------------------------------- SR-05 / SR-10: client addresses

const bytes = (ip: string) => {
  const b = parseIp(ip)!;
  const v4 = b.slice(0, 12).every((x, i) => x === (i < 10 ? 0 : 0xff));
  return (v4 ? b.slice(12) : b).buffer as ArrayBuffer;
};
const EMPTY_AB = new ArrayBuffer(0);
const addr = (peer: string, chain: string[], trusted = parseCidrs('10.0.0.0/8, 192.168.1.5, fd00::/8')) => capKey(clientAddress(bytes(peer), EMPTY_AB, chain.join(', '), trusted));

test('client address: forwarded headers count only from trusted proxies (same vectors as server-common)', () => {
  assert.equal(addr('203.0.113.9', ['1.2.3.4', '10.0.0.1']), '203.0.113.9');
  assert.equal(addr('10.1.2.3', ['6.6.6.6', '198.51.100.7']), '198.51.100.7');
  assert.equal(addr('10.1.2.3', ['198.51.100.7', '192.168.1.5', '10.9.9.9']), '198.51.100.7');
  assert.equal(addr('10.1.2.3', ['10.0.0.7', '10.0.0.8']), '10.0.0.7');
  assert.equal(addr('10.1.2.3', []), '10.1.2.3');
  assert.equal(addr('10.1.2.3', ['198.51.100.7', 'not-an-ip']), '10.1.2.3');
  assert.equal(capKey(clientAddress(bytes('::ffff:10.1.2.3'), EMPTY_AB, '2001:db8::1', parseCidrs('10.0.0.0/8'))), capKey(parseIp('2001:db8::1')!));
  // PROXY v2 source: only from a trusted peer
  const proxied = bytes('203.0.113.7');
  assert.equal(capKey(clientAddress(bytes('127.0.0.1'), proxied, '', [])), '127.0.0.1', 'untrusted peer: PROXY header ignored');
  assert.equal(capKey(clientAddress(bytes('127.0.0.1'), proxied, '', parseCidrs('127.0.0.1'))), '203.0.113.7');
  // IPv6 /64 buckets, IPv4 as is
  assert.equal(capKey(parseIp('2001:db8:1:2:3:4:5:6')!), capKey(parseIp('2001:db8:1:2::ffff')!));
  assert.notEqual(capKey(parseIp('2001:db8:1:2::1')!), capKey(parseIp('2001:db8:1:3::1')!));
  assert.equal(capKey(parseIp('192.0.2.1')!), '192.0.2.1');
  assert.throws(() => parseCidrs('10.0.0.0/33'));
  assert.throws(() => parseCidrs('nope'));
});

// ---------------------------------------------------------------- SR-09: denylist skew

test(`denylist: tokens minted up to ${DENY_SKEW_S} s after an event (API clock ahead) are still denied`, () => {
  const d = new Denylist();
  d.apply({ kind: 'cred_revoked', userId: '00000000-0000-0000-0000-000000000001', sid: 's.x' }, 1000);
  const a = (iat: number): ConnAuth => ({ service: false, uid: 'u', fid: 'f', pid: 'p', sid: 's.x', role: 1, scopes: 7, name: '', agent: false, iat, exp: iat + 300 });
  assert.equal(d.effectiveRole(a(1000 + DENY_SKEW_S)), -1);
  assert.equal(d.effectiveRole(a(1000 + DENY_SKEW_S + 1)), 1);
});

// ---------------------------------------------------------------- S2-S3: cred_revoked for a credential not held here

test('applyAuth: a cred_revoked for a credential no socket here holds skips the slot scan; the denylist still takes it', () => {
  const ring = 1 << 16;
  const gw = new Gateway(
    {
      index: 0,
      host: '127.0.0.1',
      port: 0,
      owners: 1,
      toOwner: [createRing(ring)],
      fromOwner: [createRing(ring)],
      stats: Stats.buffer(GATEWAY_STATS),
      caps: ConnCaps.buffer(),
      control: controlBuffer(1),
      maxConnPerIp: 0,
      trustedProxies: [],
      tokenKeys: generateTokenKey('t1'),
    },
    createLogger({ name: 'test', level: 'error' }),
  );
  // the gateway's slot table, with fake sockets (applyAuth only corks, sends and ends)
  const g = gw as unknown as { conns: Conns; creds: Intern; deny: Denylist };
  const ended: { slot: number; code: number }[] = [];
  const held = `p.${randomUUID()}`;
  for (let i = 0; i < 8; i++) {
    const s: number = g.conns.alloc({ cork: (f: () => void) => f(), send: () => 1, end: (code: number) => ended.push({ slot: s, code }) } as never);
    g.conns.cred[s] = g.creds.get(i === 5 ? held : `p.${randomUUID()}`);
  }
  const ws = g.conns.ws;
  let reads = 0;
  Object.defineProperty(g.conns, 'ws', { configurable: true, get: () => (reads++, ws) });
  const elsewhere = `p.${randomUUID()}`;
  assert.equal(gw.applyAuth({ kind: 'cred_revoked', userId: randomUUID(), sid: elsewhere }, 1000), 0);
  assert.equal(reads, 0, 'no slot was scanned for a credential this thread does not hold');
  const auth = (sid: string): ConnAuth => ({ service: false, uid: 'u', fid: 'f', pid: 'p', sid, role: 2, scopes: 7, name: '', agent: false, iat: 1000, exp: 1300 });
  assert.equal(g.deny.effectiveRole(auth(elsewhere)), -1, 'a later upgrade with it is still refused');
  // a held credential still reaches its socket (and only it)
  assert.equal(gw.applyAuth({ kind: 'cred_revoked', userId: randomUUID(), sid: held }, 1000), 1);
  assert.ok(reads >= 8, 'the held credential was looked up in the slot table');
  assert.deepEqual(ended, [{ slot: 5, code: 4001 }]);
});
