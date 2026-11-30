// Personal access tokens (ADR 0023 item 4; threat model: stolen or revoked PAT, privilege escalation).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashSecret } from '@linorahq/server-common';
import { MAX_TOKENS_PER_USER } from '../src/routes/tokens.ts';
import { Client, dbSkip, eventually, makePat, newProjectWithFile, newUser, startStack } from './support/harness.ts';

test('PATs are shown once, stored hashed, scoped, and listed without secrets', { skip: dbSkip }, async () => {
  const s = await startStack();
  try {
    const u = await newUser(s.base);
    const { projectId, fileId } = await newProjectWithFile(u);
    const r = await u.post('/v1/tokens', { name: 'agent', scopes: ['files:read', 'files:read'], expiresInDays: 30 });
    assert.equal(r.status, 200);
    assert.match(r.body.secret, /^linora_pat_[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(r.body.token.scopes, ['files:read']);
    assert.ok(Date.parse(r.body.token.expiresAt) - Date.now() > 29 * 86400_000);
    const [row] = await s.db.sql`select token_hash from api_tokens where id = ${r.body.token.id}`;
    assert.deepEqual(row.token_hash, hashSecret(r.body.secret));
    const list = await u.get('/v1/tokens');
    assert.equal(list.status, 200);
    assert.equal(list.body.length, 1);
    assert.ok(!JSON.stringify(list.body).includes(r.body.secret.slice(4)));
    // Audit: token.create (user-level event)
    const [a] = await s.db.sql`select actor_id, action, target from audit_log where action = 'token.create'`;
    assert.equal(a.target, r.body.token.id);

    const pat = Client.pat(s.base, r.body.secret);
    assert.equal((await pat.get('/v1/me')).body.user.id, u.userId);
    assert.equal((await pat.get(`/v1/files/${fileId}`)).status, 200);
    // files:read cannot write or administer
    assert.equal((await pat.post(`/v1/projects/${projectId}/files`, { name: 'x' })).status, 403);
    assert.equal((await pat.post('/v1/projects', { name: 'x' })).status, 403);
    // last_used_at is written in batches, not per request
    assert.equal((await s.db.sql`select last_used_at from api_tokens where id = ${r.body.token.id}`)[0].last_used_at, null);
    await s.api.app.creds.flushPatUsage();
    assert.notEqual((await s.db.sql`select last_used_at from api_tokens where id = ${r.body.token.id}`)[0].last_used_at, null);
  } finally {
    await s.stop();
  }
});

test('a PAT cannot mint, list or revoke tokens (no escalation from a leaked token)', { skip: dbSkip }, async () => {
  const s = await startStack();
  try {
    const u = await newUser(s.base);
    const admin = Client.pat(s.base, (await makePat(u, ['files:read', 'files:write', 'projects:admin'])).secret);
    assert.equal((await admin.post('/v1/tokens', { name: 'x', scopes: ['projects:admin'] })).status, 403);
    assert.equal((await admin.get('/v1/tokens')).status, 403);
    assert.equal((await admin.post('/v1/auth/logout')).status, 403);
  } finally {
    await s.stop();
  }
});

test('project allow-lists confine a PAT; restricted PATs cannot create projects', { skip: dbSkip }, async () => {
  const s = await startStack();
  try {
    const u = await newUser(s.base);
    const a = await newProjectWithFile(u);
    const b = await newProjectWithFile(u);
    const pat = Client.pat(s.base, (await makePat(u, ['files:read', 'files:write', 'projects:admin'], [a.projectId])).secret);
    assert.deepEqual((await pat.get('/v1/projects')).body.map((p: { id: string }) => p.id), [a.projectId]);
    assert.equal((await pat.get(`/v1/files/${a.fileId}`)).status, 200);
    assert.equal((await pat.get(`/v1/files/${b.fileId}`)).status, 404);
    assert.equal((await pat.post('/v1/realtime/token', { fileId: b.fileId })).status, 404);
    assert.equal((await pat.post('/v1/projects', { name: 'new' })).status, 403);
    // Allow-lists may only name projects the user belongs to.
    const other = await newUser(s.base);
    const foreign = await newProjectWithFile(other);
    const r = await u.post('/v1/tokens', { name: 'x', scopes: ['files:read'], projectIds: [foreign.projectId] });
    assert.equal(r.status, 400);
  } finally {
    await s.stop();
  }
});

test('revoked PATs stop working at once on every replica; expired and forged ones never work', { skip: dbSkip }, async () => {
  const s = await startStack();
  try {
    const u = await newUser(s.base);
    const t = await makePat(u, ['files:read']);
    const r2 = await s.replica();
    const here = Client.pat(s.base, t.secret);
    const there = Client.pat(r2.base, t.secret);
    assert.equal((await here.get('/v1/me')).status, 200);
    assert.equal((await there.get('/v1/me')).status, 200); // now cached on the replica
    assert.equal((await u.del(`/v1/tokens/${t.id}`)).status, 204);
    assert.equal((await here.get('/v1/me')).status, 401);
    const ms = await eventually(async () => (await there.get('/v1/me')).status === 401);
    assert.ok(ms < 1000, `replica honoured the revoke after ${ms} ms`);
    assert.equal((await u.del(`/v1/tokens/${t.id}`)).status, 404);
    const [a] = await s.db.sql`select target from audit_log where action = 'token.revoke'`;
    assert.equal(a.target, t.id);
    // Expired
    const e = await makePat(u, ['files:read'], undefined, 1);
    await s.db.sql`update api_tokens set expires_at = now() - interval '1 second' where id = ${e.id}`;
    assert.equal((await Client.pat(s.base, e.secret).get('/v1/me')).status, 401);
    // Forged / malformed
    for (const bad of ['linora_pat_' + 'A'.repeat(43), 'linora_pat_short', 'Bearer', '../../etc/passwd']) assert.equal((await Client.pat(s.base, bad).get('/v1/me')).status, 401, bad);
    const basic = await fetch(`${s.base}/v1/me`, { headers: { authorization: 'Basic dXNlcjpwYXNz' } });
    assert.equal(basic.status, 401);
  } finally {
    await s.stop();
  }
});

test('a disabled account loses its sessions and tokens', { skip: dbSkip }, async () => {
  const s = await startStack({ env: { LINORA_API_CACHE_TTL_MS: '0' } });
  try {
    const u = await newUser(s.base);
    const pat = Client.pat(s.base, (await makePat(u, ['files:read'])).secret);
    await s.db.sql`update users set disabled_at = now() where id = ${u.userId}`;
    assert.equal((await u.get('/v1/me')).status, 401);
    assert.equal((await pat.get('/v1/me')).status, 401);
  } finally {
    await s.stop();
  }
});

test(`at most ${MAX_TOKENS_PER_USER} active tokens per user`, { skip: dbSkip }, async () => {
  const s = await startStack();
  try {
    const u = await newUser(s.base);
    await s.db.sql`insert into api_tokens (user_id, name, token_hash, scopes)
      select ${u.userId}, 't' || g, sha256(g::text::bytea), '{files:read}' from generate_series(1, ${MAX_TOKENS_PER_USER}) g`;
    const r = await u.post('/v1/tokens', { name: 'one more', scopes: ['files:read'] });
    assert.equal(r.status, 409);
  } finally {
    await s.stop();
  }
});
