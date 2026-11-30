// nameRegex runs on V8's linear-time engine only (SR-01); the doc workers enable it at startup
import { setFlagsFromString } from 'node:v8';
setFlagsFromString('--enable-experimental-regexp-engine');

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import test from 'node:test';
import { NodeKind, OpKind, Prop, ROOT_ID, TextSizing, makeNodeId, type Op } from '@linorahq/shared';
import {
  FONT_METRICS,
  createDoc,
  createTextMeasurer,
  decodeSnapshot,
  docQueries,
  forEachLine,
  generateShapes,
  generateSite,
  textWidth,
  wrapLines,
} from '../src/index.ts';
import { bytesEqual, rng } from './helpers.ts';

// ---------------------------------------------------------------- text

test('text metrics: advances, auto line height, wrapping rules', () => {
  const m = createTextMeasurer();
  const a = FONT_METRICS.regular['a'.charCodeAt(0) - 32];
  assert.equal(textWidth('a', 2048, 400), a);
  assert.ok(textWidth('W', 16, 700) > textWidth('W', 16, 400));
  assert.equal(textWidth('é', 16, 400), textWidth('?', 16, 400)); // outside the atlas: '?'
  assert.equal(textWidth('😀', 16, 400), textWidth('?', 16, 400)); // one '?' per code point
  const r = m.measure('Hello world', 16, 400, 0, null);
  assert.equal(r.lines, 1);
  assert.equal(r.h, Math.round(16 * 1.4));
  assert.deepEqual(wrapLines('aa bb cc', 16, 400, textWidth('aa bb', 16, 400) + 0.01), ['aa bb', 'cc']);
  assert.deepEqual(wrapLines('one\n\ntwo', 16, 400, null), ['one', '', 'two']);
  assert.deepEqual(wrapLines('verylongword x', 16, 400, 1), ['verylongword', 'x']);
  assert.equal(m.measure('ab ab ab ab', 20, 400, 30, textWidth('ab ab', 20, 400) + 0.001).h, 60);
});

test('generated metrics match the shipped Inter TTFs', () => {
  const tool = resolve(import.meta.dirname, '../../../tools/gen-font-metrics.mjs');
  assert.match(execFileSync(process.execPath, [tool, '--check'], { encoding: 'utf8' }), /up to date/);
});

test('forEachLine on UTF-8 bytes equals the string line breaker', () => {
  const r = rng(5);
  const words = ['a', 'ship', 'faster', 'é', '✓', '', 'W', 'teams', '😀x'];
  const enc = new TextEncoder();
  for (let i = 0; i < 3000; i++) {
    const n = 1 + Math.floor(r() * 12);
    let s = '';
    for (let k = 0; k < n; k++) s += (k ? (r() < 0.1 ? '\n' : ' ') : '') + words[Math.floor(r() * words.length)];
    const size = 8 + Math.floor(r() * 30);
    const weight = r() < 0.5 ? 400 : 700;
    const maxW = r() < 0.2 ? null : r() * 200;
    const b = enc.encode(s);
    const got: string[] = [];
    forEachLine(b, 0, b.length, size, weight, maxW, (ls, le) => got.push(new TextDecoder().decode(b.subarray(ls, le))));
    assert.deepEqual(got, wrapLines(s, size, weight, maxW));
    if (maxW !== null) for (const l of got) assert.ok(!l.includes('\n'));
  }
});

// ---------------------------------------------------------------- generators

