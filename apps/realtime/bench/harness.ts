// Local measurement harness for WP-B (the 100k-connection load test is WP-H, tools/loadtest).
// Runs the realtime server as a child process (src/main.ts) against a per-run database and drives it from
// this process with minimal raw-TCP WebSocket clients, so client memory never pollutes server numbers.
//
// Measures per run: server RSS / heap / external per idle subscribed socket, idle CPU, and during an op load
// (20% of sockets edit: 2 batches/s of 5 SET ops, ADR 0020 model) CPU per op end to end (incl. journal and
// fan-out), ScanBatch and StructIndex.check ns/op p50 (server histograms), client-measured ACK latency.
// Optional presence phase: editors send cursors at 20 Hz.
//
//   node --env-file-if-exists=.env apps/realtime/bench/harness.ts --clients 10000 --runs 3 --seconds 10
//
// Prints a JSON summary with medians over runs.

import { spawn, type ChildProcess } from 'node:child_process';
import { connect as tcpConnect, type Socket } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { generateTokenKey, parseTokenKeys, signToken, type TokenKeyring } from '@linorahq/server-common';
import { createTestDatabase, type TestDatabase } from '@linorahq/server-common/testing';
import { ByteWriter, DOC_RULES_VERSION, MsgTag, NodeKind, OpKind, Prop, PROTOCOL_VERSION, REALTIME_PATH, REALTIME_TOKEN_TTL_S, ROOT_ID, encodeMsg, makeNodeId, writePresence, type Op } from '@linorahq/shared';

const { values: args } = parseArgs({
  options: {
    clients: { type: 'string', default: '10000' },
    runs: { type: 'string', default: '3' },
    seconds: { type: 'string', default: '10' },
    editors: { type: 'string', default: '0.2' },
    presence: { type: 'boolean', default: false },
    owners: { type: 'string', default: '2' },
  },
});
const N = Number(args.clients);
const RUNS = Number(args.runs);
const SECONDS = Number(args.seconds);
const EDITOR_SHARE = Number(args.editors);
const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));

// ---------------------------------------------------------------- seed (ADR 0020 room mix, scaled)

interface Slot {
  fileId: string;
  pageId: string;
  userId: string;
  projectId: string;
  editor: boolean;
  roomSize: number;
}

async function seed(db: TestDatabase, ring: TokenKeyring): Promise<{ slots: Slot[]; tokens: string[] }> {
  const sql = db.sql;
  const [p] = await sql<{ id: string }[]>`insert into projects (name) values ('bench') returning id`;
  const FILES = 16;
  const files = await sql<{ id: string }[]>`insert into files (project_id, name) select ${p.id}, 'f' || g from generate_series(1, ${FILES}) g returning id`;
  // 60% in rooms of 3, 30% in rooms of 30, 10% in rooms of up to 1000
  const plan: number[] = [];
  let left = N;
  const add = (size: number, count: number) => {
    for (let i = 0; i < count && left > 0; i++) {
      const s = Math.min(size, left);
      plan.push(s);
      left -= s;
    }
  };
  add(3, Math.floor((N * 0.6) / 3));
  add(30, Math.floor((N * 0.3) / 30));
  add(1000, Math.ceil((N * 0.1) / 1000));
  add(3, Math.ceil(left / 3));
  const pages: { id: string; fileId: string }[] = [];
  for (let i = 0; i < plan.length; i += 1000) {
    const chunk = plan.slice(i, i + 1000).map((_, k) => files[(i + k) % FILES].id);
    const rows = await sql<{ id: string; file_id: string }[]>`
      insert into pages (file_id, name, sort_key) select f, 'p', 'a' || n from unnest(${chunk}::uuid[]) with ordinality as t(f, n) returning id, file_id`;
    pages.push(...rows.map((r) => ({ id: r.id, fileId: r.file_id })));
  }
  const usersNeeded = Math.ceil(N / 40) + 1;
  const users = await sql<{ id: string }[]>`
    insert into users (email, name, password_hash) select 'b' || g || ${'-' + randomUUID()} || '@x', 'u' || g, 'x' from generate_series(1, ${usersNeeded}) g returning id`;
  await sql`insert into project_members (project_id, user_id, role) select ${p.id}, u, 'editor' from unnest(${users.map((u) => u.id)}::uuid[]) as t(u)`;
  const slots: Slot[] = [];
  plan.forEach((size, r) => {
    for (let k = 0; k < size; k++) {
      const i = slots.length;
      const editor = size <= 30 && k < Math.max(1, Math.round(size * EDITOR_SHARE));
      slots.push({ fileId: pages[r].fileId, pageId: pages[r].id, userId: users[i % users.length].id, projectId: p.id, editor, roomSize: size });
    }
  });
  const now = Math.floor(Date.now() / 1000);
  const tokens = slots.map((s, i) =>
    signToken(ring, { typ: 'rt', v: 1, uid: s.userId, fid: s.fileId, pid: s.projectId, role: 'editor', sid: `s.b${i}`, name: 'b', kind: 'human', iat: now - 1, exp: now + REALTIME_TOKEN_TTL_S * 12 }),
  );
  return { slots, tokens };
}

