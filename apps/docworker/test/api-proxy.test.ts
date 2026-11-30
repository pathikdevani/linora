// End to end through the real API (apps/api spawned as a child process): a user session calls the public
// query routes, the API authorizes and proxies with its 60 s service token, the worker verifies it and
// answers; status, body and X-Linora-Seq come back unchanged.

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { createTestDatabase, databaseUnavailable, strictSkip, type TestDatabase } from '@linorahq/server-common/testing';
import { startWorker, type DocWorker } from '../src/worker/server.ts';
import { quietLog, testKeys, workerConfig } from './helpers.ts';

const API_MAIN = resolve(import.meta.dirname, '../../api/src/main.ts');
const skipDb = await databaseUnavailable();
const keys = testKeys();
const ORIGIN = 'http://localhost:5173';
let db: TestDatabase;
let api: ChildProcess | null = null;
let apiPort = 0;
let worker: DocWorker | null = null;
let problem: string | null = null;

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
    s.on('error', rej);
  });
}

async function waitPort(p: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((r) => {
      const c = connect(p, '127.0.0.1');
      c.once('connect', () => (c.destroy(), r(true)));
      c.once('error', () => r(false));
    });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

before(async () => {
  if (skipDb) return;
  db = await createTestDatabase();
  const blobDir = mkdtempSync(join(tmpdir(), 'linora-dw-blobs-'));
  worker = await startWorker(workerConfig(db, keys.ring, blobDir), { sql: db.sql, log: quietLog, ring: keys.ring });
  apiPort = await freePort();
  api = spawn(process.execPath, [API_MAIN], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      LINORA_LOG_LEVEL: 'error',
      DATABASE_URL: db.url,
      LINORA_TOKEN_KEYS: keys.raw,
      LINORA_BLOB_DIR: blobDir,
      LINORA_API_HOST: '127.0.0.1',
      LINORA_API_PORT: String(apiPort),
      LINORA_API_METRICS_PORT: '0',
      LINORA_DOCWORKER_URLS: `http://127.0.0.1:${worker.port}`,
      LINORA_ALLOWED_ORIGINS: ORIGIN,
      LINORA_ARGON2_CONCURRENCY: '1',
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  if (!(await waitPort(apiPort, 15_000))) problem = 'api did not start';
});

after(async () => {
  if (api && api.exitCode === null) {
    await new Promise<void>((r) => {
      api!.once('exit', () => r());
      api!.kill('SIGTERM');
    });
  }
  await worker?.close();
  if (db) await db.drop();
});

test('public query routes reach the doc worker through the API proxy', { skip: skipDb ?? false }, async (t) => {
  if (problem) return strictSkip(t, problem);
  const base = `http://127.0.0.1:${apiPort}`;
  const signup = await fetch(`${base}/v1/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({ email: `dw-${Date.now()}@test.dev`, password: 'correct horse battery', name: 'DW' }),
  });
  assert.equal(signup.status, 200, await signup.clone().text());
  const cookie = (signup.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  const csrf = signup.headers.get('x-csrf-token')!;
  const h = { cookie, 'x-csrf-token': csrf, origin: ORIGIN, 'content-type': 'application/json' };
  const proj: any = await (await fetch(`${base}/v1/projects`, { method: 'POST', headers: h, body: JSON.stringify({ name: 'P' }) })).json();
  const file: any = await (await fetch(`${base}/v1/projects/${proj.id}/files`, { method: 'POST', headers: h, body: JSON.stringify({ name: 'F' }) })).json();
  const fileId = file.file.id;
  const pageId = file.pages[0].id;
  const P = `${base}/v1/files/${fileId}/pages/${pageId}`;

  const sum = await fetch(`${P}/summary`, { headers: { cookie } });
  assert.equal(sum.status, 200, await sum.clone().text());
  assert.equal(sum.headers.get('x-linora-seq'), '0');
  const sj: any = await sum.json();
  assert.equal(sj.nodeCount, 1);
  assert.equal(sj.pageId, pageId);

  const out = await fetch(`${P}/outline?depth=1`, { headers: { cookie } });
  assert.equal(out.status, 200);
  assert.match(((await out.json()) as any).outline, /^0:0 page/);

  const search = await fetch(`${P}/nodes/search`, { method: 'POST', headers: h, body: JSON.stringify({ types: ['rect'] }) });
  assert.equal(search.status, 200);
  assert.equal(((await search.json()) as any).total, 0);

  const get = await fetch(`${P}/nodes/get`, { method: 'POST', headers: h, body: JSON.stringify({ ids: ['0:0'], fields: ['all'] }) });
  assert.equal(get.status, 200);
  const gj: any = await get.json();
  assert.equal(gj.rows[0][gj.columns.indexOf('type')], 'page');

  const png = await fetch(`${P}/render?maxSize=64`, { headers: { cookie } });
  assert.equal(png.status, 200);
  assert.equal(png.headers.get('content-type'), 'image/png');

  // worker errors stream back as-is (400 with fields)
  const bad = await fetch(`${P}/outline?root=9:9`, { headers: { cookie } });
  assert.equal(bad.status, 400);
  assert.ok(((await bad.json()) as any).fields.root);
  // a stranger is stopped by the API before the worker
  const before = worker!.cache.loads;
  const anon = await fetch(`${P}/summary`);
  assert.equal(anon.status, 401);
  assert.equal(worker!.cache.loads, before);
});
