// SR-01 regressions (ADR 0704): nameRegex runs only on V8's linear engine and is validated with exactly the
// RegExp find() executes; find() gets a time budget (truncated + cursor); every query runs under a wall-clock
// guard that answers 503 and counts the cut-off, while the worker keeps serving.

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import * as docPkg from '@linorahq/doc';
import { createDoc } from '@linorahq/doc';
import { createTestDatabase, databaseUnavailable, type TestDatabase } from '@linorahq/server-common/testing';
import { NodeKind, OpKind, Prop, makeNodeId, type DocQueries, type NodeId, type Op } from '@linorahq/shared';
import { QueryError } from '../src/queries/handlers.ts';
import type { Rasterizer } from '../src/queries/rasterizer.ts';
import { checkRegex, compileNameRegex, enableLinearRegexFallback } from '../src/queries/regex.ts';
import { render } from '../src/queries/render.ts';
import { queries, useQueries } from '../src/queries/provider.ts';
import { guarded, QueryTimeout } from '../src/worker/guard.ts';
import type { CachedPage } from '../src/worker/page.ts';
import { startWorker, type DocWorker } from '../src/worker/server.ts';
import { apiToken, call, journal, OpGen, quietLog, seedTenant, testKeys, workerConfig, type Batch, type Tenant } from './helpers.ts';

enableLinearRegexFallback();

const PATTERNS = [
  '^(a+)+$', '(a|a)*b', '[A-Z][a-z]+ \\d+', 'Button|Card', '^Hero', 'x{5}', '.*', '\\bIcon\\b', '[^0-9]+',
  '(?<=a)b', '(a)\\1', '(?=a)b', '(?!x)y', 'a{1000}', '(?i)a', '[', '(', 'a**', '\\k<n>(?<n>a)',
];

test('checkRegex accepts exactly the patterns the linear engine (the RegExp find() runs) can execute', () => {
  for (const p of PATTERNS) {
    let linear = true;
    try {
      new RegExp(p, 'l');
    } catch {
      linear = false;
    }
    assert.equal(checkRegex(p) === null, linear, `checkRegex(${JSON.stringify(p)})`);
    if (linear) assert.ok(compileNameRegex(p).flags.includes('l'), 'compiled with the linear engine');
    // Once packages/doc exports its own rule (DC2, SR-01), the validator and the executor must agree.
    const docCheck = (docPkg as { checkNameRegex?: (s: string) => string | null }).checkNameRegex;
    if (docCheck) assert.equal(docCheck(p) === null, linear, `@linorahq/doc checkNameRegex(${JSON.stringify(p)})`);
  }
  // the catastrophic pattern is linear: 10k-char non-matching input in well under a millisecond per test
  const re = compileNameRegex('^(a+)+$');
  const t0 = performance.now();
  for (let i = 0; i < 100; i++) re.test('a'.repeat(10_000) + 'b');
  assert.ok(performance.now() - t0 < 500, `linear engine took ${performance.now() - t0} ms`);
});

test('guarded() preempts synchronous loops and regex execution; values and errors pass through', () => {
  const t0 = performance.now();
  assert.throws(() => guarded(() => {
    for (;;);
  }, 50), QueryTimeout);
  const spun = performance.now() - t0;
  assert.ok(spun >= 45 && spun < 1000, `loop cut after ${spun} ms`);
  const t1 = performance.now();
  // regex execution is interrupted too (an endless series of linear-engine tests over long names)
  const re = compileNameRegex('^(a+)+$');
  const long = 'a'.repeat(50_000) + 'b';
  assert.throws(() => guarded(() => {
    for (;;) re.test(long);
  }, 50), QueryTimeout);
  assert.ok(performance.now() - t1 < 1000);
  assert.equal(guarded(() => 42, 1000), 42);
  assert.throws(() => guarded(() => {
    throw new RangeError('boom');
  }, 1000), RangeError);
  assert.equal(guarded(() => 'unguarded', 0), 'unguarded');
});

test('render (SR-08): SVG goes through the same slot and queue as PNG (1 running, 4 queued, then 503)', async () => {
  const doc = createDoc('page-render-slot', { trackChanges: false });
  doc.apply([{ k: OpKind.CREATE, id: makeNodeId(1, 1), kind: NodeKind.RECT, parent: 0, key: doc.keyBetween(0, null, null), props: [{ p: Prop.W, v: 40 }, { p: Prop.H, v: 30 }] }], { origin: 'local', client: 1 });
  const page = { doc } as unknown as CachedPage;
  // a rasterizer that holds every PNG until released
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  let started = 0;
  const raster = { render: async () => {
    started++;
    await gate;
    return { png: Buffer.from('png'), width: 64, height: 48 };
  } } as unknown as Rasterizer;
  const o = { timeoutMs: 10_000, guardMs: 1000, svgTimeMs: 1000, raster };
  const pngs = Array.from({ length: 5 }, () => render(page, { maxSize: 64 }, o));
  await new Promise((r) => setImmediate(r));
  assert.equal(started, 1, 'one render runs, four wait in the queue');
  // the queue is full: an SVG render is refused like a PNG would be, not run beside them
  await assert.rejects(render(page, { format: 'svg' }, o), (e: unknown) => e instanceof QueryError && e.status === 503 && e.code === 'unavailable' && /render queue is full/.test(e.message));
  open();
  const done = await Promise.all(pngs);
  assert.equal(started, 5);
  assert.ok(done.every((r) => r.contentType === 'image/png'));
  // slot released: SVG renders again
  const svg = await render(page, { format: 'svg' }, o);
  assert.equal(svg.contentType, 'image/svg+xml');
  assert.ok(svg.body.toString('utf8').startsWith('<svg'), svg.body.toString('utf8').slice(0, 80));
});

