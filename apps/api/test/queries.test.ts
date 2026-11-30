// Query routes are proxied to the doc-worker tier after the API's own authorization; until that tier
// exists they answer 503 with a clear message.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateTokenKey, parseTokenKeys, verifyToken } from '@linorahq/server-common';
import { HttpDocWorkers, pickWorker } from '../src/queries/docworker.ts';
import type { DocWorkerClient } from '../src/index.ts';
import { addMember, dbSkip, newProjectWithFile, newUser, startStack } from './support/harness.ts';

test('without doc workers, query routes answer 503 unavailable after authorization', { skip: dbSkip }, async () => {
  const s = await startStack();
  try {
    const u = await newUser(s.base);
    const { fileId, pageId } = await newProjectWithFile(u);
    const r = await u.get(`/v1/files/${fileId}/pages/${pageId}/outline?depth=2`);
    assert.equal(r.status, 503);
    assert.equal(r.body.error, 'unavailable');
    assert.match(r.body.message, /doc workers/);
    assert.ok(r.headers.get('retry-after'));
  } finally {
    await s.stop();
  }
});

test('queries are forwarded to the page owner with a short-lived svc token; responses stream back', { skip: dbSkip }, async () => {
  const keys = generateTokenKey('t1');
  const ring = parseTokenKeys(keys);
  const seen: { method: string; url: string; auth: string; body: string }[] = [];
  const worker = createServer(async (req: IncomingMessage, res) => {
    let body = '';
    for await (const c of req) body += c;
    seen.push({ method: req.method!, url: req.url!, auth: String(req.headers.authorization), body });
    if (req.url!.includes('/render')) {
      res.writeHead(200, { 'content-type': 'image/png', 'x-linora-seq': '4' }).end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    } else if (req.url!.includes('minSeq=99')) {
      res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '1' }).end('{"error":"unavailable","message":"seq 99 not reached"}');
    } else res.writeHead(200, { 'content-type': 'application/json', 'x-linora-seq': '4' }).end('{"pageId":"p","seq":4,"outline":"0:0 page","truncated":false,"nextCursor":null}');
  });
  await new Promise<void>((r) => worker.listen(0, '127.0.0.1', r));
  const wurl = `http://127.0.0.1:${(worker.address() as AddressInfo).port}`;
  const s = await startStack({ keys, docworkers: new HttpDocWorkers([wurl], ring) });
  try {
    const u = await newUser(s.base);
    const { fileId, pageId } = await newProjectWithFile(u);
    const base = `/v1/files/${fileId}/pages/${pageId}`;
    const o = await u.get(`${base}/outline?depth=2`);
    assert.equal(o.status, 200);
    assert.equal(o.headers.get('x-linora-seq'), '4');
    assert.equal(o.body.outline, '0:0 page');
    assert.equal(seen[0].url, `${base}/outline?depth=2`);
    const tok = seen[0].auth.replace('Bearer ', '');
    const v = verifyToken(ring, tok, 'svc');
    assert.ok(v.ok && v.claims.svc === 'api' && v.claims.fid === fileId && v.claims.exp - v.claims.iat <= 60);
    const n = await u.post(`${base}/nodes/search`, { name: 'Hero', limit: 5 });
    assert.equal(n.status, 200);
    assert.deepEqual(JSON.parse(seen[1].body), { name: 'Hero', limit: 5 });
    const png = await u.get(`${base}/render?format=png`);
    assert.equal(png.headers.get('content-type'), 'image/png');
    assert.deepEqual(Array.from(png.raw), [0x89, 0x50, 0x4e, 0x47]);
    const wait = await u.get(`${base}/summary?minSeq=99`);
    assert.equal(wait.status, 503);
    assert.equal(wait.headers.get('retry-after'), '1');
    // Not forwarded: invalid query, unknown page, deleted page
    const before = seen.length;
    assert.equal((await u.get(`${base}/outline?depth=-1`)).status, 400);
    assert.equal((await u.get(`/v1/files/${fileId}/pages/${crypto.randomUUID()}/outline`)).status, 404);
    assert.equal(seen.length, before);
  } finally {
    await s.stop();
    await new Promise<void>((r) => worker.close(() => r()));
  }
});

