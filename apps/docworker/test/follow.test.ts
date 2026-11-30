// Live follow against the real realtime tier (apps/realtime spawned as a child process on a per-run DB):
// the worker subscribes as a hidden service subscriber, applies BROADCASTs without journal reads, and
// recovers after a realtime kill + restart (resubscribe from doc.seq, catch-up, live again).

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { nKeysBetween } from '@linorahq/doc';
import { signToken } from '@linorahq/server-common';
import { createTestDatabase, databaseUnavailable, strictSkip, type TestDatabase } from '@linorahq/server-common/testing';
import { DOC_RULES_VERSION, MsgTag, OpKind, PROTOCOL_VERSION, Prop, decodeMsg, encodeMsg, makeNodeId, type Op } from '@linorahq/shared';
import { startWorker, type DocWorker } from '../src/worker/server.ts';
import { apiToken, call, quietLog, seedTenant, testKeys, workerConfig, type Tenant } from './helpers.ts';

const REALTIME_MAIN = resolve(import.meta.dirname, '../../realtime/src/main.ts');
const skipDb = await databaseUnavailable();
const keys = testKeys();
let db: TestDatabase;
let blobDir: string;
let port = 0;
let rt: ChildProcess | null = null;
let worker: DocWorker | null = null;
let realtimeProblem: string | null = null;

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
    const ok = await new Promise<boolean>((res) => {
      const c = connect(p, '127.0.0.1');
      c.once('connect', () => (c.destroy(), res(true)));
      c.once('error', () => res(false));
    });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function startRealtime(): Promise<void> {
  rt = spawn(process.execPath, [REALTIME_MAIN], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      LINORA_LOG_LEVEL: process.env.LINORA_TEST_LOG ?? 'error',
      DATABASE_URL: db.url,
      LINORA_TOKEN_KEYS: keys.raw,
      LINORA_BLOB_DIR: blobDir,
      LINORA_REALTIME_HOST: '127.0.0.1',
      LINORA_REALTIME_PORT: String(port),
      LINORA_REALTIME_METRICS_PORT: '-1',
      LINORA_REALTIME_GATEWAYS: '1',
      LINORA_REALTIME_OWNERS: '1',
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  if (!(await waitPort(port, 15_000))) throw new Error('realtime did not start');
}

async function killRealtime(): Promise<void> {
  const p = rt;
  rt = null;
  if (!p || p.exitCode !== null) return;
  await new Promise<void>((r) => {
    p.once('exit', () => r());
    p.kill('SIGKILL');
  });
}

before(async () => {
  if (skipDb) return;
  db = await createTestDatabase();
  blobDir = mkdtempSync(join(tmpdir(), 'linora-dw-blobs-'));
  port = await freePort();
  try {
    await startRealtime();
  } catch (err) {
    realtimeProblem = (err as Error).message;
    return;
  }
  worker = await startWorker(workerConfig(db, keys.ring, blobDir, { realtimeUrl: `ws://127.0.0.1:${port}` }), { sql: db.sql, log: quietLog, ring: keys.ring });
});

after(async () => {
  await worker?.close();
  await killRealtime();
  if (db) await db.drop();
});

/** Minimal editor client over the realtime protocol. */
class Editor {
  ws!: WebSocket;
  clientId = 0;
  room = -1;
  private inbox: ({ text: any } | { bin: any })[] = [];
  private wake: (() => void) | null = null;
  private clientSeq = 0;

  static async open(t: Tenant): Promise<Editor> {
    const e = new Editor();
    const now = Math.floor(Date.now() / 1000);
    const token = signToken(keys.ring, { typ: 'rt', v: 1, uid: t.userId, fid: t.fileId, pid: t.projectId, role: 'owner', sid: 's.test', name: 'Ed', kind: 'human', iat: now - 1, exp: now + 300 });
    e.ws = new WebSocket(`ws://127.0.0.1:${port}/v1/realtime?file=${t.fileId}`, ['linora.v1', `linora-rt.${token}`]);
    e.ws.binaryType = 'arraybuffer';
    e.ws.onmessage = (ev) => {
      e.inbox.push(typeof ev.data === 'string' ? { text: JSON.parse(ev.data) } : { bin: decodeMsg(new Uint8Array(ev.data as ArrayBuffer)) });
      e.wake?.();
    };
    await new Promise<void>((res, rej) => {
      e.ws.onopen = () => res();
      e.ws.onerror = () => rej(new Error('editor connect failed'));
    });
    e.ws.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, rulesVersion: DOC_RULES_VERSION, client: { name: 'test', kind: 'human', version: '1' } }));
    const w = await e.next((m) => 'text' in m && m.text.type === 'welcome');
    e.clientId = (w as { text: any }).text.clientId;
    e.ws.send(JSON.stringify({ type: 'subscribe', req: 1, pageId: t.pageId, sinceSeq: 0 }));
    const s = await e.next((m) => 'text' in m && m.text.type === 'subscribed');
    e.room = (s as { text: any }).text.room;
    await e.next((m) => 'text' in m && m.text.type === 'synced');
    return e;
  }

  async next(pred: (m: { text: any } | { bin: any }) => boolean, ms = 5000): Promise<{ text: any } | { bin: any }> {
    const deadline = Date.now() + ms;
    for (;;) {
      const i = this.inbox.findIndex(pred);
      if (i >= 0) return this.inbox.splice(i, 1)[0];
      if (Date.now() > deadline) throw new Error('timeout waiting for realtime message');
      await new Promise<void>((r) => {
        this.wake = r;
        setTimeout(r, 50);
      });
    }
  }

  async send(ops: Op[]): Promise<number> {
    const clientSeq = ++this.clientSeq;
    this.ws.send(encodeMsg({ tag: MsgTag.OPS, room: this.room, clientSeq, ops }));
    const ack = (await this.next((m) => 'bin' in m && m.bin.tag === MsgTag.ACK && m.bin.clientSeq === clientSeq)) as { bin: any };
    assert.deepEqual(ack.bin.rejected, []);
    return ack.bin.seq;
  }

  close(): void {
    this.ws.close();
  }
}

