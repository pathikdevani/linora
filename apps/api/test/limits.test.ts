// Resource limits (threat model: resource exhaustion, oversized input, floods).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { MAX_MESSAGE_BYTES } from '@linorahq/shared';
import { BODY_LIMITS } from '../src/router.ts';
import { Client, dbSkip, makePat, newProjectWithFile, newUser, startStack } from './support/harness.ts';

test('oversized bodies get 413 before they are buffered (declared and chunked)', { skip: dbSkip }, async () => {
  const s = await startStack();
  try {
    const u = await newUser(s.base);
    const big = { name: 'x'.repeat(20 * 1024) };
    const r = await u.post('/v1/projects', big);
    assert.equal(r.status, 413);
    assert.equal(r.body.error, 'too_large');
    const login = await new Client(s.base).post('/v1/auth/login', { email: 'a@b.co', password: 'p'.repeat(BODY_LIMITS.login! + 1) });
    assert.equal(login.status, 413);
    // Chunked upload without Content-Length is cut off while streaming.
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(`${s.base}/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      req.on('error', reject);
      for (let i = 0; i < 16; i++) req.write('x'.repeat(1024));
      req.end();
    });
    assert.equal(status, 413);
    // Ops batches: JSON up to 2 x MAX_MESSAGE_BYTES, binary up to MAX_MESSAGE_BYTES.
    const { fileId, pageId } = await newProjectWithFile(u);
    const bin = await u.post(`/v1/files/${fileId}/pages/${pageId}/ops`, new Uint8Array(MAX_MESSAGE_BYTES + 1), { 'content-type': 'application/vnd.linora.ops' });
    assert.equal(bin.status, 413);
  } finally {
    await s.stop();
  }
});

test('the process-wide body budget sheds load with 503 instead of growing memory', { skip: dbSkip }, async () => {
  const s = await startStack({ env: { LINORA_API_BODY_BUDGET: String(1024 * 1024) } });
  try {
    const u = await newUser(s.base);
    const { fileId, pageId } = await newProjectWithFile(u);
    const budget = s.api.app.bodyBudget;
    assert.ok(budget.tryTake(1024 * 1024 - 1000));
    const r = await u.post(`/v1/files/${fileId}/pages/${pageId}/nodes/get`, { ids: Array.from({ length: 10_000 }, (_, i) => `1:${i}`) });
    assert.equal(r.status, 503);
    assert.ok(r.headers.get('retry-after'));
    budget.give(1024 * 1024 - 1000);
    assert.equal(budget.inUse, 0);
  } finally {
    await s.stop();
  }
});

test('token buckets per IP, per user and per PAT return 429 with Retry-After', { skip: dbSkip }, async () => {
  const s = await startStack({ env: { LINORA_API_RATE_USER_PER_SEC: '1', LINORA_API_RATE_USER_BURST: '5', LINORA_API_RATE_TOKEN_PER_SEC: '1', LINORA_API_RATE_TOKEN_BURST: '3' } });
  try {
    const u = await newUser(s.base);
    const statuses = [];
    for (let i = 0; i < 7; i++) statuses.push((await u.get('/v1/me')).status);
    assert.deepEqual(statuses.slice(0, 5), [200, 200, 200, 200, 200]);
    const limited = await u.get('/v1/me');
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    // Another user is unaffected
    assert.equal((await (await newUser(s.base)).get('/v1/me')).status, 200);
    const t = await makePat(await newUser(s.base), ['files:read']);
    const pat = Client.pat(s.base, t.secret);
    const ps = [];
    for (let i = 0; i < 5; i++) ps.push((await pat.get('/v1/me')).status);
    assert.deepEqual(ps, [200, 200, 200, 429, 429]);
  } finally {
    await s.stop();
  }
  const ip = await startStack({ env: { LINORA_API_RATE_IP_PER_SEC: '1', LINORA_API_RATE_IP_BURST: '3' } });
  try {
    const anon = new Client(ip.base);
    const st = [];
    for (let i = 0; i < 5; i++) st.push((await anon.get('/v1/me')).status);
    assert.deepEqual(st, [401, 401, 401, 429, 429]);
  } finally {
    await ip.stop();
  }
});

test('schema validation: unknown fields, wrong types, bad formats, unknown query params, non-JSON', { skip: dbSkip }, async () => {
  const s = await startStack();
  try {
    const u = await newUser(s.base);
    const { projectId, fileId, pageId } = await newProjectWithFile(u);
    const cases: [string, string, unknown, number][] = [
      ['POST', '/v1/projects', { name: 5 }, 400],
      ['POST', '/v1/projects', { name: 'a', __proto__x: 1 }, 400],
      ['POST', `/v1/projects/${projectId}/members`, { email: 'a@b.co', role: 'admin' }, 400],
      ['POST', '/v1/tokens', { name: 'x', scopes: [] }, 400],
      ['POST', '/v1/tokens', { name: 'x', scopes: ['files:read'], projectIds: ['not-a-uuid'] }, 400],
      ['POST', '/v1/tokens', { name: 'x', scopes: ['root'] }, 400],
      ['POST', '/v1/auth/signup', { email: 'not-an-email', password: 'long enough pw', name: 'n' }, 400],
      ['GET', `/v1/files/${fileId}?debug=1`, undefined, 400],
      ['GET', `/v1/files/${fileId}/pages/${pageId}/changes`, undefined, 400],
      ['GET', `/v1/files/${fileId}/pages/${pageId}/changes?since=-1`, undefined, 400],
      ['GET', `/v1/files/${fileId}/pages/${pageId}/outline?depth=99`, undefined, 400],
      ['POST', `/v1/files/${fileId}/pages/${pageId}/ops`, { ops: [] }, 400],
      ['POST', `/v1/files/${fileId}/pages/${pageId}/ops`, { ops: [{ op: 'set', id: 'nope', props: {} }] }, 400],
    ];
    for (const [m, p, b, want] of cases) {
      const r = await u.req(m, p, b);
      assert.equal(r.status, want, `${m} ${p} ${JSON.stringify(b)} -> ${r.status} ${JSON.stringify(r.body)}`);
      assert.equal(r.body.error, 'bad_request');
    }
    const notJson = await u.req('POST', '/v1/projects', undefined, { 'content-type': 'application/json' });
    assert.equal(notJson.status, 400);
    const garbage = await fetch(`${s.base}/v1/projects`, { method: 'POST', headers: { origin: u.origin!, cookie: `linora_session=${u.cookies.get('linora_session')}`, 'x-csrf-token': u.csrf!, 'content-type': 'application/json' }, body: '{"name":' });
    assert.equal(garbage.status, 400);
    const field = await u.post('/v1/projects', { name: 'a', extra: true });
    assert.deepEqual(field.body.fields, { '$.extra': 'unknown field' });
    assert.equal((await u.get('/v1/nope')).status, 404);
    assert.equal((await u.req('PUT', '/v1/projects')).status, 404);
  } finally {
    await s.stop();
  }
});

test('SQL injection payloads are inert (parameterized queries only)', { skip: dbSkip }, async () => {
  const s = await startStack();
  try {
    const u = await newUser(s.base);
    const evil = "x'); drop table users; --";
    const p = await u.post('/v1/projects', { name: evil });
    assert.equal(p.status, 200);
    assert.equal(p.body.name, evil);
    const l = await new Client(s.base).post('/v1/auth/login', { email: "' or 1=1 --", password: "' or ''='" });
    assert.equal(l.status, 401);
    assert.equal((await s.db.sql`select count(*)::int as n from users`)[0].n, 1);
  } finally {
    await s.stop();
  }
});
