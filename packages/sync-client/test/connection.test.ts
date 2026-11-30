// Connection-level behaviour (sync.md acceptance): reconnect resends dedupe, snapshot_stale recovery,
// presence <= 20 Hz, 64-in-flight backpressure, close codes, token reuse, and the RoomChannel used by MCP.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_INFLIGHT_BATCHES, OpKind, Prop, ROOT_ID } from '@linorahq/shared';
import type { FetchLike, FetchResponseLike } from '../src/env.ts';
import { PAGE, converged, makeClient, makeConnection, makeEnv, openLive, quiet, rect, simFetch } from './support/net.ts';

test('presence is merged and sent at most once per 50 ms (<= 20 Hz)', async () => {
  const env = makeEnv(() => 2);
  const a = await openLive(env, makeClient(env, { seed: 1 }));
  const b = await openLive(env, makeClient(env, { seed: 2 }));
  // a pointer at 120 Hz for 2 s
  for (let i = 0; i < 240; i++) {
    a.setPresence({ cursor: { x: i, y: i * 2 } });
    await env.clock.advance(1000 / 120);
  }
  await env.clock.advance(100);
  const log = env.server.presenceLog.get(a.clientId) ?? [];
  assert.ok(log.length >= 30 && log.length <= 42, `sent ${log.length} frames in 2 s`);
  let minGap = Infinity;
  for (let i = 1; i < log.length; i++) minGap = Math.min(minGap, log[i] - log[i - 1]);
  assert.ok(minGap >= 49, `frames ${minGap} ms apart`);
  assert.deepEqual(b.peers().get(a.clientId)?.cursor, { x: 239, y: 478 }, 'the latest cursor wins');
  // selection only when it changes
  a.setPresence({ selection: { mode: 'ids', ids: [7, 3] } });
  await env.clock.advance(200);
  const before = env.server.stats.presenceFrames;
  a.setPresence({ selection: { mode: 'ids', ids: [7, 3] } });
  await env.clock.advance(200);
  assert.equal(env.server.stats.presenceFrames, before, 'an unchanged selection sends nothing');
});

test('64 batches in flight, then backpressure into one batch', async () => {
  const env = makeEnv(() => 5);
  const a = await openLive(env, makeClient(env));
  // a slow link: no ACK comes back while the user keeps editing
  env.server.latency = () => 3000;
  const ids: number[] = [];
  for (let i = 0; i < 100; i++) {
    const id = a.newId();
    ids.push(id);
    a.commit([rect(id, ROOT_ID, [{ p: Prop.X, v: i }])]);
    await env.clock.advance(17); // one batch per frame
  }
  assert.ok(a.stats.batchesSent <= MAX_INFLIGHT_BATCHES, `sent ${a.stats.batchesSent} before any ACK`);
  assert.ok(await env.clock.settle(() => quiet([a]), 20_000, 5));
  assert.ok(converged(env, [a]));
  assert.ok(a.stats.batchesSent < 100, 'queued ops coalesced into fewer batches while blocked');
});

test('reconnect resends unacked batches with their clientSeq; committed ones settle from the tail', async () => {
  const env = makeEnv(() => 10);
  const a = await openLive(env, makeClient(env, { seed: 3 }));
  const b = await openLive(env, makeClient(env, { seed: 4 }));
  for (let i = 0; i < 5; i++) a.commit([rect(a.newId(), ROOT_ID, [{ p: Prop.X, v: i }])]);
  // the batch is flushed at once and reaches the server after 10 ms; the socket dies before the ACK (20 ms)
  await env.clock.advance(15);
  for (const c of [...env.server.conns]) if (c.clientId === a.clientId) env.server.drop(c);
  a.commit([rect(a.newId())]);
  assert.ok(await env.clock.settle(() => quiet([a, b]), 60_000, 5), 'reconnected and settled');
  assert.ok(converged(env, [a, b]));
  assert.equal(a.stats.mismatches, 0);
  assert.equal(a.stats.tailResolved, 1, 'the committed batch was recognised in the catch-up tail');
  assert.equal(env.server.page(PAGE).journal.filter((r) => r.client === a.clientId).length, 2, 'nothing applied twice');
});

