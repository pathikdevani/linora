// Presence: coalesced per tick, merged deltas, initial full state for joiners, peer_joined/left, invalid
// frames dropped, at most one batch per tick (5 Hz for rooms > 200), at most 50 relayed cursors + others.

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { LARGE_ROOM_SUBSCRIBERS, LARGE_ROOM_TICK_DIVISOR, MAX_RELAYED_CURSORS, MsgTag, PRESENCE_TICK_MS, decodeMsg } from '@linorahq/shared';
import { databaseUnavailable } from '@linorahq/server-common/testing';
import { Client, addMember, connect, mintToken, seedTenant, sleep, startHarness, type Harness } from './helpers.ts';

const skip = await databaseUnavailable();

describe('presence', { skip: skip ?? false }, () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h?.close();
  });

  test('updates within a tick are merged into one entry; peers get the latest values', async () => {
    const t = await seedTenant(h.db, 'editor');
    const a = await connect(h, t);
    const b = await connect(h, await addMember(h.db, t, 'viewer'), { role: 'viewer' });
    const { room } = await a.subscribe(t.pageId);
    await b.subscribe(t.pageId);
    await a.text('peer_joined');
    a.sendPresence(room, { cursor: { x: 1, y: 1 } });
    a.sendPresence(room, { selection: { mode: 'ids', ids: [5, 6] } });
    a.sendPresence(room, { cursor: { x: 9, y: 8 }, tool: 2 });
    await sleep(PRESENCE_TICK_MS * 3);
    const batches = b.inbox.filter((m) => m.kind === 'bin' && m.msg.tag === MsgTag.PRESENCE_BATCH);
    assert.ok(batches.length >= 1 && batches.length <= 2);
    const merged: Record<string, unknown> = {};
    for (const m of batches) if (m.kind === 'bin' && m.msg.tag === MsgTag.PRESENCE_BATCH) for (const e of m.msg.entries) Object.assign(merged, e.presence);
    assert.deepEqual(merged, { cursor: { x: 9, y: 8 }, selection: { mode: 'ids', ids: [5, 6] }, tool: 2 });
    const e = batches[0].kind === 'bin' && batches[0].msg.tag === MsgTag.PRESENCE_BATCH ? batches[0].msg : null;
    assert.equal(e?.entries[0].client, a.clientId);
    assert.equal(e?.others, 0);
    await a.close();
    await b.close();
  });

  test('cursor latency: gateway and owner ticks are phase-aligned, so an update waits for one tick, not two', async (t) => {
    const tn = await seedTenant(h.db, 'editor');
    const a = await connect(h, tn);
    const b = await connect(h, tn);
    const { room } = await a.subscribe(tn.pageId);
    await b.subscribe(tn.pageId);
    const sent: number[] = [];
    const lat: number[] = [];
    const prev = b.ws.onmessage;
    b.ws.onmessage = (ev) => {
      const now = performance.now();
      if (typeof ev.data !== 'string') {
        const m = decodeMsg(new Uint8Array(ev.data as ArrayBuffer));
        if (m.tag === MsgTag.PRESENCE_BATCH) for (const e of m.entries) if (e.presence.cursor) lat.push(now - sent[e.presence.cursor.x]);
      }
      prev?.call(b.ws, ev);
    };
    for (let i = 0; i < 80; i++) {
      sent[i] = performance.now();
      a.sendPresence(room, { cursor: { x: i, y: 0 } });
      await sleep(37); // unaligned with the 50 ms ticks
    }
    await sleep(150);
    lat.sort((x, y) => x - y);
    const p50 = lat[Math.floor(lat.length * 0.5)];
    const p99 = lat[Math.min(lat.length - 1, Math.floor(lat.length * 0.99))];
    t.diagnostic(`cursor latency p50 ${p50.toFixed(1)} ms, p99 ${p99.toFixed(1)} ms over ${lat.length} relayed updates`);
    assert.ok(lat.length >= 40);
    assert.ok(p50 < PRESENCE_TICK_MS + 15, `p50 ${p50.toFixed(1)} ms`);
    await a.close();
    await b.close();
  });

  test('joiners get peers + full presence state; peer_joined / peer_left to others', async () => {
    const t = await seedTenant(h.db, 'editor');
    const a = await connect(h, t, { name: 'Ann' });
    const { room } = await a.subscribe(t.pageId);
    a.sendPresence(room, { cursor: { x: 3, y: 4 }, viewport: { x: 0, y: 0, w: 10, h: 10 } });
    a.sendPresence(room, { drag: { ax: 0, ay: 0, sx: 1, sy: 1, tx: 2, ty: 2 } });
    a.sendPresence(room, { drag: null });
    await sleep(PRESENCE_TICK_MS * 3);
    const c = await connect(h, await addMember(h.db, t, 'editor'), { name: 'Cy', kind: 'agent' });
    const sub = await c.subscribe(t.pageId);
    assert.deepEqual(sub.subscribed.peers.map((p: { name: string; kind: string }) => [p.name, p.kind]), [['Ann', 'human']]);
    const init = await c.bin(MsgTag.PRESENCE_BATCH);
    assert.equal(init.entries[0].client, a.clientId);
    assert.deepEqual(init.entries[0].presence, { cursor: { x: 3, y: 4 }, viewport: { x: 0, y: 0, w: 10, h: 10 } }, 'full state omits ended drags');
    const joined = await a.text('peer_joined');
    assert.equal(joined.peer.name, 'Cy');
    assert.equal(joined.peer.kind, 'agent');
    assert.equal(joined.peer.clientId, c.clientId);
    await c.close();
    const left = await a.text('peer_left');
    assert.equal(left.clientId, c.clientId);
    await a.close();
  });

  test('invalid presence is dropped silently; presence is relayed at most once per tick', async () => {
    const t = await seedTenant(h.db, 'editor');
    const a = await connect(h, t);
    const b = await connect(h, t);
    const { room } = await a.subscribe(t.pageId);
    await b.subscribe(t.pageId);
    a.ws.send(new Uint8Array([MsgTag.PRESENCE, room & 0x7f, 1, 0, 0, 192, 127, 0, 0, 0, 0])); // NaN cursor (room < 128 here)
    await b.none((m) => m.kind === 'bin' && m.msg.tag === MsgTag.PRESENCE_BATCH, 200);
    assert.equal(a.closed, null);
    const t0 = Date.now();
    let x = 0;
    while (Date.now() - t0 < 1000) {
      a.sendPresence(room, { cursor: { x: x++, y: 0 } });
      await sleep(5);
    }
    await sleep(100);
    const n = b.inbox.filter((m) => m.kind === 'bin' && m.msg.tag === MsgTag.PRESENCE_BATCH).length;
    assert.ok(n <= 1000 / PRESENCE_TICK_MS + 3, `${n} batches in ~1 s`);
    assert.ok(n >= 5);
    await a.close();
    await b.close();
  });
});

