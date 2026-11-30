// List and revoke your own sessions (ADR 0307): only your own, browser sessions only, audited, and revocation
// reaches every replica through linora_auth (realtime socket closure: pipeline.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client, dbSkip, eventually, makePat, newUser, startStack } from './support/harness.ts';

async function loginAgain(base: string, email: string, password: string, ua: string): Promise<Client> {
  const c = new Client(base);
  const r = await c.post('/v1/auth/login', { email, password }, { 'user-agent': ua });
  assert.equal(r.status, 200);
  return c;
}

test('sessions: list your own, revoke one (every replica, < 1 s), revoke others, revoke current; audited', { skip: dbSkip }, async () => {
  const s = await startStack();
  try {
    const replica = await s.replica();
    const laptop = await newUser(s.base);
    const phone = await loginAgain(s.base, laptop.email, laptop.password, 'PhoneBrowser/1.0');
    const tablet = await loginAgain(s.base, laptop.email, laptop.password, 'TabletBrowser/2.0');
    const list = await laptop.get('/v1/me/sessions');
    assert.equal(list.status, 200);
    assert.equal(list.body.length, 3);
    assert.equal(list.body.filter((x: { current: boolean }) => x.current).length, 1);
    const phoneRow = list.body.find((x: { userAgent: string | null }) => x.userAgent === 'PhoneBrowser/1.0');
    assert.ok(phoneRow && !phoneRow.current && phoneRow.ip, JSON.stringify(list.body));
    assert.ok(!JSON.stringify(list.body).includes('token'), 'no secrets or hashes in the listing');

    // the phone's cookie works on another replica (cached there) until revoked
    const phoneOnReplica = new Client(replica.base);
    phoneOnReplica.cookies = phone.cookies;
    assert.equal((await phoneOnReplica.get('/v1/me')).status, 200);
    assert.equal((await laptop.del(`/v1/me/sessions/${phoneRow.id}`)).status, 204);
    assert.equal((await phone.get('/v1/me')).status, 401, 'revoked on the replica that handled it');
    const ms = await eventually(async () => (await phoneOnReplica.get('/v1/me')).status === 401, 1000);
    console.log(`revoked session refused by the other replica after ${ms.toFixed(0)} ms`);
    // again, or someone else's session id, or garbage: 404
    assert.equal((await laptop.del(`/v1/me/sessions/${phoneRow.id}`)).status, 404);
    const stranger = await newUser(s.base);
    const strangerId = (await stranger.get('/v1/me/sessions')).body[0].id;
    assert.equal((await laptop.del(`/v1/me/sessions/${strangerId}`)).status, 404, 'not your session');
    assert.equal((await stranger.get('/v1/me')).status, 200, 'stranger still signed in');
    assert.equal((await laptop.del('/v1/me/sessions/not-a-uuid')).status, 404);
    // PATs cannot see or end sessions
    const pat = Client.pat(s.base, (await makePat(laptop, ['files:read', 'files:write', 'projects:admin'])).secret);
    assert.equal((await pat.get('/v1/me/sessions')).status, 403);
    assert.equal((await pat.post('/v1/me/sessions/revoke-others')).status, 403);
    assert.equal((await pat.del(`/v1/me/sessions/${strangerId}`)).status, 403);
    // CSRF applies like any cookie mutation
    laptop.sendCsrf = false;
    assert.equal((await laptop.post('/v1/me/sessions/revoke-others')).status, 403);
    laptop.sendCsrf = true;

    // revoke every other session: the tablet goes, the laptop stays
    await loginAgain(s.base, laptop.email, laptop.password, 'Spare/1');
    const others = await laptop.post('/v1/me/sessions/revoke-others');
    assert.equal(others.status, 200);
    assert.equal(others.body.revoked, 2);
    assert.equal((await tablet.get('/v1/me')).status, 401);
    assert.equal((await laptop.get('/v1/me')).status, 200);
    assert.equal((await laptop.get('/v1/me/sessions')).body.length, 1);

    // revoking the current session signs this browser out and clears its cookies
    const self = (await laptop.get('/v1/me/sessions')).body[0];
    const r = await laptop.del(`/v1/me/sessions/${self.id}`);
    assert.equal(r.status, 204);
    assert.ok(r.headers.getSetCookie().some((c) => /Max-Age=0/.test(c)), 'cookies cleared');
    assert.equal((await new Client(s.base).get('/v1/me')).status, 401);

    const audit = await s.db.sql<{ action: string; target: string | null; detail: Record<string, unknown> }[]>`
      select action, target, detail from audit_log where actor_id = ${laptop.userId} and action like 'session.%' order by id`;
    assert.deepEqual(audit.map((a) => a.action), ['session.revoke', 'session.revoke_others', 'session.revoke']);
    assert.equal(audit[0].target, phoneRow.id);
    assert.deepEqual(audit[1].detail, { count: 2 });
    assert.deepEqual(audit[2].detail, { current: true });
  } finally {
    await s.stop();
  }
});
