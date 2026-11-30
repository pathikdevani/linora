// SR-07 (ADR 0310): every tier runs under its own least-privilege Postgres role (db/migrations/0002_tier_roles.sql).
// End to end: realtime (child process), the API (child process), a doc worker and the compactor each connect
// with their tier's LOGIN user, and the whole flow works: accounts, projects, members, files, pages, HTTP ops
// through realtime, queries through the API proxy, compaction, retention and cleanup. Then each role is shown to
// be refused the writes it does not own (42501 insufficient_privilege).

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { createPool, type Sql } from '@linorahq/server-common';
import { createTestDatabase, databaseUnavailable, strictSkip, type TestDatabase, type Tier } from '@linorahq/server-common/testing';
import { BlobStore } from '../src/blob.ts';
import { runCleanup } from '../src/compactor/cleanup.ts';
import { compactPage } from '../src/compactor/compact.ts';
import { claimPage, SnapshotWriter } from '../src/compactor/writes.ts';
import { Store } from '../src/store.ts';
import { startWorker, type DocWorker } from '../src/worker/server.ts';
import { quietLog, testKeys, workerConfig } from './helpers.ts';

const API_MAIN = resolve(import.meta.dirname, '../../api/src/main.ts');
const REALTIME_MAIN = resolve(import.meta.dirname, '../../realtime/src/main.ts');
const ORIGIN = 'http://localhost:5173';
const skipDb = await databaseUnavailable();
const keys = testKeys();
let db: TestDatabase;
let logins: Record<Tier, string>;
const pools: Partial<Record<Tier, Sql>> = {};
const children: ChildProcess[] = [];
let worker: DocWorker | null = null;
let blobDir = '';
let apiBase = '';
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