test(`rooms over ${LARGE_ROOM_SUBSCRIBERS} subscribers tick at 5 Hz and relay at most ${MAX_RELAYED_CURSORS} cursors + others`, { skip: skip ?? false, timeout: 60_000 }, async () => {
  const h = await startHarness({ maxConnPerIp: 0 });
  const clients: Client[] = [];
  try {
    const t = await seedTenant(h.db, 'editor');
    const tok = () => mintToken(h.ring, t, { sid: `s.${clients.length}` });
    // separate users would hit no cap; one user is capped at USER_CONNECTIONS, so use members
    const members = await Promise.all(Array.from({ length: 6 }, () => addMember(h.db, t, 'editor')));
    let room = 0;
    for (let i = 0; i < LARGE_ROOM_SUBSCRIBERS + 5; i++) {
      const m = members[i % members.length];
      const c = await Client.connect(h.url(t.fileId), i < 6 ? tok() : mintToken(h.ring, m, { sid: `s.m${i}` }));
      await c.hello();
      room = (await c.subscribe(t.pageId)).room;
      c.inbox.length = 0;
      clients.push(c);
    }
    const observer = clients[0];
    observer.inbox.length = 0;
    const t0 = Date.now();
    while (Date.now() - t0 < 1000) {
      for (let i = 1; i <= 60; i++) clients[i].sendPresence(room, { cursor: { x: i, y: Date.now() % 1000 } });
      await sleep(40);
    }
    await sleep(300);
    // 5 Hz: one owner tick in LARGE_ROOM_TICK_DIVISOR (200 ms). A batch then waits for the gateway's next 50 ms flush,
    // so arrivals jitter by up to a flush and a window holds at most floor(window / 200 ms) + 2 batches (8 in the
    // nominal 1.3 s; small rooms' 20 Hz would be about 26). The window is measured, not assumed: a busy runner
    // stretches the send loop and the sleeps.
    const windowMs = Date.now() - t0;
    const maxBatches = Math.floor(windowMs / (PRESENCE_TICK_MS * LARGE_ROOM_TICK_DIVISOR)) + 2;
    const batches = observer.inbox.filter((m) => m.kind === 'bin' && m.msg.tag === MsgTag.PRESENCE_BATCH);
    assert.ok(batches.length <= maxBatches, `${batches.length} batches in ${windowMs} ms (5 Hz allows ${maxBatches})`);
    assert.ok(batches.length >= 3, `${batches.length} batches in ${windowMs} ms`);
    for (const m of batches) {
      if (m.kind !== 'bin' || m.msg.tag !== MsgTag.PRESENCE_BATCH) continue;
      assert.ok(m.msg.entries.length <= MAX_RELAYED_CURSORS);
      assert.equal(m.msg.others, clients.length - MAX_RELAYED_CURSORS);
    }
  } finally {
    for (const c of clients) c.ws.close();
    await sleep(100);
    await h.close();
  }
});

