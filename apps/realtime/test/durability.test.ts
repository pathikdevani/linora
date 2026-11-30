// Durability and ordering under failure: dedupe of resent batches, ACK only after the journal commit, busy
// backpressure with the retry floor, rate limiting with the retry floor, graceful drain.

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { DOC_RULES_VERSION, MsgTag, NodeKind, OpKind, PROTOCOL_VERSION, Prop, Reject, ROOT_ID, makeNodeId, type Op } from '@linorahq/shared';
import { databaseUnavailable } from '@linorahq/server-common/testing';
import postgres from 'postgres';
import { Client, connect, mintToken, seedTenant, sleep, startHarness, type Harness, type Tenant, key } from './helpers.ts';

const skip = await databaseUnavailable();
const rect = (client: number, n: number): Op => ({ k: OpKind.CREATE, id: makeNodeId(client, n), kind: NodeKind.RECT, parent: ROOT_ID, key: key(n), props: [] });
const setX = (id: number, x: number): Op => ({ k: OpKind.SET, id, props: [{ p: Prop.X, v: x }] });

describe('dedupe and backpressure', { skip: skip ?? false }, () => {
  let h: Harness;

  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h?.close();
  });

  const rows = async (t: Tenant) => (await h.db.sql<{ client_seq: string; seq: string }[]>`select client_seq, seq from page_ops where page_id = ${t.pageId} order by seq`).map((r) => [Number(r.client_seq), Number(r.seq)]);

  test('resend after reconnect returns the original ACK (seq + exact rejections) and is journaled once', async () => {
    const t = await seedTenant(h.db, 'editor');
    const a = await connect(h, t);
    const { room } = await a.subscribe(t.pageId);
    const batch1 = [rect(a.clientId, 1), setX(makeNodeId(a.clientId, 50), 1)];
    a.sendOps(room, 1, batch1);
    const ack1 = await a.ack(room, 1);
    a.sendOps(room, 2, [setX(makeNodeId(a.clientId, 60), 1)]); // fully rejected
    const ack2 = await a.ack(room, 2);
    assert.equal(ack2.seq, 0);
    const grant = a.clientGrant;
    await a.close();
    const b = await Client.connect(h.url(t.fileId), mintToken(h.ring, t));
    await b.hello({ clientGrant: grant });
    const r = await b.subscribe(t.pageId, 0, { pendingFromClientSeq: 1 });
    // own committed batch streamed as BROADCAST with our clientId
    const tail = await b.bin(MsgTag.BROADCAST);
    assert.equal(tail.client, b.clientId);
    b.sendOps(r.room, 1, batch1);
    b.sendOps(r.room, 2, [setX(makeNodeId(b.clientId, 60), 1)]);
    b.sendOps(r.room, 3, [setX(makeNodeId(b.clientId, 1), 7)]);
    const d1 = await b.ack(r.room, 1);
    assert.deepEqual([d1.seq, d1.rejected], [ack1.seq, ack1.rejected]);
    const d2 = await b.ack(r.room, 2);
    assert.deepEqual([d2.seq, d2.rejected], [0, [{ index: 0, reason: Reject.NODE_MISSING }]]);
    const a3 = await b.ack(r.room, 3);
    assert.equal(a3.seq, ack1.seq + 1);
    // a clean ACK is answered from the compact (clientSeq, seq) ring
    b.sendOps(r.room, 3, [setX(makeNodeId(b.clientId, 1), 7)]);
    const d3 = await b.ack(r.room, 3);
    assert.deepEqual([d3.seq, d3.rejected], [a3.seq, []]);
    assert.deepEqual(await rows(t), [
      [1, 1],
      [3, 2],
    ]);
    await b.close();
  });

  test('busy while the journal is blocked: no ACK before commit, later batches refused until the busy one is resent', async () => {
    const t = await seedTenant(h.db, 'editor');
    const a = await connect(h, t);
    const { room } = await a.subscribe(t.pageId);
    a.sendOps(room, 1, [rect(a.clientId, 1)]);
    await a.ack(room, 1); // index loaded, room warm
    const locker = postgres(h.db.url, { max: 1, onnotice: false });
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const locked = new Promise<void>((resolve) => {
      void locker.begin(async (tx) => {
        await tx`lock table page_ops in access exclusive mode`;
        resolve();
        await released;
      });
    });
    await locked;
    a.sendOps(room, 2, [rect(a.clientId, 2)]);
    await a.none((m) => m.kind === 'bin' && m.msg.tag === MsgTag.ACK, 300); // not durable -> no ACK
    a.sendOps(room, 3, [rect(a.clientId, 3)]);
    const busy = await a.text('error');
    assert.equal(busy.code, 'busy');
    assert.equal(busy.clientSeq, 3);
    assert.ok(busy.retryAfterMs > 0);
    a.sendOps(room, 4, [rect(a.clientId, 4)]);
    const floor = await a.text('error');
    assert.equal(floor.code, 'busy');
    assert.equal(floor.clientSeq, 4, 'batches after a refused one are refused too');
    release();
    await locker.end();
    const ack2 = await a.ack(room, 2, 5000);
    assert.equal(ack2.seq, 2);
    // resend the refused batch alone (it is the floor probe, ADR 0204), the rest once it is answered
    a.sendOps(room, 3, [rect(a.clientId, 3)]);
    assert.equal((await a.ack(room, 3)).seq, 3);
    a.sendOps(room, 4, [rect(a.clientId, 4)]);
    assert.equal((await a.ack(room, 4)).seq, 4);
    assert.deepEqual(await rows(t), [
      [1, 1],
      [2, 2],
      [3, 3],
      [4, 4],
    ]);
    await a.close();
  });

  test('rate_limited sets the same floor at the gateway: nothing after j is committed until j is resent', async () => {
    const t = await seedTenant(h.db, 'editor');
    const a = await connect(h, t);
    const { room } = await a.subscribe(t.pageId);
    const N = 90; // above the op burst (max(OPS_MSGS_PER_SEC, MAX_INFLIGHT_BATCHES) = 64) in one burst
    for (let i = 1; i <= N; i++) a.sendOps(room, i, [rect(a.clientId, i)]);
    const outcome = new Map<number, string>();
    while (outcome.size < N) {
      const m = await a.next((x) => (x.kind === 'bin' && x.msg.tag === MsgTag.ACK) || (x.kind === 'text' && x.msg.type === 'error'));
      if (m.kind === 'bin' && m.msg.tag === MsgTag.ACK) outcome.set(m.msg.clientSeq, 'ack');
      else if (m.kind === 'text') outcome.set(m.msg.clientSeq, m.msg.code);
    }
    const firstLimited = [...outcome.entries()].filter(([, v]) => v === 'rate_limited').map(([k]) => k).sort((x, y) => x - y)[0];
    assert.ok(firstLimited > 1 && firstLimited <= N);
    for (const [k, v] of outcome) assert.equal(v, k < firstLimited ? 'ack' : 'rate_limited', `clientSeq ${k}`);
    await sleep(1100);
    // j alone first (the floor probe), then the rest in order once j is ACKed (ADR 0204)
    a.sendOps(room, firstLimited, [rect(a.clientId, firstLimited)]);
    assert.ok((await a.ack(room, firstLimited)).seq > 0);
    for (let i = firstLimited + 1; i < firstLimited + 5; i++) a.sendOps(room, i, [rect(a.clientId, i)]);
    for (let i = firstLimited + 1; i < firstLimited + 5; i++) assert.ok((await a.ack(room, i)).seq > 0);
    const r = await rows(t);
    assert.deepEqual(r.map(([cs]) => cs), Array.from({ length: firstLimited + 4 }, (_, i) => i + 1), 'journal holds clientSeqs in order without gaps');
    await a.close();
  });

  test('a resend while the original is still committing gets the ACK once it commits', async () => {
    const t = await seedTenant(h.db, 'editor');
    const a = await connect(h, t);
    const { room } = await a.subscribe(t.pageId);
    a.sendOps(room, 1, [rect(a.clientId, 1)]);
    await a.ack(room, 1);
    const locker = postgres(h.db.url, { max: 1, onnotice: false });
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    await new Promise<void>((resolve) => {
      void locker.begin(async (tx) => {
        await tx`lock table page_ops in access exclusive mode`;
        resolve();
        await released;
      });
    });
    a.sendOps(room, 2, [rect(a.clientId, 2)]);
    await sleep(50);
    const grant = a.clientGrant;
    await a.close(); // the original ACK goes nowhere
    const b = await Client.connect(h.url(t.fileId), mintToken(h.ring, t));
    await b.hello({ clientGrant: grant });
    const r = await b.subscribe(t.pageId, 1);
    b.sendOps(r.room, 2, [rect(b.clientId, 2)]);
    await sleep(100);
    release();
    await locker.end();
    const ack = await b.ack(r.room, 2, 5000);
    assert.equal(ack.seq, 2);
    assert.equal((await rows(t)).length, 2);
    await b.close();
  });
});