// ---------------------------------------------------------------- raw WebSocket client

function maskFrame(opcode: number, payload: Uint8Array): Buffer {
  const mask = randomBytes(4);
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x80 | opcode, 0x80 | n]) : n < 65536 ? Buffer.from([0x80 | opcode, 0x80 | 126, n >> 8, n & 255]) : null;
  if (!head) throw new Error('frame too large for the harness');
  const out = Buffer.allocUnsafe(head.length + 4 + n);
  head.copy(out, 0);
  mask.copy(out, head.length);
  const o = head.length + 4;
  for (let i = 0; i < n; i++) out[o + i] = payload[i] ^ mask[i & 3];
  return out;
}

function varuint(b: Buffer, p: number): [number, number] {
  let r = 0;
  let m = 1;
  for (;;) {
    const x = b[p++];
    r += (x & 0x7f) * m;
    if (!(x & 0x80)) return [r, p];
    m *= 128;
  }
}

class RawClient {
  sock!: Socket;
  private buf: Buffer = Buffer.alloc(0);
  room = -1;
  clientId = 0;
  ready = false;
  received = 0;
  onText: (m: Record<string, unknown>) => void = () => {};
  onAck: (clientSeq: number, seq: number) => void = () => {};

  async open(port: number, fileId: string, token: string): Promise<void> {
    this.sock = tcpConnect({ port, host: '127.0.0.1', noDelay: true });
    await new Promise<void>((res, rej) => {
      this.sock.once('connect', res);
      this.sock.once('error', rej);
    });
    this.sock.write(
      `GET ${REALTIME_PATH}?file=${fileId} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n` +
        `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Protocol: linora.v1, linora-rt.${token}\r\n\r\n`,
    );
    await new Promise<void>((res, rej) => {
      let acc = Buffer.alloc(0);
      const onData = (d: Buffer) => {
        acc = Buffer.concat([acc, d]);
        const end = acc.indexOf('\r\n\r\n');
        if (end < 0) return;
        this.sock.off('data', onData);
        if (!acc.subarray(0, 12).toString().startsWith('HTTP/1.1 101')) return rej(new Error(acc.subarray(0, end).toString()));
        this.buf = acc.subarray(end + 4);
        this.sock.on('data', (x: Buffer) => this.data(x));
        res();
      };
      this.sock.on('data', onData);
    });
    this.sock.on('error', () => {});
  }