function child(main: string, env: Record<string, string>): ChildProcess {
  let out = '';
  const c = spawn(process.execPath, [main], { env: { ...process.env, NODE_ENV: 'test', LINORA_LOG_LEVEL: 'error', LINORA_TOKEN_KEYS: keys.raw, LINORA_BLOB_DIR: blobDir, ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
  c.stderr!.on('data', (d) => (out = (out + d).slice(-2000)));
  c.on('exit', (code) => {
    if (code && !problem) problem = `${main} exited ${code}: ${out}`;
  });
  children.push(c);
  return c;
}

before(async () => {
  if (skipDb) return;
  db = await createTestDatabase();
  logins = await db.tierLogins();
  for (const t of ['docworker', 'compactor'] as const) pools[t] = createPool({ url: logins[t], name: `test-${t}`, max: 3 });
  blobDir = mkdtempSync(join(tmpdir(), 'linora-roles-'));
  worker = await startWorker(workerConfig(db, keys.ring, blobDir), { sql: pools.docworker!, log: quietLog, ring: keys.ring });
  const rtPort = await freePort();
  child(REALTIME_MAIN, { DATABASE_URL: logins.realtime, LINORA_REALTIME_HOST: '127.0.0.1', LINORA_REALTIME_PORT: String(rtPort), LINORA_REALTIME_METRICS_PORT: '-1', LINORA_REALTIME_GATEWAYS: '1', LINORA_REALTIME_OWNERS: '1' });
  const apiPort = await freePort();
  child(API_MAIN, {
    DATABASE_URL: logins.api,
    LINORA_API_HOST: '127.0.0.1',
    LINORA_API_PORT: String(apiPort),
    LINORA_API_METRICS_PORT: '0',
    LINORA_REALTIME_URL: `ws://127.0.0.1:${rtPort}`,
    LINORA_DOCWORKER_URLS: `http://127.0.0.1:${worker.port}`,
    LINORA_ALLOWED_ORIGINS: ORIGIN,
    LINORA_ARGON2_CONCURRENCY: '1',
  });
  if (!(await waitPort(rtPort, 15_000))) problem ??= 'realtime did not start under its role';
  if (!(await waitPort(apiPort, 15_000))) problem ??= 'api did not start under its role';
  apiBase = `http://127.0.0.1:${apiPort}`;
});

after(async () => {
  for (const c of children) {
    if (c.exitCode === null) {
      await new Promise<void>((r) => {
        c.once('exit', () => r());
        c.kill('SIGTERM');
      });
    }
  }
  await worker?.close();
  for (const p of Object.values(pools)) await p.end({ timeout: 5 });
  if (db) await db.drop();
});

class Browser {
  cookie = '';
  csrf = '';
  async req(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
    const h: Record<string, string> = { origin: ORIGIN };
    if (this.cookie) h.cookie = this.cookie;
    if (this.csrf && method !== 'GET') h['x-csrf-token'] = this.csrf;
    if (body !== undefined) h['content-type'] = 'application/json';
    const r = await fetch(apiBase + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = r.headers.getSetCookie();
    if (set.length) this.cookie = set.map((c) => c.split(';')[0]).filter((c) => !c.endsWith('=')).join('; ');
    const csrf = r.headers.get('x-csrf-token');
    if (csrf) this.csrf = csrf;
    const text = await r.text();
    return { status: r.status, json: text ? JSON.parse(text) : null };
  }
}

const ok = (r: { status: number; json: any }, what: string) => {
  assert.ok(r.status >= 200 && r.status < 300, `${what}: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
};

test('every tier works end to end under its own least-privilege role', { skip: skipDb ?? false }, async (t) => {
  if (problem) return strictSkip(t, problem);
  const a = new Browser();
  const b = new Browser();
  const email = (n: string) => `${n}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@roles.test`;
  const bEmail = email('b');
  ok(await a.req('POST', '/v1/auth/signup', { email: email('a'), password: 'correct horse battery', name: 'A' }), 'signup a');
  ok(await b.req('POST', '/v1/auth/signup', { email: bEmail, password: 'correct horse battery', name: 'B' }), 'signup b');
  ok(await a.req('GET', '/v1/me'), 'me');
  const proj = ok(await a.req('POST', '/v1/projects', { name: 'P' }), 'createProject');
  ok(await a.req('PATCH', `/v1/projects/${proj.id}`, { name: 'P2' }), 'updateProject');
  const member = ok(await a.req('POST', `/v1/projects/${proj.id}/members`, { email: bEmail, role: 'viewer' }), 'addMember');
  ok(await a.req('PATCH', `/v1/projects/${proj.id}/members/${member.user.id}`, { role: 'editor' }), 'updateMember');
  const file = ok(await a.req('POST', `/v1/projects/${proj.id}/files`, { name: 'F' }), 'createFile');
  const fileId = file.file.id;
  const pageId = file.pages[0].id;
  ok(await a.req('PATCH', `/v1/files/${fileId}`, { name: 'F2' }), 'updateFile');
  const page2 = ok(await a.req('POST', `/v1/files/${fileId}/pages`, { name: 'Second' }), 'createPage');
  ok(await a.req('PATCH', `/v1/files/${fileId}/pages/${page2.id}`, { name: 'Renamed' }), 'updatePage');
  ok(await a.req('DELETE', `/v1/files/${fileId}/pages/${page2.id}`), 'deletePage');
  const pat = ok(await a.req('POST', '/v1/tokens', { name: 'agent', scopes: ['files:read'] }), 'createToken');
  ok(await a.req('DELETE', `/v1/tokens/${pat.token.id}`), 'revokeToken');
  // ops through realtime (journal, clientId blocks and page counters written by the realtime role)
  const alloc = ok(await a.req('POST', `/v1/files/${fileId}/client-ids`), 'allocClientId');
  const cid = alloc.clientId;
  const ops = Array.from({ length: 20 }, (_, i) => ({ op: 'create', id: `${cid}:${i + 1}`, type: 'rect', parent: '0:0', key: `a${'123456789ABCDEFGHIJK'[i]}`, props: { name: `Box ${i}`, width: 10, height: 10 } }));
  const applied = ok(await a.req('POST', `/v1/files/${fileId}/pages/${pageId}/ops`, { clientGrant: alloc.clientGrant, clientSeq: 1, ops }), 'applyOps');
  assert.equal(applied.applied, 20);
  // queries through the API proxy, answered by the read-only doc worker role
  const sum = ok(await a.req('GET', `/v1/files/${fileId}/pages/${pageId}/summary?minSeq=${applied.seq}`), 'summary');
  assert.equal(sum.nodeCount, 21);
  ok(await a.req('POST', `/v1/files/${fileId}/pages/${pageId}/nodes/search`, { name: 'Box 1' }), 'search');
  ok(await a.req('GET', `/v1/projects/${proj.id}/audit`), 'listAudit');
  // the compactor role: claim, compact, retention, cleanup (incl. an expired session)
  const csql = pools.compactor!;
  const blobs = new BlobStore(blobDir);
  // realtime flushes its page counters at most once a second
  let claimed: string | null = null;
  for (let i = 0; i < 50 && !claimed; i++) {
    claimed = await claimPage(csql, 'roles-test', { tailOps: 1, tailBytes: 1, tailAgeS: 0, maxNodes: 1_000_000, leaseS: 60 });
    if (!claimed) await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(claimed, pageId);
  const res = await compactPage(new Store(csql, blobs, 256 * 1024 * 1024), new SnapshotWriter(csql, blobs, 'blob'), pageId);
  assert.ok(res?.saved, 'snapshot saved by the compactor role');
  await new SnapshotWriter(csql, blobs, 'blob').applyRetention(pageId);
  await db.sql`insert into sessions (token_hash, user_id, csrf_secret, expires_at) values (${Buffer.alloc(32, 7)}, ${member.user.id}, ${Buffer.alloc(32)}, now() - interval '1 day')`;
  const clean = await runCleanup(csql, blobs);
  assert.ok(clean.ran && clean.sessions >= 1, JSON.stringify(clean));
  // after compaction the worker still answers (reads the new snapshot as the doc worker role)
  ok(await a.req('GET', `/v1/files/${fileId}/pages/${pageId}/outline`), 'outline after compaction');
  ok(await a.req('DELETE', `/v1/projects/${proj.id}/members/${member.user.id}`), 'removeMember');
  ok(await a.req('DELETE', `/v1/files/${fileId}`), 'deleteFile');
  ok(await a.req('POST', '/v1/auth/logout'), 'logout');
  assert.equal(problem, null, problem ?? '');
});

async function denied(sql: Sql, what: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (err) {
    assert.equal((err as { code?: string }).code, '42501', `${what}: ${(err as Error).message}`);
    return;
  }
  assert.fail(`${what}: was allowed`);
}

test('each role is refused the writes and reads it does not own', { skip: skipDb ?? false }, async () => {
  const conn: Partial<Record<Tier, Sql>> = {};
  for (const tier of ['api', 'realtime', 'docworker', 'compactor'] as const) conn[tier] = createPool({ url: logins[tier], name: `deny-${tier}`, max: 1 });
  try {
    const id = '00000000-0000-4000-8000-000000000001';
    const { api, realtime, docworker, compactor } = conn as Record<Tier, Sql>;
    // doc worker: read only
    await docworker`select count(*) from pages`;
    await denied(docworker, 'docworker insert page_ops', () => docworker`insert into page_ops (page_id, seq, client_id, client_seq, user_id, rules_version, ops) values (${id}, 1, 1, 1, ${id}, 1, '\\x00')`);
    await denied(docworker, 'docworker update pages', () => docworker`update pages set tail_ops = 0`);
    await denied(docworker, 'docworker read users', () => docworker`select password_hash from users limit 1`);
    await denied(docworker, 'docworker read sessions', () => docworker`select token_hash from sessions limit 1`);
    await denied(docworker, 'docworker read api_tokens', () => docworker`select token_hash from api_tokens limit 1`);
    // realtime: journal + counters + clientId blocks only
    await realtime`update pages set tail_ops = tail_ops, tail_deletes = tail_deletes where false`;
    await denied(realtime, 'realtime rename page', () => realtime`update pages set name = 'x' where false`);
    await denied(realtime, 'realtime move snapshot_seq', () => realtime`update pages set snapshot_seq = 0 where false`);
    await denied(realtime, 'realtime rename file', () => realtime`update files set name = 'x' where false`);
    await denied(realtime, 'realtime delete journal', () => realtime`delete from page_ops where false`);
    await denied(realtime, 'realtime write snapshots', () => realtime`delete from page_snapshots where false`);
    await denied(realtime, 'realtime read users', () => realtime`select password_hash from users limit 1`);
    await denied(realtime, 'realtime add member', () => realtime`insert into project_members (project_id, user_id, role) values (${id}, ${id}, 'owner')`);
    // compactor: snapshots, leases, its counters, retention, expired-session cleanup
    await compactor`update pages set snapshot_seq = snapshot_seq, tail_deletes = tail_deletes where false`;
    await denied(compactor, 'compactor append journal', () => compactor`insert into page_ops (page_id, seq, client_id, client_seq, user_id, rules_version, ops) values (${id}, 1, 1, 1, ${id}, 1, '\\x00')`);
    await denied(compactor, 'compactor rename page', () => compactor`update pages set name = 'x' where false`);
    await denied(compactor, 'compactor head_seq', () => compactor`update pages set head_seq = 0 where false`);
    await denied(compactor, 'compactor read users', () => compactor`select email from users limit 1`);
    await denied(compactor, 'compactor read session secrets', () => compactor`select csrf_secret from sessions limit 1`);
    await denied(compactor, 'compactor clientId blocks', () => compactor`update files set next_client_id = 1 where false`);
    // api: no journal, no realtime/compactor-owned columns, no snapshot rewrites
    await api`select count(*) from users`;
    await denied(api, 'api append journal', () => api`insert into page_ops (page_id, seq, client_id, client_seq, user_id, rules_version, ops) values (${id}, 1, 1, 1, ${id}, 1, '\\x00')`);
    await denied(api, 'api read journal', () => api`select ops from page_ops limit 1`);
    await denied(api, 'api tail counters', () => api`update pages set tail_ops = 0 where false`);
    await denied(api, 'api tail_deletes', () => api`update pages set tail_deletes = 0 where false`);
    await denied(docworker, 'docworker tail_deletes', () => docworker`update pages set tail_deletes = 0 where false`);
    await denied(api, 'api snapshot_seq', () => api`update pages set snapshot_seq = 0 where false`);
    await denied(api, 'api clientId blocks', () => api`update files set next_client_id = 1 where false`);
    await denied(api, 'api delete snapshots', () => api`delete from page_snapshots where false`);
    await denied(api, 'api leases', () => api`delete from compaction_leases where false`);
    await denied(api, 'api rewrite audit', () => api`delete from audit_log where false`);
    await denied(api, 'api schema', () => api`create table evil (x int)`);
  } finally {
    for (const c of Object.values(conn)) await c.end({ timeout: 5 });
  }
});
