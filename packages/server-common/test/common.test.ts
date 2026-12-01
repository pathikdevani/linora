import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigError, DEV_DB_PASSWORDS, DEV_S3_SECRETS, devSecretProblems, envReader, loadServerConfig } from '../src/config.ts';
import { createLogger } from '../src/log.ts';
import { MetricsRegistry } from '../src/metrics.ts';
import { generateTokenKey } from '../src/token.ts';
import { trimSlashes, trimTrailingSlashes } from '../src/url.ts';
import { S3BlobStore } from '../src/blob/index.ts';

test('loadServerConfig reads required settings and applies defaults', () => {
  const cfg = loadServerConfig({ NODE_ENV: 'development', DATABASE_URL: 'postgres://linora:linora@localhost:5432/linora', LINORA_TOKEN_KEYS: generateTokenKey('dev') });
  assert.equal(cfg.nodeEnv, 'development');
  assert.equal(cfg.logLevel, 'debug');
  assert.equal(cfg.blobDir, '.data/blobs');
  assert.equal(cfg.tokenKeys?.purposes.rt?.signer.kid, 'dev');
  // SR-17: an unset NODE_ENV is production (secure defaults), never development
  const unset = loadServerConfig({ DATABASE_URL: 'postgres://x@db/linora' }, { tokenKeys: false });
  assert.equal(unset.nodeEnv, 'production');
  assert.equal(unset.logLevel, 'info');
  const prod = loadServerConfig({ NODE_ENV: 'production', DATABASE_URL: 'postgres://x@db/linora' }, { tokenKeys: false });
  assert.equal(prod.logLevel, 'info');
  assert.equal(prod.tokenKeys, null);
});

test('production refuses the published development secrets unless LINORA_ALLOW_DEV_SECRETS=1 (ADR 0906)', () => {
  const dev = { DATABASE_URL: 'postgres://linora:linora@db:5432/linora', LINORA_S3_SECRET_ACCESS_KEY: 'linoradevsecret' };
  for (const nodeEnv of [undefined, 'production']) {
    try {
      loadServerConfig({ NODE_ENV: nodeEnv, ...dev }, { tokenKeys: false });
      assert.fail('expected ConfigError');
    } catch (err) {
      assert.ok(err instanceof ConfigError);
      assert.equal(err.problems.length, 2, err.message);
      assert.match(err.message, /DATABASE_URL uses the published development password/);
      assert.match(err.message, /LINORA_S3_SECRET_ACCESS_KEY is the published development secret/);
      assert.doesNotMatch(err.message, /linoradevsecret|linora:linora/, 'the secret itself is never echoed');
    }
  }
  // percent-encoded is the same password
  assert.deepEqual(devSecretProblems({ DATABASE_URL: 'postgres://linora:%6cinora@db/linora' }).length, 1);
  assert.deepEqual(devSecretProblems({ DATABASE_URL: 'postgres://linora:Zq8Rk2@db/linora', LINORA_S3_SECRET_ACCESS_KEY: 'x7Yv0' }), []);
  assert.deepEqual(devSecretProblems({ DATABASE_URL: 'postgres://linora@db/linora' }), [], 'no password (peer auth, passfile) is fine');
  assert.equal(loadServerConfig({ NODE_ENV: 'development', ...dev }, { tokenKeys: false }).nodeEnv, 'development');
  assert.equal(loadServerConfig({ NODE_ENV: 'test', ...dev }, { tokenKeys: false }).nodeEnv, 'test');
  assert.equal(loadServerConfig({ NODE_ENV: 'production', LINORA_ALLOW_DEV_SECRETS: '1', ...dev }, { tokenKeys: false }).nodeEnv, 'production');
});

test('the refused development secrets match what .env.example, docker-compose.yml and CI publish', () => {
  const root = join(import.meta.dirname, '..', '..', '..');
  const read = (f: string) => readFileSync(join(root, f), 'utf8');
  const example = read('.env.example');
  const db = /^DATABASE_URL=(\S+)$/m.exec(example)?.[1];
  assert.ok(db, '.env.example sets DATABASE_URL');
  assert.ok(DEV_DB_PASSWORDS.includes(decodeURIComponent(new URL(db).password)), '.env.example DB password');
  const s3 = /^#?\s*LINORA_S3_SECRET_ACCESS_KEY=(\S+)$/m.exec(example)?.[1];
  assert.ok(s3 && DEV_S3_SECRETS.includes(s3), '.env.example S3 secret');
  const compose = read('docker-compose.yml');
  const composeDb = /POSTGRES_PASSWORD: \$\{LINORA_DEV_DB_PASSWORD:-([^}]+)\}/.exec(compose)?.[1];
  const composeS3 = /ROOT_SECRET_ACCESS_KEY: \$\{LINORA_DEV_S3_PASSWORD:-([^}]+)\}/.exec(compose)?.[1];
  assert.ok(composeDb && DEV_DB_PASSWORDS.includes(composeDb), 'docker-compose.yml DB password default');
  assert.ok(composeS3 && DEV_S3_SECRETS.includes(composeS3), 'docker-compose.yml S3 secret default');
  const ci = read('.github/workflows/ci.yml');
  for (const m of ci.matchAll(/DATABASE_URL: (postgres:\/\/\S+)/g)) assert.ok(DEV_DB_PASSWORDS.includes(new URL(m[1]).password), 'ci.yml DB password');
  for (const m of ci.matchAll(/(?:LINORA_S3_SECRET_ACCESS_KEY|ROOT_SECRET_ACCESS_KEY): (\S+)/g)) assert.ok(DEV_S3_SECRETS.includes(m[1]), 'ci.yml S3 secret');
});

