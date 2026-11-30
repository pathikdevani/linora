// Shared pipeline test (api.md acceptance): the same ops sent over the realtime WebSocket (as a browser)
// and over POST .../ops (as HTTP) get identical per-op verdicts, because the API forwards through the
// realtime gateway itself. Runs the real realtime tier (apps/realtime/src/main.ts as a child process)
// against the same per-run database. Skipped, with the reason, only when that process cannot start.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import {
  ByteReader, ByteWriter, DOC_RULES_VERSION, MsgTag, OpKind, PROTOCOL_VERSION, Prop, ROOT_ID, Reject, decodeMsg, encodeMsg, makeNodeId, readOps, writeOps, type Op, type ServerControl,
} from '@linorahq/shared';
import { generateTokenKey } from '@linorahq/server-common';
import { createTestDatabase, databaseUnavailable, strictSkip } from '@linorahq/server-common/testing';
import { createLogger } from '@linorahq/server-common';
import { createApi, loadApiConfig } from '../src/index.ts';
import { Client, TEST_ARGON2, makePat, newProjectWithFile, newUser, testEnv } from './support/harness.ts';

const REALTIME_MAIN = resolve(import.meta.dirname, '../../realtime/src/main.ts');
const freePort = () => new Promise<number>((r) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const p = (s.address() as { port: number }).port;
    s.close(() => r(p));
  });
});

async function startRealtime(env: Record<string, string>): Promise<{ child: ChildProcess; ready: Promise<string | null> }> {
  const child = spawn(process.execPath, [REALTIME_MAIN], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout!.on('data', (d) => (out += d));
  child.stderr!.on('data', (d) => (out += d));
  const ready = (async () => {
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) return `realtime exited (${child.exitCode}): ${out.slice(-400)}`;
      try {
        const r = await fetch(`http://127.0.0.1:${env.LINORA_REALTIME_METRICS_PORT}/metrics`);
        if (r.ok) return null;
      } catch {
        // not listening yet
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return `realtime did not become ready: ${out.slice(-400)}`;
  })();
  return { child, ready };
}

/** A minimal browser-like realtime client: hello, live subscribe, one OPS batch, its ACK. */
async function wsBatch(url: string, token: string, pageId: string, build: (clientId: number) => Op[]): Promise<{ seq: number; rejected: [number, number][] }> {
  const ws = new WebSocket(url, ['linora.v1', `linora-rt.${token}`]);
  ws.binaryType = 'arraybuffer';
  const inbox: (ServerControl | ReturnType<typeof decodeMsg>)[] = [];
  let wake: (() => void) | null = null;
  ws.onmessage = (ev) => {
    inbox.push(typeof ev.data === 'string' ? JSON.parse(ev.data) : decodeMsg(new Uint8Array(ev.data)));
    wake?.();
  };
  const next = async <T>(pred: (m: any) => boolean): Promise<T> => {
    for (let i = 0; i < 200; i++) {
      const k = inbox.findIndex(pred);
      if (k >= 0) return inbox.splice(k, 1)[0] as T;
      await new Promise<void>((r) => {
        wake = r;
        setTimeout(r, 50);
      });
    }
    throw new Error(`timeout; inbox: ${JSON.stringify(inbox).slice(0, 300)}`);
  };
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error('ws connect failed'));
  });
  ws.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, rulesVersion: DOC_RULES_VERSION, client: { name: 'test', kind: 'human', version: '1' } }));
  const welcome = await next<{ clientId: number }>((m) => m.type === 'welcome');
  ws.send(JSON.stringify({ type: 'subscribe', req: 1, pageId, sinceSeq: 0 }));
  const sub = await next<{ room: number }>((m) => m.type === 'subscribed');
  await next((m) => m.type === 'synced');
  ws.send(encodeMsg({ tag: MsgTag.OPS, room: sub.room, clientSeq: 1, ops: build(welcome.clientId) }));
  const ack = await next<{ seq: number; rejected: { index: number; reason: number }[] }>((m) => m.tag === MsgTag.ACK || m.type === 'error');
  ws.close();
  if (!('rejected' in ack)) throw new Error(`realtime error: ${JSON.stringify(ack)}`);
  return { seq: ack.seq, rejected: ack.rejected.map((r) => [r.index, r.reason]) };
}

