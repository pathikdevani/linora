// SR-01: find() never runs a backtracking regex on user input and every call can be bounded.
// The doc workers enable V8's linear-time engine at startup; tests do the same before any 'l' regex.
import { setFlagsFromString } from 'node:v8';
setFlagsFromString('--enable-experimental-regexp-engine');

import assert from 'node:assert/strict';
import test from 'node:test';
import { NodeKind, OpKind, Prop, ROOT_ID, makeNodeId, type FindQuery, type Op, type PropValue } from '@linorahq/shared';
import { MAX_SVG_TEXT_CHARS, QueryError, REGEX_INPUT_CHARS, checkNameRegex, compileNameRegex, createDoc, docQueries, encodeBlock, nKeysBetween, type BlockNode } from '../src/index.ts';
import { esc } from '../src/query/index.ts';
import { rng } from './helpers.ts';

const C = 7;
const id = (n: number) => makeNodeId(C, n);

/** 100K rects with distinct 1 KB names that make the probe patterns backtrack catastrophically. */
function evilPage(n: number) {
  const doc = createDoc('p', { trackChanges: false });
  const nodes: BlockNode[] = [];
  const keys = nKeysBetween(null, null, n);
  for (let i = 0; i < n; i++) {
    nodes.push({ id: id(i + 1), kind: NodeKind.RECT, parent: ROOT_ID, key: keys[i], props: [{ p: Prop.NAME, v: 'a'.repeat(1016) + String(i).padStart(8, '0') }] });
  }
  for (let i = 0; i < n; i += 20_000) {
    const r = doc.apply([{ k: OpKind.CREATE_BULK, block: encodeBlock(ROOT_ID, nodes.slice(i, i + 20_000)) }], { origin: 'local', client: C });
    assert.deepEqual(r.rejected, []);
  }
  return doc;
}

test('nameRegex: only the linear-time engine; unsupported patterns throw QueryError', () => {
  for (const p of ['(a)\\1', '(?=a)', 'a{1000}', '(?i:a)']) {
    assert.notEqual(checkNameRegex(p), null, p);
    assert.throws(() => compileNameRegex(p), (e: unknown) => e instanceof QueryError && e.field === 'nameRegex');
    const doc = createDoc('p');
    assert.throws(() => docQueries.find(doc, { nameRegex: p }, 10), QueryError);
  }
  assert.equal(checkNameRegex('(a'), 'not a valid JavaScript regular expression');
  assert.equal(checkNameRegex('^Card \\d+$'), null);
  assert.equal(compileNameRegex('x').flags, 'l');
});

test('nameRegex sees only the first REGEX_INPUT_CHARS of a name', () => {
  const doc = createDoc('p');
  const ops: Op[] = [
    { k: OpKind.CREATE, id: id(1), kind: NodeKind.RECT, parent: ROOT_ID, key: 'a0', props: [{ p: Prop.NAME, v: 'x'.repeat(REGEX_INPUT_CHARS) + 'needle' }] },
    { k: OpKind.CREATE, id: id(2), kind: NodeKind.RECT, parent: ROOT_ID, key: 'a1', props: [{ p: Prop.NAME, v: 'x'.repeat(REGEX_INPUT_CHARS - 6) + 'needle' + 'y'.repeat(500) }] },
  ];
  assert.deepEqual(doc.apply(ops, { origin: 'local', client: C }).rejected, []);
  assert.deepEqual(docQueries.find(doc, { nameRegex: 'needle' }, 10).ids, [id(2)]);
  // the substring search is linear and stays full-length
  assert.deepEqual(docQueries.find(doc, { name: 'needle' }, 10).ids, [id(1), id(2)]);
});

