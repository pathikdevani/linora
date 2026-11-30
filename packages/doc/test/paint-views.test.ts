// NodeColumns paint views (fillTable, strokeColor, strokeWidth, radiusTable) must always be the
// intern tables' current arrays (ADR 0106). The engine, the selection summary and colour edits read
// paint through them; the tables reallocate when they grow past their capacity (16 entries at first).
// Regression: a snapshot decode allocated the node columns (and took the views) before interning
// the paint, so every page with more than 15 distinct fills or stroke styles rendered those nodes
// transparent or with another node's stroke after a reload, while server renders were right.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NodeKind, OpKind, Prop, ROOT_ID, makeNodeId, type Op, type PropValue } from '@linorahq/shared';
import { createDoc, decodeSnapshot, keyBetween, type Doc } from '../src/index.ts';
import { generateShapes } from '../src/gen/index.ts';

const P = (p: number, v: number): PropValue => ({ p, v });

/** Every live node's paint through doc.cols equals the doc's own values (getAt). */
function assertViewsCurrent(doc: Doc, label: string) {
  const c = doc.cols;
  const f32 = (v: number) => Math.fround(v);
  let checked = 0;
  for (let h = 1; h < c.capacity; h++) {
    if ((c.kindFlags[h] & 31) === 31) continue;
    const id = doc.idOf(h);
    const fill = c.fillTable[c.fillIdx[h]];
    assert.equal(fill, doc.getAt(h, Prop.FILL), `${label}: fill of ${id} (index ${c.fillIdx[h]})`);
    const si = c.strokeIdx ? c.strokeIdx[h] : 0;
    assert.equal(si ? c.strokeColor[si] : 0, doc.getAt(h, Prop.STROKE), `${label}: stroke of ${id} (index ${si})`);
    assert.equal(si ? c.strokeWidth[si] : 0, f32(doc.getAt(h, Prop.STROKE_WIDTH) as number), `${label}: stroke width of ${id}`);
    const ri = c.radiusIdx ? c.radiusIdx[h] : 0;
    assert.equal(ri ? c.radiusTable[ri] : 0, f32(doc.getAt(h, Prop.CORNER_RADIUS) as number), `${label}: radius of ${id}`);
    checked++;
  }
  assert.ok(checked > 0, `${label}: no nodes checked`);
}

/** n rects with distinct fills, stroke styles and radii (more than the tables' first capacity). */
function paintedDoc(n: number): Doc {
  const doc = createDoc('paint');
  const ops: Op[] = [];
  let key: string | null = null;
  for (let i = 1; i <= n; i++) {
    key = keyBetween(key, null);
    ops.push({
      k: OpKind.CREATE,
      id: makeNodeId(7, i),
      kind: NodeKind.RECT,
      parent: ROOT_ID,
      key,
      props: [P(Prop.X, i * 10), P(Prop.W, 8), P(Prop.H, 8), P(Prop.FILL, (0xff000000 | (i * 0x010203)) >>> 0), P(Prop.STROKE, (0xff000000 | (i * 0x030201)) >>> 0), P(Prop.STROKE_WIDTH, 1 + (i % 7)), P(Prop.CORNER_RADIUS, i)],
    });
  }
  const res = doc.apply(ops, { origin: 'local', client: 7 });
  assert.equal(res.rejected.length, 0, JSON.stringify(res.rejected[0]));
  return doc;
}

test('snapshot decode: paint views match the doc with more than 16 distinct fills, strokes and radii', () => {
  const src = paintedDoc(60);
  assertViewsCurrent(src, 'source');
  const doc = decodeSnapshot('paint', src.encodeSnapshot());
  assertViewsCurrent(doc, 'decoded');
});

test('snapshot decode: generated shapes after a many-colour screen keep their colours (the reported page)', () => {
  // an agent's screen first (many alpha fills and stroke styles), then the dev panel's random shapes
  const src = paintedDoc(30);
  const g = generateShapes(5000, { client: 9, firstKey: 0, ox: 1000 });
  const res = src.apply(
    g.blocks.map((block) => ({ k: OpKind.CREATE_BULK, block })),
    { origin: 'local', client: 9 },
  );
  assert.equal(res.rejected.length, 0, JSON.stringify(res.rejected[0]));
  assertViewsCurrent(src, 'session');
  assertViewsCurrent(decodeSnapshot('paint', src.encodeSnapshot()), 'reloaded');
});

test('in session: a SET that grows a paint table without creating nodes updates the views', () => {
  const doc = paintedDoc(2);
  const id = makeNodeId(7, 1);
  for (let i = 0; i < 40; i++) {
    // fresh values each time: fills / stroke styles / radii are interned, the old ones released
    const res = doc.apply([{ k: OpKind.SET, id: makeNodeId(7, 1 + (i % 2)), props: [P(Prop.FILL, (0xff100000 + i) >>> 0), P(Prop.STROKE_WIDTH, 20 + i), P(Prop.CORNER_RADIUS, 50 + i)] }], { origin: 'local', client: 7 });
    assert.equal(res.rejected.length, 0);
  }
  // keep 40 distinct values alive at once on 40 new nodes created in one batch, then recolour them
  const ops: Op[] = [];
  let key: string | null = doc.keyOf(id);
  for (let i = 0; i < 40; i++) {
    key = keyBetween(key, null);
    ops.push({ k: OpKind.CREATE, id: makeNodeId(7, 100 + i), kind: NodeKind.RECT, parent: ROOT_ID, key, props: [P(Prop.W, 1), P(Prop.H, 1)] });
  }
  doc.apply(ops, { origin: 'local', client: 7 });
  const sets: Op[] = [];
  for (let i = 0; i < 40; i++) sets.push({ k: OpKind.SET, id: makeNodeId(7, 100 + i), props: [P(Prop.FILL, (0xff200000 + i) >>> 0), P(Prop.STROKE, (0xff300000 + i) >>> 0), P(Prop.STROKE_WIDTH, 2), P(Prop.CORNER_RADIUS, 3 + i)] });
  doc.apply(sets, { origin: 'local', client: 7 });
  assertViewsCurrent(doc, 'after SETs');
});

test('in session: one CREATE_BULK block that interns a 16th fill keeps the views current', () => {
  const doc = createDoc('bulk');
  const g = generateShapes(10_000, { client: 3, firstKey: 0 });
  assert.equal(g.blocks.length, 1);
  const res = doc.apply([{ k: OpKind.CREATE_BULK, block: g.blocks[0] }], { origin: 'local', client: 3 });
  assert.equal(res.rejected.length, 0);
  assertViewsCurrent(doc, 'bulk');
});
