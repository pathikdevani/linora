// Simulated realtime tier for sync tests, speaking the real protocol (JSON control + codec.ts frames) over
// fake sockets on a SimClock. Validation is the real packages/doc ScanBatch + StructIndex (as the room
// owner runs it); ordering, dedupe, tails and retry floors follow ADR 0202 / realtime.md:
// - per room and connection, ACK and BROADCAST go out in seq order after "commit";
// - tails are the stored BROADCAST frames (own batches included), then `synced`;
// - dedupe on the highest clientSeq processed per (page, clientId), with cached ACKs;
// - after busy for clientSeq j, later batches of that client get busy until j comes back.
// Snapshots are compactor-style replays of the journal.

import {
  ByteReader,
  ByteWriter,
  DOC_RULES_VERSION,
  MsgTag,
  PEER_COLORS,
  PROTOCOL_VERSION,
  PRESENCE_TICK_MS,
  REALTIME_TOKEN_PROTOCOL_PREFIX,
  decodeMsg,
  encodeMsg,
  readOps,
  type BatchScan,
  type ClientControl,
  type DocCore,
  type PeerInfo,
  type PresenceUpdate,
  type Rejection,
  type RejectReason,
  type Role,
  type ServerControl,
  type StructIndex,
} from '@linorahq/shared';
import { createBatchScan, createDoc, decodeSnapshot, scanBatch, structIndexFactory } from '@linorahq/doc';
import type { SocketLike } from '../../src/env.ts';
import type { SimClock } from './clock.ts';

export const docs = {
  create: (pageId: string) => createDoc(pageId, { trackChanges: false }),
  decodeSnapshot: (pageId: string, bytes: Uint8Array) => decodeSnapshot(pageId, bytes, { trackChanges: false }),
};

interface JournalRow {
  seq: number;
  client: number;
  clientSeq: number;
  /** Accepted ops, `n op*n` layout. */
  ops: Uint8Array;
  frame: Uint8Array;
}

interface Page {
  id: string;
  room: number;
  seq: number;
  journal: JournalRow[];
  /** Tails older than this seq answer snapshot_stale. */
  retainedFrom: number;
  index: StructIndex;
  scan: BatchScan;
  subs: Set<ServerConn>;
  dedupe: Map<number, { last: number; acks: Map<number, { seq: number; rejected: Rejection[] }> }>;
  presence: Map<number, PresenceUpdate>;
  dirty: Set<number>;
  tick: unknown;
}

export interface SimServerOptions {
  clock: SimClock;
  /** One-way latency per frame in ms (per socket direction FIFO). */
  latency?: () => number;
  role?: Role;
}

/** Client-side end of a simulated WebSocket. */
class FakeSocket implements SocketLike {
  binaryType = 'blob';
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  server!: ServerConn;
  /** Last delivery time towards the server (FIFO). */
  upAt = 0;

  send(data: string | Uint8Array): void {
    if (this.readyState !== 1) return;
    const copy = typeof data === 'string' ? data : data.slice();
    this.server.sim.deliverUp(this, copy);
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    this.server.sim.closePair(this.server, code, reason, true);
  }
}

export class ServerConn {
  readonly sim: SimServer;
  readonly sock: FakeSocket;
  readonly fileOk: boolean;
  clientId = 0;
  welcomed = false;
  role: Role;
  user: string;
  rooms = new Set<Page>();
  open = true;
  /** Last delivery time towards the client (FIFO). */
  downAt = 0;

  constructor(sim: SimServer, sock: FakeSocket, role: Role, user: string) {
    this.sim = sim;
    this.sock = sock;
    this.role = role;
    this.user = user;
    this.fileOk = true;
  }
}

export class SimServer {
  readonly clock: SimClock;
  /** One-way latency per frame (tests may change it mid-run). */
  latency: () => number;
  private readonly role: Role;
  readonly pages = new Map<string, Page>();
  readonly conns = new Set<ServerConn>();
  private nextClient = 1;
  private nextRoom = 1;
  /** clientIds that answer busy for their next N batches (test hook). */
  readonly busyBudget = new Map<number, number>();
  /** Subscribes answered with error busy (with req and retryAfterMs) before one succeeds (test hook). */
  subscribeBusy = 0;
  private readonly busyFloor = new Map<number, number>();
  /** Counters for assertions. */
  readonly stats = { batches: 0, deduped: 0, busy: 0, presenceFrames: 0, subscribes: 0, hellos: 0 };
  /** Presence frames received per clientId with their arrival times. */
  readonly presenceLog = new Map<number, number[]>();
  /** Last `follow` each clientId sent (never relayed). */
  readonly follows = new Map<number, number | null>();
  /** Valid realtime tokens (anything else is refused with 4001). */
  readonly tokens = new Set<string>(['tok-1']);