test('a dedupe ACK settles a batch the tail did not show', async () => {
  const env = makeEnv(() => 10);
  const a = await openLive(env, makeClient(env, { seed: 5 }));
  // a fully rejected batch is not journaled, so only the dedupe ACK can settle it after a reconnect
  a.commit([rect(a.newId())]);
  await env.clock.settle(() => quiet([a]), 5000, 5);
  const ghost = a.newId();
  const res = a.commit([{ k: OpKind.SET, id: ghost, props: [{ p: Prop.X, v: 1 }] }]);
  assert.equal(res.rejected.length, 1, 'refused locally, never sent');
  const n = a.newId();
  a.commit([rect(n)]);
  await env.clock.advance(29);
  for (const c of [...env.server.conns]) if (c.clientId === a.clientId) env.server.drop(c);
  assert.ok(await env.clock.settle(() => quiet([a]), 60_000, 5));
  assert.ok(converged(env, [a]));
  assert.ok(a.doc.has(n));
});

test('snapshot_stale reloads the page and re-applies pending edits', async () => {
  const env = makeEnv(() => 5);
  const a = await openLive(env, makeClient(env, { seed: 6 }));
  const b = await openLive(env, makeClient(env, { seed: 7 }));
  const n = a.newId();
  a.commit([rect(n, ROOT_ID, [{ p: Prop.X, v: 1 }])]);
  await env.clock.settle(() => quiet([a, b]), 5000, 5);
  // A goes offline; B keeps editing and the journal is compacted past A's position
  for (const c of [...env.server.conns]) if (c.clientId === a.clientId) env.server.drop(c);
  await env.clock.advance(20);
  for (let i = 0; i < 10; i++) b.commit([{ k: OpKind.SET, id: n, props: [{ p: Prop.Y, v: i }] }]);
  await env.clock.settle(() => quiet([b]), 5000, 5);
  env.server.trim(PAGE, env.server.page(PAGE).seq);
  a.commit([{ k: OpKind.SET, id: n, props: [{ p: Prop.W, v: 77 }] }]);
  const reloads: unknown[] = [];
  a.onReload((d) => reloads.push(d));
  assert.ok(await env.clock.settle(() => quiet([a, b]), 60_000, 5));
  assert.equal(reloads.length, 1);
  assert.equal(a.stats.reloads, 1);
  assert.ok(converged(env, [a, b]));
  assert.equal(a.doc.get(n, Prop.W), 77, 'the offline edit survived the reload');
  assert.equal(a.doc.get(n, Prop.Y), 9);
});

/**
 * A browser HTTP cache holding snapshots served by an older server with `Cache-Control: immutable`: it answers
 * from the stored copy unless the request asks to revalidate (no-cache / no-store / reload).
 */
function immutableBrowserCache(inner: FetchLike): FetchLike & { hits: number } {
  const kept = new Map<string, FetchResponseLike>();
  const f = async (url: string, init?: Parameters<FetchLike>[1]) => {
    const hit = kept.get(url);
    if (hit && !['no-cache', 'no-store', 'reload'].includes(init?.cache ?? 'default')) {
      f.hits++;
      return hit;
    }
    const res = await inner(url, init);
    const body = await res.arrayBuffer();
    const copy: FetchResponseLike = { ok: res.ok, status: res.status, headers: res.headers, arrayBuffer: async () => body.slice(0) };
    kept.set(url, copy);
    return copy;
  };
  f.hits = 0;
  return f;
}

test('reopening a page loads the newest snapshot even when the browser kept an old one (ADR 0311)', async () => {
  const env = makeEnv(() => 2);
  const cache = immutableBrowserCache(simFetch(env.server));
  const a = await openLive(env, makeClient(env, { seed: 11, fetch: cache }));
  const b = await openLive(env, makeClient(env, { seed: 12 }));
  for (let i = 0; i < 20; i++) b.commit([rect(b.newId(), ROOT_ID, [{ p: Prop.X, v: i }])]);
  await env.clock.settle(() => quiet([a, b]), 5000, 5);
  // compacted, and the journal before the new snapshot is gone
  const head = env.server.page(PAGE).seq;
  env.server.trim(PAGE, head);
  a.close();
  // the tab reloads: same browser cache, new client
  const c = await openLive(env, makeClient(env, { seed: 13, fetch: cache }));
  assert.equal(cache.hits, 0, 'the old snapshot was not reused without revalidation');
  assert.equal(c.stats.reloads, 0, 'no SNAPSHOT_STALE round trip');
  assert.ok(converged(env, [b, c]));
});