// ---------------------------------------------------------------- worker level (Postgres)

const skip = await databaseUnavailable();
let db: TestDatabase;
const keys = testKeys();
let blobDir: string;
const workers: DocWorker[] = [];

before(async () => {
  if (skip) return;
  db = await createTestDatabase();
  blobDir = mkdtempSync(join(tmpdir(), 'linora-dw-guard-'));
});
after(async () => {
  for (const w of workers) await w.close();
  if (db) await db.drop();
});

async function worker(over: Parameters<typeof workerConfig>[3]): Promise<DocWorker> {
  const w = await startWorker(workerConfig(db, keys.ring, blobDir, over), { sql: db.sql, log: quietLog, ring: keys.ring });
  workers.push(w);
  return w;
}

/** `n` rectangles under the root named by `name(i)`, in batches of 500 (as realtime would journal them). */
async function namedNodes(t: Tenant, n: number, name: (i: number) => string): Promise<void> {
  const ref = createDoc(t.pageId, { trackChanges: false });
  const batches: Batch[] = [];
  let last: NodeId | null = null;
  let seq = 0;
  for (let i = 0; i < n; ) {
    const ops: Op[] = [];
    for (let k = 0; k < 500 && i < n; k++, i++) {
      const id = makeNodeId(1, i + 1);
      const op: Op = { k: OpKind.CREATE, id, kind: NodeKind.RECT, parent: 0, key: ref.keyBetween(0, last, null), props: [{ p: Prop.NAME, v: name(i) }, { p: Prop.W, v: 10 }, { p: Prop.H, v: 10 }] };
      ref.apply([op], { origin: 'local', client: 1 });
      ops.push(op);
      last = id;
    }
    batches.push({ seq: ++seq, client: 1, ops });
  }
  await journal(db, t, batches);
}

test('a query over the wall-clock guard answers 503 and is counted; the page stays cached and the worker keeps serving', { skip: skip ?? false }, async () => {
  const w = await worker({ queryTimeoutMs: 100, findBudgetMs: 20 });
  const t = await seedTenant(db);
  const gen = new OpGen(t.pageId, 7);
  await journal(db, t, gen.batches(40, 4));
  const tok = apiToken(keys.ring, t.fileId);
  assert.equal((await call(w.port, t, 'summary', { token: tok })).status, 200);
  assert.ok(w.cache.peek(t.pageId), 'page cached');
  // a find that never ends (stands in for any runaway synchronous query)
  const restore = useQueries({ ...queries, find: () => {
    for (;;);
  } } as DocQueries);
  try {
    const t0 = performance.now();
    const r = await call(w.port, t, 'nodes/search', { token: tok, body: { name: 'x' } });
    const ms = performance.now() - t0;
    assert.equal(r.status, 503);
    assert.equal(r.json.error, 'unavailable');
    assert.equal(r.headers.get('retry-after'), '5');
    assert.ok(ms < 1500, `cut off after ${ms} ms`);
    assert.equal(w.timeoutCount, 1);
    assert.ok(w.cache.peek(t.pageId), 'page stays cached (queries never write to the doc)');
  } finally {
    restore();
  }
  // the process is healthy and the cached page still answers every route
  assert.equal((await call(w.port, t, 'summary', { token: tok })).status, 200);
  assert.equal((await call(w.port, t, 'nodes/search', { token: tok, body: { name: 'Button' } })).status, 200);
  assert.equal(w.timeoutCount, 1);
});