  private data(d: Buffer) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    let p = 0;
    const b = this.buf;
    while (b.length - p >= 2) {
      const op = b[p] & 0x0f;
      let len = b[p + 1] & 0x7f;
      let h = 2;
      if (len === 126) {
        if (b.length - p < 4) break;
        len = b.readUInt16BE(p + 2);
        h = 4;
      } else if (len === 127) {
        if (b.length - p < 10) break;
        len = Number(b.readBigUInt64BE(p + 2));
        h = 10;
      }
      if (b.length - p < h + len) break;
      const s = p + h;
      this.received++;
      if (op === 1) this.onText(JSON.parse(b.toString('utf8', s, s + len)));
      else if (op === 2 && b[s] === MsgTag.ACK) {
        const [, p1] = varuint(b, s + 1);
        const [cs, p2] = varuint(b, p1);
        const [seq] = varuint(b, p2);
        this.onAck(cs, seq);
      } else if (op === 9) this.sock.write(Buffer.from([0x8a, 0x80, 0, 0, 0, 0])); // pong
      p = s + len;
    }
    this.buf = p === b.length ? Buffer.alloc(0) : b.subarray(p);
  }

  text(m: unknown) {
    this.sock.write(maskFrame(1, Buffer.from(JSON.stringify(m))));
  }

  bin(b: Uint8Array) {
    this.sock.write(maskFrame(2, b));
  }

  async handshake(pageId: string): Promise<void> {
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(() => rej(new Error('handshake timeout')), 30_000);
      this.onText = (m) => {
        if (m.type === 'welcome') this.clientId = m.clientId as number;
        else if (m.type === 'subscribed') this.room = m.room as number;
        else if (m.type === 'synced') {
          clearTimeout(timer);
          this.ready = true;
          res();
        } else if (m.type === 'error') {
          clearTimeout(timer);
          rej(new Error(String(m.code)));
        }
      };
      this.text({ type: 'hello', protocol: PROTOCOL_VERSION, rulesVersion: DOC_RULES_VERSION, client: { name: 'bench', kind: 'human', version: '0' } });
      this.text({ type: 'subscribe', req: 1, pageId, sinceSeq: 0 });
    });
    this.onText = () => {};
  }
}

// ---------------------------------------------------------------- server child + metrics

async function startServer(env: Record<string, string>): Promise<{ child: ChildProcess; port: number; metricsPort: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--expose-gc', ...(process.env.LINORA_BENCH_NODE_ARGS ?? '').split(' ').filter(Boolean), MAIN], {
      env: { ...process.env, ...env, NODE_ENV: 'production', LINORA_LOG_LEVEL: 'info', LINORA_REALTIME_HOST: '127.0.0.1', LINORA_REALTIME_PORT: '0', LINORA_REALTIME_METRICS_PORT: '0', LINORA_REALTIME_MAX_CONN_PER_IP: '0' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const timer = setTimeout(() => reject(new Error('server start timeout')), 30_000);
    createInterface({ input: child.stdout! }).on('line', (l) => {
      try {
        const o = JSON.parse(l);
        if (o.msg === 'realtime listening') {
          clearTimeout(timer);
          resolve({ child, port: o.port, metricsPort: o.metricsPort });
        } else if (o.level === 'error') process.stderr.write(l + '\n');
      } catch {}
    });
    child.once('exit', (c) => reject(new Error(`server exited ${c}`)));
  });
}

/** Full GC in every server thread (SIGUSR2 hook, active only with --expose-gc), then let RSS settle. */
async function gcServer(child: ChildProcess): Promise<void> {
  child.kill('SIGUSR2');
  await sleep(1500);
}

async function metrics(port: number): Promise<Map<string, number>> {
  const text = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
  const m = new Map<string, number>();
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const i = line.lastIndexOf(' ');
    const key = line.slice(0, i);
    m.set(key, (m.get(key) ?? 0) + Number(line.slice(i + 1)));
  }
  return m;
}

function sum(m: Map<string, number>, prefix: string): number {
  let s = 0;
  for (const [k, v] of m) if (k === prefix || k.startsWith(prefix + '{')) s += v;
  return s;
}

