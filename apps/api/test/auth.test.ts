// Authentication, sessions and CSRF (ADR 0023 items 1-2; threat model: stolen cookie, CSRF, brute force).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { hashSecret } from '@linorahq/server-common';
import { ARGON2_PARAMS, PasswordHasher } from '../src/auth/password.ts';
import { isLoopbackOrigin, loadApiConfig, realtimeBaseFor } from '../src/config.ts';
import { sessionCookies } from '../src/http.ts';
import { Client, ORIGIN, dbSkip, eventually, makePat, newProjectWithFile, newUser, startStack, testEnv } from './support/harness.ts';

test('argon2id with the production parameters produces a PHC string and verifies in constant time', async () => {
  const h = new PasswordHasher({ concurrency: 2, maxQueue: 4 });
  const phc = await h.hash('correct horse battery');
  assert.match(phc, /^\$argon2id\$v=19\$m=65536,t=3,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
  assert.equal(await h.verify(phc, 'correct horse battery'), true);
  assert.equal(await h.verify(phc, 'correct horse batterz'), false);
  assert.equal(await h.verify('not a phc', 'x'), false);
  assert.equal(h.needsRehash(phc), false);
  assert.equal(new PasswordHasher({ concurrency: 1, maxQueue: 1, params: { ...ARGON2_PARAMS, memory: 1024, passes: 1 } }).needsRehash(phc), false);
  assert.equal(h.needsRehash(phc.replace('m=65536', 'm=1024')), true);
});

test('argon2 concurrency is capped and the queue is bounded (503 instead of unbounded memory)', async () => {
  const h = new PasswordHasher({ concurrency: 1, maxQueue: 1, params: { memory: 8192, passes: 1, parallelism: 1, tagLength: 32 } });
  const results = await Promise.allSettled([h.hash('a'), h.hash('b'), h.hash('c')]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 2);
  const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
  assert.equal(rejected.reason.status, 503);
});

test('signup and login set hardened cookies; passwords are stored as argon2id only', { skip: dbSkip }, async () => {
  const s = await startStack();
  try {
    const c = new Client(s.base);
    const r = await c.post('/v1/auth/signup', { email: 'Ada@Example.com', password: 'correct horse battery', name: 'Ada' });
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.body.user).sort(), ['createdAt', 'email', 'id', 'name']);
    const cookies = r.headers.getSetCookie();
    const session = cookies.find((x) => x.startsWith('linora_session='))!;
    assert.match(session, /HttpOnly/);
    assert.match(session, /SameSite=Lax/);
    assert.match(session, /Path=\//);
    assert.match(session, /Max-Age=2592000/);
    const csrfCookie = cookies.find((x) => x.startsWith('linora_csrf='))!;
    assert.doesNotMatch(csrfCookie, /HttpOnly/);
    assert.equal(r.headers.get('x-csrf-token'), csrfCookie.split(';')[0].slice('linora_csrf='.length));
    const [row] = await s.db.sql<{ password_hash: string }[]>`select password_hash from users where email = 'ada@example.com'`;
    assert.match(row.password_hash, /^\$argon2id\$v=19\$/);
    // The cookie token is stored only as its SHA-256.
    const token = c.cookies.get('linora_session')!;
    const [sess] = await s.db.sql`select 1 from sessions where token_hash = ${hashSecret(token)}`;
    assert.ok(sess);
    assert.equal((await s.db.sql`select 1 from sessions where token_hash = ${Buffer.from(token)}`).length, 0);
    // Email is case-insensitive; duplicate signup is refused.
    const dup = await new Client(s.base).post('/v1/auth/signup', { email: 'ada@example.COM', password: 'another password', name: 'A2' });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error, 'email_taken');
    const login = await new Client(s.base).post('/v1/auth/login', { email: 'ADA@example.com', password: 'correct horse battery' });
    assert.equal(login.status, 200);
  } finally {
    await s.stop();
  }
});

