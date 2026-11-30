// ADR 0308 end to end on an S3-compatible bucket: the compactor writes snapshots there, a doc worker
// materializes from it, and the API (child process, LINORA_BLOB_STORE=s3) streams the snapshot to a client.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { connect, createServer } from 'node:net';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { createTestBucket, createTestDatabase, databaseUnavailable, s3Unavailable, strictSkip, type TestBucket, type TestDatabase } from '@linorahq/server-common/testing';
import { compactPage } from '../src/compactor/compact.ts';
import { SnapshotWriter } from '../src/compactor/writes.ts';
import { Store } from '../src/store.ts';
import { startWorker, type DocWorker } from '../src/worker/server.ts';
import { apiToken, call, journal, OpGen, quietLog, seedTenant, testKeys, workerConfig } from './helpers.ts';

const API_MAIN = resolve(import.meta.dirname, '../../api/src/main.ts');
const skip = (await databaseUnavailable()) ?? (await s3Unavailable());
const keys = testKeys();
let db: TestDatabase;
let bucket: TestBucket;
let worker: DocWorker | null = null;
let api: ChildProcess | null = null;

const freePort = () =>
  new Promise<number>((res) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
  });

before(async () => {
  if (skip) return;
  db = await createTestDatabase();
  bucket = await createTestBucket();
});
after(async () => {
  if (api && api.exitCode === null) {
    await new Promise<void>((r) => {
      api!.once('exit', () => r());
      api!.kill('SIGTERM');
    });
  }
  await worker?.close();
  if (bucket) await bucket.drop();
  if (db) await db.drop();
});

test('compactor -> S3 -> doc worker and API snapshot route', { skip: skip ?? false }, async (t) => {
  const tenant = await seedTenant(db);
  const gen = new OpGen(tenant.pageId, 42);
  await journal(db, tenant, gen.batches(200, 5));
  const store = new Store(db.sql, bucket.store, 256 * 1024 * 1024);
  const res = await compactPage(store, new SnapshotWriter(db.sql, bucket.store, 'blob'), tenant.pageId);
  assert.equal(res?.outcome, 'saved');
  const [row] = await db.sql<{ blob_key: string }[]>`select blob_key from page_snapshots where page_id = ${tenant.pageId} order by seq desc limit 1`;
  assert.ok((await bucket.store.list()).includes(row.blob_key), 'snapshot blob is in the bucket');
  // a doc worker configured for S3 materializes from the bucket
  const dir = '/nonexistent-blob-dir';
  worker = await startWorker(workerConfig(db, keys.ring, dir, { server: { nodeEnv: 'test', logLevel: 'silent', databaseUrl: db.url, tokenKeys: keys.ring, blobDir: dir, blob: { kind: 's3', s3: bucket.config } } }), { sql: db.sql, log: quietLog, ring: keys.ring });
  const sum = await call(worker.port, tenant, 'summary', { token: apiToken(keys.ring, tenant.fileId) });
  assert.equal(sum.status, 200);
  assert.equal(sum.json.seq, 200);
  assert.equal(sum.json.nodeCount, gen.ref.nodeCount);
  // the API streams the same bytes from S3
  const port = await freePort();
  const c = bucket.config;
  api = spawn(process.execPath, [API_MAIN], {
    env: {
      ...process.env, NODE_ENV: 'test', LINORA_LOG_LEVEL: 'error', DATABASE_URL: db.url, LINORA_TOKEN_KEYS: keys.raw, LINORA_API_HOST: '127.0.0.1', LINORA_API_PORT: String(port), LINORA_API_METRICS_PORT: '0',
      LINORA_BLOB_STORE: 's3', LINORA_S3_ENDPOINT: c.endpoint, LINORA_S3_REGION: c.region, LINORA_S3_BUCKET: c.bucket, LINORA_S3_ACCESS_KEY_ID: c.credentials.accessKeyId, LINORA_S3_SECRET_ACCESS_KEY: c.credentials.secretAccessKey, LINORA_S3_FORCE_PATH_STYLE: '1',
      LINORA_ALLOWED_ORIGINS: 'http://localhost:5173', LINORA_ARGON2_CONCURRENCY: '1',
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const up = await (async () => {
    for (let i = 0; i < 150; i++) {
      const ok = await new Promise<boolean>((r) => {
        const s = connect(port, '127.0.0.1');
        s.once('connect', () => (s.destroy(), r(true)));
        s.once('error', () => r(false));
      });
      if (ok) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })();
  if (!up) return strictSkip(t, 'api did not start');
  const base = `http://127.0.0.1:${port}`;
  // the seeded user has no password: give the tenant a PAT-less session through signup + membership
  const signup = await fetch(`${base}/v1/auth/signup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: `s3-${Date.now()}@test.dev`, password: 'correct horse battery', name: 'S3' }) });
  assert.equal(signup.status, 200);
  const me = (await signup.json()) as { user: { id: string } };
  const cookie = signup.headers.getSetCookie().map((x) => x.split(';')[0]).join('; ');
  await db.sql`insert into project_members (project_id, user_id, role) values (${tenant.projectId}, ${me.user.id}, 'viewer')`;
  const snap = await fetch(`${base}/v1/files/${tenant.fileId}/pages/${tenant.pageId}/snapshot`, { headers: { cookie, 'accept-encoding': 'identity' } });
  assert.equal(snap.status, 200);
  assert.equal(snap.headers.get('x-linora-seq'), '200');
  assert.equal(snap.headers.get('content-encoding'), 'gzip');
  // fetch decodes Content-Encoding: gzip itself: the body is the canonical snapshot
  const raw = Buffer.from(await snap.arrayBuffer());
  assert.equal(raw.length, res!.rawBytes);
  assert.equal((await import('node:crypto')).createHash('sha256').update(raw).digest('hex'), res!.contentHash);
  // a blob that vanished from the bucket is a clean 503, not a broken stream
  await bucket.store.remove(row.blob_key);
  const gone = await fetch(`${base}/v1/files/${tenant.fileId}/pages/${tenant.pageId}/snapshot`, { headers: { cookie } });
  assert.equal(gone.status, 503);
});