test('probe patterns on 100K x 1 KB names: every budgeted call is bounded and resumes make progress', () => {
  const doc = evilPage(100_000);
  for (const p of ['(a*)*b', '(a|a)*b', '((a+)+)+(b|c|d)']) {
    let cursor: string | undefined;
    let worst = 0;
    let calls = 0;
    let scannedTo = -1;
    for (; calls < 4; calls++) {
      const t = performance.now();
      const r = docQueries.find(doc, { nameRegex: p }, 100, cursor, { timeMs: 40 });
      worst = Math.max(worst, performance.now() - t);
      assert.equal(r.truncated, true, `${p}: a 40 ms budget cannot cover 100K regex tests`);
      assert.equal(r.ids.length, 0);
      assert.ok(r.nextCursor);
      // the anchor advances: the next call starts where this one stopped
      const probe = docQueries.find(doc, { nameRegex: p }, 100, r.nextCursor, { maxNodes: 1 });
      assert.equal(probe.truncated, true);
      cursor = r.nextCursor;
      const at = Number(atob(cursor.replace(/-/g, '+').replace(/_/g, '/')).split('.')[0]);
      assert.ok(at > scannedTo, 'resume makes progress');
      scannedTo = at;
    }
    // one regex test is ~20 us at the 256-char cap; allow generous slack for a loaded machine
    assert.ok(worst < 250, `${p}: worst budgeted call ${worst.toFixed(1)} ms`);
  }
});

test('budgeted scans return exactly the unbudgeted results (resume never re-tests or skips)', () => {
  const r = rng(11);
  const doc = createDoc('p');
  const ops: Op[] = [];
  const containers = [ROOT_ID];
  const keys = nKeysBetween(null, null, 600);
  let n = 1;
  for (let i = 0; i < 600; i++) {
    const parent = containers[Math.floor(r() * containers.length)];
    const kind = r() < 0.2 ? NodeKind.FRAME : r() < 0.5 ? NodeKind.RECT : NodeKind.ELLIPSE;
    const props: PropValue[] = [
      { p: Prop.X, v: Math.floor(r() * 500) },
      { p: Prop.Y, v: Math.floor(r() * 500) },
      { p: Prop.W, v: 10 + Math.floor(r() * 50) },
      { p: Prop.H, v: 10 + Math.floor(r() * 50) },
    ];
    if (r() < 0.7) props.push({ p: Prop.NAME, v: `${r() < 0.5 ? 'Card' : 'Item'} ${i}` });
    if (r() < 0.1) props.push({ p: Prop.VISIBLE, v: false });
    const nid = id(n++);
    ops.push({ k: OpKind.CREATE, id: nid, kind, parent, key: keys[i], props });
    if (kind === NodeKind.FRAME) containers.push(nid);
  }
  assert.deepEqual(doc.apply(ops, { origin: 'local', client: C }).rejected, []);
  const queries: FindQuery[] = [
    { name: 'card' },
    { nameRegex: '^Item \\d*7$' },
    { kinds: [NodeKind.RECT] },
    { visibleOnly: true },
    { visibleOnly: true, name: 'item' },
    { maxDepth: 2 },
    { within: containers[1], kinds: [NodeKind.ELLIPSE] },
    { region: { x: 100, y: 100, w: 300, h: 300, mode: 'intersects' } },
    { region: { x: 0, y: 0, w: 400, h: 400, mode: 'contains' }, visibleOnly: true },
  ];
  for (const q of queries) {
    const full = docQueries.find(doc, q, 100_000);
    assert.equal(full.truncated, false);
    for (const [limit, maxNodes] of [[7, 13], [1000, 5], [3, 1], [50, 97]]) {
      const got: number[] = [];
      let cursor: string | undefined;
      let lastTotal = 0;
      for (let guard = 0; guard < 10_000; guard++) {
        const res = docQueries.find(doc, q, limit, cursor, { maxNodes });
        assert.ok(res.ids.length <= limit);
        got.push(...res.ids);
        lastTotal = res.total;
        if (!res.nextCursor) {
          assert.equal(res.truncated, false);
          break;
        }
        cursor = res.nextCursor;
      }
      assert.deepEqual(got, full.ids, `${JSON.stringify(q)} limit ${limit} maxNodes ${maxNodes}`);
      assert.equal(lastTotal, full.total);
    }
  }
});

