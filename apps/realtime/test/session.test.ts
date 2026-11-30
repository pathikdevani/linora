// Upgrade authentication, hello/welcome, clientId allocation and grants, service subscribers, writer mode,
// connection caps, file events.

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { DOC_RULES_VERSION, MsgTag, NodeKind, OpKind, PROTOCOL_VERSION, ROOT_ID, USER_CONNECTIONS, makeNodeId, type Op } from '@linorahq/shared';
import { databaseUnavailable } from '@linorahq/server-common/testing';
import { encodeFileEvent, signToken } from '@linorahq/server-common';
import { Client, addMember, addPage, connect, mintServiceToken, mintToken, seedTenant, sleep, startHarness, upgradeStatus, type Harness, type Tenant, key } from './helpers.ts';

const skip = await databaseUnavailable();
const rect = (client: number, n: number): Op => ({ k: OpKind.CREATE, id: makeNodeId(client, n), kind: NodeKind.RECT, parent: ROOT_ID, key: key(n), props: [] });

describe('sessions', { skip: skip ?? false }, () => {
  let h: Harness;
  let t: Tenant;

  before(async () => {
    h = await startHarness({ maxConnPerIp: 0 });
    t = await seedTenant(h.db, 'editor');
  });
  after(async () => {
    await h?.close();
  });

  test('upgrade is refused before allocation: missing/bad/expired token, wrong file, api service token', async () => {
    const port = h.server.port;
    const good = mintToken(h.ring, t);
    assert.equal(await upgradeStatus(port, t.fileId, `linora.v1, linora-rt.${good}`), 101);
    assert.equal(await upgradeStatus(port, t.fileId, null), 401);
    assert.equal(await upgradeStatus(port, t.fileId, `linora-rt.${good}`), 401, 'linora.v1 must be offered');
    assert.equal(await upgradeStatus(port, t.fileId, `linora.v1, linora-rt.${good.slice(0, -3)}abc`), 401);
    const now = Math.floor(Date.now() / 1000);
    assert.equal(await upgradeStatus(port, t.fileId, `linora.v1, linora-rt.${mintToken(h.ring, t, { iat: now - 400, exp: now - 100 })}`), 401);
    const other = await seedTenant(h.db, 'editor');
    assert.equal(await upgradeStatus(port, other.fileId, `linora.v1, linora-rt.${good}`), 403, 'token bound to another file');
    assert.equal(await upgradeStatus(port, 'not-a-uuid', `linora.v1, linora-rt.${good}`), 400);
    assert.equal(await upgradeStatus(port, t.fileId, `linora.v1, linora-rt.${mintServiceToken(h.ring, t.fileId, 'api')}`), 403, "only svc 'docworker' is accepted");
    const foreignKey = signToken((await import('@linorahq/server-common')).parseTokenKeys((await import('@linorahq/server-common')).generateTokenKey('t1')), {
      typ: 'rt', v: 1, uid: t.userId, fid: t.fileId, pid: t.projectId, role: 'owner', sid: 's.x', name: 'x', kind: 'human', iat: now, exp: now + 300,
    });
    assert.equal(await upgradeStatus(port, t.fileId, `linora.v1, linora-rt.${foreignKey}`), 401, 'same kid, different secret');
    const rejected = h.server.metrics().match(/linora_rt_upgrades_rejected_total\{thread="gw0"\} (\d+)/);
    assert.ok(rejected && Number(rejected[1]) >= 7);
  });

  test('hello: version mismatch is fatal; welcome carries clientId, grant, role and color', async () => {
    const bad = await Client.connect(h.url(t.fileId), mintToken(h.ring, t));
    bad.sendJson({ type: 'hello', protocol: PROTOCOL_VERSION, rulesVersion: DOC_RULES_VERSION + 1, client: { name: 'x', kind: 'human', version: '0' } });
    const e = await bad.text('error');
    assert.equal(e.code, 'version_mismatch');
    assert.equal(e.fatal, true);
    await sleep(100);
    assert.equal(bad.closed?.code, 4009);

    const c = await Client.connect(h.url(t.fileId), mintToken(h.ring, t, { role: 'owner', name: 'Ada' }));
    const w = await c.hello();
    assert.equal(w.fileId, t.fileId);
    assert.equal(w.role, 'owner');
    assert.equal(w.user.id, t.userId);
    assert.equal(w.user.name, 'Ada');
    assert.match(w.color, /^#[0-9A-F]{6}$/);
    assert.ok(w.clientId >= 1);
    assert.equal(typeof w.clientGrant, 'string');
    await c.close();
  });

  test('subscribe pipelined right behind hello waits for welcome instead of failing', async () => {
    const c = await Client.connect(h.url(t.fileId), mintToken(h.ring, t));
    c.sendJson({ type: 'hello', protocol: PROTOCOL_VERSION, rulesVersion: DOC_RULES_VERSION, client: { name: 'p', kind: 'human', version: '0' } });
    c.sendJson({ type: 'subscribe', req: 7, pageId: t.pageId, sinceSeq: 0 });
    await c.text('welcome');
    const sub = await c.text('subscribed');
    assert.equal(sub.req, 7);
    await c.text('synced');
    await c.close();
  });

  test('clientIds: blocks of 1024 per file, grants keep the id across reconnects, need_client_id issues a new one', async () => {
    const t2 = await seedTenant(h.db, 'editor');
    const ids: number[] = [];
    const clients: Client[] = [];
    for (let i = 0; i < 3; i++) {
      const c = await connect(h, t2);
      ids.push(c.clientId);
      clients.push(c);
    }
    assert.equal(new Set(ids).size, 3);
    const [{ next }] = await h.db.sql<{ next: string }[]>`select next_client_id as next from files where id = ${t2.fileId}`;
    assert.equal(Number(next), 1 + 1024, 'one block reserved for three sockets');
    const grant = clients[0].clientGrant;
    await clients[0].close();
    const again = await Client.connect(h.url(t2.fileId), mintToken(h.ring, t2));
    const w = await again.hello({ clientGrant: grant });
    assert.equal(w.clientId, ids[0], 'grant reclaims the id space');
    // a grant for another user is ignored (fresh id)
    const other = await addMember(h.db, t2, 'editor');
    const o = await Client.connect(h.url(t2.fileId), mintToken(h.ring, other));
    const wo = await o.hello({ clientGrant: grant });
    assert.notEqual(wo.clientId, ids[0]);
    again.sendJson({ type: 'need_client_id' });
    const cid = await again.text('client_id');
    assert.ok(cid.clientId > 0 && cid.clientId !== ids[0]);
    assert.equal(typeof cid.clientGrant, 'string');
    for (const c of [...clients, again, o]) await c.close();
  });

  test('clientId space is protected: new ids per user and file are rate limited; need_client_id is capped per socket', async () => {
    const t9 = await seedTenant(h.db, 'viewer');
    const tok = mintToken(h.ring, t9, { role: 'viewer' });
    for (let i = 0; i < 60; i++) {
      const c = await Client.connect(h.url(t9.fileId), tok);
      await c.hello();
      c.ws.close();
    }
    const over = await Client.connect(h.url(t9.fileId), tok);
    over.sendJson({ type: 'hello', protocol: PROTOCOL_VERSION, rulesVersion: DOC_RULES_VERSION, client: { name: 'x', kind: 'human', version: '0' } });
    const e = await over.text('error');
    assert.equal(e.code, 'rate_limited');
    assert.equal(e.fatal, true);
    await sleep(100);
    assert.equal(over.closed?.code, 4029);
    // reconnecting with a grant allocates nothing and still works
    const t10 = await seedTenant(h.db, 'editor');
    const a = await connect(h, t10);
    const again = await Client.connect(h.url(t10.fileId), mintToken(h.ring, t10));
    assert.equal((await again.hello({ clientGrant: a.clientGrant })).clientId, a.clientId);
    for (let i = 0; i < 4; i++) {
      again.sendJson({ type: 'need_client_id' });
      await again.text('client_id');
    }
    again.sendJson({ type: 'need_client_id' });
    assert.equal((await again.text('error')).code, 'rate_limited');
    await a.close();
    await again.close();
  });

  test('docworker service subscriber: hidden, read-only, follows broadcasts; no presence', async () => {
    const t3 = await seedTenant(h.db, 'editor');
    const ed = await connect(h, t3);
    const { room } = await ed.subscribe(t3.pageId);
    const svc = await Client.connect(h.url(t3.fileId), mintServiceToken(h.ring, t3.fileId));
    const w = await svc.hello();
    assert.equal(w.clientId, 0);
    assert.equal(w.role, 'viewer');
    await svc.subscribe(t3.pageId);
    await ed.none((m) => m.kind === 'text' && m.msg.type === 'peer_joined');
    ed.sendOps(room, 1, [rect(ed.clientId, 1)]);
    await ed.ack(room, 1);
    assert.equal((await svc.bin(MsgTag.BROADCAST)).seq, 1);
    svc.sendOps(room, 1, [rect(0, 5)]);
    assert.equal((await svc.text('error')).code, 'read_only');
    await svc.close();
    await ed.close();
  });

  test('writer mode: subscribed + synced at once, ACKs only, invisible to peers', async () => {
    const t4 = await seedTenant(h.db, 'editor');
    const viewer = await connect(h, await addMember(h.db, t4, 'viewer'), { role: 'viewer' });
    const { room } = await viewer.subscribe(t4.pageId);
    const writer = await connect(h, t4, { kind: 'agent' });
    const sub = await writer.subscribe(t4.pageId, 0, { mode: 'write' });
    assert.equal(sub.room, room);
    assert.deepEqual(sub.subscribed.peers, []);
    assert.equal(sub.synced.seq, 0);
    await viewer.none((m) => m.kind === 'text' && m.msg.type === 'peer_joined');
    // another live editor's batch is not sent to the writer
    const ed = await connect(h, t4);
    await ed.subscribe(t4.pageId);
    ed.sendOps(room, 1, [rect(ed.clientId, 1)]);
    await ed.ack(room, 1);
    writer.sendOps(room, 1, [rect(writer.clientId, 1)]);
    const ack = await writer.ack(room, 1);
    assert.equal(ack.seq, 2);
    assert.equal((await viewer.bin(MsgTag.BROADCAST, (b) => b.seq === 2)).client, writer.clientId);
    await writer.none((m) => m.kind === 'bin' && m.msg.tag === MsgTag.BROADCAST);
    for (const c of [viewer, writer, ed]) await c.close();
  });

  test('subscribe errors: foreign page, unknown page, sinceSeq ahead, duplicate', async () => {
    const t5 = await seedTenant(h.db, 'editor');
    const other = await seedTenant(h.db, 'editor');
    const c = await connect(h, t5);
    await assert.rejects(c.subscribe(other.pageId), /not_found/, 'page of another file');
    await assert.rejects(c.subscribe('00000000-0000-4000-8000-000000000000'), /not_found/);
    await assert.rejects(c.subscribe(t5.pageId, 5), /seq_ahead/);
    await c.subscribe(t5.pageId);
    await assert.rejects(c.subscribe(t5.pageId), /protocol_error/);
    const p2 = await addPage(h.db, t5);
    const r2 = await c.subscribe(p2);
    assert.ok(r2.room > 0);
    await c.close();
  });

  test('per-user connection cap is enforced across sockets', async () => {
    const t6 = await seedTenant(h.db, 'editor');
    const tok = mintToken(h.ring, t6);
    const socks: Client[] = [];
    for (let i = 0; i < USER_CONNECTIONS; i++) socks.push(await Client.connect(h.url(t6.fileId), tok));
    assert.equal(await upgradeStatus(h.server.port, t6.fileId, `linora.v1, linora-rt.${tok}`), 429);
    await socks[0].close();
    await sleep(50);
    const s = await Client.connect(h.url(t6.fileId), tok);
    socks.push(s);
    for (const x of socks.slice(1)) await x.close();
  });

  test('linora_file: pages_changed reaches every socket of the file via NOTIFY', async () => {
    const t7 = await seedTenant(h.db, 'editor');
    const a = await connect(h, t7);
    const b = await connect(h, await addMember(h.db, t7, 'viewer'), { role: 'viewer' });
    const outsider = await connect(h, await seedTenant(h.db, 'editor'));
    await h.db.sql`select pg_notify('linora_file', ${encodeFileEvent({ fileId: t7.fileId, event: 'pages_changed' })})`;
    for (const c of [a, b]) assert.deepEqual(await c.text('file_event'), { type: 'file_event', fileId: t7.fileId, event: 'pages_changed' });
    await outsider.none((m) => m.kind === 'text' && m.msg.type === 'file_event');
    for (const c of [a, b, outsider]) await c.close();
  });
});

describe('per-IP cap', { skip: skip ?? false }, () => {
  test('sockets beyond LINORA_REALTIME_MAX_CONN_PER_IP get 429', async () => {
    const h = await startHarness({ maxConnPerIp: 2 });
    try {
      const t = await seedTenant(h.db, 'editor');
      const a = await Client.connect(h.url(t.fileId), mintToken(h.ring, t));
      const b = await Client.connect(h.url(t.fileId), mintToken(h.ring, t));
      assert.equal(await upgradeStatus(h.server.port, t.fileId, `linora.v1, linora-rt.${mintToken(h.ring, t)}`), 429);
      await a.close();
      await b.close();
    } finally {
      await h.close();
    }
  });
});
