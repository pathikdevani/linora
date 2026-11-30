// linora_auth revocations end to end (NOTIFY -> main thread -> gateways): sockets close or downgrade within 1 s,
// and the denylist refuses the old token for its remaining lifetime while re-minted tokens work.

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { NodeKind, OpKind, ROOT_ID, makeNodeId } from '@linorahq/shared';
import { encodeAuthEvent, type AuthEvent } from '@linorahq/server-common';
import { databaseUnavailable } from '@linorahq/server-common/testing';
import { DENY_SKEW_S } from '../src/auth.ts';
import { Client, addMember, connect, mintToken, seedTenant, sleep, startHarness, upgradeStatus, type Harness, type Tenant } from './helpers.ts';

const skip = await databaseUnavailable();

async function waitClosed(c: Client, ms = 1000): Promise<number> {
  const t0 = performance.now();
  while (!c.closed) {
    if (performance.now() - t0 > ms) throw new Error('socket not closed in time');
    await sleep(5);
  }
  return performance.now() - t0;
}

describe('revocation', { skip: skip ?? false }, () => {
  let h: Harness;
  const notify = (e: AuthEvent) => h.db.sql`select pg_notify('linora_auth', ${encodeAuthEvent(e)})`;

  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h?.close();
  });

  test('cred_revoked closes every socket of that credential within 1 s; the token is denied afterwards', async () => {
    const t = await seedTenant(h.db, 'editor');
    const sid = 's.revokeme123';
    const tok = mintToken(h.ring, t, { sid });
    const a = await Client.connect(h.url(t.fileId), tok);
    await a.hello();
    const b = await Client.connect(h.url(t.fileId), tok);
    const keep = await connect(h, t, { sid: 's.other' });
    const t0 = performance.now();
    await notify({ kind: 'cred_revoked', userId: t.userId, sid });
    await waitClosed(a);
    await waitClosed(b);
    const ms = performance.now() - t0;
    assert.ok(ms < 1000, `closed in ${ms.toFixed(0)} ms`);
    assert.equal(a.closed?.code, 4001);
    const err = a.inbox.find((m) => m.kind === 'text' && m.msg.type === 'error');
    assert.equal(err?.kind === 'text' ? err.msg.code : '', 'unauthorized');
    assert.equal(keep.closed, null, 'other credentials of the user stay connected');
    assert.equal(await upgradeStatus(h.server.port, t.fileId, `linora.v1, linora-rt.${tok}`), 403);
    await keep.close();
  });

  test('member_removed: file_event access_revoked then close 4003; re-added member with a new token connects', async () => {
    const t = await seedTenant(h.db, 'editor');
    const m = await addMember(h.db, t, 'editor');
    const oldTok = mintToken(h.ring, m, { iat: Math.floor(Date.now() / 1000) - 2 });
    const c = await Client.connect(h.url(t.fileId), oldTok);
    await c.hello();
    const owner = await connect(h, t);
    await notify({ kind: 'member_removed', userId: m.userId, projectId: m.projectId });
    const ms = await waitClosed(c);
    assert.ok(ms < 1000);
    assert.equal(c.closed?.code, 4003);
    assert.ok(c.inbox.some((x) => x.kind === 'text' && x.msg.type === 'file_event' && x.msg.event === 'access_revoked'));
    assert.equal(owner.closed, null);
    assert.equal(await upgradeStatus(h.server.port, t.fileId, `linora.v1, linora-rt.${oldTok}`), 403, 'old token denied');
    await sleep((DENY_SKEW_S + 1) * 1000 + 100); // tokens carry whole seconds; the denylist allows DENY_SKEW_S of clock skew (SR-09)
    const fresh = mintToken(h.ring, m, { iat: Math.floor(Date.now() / 1000) });
    assert.equal(await upgradeStatus(h.server.port, t.fileId, `linora.v1, linora-rt.${fresh}`), 101, 'token minted after re-add works');
    await owner.close();
  });

  test('role_changed to viewer downgrades live sockets (ops -> read_only) and clamps old tokens', async () => {
    const t = await seedTenant(h.db, 'editor');
    const c = await connect(h, t);
    const { room } = await c.subscribe(t.pageId);
    await notify({ kind: 'role_changed', userId: t.userId, projectId: t.projectId, role: 'viewer' });
    const ev = await c.text('file_event', 1000);
    assert.equal(ev.event, 'role_changed');
    c.sendOps(room, 1, [{ k: OpKind.CREATE, id: makeNodeId(c.clientId, 1), kind: NodeKind.RECT, parent: ROOT_ID, key: 'a0', props: [] }]);
    assert.equal((await c.text('error')).code, 'read_only');
    const c2 = await Client.connect(h.url(t.fileId), mintToken(h.ring, t, { iat: Math.floor(Date.now() / 1000) - 5 }));
    assert.equal((await c2.hello()).role, 'viewer', 'token minted before the change is clamped');
    await c.close();
    await c2.close();
  });

  test('file_deleted and project_deleted close the affected sockets only', async () => {
    const t = await seedTenant(h.db, 'editor');
    const u = await seedTenant(h.db, 'editor');
    const a = await connect(h, t);
    const b = await connect(h, u);
    await notify({ kind: 'file_deleted', projectId: t.projectId, fileId: t.fileId });
    await waitClosed(a);
    assert.equal(a.closed?.code, 4003);
    assert.ok(a.inbox.some((x) => x.kind === 'text' && x.msg.type === 'file_event' && x.msg.event === 'file_deleted'));
    assert.equal(b.closed, null);
    await notify({ kind: 'project_deleted', projectId: u.projectId });
    await waitClosed(b);
    assert.equal((b.closed as Client['closed'])?.code, 4003);
  });

  test('malformed linora_auth payloads are ignored', async () => {
    const t = await seedTenant(h.db, 'editor');
    const c = await connect(h, t);
    await h.db.sql`select pg_notify('linora_auth', '{"kind":"cred_revoked","sid":"nope"}')`;
    await h.db.sql`select pg_notify('linora_auth', 'not json')`;
    await sleep(200);
    assert.equal(c.closed, null);
    await c.close();
  });
});