test('unsupported nameRegex constructs are 400 with fields.nameRegex (never executed)', { skip: skip ?? false }, async () => {
  const w = await worker({});
  const t = await seedTenant(db);
  await namedNodes(t, 10, (i) => `Layer ${i}`);
  const tok = apiToken(keys.ring, t.fileId);
  for (const p of ['(a)\\1', '(?=a)', '(?!a)b', 'a{1000}', '(?i)a']) {
    const r = await call(w.port, t, 'nodes/search', { token: tok, body: { nameRegex: p } });
    assert.equal(r.status, 400, p);
    assert.ok(r.json.fields.nameRegex, p);
  }
  const ok = await call(w.port, t, 'nodes/search', { token: tok, body: { nameRegex: '^Layer [0-4]$' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.rows.length, 5);
});

// Needs packages/doc's budgeted, linear-only find (DC2's half of SR-01): detected by its exported rule.
const budgetedFind = typeof (docPkg as { checkNameRegex?: unknown }).checkNameRegex === 'function';

test('nameRegex ReDoS: a catastrophic pattern over many long distinct names is answered in budgeted pages', { skip: skip ? skip : budgetedFind ? false : 'waiting for the budgeted find() in packages/doc (DC2, SR-01)' }, async () => {
  const w = await worker({ findBudgetMs: 10, queryTimeoutMs: 1000 });
  const t = await seedTenant(db);
  // 200 names match ^(a+)+$ (only a's); 4,800 distinct names end in "b" and make a backtracking engine explode
  const N = 5000;
  const isMatch = (i: number) => i % 25 === 0;
  await namedNodes(t, N, (i) => (isMatch(i) ? 'a'.repeat(100 + (i % 150)) : `${'a'.repeat(150 + (i % 100))}b${i}`));
  const want = Array.from({ length: N }, (_, i) => i).filter(isMatch).length;
  const tok = apiToken(keys.ring, t.fileId);
  const got = new Set<string>();
  let cursor: string | undefined;
  let calls = 0;
  let truncatedSeen = false;
  do {
    const t0 = performance.now();
    const r = await call(w.port, t, 'nodes/search', { token: tok, body: { nameRegex: '^(a+)+$', limit: 1000, ...(cursor ? { cursor } : {}) } });
    const ms = performance.now() - t0;
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.ok(ms < 800, `one page took ${ms} ms`);
    for (const row of r.json.rows) got.add(row[0]);
    if (r.json.truncated) truncatedSeen = true;
    cursor = r.json.nextCursor ?? undefined;
    assert.ok(++calls < 500, 'paging makes progress');
  } while (cursor);
  assert.equal(got.size, want);
  assert.equal(w.timeoutCount, 0, 'the budget, not the guard, bounded every call');
  assert.ok(truncatedSeen || calls === 1);
});

test('render (SR-08): huge escaped text is capped per node, SVG shares the render slot, and answers fast', { skip: skip ?? false }, async () => {
  const w = await worker({});
  const t = await seedTenant(db);
  const ref = createDoc(t.pageId, { trackChanges: false });
  const batches: Batch[] = [];
  let last: NodeId | null = null;
  // 60 text nodes of 60K apostrophes each (esc() makes every one 6 chars): ~21M chars of SVG text uncapped
  for (let b = 0; b < 12; b++) {
    const ops: Op[] = [];
    for (let k = 0; k < 5; k++) {
      const id = makeNodeId(1, b * 5 + k + 1);
      const op: Op = { k: OpKind.CREATE, id, kind: NodeKind.TEXT, parent: 0, key: ref.keyBetween(0, last, null), props: [{ p: Prop.TEXT, v: "'".repeat(60_000) }, { p: Prop.FONT_SIZE, v: 12 }, { p: Prop.W, v: 200 }, { p: Prop.H, v: 20 }, { p: Prop.Y, v: (b * 5 + k) * 24 }] };
      ref.apply([op], { origin: 'local', client: 1 });
      ops.push(op);
      last = id;
    }
    batches.push({ seq: b + 1, client: 1, ops });
  }
  await journal(db, t, batches);
  const tok = apiToken(keys.ring, t.fileId);
  const t0 = performance.now();
  const svg = await call(w.port, t, 'render', { token: tok, query: { format: 'svg' } });
  const ms = performance.now() - t0;
  assert.equal(svg.status, 200, `${ms.toFixed(0)} ms: ${Buffer.from(svg.bytes).toString('utf8').slice(0, 300)}`);
  const text = Buffer.from(svg.bytes).toString('utf8');
  // per-node cap (MAX_SVG_TEXT_CHARS) + ellipsis: far below the uncapped size
  assert.ok(text.length < 60 * (4096 * 6 + 1024), `svg is ${text.length} chars`);
  assert.ok(text.includes('…') || text.includes('&#8230;'), 'truncated text ends with an ellipsis');
  assert.ok(ms < 3000, `took ${ms} ms`);
  // PNG: shaping ~245K glyphs takes resvg longer than the render deadline; the rasterizer child is killed at it
  const t1 = performance.now();
  const png = await call(w.port, t, 'render', { token: tok, query: { maxSize: 128 } });
  const pngMs = performance.now() - t1;
  assert.ok(pngMs < 7000, `bounded by the render deadline: ${pngMs} ms`);
  if (png.status === 503) assert.ok(w.raster.kills >= 1, 'the stuck rasterizer was killed');
  else assert.equal(png.headers.get('content-type'), 'image/png');
  // the worker stays healthy and the next (normal) render works with a fresh child
  const other = await seedTenant(db);
  await namedNodes(other, 3, (i) => `Box ${i}`);
  const ok = await call(w.port, other, 'render', { token: apiToken(keys.ring, other.fileId), query: { maxSize: 64 } });
  assert.equal(ok.status, 200);
  assert.equal(w.timeoutCount, 0, 'never the event-loop guard: SVG building stayed bounded');
});