describe('commit connection', { skip: skip ?? false }, () => {
  test('clientId blocks and the pages update queue behind an in-flight COPY instead of failing (COPY_IN_PROGRESS)', async () => {
    const h = await startHarness({ owners: 1 }); // every file on the same owner, so they share its commit connection
    const locker = postgres(h.db.url, { max: 1, onnotice: false });
    let release: () => void = () => {};
    try {
      const t = await seedTenant(h.db, 'editor');
      const a = await connect(h, t);
      const { room } = await a.subscribe(t.pageId);
      a.sendOps(room, 1, [rect(a.clientId, 1)]);
      await a.ack(room, 1);
      const released = new Promise<void>((r) => (release = r));
      await new Promise<void>((resolve) => {
        void locker.begin(async (tx) => {
          await tx`lock table page_ops in access exclusive mode`;
          resolve();
          await released;
        });
      });
      a.sendOps(room, 2, [rect(a.clientId, 2)]); // COPY now in flight on the commit connection, blocked
      await sleep(100);
      // a new file needs a fresh clientId block: an UPDATE on the same connection
      const other = await seedTenant(h.db, 'editor');
      const b = await Client.connect(h.url(other.fileId), mintToken(h.ring, other));
      b.sendJson({ type: 'hello', protocol: PROTOCOL_VERSION, rulesVersion: DOC_RULES_VERSION, client: { name: 'b', kind: 'human', version: '0' } });
      await sleep(1500); // also spans a pages-update cycle while the COPY is blocked
      assert.equal(b.inbox.some((m) => m.kind === 'text' && m.msg.type === 'error'), false, 'no allocation error');
      release();
      const w = await b.text('welcome', 5000);
      assert.ok(w.clientId > 0);
      assert.equal((await a.ack(room, 2, 5000)).seq, 2);
      // the batched pages update lands too
      const deadline = Date.now() + 4000;
      let head = 0;
      while (Date.now() < deadline && head < 2) {
        await sleep(200);
        head = Number((await h.db.sql<{ h: string }[]>`select head_seq as h from pages where id = ${t.pageId}`)[0].h);
      }
      assert.equal(head, 2, 'pages.head_seq updated after the blocked COPY');
      await a.close();
      await b.close();
    } finally {
      release(); // never leave the lock held (a failed assertion would hang locker.end)
      await locker.end();
      await h.close();
    }
  });

  test('the batched pages update counts accepted DELETE ops in tail_deletes, never rejected ones (ADR 0312)', async () => {
    const h = await startHarness({ owners: 1 });
    try {
      const t = await seedTenant(h.db, 'editor');
      const a = await connect(h, t);
      const { room } = await a.subscribe(t.pageId);
      a.sendOps(room, 1, [rect(a.clientId, 1), rect(a.clientId, 2), rect(a.clientId, 3)]);
      await a.ack(room, 1);
      // one accepted DELETE of two roots, one rejected DELETE (missing id), one SET
      a.sendOps(room, 2, [{ k: OpKind.DELETE, ids: [makeNodeId(a.clientId, 1), makeNodeId(a.clientId, 2)] }, { k: OpKind.DELETE, ids: [makeNodeId(a.clientId, 99)] }, setX(makeNodeId(a.clientId, 3), 5)]);
      const ack = await a.ack(room, 2);
      assert.deepEqual(ack.rejected, [{ index: 1, reason: Reject.NODE_MISSING }]);
      a.sendOps(room, 3, [{ k: OpKind.DELETE, ids: [makeNodeId(a.clientId, 3)] }]);
      await a.ack(room, 3);
      const deadline = Date.now() + 4000;
      let row = { head: 0, ops: 0, deletes: 0 };
      while (Date.now() < deadline && row.head < 3) {
        await sleep(200);
        [row] = await h.db.sql<{ head: number; ops: number; deletes: number }[]>`select head_seq::float8 as head, tail_ops as ops, tail_deletes as deletes from pages where id = ${t.pageId}`;
      }
      assert.deepEqual(row, { head: 3, ops: 6, deletes: 2 }, '3 creates + 2 accepted ops + 1 delete; the rejected DELETE is not counted');
      await a.close();
    } finally {
      await h.close();
    }
  });
});