test('generators emit valid, deterministic CREATE_BULK blocks', () => {
  const shapes = generateShapes(5000, { client: 9, blockNodes: 1500 });
  assert.equal(shapes.blocks.length, 4);
  const again = generateShapes(5000, { client: 9, blockNodes: 1500 });
  for (let i = 0; i < 4; i++) assert.ok(bytesEqual(shapes.blocks[i], again.blocks[i]));
  const doc = createDoc('p');
  for (const block of shapes.blocks) assert.deepEqual(doc.apply([{ k: OpKind.CREATE_BULK, block }], { origin: 'local', client: 9 }).rejected, []);
  assert.equal(doc.nodeCount, 5001);
  assert.ok(doc.cols.rotation !== null, 'shapes include rotated boxes and lines');

  const site = generateSite(12, { client: 9, firstCounter: shapes.nextCounter, firstKey: shapes.nextKey });
  for (const block of site.blocks) {
    assert.ok(block.length < 4 * 1024 * 1024);
    assert.deepEqual(doc.apply([{ k: OpKind.CREATE_BULK, block }], { origin: 'local', client: 9 }).rejected, []);
  }
  assert.equal(doc.nodeCount, 5001 + site.nodes);
  // pages: label text + frame under the root, layers inside the frame; text boxes from the metrics
  const frames = doc.children(ROOT_ID).filter((id) => doc.kindOf(id) === NodeKind.FRAME);
  assert.equal(frames.length, 12);
  const texts = doc.children(frames[0]).filter((id) => doc.kindOf(id) === NodeKind.TEXT);
  assert.ok(texts.length > 20);
  const t = texts[0];
  const measured = createTextMeasurer().measure(doc.get(t, Prop.TEXT) as string, doc.get(t, Prop.FONT_SIZE) as number, doc.get(t, Prop.FONT_WEIGHT) as number, doc.get(t, Prop.LINE_HEIGHT) as number, doc.get(t, Prop.TEXT_SIZING) === TextSizing.AUTO_WIDTH ? null : (doc.get(t, Prop.W) as number));
  assert.equal(doc.get(t, Prop.H), Math.fround(measured.h));
  // snapshot round trip of the generated content
  assert.ok(bytesEqual(decodeSnapshot('p', doc.encodeSnapshot()).encodeSnapshot(), doc.encodeSnapshot()));
  // website alone needs no rotation column (ADR 0024 website budget)
  const d2 = createDoc('p');
  for (const block of generateSite(30, { client: 2 }).blocks) d2.apply([{ k: OpKind.CREATE_BULK, block }], { origin: 'local', client: 2 });
  assert.equal(d2.cols.rotation, null);
});

// ---------------------------------------------------------------- queries

function queryDoc() {
  const doc = createDoc('p');
  const C = 4;
  const id = (n: number) => makeNodeId(C, n);
  const ops: Op[] = [
    { k: OpKind.CREATE, id: id(1), kind: NodeKind.FRAME, parent: ROOT_ID, key: 'a0', props: [{ p: Prop.NAME, v: 'Home' }, { p: Prop.X, v: 100 }, { p: Prop.W, v: 400 }, { p: Prop.H, v: 300 }] },
    { k: OpKind.CREATE, id: id(2), kind: NodeKind.RECT, parent: id(1), key: 'a0', props: [{ p: Prop.NAME, v: 'Hero card' }, { p: Prop.X, v: 10 }, { p: Prop.Y, v: 10 }, { p: Prop.W, v: 50 }, { p: Prop.H, v: 50 }, { p: Prop.FILL, v: 0xff0000ff }] },
    { k: OpKind.CREATE, id: id(3), kind: NodeKind.TEXT, parent: id(1), key: 'a1', props: [{ p: Prop.TEXT, v: 'Ship Faster with Lumen' }, { p: Prop.Y, v: 100 }, { p: Prop.W, v: 200 }, { p: Prop.H, v: 22 }] },
    { k: OpKind.CREATE, id: id(4), kind: NodeKind.FRAME, parent: ROOT_ID, key: 'a1', props: [{ p: Prop.NAME, v: 'Pricing' }, { p: Prop.X, v: 600 }, { p: Prop.W, v: 400 }, { p: Prop.H, v: 300 }] },
    { k: OpKind.CREATE, id: id(5), kind: NodeKind.ELLIPSE, parent: id(4), key: 'a0', props: [{ p: Prop.W, v: 20 }, { p: Prop.H, v: 20 }] },
    { k: OpKind.CREATE, id: id(6), kind: NodeKind.RECT, parent: ROOT_ID, key: 'a2', props: [{ p: Prop.NAME, v: 'hidden one' }, { p: Prop.VISIBLE, v: false }] },
  ];
  for (let i = 0; i < 30; i++) ops.push({ k: OpKind.CREATE, id: id(100 + i), kind: NodeKind.RECT, parent: id(4), key: `a${String.fromCharCode(49 + (i % 9))}${'V'.repeat(1 + Math.floor(i / 9))}`, props: [{ p: Prop.NAME, v: `Card ${i}` }, { p: Prop.X, v: i * 10 }] });
  assert.deepEqual(doc.apply(ops, { origin: 'local', client: C }).rejected, []);
  return { doc, id };
}

