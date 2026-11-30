// Run-length id map (ADR 0104): random inserts, removes, handle reuse and re-inserts against a Map
// reference, plus the memory property: bulk content costs ~0 B per node.

import assert from 'node:assert/strict';
import test from 'node:test';
import { makeNodeId } from '@linorahq/shared';
import { IdMap } from '../src/idmap.ts';
import { rng } from './helpers.ts';

test('IdMap equals a Map reference under bulk inserts, removes, handle reuse and re-inserts', () => {
  for (let seed = 1; seed <= 20; seed++) {
    const r = rng(seed);
    const cap = 20_000;
    const m = new IdMap(cap);
    const ref = new Map<number, number>(); // id -> handle (live)
    const byHandle = new Map<number, number>(); // handle -> id (live)
    const free: number[] = [];
    const dead: number[] = [];
    let hwm = 0;
    const counters = [0, 0, 0, 0];
    const alloc = () => (free.length && r() < 0.7 ? free.splice(Math.floor(r() * free.length), 1)[0] : hwm++);
    const put = (id: number, h: number) => {
      m.insert(id, h);
      ref.set(id, h);
      byHandle.set(h, id);
    };
    for (let step = 0; step < 4000 && hwm < cap - 1100; step++) {
      const roll = r();
      if (roll < 0.15) {
        // a bulk create: contiguous ids at contiguous fresh handles
        const c = Math.floor(r() * 4);
        const n = 1 + Math.floor(r() * 900);
        for (let i = 0; i < n; i++) put(makeNodeId(c + 1, ++counters[c]), hwm++);
      } else if (roll < 0.5) {
        // one create, reusing a freed handle sometimes; counters skip ahead sometimes
        const c = Math.floor(r() * 4);
        counters[c] += r() < 0.2 ? 1 + Math.floor(r() * 50) : 1;
        put(makeNodeId(c + 1, counters[c]), alloc());
      } else if (roll < 0.8 && ref.size) {
        // delete
        const ids = [...ref.keys()];
        const id = ids[Math.floor(r() * ids.length)];
        const h = ref.get(id)!;
        m.remove(id);
        ref.delete(id);
        byHandle.delete(h);
        free.push(h);
        dead.push(id);
      } else if (dead.length) {
        // restore a deleted id: into its old handle when still free, else anywhere
        const id = dead.splice(Math.floor(r() * dead.length), 1)[0];
        put(id, alloc());
      }
      if (step % 200 === 0 || step === 3999) {
        for (const [id, h] of ref) assert.equal(m.handleOf(id), h, `seed ${seed} step ${step}: id ${id}`);
        for (const [h, id] of byHandle) assert.equal(m.idOf(h), id, `seed ${seed} step ${step}: handle ${h}`);
        for (const id of dead) {
          const h = m.handleOf(id);
          // a deleted id never resolves to a live handle (the doc treats a free handle as absent)
          assert.ok(h < 0 || !byHandle.has(h), `seed ${seed}: dead id ${id} resolves to live handle ${h}`);
        }
      }
    }
  }
});

test('IdMap: bulk content is ~0 B per node; decode-style insertUnique catches duplicates', () => {
  const n = 1_000_000;
  const m = new IdMap(n);
  for (let h = 0; h < n; h++) assert.ok(m.insertUnique(h === 0 ? 0 : makeNodeId(7, h), h));
  assert.ok(m.bytes / n < 0.1, `${(m.bytes / n).toFixed(3)} B/node`);
  assert.equal(m.handleOf(makeNodeId(7, 123_456)), 123_456);
  assert.equal(m.idOf(999_999), makeNodeId(7, 999_999));
  const d = new IdMap(10);
  assert.ok(d.insertUnique(makeNodeId(1, 5), 0));
  assert.ok(d.insertUnique(makeNodeId(1, 6), 1));
  assert.equal(d.insertUnique(makeNodeId(1, 5), 2), false, 'a repeated id is reported');
  assert.ok(d.insertUnique(makeNodeId(2, 5), 3), 'same counter, other client');
});
