// Doc-worker HTTP service: service-token checks, query shapes and values, minSeq read-your-writes, the
// changes ring and its journal fallback, render, LRU cap and oversized pages. No realtime here (journal
// catch-up mode); follow.test.ts covers the live follower.

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createTestDatabase, databaseUnavailable, type TestDatabase } from '@linorahq/server-common/testing';
import { generateTokenKey, parseTokenKeys, signToken } from '@linorahq/server-common';
import { NODE_FIELDS, OpKind, Prop, formatNodeId, makeNodeId, colorToHex, type Op } from '@linorahq/shared';
import { startWorker, type DocWorker } from '../src/worker/server.ts';
import { apiToken, call, journal, OpGen, quietLog, seedTenant, addPage, testKeys, workerConfig, type Tenant } from './helpers.ts';

const skip = await databaseUnavailable();
let db: TestDatabase;
let worker: DocWorker;
const keys = testKeys();
let blobDir: string;

before(async () => {
  if (skip) return;
  db = await createTestDatabase();
  blobDir = mkdtempSync(join(tmpdir(), 'linora-dw-blobs-'));
  worker = await startWorker(workerConfig(db, keys.ring, blobDir), { sql: db.sql, log: quietLog, ring: keys.ring });
});
after(async () => {
  await worker?.close();
  if (db) await db.drop();
});

const tok = (t: Tenant) => apiToken(keys.ring, t.fileId);

test('service token: only svc "api" for the path file is accepted', { skip: skip ?? false }, async () => {
  const t = await seedTenant(db);
  const other = await seedTenant(db);
  const p = worker.port;
  assert.equal((await call(p, t, 'summary', { token: null })).status, 401, 'no token');
  assert.equal((await call(p, t, 'summary', { token: 'garbage.token' })).status, 401, 'malformed');
  assert.equal((await call(p, t, 'summary', { token: apiToken(keys.ring, t.fileId, 'docworker') })).status, 403, 'svc docworker refused');
  assert.equal((await call(p, t, 'summary', { token: apiToken(keys.ring, other.fileId) })).status, 403, 'token for another file');
  const foreign = parseTokenKeys(generateTokenKey('t1'));
  assert.equal((await call(p, t, 'summary', { token: apiToken(foreign, t.fileId) })).status, 401, 'signed with another key');
  const now = Math.floor(Date.now() / 1000);
  const expired = signToken(keys.ring, { typ: 'svc', v: 1, svc: 'api', fid: t.fileId, iat: now - 120, exp: now - 60 });
  assert.equal((await call(p, t, 'summary', { token: expired })).status, 401, 'expired');
  const rt = signToken(keys.ring, { typ: 'rt', v: 1, uid: t.userId, fid: t.fileId, pid: t.projectId, role: 'owner', sid: 's', name: 'x', kind: 'human', iat: now, exp: now + 60 });
  assert.equal((await call(p, t, 'summary', { token: rt })).status, 401, 'user realtime token refused');
  // upper-case ids in the path are the same file
  const ok = await call(p, { fileId: t.fileId.toUpperCase(), pageId: t.pageId }, 'summary', { token: tok(t) });
  assert.equal(ok.status, 200);
  // page of another file: 404 even with a valid token for the path file
  assert.equal((await call(p, { fileId: t.fileId, pageId: other.pageId }, 'summary', { token: tok(t) })).status, 404);
  assert.equal((await call(p, { fileId: t.fileId, pageId: '00000000-0000-0000-0000-000000000000' }, 'summary', { token: tok(t) })).status, 404);
  assert.equal((await call(p, { fileId: t.fileId, pageId: 'not-a-uuid' }, 'summary', { token: tok(t) })).status, 404);
});