test('find: name, regex, kinds, text, region, within, visibility, paging', () => {
  const { doc, id } = queryDoc();
  assert.deepEqual(docQueries.find(doc, { name: 'hero' }, 10).ids, [id(2)]);
  assert.deepEqual(docQueries.find(doc, { nameRegex: '^Card 1\\d$' }, 50).total, 10);
  assert.equal(docQueries.find(doc, { kinds: [NodeKind.FRAME] }, 10).total, 2);
  assert.deepEqual(docQueries.find(doc, { text: 'FASTER' }, 10).ids, [id(3)]);
  assert.deepEqual(docQueries.find(doc, { text: 'é' }, 10).ids, []);
  // region in page space: the rect sits at (110, 10)
  assert.deepEqual(docQueries.find(doc, { region: { x: 105, y: 0, w: 20, h: 20, mode: 'intersects' }, kinds: [NodeKind.RECT] }, 10).ids, [id(2)]);
  // the hidden zero-size rect at the origin is contained too (visibleOnly is off)
  assert.deepEqual(docQueries.find(doc, { region: { x: 0, y: 0, w: 200, h: 200, mode: 'contains' }, kinds: [NodeKind.RECT] }, 10).ids, [id(2), id(6)]);
  assert.equal(docQueries.find(doc, { within: id(4), maxDepth: 1 }, 100).total, 31);
  assert.equal(docQueries.find(doc, { name: 'hidden', visibleOnly: true }, 10).total, 0);
  assert.equal(docQueries.find(doc, { name: 'hidden' }, 10).total, 1);
  // paging with cursors; stable across edits between pages
  const p1 = docQueries.find(doc, { name: 'card' }, 12);
  assert.equal(p1.total, 31);
  assert.equal(p1.ids.length, 12);
  doc.apply([{ k: OpKind.SET, id: id(100), props: [{ p: Prop.X, v: 5 }] }], { origin: 'local', client: 4 });
  const p2 = docQueries.find(doc, { name: 'card' }, 12, p1.nextCursor!);
  const p3 = docQueries.find(doc, { name: 'card' }, 12, p2.nextCursor!);
  const all = [...p1.ids, ...p2.ids, ...p3.ids];
  assert.equal(new Set(all).size, 31);
  assert.equal(p3.nextCursor, null);
  assert.throws(() => docQueries.find(doc, { name: 'other' }, 12, p1.nextCursor!));
});

test('outline: breadth-first budget, hidden counts, cursor; summary', () => {
  const { doc, id } = queryDoc();
  const o = docQueries.outline(doc, { depth: 2, maxNodes: 8 });
  // root + 3 root children + 4 grandchildren (breadth first), returned in pre-order
  assert.equal(o.entries.length, 8);
  assert.equal(o.entries[0].kind, NodeKind.PAGE);
  assert.deepEqual(o.entries.filter((e) => e.depth === 1).map((e) => e.id), [id(1), id(4), id(6)]);
  const pricing = o.entries.find((e) => e.id === id(4))!;
  assert.equal(pricing.childCount, 31);
  assert.ok(pricing.hidden && (pricing.hidden.rect ?? 0) + (pricing.hidden.ellipse ?? 0) >= 29);
  assert.deepEqual(o.entries.find((e) => e.id === id(1))!.bounds, { x: 100, y: 0, w: 400, h: 300 });
  assert.ok(o.nextCursor);
  const o2 = docQueries.outline(doc, { depth: 2, maxNodes: 100, cursor: o.nextCursor! });
  // root + 3 children + 33 grandchildren = 37 entries within depth 2; 8 came on the first page
  assert.equal(o2.entries.length, 37 - 8);
  assert.equal(o2.nextCursor, null);
  const s = docQueries.summary(doc, 10);
  assert.equal(s.nodeCount, 37);
  assert.equal(s.countsByKind.rect, 32);
  assert.deepEqual(s.topLevel.map((e) => e.id), [id(1), id(4), id(6)]);
  assert.equal(s.topLevelTotal, 3);
});

test('toSvg: shapes, text, culling by region and size', () => {
  const { doc, id } = queryDoc();
  const svg = docQueries.toSvg(doc, { ids: [id(1)], scale: 2, background: 0xffffffff });
  assert.ok(svg.startsWith('<svg') && svg.endsWith('</svg>'));
  assert.ok(svg.includes('width="800"') && svg.includes('viewBox="100 0 400 300"'));
  assert.ok(svg.includes('fill="#FF0000"'));
  assert.ok(svg.includes('font-family="Inter"') && svg.includes('Ship Faster with Lumen'));
  const region = docQueries.toSvg(doc, { region: { x: 600, y: 0, w: 50, h: 50 } });
  assert.ok(!svg.includes('<ellipse'));
  assert.ok(region.includes('<ellipse'));
  assert.ok(!region.includes('Ship Faster'));
  const tiny = docQueries.toSvg(doc, { region: { x: 0, y: 0, w: 2000, h: 400 }, scale: 0.001 });
  assert.ok(!tiny.includes('<rect transform'), 'sub-pixel boxes are culled');
  assert.ok(!docQueries.toSvg(doc, {}).includes('hidden one'));
});