  constructor(opts: SimServerOptions) {
    this.clock = opts.clock;
    this.latency = opts.latency ?? (() => 1);
    this.role = opts.role ?? 'editor';
  }

  page(id: string): Page {
    let p = this.pages.get(id);
    if (!p) {
      p = { id, room: this.nextRoom++, seq: 0, journal: [], retainedFrom: 1, index: structIndexFactory.empty(), scan: createBatchScan(), subs: new Set(), dedupe: new Map(), presence: new Map(), dirty: new Set(), tick: null };
      this.pages.set(id, p);
    }
    return p;
  }

  /** Compactor-style snapshot: journal replay into a fresh doc. */
  snapshot(pageId: string, atSeq = Infinity): { bytes: Uint8Array; seq: number } {
    const doc = this.replay(pageId, atSeq);
    return { bytes: doc.encodeSnapshot(), seq: doc.seq };
  }

  replay(pageId: string, atSeq = Infinity): DocCore {
    const p = this.page(pageId);
    const doc = docs.create(pageId);
    for (const row of p.journal) {
      if (row.seq > atSeq) break;
      doc.apply(readOps(new ByteReader(row.ops)), { origin: 'sequenced', client: row.client });
      doc.seq = row.seq;
    }
    return doc;
  }

  /** Drop journal rows up to `seq` from tails (as if compacted and trimmed). */
  trim(pageId: string, seq: number): void {
    this.page(pageId).retainedFrom = seq + 1;
  }

  socketFactory = (url: string, protocols: string[]): SocketLike => {
    const sock = new FakeSocket();
    const token = protocols.find((p) => p.startsWith(REALTIME_TOKEN_PROTOCOL_PREFIX))?.slice(REALTIME_TOKEN_PROTOCOL_PREFIX.length) ?? '';
    const conn = new ServerConn(this, sock, this.role, `user-${token}`);
    sock.server = conn;
    this.conns.add(conn);
    const ok = this.tokens.has(token) && /[?&]file=/.test(url);
    this.clock.setTimeout(() => {
      if (sock.readyState !== 0) return;
      if (!ok) {
        this.closePair(conn, 4001, 'unauthorized', false);
        return;
      }
      sock.readyState = 1;
      sock.onopen?.({});
    }, this.latency());
    return sock;
  };

  /** Server-side close (network drop when code is 1006). */
  drop(conn: ServerConn, code = 1006): void {
    this.closePair(conn, code, 'dropped', false);
  }

  dropAll(code = 1006): void {
    for (const c of [...this.conns]) this.drop(c, code);
  }

  closePair(conn: ServerConn, code: number, reason: string, fromClient: boolean): void {
    if (!conn.open) return;
    conn.open = false;
    this.conns.delete(conn);
    for (const p of conn.rooms) this.leave(p, conn);
    conn.rooms.clear();
    const sock = conn.sock;
    // in-flight frames are lost on a drop; the close event reaches the client after one latency
    this.clock.setTimeout(() => {
      sock.readyState = 3;
      sock.onclose?.({ code: fromClient ? code : code, reason });
    }, fromClient ? 0 : this.latency());
  }

  // ---------------------------------------------------------------- transport

  deliverUp(sock: FakeSocket, data: string | Uint8Array): void {
    const at = Math.max(this.clock.now() + this.latency(), sock.upAt);
    sock.upAt = at;
    const conn = sock.server;
    this.clock.setTimeout(() => {
      if (!conn.open) return;
      if (typeof data === 'string') this.onControl(conn, JSON.parse(data) as ClientControl);
      else this.onBinary(conn, data);
    }, at - this.clock.now());
  }