const dbSkip = (await databaseUnavailable()) ?? (existsSync(REALTIME_MAIN) ? false : 'apps/realtime not present');

interface Live {
  base: string;
  why: string | null;
  sql: import('@linorahq/server-common').Sql;
  stop(): Promise<void>;
}

/** Realtime child process + in-process API on one per-run database. */
async function startLive(): Promise<Live> {
  const db = await createTestDatabase();
  const keys = generateTokenKey('t1');
  const port = await freePort();
  const rt = await startRealtime({ NODE_ENV: 'test', LINORA_LOG_LEVEL: 'error', DATABASE_URL: db.url, LINORA_TOKEN_KEYS: keys, LINORA_REALTIME_PORT: String(port), LINORA_REALTIME_METRICS_PORT: String(await freePort()), LINORA_REALTIME_HOST: '127.0.0.1' });
  const why = await rt.ready;
  const cfg = loadApiConfig(testEnv(db.url, keys, { LINORA_REALTIME_URL: `ws://127.0.0.1:${port}` }));
  const api = await createApi(cfg, { sql: db.sql, log: createLogger({ name: 't', level: 'silent' }), argon2: TEST_ARGON2 });
  const base = `http://127.0.0.1:${await api.listen(0, '127.0.0.1')}`;
  return {
    base,
    why,
    sql: db.sql,
    async stop() {
      await api.close();
      if (rt.child.exitCode === null) {
        rt.child.kill('SIGTERM');
        await new Promise((r) => rt.child.once('exit', r));
      }
      await db.drop();
    },
  };
}

test('HTTP op batches get the same verdicts as the WebSocket path', { skip: dbSkip }, async (t) => {
  const live = await startLive();
  try {
    if (live.why) return void strictSkip(t, live.why);
    const u = await newUser(live.base);
    const { fileId, pageId } = await newProjectWithFile(u);
    // One batch exercising stateless and structural verdicts; own ids are remapped per clientId.
    const build = (cid: number): Op[] => [
      { k: OpKind.CREATE, id: makeNodeId(cid, 1), kind: 0, parent: ROOT_ID, key: 'a0', props: [{ p: Prop.W, v: 10 }, { p: Prop.H, v: 10 }] },
      { k: OpKind.CREATE, id: makeNodeId(cid + 1000, 1), kind: 0, parent: ROOT_ID, key: 'a1', props: [] },
      { k: OpKind.SET, id: makeNodeId(77_000, 5), props: [{ p: Prop.X, v: 1 }] },
      { k: OpKind.DELETE, ids: [ROOT_ID] },
      { k: OpKind.CREATE, id: makeNodeId(cid, 2), kind: 0, parent: makeNodeId(cid, 1), key: 'a0', props: [] },
      { k: OpKind.SET, id: makeNodeId(cid, 1), props: [{ p: Prop.W, v: -5 }] },
      { k: OpKind.SET, id: makeNodeId(cid, 1), props: [{ p: Prop.FONT_SIZE, v: 12 }] },
      { k: OpKind.CREATE, id: makeNodeId(cid, 1), kind: 0, parent: ROOT_ID, key: 'a2', props: [] },
    ];
    const tok = await u.post('/v1/realtime/token', { fileId });
    assert.equal(tok.status, 200);
    const viaWs = await wsBatch(tok.body.url, tok.body.token, pageId, build);

    const alloc = await u.post(`/v1/files/${fileId}/client-ids`);
    assert.equal(alloc.status, 200, JSON.stringify(alloc.body));
    const w = new ByteWriter();
    writeOps(w, build(alloc.body.clientId));
    const viaHttp = await u.post(`/v1/files/${fileId}/pages/${pageId}/ops`, w.finish(), { 'content-type': 'application/vnd.linora.ops', 'x-linora-client-grant': alloc.body.clientGrant, 'x-linora-client-seq': '1' });
    assert.equal(viaHttp.status, 200, JSON.stringify(viaHttp.body));

    const names = Object.fromEntries(Object.entries(Reject).map(([k, v]) => [v, k]));
    assert.deepEqual(viaHttp.body.rejected.map((r: { index: number; reason: string }) => [r.index, r.reason]), viaWs.rejected.map(([i, r]) => [i, names[r]]));
    assert.ok(viaWs.rejected.length >= 3, `expected several rejections, got ${JSON.stringify(viaWs.rejected)}`);
    assert.ok(viaWs.seq > 0 && viaHttp.body.seq === viaWs.seq + 1, `seqs ${viaWs.seq} / ${viaHttp.body.seq}`);
    console.log(`verdicts (both paths): ${JSON.stringify(viaHttp.body.rejected.map((r: { index: number; reason: string }) => `${r.index}:${r.reason}`))}`);
    // JSON form of an equivalent batch reaches the same pipeline (applied ops get a sequence number).
    const json = await u.post(`/v1/files/${fileId}/pages/${pageId}/ops`, { clientGrant: alloc.body.clientGrant, clientSeq: 2, ops: [{ op: 'set', id: `${alloc.body.clientId}:1`, props: { x: 5, fill: '#336699' } }] });
    assert.deepEqual(json.body, { seq: viaHttp.body.seq + 1, applied: 1, rejected: [] });
  } finally {
    await live.stop();
  }
});