describe('drain', { skip: skip ?? false }, () => {
  test('close(): in-flight batches are committed and ACKed, then going_away with jittered retryAfterMs and code 4010', async () => {
    const h = await startHarness();
    const t = await seedTenant(h.db, 'editor');
    const a = await connect(h, t);
    const { room } = await a.subscribe(t.pageId);
    a.sendOps(room, 1, [rect(a.clientId, 1)]);
    await a.ack(room, 1);
    for (let i = 2; i <= 10; i++) a.sendOps(room, i, [rect(a.clientId, i)]);
    await sleep(5);
    await h.server.close();
    const acks = a.inbox.filter((m) => m.kind === 'bin' && m.msg.tag === MsgTag.ACK).length;
    const [{ n }] = await h.db.sql<{ n: string }[]>`select count(*) as n from page_ops where page_id = ${t.pageId}`;
    assert.equal(acks + 1, Number(n), 'every journaled batch was ACKed; unacked ones stay with the client');
    const ga = a.inbox.find((m) => m.kind === 'text' && m.msg.type === 'error' && m.msg.code === 'going_away') as { msg: Record<string, any> } | undefined;
    assert.ok(ga && ga.msg.fatal === true && ga.msg.retryAfterMs >= 0 && ga.msg.retryAfterMs < 60_000);
    await sleep(50);
    assert.equal(a.closed?.code, 4010);
    await h.db.drop();
  });
});
