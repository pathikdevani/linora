// Wave 3 behaviour: bulk geometry ops through the session (ADR 0103: relative undo, chunking, rebases
// against concurrent writes), presence interest management (ADR 0203: follow, out-of-view cursors),
// busy resends of the refused batch only, subscribe retries, and RealtimeConnection.retryNow.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NodeKind, OpKind, Prop, ROOT_ID, makeNodeId, type NodeId, type Op } from '@linorahq/shared';
import { nKeysBetween } from '@linorahq/doc';
import { LocalHub } from '../src/local.ts';
import { BULK_CHUNK_IDS } from '../src/session.ts';
import { SimClock } from './support/clock.ts';
import { docs } from './support/server.ts';
import { PAGE, converged, makeClient, makeEnv, openLive, quiet, rect } from './support/net.ts';

function rects(s: { newId(): NodeId; commit(ops: Op[]): unknown }, n: number, x = 0): Float64Array {
  const ids: NodeId[] = [];
  const keys = nKeysBetween(null, null, n);
  const ops: Op[] = [];
  for (let i = 0; i < n; i++) {
    const id = s.newId();
    ids.push(id);
    ops.push({ k: OpKind.CREATE, id, kind: NodeKind.RECT, parent: ROOT_ID, key: keys[i], props: [{ p: Prop.X, v: x + i }, { p: Prop.Y, v: i }] });
  }
  s.commit(ops);
  return Float64Array.from(ids.sort((a, b) => a - b));
}

test('TRANSFORM: applied at once, converges, undo is the opposite move (relative), redo moves again', async () => {
  const env = makeEnv(() => 3);
  const a = await openLive(env, makeClient(env, { seed: 1 }));
  const b = await openLive(env, makeClient(env, { seed: 2 }));
  const ids = rects(a, 50, 100);
  assert.ok(await env.clock.settle(() => quiet([a, b]), 10_000, 5));
  a.commit([{ k: OpKind.TRANSFORM, ids, dx: 10, dy: -5 }], { label: 'Move' });
  assert.equal(a.doc.get(ids[0], Prop.X), 110, 'applied before the ACK');
  assert.ok(await env.clock.settle(() => quiet([a, b]), 10_000, 5));
  assert.equal(b.doc.get(ids[0], Prop.X), 110);
  // a peer moves the same nodes meanwhile: the undo takes back only our move
  b.commit([{ k: OpKind.TRANSFORM, ids: ids.subarray(0, 10), dx: 1000, dy: 0 }]);
  assert.ok(await env.clock.settle(() => quiet([a, b]), 10_000, 5));
  assert.ok(a.undo());
  assert.ok(await env.clock.settle(() => quiet([a, b]), 10_000, 5));
  assert.equal(a.doc.get(ids[0], Prop.X), 1100, 'our +10 undone, the peer\'s +1000 kept');
  assert.equal(a.doc.get(ids[20], Prop.X), 120);
  assert.equal(a.doc.get(ids[20], Prop.Y), 20);
  const undone = env.server.page(PAGE).journal.at(-1)!;
  assert.ok(undone.ops.length < 50 * 2 + 40, `the undo is one TRANSFORM (${undone.ops.length} B), not per-node SETs`);
  assert.ok(a.redo());
  assert.ok(await env.clock.settle(() => quiet([a, b]), 10_000, 5));
  assert.equal(b.doc.get(ids[20], Prop.X), 130);
  assert.ok(converged(env, [a, b]));
  assert.equal(a.stats.unexpectedRejections + b.stats.unexpectedRejections, 0);
});

