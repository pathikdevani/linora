// Helpers wiring RemoteSyncClient / RealtimeConnection to the simulated server.

import { NodeKind, OpKind, ROOT_ID, type NodeId, type Op, type PropValue } from '@linorahq/shared';
import { keyBetween } from '@linorahq/doc';
import { RemoteSyncClient } from '../../src/client.ts';
import { RealtimeConnection } from '../../src/connection.ts';
import type { FetchLike } from '../../src/env.ts';
import type { ReplicaSession } from '../../src/session.ts';
import { SimClock } from './clock.ts';
import { SimServer, docs } from './server.ts';

export const PAGE = 'page-1';
export const FILE = 'file-1';

export function rng(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function simFetch(server: SimServer): FetchLike & { calls: number } {
  const f = async (url: string) => {
    f.calls++;
    const m = /\/pages\/([^/]+)\/snapshot$/.exec(url);
    if (!m) return { ok: false, status: 404, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) };
    const snap = server.snapshot(decodeURIComponent(m[1]));
    return {
      ok: true,
      status: 200,
      headers: { get: (h: string) => (h.toLowerCase() === 'x-linora-seq' ? String(snap.seq) : null) },
      arrayBuffer: async () => snap.bytes.slice().buffer,
    };
  };
  f.calls = 0;
  return f;
}

export interface Env {
  clock: SimClock;
  server: SimServer;
}

export function makeEnv(latency: () => number = () => 1): Env {
  const clock = new SimClock();
  return { clock, server: new SimServer({ clock, latency }) };
}

export function makeClient(env: Env, opts: { seed?: number; token?: () => string; tokenCalls?: { n: number }; fetch?: FetchLike } = {}): RemoteSyncClient {
  const r = rng(opts.seed ?? 1);
  return new RemoteSyncClient({
    baseUrl: 'http://sim',
    fileId: FILE,
    getRealtimeToken: async () => {
      if (opts.tokenCalls) opts.tokenCalls.n++;
      return { token: opts.token?.() ?? 'tok-1', url: 'ws://sim/v1/realtime', expiresAt: new Date(Date.now() + 300_000).toISOString() };
    },
    client: { name: 'test', kind: 'human', version: '0' },
    docs,
    fetch: opts.fetch ?? simFetch(env.server),
    socketFactory: env.server.socketFactory,
    timers: env.clock,
    random: r,
  });
}

export function makeConnection(env: Env, seed = 1): RealtimeConnection {
  return new RealtimeConnection({
    fileId: FILE,
    getRealtimeToken: async () => ({ token: 'tok-1', url: 'ws://sim/v1/realtime', expiresAt: new Date(Date.now() + 300_000).toISOString() }),
    client: { name: 'agent', kind: 'agent', version: '0' },
    socketFactory: env.server.socketFactory,
    timers: env.clock,
    random: rng(seed),
  });
}

export async function openLive(env: Env, client: RemoteSyncClient): Promise<ReplicaSession> {
  const p = client.openPage(PAGE);
  let s: ReplicaSession | null = null;
  void p.then((x) => (s = x));
  await env.clock.settle(() => s !== null && s.state === 'live', 10_000, 1);
  if (!s) throw new Error('page did not open');
  return s;
}

export function rect(id: NodeId, parent: NodeId = ROOT_ID, props: PropValue[] = [], key = keyBetween(null, null)): Op {
  return { k: OpKind.CREATE, id, kind: NodeKind.RECT, parent, key, props };
}

export function frame(id: NodeId, parent: NodeId = ROOT_ID, key = keyBetween(null, null)): Op {
  return { k: OpKind.CREATE, id, kind: NodeKind.FRAME, parent, key, props: [] };
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Every session's replica equals the journal replay, byte for byte. */
export function converged(env: Env, sessions: readonly ReplicaSession[]): boolean {
  const ref = env.server.replay(PAGE).encodeSnapshot();
  return sessions.every((s) => bytesEqual(s.doc.encodeSnapshot(), ref));
}

export function quiet(sessions: readonly ReplicaSession[]): boolean {
  return sessions.every((s) => s.pendingCount === 0 && s.state === 'live');
}