test('busy keeps batches pending and resends from the refused clientSeq in order', async () => {
  const env = makeEnv(() => 5);
  const a = await openLive(env, makeClient(env, { seed: 8 }));
  env.server.busyBudget.set(a.clientId, 1);
  for (let i = 0; i < 6; i++) {
    a.commit([rect(a.newId(), ROOT_ID, [{ p: Prop.X, v: i }])]);
    await env.clock.advance(17);
  }
  assert.ok(await env.clock.settle(() => quiet([a]), 30_000, 5));
  assert.ok(env.server.stats.busy >= 1);
  assert.ok(converged(env, [a]));
  const seqs = env.server.page(PAGE).journal.filter((r) => r.client === a.clientId).map((r) => r.clientSeq);
  assert.deepEqual(seqs, [...seqs].sort((x, y) => x - y), 'committed in clientSeq order');
});

test('close codes: 4001 refreshes the token, 4009 is fatal', async () => {
  const env = makeEnv(() => 2);
  const calls = { n: 0 };
  const client = makeClient(env, { tokenCalls: calls });
  const a = await openLive(env, client);
  assert.equal(calls.n, 1);
  // a plain drop reuses the cached token
  for (const c of [...env.server.conns]) env.server.drop(c);
  await env.clock.settle(() => a.state === 'live' && env.server.conns.size === 1, 60_000, 5);
  assert.equal(calls.n, 1, 'reconnect reused the token');
  // 4001: token revoked
  for (const c of [...env.server.conns]) env.server.drop(c, 4001);
  await env.clock.settle(() => a.state === 'live' && env.server.conns.size === 1, 60_000, 5);
  assert.equal(calls.n, 2, 'a fresh token after 4001');
  const fatal: string[] = [];
  client.onFatal((code) => fatal.push(code));
  for (const c of [...env.server.conns]) env.server.drop(c, 4009);
  await env.clock.advance(100);
  assert.deepEqual(fatal, ['version_mismatch']);
  assert.equal(a.state, 'closed');
  assert.equal(client.state, 'closed');
});

test('RoomChannel (MCP): send resolves with server verdicts, presence and broadcasts flow', async () => {
  const env = makeEnv(() => 3);
  const human = await openLive(env, makeClient(env, { seed: 9 }));
  const conn = makeConnection(env, 10);
  let welcomed = false;
  void conn.connect().then(() => (welcomed = true));
  await env.clock.settle(() => welcomed, 5000, 1);
  const seen: number[] = [];
  let ch: import('../src/connection.ts').RoomChannel | null = null;
  void conn.openRoom(PAGE, { sinceSeq: 0, events: { broadcast: (seq) => seen.push(seq) } }).then((c) => (ch = c));
  await env.clock.settle(() => ch !== null, 5000, 1);
  const id = conn.newId();
  let res: { seq: number; rejected: unknown[] } | null = null;
  void ch!.send([rect(id, ROOT_ID, [{ p: Prop.X, v: 5 }]), { k: OpKind.SET, id: id + 999, props: [{ p: Prop.X, v: 1 }] }]).then((r) => (res = r));
  await env.clock.settle(() => res !== null, 5000, 1);
  assert.ok(res!.seq > 0);
  assert.deepEqual(res!.rejected, [{ index: 1, reason: 1 }]);
  await env.clock.settle(() => human.doc.has(id), 5000, 1);
  ch!.setPresence({ cursor: { x: 1, y: 2 }, tool: 11 });
  await env.clock.settle(() => human.peers().get(conn.clientId)?.tool === 11, 5000, 1);
  human.commit([rect(human.newId())]);
  await env.clock.settle(() => seen.length > 0, 5000, 1);
  assert.equal(seen.length, 1);
  ch!.close();
  conn.close();
});