test('a budget cursor survives deleting its anchor (falls back to resume by count)', () => {
  const doc = createDoc('p');
  const ops: Op[] = [];
  const keys = nKeysBetween(null, null, 50);
  for (let i = 0; i < 50; i++) ops.push({ k: OpKind.CREATE, id: id(i + 1), kind: NodeKind.RECT, parent: ROOT_ID, key: keys[i], props: [{ p: Prop.NAME, v: `Card ${i}` }] });
  doc.apply(ops, { origin: 'local', client: C });
  const p1 = docQueries.find(doc, { name: 'card' }, 10, undefined, { maxNodes: 20 });
  assert.equal(p1.truncated, true);
  assert.equal(p1.ids.length, 10);
  doc.apply([{ k: OpKind.DELETE, ids: [p1.ids[9]] }], { origin: 'local', client: C });
  const rest: number[] = [];
  let cursor = p1.nextCursor ?? undefined;
  while (cursor) {
    const r = docQueries.find(doc, { name: 'card' }, 10, cursor, { maxNodes: 20 });
    rest.push(...r.ids);
    cursor = r.nextCursor ?? undefined;
  }
  // by-count resume after the anchor vanished: nothing is returned twice
  assert.equal(new Set([...p1.ids, ...rest]).size, p1.ids.length + rest.length);
  assert.ok(rest.length >= 39);
});

function textPage(n: number, text: string) {
  const doc = createDoc('p', { trackChanges: false });
  const keys = nKeysBetween(null, null, n);
  const nodes: BlockNode[] = [];
  for (let i = 0; i < n; i++) nodes.push({ id: id(i + 1), kind: NodeKind.TEXT, parent: ROOT_ID, key: keys[i], props: [{ p: Prop.TEXT, v: text }, { p: Prop.W, v: 200 }, { p: Prop.H, v: 20 }, { p: Prop.Y, v: i * 30 }, { p: Prop.TEXT_SIZING, v: 2 }] });
  for (let i = 0; i < n; i += 500) assert.deepEqual(doc.apply([{ k: OpKind.CREATE_BULK, block: encodeBlock(ROOT_ID, nodes.slice(i, i + 500)) }], { origin: 'local', client: C }).rejected, []);
  return doc;
}

test('SR-08: toSvg stops at maxChars (default 32 Mi) before building the rest; text is capped per node', () => {
  // the review's probe: 2,000 text nodes of 64 KiB apostrophes (6x on escaping) would build ~768 MB of SVG
  const doc = textPage(2000, "'".repeat(65_536));
  const t0 = performance.now();
  assert.throws(() => docQueries.toSvg(doc, {}), (e: unknown) => e instanceof QueryError && e.field === 'region');
  assert.ok(performance.now() - t0 < 5000);
  // one node renders at most MAX_SVG_TEXT_CHARS characters (+ ellipsis)
  const one = docQueries.toSvg(doc, { ids: [id(1)] });
  assert.ok(one.length < MAX_SVG_TEXT_CHARS * 6 + 2000, `${one.length} chars`);
  assert.ok(one.includes('…'));
  assert.throws(() => docQueries.toSvg(doc, { ids: [id(1)], maxChars: 1000 }), QueryError);
  // the build-time budget
  const many = textPage(3000, 'hello world');
  assert.throws(() => docQueries.toSvg(many, { timeMs: 0 }), (e: unknown) => e instanceof QueryError && /too long/.test((e as Error).message));
  assert.ok(docQueries.toSvg(many, { timeMs: 10_000 }).endsWith('</svg>'));
});

test('SR-15: XML-illegal characters in text render as U+FFFD; markup is escaped', () => {
  const doc = textPage(1, 'a\u0001b\u000bc￾d￿<&>"\'\tok\ud800x');
  const svg = docQueries.toSvg(doc, {});
  assert.ok(!/[\x00-\x08\x0B\x0C\x0E-\x1F￾￿]/.test(svg), 'no character outside XML 1.0 Char');
  assert.ok(svg.includes('a�b�c�d�&lt;&amp;&gt;&quot;&apos;\tok'), svg);
  assert.equal(esc('😀 ok'), '😀 ok', 'surrogate pairs are kept');
  assert.equal(esc('\ude00'), '�');
});