test('rendezvous hashing keeps a page on one worker and moves few pages when a worker is added', () => {
  const urls = ['http://w1', 'http://w2', 'http://w3'];
  const pages = Array.from({ length: 3000 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
  const before = pages.map((p) => pickWorker(urls, p));
  assert.deepEqual(before, pages.map((p) => pickWorker(urls, p)));
  const counts = new Map<string, number>();
  for (const w of before) counts.set(w, (counts.get(w) ?? 0) + 1);
  for (const n of counts.values()) assert.ok(n > 800 && n < 1200, `unbalanced: ${[...counts.values()]}`);
  const after = pages.map((p) => pickWorker([...urls, 'http://w4'], p));
  const moved = after.filter((w, i) => w !== before[i]).length;
  assert.ok(moved < pages.length * 0.35, `moved ${moved}`);
  assert.ok(after.filter((w, i) => w !== before[i]).every((w) => w === 'http://w4'));
});

test('nodes/search (SR-01): one in flight per user, a cap per IP, and a per-user rate with Retry-After', { skip: dbSkip }, async () => {
  // A doc-worker client that holds each request until the test releases it.
  const held: (() => void)[] = [];
  const workers: DocWorkerClient = {
    async forward(req, res, headers) {
      if (req.body?.toString().includes('boom')) throw new Error('doc worker exploded');
      await new Promise<void>((r) => held.push(r));
      res.writeHead(200, { ...headers, 'content-type': 'application/json' }).end('{"pageId":"p","seq":0,"columns":[],"rows":[],"total":0,"truncated":false,"nextCursor":null}');
    },
  };
  const waitHeld = async (n: number) => {
    for (let i = 0; i < 200 && held.length < n; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(held.length, n);
  };
  const s = await startStack({ docworkers: workers, env: { LINORA_API_SEARCH_IP_INFLIGHT: '2' } });
  try {
    const a = await newUser(s.base);
    const { fileId, pageId, projectId } = await newProjectWithFile(a);
    const path = `/v1/files/${fileId}/pages/${pageId}/nodes/search`;
    const first = a.post(path, { name: 'x' });
    await waitHeld(1);
    const second = await a.post(path, { name: 'y' });
    assert.equal(second.status, 429, 'second concurrent search of the same user');
    assert.equal(second.body.error, 'rate_limited');
    assert.equal(second.headers.get('retry-after'), '1');
    // other query routes are not gated
    const outline = a.get(`/v1/files/${fileId}/pages/${pageId}/outline`);
    await waitHeld(2);
    // per IP: a second user from the same address fills the IP cap (2), a third is refused
    const b = await newUser(s.base);
    const c = await newUser(s.base);
    await addMember(a, projectId, b.email, 'viewer');
    await addMember(a, projectId, c.email, 'viewer');
    const fromB = b.post(path, { name: 'z' });
    await waitHeld(3);
    assert.equal((await c.post(path, { name: 'w' })).status, 429, 'IP cap');
    for (const r of held.splice(0)) r();
    assert.equal((await first).status, 200);
    assert.equal((await fromB).status, 200);
    assert.equal((await outline).status, 200);
    assert.equal(s.api.app.searchGate.size, 0, 'slots released');
    // a failed forward releases the slot too
    assert.equal((await a.post(path, { name: 'boom' })).status, 500);
    assert.equal(s.api.app.searchGate.size, 0, 'slot released after a failure');
    const again = a.post(path, { name: 'again' });
    await waitHeld(1);
    held.shift()!();
    assert.equal((await again).status, 200);
  } finally {
    for (const r of held.splice(0)) r();
    await s.stop();
  }
  // rate: 2 burst, then 429 with Retry-After
  const rs = await startStack({ docworkers: { async forward(_q, res) { res.writeHead(200, { 'content-type': 'application/json' }).end('{}'); } }, env: { LINORA_API_RATE_SEARCH_PER_SEC: '1', LINORA_API_RATE_SEARCH_BURST: '2' } });
  try {
    const u = await newUser(rs.base);
    const { fileId, pageId } = await newProjectWithFile(u);
    const path = `/v1/files/${fileId}/pages/${pageId}/nodes/search`;
    const st = [];
    for (let i = 0; i < 3; i++) st.push((await u.post(path, { name: 'x' })).status);
    assert.deepEqual(st, [200, 200, 429]);
  } finally {
    await rs.stop();
  }
});

test('large-page pool (ADR 0706): routed by estimated size, retried and remembered when a regular worker refuses', { skip: dbSkip }, async () => {
  const keys = generateTokenKey('t1');
  const ring = parseTokenKeys(keys);
  const hits: { pool: string; page: string }[] = [];
  let refuse = new Set<string>();
  const pageOf = (url: string) => url.split('/pages/')[1].split('/')[0];
  const mk = (pool: string) =>
    createServer((req, res) => {
      const page = pageOf(req.url!);
      hits.push({ pool, page });
      req.resume();
      if (pool === 'regular' && refuse.has(page)) {
        res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '30', 'x-linora-page-too-large': '1' }).end('{"error":"unavailable","message":"page is too large for this doc worker"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-linora-seq': '0' }).end(`{"pageId":"${page}","seq":0,"outline":"${pool}","truncated":false,"nextCursor":null}`);
    });
  const regular = mk('regular');
  const large = mk('large');
  await new Promise<void>((r) => regular.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => large.listen(0, '127.0.0.1', r));
  const url = (s: ReturnType<typeof createServer>) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  const s = await startStack({ keys, docworkers: new HttpDocWorkers({ urls: [url(regular)], largeUrls: [url(large)], largePageBytes: 64 * 1024 * 1024 }, ring) });
  try {
    const u = await newUser(s.base);
    const { fileId, pageId: small } = await newProjectWithFile(u);
    const big = (await u.post(`/v1/files/${fileId}/pages`, { name: 'Big' })).body.id;
    const grows = (await u.post(`/v1/files/${fileId}/pages`, { name: 'Grows' })).body.id;
    // the big page's newest snapshot is 40 MiB raw: estimated ~100 MiB to load, over the 64 MiB threshold
    await s.db.sql`update page_snapshots set raw_bytes = ${40 * 1024 * 1024}, node_count = 500000 where page_id = ${big}`;
    const outline = async (page: string) => u.get(`/v1/files/${fileId}/pages/${page}/outline`);
    assert.equal((await outline(small)).body.outline, 'regular');
    assert.equal((await outline(big)).body.outline, 'large', 'estimated over the threshold: large pool directly');
    assert.deepEqual(hits.filter((h) => h.page === big).map((h) => h.pool), ['large']);
    // a page that grew past a regular worker's cap since its snapshot: refused there, retried on the large pool
    refuse = new Set([grows]);
    const g1 = await outline(grows);
    assert.equal(g1.status, 200);
    assert.equal(g1.body.outline, 'large');
    assert.equal(g1.headers.get('x-linora-page-too-large'), null, 'internal header never reaches clients');
    // remembered: the next request goes straight to the large pool
    hits.length = 0;
    assert.equal((await outline(grows)).body.outline, 'large');
    assert.deepEqual(hits.map((h) => h.pool), ['large']);
    // tail bytes count too (journal not compacted yet)
    const tailHeavy = (await u.post(`/v1/files/${fileId}/pages`, { name: 'Tail' })).body.id;
    await s.db.sql`update pages set tail_bytes = ${30 * 1024 * 1024} where id = ${tailHeavy}`;
    assert.equal((await outline(tailHeavy)).body.outline, 'large');
  } finally {
    await s.stop();
  }
  // no large pool: the regular worker's 503 passes through, without the internal header
  const solo = await startStack({ keys, docworkers: new HttpDocWorkers([url(regular)], ring) });
  try {
    const u = await newUser(solo.base);
    const { fileId, pageId } = await newProjectWithFile(u);
    refuse = new Set([pageId]);
    const r = await u.get(`/v1/files/${fileId}/pages/${pageId}/outline`);
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('retry-after'), '30');
    assert.equal(r.headers.get('x-linora-page-too-large'), null);
  } finally {
    await solo.stop();
    await new Promise<void>((r) => regular.close(() => r()));
    await new Promise<void>((r) => large.close(() => r()));
  }
});
