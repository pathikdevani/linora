// Ack-after-commit under a process kill (realtime.md acceptance): the server runs as a child process
// (src/main.ts) and is SIGKILLed while a commit is pending. Every ACKed batch must be in the journal; after a
// restart, resends dedupe against the journal (exactly one row per clientSeq) and sequencing continues.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { generateTokenKey, parseTokenKeys } from '@linorahq/server-common';
import { createTestDatabase, databaseUnavailable } from '@linorahq/server-common/testing';
import { NodeKind, OpKind, REALTIME_PATH, ROOT_ID, makeNodeId, type Op } from '@linorahq/shared';
import { Client, mintToken, seedTenant, sleep, key } from './helpers.ts';

const skip = await databaseUnavailable();
const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const rect = (client: number, n: number): Op => ({ k: OpKind.CREATE, id: makeNodeId(client, n), kind: NodeKind.RECT, parent: ROOT_ID, key: key(n), props: [] });

function startChild(env: Record<string, string>): Promise<{ child: ChildProcess; port: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN], {
      env: { ...process.env, ...env, NODE_ENV: 'test', LINORA_LOG_LEVEL: 'info', LINORA_REALTIME_PORT: '0', LINORA_REALTIME_METRICS_PORT: '-1' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const timer = setTimeout(() => reject(new Error('realtime child did not start')), 20_000);
    createInterface({ input: child.stdout! }).on('line', (line) => {
      try {
        const o = JSON.parse(line);
        if (o.msg === 'realtime listening') {
          clearTimeout(timer);
          resolve({ child, port: o.port });
        }
      } catch {
        /* not a log line */
      }
    });
    child.once('exit', (code) => reject(new Error(`realtime child exited early (${code})`)));
  });
}

test('SIGKILL with a commit pending: acked batches are durable, resends dedupe, sequencing continues', { skip: skip ?? false, timeout: 60_000 }, async () => {
  const db = await createTestDatabase();
  const keys = generateTokenKey('k1');
  const ring = parseTokenKeys(keys);
  const env = { DATABASE_URL: db.url, LINORA_TOKEN_KEYS: keys };
  let child: ChildProcess | null = null;
  try {
    const t = await seedTenant(db, 'editor');
    const first = await startChild(env);
    child = first.child;
    const url = (port: number) => `ws://127.0.0.1:${port}${REALTIME_PATH}?file=${t.fileId}`;
    const a = await Client.connect(url(first.port), mintToken(ring, t));
    await a.hello();
    const { room } = await a.subscribe(t.pageId);
    for (let i = 1; i <= 5; i++) a.sendOps(room, i, [rect(a.clientId, i)]);
    const acked: number[] = [];
    for (let i = 1; i <= 5; i++) acked.push((await a.ack(room, i)).seq);
    // block the journal so batch 6 is accepted but cannot commit, then kill the process
    const locker = postgres(db.url, { max: 1, onnotice: false });
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    await new Promise<void>((resolve) => {
      void locker.begin(async (tx) => {
        await tx`lock table page_ops in access exclusive mode`;
        resolve();
        await released;
      });
    });
    a.sendOps(room, 6, [rect(a.clientId, 6)]);
    await sleep(150);
    assert.equal(a.inbox.some((m) => m.kind === 'bin' && 'clientSeq' in m.msg && m.msg.clientSeq === 6), false, 'no ACK before commit');
    child.kill('SIGKILL');
    await new Promise((r) => child!.once('exit', r));
    child = null;
    release();
    await locker.end();
    const grant = a.clientGrant;
    const durable = await db.sql<{ client_seq: string; seq: string }[]>`select client_seq, seq from page_ops where page_id = ${t.pageId} order by seq`;
    for (let i = 1; i <= 5; i++) assert.ok(durable.some((r) => Number(r.client_seq) === i && Number(r.seq) === acked[i - 1]), `acked batch ${i} is durable`);

    // restart; the client resumes with its grant and resends batch 3 (pretend its ACK was lost) and batch 6
    const second = await startChild(env);
    child = second.child;
    const b = await Client.connect(url(second.port), mintToken(ring, t));
    const w = await b.hello({ clientGrant: grant });
    assert.equal(w.clientId, a.clientId);
    const r = await b.subscribe(t.pageId, 2, { pendingFromClientSeq: 3 });
    b.sendOps(r.room, 3, [rect(b.clientId, 3)]);
    b.sendOps(r.room, 6, [rect(b.clientId, 6)]);
    b.sendOps(r.room, 7, [rect(b.clientId, 7)]);
    const d3 = await b.ack(r.room, 3);
    assert.equal(d3.seq, acked[2], 'dedupe from the journal returns the original seq');
    assert.deepEqual(d3.rejected, []);
    const a6 = await b.ack(r.room, 6);
    assert.equal(a6.seq, 6);
    assert.equal((await b.ack(r.room, 7)).seq, 7);
    const all = await db.sql<{ client_seq: string; seq: string }[]>`select client_seq, seq from page_ops where page_id = ${t.pageId} order by seq`;
    assert.deepEqual(
      all.map((x) => [Number(x.client_seq), Number(x.seq)]),
      [1, 2, 3, 4, 5, 6, 7].map((i) => [i, i]),
      'exactly one journal row per clientSeq',
    );
    await b.close();
    child.kill('SIGTERM');
    await new Promise((r) => child!.once('exit', r));
    child = null;
  } finally {
    child?.kill('SIGKILL');
    await db.drop();
  }
});