  private send(conn: ServerConn, data: ServerControl | Uint8Array): void {
    if (!conn.open) return;
    const at = Math.max(this.clock.now() + this.latency(), conn.downAt);
    conn.downAt = at;
    const payload = data instanceof Uint8Array ? data : JSON.stringify(data);
    this.clock.setTimeout(() => {
      if (!conn.open || conn.sock.readyState !== 1) return;
      conn.sock.onmessage?.({ data: payload instanceof Uint8Array ? payload.slice().buffer : payload });
    }, at - this.clock.now());
  }

  // ---------------------------------------------------------------- protocol

  private onControl(conn: ServerConn, msg: ClientControl): void {
    switch (msg.type) {
      case 'hello': {
        this.stats.hellos++;
        if (msg.protocol !== PROTOCOL_VERSION || msg.rulesVersion !== DOC_RULES_VERSION) {
          this.send(conn, { type: 'error', code: 'version_mismatch', message: 'version', fatal: true });
          this.closePair(conn, 4009, 'version', false);
          return;
        }
        const granted = msg.clientGrant && /^grant-(\d+)$/.exec(msg.clientGrant);
        conn.clientId = granted ? Number(granted[1]) : this.nextClient++;
        conn.welcomed = true;
        this.send(conn, {
          type: 'welcome',
          protocol: PROTOCOL_VERSION,
          rulesVersion: DOC_RULES_VERSION,
          fileId: 'file-1',
          clientId: conn.clientId,
          clientGrant: `grant-${conn.clientId}`,
          user: { id: conn.user, name: conn.user },
          role: conn.role,
          color: PEER_COLORS[conn.clientId % PEER_COLORS.length],
          serverTime: this.clock.now(),
        });
        return;
      }
      case 'subscribe': {
        this.stats.subscribes++;
        if (this.subscribeBusy > 0) {
          this.subscribeBusy--;
          this.send(conn, { type: 'error', code: 'busy', message: 'catch-up failed; resubscribe', req: msg.req, retryAfterMs: 300, fatal: false });
          return;
        }
        const p = this.page(msg.pageId);
        if (msg.sinceSeq < p.retainedFrom - 1) {
          this.send(conn, { type: 'error', code: 'snapshot_stale', message: 'stale', req: msg.req, fatal: false });
          return;
        }
        const peers: PeerInfo[] = [...p.subs].map((c) => this.info(c));
        this.send(conn, { type: 'subscribed', req: msg.req, pageId: p.id, room: p.room, peers, others: 0 });
        for (const row of p.journal) if (row.seq > msg.sinceSeq) this.send(conn, row.frame);
        this.send(conn, { type: 'synced', room: p.room, seq: p.seq });
        for (const c of p.subs) this.send(c, { type: 'peer_joined', room: p.room, peer: this.info(conn) });
        p.subs.add(conn);
        conn.rooms.add(p);
        return;
      }
      case 'unsubscribe': {
        const p = [...conn.rooms].find((r) => r.room === msg.room);
        if (p) {
          this.leave(p, conn);
          conn.rooms.delete(p);
        }
        return;
      }
      default:
        return;
    }
  }

  private info(c: ServerConn): PeerInfo {
    return { clientId: c.clientId, userId: c.user, name: c.user, color: PEER_COLORS[c.clientId % PEER_COLORS.length], kind: 'human' };
  }

  private leave(p: Page, conn: ServerConn): void {
    if (!p.subs.delete(conn)) return;
    p.presence.delete(conn.clientId);
    for (const c of p.subs) this.send(c, { type: 'peer_left', room: p.room, clientId: conn.clientId });
  }

