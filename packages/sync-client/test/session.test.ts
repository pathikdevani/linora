// DocSession contract tests (sync.md acceptance: "createLocalSession passes the same DocSession contract
// tests"): the same suite runs on the offline session, a LocalHub session and a networked session.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { NodeKind, OpKind, Prop, Reject, ROOT_ID, clientOf, type DocSession } from '@linorahq/shared';
import { createDoc } from '@linorahq/doc';
import { LocalHub, createLocalSession } from '../src/local.ts';
import type { ReplicaSession } from '../src/session.ts';
import { SimClock } from './support/clock.ts';
import { docs } from './support/server.ts';
import { makeClient, makeEnv, openLive, rect } from './support/net.ts';

interface Harness {
  clock: SimClock;
  session: ReplicaSession;
}

const impls: Record<string, (role?: 'owner' | 'editor' | 'viewer') => Promise<Harness>> = {
  local: async (role) => {
    const clock = new SimClock();
    const session = createLocalSession(createDoc('p', { trackChanges: false }), { timers: clock, clientId: 7, role });
    await clock.settle(() => session.state === 'live', 1000, 1);
    return { clock, session };
  },
  hub: async (role) => {
    const clock = new SimClock();
    const hub = new LocalHub({ docs, pageId: 'p', timers: clock });
    const session = hub.join({ role });
    await clock.settle(() => session.state === 'live', 1000, 1);
    return { clock, session };
  },
  network: async (role) => {
    const env = makeEnv();
    if (role) (env.server as unknown as { role: string }).role = role;
    const session = await openLive(env, makeClient(env));
    return { clock: env.clock, session };
  },
};

async function acked(h: Harness, s: DocSession = h.session): Promise<void> {
  const done = s.flush();
  let ok = false;
  void done.then(() => (ok = true));
  assert.ok(await h.clock.settle(() => ok, 10_000, 1), 'flush did not resolve');
}

