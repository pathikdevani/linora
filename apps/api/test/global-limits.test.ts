// Global rate limits (ADR 0306), trusted proxies (SR-06), IPv6 /64 keys and safe eviction (SR-10), and
// login lockout per (account, client) plus a loose per-account cap (SR-13).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger, type Sql } from '@linorahq/server-common';
import { RateLimiter, RateSync } from '../src/ratelimit.ts';
import { Client, dbSkip, newUser, sleep, startStack } from './support/harness.ts';

const quiet = createLogger({ name: 't', level: 'silent' });

test('user buckets are global across replicas (and per replica with LINORA_API_RATE_STORE=local)', { skip: dbSkip }, async () => {
  const env = { LINORA_API_RATE_USER_PER_SEC: '1', LINORA_API_RATE_USER_BURST: '6', LINORA_API_RATE_SYNC_MS: '20' };
  const s = await startStack({ env });
  try {
    const b = await s.replica();
    const u = await newUser(s.base);
    const onB = new Client(b.base);
    onB.cookies = u.cookies;
    onB.csrf = u.csrf;
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      statuses.push((await (i % 2 ? onB : u).get('/v1/me')).status);
      await sleep(45);
    }
    const ok = statuses.filter((x) => x === 200).length;
    // 6 burst + ~0.5 token refilled over the run; a per-replica limiter would allow all 12
    assert.ok(ok >= 6 && ok <= 7, `global: ${ok} of 12 allowed (${statuses})`);
    assert.ok(statuses.slice(-4).every((x) => x === 429), 'both replicas refuse once the global bucket is empty');
  } finally {
    await s.stop();
  }
  const local = await startStack({ env: { ...env, LINORA_API_RATE_STORE: 'local' } });
  try {
    const b = await local.replica();
    const u = await newUser(local.base);
    const onB = new Client(b.base);
    onB.cookies = u.cookies;
    onB.csrf = u.csrf;
    let ok = 0;
    for (let i = 0; i < 12; i++) if ((await (i % 2 ? onB : u).get('/v1/me')).status === 200) ok++;
    assert.equal(ok, 12, 'local store: each replica has its own bucket');
  } finally {
    await local.stop();
  }
});

test('X-Forwarded-For is honoured only from trusted proxies; IPv6 clients share their /64 bucket', { skip: dbSkip }, async () => {
  const limit = { LINORA_API_RATE_IP_PER_SEC: '1', LINORA_API_RATE_IP_BURST: '3' };
  const untrusted = await startStack({ env: limit });
  try {
    const c = new Client(untrusted.base);
    const st: number[] = [];
    // a client rotating spoofed headers is still one bucket (its socket address)
    for (let i = 0; i < 5; i++) st.push((await c.get('/v1/me', { 'x-forwarded-for': `198.51.100.${i}` })).status);
    assert.deepEqual(st, [401, 401, 401, 429, 429]);
  } finally {
    await untrusted.stop();
  }
  const trusted = await startStack({ env: { ...limit, LINORA_TRUSTED_PROXIES: '127.0.0.1, ::1' } });
  try {
    const c = new Client(trusted.base);
    const from = async (xff: string) => (await c.get('/v1/me', { 'x-forwarded-for': xff })).status;
    // each real client behind the proxy gets its own bucket; left-most (spoofable) entries do not matter
    assert.deepEqual([await from('6.6.6.6, 203.0.113.1'), await from('7.7.7.7, 203.0.113.1'), await from('203.0.113.1')], [401, 401, 401]);
    assert.equal(await from('8.8.8.8, 203.0.113.1'), 429, 'spoofed left-most entries share the real client bucket');
    assert.equal(await from('203.0.113.2'), 401, 'another client is unaffected');
    // IPv6: every address of one /64 is one bucket
    for (let i = 0; i < 3; i++) assert.equal(await from(`2001:db8:5:6::${i + 1}`), 401);
    assert.equal(await from('2001:db8:5:6:ffff:1:2:3'), 429, 'same /64');
    assert.equal(await from('2001:db8:5:7::1'), 401, 'next /64');
  } finally {
    await trusted.stop();
  }
});