test('a concurrent SET of x lands under our pending TRANSFORM (rebase); both replicas agree', async () => {
  const env = makeEnv(() => 2);
  const a = await openLive(env, makeClient(env, { seed: 3 }));
  const b = await openLive(env, makeClient(env, { seed: 4 }));
  const ids = rects(a, 3);
  assert.ok(await env.clock.settle(() => quiet([a, b]), 10_000, 5));
  // b's SET reaches the server first; a's move is still in flight
  b.commit([{ k: OpKind.SET, id: ids[1], props: [{ p: Prop.X, v: 500 }] }]);
  await env.clock.advance(1);
  a.commit([{ k: OpKind.TRANSFORM, ids, dx: 7, dy: 0 }]);
  assert.ok(await env.clock.settle(() => quiet([a, b]), 10_000, 5));
  assert.equal(a.doc.get(ids[1], Prop.X), 507);
  assert.equal(b.doc.get(ids[1], Prop.X), 507);
  assert.ok(converged(env, [a, b]));
  // and the other way round: our SET after our own pending TRANSFORM keeps the right shadow
  a.commit([{ k: OpKind.TRANSFORM, ids, dx: 1, dy: 1 }]);
  a.commit([{ k: OpKind.SET, id: ids[0], props: [{ p: Prop.X, v: 42 }] }]);
  b.commit([{ k: OpKind.TRANSFORM, ids: ids.subarray(0, 1), dx: 100, dy: 0 }]);
  assert.ok(await env.clock.settle(() => quiet([a, b]), 10_000, 5));
  assert.ok(converged(env, [a, b]));
  assert.equal(a.stats.unexpectedRejections + b.stats.unexpectedRejections + a.stats.mismatches + b.stats.mismatches, 0);
});

test('big bulk ops are split into id-range chunks at commit; the commit reports one verdict per op', async () => {
  const clock = new SimClock();
  const hub = new LocalHub({ docs, pageId: 'p', timers: clock });
  // a tiny message budget forces chunks of (8 KiB - 1 KiB) / 9 B = 796 ids for a TRANSFORM
  const a = hub.join({ maxMessageBytes: 8 * 1024 });
  const b = hub.join();
  await clock.settle(() => a.state === 'live' && b.state === 'live', 1000, 1);
  const n = 3000;
  const ids = rects(a, n);
  await clock.advance(100);
  const missing = makeNodeId(a.clientId, 9_000_000);
  const all = Float64Array.from([...ids, missing]);
  const res = a.commit([{ k: OpKind.TRANSFORM, ids: all, dx: 3, dy: 4 }, { k: OpKind.SET_GEOMETRY, ids, w: new Float32Array(n).fill(9) }]);
  assert.deepEqual(res.rejected, []);
  let acked: { rejected: unknown[] } | null = null;
  void res.acked.then((x) => (acked = x));
  assert.ok(await clock.settle(() => acked !== null, 10_000, 5));
  assert.deepEqual(acked!.rejected, [], 'the chunk holding only the missing id does not reject the op');
  assert.equal(b.doc.get(ids[n - 1], Prop.X), n - 1 + 3);
  assert.equal(b.doc.get(ids[0], Prop.W), 9);
  assert.ok(a.stats.batchesSent >= 4, `${a.stats.batchesSent} messages`);
  // undo moves every chunk back
  a.undo();
  await clock.advance(200);
  assert.equal(b.doc.get(ids[n - 1], Prop.X), n - 1);
  assert.equal(b.doc.get(ids[0], Prop.W), 0);
  assert.ok(BULK_CHUNK_IDS >= 65536);
  // an op whose every chunk misses is rejected once
  const gone = Float64Array.from({ length: 2000 }, (_, i) => makeNodeId(a.clientId, 8_000_000 + i));
  assert.deepEqual(a.commit([{ k: OpKind.TRANSFORM, ids: gone, dx: 1, dy: 1 }]).rejected, [{ index: 0, reason: 1 }]);
});

test('presence: follow is sent when it changes (never relayed) and resent after a reconnect', async () => {
  const env = makeEnv(() => 2);
  const a = await openLive(env, makeClient(env, { seed: 5 }));
  const b = await openLive(env, makeClient(env, { seed: 6 }));
  a.setPresence({ follow: b.clientId, cursor: { x: 1, y: 1 } });
  await env.clock.advance(120);
  assert.equal(env.server.follows.get(a.clientId), b.clientId);
  assert.ok(!('follow' in (env.server.page(PAGE).presence.get(a.clientId) ?? {})), 'the server never relays follow');
  const frames = env.server.stats.presenceFrames;
  a.setPresence({ follow: b.clientId });
  await env.clock.advance(120);
  assert.equal(env.server.stats.presenceFrames, frames, 'an unchanged follow sends nothing');
  env.server.drop([...env.server.conns].find((c) => c.clientId === a.clientId)!);
  env.server.follows.delete(a.clientId);
  assert.ok(await env.clock.settle(() => a.state === 'live', 60_000, 10));
  await env.clock.advance(120);
  assert.equal(env.server.follows.get(a.clientId), b.clientId, 'full state (follow included) resent after reconnect');
  a.setPresence({ follow: null });
  await env.clock.advance(120);
  assert.equal(env.server.follows.get(a.clientId), null);
});

