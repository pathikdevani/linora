// Unit tests for the bench's pure parts: gate decisions (gate.ts) and heap snapshot attribution (heap.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GATE_RULES, decideScene, interleaveOrder, median } from './gate.ts';
import { summarizeHeap } from './heap.ts';

test('interleaveOrder alternates ABBA with equal counts', () => {
  assert.deepEqual(interleaveOrder(2), ['before', 'after', 'after', 'before']);
  const o = interleaveOrder(5);
  assert.equal(o.length, 10);
  assert.equal(o.filter((t) => t === 'before').length, 5);
  assert.deepEqual(o.slice(0, 6), ['before', 'after', 'after', 'before', 'before', 'after']);
});

test('median', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.ok(Number.isNaN(median([])));
});

const sample = (tree, index, fps, worstGpuMs) => ({ tree, index, fps, worstGpuMs });

test('decideScene: fps within 5% passes, beyond fails (medians, not means)', () => {
  const s = [];
  for (let i = 0; i < 5; i++) {
    s.push(sample('before', i * 2, { view: 100, transform: 200 }, 6));
    s.push(sample('after', i * 2 + 1, { view: i === 0 ? 10 : 96, transform: 189 }, 6));
  }
  const rows = decideScene('shapes', s);
  const view = rows.find((r) => r.check === 'shapes/view fps');
  const xf = rows.find((r) => r.check === 'shapes/transform fps');
  assert.equal(view.verdict, 'ok'); // one outlier run does not move the median
  assert.equal(view.after, 96);
  assert.equal(xf.verdict, 'fail'); // -5.5%
  assert.equal(GATE_RULES.fpsTolerance, 0.05);
});

test('decideScene: GPU warn above +10%, fail above +20%, n/a without timer data', () => {
  const mk = (b, a) => decideScene('w', [sample('before', 0, {}, b), sample('after', 1, {}, a)]).find((r) => r.check.includes('GPU'));
  assert.equal(mk(6, 6.5).verdict, 'ok');
  assert.equal(mk(6, 6.7).verdict, 'warn');
  assert.equal(mk(6, 7.3).verdict, 'fail');
  assert.equal(mk(-1, 7).verdict, 'n/a');
});

test('summarizeHeap attributes backing stores to owners and counts objects', () => {
  // nodes: [type, name, id, self_size, edge_count]; edges: [type, name_or_index, to_node(offset)]
  const strings = ['', 'Scene', 'Float32Array', 'Uint8Array', 'ArrayBuffer', 'system / JSArrayBufferData', 'f32', 'u8', 'buffer', 'backing_store', 'hello', 'cMinX', 'Float64Array'];
  const T = { hidden: 0, object: 3, string: 2, native: 8 };
  const E = { property: 2, internal: 3 };
  const NF = 5;
  // 0 Scene, 1 Float32Array, 2 Uint8Array, 3 ArrayBuffer, 4 store(4000), 5 string, 6 Float64Array, 7 ArrayBuffer, 8 store(80)
  const nodes = [
    T.object, 1, 1, 60, 3,
    T.object, 2, 2, 60, 1,
    T.object, 3, 3, 60, 1,
    T.object, 4, 4, 52, 1,
    T.native, 5, 5, 4000, 0,
    T.string, 10, 6, 24, 0,
    T.object, 12, 7, 60, 1,
    T.object, 4, 8, 52, 1,
    T.native, 5, 9, 80, 0,
  ];
  const edges = [
    E.property, 6, 1 * NF, E.property, 7, 2 * NF, E.property, 11, 6 * NF, // Scene.f32, Scene.u8, Scene.cMinX
    E.internal, 8, 3 * NF, // Float32Array.buffer
    E.internal, 8, 3 * NF, // Uint8Array.buffer (same buffer)
    E.internal, 9, 4 * NF, // ArrayBuffer.backing_store
    E.internal, 8, 7 * NF, // Float64Array.buffer
    E.internal, 9, 8 * NF,
  ];
  const snap = {
    snapshot: {
      meta: {
        node_fields: ['type', 'name', 'id', 'self_size', 'edge_count'],
        node_types: [['hidden', 'array', 'string', 'object', 'code', 'closure', 'regexp', 'number', 'native']],
        edge_fields: ['type', 'name_or_index', 'to_node'],
        edge_types: [['context', 'element', 'property', 'internal', 'hidden', 'shortcut', 'weak']],
      },
    },
    nodes,
    edges,
    strings,
  };
  const h = summarizeHeap(snap);
  assert.equal(h.arrayBuffers, 2);
  assert.equal(h.arrayBufferBytes, 4080);
  assert.deepEqual(h.byOwner[0], { owner: 'Scene.f32|Scene.u8', bytes: 4000, buffers: 1 });
  assert.deepEqual(h.byOwner[1], { owner: 'Scene.cMinX', bytes: 80, buffers: 1 });
  assert.equal(h.strings, 1);
  assert.equal(h.stringBytes, 24);
  assert.equal(h.objects, 6);
  assert.equal(h.jsObjects, 7);
  assert.equal(h.heapBytes, h.totalBytes - 4080);
});
