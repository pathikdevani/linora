// Overload regressions from the WP-H 100k run (tools/loadtest/README.md, bugs 1, 2 and 4):
// 1. bounded memory: a stalled owner never makes a gateway queue more than OWNER_BACKLOG_BUSY_BYTES of ops on its
//    heap; presence is deferred (merged in its slot), never queued; ops answer busy and nothing acked is lost.
// 2. no livelock: a client that resends its whole in-flight tail after every busy (the old sync-client) reaches the
//    owner with one batch per round, not 64; retryAfterMs grows; everything commits once the journal recovers.
// 4. reconnect under load: subscribes (room loads, dedupe reads) never wait behind structural index loads, and room
//    loads / dedupe reads are batched.

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { MsgTag, NodeKind, OpKind, Prop, ROOT_ID, makeNodeId, type Op } from '@linorahq/shared';
import { databaseUnavailable } from '@linorahq/server-common/testing';
import { fileHash } from '../src/auth.ts';
import { OWNER_BACKLOG_BUSY_BYTES, RETRY_MAX_MS } from '../src/gateway/gateway.ts';
import { Client, addMember, addPage, connect, key, seedTenant, sleep, startHarness, type Harness, type Incoming } from './helpers.ts';

const skip = await databaseUnavailable();
const rect = (client: number, n: number, text = ''): Op =>
  text
    ? { k: OpKind.CREATE, id: makeNodeId(client, n), kind: NodeKind.TEXT, parent: ROOT_ID, key: key(n), props: [{ p: Prop.TEXT, v: text }] }
    : { k: OpKind.CREATE, id: makeNodeId(client, n), kind: NodeKind.RECT, parent: ROOT_ID, key: key(n), props: [] };

function metric(h: Harness, name: string, thread?: string): number {
  let sum = 0;
  for (const line of h.server.metrics().split('\n')) {
    if (!line.startsWith(name + '{') && !line.startsWith(name + ' ')) continue;
    if (thread && !line.includes(`thread="${thread}"`)) continue;
    sum += Number(line.slice(line.lastIndexOf(' ') + 1));
  }
  return sum;
}

const isAck = (cs: number) => (m: Incoming) => m.kind === 'bin' && m.msg.tag === MsgTag.ACK && m.msg.clientSeq === cs;
const isRefusal = (m: Incoming) => m.kind === 'text' && m.msg.type === 'error' && (m.msg.code === 'busy' || m.msg.code === 'rate_limited');

/**
 * A pipelining editor with the ADR 0204 client rule: after busy/rate_limited on j, resend only j after
 * retryAfterMs, the rest once j is ACKed. `resendAll` switches to the old rule (resend j..last every time).
 */
class Editor {
  readonly c: Client;
  readonly room: number;
  readonly ops: (n: number) => Op[];
  next = 1;
  readonly acked = new Set<number>();
  /** seq and rejection count of each ACK (diagnostics). */
  readonly ackInfo = new Map<number, string>();
  refusals = 0;
  resends = 0;
  retryAfter: number[] = [];
  private floor = 0;
  private waiting = false;
  resendAll = false;

  constructor(c: Client, room: number, ops: (n: number) => Op[]) {
    this.c = c;
    this.room = room;
    this.ops = ops;
  }

  /** Event trace (diagnostics): S send, A ack=seq, B busy / R rate_limited with the message. */
  readonly trace: string[] = [];

  send(n: number) {
    this.trace.push(`S${n}`);
    this.c.sendOps(this.room, n, this.ops(n));
  }

  /** Sends new batches up to `inflight`, unless stalled behind a floor. */
  pump(upTo: number, inflight = 64) {
    while (!this.floor && this.next <= upTo && this.next - this.lowestUnacked() < inflight) this.send(this.next++);
  }

  lowestUnacked(): number {
    let i = 1;
    while (this.acked.has(i)) i++;
    return i;
  }