for (const [name, make] of Object.entries(impls)) {
  describe(`DocSession contract: ${name}`, () => {
    test('commit applies at once and resolves on the ACK', async () => {
      const h = await make();
      const s = h.session;
      assert.equal(s.state, 'live');
      const id = s.newId();
      assert.equal(clientOf(id), s.clientId);
      const res = s.commit([rect(id, ROOT_ID, [{ p: Prop.X, v: 10 }, { p: Prop.W, v: 50 }])], { label: 'Rect' });
      assert.deepEqual(res.rejected, []);
      assert.equal(s.doc.get(id, Prop.X), 10, 'applied locally before any ACK');
      let ack: { seq: number; rejected: unknown[] } | null = null;
      void res.acked.then((a) => (ack = a));
      await h.clock.settle(() => ack !== null, 5000, 1);
      assert.ok(ack!.seq > 0);
      assert.deepEqual(ack!.rejected, []);
      assert.equal(s.pendingCount, 0);
    });

    test('ops the local rules refuse are reported and never sent', async () => {
      const h = await make();
      const s = h.session;
      const missing = s.newId();
      const id = s.newId();
      const res = s.commit([{ k: OpKind.SET, id: missing, props: [{ p: Prop.X, v: 1 }] }, rect(id)]);
      assert.deepEqual(res.rejected, [{ index: 0, reason: Reject.NODE_MISSING }]);
      const ack = await new Promise<{ seq: number; rejected: unknown[] }>((resolve) => {
        void res.acked.then(resolve);
        void h.clock.settle(() => false, 2000, 5);
      });
      assert.deepEqual(ack.rejected, [{ index: 0, reason: Reject.NODE_MISSING }]);
      assert.ok(s.doc.has(id));
    });

    test('undo and redo only replay this client\'s transactions', async () => {
      const h = await make();
      const s = h.session;
      const id = s.newId();
      s.commit([rect(id, ROOT_ID, [{ p: Prop.FILL, v: 0xff0000ff }])], { label: 'Rect' });
      s.commit([{ k: OpKind.SET, id, props: [{ p: Prop.X, v: 99 }] }], { label: 'Move' });
      assert.ok(s.canUndo);
      assert.equal(s.undo()?.label, 'Move');
      assert.equal(s.doc.get(id, Prop.X), 0);
      assert.equal(s.undo()?.label, 'Rect');
      assert.equal(s.doc.has(id), false);
      assert.ok(s.canRedo);
      const r = s.redo();
      assert.equal(r?.label, 'Rect');
      assert.deepEqual(r?.ids, [id]);
      assert.equal(s.doc.get(id, Prop.FILL), 0xff0000ff);
      s.redo();
      assert.equal(s.doc.get(id, Prop.X), 99);
      assert.equal(s.canRedo, false);
      await acked(h);
      // a new transaction clears redo
      s.undo();
      s.commit([{ k: OpKind.SET, id, props: [{ p: Prop.Y, v: 5 }] }]);
      assert.equal(s.canRedo, false);
      await acked(h);
    });

    test('undo restores a deleted subtree with its original ids', async () => {
      const h = await make();
      const s = h.session;
      const f = s.newId();
      const c = s.newId();
      s.commit([{ k: OpKind.CREATE, id: f, kind: NodeKind.FRAME, parent: ROOT_ID, key: 'a0', props: [] }, rect(c, f, [{ p: Prop.X, v: 3 }])]);
      s.commit([{ k: OpKind.DELETE, ids: [f] }], { label: 'Delete' });
      assert.equal(s.doc.has(c), false);
      s.undo();
      assert.equal(s.doc.has(f), true);
      assert.equal(s.doc.parentOf(c), f);
      assert.equal(s.doc.get(c, Prop.X), 3);
      await acked(h);
    });

    test('a gesture is one undo step and coalesces its updates', async () => {
      const h = await make();
      const s = h.session;
      const id = s.newId();
      s.commit([rect(id, ROOT_ID, [{ p: Prop.X, v: 1 }])]);
      await acked(h);
      const sentBefore = s.stats.batchesSent;
      const g = s.beginGesture();
      for (let i = 0; i < 30; i++) g.update([{ k: OpKind.SET, id, props: [{ p: Prop.X, v: i * 2 }, { p: Prop.W, v: i }] }]);
      assert.equal(s.doc.get(id, Prop.X), 58);
      g.end('Resize');
      await acked(h);
      assert.ok(s.stats.batchesSent - sentBefore <= 2, `coalesced into ${s.stats.batchesSent - sentBefore} batches`);
      assert.equal(s.undo()?.label, 'Resize');
      assert.equal(s.doc.get(id, Prop.X), 1);
      assert.equal(s.doc.get(id, Prop.W), 0);
      await acked(h);
    });

    test('gesture cancel reverts to the pre-gesture state', async () => {
      const h = await make();
      const s = h.session;
      const id = s.newId();
      s.commit([rect(id, ROOT_ID, [{ p: Prop.FILL, v: 0xff0000ff }])]);
      const g = s.beginGesture();
      g.update([{ k: OpKind.SET, id, props: [{ p: Prop.FILL, v: 0xff00ff00 }] }]);
      g.update([{ k: OpKind.SET, id, props: [{ p: Prop.FILL, v: 0xffff0000 }] }]);
      g.cancel();
      assert.equal(s.doc.get(id, Prop.FILL), 0xff0000ff);
      await acked(h);
      assert.equal(s.doc.get(id, Prop.FILL), 0xff0000ff);
    });

    test('path points in a gesture are held back to LIVE_BLOB_HZ', async () => {
      const h = await make();
      const s = h.session;
      const id = s.newId();
      s.commit([{ k: OpKind.CREATE, id, kind: NodeKind.PATH, parent: ROOT_ID, key: 'a0', props: [] }]);
      await acked(h);
      const before = s.stats.batchesSent;
      const g = s.beginGesture();
      const pts: number[] = [];
      for (let i = 0; i < 60; i++) {
        pts.push(i, i * 2);
        g.update([{ k: OpKind.SET, id, props: [{ p: Prop.POINTS, v: new Float32Array(pts) }] }]);
        assert.equal((s.doc.get(id, Prop.POINTS) as Float32Array).length, pts.length, 'shown locally at once');
        await h.clock.advance(16);
      }
      g.end('Draw');
      await acked(h);
      const sent = s.stats.batchesSent - before;
      assert.ok(sent <= 12, `~1 s of drawing sent ${sent} batches (<= 10 Hz + end)`);
      assert.equal(s.undo()?.label, 'Draw');
      assert.equal((s.doc.get(id, Prop.POINTS) as Float32Array | null | undefined)?.length ?? 0, 0);
      await acked(h);
    });

    test('viewers cannot commit', async () => {
      const h = await make('viewer');
      const s = h.session;
      const res = s.commit([rect(s.newId())]);
      assert.equal(res.rejected[0].reason, Reject.NOT_ALLOWED);
      assert.equal(s.pendingCount, 0);
    });

    test('close settles and stops', async () => {
      const h = await make();
      const s = h.session;
      const states: string[] = [];
      s.onState((x) => states.push(x));
      s.close();
      assert.equal(s.state, 'closed');
      assert.deepEqual(states, ['closed']);
      assert.equal(s.commit([rect(s.newId())]).rejected.length, 1);
    });
  });
}

describe('LocalHub', () => {
  test('two sessions see each other\'s edits and presence', async () => {
    const clock = new SimClock();
    const hub = new LocalHub({ docs, pageId: 'p', timers: clock, latencyMs: 3 });
    const a = hub.join({ name: 'Ann' });
    const b = hub.join({ name: 'Bob' });
    await clock.settle(() => a.state === 'live' && b.state === 'live', 1000, 1);
    const id = a.newId();
    a.commit([rect(id, ROOT_ID, [{ p: Prop.X, v: 7 }])]);
    let remote = 0;
    b.onRemote(() => remote++);
    await clock.settle(() => b.doc.has(id), 1000, 1);
    assert.equal(b.doc.get(id, Prop.X), 7);
    assert.equal(remote, 1);
    a.setPresence({ cursor: { x: 5, y: 6 } });
    await clock.settle(() => b.peers().get(a.clientId)?.cursor?.x === 5, 1000, 1);
    assert.equal(b.peers().get(a.clientId)?.name, 'Ann');
    a.close();
    await clock.settle(() => !b.peers().has(a.clientId), 1000, 1);
  });
});