/** p-quantile from a histogram's cumulative buckets (all threads), as the bucket's upper bound. */
function histQ(m: Map<string, number>, name: string, q: number, base?: Map<string, number>): number {
  const buckets = new Map<number, number>();
  for (const [k, v] of m) {
    if (!k.startsWith(name + '_bucket{')) continue;
    const le = /le="([^"]+)"/.exec(k)![1];
    const b = le === '+Inf' ? Infinity : Number(le);
    buckets.set(b, (buckets.get(b) ?? 0) + v - (base?.get(k) ?? 0));
  }
  const sorted = [...buckets.entries()].sort((a, b) => a[0] - b[0]);
  const total = sorted.length ? sorted[sorted.length - 1][1] : 0;
  for (const [le, c] of sorted) if (c >= q * total) return le;
  return NaN;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const pct = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- run

async function run(db: TestDatabase, keys: string, slots: Slot[], tokens: string[]) {
  const srv = await startServer({ DATABASE_URL: db.url, LINORA_TOKEN_KEYS: keys, LINORA_REALTIME_OWNERS: args.owners! });
  try {
    await sleep(1500);
    await gcServer(srv.child);
    const m0 = await metrics(srv.metricsPort);
    const clients: RawClient[] = [];
    const t0 = performance.now();
    const BATCH = 250;
    const half = Math.floor(slots.length / 2 / BATCH) * BATCH;
    let mHalf: Map<string, number> | null = null;
    for (let i = 0; i < slots.length; i += BATCH) {
      if (i === half) {
        await sleep(1500);
        await gcServer(srv.child);
        mHalf = await metrics(srv.metricsPort);
      }
      await Promise.all(
        slots.slice(i, i + BATCH).map(async (s, k) => {
          const c = new RawClient();
          await c.open(srv.port, s.fileId, tokens[i + k]);
          await c.handshake(s.pageId);
          clients[i + k] = c;
        }),
      );
    }
    const connectMs = performance.now() - t0;
    await sleep(1500);
    await gcServer(srv.child);
    const m1 = await metrics(srv.metricsPort);
    const rss = sum(m1, 'process_resident_memory_bytes') - sum(m0, 'process_resident_memory_bytes');
    // marginal cost of the second half (excludes warm-up: heap growth, first rooms, JIT)
    const secondHalf = clients.length - half;
    const rssMarginal = mHalf ? (sum(m1, 'process_resident_memory_bytes') - sum(mHalf, 'process_resident_memory_bytes')) / secondHalf : NaN;
    // idle CPU with every socket connected
    await sleep(SECONDS * 1000);
    const m2 = await metrics(srv.metricsPort);
    const cpu = (m: Map<string, number>) => sum(m, 'process_cpu_user_seconds_total') + sum(m, 'process_cpu_system_seconds_total');
    const user = (m: Map<string, number>) => sum(m, 'process_cpu_user_seconds_total');
    const idleCpuPerS = (cpu(m2) - cpu(m1)) / SECONDS;
    const idleUserPerS = (user(m2) - user(m1)) / SECONDS;

    // op load: editors create 5 nodes, then send 2 batches/s of 5 SETs on them
    const editors = clients.filter((_, i) => slots[i].editor);
    const sent = new Map<RawClient, Map<number, number>>();
    const lat: number[] = [];
    let acked = 0;
    for (const e of editors) {
      const m = new Map<number, number>();
      sent.set(e, m);
      e.onAck = (cs) => {
        const ts = m.get(cs);
        if (ts !== undefined) {
          lat.push(performance.now() - ts);
          m.delete(cs);
        }
        acked++;
      };
      const ops: Op[] = Array.from({ length: 5 }, (_, k) => ({ k: OpKind.CREATE, id: makeNodeId(e.clientId, k + 1), kind: NodeKind.RECT, parent: ROOT_ID, key: `a${k}`, props: [] }));
      e.bin(encodeMsg({ tag: MsgTag.OPS, room: e.room, clientSeq: 1, ops }));
    }
    const warm = Date.now() + 10_000;
    while (acked < editors.length && Date.now() < warm) await sleep(20);
    lat.length = 0;
    acked = 0;
    await sleep(500);
    const m3 = await metrics(srv.metricsPort);
    const receivedBeforeOps = clients.reduce((a, c) => a + c.received, 0);
    let clientSeq = 1;
    let opsSent = 0;
    const end = Date.now() + SECONDS * 1000;
    let tick = 0;
    // each editor sends every 500 ms at its own phase (10 slots of 50 ms), like independent clients
    const SLOTS = 10;
    while (Date.now() < end) {
      clientSeq++;
      tick++;
      for (let slot = 0; slot < SLOTS; slot++) {
        const tSend = performance.now();
        for (let i = slot; i < editors.length; i += SLOTS) {
          const e = editors[i];
          const ops: Op[] = Array.from({ length: 5 }, (_, k) => ({ k: OpKind.SET, id: makeNodeId(e.clientId, k + 1), props: [{ p: Prop.X, v: tick + k }] }));
          e.bin(encodeMsg({ tag: MsgTag.OPS, room: e.room, clientSeq, ops }));
          sent.get(e)!.set(clientSeq, tSend);
          opsSent += 5;
        }
        await sleep(Math.max(0, 500 / SLOTS - (performance.now() - tSend)));
      }
    }
    const drain = Date.now() + 5000;
    while (acked < editors.length * (clientSeq - 1) && Date.now() < drain) await sleep(20);
    const m4 = await metrics(srv.metricsPort);
    const opWindowS = SECONDS + (Date.now() - end) / 1000;
    const busyCpu = cpu(m4) - cpu(m3);
    const opCpu = busyCpu - idleCpuPerS * opWindowS;
    const opUser = user(m4) - user(m3) - idleUserPerS * opWindowS;
    const opsAccepted = sum(m4, 'linora_rt_ops_accepted_total') - sum(m3, 'linora_rt_ops_accepted_total');
    const batches = sum(m4, 'linora_rt_batches_committed_total') - sum(m3, 'linora_rt_batches_committed_total');
    const delivered = clients.reduce((a, c) => a + c.received, 0);
    const opFrames = delivered - receivedBeforeOps;

    let presence: Record<string, number> | null = null;
    if (args.presence) {
      const m5 = await metrics(srv.metricsPort);
      const pEnd = Date.now() + SECONDS * 1000;
      let msgs = 0;
      const w = new ByteWriter(64);
      while (Date.now() < pEnd) {
        const tS = performance.now();
        for (const e of editors) {
          w.len = 0;
          w.u8(MsgTag.PRESENCE);
          w.varuint(e.room);
          writePresence(w, { cursor: { x: Math.random() * 1000, y: Math.random() * 1000 } });
          e.bin(w.buf.subarray(0, w.len));
          msgs++;
        }
        await sleep(Math.max(0, 50 - (performance.now() - tS)));
      }
      await sleep(300);
      const m6 = await metrics(srv.metricsPort);
      const pCpu = cpu(m6) - cpu(m5) - idleCpuPerS * (SECONDS + 0.3);
      const pUser = user(m6) - user(m5) - idleUserPerS * (SECONDS + 0.3);
      presence = {
        msgsPerS: Math.round(msgs / SECONDS),
        cpuUsPerMsg: Math.round((pCpu / msgs) * 1e7) / 10,
        userUsPerMsg: Math.round((pUser / msgs) * 1e7) / 10,
        batchesOutPerS: Math.round((sum(m6, 'linora_rt_presence_batches_total') - sum(m5, 'linora_rt_presence_batches_total')) / SECONDS),
        loadCpuPct: Math.round((cpu(m6) - cpu(m5)) / (SECONDS + 0.3) * 1000) / 10,
      };
    }

    const result = {
      clients: clients.length,
      editors: editors.length,
      connectMs: Math.round(connectMs),
      rssPerSocketB: Math.round(rss / clients.length),
      rssMarginalPerSocketB: Math.round(rssMarginal),
      jsHeapMarginalPerSocketB: mHalf ? Math.round((sum(m1, 'linora_rt_thread_heap_used_bytes') - sum(mHalf, 'linora_rt_thread_heap_used_bytes')) / secondHalf) : NaN,
      jsExternalMarginalPerSocketB: mHalf ? Math.round((sum(m1, 'linora_rt_thread_external_bytes') - sum(mHalf, 'linora_rt_thread_external_bytes')) / secondHalf) : NaN,
      rssTotalMB: Math.round(sum(m1, 'process_resident_memory_bytes') / 1e6),
      idleCpuPct: Math.round(idleCpuPerS * 1000) / 10,
      opsPerS: Math.round(opsAccepted / opWindowS),
      batchesPerS: Math.round(batches / opWindowS),
      cpuUsPerOp: Math.round((opCpu / opsAccepted) * 1e6 * 100) / 100,
      userUsPerOp: Math.round((opUser / opsAccepted) * 1e6 * 100) / 100,
      cpuUsPerBatch: Math.round((opCpu / batches) * 1e6 * 100) / 100,
      userUsPerBatch: Math.round((opUser / batches) * 1e6 * 100) / 100,
      opFramesOutPerS: Math.round(opFrames / opWindowS),
      cpuUsPerFrameOut: Math.round((opCpu / opFrames) * 1e7) / 10,
      loadCpuPct: Math.round((busyCpu / opWindowS) * 1000) / 10,
      scanNsPerOpP50: histQ(m4, 'linora_rt_scan_ns_per_op', 0.5, m3),
      checkNsPerOpP50: histQ(m4, 'linora_rt_check_ns_per_op', 0.5, m3),
      commitMsP50: histQ(m4, 'linora_rt_commit_ms', 0.5, m3),
      commitMsP99: histQ(m4, 'linora_rt_commit_ms', 0.99, m3),
      ackServerMsP50: histQ(m4, 'linora_rt_ack_ms', 0.5, m3),
      ackServerMsP99: histQ(m4, 'linora_rt_ack_ms', 0.99, m3),
      ackClientMsP50: Math.round(pct(lat, 0.5) * 10) / 10,
      ackClientMsP99: Math.round(pct(lat, 0.99) * 10) / 10,
      presence,
    };
    for (const c of clients) c.sock.destroy();
    return result;
  } finally {
    srv.child.kill('SIGTERM');
    await new Promise((r) => srv.child.once('exit', r));
  }
}

const keys = generateTokenKey('bench');
const ring = parseTokenKeys(keys);
const results: Awaited<ReturnType<typeof run>>[] = [];
for (let r = 0; r < RUNS; r++) {
  // fresh database per run: earlier runs' journals would turn every subscribe into a Postgres tail
  const db = await createTestDatabase();
  try {
    const { slots, tokens } = await seed(db, ring);
    const res = await run(db, keys, slots, tokens);
    process.stderr.write(`run ${r + 1}: ${JSON.stringify(res)}\n`);
    results.push(res);
  } finally {
    await db.drop();
  }
}
const keysOf = Object.keys(results[0]).filter((k) => typeof (results[0] as Record<string, unknown>)[k] === 'number');
const med: Record<string, number> = {};
for (const k of keysOf) med[k] = median(results.map((x) => (x as unknown as Record<string, number>)[k]));
const presence = results[0].presence ? Object.fromEntries(Object.keys(results[0].presence).map((k) => [k, median(results.map((x) => x.presence![k]))])) : null;
console.log(JSON.stringify({ machine: `${process.platform}/${process.arch} node ${process.version}`, runs: RUNS, median: med, presence }, null, 2));
