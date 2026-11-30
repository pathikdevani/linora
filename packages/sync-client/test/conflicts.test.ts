// The worked conflict cases of sync.md, end to end over the simulated realtime tier (real ScanBatch +
// StructIndex), each in both orders. After quiescence both replicas must equal the journal replay byte for
// byte, and every ACK verdict must match the client's prediction (no mismatch, no unexpected rejection).

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { OpKind, Prop, ROOT_ID, type Op } from '@linorahq/shared';
import type { ReplicaSession } from '../src/session.ts';
import { converged, frame, makeClient, makeEnv, openLive, quiet, rect, type Env } from './support/net.ts';

async function pair(): Promise<{ env: Env; a: ReplicaSession; b: ReplicaSession }> {
  const env = makeEnv(() => 5);
  const a = await openLive(env, makeClient(env, { seed: 1 }));
  const b = await openLive(env, makeClient(env, { seed: 2 }));
  return { env, a, b };
}

async function settle(env: Env, sessions: ReplicaSession[]): Promise<void> {
  assert.ok(await env.clock.settle(() => quiet(sessions), 120_000, 5), 'sessions did not quiesce');
  await env.clock.advance(50);
  assert.ok(converged(env, sessions), 'replicas differ from the journal replay');
  for (const s of sessions) {
    assert.equal(s.stats.mismatches, 0, 'server accepted an op the client predicted to fail');
    assert.equal(s.stats.unexpectedRejections, 0, 'server rejected an op the client predicted to pass');
  }
}

/** Runs `first` on one replica and `second` on the other `gapMs` later, then checks convergence. */
async function race(setup: (a: ReplicaSession, b: ReplicaSession) => Op[][], first: (s: ReplicaSession, ids: Op[][]) => void, second: (s: ReplicaSession, ids: Op[][]) => void, gapMs = 0) {
  for (const order of ['a-first', 'b-first'] as const) {
    const { env, a, b } = await pair();
    const made = setup(a, b);
    await settle(env, [a, b]);
    const [x, y] = order === 'a-first' ? [a, b] : [b, a];
    first(x, made);
    if (gapMs) await env.clock.advance(gapMs);
    second(y, made);
    await settle(env, [a, b]);
  }
}

const idOf = (op: Op) => (op.k === OpKind.CREATE ? op.id : -1);