test('loadServerConfig reports every problem at once', () => {
  try {
    loadServerConfig({ NODE_ENV: 'staging', LINORA_LOG_LEVEL: 'loud', LINORA_TOKEN_KEYS: 'a:short' });
    assert.fail('expected ConfigError');
  } catch (err) {
    assert.ok(err instanceof ConfigError);
    assert.equal(err.problems.length, 4, err.message);
    assert.match(err.message, /DATABASE_URL is required/);
    assert.match(err.message, /LINORA_TOKEN_KEYS/);
  }
});

test('envReader parses ints, bools and enums', () => {
  const r = envReader({ A: '12', B: 'true', C: 'x', D: '99', E: ' ' });
  assert.equal(r.int('A', 0), 12);
  assert.equal(r.bool('B', false), true);
  assert.equal(r.oneOf('C', ['x', 'y'], 'y'), 'x');
  assert.equal(r.int('D', 5, { max: 10 }), 5);
  assert.equal(r.str('E', 'fallback'), 'fallback');
  assert.throws(() => r.done(), /D must be an integer <= 10/);
});

test('logger writes JSON lines, filters levels, redacts secrets', () => {
  const lines: string[] = [];
  const log = createLogger({ name: 'api', level: 'info', base: { inst: 1 }, write: (l) => lines.push(l), now: () => 0 });
  log.debug('hidden');
  log.info('hello', { userId: 'u1', token: 'linora_pat_secret', nested: { Password: 'p' } });
  log.child({ req: 7 }).warn('child', { err: new Error('boom') });
  assert.equal(lines.length, 2);
  const a = JSON.parse(lines[0]);
  assert.deepEqual(a, { t: '1970-01-01T00:00:00.000Z', level: 'info', name: 'api', msg: 'hello', inst: 1, userId: 'u1', token: '[redacted]', nested: { Password: '[redacted]' } });
  const b = JSON.parse(lines[1]);
  assert.equal(b.req, 7);
  assert.equal(b.err.message, 'boom');
  assert.equal(log.enabled('debug'), false);
});

test('metrics registry renders Prometheus text', () => {
  const reg = new MetricsRegistry();
  const c = reg.counter('linora_ops_total', 'Ops accepted.', { tier: 'realtime' });
  const g = reg.gauge('linora_rooms', 'Open rooms.');
  const h = reg.histogram('linora_commit_ms', 'Commit latency.', [1, 10]);
  reg.gaugeFn('linora_answer', 'Read at scrape.', () => 42);
  c.inc();
  c.inc(4);
  g.set(3);
  for (const v of [0.5, 5, 50]) h.observe(v);
  const text = reg.render();
  assert.match(text, /# TYPE linora_ops_total counter\nlinora_ops_total\{tier="realtime"\} 5\n/);
  assert.match(text, /linora_rooms 3\n/);
  assert.match(text, /linora_commit_ms_bucket\{le="1"\} 1\nlinora_commit_ms_bucket\{le="10"\} 2\nlinora_commit_ms_bucket\{le="\+Inf"\} 3\nlinora_commit_ms_sum 55.5\nlinora_commit_ms_count 3\n/);
  assert.match(text, /linora_answer 42\n/);
  assert.throws(() => reg.counter('linora_ops_total', 'dup', { tier: 'realtime' }), /already registered/);
  assert.throws(() => reg.gauge('linora_ops_total', 'kind'), /already registered as counter/);
  assert.throws(() => reg.counter('bad-name', 'x'), /invalid metric name/);
});

test('slash trimming is linear: long runs of "/" that are not at the end cost one pass (CodeQL js/polynomial-redos)', () => {
  assert.deepEqual(['ws://rt:8788//', 'http://a/b', '/', '', 'a/'].map(trimTrailingSlashes), ['ws://rt:8788', 'http://a/b', '', '', 'a']);
  assert.deepEqual(['//p//', 'p', '/a/b/', '///'].map(trimSlashes), ['p', 'p', 'a/b', '']);
  // /\/+$/ on a backtracking engine retries this run of '/' from every position: ~2e10 steps for 200K characters
  const evil = 'http://a' + '/'.repeat(200_000) + 'x';
  const t0 = performance.now();
  assert.equal(trimTrailingSlashes(evil), evil);
  assert.equal(trimSlashes(evil + '/'), evil);
  const store = new S3BlobStore({ endpoint: 'http://127.0.0.1:1/', region: 'us-east-1', bucket: 'linora-blobs', credentials: { accessKeyId: 'a', secretAccessKey: 'b' }, forcePathStyle: true, prefix: '/'.repeat(100_000) + 'p' + '/'.repeat(100_000) });
  assert.equal((store as unknown as { cfg: { prefix: string } }).cfg.prefix, 'p/');
  store.close();
  assert.ok(performance.now() - t0 < 100, `${performance.now() - t0} ms`);
});