test('login lockout: per (account, client) and global across replicas; others keep logging in; loose per-account cap', { skip: dbSkip }, async () => {
  const s = await startStack({ env: { LINORA_TRUSTED_PROXIES: '127.0.0.1, ::1', LINORA_API_RATE_SYNC_MS: '20' } });
  try {
    const b = await s.replica();
    const victim = await newUser(s.base);
    const login = (base: string, ip: string, password: string) =>
      new Client(base).post('/v1/auth/login', { email: victim.email, password }, { 'x-forwarded-for': ip });
    // an attacker alternating replicas burns its own (email, ip) bucket: 10 failures, then 429 on both
    const st: number[] = [];
    for (let i = 0; i < 12; i++) {
      st.push((await login(i % 2 ? b.base : s.base, '198.51.100.66', 'wrong password!')).status);
      await sleep(30);
    }
    // 10 + at most one per other replica that had not synced yet (bounded overshoot, ADR 0306)
    const failed = st.filter((x) => x === 401).length;
    assert.ok(failed >= 10 && failed <= 11, `${st}`);
    assert.equal(st.at(-1), 429);
    assert.equal((await login(s.base, '198.51.100.66', victim.password)).status, 429, 'even the right password from the locked client');
    // the real owner, elsewhere, is not locked out (SR-13)
    assert.equal((await login(b.base, '203.0.113.50', victim.password)).status, 200);
    // distributed guessing: 100 failures per account per hour from anywhere (the attacker's count too), then capped
    let total = failed;
    let capped = false;
    for (let ipn = 1; ipn <= 20 && !capped; ipn++) {
      for (let k = 0; k < 10; k++) {
        const r = (await login(ipn % 2 ? b.base : s.base, `192.0.2.${ipn}`, 'nope nope nope')).status;
        if (r === 429) {
          capped = true;
          break;
        }
        assert.equal(r, 401);
        total++;
      }
      await sleep(25);
    }
    assert.ok(capped && total >= 100 && total <= 102, `capped after ${total} failures`);
    await sleep(60);
    assert.equal((await login(s.base, '192.0.2.200', victim.password)).status, 429, 'per-account cap reached (100 failures)');
  } finally {
    await s.stop();
  }
});

test('buckets: depleted ones survive eviction; a full map refuses new keys; sync merges replicas and fails open', async () => {
  const lim = new RateLimiter({ perSec: 1, burst: 2 }, 4, 'x');
  lim.attachSync(); // this part drives beginSync/adopt by hand, as RateSync does
  const t = 1_000_000;
  assert.equal(lim.take('attacker', t), 0);
  assert.equal(lim.take('attacker', t), 0);
  assert.ok(lim.take('attacker', t) > 0, 'depleted');
  for (const k of ['a', 'b', 'c']) lim.take(k, t);
  // map full (4): a new key is refused rather than evicting the depleted attacker bucket
  assert.ok(lim.take('new', t + 10) > 0);
  assert.equal(lim.refusedNew, 1);
  lim.beginSync(); // nothing pending any more once synced
  for (const k of ['attacker', 'a', 'b', 'c']) lim.adopt(k, k === 'attacker' ? 0 : 2, t + 10);
  // full buckets with nothing to sync are swept; the depleted one stays and is still depleted
  assert.equal(lim.take('new', t + 20), 0, 'room after sweeping full buckets');
  assert.ok(lim.take('attacker', t + 20) > 0, 'eviction never resets a depleted bucket');

  // sync against a failing store: requests keep working locally and consumption is retried
  const failing = (async () => {
    throw new Error('db down');
  }) as unknown as Sql;
  const l2 = new RateLimiter({ perSec: 1, burst: 5 }, 100, 'y');
  const sync = new RateSync(failing, [l2], 1000, quiet); // attaching starts tracking consumption
  l2.take('k', t);
  await sync.tick();
  assert.equal(sync.stats.errors, 1);
  assert.ok(l2.dirty.has('k'), 'kept for the next sync');
  assert.equal(l2.beginSync()[0][1], 1, 'pending consumption preserved');

  // hot path cost: refill + take + dirty mark
  const hot = new RateLimiter({ perSec: 1e9, burst: 1e9 }, 100_000, 'z');
  const keys = Array.from({ length: 1000 }, (_, i) => `user-${i}`);
  const n = 1_000_000;
  const t0 = performance.now();
  for (let i = 0; i < n; i++) hot.take(keys[i % 1000], t + i);
  const ns = ((performance.now() - t0) * 1e6) / n;
  console.log(`rate limiter take(): ${ns.toFixed(0)} ns/op`);
  assert.ok(ns < 2000, `${ns} ns/op`);
});

