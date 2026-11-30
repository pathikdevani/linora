// End-to-end op pipeline over real sockets: auth -> role/scope -> ScanBatch -> StructIndex -> seq -> journal
// -> ACK + BROADCAST. Includes the rejection paths and ordering guarantees the sync client relies on.

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { MsgTag, NodeKind, OpKind, Prop, Reject, ROOT_ID, makeNodeId, type Op } from '@linorahq/shared';
import { databaseUnavailable } from '@linorahq/server-common/testing';
import { addMember, connect, seedTenant, startHarness, type Harness, type Tenant, key } from './helpers.ts';

const skip = await databaseUnavailable();

const rect = (client: number, n: number, x = 0, parent = ROOT_ID): Op => ({
  k: OpKind.CREATE,
  id: makeNodeId(client, n),
  kind: NodeKind.RECT,
  parent,
  key: key(n),
  props: [
    { p: Prop.X, v: x },
    { p: Prop.W, v: 10 },
    { p: Prop.H, v: 10 },
  ],
});
const setX = (id: number, x: number): Op => ({ k: OpKind.SET, id, props: [{ p: Prop.X, v: x }] });

describe('op pipeline', { skip: skip ?? false }, () => {
  let h: Harness;
  let t: Tenant;

  before(async () => {
    h = await startHarness();
    t = await seedTenant(h.db, 'editor');
  });
  after(async () => {
    await h?.close();
  });

  test('accepted batch: ACK after commit to the author, BROADCAST to the others, journal row written', async () => {
    const a = await connect(h, t);
    const b = await connect(h, await addMember(h.db, t, 'viewer'), { role: 'viewer' });
    const { room } = await a.subscribe(t.pageId);
    const rb = await b.subscribe(t.pageId);
    assert.equal(rb.room, room, 'one room number per page for every subscriber');
    a.sendOps(room, 1, [rect(a.clientId, 1, 5), rect(a.clientId, 2, 6)]);
    const ack = await a.ack(room, 1);
    assert.equal(ack.seq, 1);
    assert.deepEqual(ack.rejected, []);
    const bc = await b.bin(MsgTag.BROADCAST);
    assert.equal(bc.seq, 1);
    assert.equal(bc.client, a.clientId);
    assert.equal(bc.ops.length, 2);
    await a.none((m) => m.kind === 'bin' && m.msg.tag === MsgTag.BROADCAST);
    const rows = await h.db.sql<{ seq: string; client_id: string; client_seq: string; rules_version: number }[]>`select seq, client_id, client_seq, rules_version from page_ops where page_id = ${t.pageId}`;
    assert.equal(rows.length, 1);
    assert.equal(Number(rows[0].client_id), a.clientId);
    assert.equal(Number(rows[0].client_seq), 1);
    await a.close();
    await b.close();
  });

  test('per-op rejections: stateless and structural verdicts in the ACK; only accepted ops journaled and broadcast', async () => {
    const t2 = await seedTenant(h.db, 'editor');
    const a = await connect(h, t2);
    const b = await connect(h, t2);
    const { room } = await a.subscribe(t2.pageId);
    await b.subscribe(t2.pageId);
    const foreign = rect(a.clientId + 1, 1);
    const missingParent = rect(a.clientId, 3, 0, makeNodeId(a.clientId, 999));
    const badValue: Op = { k: OpKind.SET, id: makeNodeId(a.clientId, 1), props: [{ p: Prop.X, v: Number.NaN }] };
    const missingNode = setX(makeNodeId(a.clientId, 777), 1);
    const deleteRoot: Op = { k: OpKind.DELETE, ids: [ROOT_ID] };
    a.sendOps(room, 1, [rect(a.clientId, 1), foreign, missingParent, badValue, missingNode, deleteRoot, setX(makeNodeId(a.clientId, 1), 42)]);
    const ack = await a.ack(room, 1);
    assert.equal(ack.seq > 0, true);
    assert.deepEqual(ack.rejected, [
      { index: 1, reason: Reject.FOREIGN_ID },
      { index: 2, reason: Reject.PARENT_MISSING },
      { index: 3, reason: Reject.BAD_VALUE },
      { index: 4, reason: Reject.NODE_MISSING },
      { index: 5, reason: Reject.ROOT_IMMUTABLE },
    ]);
    const bc = await b.bin(MsgTag.BROADCAST);
    assert.equal(bc.ops.length, 2);
    assert.equal(bc.ops[0].k, OpKind.CREATE);
    assert.equal(bc.ops[1].k, OpKind.SET);
    // all rejected: seq 0, nothing journaled or broadcast
    a.sendOps(room, 2, [missingNode]);
    const ack2 = await a.ack(room, 2);
    assert.equal(ack2.seq, 0);
    assert.deepEqual(ack2.rejected, [{ index: 0, reason: Reject.NODE_MISSING }]);
    await b.none((m) => m.kind === 'bin' && m.msg.tag === MsgTag.BROADCAST);
    const [{ n }] = await h.db.sql<{ n: string }[]>`select count(*) as n from page_ops where page_id = ${t2.pageId}`;
    assert.equal(Number(n), 1);
    await a.close();
    await b.close();
  });

  test('structure is enforced across batches: cycle, bad parent kind, deleted nodes', async () => {
    const t3 = await seedTenant(h.db, 'editor');
    const a = await connect(h, t3);
    const { room } = await a.subscribe(t3.pageId);
    const c = a.clientId;
    const frame = (n: number, parent = ROOT_ID): Op => ({ k: OpKind.CREATE, id: makeNodeId(c, n), kind: NodeKind.FRAME, parent, key: key(1000 + n), props: [] });
    a.sendOps(room, 1, [frame(1), frame(2, makeNodeId(c, 1)), rect(c, 3, 0, makeNodeId(c, 2))]);
    assert.deepEqual((await a.ack(room, 1)).rejected, []);
    const reparent = (id: number, parent: number): Op => ({ k: OpKind.SET, id, props: [{ p: Prop.PARENT_INDEX, v: { parent, key: 'b00' } }] });
    a.sendOps(room, 2, [reparent(makeNodeId(c, 1), makeNodeId(c, 2)), rect(c, 4, 0, makeNodeId(c, 3))]);
    assert.deepEqual((await a.ack(room, 2)).rejected, [
      { index: 0, reason: Reject.CYCLE },
      { index: 1, reason: Reject.BAD_PARENT },
    ]);
    a.sendOps(room, 3, [{ k: OpKind.DELETE, ids: [makeNodeId(c, 1)] }, setX(makeNodeId(c, 3), 9), rect(c, 3)]);
    const ack = await a.ack(room, 3);
    // deleting the frame kills its subtree: editing a descendant fails; re-creating a deleted id is allowed (undo)
    assert.deepEqual(ack.rejected, [{ index: 1, reason: Reject.NODE_MISSING }]);
    await a.close();
  });

  test('viewers and read-only PAT scopes get read_only; nothing is sequenced', async () => {
    const t4 = await seedTenant(h.db, 'editor');
    const viewer = await connect(h, await addMember(h.db, t4, 'viewer'), { role: 'viewer' });
    const pat = await connect(h, t4, { scp: ['files:read'], kind: 'agent' });
    const r1 = await viewer.subscribe(t4.pageId);
    const r2 = await pat.subscribe(t4.pageId);
    viewer.sendOps(r1.room, 1, [rect(viewer.clientId, 1)]);
    pat.sendOps(r2.room, 1, [rect(pat.clientId, 1)]);
    for (const c of [viewer, pat]) {
      const e = await c.text('error');
      assert.equal(e.code, 'read_only');
      assert.equal(e.clientSeq, 1);
      assert.equal(e.fatal, false);
    }
    await assert.rejects(pat.subscribe(t4.pageId, 0, { mode: 'write' }), /read_only/);
    const [{ n }] = await h.db.sql<{ n: string }[]>`select count(*) as n from page_ops where page_id = ${t4.pageId}`;
    assert.equal(Number(n), 0);
    await viewer.close();
    await pat.close();
  });

  test('malformed frames: protocol_error with clientSeq, the socket stays usable', async () => {
    const t5 = await seedTenant(h.db, 'editor');
    const a = await connect(h, t5);
    const { room } = await a.subscribe(t5.pageId);
    // OPS header ok, op list truncated
    a.ws.send(new Uint8Array([MsgTag.OPS, room & 0x7f | (room > 127 ? 0x80 : 0), ...(room > 127 ? [room >> 7] : []), 1, 5, OpKind.SET]));
    const e = await a.text('error');
    assert.equal(e.code, 'protocol_error');
    assert.equal(e.clientSeq, 1);
    a.ws.send(new Uint8Array([0x7e]));
    assert.equal((await a.text('error')).code, 'protocol_error');
    a.sendJson({ type: 'nope' });
    assert.equal((await a.text('error')).code, 'protocol_error');
    a.sendOps(room, 2, [rect(a.clientId, 1)]);
    assert.equal((await a.ack(room, 2)).seq, 1);
    // ops for a room this socket did not subscribe
    a.sendOps(room + 1000, 3, [rect(a.clientId, 2)]);
    assert.equal((await a.text('error')).code, 'not_found');
    await a.close();
  });

  test('ordering: ACKs in clientSeq order, ACK/BROADCAST ascending seq per room, author never gets its own BROADCAST', async () => {
    const t6 = await seedTenant(h.db, 'editor');
    const a = await connect(h, t6);
    const b = await connect(h, t6);
    const { room } = await a.subscribe(t6.pageId);
    await b.subscribe(t6.pageId);
    const N = 40;
    for (let i = 1; i <= N; i++) {
      a.sendOps(room, i, [i % 7 === 0 ? setX(makeNodeId(a.clientId, 99999), 1) : rect(a.clientId, i)]);
      b.sendOps(room, i, [rect(b.clientId, i)]);
    }
    for (const c of [a, b]) {
      let lastSeq = 0;
      let lastClientSeq = 0;
      let acks = 0;
      while (acks < N) {
        const m = await c.next((x) => x.kind === 'bin' && (x.msg.tag === MsgTag.ACK || x.msg.tag === MsgTag.BROADCAST));
        if (m.kind !== 'bin') continue;
        if (m.msg.tag === MsgTag.ACK) {
          assert.ok(m.msg.clientSeq > lastClientSeq, 'ACKs arrive in clientSeq order');
          lastClientSeq = m.msg.clientSeq;
          acks++;
          if (m.msg.seq === 0) continue;
          assert.ok(m.msg.seq > lastSeq, `ACK seq ${m.msg.seq} after ${lastSeq}`);
          lastSeq = m.msg.seq;
        } else if (m.msg.tag === MsgTag.BROADCAST) {
          assert.notEqual(m.msg.client, c.clientId, 'no BROADCAST of own batch');
          assert.ok(m.msg.seq > lastSeq, `BROADCAST seq ${m.msg.seq} after ${lastSeq}`);
          lastSeq = m.msg.seq;
        }
      }
    }
    await a.close();
    await b.close();
  });
});