test('revoking a PAT closes the realtime sockets minted from it within 1 s (linora_auth)', { skip: dbSkip }, async (t) => {
  const live = await startLive();
  try {
    if (live.why) return void strictSkip(t, live.why);
    const u = await newUser(live.base);
    const { fileId } = await newProjectWithFile(u);
    const pat = await makePat(u, ['files:read', 'files:write']);
    const tok = await Client.pat(live.base, pat.secret).post('/v1/realtime/token', { fileId });
    assert.equal(tok.status, 200);
    const ws = new WebSocket(tok.body.url, ['linora.v1', `linora-rt.${tok.body.token}`]);
    await new Promise<void>((res, rej) => {
      ws.onopen = () => res();
      ws.onerror = () => rej(new Error('ws connect failed'));
    });
    ws.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, rulesVersion: DOC_RULES_VERSION, client: { name: 'agent', kind: 'agent', version: '1' } }));
    await new Promise((r) => setTimeout(r, 100));
    const closed = new Promise<number>((r) => (ws.onclose = () => r(performance.now())));
    const t0 = performance.now();
    assert.equal((await u.del(`/v1/tokens/${pat.id}`)).status, 204);
    const ms = (await Promise.race([closed, new Promise<number>((r) => setTimeout(() => r(Infinity), 3000))])) - t0;
    console.log(`socket closed ${ms.toFixed(0)} ms after the revoke`);
    assert.ok(ms < 1000, `socket still open after ${ms} ms`);
    // A token minted from the revoked PAT is refused at the upgrade.
    const again = new WebSocket(tok.body.url, ['linora.v1', `linora-rt.${tok.body.token}`]);
    const outcome = await new Promise<string>((r) => {
      again.onopen = () => r('open');
      again.onerror = () => r('refused');
    });
    if (outcome === 'open') {
      const shut = await new Promise<boolean>((r) => {
        again.onclose = () => r(true);
        setTimeout(() => r(false), 1000);
      });
      assert.ok(shut, 'revoked credential reused');
    }
  } finally {
    await live.stop();
  }
});

