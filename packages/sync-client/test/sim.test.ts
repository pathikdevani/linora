// Convergence simulation (sync.md / ADR 0015 acceptance): 5 networked sessions + the simulated sequencer
// (real ScanBatch + StructIndex), random latency, disconnects, journal trims (snapshot_stale -> reload),
// busy retries, and 20K seeded ops mixing creates, property edits, reparents (cycles included), deletes,
// undo/redo and gestures. After quiescence every replica's snapshot must equal a journal replay byte for
// byte, and every ACK verdict must match the client's prediction. Bulk TRANSFORM / SET_GEOMETRY ops
// (ADR 0103) take part.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NodeKind, OpKind, Prop, ROOT_ID, type NodeId, type Op, type PropValue } from '@linorahq/shared';
import { keyBetween } from '@linorahq/doc';
import type { ReplicaSession } from '../src/session.ts';
import { PAGE, converged, makeClient, makeEnv, openLive, quiet, rng } from './support/net.ts';

const TOTAL_OPS = Number(process.env.LINORA_SYNC_SIM_OPS ?? 20_000);
const SEEDS = (process.env.LINORA_SYNC_SIM_SEEDS ?? '20261127').split(',').map(Number);

const KEYS: string[] = [];
{
  let k: string | null = null;
  for (let i = 0; i < 12; i++) KEYS.push((k = keyBetween(k, null)));
}

interface View {
  ids: NodeId[];
  containers: NodeId[];
  at: number;
}

function view(s: ReplicaSession): View {
  const ids: NodeId[] = [];
  const containers: NodeId[] = [ROOT_ID];
  s.doc.forEachPreorder(ROOT_ID, (h) => {
    const id = s.doc.idOf(h);
    if (id === ROOT_ID) return;
    ids.push(id);
    const k = s.doc.kindOf(id);
    if (k === NodeKind.FRAME || k === NodeKind.GROUP) containers.push(id);
  });
  return { ids, containers, at: 0 };
}