describe('conflict cases (sync.md)', () => {
  test('edit vs delete', async () => {
    await race(
      (a) => {
        const n = rect(a.newId(), ROOT_ID, [{ p: Prop.X, v: 1 }]);
        a.commit([n]);
        return [[n]];
      },
      (s, [[n]]) => s.commit([{ k: OpKind.SET, id: idOf(n), props: [{ p: Prop.X, v: 50 }, { p: Prop.FILL, v: 0xff0000ff }] }]),
      (s, [[n]]) => s.commit([{ k: OpKind.DELETE, ids: [idOf(n)] }]),
    );
  });

  test('move into a node deleted concurrently', async () => {
    await race(
      (a) => {
        const f = frame(a.newId());
        const x = rect(a.newId());
        a.commit([f, x]);
        return [[f, x]];
      },
      (s, [[f, x]]) => s.commit([{ k: OpKind.SET, id: idOf(x), props: [{ p: Prop.PARENT_INDEX, v: { parent: idOf(f), key: 'a0' } }, { p: Prop.X, v: 7 }] }]),
      (s, [[f]]) => s.commit([{ k: OpKind.DELETE, ids: [idOf(f)] }]),
    );
  });

  test('mutual reparent cycle', async () => {
    await race(
      (a) => {
        const f1 = frame(a.newId(), ROOT_ID, 'a0');
        const f2 = frame(a.newId(), ROOT_ID, 'a1');
        a.commit([f1, f2]);
        return [[f1, f2]];
      },
      (s, [[f1, f2]]) => s.commit([{ k: OpKind.SET, id: idOf(f1), props: [{ p: Prop.PARENT_INDEX, v: { parent: idOf(f2), key: 'a0' } }] }]),
      (s, [[f1, f2]]) => s.commit([{ k: OpKind.SET, id: idOf(f2), props: [{ p: Prop.PARENT_INDEX, v: { parent: idOf(f1), key: 'a0' } }] }]),
    );
  });

  test('delete with a concurrent child insert', async () => {
    await race(
      (a) => {
        const f = frame(a.newId());
        a.commit([f]);
        return [[f]];
      },
      (s, [[f]]) => s.commit([{ k: OpKind.DELETE, ids: [idOf(f)] }]),
      (s, [[f]]) => s.commit([rect(s.newId(), idOf(f), [{ p: Prop.W, v: 10 }])]),
    );
  });

  test('undo of a delete before its ACK, against a concurrent edit', async () => {
    await race(
      (a) => {
        const f = frame(a.newId());
        const c = rect(a.newId(), idOf(f), [{ p: Prop.X, v: 1 }]);
        a.commit([f, c]);
        return [[f, c]];
      },
      (s, [[f]]) => {
        s.commit([{ k: OpKind.DELETE, ids: [idOf(f)] }], { label: 'Delete' });
        s.undo();
      },
      (s, [[, c]]) => s.commit([{ k: OpKind.SET, id: idOf(c), props: [{ p: Prop.X, v: 42 }] }]),
    );
  });

  test('offline edits after the target was deleted', async () => {
    const { env, a, b } = await pair();
    const n = rect(a.newId(), ROOT_ID, [{ p: Prop.X, v: 1 }]);
    const m = rect(a.newId(), ROOT_ID, [{ p: Prop.X, v: 2 }]);
    a.commit([n, m]);
    await settle(env, [a, b]);
    // A goes offline and keeps editing; B deletes n meanwhile
    for (const c of [...env.server.conns]) if ((c as { clientId: number }).clientId === a.clientId) env.server.drop(c);
    await env.clock.advance(20);
    assert.equal(a.state, 'offline');
    a.commit([{ k: OpKind.SET, id: idOf(n), props: [{ p: Prop.X, v: 99 }] }]);
    a.commit([{ k: OpKind.SET, id: idOf(m), props: [{ p: Prop.X, v: 77 }] }]);
    a.commit([rect(a.newId(), ROOT_ID, [{ p: Prop.Y, v: 5 }])]);
    b.commit([{ k: OpKind.DELETE, ids: [idOf(n)] }]);
    await settle(env, [a, b]);
    assert.equal(a.doc.has(idOf(n)), false);
    assert.equal(a.doc.get(idOf(m), Prop.X), 77);
  });

  test('concurrent writes to one property: the later sequenced write wins everywhere', async () => {
    await race(
      (a) => {
        const n = rect(a.newId());
        a.commit([n]);
        return [[n]];
      },
      (s, [[n]]) => s.commit([{ k: OpKind.SET, id: idOf(n), props: [{ p: Prop.FILL, v: 0xff0000ff }] }]),
      (s, [[n]]) => s.commit([{ k: OpKind.SET, id: idOf(n), props: [{ p: Prop.FILL, v: 0xff00ff00 }] }]),
    );
  });

  test('remote delete then restore makes a pending edit valid again', async () => {
    const { env, a, b } = await pair();
    const n = rect(a.newId(), ROOT_ID, [{ p: Prop.X, v: 1 }]);
    a.commit([n]);
    await settle(env, [a, b]);
    // B deletes and immediately undoes (RESTORE); A edits n while both are in flight
    b.commit([{ k: OpKind.DELETE, ids: [idOf(n)] }], { label: 'Delete' });
    b.undo();
    await env.clock.advance(3);
    a.commit([{ k: OpKind.SET, id: idOf(n), props: [{ p: Prop.X, v: 5 }] }]);
    await settle(env, [a, b]);
    assert.ok(a.doc.has(idOf(n)));
  });
});