test('queries reflect snapshot + journal: summary, getNodes (all fields), search, outline', { skip: skip ?? false }, async () => {
  const t = await seedTenant(db);
  const gen = new OpGen(t.pageId, 101);
  await journal(db, t, gen.batches(300, 6));
  const ref = gen.ref;
  const p = worker.port;
  const sum = await call(p, t, 'summary', { token: tok(t) });
  assert.equal(sum.status, 200);
  assert.equal(sum.headers.get('x-linora-seq'), '300');
  assert.equal(sum.json.seq, 300);
  assert.equal(sum.json.nodeCount, ref.nodeCount);
  assert.equal(sum.json.topLevel.total, ref.childCount(0));
  assert.deepEqual(sum.json.topLevel.columns, ['id', 'type', 'name', 'bounds', 'childCount']);

  // getNodes with every field for every node: values match the reference doc
  const ids: string[] = [];
  ref.forEachPreorder(0, (h) => void ids.push(formatNodeId(ref.idOf(h))));
  const got = await call(p, t, 'nodes/get', { token: tok(t), body: { ids: [...ids, '9:999999'], fields: ['all'] } });
  assert.equal(got.status, 200);
  assert.deepEqual(got.json.columns, [...NODE_FIELDS]);
  assert.equal(got.json.rows.length, ids.length + 1);
  const col = (name: string) => got.json.columns.indexOf(name);
  for (let i = 0; i < ids.length; i++) {
    const r = got.json.rows[i];
    const id = ids[i];
    const [c, n] = id.split(':').map(Number);
    const nid = makeNodeId(c, n);
    assert.equal(r[col('id')], id);
    if (nid === 0) continue;
    assert.equal(r[col('name')], ref.get(nid, Prop.NAME));
    assert.equal(Math.fround(r[col('x')]), ref.get(nid, Prop.X), 'x round-trips to the same f32');
    assert.equal(Math.fround(r[col('width')]), ref.get(nid, Prop.W));
    const pi = ref.get(nid, Prop.PARENT_INDEX) as { parent: number; key: string };
    assert.equal(r[col('parent')], formatNodeId(pi.parent));
    assert.equal(r[col('key')], pi.key);
    const kind = ref.kindOf(nid);
    if (kind === 9 || kind === 0) assert.equal(r[col('fill')], colorToHex(ref.get(nid, Prop.FILL) as number));
    if (kind === 8) assert.equal(r[col('text')], ref.get(nid, Prop.TEXT));
    else assert.equal(r[col('text')], null, 'text is null on non-text nodes');
  }
  const missing = got.json.rows[ids.length];
  assert.equal(missing[0], '9:999999');
  assert.ok(missing.slice(1).every((v: unknown) => v === null), 'unknown id: id then nulls');

  // search by type and name substring, paged
  const s1 = await call(p, t, 'nodes/search', { token: tok(t), body: { types: ['text'], limit: 5 } });
  assert.equal(s1.status, 200);
  let texts = 0;
  ref.forEachPreorder(0, (h) => void (ref.kindOf(ref.idOf(h)) === 8 && texts++));
  assert.equal(s1.json.total, texts);
  assert.ok(s1.json.rows.every((r: unknown[]) => r[1] === 'text'));
  if (texts > 5) {
    assert.ok(s1.json.nextCursor);
    const s2 = await call(p, t, 'nodes/search', { token: tok(t), body: { types: ['text'], limit: 5, cursor: s1.json.nextCursor } });
    assert.equal(s2.status, 200);
    assert.notDeepEqual(s2.json.rows[0], s1.json.rows[0]);
    const bad = await call(p, t, 'nodes/search', { token: tok(t), body: { types: ['rect'], limit: 5, cursor: s1.json.nextCursor } });
    assert.equal(bad.status, 400, 'cursor of another query');
  }
  // ReDoS guard: catastrophic pattern answers fast (linear fallback); unsupported constructs are 400
  const t0 = performance.now();
  const evil = await call(p, t, 'nodes/search', { token: tok(t), body: { nameRegex: '^(a+)+$' } });
  assert.equal(evil.status, 200);
  assert.ok(performance.now() - t0 < 1000);
  const back = await call(p, t, 'nodes/search', { token: tok(t), body: { nameRegex: '(a)\\1' } });
  assert.equal(back.status, 400);
  assert.ok(back.json.fields.nameRegex);
  const within = await call(p, t, 'nodes/search', { token: tok(t), body: { within: '9:12345' } });
  assert.equal(within.status, 400);
  assert.ok(within.json.fields.within);

  // outline: root line first, depth-limited
  const o = await call(p, t, 'outline', { token: tok(t), query: { depth: 1, maxNodes: 50 } });
  assert.equal(o.status, 200);
  const lines: string[] = o.json.outline.split('\n');
  assert.match(lines[0], /^0:0 page "/);
  assert.ok(lines.slice(1).every((l) => l.startsWith('  ')));
  assert.equal((await call(p, t, 'outline', { token: tok(t), query: { root: '9:1' } })).status, 400);
  assert.equal((await call(p, t, 'outline', { token: tok(t), query: { depth: 'x' } })).status, 400, 'schema validation');
});

test('getNodes paging: childDepth subtree over 10,000 rows comes back in cursor pages', { skip: skip ?? false }, async () => {
  const t = await seedTenant(db);
  // one frame with 12,500 children, created in bulk batches
  const frame = makeNodeId(1, 1);
  const ops: Op[] = [{ k: OpKind.CREATE, id: frame, kind: 9, parent: 0, key: 'a0', props: [] }];
  const batches = [{ seq: 1, client: 1, ops }];
  let key = 'a0';
  const { keyBetween } = await import('@linorahq/doc');
  for (let b = 0; b < 25; b++) {
    const bops: Op[] = [];
    for (let i = 0; i < 500; i++) {
      key = keyBetween(key === 'a0' && b === 0 && i === 0 ? null : key, null);
      bops.push({ k: OpKind.CREATE, id: makeNodeId(1, 2 + b * 500 + i), kind: 0, parent: frame, key, props: [{ p: Prop.W, v: 10 }] });
    }
    batches.push({ seq: 2 + b, client: 1, ops: bops });
  }
  await journal(db, t, batches);
  const seen = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;
  for (;;) {
    const r = await call(worker.port, t, 'nodes/get', { token: tok(t), body: { ids: [formatNodeId(frame)], childDepth: 1, fields: ['id'], ...(cursor ? { cursor } : {}) } });
    assert.equal(r.status, 200);
    assert.equal(r.json.total, 12_501);
    for (const row of r.json.rows) {
      assert.ok(!seen.has(row[0]), 'no duplicates across pages');
      seen.add(row[0]);
    }
    pages++;
    if (!r.json.nextCursor) break;
    assert.equal(r.json.truncated, true);
    assert.equal(r.json.rows.length, 10_000);
    cursor = r.json.nextCursor;
  }
  assert.equal(pages, 2);
  assert.equal(seen.size, 12_501);
});

test('minSeq: read-your-writes catches up from the journal; unreachable seq is 503 + Retry-After', { skip: skip ?? false }, async () => {
  const t = await seedTenant(db);
  const gen = new OpGen(t.pageId, 202);
  await journal(db, t, gen.batches(10, 3));
  assert.equal((await call(worker.port, t, 'summary', { token: tok(t) })).json.seq, 10);
  await journal(db, t, gen.batches(5, 3));
  const r = await call(worker.port, t, 'summary', { token: tok(t), query: { minSeq: 15 } });
  assert.equal(r.status, 200);
  assert.equal(r.json.seq, 15);
  assert.equal(r.json.nodeCount, gen.ref.nodeCount);
  const w0 = Date.now();
  const late = await call(worker.port, t, 'summary', { token: tok(t), query: { minSeq: 99 } });
  assert.equal(late.status, 503);
  assert.equal(late.headers.get('retry-after'), '1');
  assert.equal(late.json.error, 'unavailable');
  assert.ok(Date.now() - w0 >= 1500, 'waited for the follower before giving up');
});

test('changes: exact from the ring (subtree deletes included), journal fallback for older ranges', { skip: skip ?? false }, async () => {
  const t = await seedTenant(db);
  const frame = makeNodeId(1, 1);
  const kid = makeNodeId(1, 2);
  const rect = makeNodeId(2, 1);
  await journal(db, t, [
    { seq: 1, client: 1, ops: [{ k: OpKind.CREATE, id: frame, kind: 9, parent: 0, key: 'a0', props: [] }, { k: OpKind.CREATE, id: kid, kind: 0, parent: frame, key: 'a0', props: [] }] },
    { seq: 2, client: 2, ops: [{ k: OpKind.CREATE, id: rect, kind: 0, parent: 0, key: 'a1', props: [] }] },
  ]);
  const p = worker.port;
  assert.equal((await call(p, t, 'summary', { token: tok(t) })).json.seq, 2);
  await journal(db, t, [
    { seq: 3, client: 2, ops: [{ k: OpKind.SET, id: rect, props: [{ p: Prop.X, v: 5 }] }] },
    { seq: 4, client: 1, ops: [{ k: OpKind.DELETE, ids: [frame] }] },
  ]);
  // no wait: changes catches up to the durable journal head itself (ChangesQuery has no minSeq)
  const c = await call(p, t, 'changes', { token: tok(t), query: { since: 2 } });
  assert.equal(c.status, 200);
  assert.equal(c.json.seq, 4);
  assert.deepEqual(c.json.changed, [formatNodeId(rect)]);
  assert.deepEqual(c.json.deleted.sort(), [formatNodeId(frame), formatNodeId(kid)].sort(), 'whole deleted subtree');
  assert.deepEqual(c.json.created, []);
  assert.deepEqual(c.json.authors, [1, 2]);
  const all = await call(p, t, 'changes', { token: tok(t), query: { since: 0 } });
  assert.deepEqual(all.json.created, [formatNodeId(rect)]);
  assert.deepEqual(all.json.deleted.sort(), [formatNodeId(frame), formatNodeId(kid)].sort(), 'created then deleted: deleted');
  const none = await call(p, t, 'changes', { token: tok(t), query: { since: 4 } });
  assert.deepEqual([none.json.created, none.json.changed, none.json.deleted], [[], [], []]);
  // older than the ring: force the ring floor up, the answer comes from the journal (DELETE roots only)
  const page = worker.cache.peek(t.pageId)!;
  page.ring.floor = 3;
  const old = await call(p, t, 'changes', { token: tok(t), query: { since: 0, limit: 1 } });
  assert.equal(old.status, 200);
  assert.equal(old.json.truncated, true, 'limit 1 truncates');
  const old2 = await call(p, t, 'changes', { token: tok(t), query: { since: 0 } });
  assert.ok(old2.json.deleted.includes(formatNodeId(frame)));
  // journal pruned below since: 400
  await db.sql`delete from page_ops where page_id = ${t.pageId} and seq <= 2`;
  const gone = await call(p, t, 'changes', { token: tok(t), query: { since: 0 } });
  assert.equal(gone.status, 400);
  assert.ok(gone.json.fields.since);
});

test('changes: TRANSFORM and SET_GEOMETRY ids count as changed, from the ring and from the journal (ADR 0103)', { skip: skip ?? false }, async () => {
  const t = await seedTenant(db);
  const [a, b, c] = [makeNodeId(1, 1), makeNodeId(1, 2), makeNodeId(1, 3)];
  await journal(db, t, [
    { seq: 1, client: 1, ops: ['a1', 'a2', 'a3'].map((key, i) => ({ k: OpKind.CREATE, id: [a, b, c][i], kind: 0, parent: 0, key, props: [{ p: Prop.W, v: 10 }, { p: Prop.H, v: 10 }] }) as Op) },
  ]);
  const p = worker.port;
  assert.equal((await call(p, t, 'summary', { token: tok(t) })).json.seq, 1);
  await journal(db, t, [
    { seq: 2, client: 1, ops: [{ k: OpKind.TRANSFORM, ids: Float64Array.from([a, b]), dx: 5, dy: -3 }] },
    { seq: 3, client: 1, ops: [{ k: OpKind.SET_GEOMETRY, ids: Float64Array.from([c]), w: Float32Array.from([50]), h: Float32Array.from([20]) }] },
  ]);
  const ring = await call(p, t, 'changes', { token: tok(t), query: { since: 1 } });
  assert.equal(ring.status, 200);
  assert.equal(ring.json.seq, 3);
  assert.deepEqual(ring.json.changed.sort(), [a, b, c].map(formatNodeId).sort(), 'ring (doc change feed)');
  // the moved nodes really moved
  const got = await call(p, t, 'nodes/get', { token: tok(t), body: { ids: [formatNodeId(a), formatNodeId(c)], fields: ['id', 'x', 'y', 'width'] } });
  assert.deepEqual(got.json.rows, [[formatNodeId(a), 5, -3, 10], [formatNodeId(c), 0, 0, 50]]);
  // journal fallback (ring floor raised): same ids from the op lists
  worker.cache.peek(t.pageId)!.ring.floor = 3;
  const old = await call(p, t, 'changes', { token: tok(t), query: { since: 1 } });
  assert.equal(old.status, 200);
  assert.deepEqual(old.json.changed.sort(), [a, b, c].map(formatNodeId).sort(), 'journal fallback');
});

test('render: PNG within maxSize, SVG text, unknown ids are 400', { skip: skip ?? false }, async () => {
  const t = await seedTenant(db);
  const gen = new OpGen(t.pageId, 303);
  await journal(db, t, gen.batches(60, 5));
  const p = worker.port;
  const png = await call(p, t, 'render', { token: tok(t), query: { maxSize: 256 } });
  assert.equal(png.status, 200);
  assert.equal(png.headers.get('content-type'), 'image/png');
  assert.equal(png.headers.get('x-linora-seq'), '60');
  assert.deepEqual([...png.bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const w = new DataView(png.bytes.buffer, png.bytes.byteOffset).getUint32(16);
  const h = new DataView(png.bytes.buffer, png.bytes.byteOffset).getUint32(20);
  assert.ok(w <= 256 && h <= 256 && Math.max(w, h) >= 200, `png ${w}x${h}`);
  const svg = await call(p, t, 'render', { token: tok(t), query: { format: 'svg', x: 0, y: 0, w: 500, h: 500 } });
  assert.equal(svg.status, 200);
  assert.match(Buffer.from(svg.bytes).toString('utf8'), /^<svg/);
  const firstChild = gen.ref.idOf(gen.ref.firstChild(0));
  const one = await call(p, t, 'render', { token: tok(t), query: { ids: formatNodeId(firstChild), maxSize: 64 } });
  assert.equal(one.status, 200);
  assert.equal((await call(p, t, 'render', { token: tok(t), query: { ids: '9:4242' } })).status, 400);
  assert.equal((await call(p, t, 'render', { token: tok(t), query: { x: 1 } })).status, 400);
});

test('LRU: accounted bytes never exceed the cap; evicted pages reload correctly; oversized page is 503', { skip: skip ?? false }, async () => {
  const t = await seedTenant(db);
  const gens: OpGen[] = [];
  const pages: string[] = [];
  for (let i = 0; i < 6; i++) {
    const pid = i === 0 ? t.pageId : await addPage(db, t);
    const g = new OpGen(pid, 400 + i);
    await journal(db, t, g.batches(150, 6), { pageId: pid });
    gens.push(g);
    pages.push(pid);
  }
  // a cap that holds about two of these pages
  const probe = await startWorker(workerConfig(db, keys.ring, blobDir), { sql: db.sql, log: quietLog, ring: keys.ring });
  await call(probe.port, { fileId: t.fileId, pageId: pages[0] }, 'summary', { token: tok(t) });
  const one = probe.cache.usedBytes;
  await probe.close();
  const cap = Math.floor(one * 2.5);
  const w = await startWorker(workerConfig(db, keys.ring, blobDir, { maxBytes: cap }), { sql: db.sql, log: quietLog, ring: keys.ring });
  try {
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < pages.length; i++) {
        const r = await call(w.port, { fileId: t.fileId, pageId: pages[i] }, 'summary', { token: tok(t) });
        assert.equal(r.status, 200);
        assert.equal(r.json.nodeCount, gens[i].ref.nodeCount, 'correct after reload');
        assert.ok(w.cache.accountedBytes <= cap, `accounted ${w.cache.accountedBytes} <= cap ${cap}`);
      }
    }
    assert.ok(w.cache.peak <= cap, `peak ${w.cache.peak} <= cap ${cap}`);
    assert.ok(w.cache.evictions >= 10, `evictions ${w.cache.evictions}`);
    assert.ok(w.cache.size <= 2);
  } finally {
    await w.close();
  }
  const tiny = await startWorker(workerConfig(db, keys.ring, blobDir, { maxBytes: 16 * 1024 * 1024 }), { sql: db.sql, log: quietLog, ring: keys.ring });
  try {
    // shrink the cap below one page after start (config floor is 16 MiB)
    (tiny.cache as unknown as { maxBytes: number }).maxBytes = Math.floor(one / 4);
    const r = await call(tiny.port, { fileId: t.fileId, pageId: pages[1] }, 'summary', { token: tok(t) });
    assert.equal(r.status, 503);
    assert.ok(r.headers.get('retry-after'));
    assert.equal(r.headers.get('x-linora-page-too-large'), '1', 'tells the API to use the large-memory pool (ADR 0706)');
    assert.equal(tiny.tooLarge, 1);
    assert.equal(tiny.cache.size, 0);
  } finally {
    await tiny.close();
  }
});