test('local store (S2-S2): with no sync attached, used keys are evictable once full again; depleted ones still stay', () => {
  const N = 1000;
  const lim = new RateLimiter({ perSec: 10, burst: 2 }, N, 'local');
  const t = 1_000_000;
  assert.equal(lim.take('attacker', t, 2), 0);
  for (let i = 1; i < N; i++) assert.equal(lim.take(`ip-${i}`, t), 0);
  assert.equal(lim.size, N);
  assert.equal(lim.dirty.size, 0, 'nothing tracked for a sync that does not exist');
  // still refilling: the map is full of non-evictable buckets, a new key is refused (fail closed, SR-10)
  assert.ok(lim.take('new-1', t + 10) > 0);
  assert.equal(lim.refusedNew, 1);
  // 150 ms later every one-token bucket is full again: they are swept and a new client is admitted. Before the
  // fix their pending consumption pinned them forever (only RateSync.beginSync cleared it).
  assert.equal(lim.take('new-1', t + 150), 0, 'a new key is admitted');
  assert.equal(lim.size, 2, 'swept down to the depleted attacker (refilled 1.5 of 2) and the new key');
  assert.ok(lim.take('attacker', t + 150, 2) > 0, 'the depleted bucket survived the sweep with its level');
  // peek(refresh) reserves a bucket for keys it can track and reads a key it cannot track as empty
  const small = new RateLimiter({ perSec: 1, burst: 3 }, 2, 'lock');
  assert.equal(small.peek('a', t, true), 3);
  assert.equal(small.take('a', t, 3), 0);
  assert.equal(small.take('b', t, 3), 0);
  assert.equal(small.peek('c', t, true), 0, 'map full of depleted buckets: cannot track c, so no tokens');
  assert.equal(small.peek('c', t), 3, 'a plain peek (no tracking) is unchanged');
  assert.equal(small.dirty.size, 0);
  // with a sync attached, consumption is tracked until the sync collects it (unchanged)
  const synced = new RateLimiter({ perSec: 10, burst: 2 }, 10, 'pg');
  new RateSync((async () => []) as unknown as Sql, [synced], 1000, quiet);
  synced.take('k', t);
  assert.ok(synced.dirty.has('k'));
  assert.deepEqual(synced.beginSync(t), [['k', 1]]);
});

test('login lockout fails closed (S2-S2): a new (account, client) pair the full lockout map cannot track is refused', { skip: dbSkip }, async () => {
  const s = await startStack({ env: { LINORA_API_RATE_STORE: 'local' } });
  try {
    const tracked = await newUser(s.base);
    const other = await newUser(s.base);
    const login = (u: { email: string }, password: string) => new Client(s.base).post('/v1/auth/login', { email: u.email, password });
    // one failure: this pair has a (non-full, so non-evictable) bucket
    assert.equal((await login(tracked, 'wrong password!')).status, 401);
    // an attacker fills the rest of the per-(account, client) map with depleted buckets
    const lim = s.api.app.limits.loginFail;
    const now = Date.now();
    for (let i = 0; lim.size < 100_000; i++) assert.equal(lim.take(`filler-${i}@x.test|198.51.100.${i}`, now, lim.burst), 0);
    const refused0 = lim.refusedNew;
    // a new pair cannot be tracked: refused before the password is checked (before the fix: 401 for ever, no lockout)
    for (const pw of ['wrong password!', other.password]) {
      const r = await login(other, pw);
      assert.equal(r.status, 429, `${pw}: ${r.status}`);
    }
    assert.ok(lim.refusedNew > refused0, 'counted in linora_api_rate_refused_new_total');
    // a pair already tracked keeps working
    assert.equal((await login(tracked, tracked.password)).status, 200);
  } finally {
    await s.stop();
  }
});