  private onBinary(conn: ServerConn, bytes: Uint8Array): void {
    const tag = bytes[0];
    if (tag === MsgTag.PING) {
      const m = decodeMsg(bytes);
      if (m.tag === MsgTag.PING) this.send(conn, encodeMsg({ tag: MsgTag.PONG, t: m.t }));
      return;
    }
    if (tag === MsgTag.PRESENCE) {
      const m = decodeMsg(bytes);
      if (m.tag !== MsgTag.PRESENCE) return;
      const p = [...conn.rooms].find((r) => r.room === m.room);
      if (!p) return;
      this.stats.presenceFrames++;
      let log = this.presenceLog.get(conn.clientId);
      if (!log) this.presenceLog.set(conn.clientId, (log = []));
      log.push(this.clock.now());
      if (m.presence.follow !== undefined) this.follows.set(conn.clientId, m.presence.follow);
      const { follow: _follow, ...relayed } = m.presence;
      p.presence.set(conn.clientId, { ...(p.presence.get(conn.clientId) ?? {}), ...relayed });
      p.dirty.add(conn.clientId);
      if (p.tick === null) {
        p.tick = this.clock.setTimeout(() => {
          p.tick = null;
          const entries = [...p.dirty].map((client) => ({ client, presence: p.presence.get(client) ?? {} }));
          p.dirty.clear();
          if (!entries.length) return;
          const frame = encodeMsg({ tag: MsgTag.PRESENCE_BATCH, room: p.room, others: 0, entries });
          for (const c of p.subs) this.send(c, frame);
        }, PRESENCE_TICK_MS);
      }
      return;
    }
    if (tag !== MsgTag.OPS) return;
    // header: tag room clientSeq, then the op list (scanned in place)
    const r = new ByteReader(bytes);
    r.u8();
    const room = r.varuint();
    const clientSeq = r.varuint();
    const p = [...conn.rooms].find((x) => x.room === room);
    if (!p) return;
    if (conn.role === 'viewer') {
      this.send(conn, { type: 'error', code: 'read_only', message: 'viewer', room, clientSeq, fatal: false });
      return;
    }
    this.stats.batches++;
    // busy floor (ADR 0202): after busy for j, everything > j is busy until j returns
    const floor = this.busyFloor.get(conn.clientId);
    const budget = this.busyBudget.get(conn.clientId) ?? 0;
    if ((floor !== undefined && clientSeq > floor) || budget > 0) {
      if (budget > 0) {
        this.busyBudget.set(conn.clientId, budget - 1);
        if (floor === undefined || clientSeq < floor) this.busyFloor.set(conn.clientId, clientSeq);
      }
      this.stats.busy++;
      this.send(conn, { type: 'error', code: 'busy', message: 'busy', room, clientSeq, retryAfterMs: 200, fatal: false });
      return;
    }
    if (floor === clientSeq) this.busyFloor.delete(conn.clientId);
    let d = p.dedupe.get(conn.clientId);
    if (!d) p.dedupe.set(conn.clientId, (d = { last: 0, acks: new Map() }));
    if (clientSeq <= d.last) {
      this.stats.deduped++;
      const cached = d.acks.get(clientSeq);
      if (cached) this.send(conn, encodeMsg({ tag: MsgTag.ACK, room, clientSeq, seq: cached.seq, rejected: cached.rejected }));
      return;
    }
    const start = r.pos;
    const res = scanBatch(bytes, start, bytes.length, conn.clientId, p.scan);
    if (!res.ok) {
      this.send(conn, { type: 'error', code: 'protocol_error', message: 'bad frame', room, clientSeq, fatal: false });
      return;
    }
    p.index.check(p.scan);
    const scan = p.scan;
    const rejected: Rejection[] = [];
    const w = new ByteWriter(bytes.length);
    let nAccepted = 0;
    for (let i = 0; i < scan.count; i++) if (scan.verdict[i]) rejected.push({ index: i, reason: scan.verdict[i] as RejectReason });
    else nAccepted++;
    let seq = 0;
    d.last = clientSeq;
    if (nAccepted) {
      seq = ++p.seq;
      w.varuint(nAccepted);
      for (let i = 0; i < scan.count; i++) if (!scan.verdict[i]) w.raw(bytes.subarray(scan.offset[i], scan.offset[i] + scan.length[i]));
      const ops = w.finish();
      const fw = new ByteWriter(ops.length + 16);
      fw.u8(MsgTag.BROADCAST);
      fw.varuint(room);
      fw.varuint(seq);
      fw.varuint(conn.clientId);
      fw.raw(ops);
      const frame = fw.finish();
      p.journal.push({ seq, client: conn.clientId, clientSeq, ops, frame });
      for (const c of p.subs) if (c !== conn) this.send(c, frame);
    }
    d.acks.set(clientSeq, { seq, rejected });
    if (d.acks.size > 128) d.acks.delete(d.acks.keys().next().value!);
    this.send(conn, encodeMsg({ tag: MsgTag.ACK, room, clientSeq, seq, rejected }));
  }
}