  /** Handles everything in the inbox; returns when it is empty. */
  process() {
    for (;;) {
      const m = this.c.inbox.shift();
      if (!m) return;
      if (m.kind === 'bin' && m.msg.tag === MsgTag.ACK) {
        this.acked.add(m.msg.clientSeq);
        this.trace.push(`A${m.msg.clientSeq}=${m.msg.seq}`);
        this.ackInfo.set(m.msg.clientSeq, `${m.msg.seq}/${m.msg.rejected.length}${m.msg.rejected.length ? ':' + m.msg.rejected[0].reason : ''}`);
        if (this.floor && m.msg.clientSeq === this.floor && !this.waiting) {
          const from = this.floor;
          this.floor = 0;
          for (let i = from + 1; i < this.next; i++) if (!this.acked.has(i)) this.resend(i);
        }
      } else if (isRefusal(m) && m.kind === 'text') {
        this.refusals++;
        const j = m.msg.clientSeq as number;
        this.trace.push(`${m.msg.code === 'busy' ? 'B' : 'R'}${j}:${String(m.msg.message).slice(0, 26)}`);
        if (this.floor && j > this.floor) continue; // echo of a batch behind the floor
        this.floor = j;
        this.retryAfter.push(m.msg.retryAfterMs);
        this.waiting = true;
        setTimeout(() => {
          this.waiting = false;
          if (this.resendAll) for (let i = j; i < this.next; i++) this.resend(i);
          else this.resend(j);
        }, m.msg.retryAfterMs);
      }
    }
  }

  private resend(i: number) {
    if (this.acked.has(i)) return;
    this.resends++;
    this.send(i);
  }

  done(n: number): boolean {
    for (let i = 1; i <= n; i++) if (!this.acked.has(i)) return false;
    return true;
  }
}

async function journal(h: Harness, pageId: string): Promise<Map<number, number[]>> {
  const rows = await h.db.sql<{ client_id: number; client_seq: number }[]>`
    select client_id::int, client_seq::int from page_ops where page_id = ${pageId} order by seq`;
  const by = new Map<number, number[]>();
  for (const r of rows) {
    if (!by.has(r.client_id)) by.set(r.client_id, []);
    by.get(r.client_id)!.push(r.client_seq);
  }
  return by;
}