test('production cookies use the __Host- prefix and Secure; responses carry HSTS', { skip: dbSkip }, async () => {
  // production defaults to invite-only sign-up (SR-21); this test signs up freely
  const s = await startStack({ env: { NODE_ENV: 'production', LINORA_ALLOWED_ORIGINS: ORIGIN, LINORA_SIGNUP: 'open' } });
  try {
    const c = new Client(s.base);
    const r = await c.post('/v1/auth/signup', { email: 'prod@example.com', password: 'correct horse battery', name: 'P' });
    assert.equal(r.status, 200);
    for (const sc of r.headers.getSetCookie()) {
      assert.match(sc, /^__Host-linora_(session|csrf)=/);
      assert.match(sc, /; Secure/);
    }
    assert.match(r.headers.get('strict-transport-security') ?? '', /max-age=/);
  } finally {
    await s.stop();
  }
});

/** One request with an explicit Host header (fetch cannot set Host): what a browser on another origin sends. */
function hostReq(base: string, method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; cookies: string[]; json: any }> {
  const u = new URL(base);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request({ host: u.hostname, port: u.port, method, path, headers: { ...headers, ...(payload ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const sc = res.headers['set-cookie'];
        resolve({ status: res.statusCode ?? 0, cookies: Array.isArray(sc) ? sc : sc ? [sc] : [], json: text && (res.headers['content-type'] ?? '').includes('json') ? JSON.parse(text) : undefined });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

const LAN = 'http://192.168.1.20:8080';
const LAN_HOST = '192.168.1.20:8080';
const LAN_ENV = { NODE_ENV: 'production', LINORA_SIGNUP: 'open', LINORA_ALLOWED_ORIGINS: `${ORIGIN},${LAN}`, LINORA_COOKIE_INSECURE_ORIGINS: LAN, LINORA_REALTIME_SAME_ORIGIN: '1' };

test('ADR 0905: origins parse like browser Origin headers; LAN cookie and same-origin realtime settings are validated', () => {
  const k = 'k:' + Buffer.alloc(32, 2).toString('base64');
  const base = testEnv('postgres://x@y/z', k);
  const cfg = loadApiConfig({ ...base, LINORA_ALLOWED_ORIGINS: ' HTTP://App.Test:80, https://x.test:443,http://192.168.1.20:8080, http://app.test ', LINORA_REALTIME_SAME_ORIGIN: '1' });
  assert.deepEqual([...cfg.allowedOrigins], ['http://app.test', 'https://x.test', 'http://192.168.1.20:8080'], 'lower-case, default ports dropped, deduplicated');
  assert.deepEqual([...cfg.realtimeUrlByOrigin], [['http://app.test', 'ws://app.test'], ['https://x.test', 'wss://x.test'], ['http://192.168.1.20:8080', 'ws://192.168.1.20:8080']]);
  assert.equal(realtimeBaseFor(cfg, 'http://192.168.1.20:8080'), 'ws://192.168.1.20:8080');
  assert.equal(realtimeBaseFor(cfg, 'http://evil.test'), 'ws://127.0.0.1:9', 'an unlisted origin is never reflected');
  assert.equal(realtimeBaseFor(cfg, undefined), 'ws://127.0.0.1:9', 'no Origin (PAT scripts, the MCP): LINORA_REALTIME_URL');
  assert.equal(loadApiConfig({ ...base, LINORA_ALLOWED_ORIGINS: LAN }).realtimeUrlByOrigin.size, 0, 'off by default');
  for (const bad of ['http://x.test/', 'http://u:p@x.test', 'ftp://x.test', 'http://x.test?y', 'http://x.test#y', 'x.test', 'http://']) {
    assert.throws(() => loadApiConfig({ ...base, LINORA_ALLOWED_ORIGINS: bad }), /LINORA_ALLOWED_ORIGINS: .* must be scheme:\/\/host\[:port\]/, bad);
  }
  // LINORA_COOKIE_INSECURE_ORIGINS: plain-HTTP, non-loopback, and also an allowed origin
  const lan = loadApiConfig({ ...base, ...LAN_ENV, LINORA_COOKIE_INSECURE_ORIGINS: 'http://192.168.1.20:8080, http://My-Mac.local:8080', LINORA_ALLOWED_ORIGINS: `${LAN},http://my-mac.local:8080` });
  assert.deepEqual([...lan.insecureCookieHosts], ['192.168.1.20:8080', 'my-mac.local:8080']);
  assert.equal(loadApiConfig(base).insecureCookieHosts.size, 0, 'empty by default');
  const refused: [string, RegExp][] = [
    ['https://x.test', /is https and keeps Secure cookies/],
    ['http://127.0.0.1:8080', /is loopback/],
    ['http://localhost:8080', /is loopback/],
    ['http://app.localhost', /is loopback/],
    ['http://[::1]:8080', /is loopback/],
  ];
  for (const [o, re] of refused) assert.throws(() => loadApiConfig({ ...base, LINORA_ALLOWED_ORIGINS: o, LINORA_COOKIE_INSECURE_ORIGINS: o }), re, o);
  assert.throws(() => loadApiConfig({ ...base, LINORA_ALLOWED_ORIGINS: LAN, LINORA_COOKIE_INSECURE_ORIGINS: 'http://10.0.0.9:8080' }), /must also be in LINORA_ALLOWED_ORIGINS/);
  assert.equal(isLoopbackOrigin('http://127.10.0.1'), true);
  assert.equal(isLoopbackOrigin('http://127.0.0.1.example'), false);
  assert.equal(isLoopbackOrigin('http://192.168.1.20:8080'), false);
});

test('ADR 0905: cookie variant per Host; the default hosts never take the unprefixed cookie in production', () => {
  const hosts = new Set([LAN_HOST]);
  assert.deepEqual(sessionCookies({ cookieSecure: true, insecureCookieHosts: hosts }, LAN_HOST), { session: 'linora_session', csrf: 'linora_csrf', secure: false });
  assert.deepEqual(sessionCookies({ cookieSecure: true, insecureCookieHosts: hosts }, '192.168.1.20:8080'.toUpperCase()), { session: 'linora_session', csrf: 'linora_csrf', secure: false });
  for (const h of ['127.0.0.1:8080', 'localhost:8080', '192.168.1.20', '192.168.1.20:8081', undefined]) {
    assert.deepEqual(sessionCookies({ cookieSecure: true, insecureCookieHosts: hosts }, h), { session: '__Host-linora_session', csrf: '__Host-linora_csrf', secure: true }, String(h));
  }
  assert.equal(sessionCookies({ cookieSecure: false, insecureCookieHosts: new Set() }, '127.0.0.1:8080').secure, false, 'development: plain cookies everywhere');
});

test('ADR 0905: a plain-HTTP LAN origin signs in with non-Secure cookies; localhost keeps __Host- + Secure', { skip: dbSkip }, async () => {
  const s = await startStack({ env: LAN_ENV });
  try {
    const lan = { host: LAN_HOST, origin: LAN };
    const email = `lan${Date.now()}@example.com`;
    const su = await hostReq(s.base, 'POST', '/v1/auth/signup', lan, { email, password: 'correct horse battery', name: 'Lan' });
    assert.equal(su.status, 200, JSON.stringify(su.json));
    const session = su.cookies.find((c) => c.startsWith('linora_session='))!;
    const csrf = su.cookies.find((c) => c.startsWith('linora_csrf='))!;
    assert.ok(session && csrf, su.cookies.join(' | '));
    assert.doesNotMatch(su.cookies.join('\n'), /Secure|__Host-/, 'browsers drop Secure cookies on a non-secure origin');
    assert.match(session, /HttpOnly/);
    assert.match(session, /SameSite=Lax/);
    const token = session.split(';')[0].slice('linora_session='.length);
    // the LAN host reads the plain cookie (and only that one)
    assert.equal((await hostReq(s.base, 'GET', '/v1/me', { ...lan, cookie: `linora_session=${token}` })).status, 200);
    assert.equal((await hostReq(s.base, 'GET', '/v1/me', { ...lan, cookie: `__Host-linora_session=${token}` })).status, 401);
    // the default host never accepts the unprefixed cookie in production, even when the LAN mode is on
    assert.equal((await hostReq(s.base, 'GET', '/v1/me', { cookie: `linora_session=${token}` })).status, 401);
    assert.equal((await hostReq(s.base, 'GET', '/v1/me', { cookie: `__Host-linora_session=${token}` })).status, 200);
    // logout from the LAN host expires the plain cookies
    const csrfToken = csrf.split(';')[0].slice('linora_csrf='.length);
    const out = await hostReq(s.base, 'POST', '/v1/auth/logout', { ...lan, cookie: `linora_session=${token}`, 'x-csrf-token': csrfToken });
    assert.equal(out.status, 204);
    assert.ok(out.cookies.some((c) => c.startsWith('linora_session=;') && /Max-Age=0/.test(c)), out.cookies.join(' | '));
    // the same stack on its default host: __Host- + Secure
    const c = new Client(s.base);
    const r = await c.post('/v1/auth/signup', { email: `def${email}`, password: 'correct horse battery', name: 'Def' });
    assert.equal(r.status, 200);
    for (const sc of r.headers.getSetCookie()) {
      assert.match(sc, /^__Host-linora_(session|csrf)=/);
      assert.match(sc, /; Secure/);
    }
  } finally {
    await s.stop();
  }
});

test('ADR 0905: realtime tokens carry the caller origin when it is allowed; anything else gets LINORA_REALTIME_URL', { skip: dbSkip }, async () => {
  const s = await startStack({ env: LAN_ENV });
  try {
    const u = await newUser(s.base);
    const { fileId } = await newProjectWithFile(u);
    const url = async (origin: string | null) => {
      u.origin = origin;
      const r = await u.post('/v1/realtime/token', { fileId });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body.url as string;
    };
    assert.equal(await url(LAN), `ws://192.168.1.20:8080/v1/realtime?file=${fileId}`);
    assert.equal(await url(ORIGIN), `ws://app.test/v1/realtime?file=${fileId}`);
    // same-origin with Host passes the CSRF check (ADR 0302) but is not on the list: never reflected
    assert.equal(await url(s.base), `ws://127.0.0.1:9/v1/realtime?file=${fileId}`);
    // a foreign origin is refused before any URL is chosen
    u.origin = 'http://evil.test';
    assert.equal((await u.post('/v1/realtime/token', { fileId })).status, 403);
    // PAT scripts and the MCP send no Origin: LINORA_REALTIME_URL (the MCP rewrites it, ADR 0604)
    u.origin = ORIGIN;
    const pat = await makePat(u, ['files:read']);
    const viaPat = await Client.pat(s.base, pat.secret).post('/v1/realtime/token', { fileId });
    assert.equal(viaPat.body.url, `ws://127.0.0.1:9/v1/realtime?file=${fileId}`);
  } finally {
    await s.stop();
  }
});

test('invalid credentials are generic and failures are audited (rate-aggregated)', { skip: dbSkip }, async () => {
  const s = await startStack();
  try {
    const u = await newUser(s.base);
    const c = new Client(s.base);
    const wrong = await c.post('/v1/auth/login', { email: u.email, password: 'wrong password!' });
    const unknown = await c.post('/v1/auth/login', { email: 'nobody@example.com', password: 'wrong password!' });
    assert.equal(wrong.status, 401);
    assert.deepEqual(wrong.body, unknown.body);
    assert.equal(wrong.body.error, 'invalid_credentials');
    for (let i = 0; i < 3; i++) await c.post('/v1/auth/login', { email: u.email, password: 'wrong again!!' });
    // first failure per (email, ip) window is written at once; the rest are aggregated
    let rows = await s.db.sql<{ target: string; detail: { count: number } }[]>`select target, detail from audit_log where action = 'login.failed' and target = ${u.email.toLowerCase()}`;
    assert.equal(rows.length, 1);
    await s.api.app.loginFailures.flush(Infinity);
    rows = await s.db.sql`select target, detail from audit_log where action = 'login.failed' and target = ${u.email.toLowerCase()} order by id`;
    assert.deepEqual(rows.map((r) => r.detail.count), [1, 3]);
    const [actor] = await s.db.sql`select actor_id from audit_log where action = 'login.failed' and target = ${u.email.toLowerCase()} limit 1`;
    assert.equal(actor.actor_id, u.userId);
  } finally {
    await s.stop();
  }
});

test('brute force: per-account lockout after repeated failures, per-IP limit on auth routes', { skip: dbSkip }, async () => {
  const s = await startStack({ env: { LINORA_API_AUTH_BURST: '15' } });
  try {
    const u = await newUser(s.base);
    const c = new Client(s.base);
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await c.post('/v1/auth/login', { email: u.email, password: 'bad password' + i })).status);
    assert.deepEqual(statuses.slice(0, 10), Array(10).fill(401));
    assert.equal(statuses[10], 429);
    // Locked even with the right password until the bucket refills.
    const locked = await c.post('/v1/auth/login', { email: u.email, password: u.password });
    assert.equal(locked.status, 429);
    assert.ok(Number(locked.headers.get('retry-after')) >= 1);
    // The IP bucket (15) is exhausted next, for any account.
    let last = 0;
    for (let i = 0; i < 5; i++) last = (await c.post('/v1/auth/login', { email: 'x@example.com', password: 'whatever!' })).status;
    assert.equal(last, 429);
  } finally {
    await s.stop();
  }
});

test('CSRF: session mutations need an allowed Origin and the X-CSRF-Token; GETs and PATs do not', { skip: dbSkip }, async () => {
  const s = await startStack();
  try {
    const u = await newUser(s.base);
    assert.equal((await u.post('/v1/projects', { name: 'ok' })).status, 200);
    // Missing token
    u.sendCsrf = false;
    let r = await u.post('/v1/projects', { name: 'nope' });
    assert.equal(r.status, 403);
    assert.match(r.body.message, /CSRF/);
    // Wrong token
    u.sendCsrf = true;
    const good = u.csrf;
    u.csrf = Buffer.alloc(32, 7).toString('base64url');
    assert.equal((await u.post('/v1/projects', { name: 'nope' })).status, 403);
    u.csrf = good;
    // Cross-site origin, and no origin at all
    u.origin = 'https://evil.example';
    assert.equal((await u.post('/v1/projects', { name: 'nope' })).status, 403);
    u.origin = null;
    assert.equal((await u.post('/v1/projects', { name: 'nope' })).status, 403);
    // DELETE without a body is covered too
    u.origin = ORIGIN;
    const { projectId } = await newProjectWithFile(u);
    u.sendCsrf = false;
    assert.equal((await u.del(`/v1/projects/${projectId}`)).status, 403);
    // Form-encoded bodies (the only kind a cross-site form can send) are refused
    u.sendCsrf = true;
    r = await u.req('POST', '/v1/projects', undefined, { 'content-type': 'application/x-www-form-urlencoded' });
    assert.equal(r.status, 400);
    // GETs need no token
    u.sendCsrf = false;
    assert.equal((await u.get('/v1/projects')).status, 200);
    // Login from a foreign origin is refused (login CSRF)
    const evil = new Client(s.base);
    evil.origin = 'https://evil.example';
    assert.equal((await evil.post('/v1/auth/login', { email: u.email, password: u.password })).status, 403);
    // Only 2 projects were created: the first and newProjectWithFile's.
    assert.equal((await u.get('/v1/projects')).body.length, 2);
    // GET /v1/me re-issues the CSRF token for page reloads.
    u.csrf = null;
    const me = await u.get('/v1/me');
    assert.equal(me.headers.get('x-csrf-token'), good);
  } finally {
    await s.stop();
  }
});

test('CORS: credentialed only for allowed origins; preflight answers', { skip: dbSkip }, async () => {
  const s = await startStack();
  try {
    const pre = await fetch(`${s.base}/v1/projects`, { method: 'OPTIONS', headers: { origin: ORIGIN, 'access-control-request-method': 'POST' } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN);
    assert.equal(pre.headers.get('access-control-allow-credentials'), 'true');
    assert.match(pre.headers.get('access-control-allow-headers') ?? '', /X-CSRF-Token/);
    const evil = await fetch(`${s.base}/v1/projects`, { method: 'OPTIONS', headers: { origin: 'https://evil.example' } });
    assert.equal(evil.headers.get('access-control-allow-origin'), null);
    const r = await fetch(`${s.base}/v1/me`);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.match(r.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
    assert.equal(r.headers.get('cache-control'), 'no-store');
  } finally {
    await s.stop();
  }
});

test('logout revokes the session on every replica; login rotates the session', { skip: dbSkip }, async () => {
  const s = await startStack();
  try {
    const u = await newUser(s.base);
    const r2 = await s.replica();
    const onReplica = new Client(r2.base);
    onReplica.cookies = new Map(u.cookies);
    onReplica.csrf = u.csrf;
    assert.equal((await onReplica.get('/v1/me')).status, 200); // cached on the replica now
    const stolen = new Map(u.cookies);
    assert.equal((await u.post('/v1/auth/logout')).status, 204);
    assert.equal(u.cookies.size, 0);
    assert.equal((await u.get('/v1/me')).status, 401);
    const ms = await eventually(async () => (await onReplica.get('/v1/me')).status === 401);
    assert.ok(ms < 1000, `replica saw the revocation after ${ms} ms`);
    // Rotation: logging in again with an old cookie present replaces it.
    const c = new Client(s.base);
    await c.post('/v1/auth/login', { email: u.email, password: u.password });
    const first = c.cookies.get('linora_session');
    await c.post('/v1/auth/login', { email: u.email, password: u.password });
    assert.notEqual(c.cookies.get('linora_session'), first);
    const old = new Client(s.base);
    old.cookies.set('linora_session', first!);
    assert.equal((await old.get('/v1/me')).status, 401);
    const thief = new Client(s.base);
    thief.cookies = stolen;
    assert.equal((await thief.get('/v1/me')).status, 401);
  } finally {
    await s.stop();
  }
});

test('config refuses to start without secrets and reports every problem', () => {
  assert.throws(() => loadApiConfig({ NODE_ENV: 'test' }), /DATABASE_URL is required[\s\S]*LINORA_TOKEN_KEYS \(or the per-purpose[^)]*\) is required/);
  // SR-07: the API needs the rt and svc:api purposes; a doc-worker keyring alone is refused
  assert.throws(() => loadApiConfig({ NODE_ENV: 'test', DATABASE_URL: 'postgres://x@y/z', LINORA_TOKEN_KEYS_SVC_API: 'k:' + Buffer.alloc(32).toString('base64') }), /token keys missing for rt/);
  assert.throws(() => loadApiConfig({ ...testEnv('postgres://x@y/z', 'k:' + Buffer.alloc(32).toString('base64')), LINORA_ALLOWED_ORIGINS: 'evil', LINORA_REALTIME_URL: 'http://x' }), /LINORA_ALLOWED_ORIGINS[\s\S]*LINORA_REALTIME_URL/);
});

test('SR-21: LINORA_SIGNUP=invite admits only allow-listed addresses, before any account lookup', { skip: dbSkip }, async () => {
  const s = await startStack({ env: { LINORA_SIGNUP: 'invite', LINORA_SIGNUP_ALLOWLIST: '@acme.test, Boss@Other.test' } });
  try {
    const su = (email: string) => new Client(s.base).post('/v1/auth/signup', { email, password: 'correct horse battery', name: 'X' });
    assert.equal((await su(`a${Date.now()}@acme.test`)).status, 200);
    assert.equal((await su('boss@other.test')).status, 200, 'exact address, case-insensitive');
    const refused = await su('mallory@evil.test');
    assert.equal(refused.status, 403);
    assert.match(refused.body.message, /invitation/);
    // an existing account outside the list gets the same 403 (no enumeration through signup)
    assert.equal((await su('boss@other.test')).status, 409, 'allowed address: the usual conflict');
    assert.equal((await su('sub.boss@other.test')).status, 403);
    assert.equal((await su('x@acme.test.evil.test')).status, 403, 'suffix must match the whole domain');
  } finally {
    await s.stop();
  }
  // defaults: production is invite-only, development open
  const { loadApiConfig } = await import('../src/index.ts');
  const k = 'k:' + Buffer.alloc(32, 1).toString('base64');
  assert.equal(loadApiConfig({ NODE_ENV: 'production', DATABASE_URL: 'postgres://x@y/z', LINORA_TOKEN_KEYS: k }).signup, 'invite');
  assert.equal(loadApiConfig({ NODE_ENV: 'development', DATABASE_URL: 'postgres://x@y/z', LINORA_TOKEN_KEYS: k }).signup, 'open');
});

test('SR-19: adding members by email is rate-limited per user (account enumeration)', { skip: dbSkip }, async () => {
  const s = await startStack({ env: { LINORA_API_RATE_MEMBER_LOOKUP_PER_SEC: '1', LINORA_API_RATE_MEMBER_LOOKUP_BURST: '5' } });
  try {
    const owner = await newUser(s.base);
    const p = await owner.post('/v1/projects', { name: 'P' });
    const st: number[] = [];
    for (let i = 0; i < 7; i++) st.push((await owner.post(`/v1/projects/${p.body.id}/members`, { email: `nobody${i}@probe.test`, role: 'viewer' })).status);
    assert.deepEqual(st, [404, 404, 404, 404, 404, 429, 429]);
  } finally {
    await s.stop();
  }
});