test('revoking a session closes the realtime sockets minted from it within 1 s (linora_auth)', { skip: dbSkip }, async (t) => {
  const live = await startLive();
  try {
    if (live.why) return void strictSkip(t, live.why);
    const laptop = await newUser(live.base);
    const { fileId } = await newProjectWithFile(laptop);
    const phone = new Client(live.base);
    assert.equal((await phone.post('/v1/auth/login', { email: laptop.email, password: laptop.password })).status, 200);
    const tok = await phone.post('/v1/realtime/token', { fileId });
    assert.equal(tok.status, 200);
    const ws = new WebSocket(tok.body.url, ['linora.v1', `linora-rt.${tok.body.token}`]);
    await new Promise<void>((res, rej) => {
      ws.onopen = () => res();
      ws.onerror = () => rej(new Error('ws connect failed'));
    });
    ws.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, rulesVersion: DOC_RULES_VERSION, client: { name: 'phone', kind: 'human', version: '1' } }));
    await new Promise((r) => setTimeout(r, 100));
    const phoneSession = (await laptop.get('/v1/me/sessions')).body.find((x: { current: boolean }) => !x.current);
    const closed = new Promise<number>((r) => (ws.onclose = () => r(performance.now())));
    const t0 = performance.now();
    assert.equal((await laptop.del(`/v1/me/sessions/${phoneSession.id}`)).status, 204);
    const ms = (await Promise.race([closed, new Promise<number>((r) => setTimeout(() => r(Infinity), 3000))])) - t0;
    console.log(`socket closed ${ms.toFixed(0)} ms after the session revoke`);
    assert.ok(ms < 1000, `socket still open after ${ms} ms`);
    assert.equal((await phone.get('/v1/me')).status, 401);
  } finally {
    await live.stop();
  }
});

test('JSON transform and setGeometry ops (ADR 0103) go through realtime into the journal as bulk ops', { skip: dbSkip }, async (t) => {
  const live = await startLive();
  try {
    if (live.why) return void strictSkip(t, live.why);
    const u = await newUser(live.base);
    const { fileId, pageId } = await newProjectWithFile(u);
    const alloc = await u.post(`/v1/files/${fileId}/client-ids`);
    const cid = alloc.body.clientId;
    const ops = `/v1/files/${fileId}/pages/${pageId}/ops`;
    const mk = await u.post(ops, { clientGrant: alloc.body.clientGrant, clientSeq: 1, ops: ['a1', 'a2', 'a3'].map((key, i) => ({ op: 'create', id: `${cid}:${i + 1}`, type: 'rect', parent: '0:0', key, props: { width: 10, height: 10 } })) });
    assert.equal(mk.body.applied, 3, JSON.stringify(mk.body));
    // ids unsorted and duplicated on purpose: the converter sorts and de-duplicates
    const tr = await u.post(ops, { clientGrant: alloc.body.clientGrant, clientSeq: 2, ops: [{ op: 'transform', ids: [`${cid}:2`, `${cid}:1`, `${cid}:2`], dx: 5, dy: -3 }] });
    assert.equal(tr.status, 200, JSON.stringify(tr.body));
    assert.deepEqual([tr.body.applied, tr.body.rejected], [1, []]);
    const sg = await u.post(ops, { clientGrant: alloc.body.clientGrant, clientSeq: 3, ops: [{ op: 'setGeometry', ids: [`${cid}:3`], w: [50], h: [20] }] });
    assert.deepEqual([sg.body.applied, sg.body.rejected], [1, []], JSON.stringify(sg.body));
    // a column whose length differs from ids is a 400 naming the op
    const bad = await u.post(ops, { clientGrant: alloc.body.clientGrant, clientSeq: 4, ops: [{ op: 'setGeometry', ids: [`${cid}:1`, `${cid}:2`], x: [1] }] });
    assert.equal(bad.status, 400);
    const rows = await live.sql<{ seq: number; ops: Buffer }[]>`select seq::float8 as seq, ops from page_ops where page_id = ${pageId} order by seq`;
    const kinds = rows.map((r) => readOps(new ByteReader(new Uint8Array(r.ops))).map((o) => o.k));
    assert.deepEqual(kinds.slice(1), [[OpKind.TRANSFORM], [OpKind.SET_GEOMETRY]]);
    const tOp = readOps(new ByteReader(new Uint8Array(rows[1].ops)))[0] as Extract<Op, { k: typeof OpKind.TRANSFORM }>;
    assert.deepEqual([...tOp.ids], [makeNodeId(cid, 1), makeNodeId(cid, 2)]);
    assert.deepEqual([tOp.dx, tOp.dy], [5, -3]);
  } finally {
    await live.stop();
  }
});