describe('overload', { skip: skip ?? false }, () => {
  let h: Harness;
  before(async () => {
    h = await startHarness({}, { testHooks: true });
  });
  after(async () => {
    await h?.close();
  });

  test('bug 1: a stalled owner cannot grow the gateway backlog past its budget; ops get busy, presence is deferred, nothing is lost', { timeout: 90_000 }, async (t) => {
    const tn = await seedTenant(h.db, 'editor');
    const owner = fileHash(tn.fileId) % h.cfg.owners;
    const text = 'x'.repeat(48 * 1024);
    const eds: Editor[] = [];
    for (let i = 0; i < 8; i++) {
      const c = await connect(h, await addMember(h.db, tn, 'editor'));
      const { room } = await c.subscribe(tn.pageId);
      eds.push(new Editor(c, room, (n) => [rect(c.clientId, n, text)]));
    }
    for (const e of eds) {
      e.send(e.next++);
      await e.c.next(isAck(1), 10_000);
      e.acked.add(1);
    }
    const heap0 = metric(h, 'linora_rt_thread_heap_used_bytes', 'gw0');
    const deferred0 = metric(h, 'linora_rt_presence_deferred_total');
    h.server.stall('owner', owner, 3000);
    let maxBacklog = 0;
    const N = 60;
    const t0 = Date.now();
    while (Date.now() - t0 < 30_000 && !eds.every((e) => e.done(N))) {
      for (const e of eds) {
        e.process();
        e.pump(N);
        e.c.sendPresence(e.room, { cursor: { x: Date.now() % 1000, y: 1 } });
      }
      maxBacklog = Math.max(maxBacklog, metric(h, 'linora_rt_ring_backlog_bytes', 'gw0'));
      await sleep(20);
    }
    const heap1 = metric(h, 'linora_rt_thread_heap_used_bytes', 'gw0');
    t.diagnostic(`max gateway->owner backlog ${(maxBacklog / 1e6).toFixed(1)} MB, gateway busy ${metric(h, 'linora_rt_backlog_busy_total')}, presence deferred ${metric(h, 'linora_rt_presence_deferred_total') - deferred0}, heap ${((heap1 - heap0) / 1e6).toFixed(1)} MB`);
    assert.ok(eds.every((e) => e.done(N)), 'every batch committed after the stall');
    assert.ok(maxBacklog <= OWNER_BACKLOG_BUSY_BYTES, `backlog ${maxBacklog} over the ${OWNER_BACKLOG_BUSY_BYTES} budget`);
    assert.ok(metric(h, 'linora_rt_backlog_busy_total') > 0, 'the gateway shed ops with busy');
    assert.ok(metric(h, 'linora_rt_presence_deferred_total') > deferred0, 'presence deferred, not queued');
    const j = await journal(h, tn.pageId);
    for (const e of eds) assert.deepEqual(j.get(e.c.clientId), Array.from({ length: N }, (_, i) => i + 1), 'one row per clientSeq, in order');
    for (const e of eds) await e.c.close();
  });

  test('bug 2: busy + retry floor does not livelock; resend-all clients reach the owner once per round, backoff grows', { timeout: 90_000 }, async (t) => {
    const tn = await seedTenant(h.db, 'editor');
    const c = await connect(h, tn);
    const { room } = await c.subscribe(tn.pageId);
    const e = new Editor(c, room, (n) => [rect(c.clientId, n)]);
    e.resendAll = true;
    e.send(e.next++);
    await c.next(isAck(1), 10_000);
    e.acked.add(1);
    const locker = postgres(h.db.url, { max: 1, onnotice: false });
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    await new Promise<void>((resolve) => {
      void locker.begin(async (tx) => {
        await tx`lock table page_ops in access exclusive mode`;
        resolve();
        await released;
      });
    });
    try {
      // batch 2 waits for the blocked COPY; once the commit lags > 200 ms every new batch answers busy
      e.send(e.next++);
      await sleep(400);
      const owners0 = metric(h, 'linora_rt_batches_total');
      const floored0 = metric(h, 'linora_rt_floor_refused_total');
      const N = 64;
      const t0 = Date.now();
      while (Date.now() - t0 < 6000) {
        e.process();
        e.pump(N);
        await sleep(10);
      }
      const ownerBatches = metric(h, 'linora_rt_batches_total') - owners0;
      const floored = metric(h, 'linora_rt_floor_refused_total') - floored0;
      const rounds = e.retryAfter.length;
      t.diagnostic(`journal blocked 6 s: ${e.resends} resends in ${rounds} rounds, ${ownerBatches} batches reached the owner, ${floored} refused at the gateway, retryAfterMs ${e.retryAfter.join(',')}`);
      assert.ok(rounds >= 2 && e.resends >= (rounds - 1) * 50, 'the client kept resending its whole tail');
      // before: every resend reached the owner (~62 per round); now one probe per round
      assert.ok(ownerBatches <= N + 2 * rounds, `owner saw ${ownerBatches} batches`);
      assert.ok(floored >= e.resends - 2 * rounds, 'refused resends stopped at the gateway');
      const ra = e.retryAfter;
      // each round waits longer (exponential level, or the owner's growing commit-lag hint), never past the cap
      for (let k = 1; k < ra.length; k++) assert.ok(ra[k] > ra[k - 1] * 0.75, `retryAfterMs ${ra.join(',')} does not back off`);
      assert.ok(ra[ra.length - 1] > 2 * ra[0], `retryAfterMs ${ra.join(',')} grows`);
      assert.ok(Math.max(...ra) <= RETRY_MAX_MS);
    } finally {
      release();
      await locker.end();
    }
    const N = 64;
    const t1 = Date.now();
    while (Date.now() - t1 < 40_000 && !e.done(N)) {
      e.process();
      e.pump(N);
      await sleep(10);
    }
    assert.ok(e.done(N), 'all batches committed after the journal recovered');
    t.diagnostic(`recovered in ${Date.now() - t1} ms; ACKs ${[...e.ackInfo].slice(0, 8).map(([k, v]) => `${k}=${v}`).join(' ')}`);
    const got = (await journal(h, tn.pageId)).get(c.clientId);
    if (got?.length !== N || got.some((v, i) => v !== i + 1)) {
      const a2 = e.trace.findIndex((x) => x.startsWith('A2='));
      t.diagnostic(`journal order ${got?.slice(0, 8).join(',')}; trace after ACK 2: ${e.trace.slice(a2).filter((x) => !/^S\d+$/.test(x)).join(' ')}`);
    }
    assert.deepEqual(got, Array.from({ length: N }, (_, i) => i + 1));
    await c.close();
  });

  test('bug 4: subscribes and dedupe reads never wait behind index loads; room loads and dedupe reads are batched', { timeout: 90_000 }, async (t) => {
    const tn = await seedTenant(h.db, 'editor');
    const pages = [tn.pageId];
    for (let i = 0; i < 59; i++) pages.push(await addPage(h.db, tn));
    // block structural index loads (they read page_snapshots) for the whole subscribe wave
    const locker = postgres(h.db.url, { max: 1, onnotice: false });
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    await new Promise<void>((resolve) => {
      void locker.begin(async (tx) => {
        await tx`lock table page_snapshots in access exclusive mode`;
        resolve();
        await released;
      });
    });
    const loaders: Client[] = [];
    const clients: Client[] = [];
    try {
    // four editors start index loads that cannot finish
    for (let i = 0; i < 4; i++) {
      const c = await connect(h, tn);
      const { room } = await c.subscribe(pages[i]);
      c.sendOps(room, 1, [rect(c.clientId, 1)]);
      loaders.push(c);
    }
    await sleep(300);
    const lookups0 = metric(h, 'linora_rt_page_lookups_total');
    const dedupe0 = metric(h, 'linora_rt_client_lookups_total');
    const members = await Promise.all(Array.from({ length: 4 }, () => addMember(h.db, tn, 'editor')));
    clients.push(...(await Promise.all(Array.from({ length: 112 }, (_, i) => connect(h, members[i % 4])))));
    const t0 = Date.now();
    await Promise.all(clients.map((c, i) => c.subscribe(pages[4 + (i % 56)], 0, i % 2 ? { pendingFromClientSeq: 1 } : {})));
    const ms = Date.now() - t0;
    const lookups = metric(h, 'linora_rt_page_lookups_total') - lookups0;
    const dedupe = metric(h, 'linora_rt_client_lookups_total') - dedupe0;
    t.diagnostic(`112 subscribes to 56 new rooms while index loads were blocked: ${ms} ms, ${lookups} room-load queries, ${dedupe} dedupe queries`);
    assert.ok(ms < 5000, `subscribes took ${ms} ms`);
    assert.ok(lookups <= 14, `${lookups} room-load queries for 56 rooms`);
    assert.ok(dedupe <= 28, `${dedupe} dedupe queries for 56 resubscribes`);
    // the blocked ops are still pending, not lost: they commit once index loads can run
    for (const c of loaders) assert.equal(c.inbox.find(isAck(1)), undefined);
    } finally {
      release();
      await locker.end();
    }
    for (const c of loaders) await c.next(isAck(1), 15_000);
    for (const c of [...clients, ...loaders]) await c.close();
  });
});