for (const seed of SEEDS) {
  test(`convergence sim: 5 sessions, ${TOTAL_OPS} ops, seed ${seed}`, async () => {
    const r = rng(seed);
    const env = makeEnv(() => 1 + Math.floor(r() * 30));
    const sessions: ReplicaSession[] = [];
    for (let i = 0; i < 5; i++) sessions.push(await openLive(env, makeClient(env, { seed: seed + i + 1 })));
    const views = sessions.map(view);
    const pick = <T>(a: readonly T[]): T => a[Math.floor(r() * a.length)];
    const randProp = (): PropValue => {
      switch (Math.floor(r() * 6)) {
        case 0:
          return { p: Prop.X, v: Math.round((r() - 0.5) * 2000) };
        case 1:
          return { p: Prop.Y, v: Math.round((r() - 0.5) * 2000) };
        case 2:
          return { p: Prop.W, v: Math.round(r() * 400) };
        case 3:
          return { p: Prop.FILL, v: pick([0xff0000ff, 0xff00ff00, 0xffff0000, 0x80808080]) };
        case 4:
          return { p: Prop.NAME, v: pick(['', 'Card', 'Hero', 'Nav']) };
        default:
          return { p: Prop.OPACITY, v: pick([1, 0.5, 0.25]) };
      }
    };

    let ops = 0;
    let disconnects = 0;
    let trims = 0;
    let gestures = 0;
    while (ops < TOTAL_OPS) {
      await env.clock.advance(2);
      for (let i = 0; i < sessions.length; i++) {
        if (r() > 0.6) continue;
        const s = sessions[i];
        if (env.clock.now() - views[i].at > 40) views[i] = { ...view(s), at: env.clock.now() };
        const v = views[i];
        const roll = r();
        const any = () => (v.ids.length ? pick(v.ids) : ROOT_ID);
        ops++;
        if (roll < 0.3 || v.ids.length < 5) {
          const kind = r() < 0.3 ? NodeKind.FRAME : NodeKind.RECT;
          const id = s.newId();
          s.commit([{ k: OpKind.CREATE, id, kind, parent: pick(v.containers), key: pick(KEYS), props: [randProp(), randProp()] }]);
          v.ids.push(id);
          if (kind === NodeKind.FRAME) v.containers.push(id);
        } else if (roll < 0.6 && roll >= 0.52) {
          // bulk geometry (ADR 0103): a move of a random subset, or absolute geometry columns
          const set = new Set<NodeId>();
          const m = 1 + Math.floor(r() * 12);
          for (let k = 0; k < m; k++) set.add(any());
          set.delete(ROOT_ID);
          const ids = Float64Array.from([...set].sort((a, b) => a - b));
          if (ids.length === 0) continue;
          if (r() < 0.7) {
            const d = () => (r() < 0.6 ? Math.round((r() - 0.5) * 200) : (r() - 0.5) * 77.7);
            s.commit([{ k: OpKind.TRANSFORM, ids, dx: d(), dy: d() }]);
          } else {
            const op: Op = { k: OpKind.SET_GEOMETRY, ids, x: Float32Array.from(ids, () => Math.round((r() - 0.5) * 2000)) };
            if (r() < 0.5) op.w = Float32Array.from(ids, () => Math.round(r() * 400));
            if (r() < 0.3) op.rotation = Float32Array.from(ids, () => (r() < 0.5 ? 0 : Math.fround(r() * 3)));
            s.commit([op]);
          }
        } else if (roll < 0.6) {
          const n = 1 + Math.floor(r() * 3);
          const batch: Op[] = [];
          for (let k = 0; k < n; k++) batch.push({ k: OpKind.SET, id: any(), props: [randProp()] });
          s.commit(batch);
        } else if (roll < 0.72) {
          s.commit([{ k: OpKind.SET, id: any(), props: [{ p: Prop.PARENT_INDEX, v: { parent: pick(v.containers), key: pick(KEYS) } }, randProp()] }]);
        } else if (roll < 0.8) {
          s.commit([{ k: OpKind.DELETE, ids: [any()] }]);
        } else if (roll < 0.88) {
          s.undo();
        } else if (roll < 0.92) {
          s.redo();
        } else if (roll < 0.95) {
          gestures++;
          const id = any();
          const g = s.beginGesture();
          for (let k = 0; k < 4; k++) g.update([{ k: OpKind.SET, id, props: [{ p: Prop.X, v: k * 10 }] }]);
          if (r() < 0.2) g.cancel();
          else g.end('Drag');
        } else if (roll < 0.97) {
          // a structural batch mixing moves and creates
          const f = s.newId();
          s.commit([
            { k: OpKind.CREATE, id: f, kind: NodeKind.FRAME, parent: pick(v.containers), key: pick(KEYS), props: [] },
            { k: OpKind.SET, id: any(), props: [{ p: Prop.PARENT_INDEX, v: { parent: f, key: 'a0' } }] },
          ]);
        } else {
          s.setPresence({ cursor: { x: r() * 100, y: r() * 100 } });
        }
      }
      if (r() < 0.004) {
        const conns = [...env.server.conns];
        if (conns.length) {
          env.server.drop(pick(conns));
          disconnects++;
        }
      }
      if (r() < 0.0008) {
        // compaction trimmed the retained journal: clients behind it reload from the snapshot
        const p = env.server.page(PAGE);
        env.server.trim(PAGE, Math.max(0, p.seq - 3));
        trims++;
      }
      if (r() < 0.001) env.server.busyBudget.set(1 + Math.floor(r() * 5), 2);
    }
    const ok = await env.clock.settle(() => quiet(sessions), 600_000, 20);
    assert.ok(ok, `did not quiesce: ${sessions.map((s) => `${s.state}/${s.pendingCount}`).join(' ')}`);
    await env.clock.advance(200);
    const p = env.server.page(PAGE);
    const totals = sessions.reduce(
      (t, s) => ({
        mismatches: t.mismatches + s.stats.mismatches,
        unexpected: t.unexpected + s.stats.unexpectedRejections,
        stale: t.stale + s.stats.staleVerdicts,
        retired: t.retired + s.stats.retired,
        rebases: t.rebases + s.stats.rebases,
        reloads: t.reloads + s.stats.reloads,
        tail: t.tail + s.stats.tailResolved,
      }),
      { mismatches: 0, unexpected: 0, stale: 0, retired: 0, rebases: 0, reloads: 0, tail: 0 },
    );
    const nodes = env.server.replay(PAGE).nodeCount;
    console.log(
      `seed ${seed}: ${ops} ops, ${p.seq} seqs, ${nodes} nodes, ${disconnects} drops, ${trims} trims, ${gestures} gestures, ` +
        `${env.server.stats.deduped} deduped, ${env.server.stats.busy} busy, rebases ${totals.rebases}, reloads ${totals.reloads}, tail-settled ${totals.tail}, retired ${totals.retired}, stale verdicts ${totals.stale}`,
    );
    assert.ok(converged(env, sessions), 'a replica differs from the journal replay');
    assert.equal(totals.mismatches, 0, 'server accepted ops a client predicted to fail');
    assert.equal(totals.unexpected, 0, 'server rejected ops a client predicted to pass');
    assert.ok(disconnects > 0 && p.seq > TOTAL_OPS / 10, 'the run exercised reconnects and real traffic');
  });
}