// ---------------------------------------------------------------- interest management (ADR 0203)

describe('presence interest management', { skip: skip ?? false }, () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h?.close();
  });

  const batches = (c: Client) => c.inbox.filter((m) => m.kind === 'bin' && m.msg.tag === MsgTag.PRESENCE_BATCH).map((m) => (m.kind === 'bin' && m.msg.tag === MsgTag.PRESENCE_BATCH ? m.msg : null)!);
  const entriesOf = (c: Client, client: number) => batches(c).flatMap((b) => b.entries.filter((e) => e.client === client));
  const settle = () => sleep(PRESENCE_TICK_MS * 3);

  test('no echo: a sole editor moving its cursor receives no presence at all', async () => {
    const t = await seedTenant(h.db, 'editor');
    const a = await connect(h, t);
    const { room } = await a.subscribe(t.pageId);
    for (let i = 0; i < 10; i++) {
      a.sendPresence(room, { cursor: { x: i, y: i } });
      await sleep(30);
    }
    await settle();
    assert.equal(batches(a).length, 0);
    await a.close();
  });

  test('cursors reach only viewers whose viewport holds them; one exit update; panning brings the current state', async () => {
    const t = await seedTenant(h.db, 'editor');
    const a = await connect(h, t);
    const b = await connect(h, await addMember(h.db, t, 'viewer'), { role: 'viewer' });
    const c = await connect(h, await addMember(h.db, t, 'viewer'), { role: 'viewer' });
    const { room } = await a.subscribe(t.pageId);
    await b.subscribe(t.pageId);
    await c.subscribe(t.pageId);
    b.sendPresence(room, { viewport: { x: 0, y: 0, w: 100, h: 100 } });
    await settle();
    b.inbox.length = 0;
    c.inbox.length = 0;
    a.sendPresence(room, { cursor: { x: 50, y: 50 } });
    await settle();
    assert.deepEqual(entriesOf(b, a.clientId).map((e) => e.presence.cursor), [{ x: 50, y: 50 }], 'in view');
    a.sendPresence(room, { cursor: { x: 1000, y: 1000 } });
    await settle();
    a.sendPresence(room, { cursor: { x: 1100, y: 1100 } });
    await settle();
    a.sendPresence(room, { cursor: { x: 1200, y: 1200 } });
    await settle();
    assert.deepEqual(entriesOf(b, a.clientId).map((e) => e.presence.cursor), [{ x: 50, y: 50 }, { x: 1000, y: 1000 }], 'one exit update, then nothing');
    assert.equal(entriesOf(c, a.clientId).length, 4, 'a viewer without a viewport sees every move');
    b.inbox.length = 0;
    b.sendPresence(room, { viewport: { x: 1150, y: 1150, w: 100, h: 100 } });
    await settle();
    assert.deepEqual(entriesOf(b, a.clientId).map((e) => e.presence.cursor), [{ x: 1200, y: 1200 }], 'the pan brought the idle cursor that came into view');
    for (const x of [a, b, c]) await x.close();
  });

  test('followers get the followee everywhere, and its viewport every tick; others get viewports at most once a second', async () => {
    const t = await seedTenant(h.db, 'editor');
    const a = await connect(h, t);
    const fol = await connect(h, await addMember(h.db, t, 'viewer'), { role: 'viewer' });
    const other = await connect(h, await addMember(h.db, t, 'viewer'), { role: 'viewer' });
    const { room } = await a.subscribe(t.pageId);
    await fol.subscribe(t.pageId);
    await other.subscribe(t.pageId);
    fol.sendPresence(room, { viewport: { x: 0, y: 0, w: 10, h: 10 }, follow: a.clientId });
    other.sendPresence(room, { viewport: { x: 0, y: 0, w: 10, h: 10 } });
    await settle();
    fol.inbox.length = 0;
    other.inbox.length = 0;
    const t0 = Date.now();
    let i = 0;
    while (Date.now() - t0 < 2000) {
      i++;
      a.sendPresence(room, { cursor: { x: 5000 + i, y: 5000 }, viewport: { x: 4000 + i, y: 4000, w: 2000, h: 2000 } });
      await sleep(PRESENCE_TICK_MS);
    }
    await settle();
    const f = entriesOf(fol, a.clientId);
    const o = entriesOf(other, a.clientId);
    assert.ok(f.filter((e) => e.presence.cursor).length >= 25, `follower got ${f.length} cursor updates from far away`);
    assert.ok(f.filter((e) => e.presence.viewport).length >= 25, 'follower gets the viewport every tick');
    assert.equal(o.filter((e) => e.presence.cursor).length, 0, 'not in view, not followed: no cursor');
    const vps = o.filter((e) => e.presence.viewport).length;
    assert.ok(vps >= 1 && vps <= 3, `${vps} viewport updates in ~2 s for a non-follower`);
    for (const x of [a, fol, other]) await x.close();
  });

  test('idle cursors cost nothing: resending an unchanged cursor relays nothing', async () => {
    const t = await seedTenant(h.db, 'editor');
    const a = await connect(h, t);
    const b = await connect(h, await addMember(h.db, t, 'viewer'), { role: 'viewer' });
    const { room } = await a.subscribe(t.pageId);
    await b.subscribe(t.pageId);
    a.sendPresence(room, { cursor: { x: 7, y: 7 } });
    await settle();
    b.inbox.length = 0;
    const idle0 = Number(h.server.metrics().match(/linora_rt_presence_idle_total\{thread="owner\d"\} (\d+)/g)?.reduce((s, l) => s + Number(l.split(' ')[1]), 0) ?? 0);
    for (let i = 0; i < 10; i++) {
      a.sendPresence(room, { cursor: { x: 7, y: 7 } });
      await sleep(PRESENCE_TICK_MS);
    }
    await settle();
    assert.equal(batches(b).length, 0);
    const idle1 = Number(h.server.metrics().match(/linora_rt_presence_idle_total\{thread="owner\d"\} (\d+)/g)?.reduce((s, l) => s + Number(l.split(' ')[1]), 0) ?? 0);
    assert.ok(idle1 - idle0 >= 5);
    await a.close();
    await b.close();
  });
});