test('presence: cursors outside the local viewport (+20%) are hidden unless followed; a pan hides stale ones', async () => {
  const env = makeEnv(() => 2);
  const a = await openLive(env, makeClient(env, { seed: 7 }));
  const b = await openLive(env, makeClient(env, { seed: 8 }));
  b.setPresence({ viewport: { x: 0, y: 0, w: 100, h: 100 } });
  a.setPresence({ cursor: { x: 50, y: 50 } });
  await env.clock.advance(120);
  assert.deepEqual(b.peers().get(a.clientId)?.cursor, { x: 50, y: 50 });
  a.setPresence({ cursor: { x: 115, y: 50 } }); // inside the 20% margin
  await env.clock.advance(120);
  assert.deepEqual(b.peers().get(a.clientId)?.cursor, { x: 115, y: 50 });
  a.setPresence({ cursor: { x: 400, y: 50 } }); // the server's last "exit" update lands outside
  await env.clock.advance(120);
  assert.equal(b.peers().get(a.clientId)?.cursor, null);
  b.setPresence({ follow: a.clientId });
  a.setPresence({ cursor: { x: 401, y: 50 } });
  await env.clock.advance(120);
  assert.deepEqual(b.peers().get(a.clientId)?.cursor, { x: 401, y: 50 }, 'the followed peer is always shown');
  b.setPresence({ follow: null });
  a.setPresence({ cursor: { x: 60, y: 60 } });
  await env.clock.advance(120);
  assert.deepEqual(b.peers().get(a.clientId)?.cursor, { x: 60, y: 60 });
  b.setPresence({ viewport: { x: 1000, y: 1000, w: 100, h: 100 } });
  assert.equal(b.peers().get(a.clientId)?.cursor, null, 'panning away hides the now stale cursor');
});

test('busy for j resends only j; the later batches go out after j is acked', async () => {
  const env = makeEnv(() => 40);
  const a = await openLive(env, makeClient(env, { seed: 9 }));
  // j is refused twice; the batches sent behind it are refused by the floor once
  env.server.busyBudget.set(a.clientId, 2);
  for (let i = 0; i < 6; i++) {
    a.commit([rect(a.newId(), ROOT_ID, [{ p: Prop.X, v: i }])]);
    await env.clock.advance(17);
  }
  assert.ok(await env.clock.settle(() => quiet([a]), 60_000, 5));
  assert.ok(converged(env, [a]));
  const seqs = env.server.page(PAGE).journal.filter((r) => r.client === a.clientId).map((r) => r.clientSeq);
  assert.deepEqual(seqs, [...seqs].sort((x, y) => x - y), 'committed in clientSeq order');
  // resend-all would answer busy for every batch behind j on the second refusal too
  const behind = seqs.length - 1;
  assert.ok(env.server.stats.busy <= behind + 2, `${env.server.stats.busy} busy answers for ${seqs.length} batches`);
});

test('a subscribe answered busy (catch-up failed) is retried after retryAfterMs', async () => {
  const env = makeEnv(() => 2);
  env.server.subscribeBusy = 2;
  const a = await openLive(env, makeClient(env, { seed: 10 }));
  assert.equal(a.state, 'live');
  assert.equal(env.server.subscribeBusy, 0);
  assert.ok(env.server.stats.subscribes >= 3);
});

test('RealtimeConnection.retryNow reconnects at once while offline, and is a no-op otherwise', async () => {
  const env = makeEnv(() => 2);
  const client = makeClient(env, { seed: 11 });
  const a = await openLive(env, client);
  client.retryNow(); // open: no-op
  assert.equal(client.state, 'open');
  // a long backoff (attempt counter high) after repeated failures
  (client.connection as unknown as { attempt: number }).attempt = 10;
  env.server.dropAll();
  await env.clock.advance(5);
  assert.equal(client.state, 'offline');
  const hellos = env.server.stats.hellos;
  client.retryNow();
  await env.clock.advance(20);
  assert.ok(env.server.stats.hellos > hellos, 'reconnected without waiting out the backoff');
  assert.ok(await env.clock.settle(() => a.state === 'live', 1000, 5));
  client.connection.close();
  client.retryNow();
  assert.equal(client.state, 'closed');
});