async function until(cond: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('follows live batches as a hidden subscriber and recovers after a realtime restart', { skip: skipDb ?? false }, async (t) => {
  if (realtimeProblem || !worker) return strictSkip(t, `realtime not runnable: ${realtimeProblem}`);
  const ten = await seedTenant(db);
  const w = worker;
  const tok = apiToken(keys.ring, ten.fileId);
  const r0 = await call(w.port, ten, 'summary', { token: tok });
  assert.equal(r0.status, 200);
  const page = w.cache.peek(ten.pageId)!;
  await until(() => page.live, 5000, 'page live');

  const ed = await Editor.open(ten);
  const keysA = nKeysBetween(null, null, 40);
  const mk = (n: number): Op => ({ k: OpKind.CREATE, id: makeNodeId(ed.clientId, n), kind: 0, parent: 0, key: keysA[n - 1], props: [{ p: Prop.W, v: 10 + n }] });
  let seq = 0;
  for (let i = 1; i <= 20; i++) seq = await ed.send([mk(i)]);
  const catchups = page.lastCatchup;
  await until(() => page.seq === seq, 2000, 'live batches applied');
  assert.equal(page.lastCatchup, catchups, 'applied from BROADCASTs, not journal reads');
  assert.ok(w.follower!.stats.batches >= 20);
  const s1 = await call(w.port, ten, 'summary', { token: tok });
  assert.equal(s1.json.nodeCount, 21);
  assert.equal(s1.json.seq, seq);
  ed.close();

  // kill realtime: the page drops to non-live, queries still answer (journal catch-up)
  await killRealtime();
  await until(() => !page.live, 5000, 'page not live after kill');
  const s2 = await call(w.port, ten, 'summary', { token: tok, query: { minSeq: seq } });
  assert.equal(s2.status, 200);

  // restart on the same port: the follower reconnects, resubscribes from doc.seq and is live again
  await startRealtime();
  const t0 = Date.now();
  await until(() => page.live, 20_000, 'page live again after restart');
  const recoverMs = Date.now() - t0;
  const ed2 = await Editor.open(ten);
  const mk2 = (n: number): Op => ({ k: OpKind.CREATE, id: makeNodeId(ed2.clientId, n), kind: 0, parent: 0, key: keysA[20 + n], props: [] });
  let seq2 = 0;
  for (let i = 1; i <= 5; i++) seq2 = await ed2.send([mk2(i)]);
  await until(() => page.seq === seq2, 2000, 'live after restart');
  const s3 = await call(w.port, ten, 'summary', { token: tok });
  assert.equal(s3.json.nodeCount, 26);
  ed2.close();
  t.diagnostic(`recovered after realtime restart in ${recoverMs} ms`);
});
