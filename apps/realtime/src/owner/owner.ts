// Room-owner thread (ADR 0019/0020, docs/architecture/realtime.md). Owns the rooms of the files hashed to it:
// membership, structural indexes (lazy, budgeted), sequencing, dedupe, journal group commit, catch-up rings
// and tail reads, presence merge per tick. ACK and BROADCAST leave only after the journal commit.
// ADR 0203: presence interest data per room tick. ADR 0204: overload admission (gateway backlog, room queues,
// busy with a hint). ADR 0205: byte-log catch-up rings and ACK caches, batched room loads and dedupe reads.

import { getHeapStatistics } from 'node:v8';
import type { Logger, Sql } from '@linorahq/server-common';
import {
  ErrorCode,
  LARGE_ROOM_SUBSCRIBERS,
  LARGE_ROOM_TICK_DIVISOR,
  MAX_RELAYED_CURSORS,
  MAX_ROOM_SUBSCRIBERS,
  MAX_VISIBLE_CURSORS,
  MsgTag,
  OpKind,
  PRESENCE_TICK_MS,
  Reject,
  RING_BUDGET_BYTES,
  ROOM_IDLE_EVICT_MS,
  ROOM_RING_BYTES,
  STRUCT_INDEX_BUDGET_BYTES,
  STRUCT_INDEX_IDLE_MS,
  VIEWPORT_RELAY_MS,
  type BatchScan,
  type ErrorCode as ErrorCodeT,
  type PeerInfo,
  type ServerError,
  type StructIndex,
} from '@linorahq/shared';
import { G2O, O2G, SUB_AGENT, SUB_CAN_EDIT, SUB_HIDDEN, SUB_WRITE, getAscii, getF64, getU32, putF64, putU32, readSubscribe, utf8Bytes, type SubscribeReq } from '../msgs.ts';
import {
  CAT_MOTION,
  CAT_STATE,
  CAT_VIEWPORT,
  CAT_VIEWPORT_ALL,
  MAX_PRESENCE_BYTES,
  OWNER_TICK_OFFSET_MS,
  PF_CURSOR,
  PF_CURSOR_HIDDEN,
  PF_DRAG_END,
  PF_FOLLOW,
  PF_MOTION,
  PF_RELAY,
  PF_STATE,
  PF_VIEWPORT,
  PresenceTable,
  ROOM_HEADER,
  alignedInterval,
  entryBound,
  inView,
  putU16,
  putVaruint,
  varuintLen,
  writeEntry,
} from '../presence.ts';
import { RingReader, RingWriter } from '../ring.ts';
import { OWNER_STATS, Stats, type OwnerStats } from '../stats.ts';
import { createBatchScan, readSummary, scanBatch, structIndexFactory, trimScan } from '../validation.ts';
import { FrameLog } from './framelog.ts';
import { Journal, uuidBytes, type CommitItem } from './journal.ts';
import { CLIENT_BLOCK, type ClientRows, type PageDelta, type PageInfo, type Store } from './store.ts';

/** Committed ACKs remembered per client per room (2x MAX_INFLIGHT_BATCHES). */
const ACK_CACHE = 128;
/** Bytes of ACKs with rejections remembered per client per room (clean ACKs cost no bytes). */
const ACK_CACHE_BYTES = 256 * 1024;
/** Rebuilt ACKs (resends after a restart) remembered per client per room. */
const REBUILT_CACHE = 64;
/** Dedupe state of a client with no subscription in the room is dropped after this (journal covers later resends). */
const CLIENT_STATE_IDLE_MS = 5 * 60_000;
const BUSY_RETRY_MS = 500;
/** New clientIds per (file, user): burst and sustained rate per minute. */
const ALLOC_BURST = 60;
const ALLOC_PER_MIN = 60;
/**
 * Owner -> gateway backlog (bytes queued behind a full ring) above which new batches get busy: their ACKs and
 * broadcasts would only queue on the heap (ADR 0204).
 */
export const GW_BACKLOG_BUSY_BYTES = 8 * 1024 * 1024;
/** Catch-up tails pause while a gateway's backlog is above this. */
const TAIL_PAUSE_BYTES = 4 * 1024 * 1024;
/** Batches waiting per room (index loading, dedupe read); more get busy instead of queueing on the heap. */
export const ROOM_QUEUE_MAX = 256;

export interface OwnerInit {
  index: number;
  gateways: number;
  owners: number;
  fromGw: SharedArrayBuffer[];
  toGw: SharedArrayBuffer[];
  stats: SharedArrayBuffer;
}

interface Member {
  gw: number;
  conn: number;
  clientId: number;
  userId: string;
  userBytes: Uint8Array;
  name: string;
  color: string;
  flags: number;
  /** Subscribed to the room topics (synced live member). */
  live: boolean;
  /** Frames committed while this member waits for a Postgres tail (null = not catching up). */
  catchUp: Uint8Array[] | null;
  gone: boolean;
  /** Presence slot in the room tables (-1 for hidden members). */
  pres: number;
  presDirty: boolean;
  /** Pending refresh: its viewport changed or it started following someone (ADR 0203). */
  needRefresh: boolean;
  /** clientId it started following since the last refresh (0 = none). */
  refreshFollow: number;
  lastActive: number;
}

interface ClientState {
  /** Highest clientSeq processed for this page (sequenced, fully rejected, or committing). */
  maxSeq: number;
  /** Committed ACKs: key clientSeq, value seq, bytes only for ACKs with rejections (null until the first). */
  log: FrameLog | null;
  /** Batches still committing (the ACK goes to duplicates too when it lands). */
  pending: Map<number, Pending>;
  /** ACKs rebuilt for resends after a restart (verdicts not journaled). */
  rebuilt: Map<number, Uint8Array> | null;
  /** Journal rows loaded on resubscribe after a restart: clientSeq -> {seq, ops}. */
  journal: Map<number, { seq: number; ops: Uint8Array }> | null;
  lastUsed: number;
}

interface FileState {
  /** clientId -> clientSeq refused with busy: later batches are refused until it is resent (order). */
  floors: Map<number, number>;
  rooms: number;
}

interface Pending extends CommitItem {
  room: Room;
  member: Member;
  frame: Uint8Array | null;
  ack: Uint8Array;
  accepted: number;
  /** Accepted DELETE ops (pages.tail_deletes, ADR 0312). */
  deletes: number;
  rejectedCount: number;
  extra: Member[] | null;
}

interface Job {
  member: Member;
  data: Uint8Array;
  t0: number;
}

interface TailWaiter {
  member: Member;
  since: number;
  req: number;
}

class Room {
  readonly no: number;
  readonly pageId: string;
  readonly pageBytes: Uint8Array;
  fileId = '';
  file: FileState | null = null;
  state: 'loading' | 'ready' | 'gone' = 'loading';
  head = 0;
  next = 0;
  readonly members = new Map<number, Member>();
  visible = 0;
  readonly liveByGw: Int32Array;
  live = 0;
  /** Members waiting for a Postgres tail (frames committed meanwhile are queued for them). */
  catchingUp = 0;
  waiting: (() => void)[] = [];
  /** Recent BROADCAST frames for catch-up (key = seq), one byte buffer (ADR 0205). */
  readonly ring = new FrameLog(1 << 16, ROOM_RING_BYTES);
  // structural index
  index: StructIndex | null = null;
  indexBytes = 0;
  indexLoading = false;
  lastOpAt = 0;
  // serial op queue (only used while blocked on async work)
  queue: Job[] = [];
  blocked = 0;
  inflight = 0;
  readonly clients = new Map<number, ClientState>();
  // presence (ADR 0203): full state per slot, what changed since the last relay, interest data
  readonly full = new PresenceTable(8);
  dirty = new Uint8Array(8);
  /** Last relayed cursor per slot (NaN = none): the "previous position" for exit updates. */
  relX = new Float32Array(8).fill(NaN);
  relY = new Float32Array(8).fill(NaN);
  /** When the slot's viewport last went to everyone. */
  vpSentAt = new Float64Array(8);
  /** Viewport used at the slot's last refresh (x, y, w, h) and whether there was one. */
  lastVp = new Float32Array(32);
  lastVpSet = new Uint8Array(8);
  presFree: number[] = [];
  presNext = 0;
  presDirty: Member[] = [];
  refresh: Member[] = [];
  /** Followers per followed clientId. */
  readonly followed = new Map<number, number>();
  // tails
  tailWaiters: TailWaiter[] = [];
  tailRunning = false;
  evictTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(no: number, pageId: string, gateways: number) {
    this.no = no;
    this.pageId = pageId;
    this.pageBytes = uuidBytes(pageId);
    this.liveByGw = new Int32Array(gateways);
  }

  ensurePres(slot: number) {
    this.full.ensure(slot);
    if (slot < this.dirty.length) return;
    let cap = this.dirty.length * 2;
    while (cap <= slot) cap *= 2;
    const grow = <T extends Uint8Array | Float32Array | Float64Array>(a: T, per: number, fill?: number): T => {
      const b = new (a.constructor as new (n: number) => T)(cap * per);
      if (fill !== undefined) b.fill(fill);
      b.set(a as never);
      return b;
    };
    this.dirty = grow(this.dirty, 1);
    this.relX = grow(this.relX, 1, NaN);
    this.relY = grow(this.relY, 1, NaN);
    this.vpSentAt = grow(this.vpSentAt, 1);
    this.lastVp = grow(this.lastVp, 4);
    this.lastVpSet = grow(this.lastVpSet, 1);
  }

  resetPres(slot: number) {
    this.full.clear(slot);
    this.dirty[slot] = 0;
    this.relX[slot] = NaN;
    this.relY[slot] = NaN;
    this.vpSentAt[slot] = 0;
    this.lastVpSet[slot] = 0;
  }
}

const memberKey = (gw: number, conn: number) => conn * 64 + gw;

function readVaruint(b: Uint8Array, p: number): [number, number] {
  let r = 0;
  let m = 1;
  for (;;) {
    const x = b[p++];
    r += (x & 0x7f) * m;
    if (!(x & 0x80)) return [r, p];
    m *= 128;
  }
}

function encodeAck(room: number, clientSeq: number, seq: number, rejIdx: number[], rejReason: number[]): Uint8Array {
  let len = 1 + varuintLen(room) + varuintLen(clientSeq) + varuintLen(seq) + varuintLen(rejIdx.length);
  for (let i = 0; i < rejIdx.length; i++) len += varuintLen(rejIdx[i]) + 1;
  const b = new Uint8Array(len);
  b[0] = MsgTag.ACK;
  let p = putVaruint(b, 1, room);
  p = putVaruint(b, p, clientSeq);
  p = putVaruint(b, p, seq);
  p = putVaruint(b, p, rejIdx.length);
  for (let i = 0; i < rejIdx.length; i++) {
    p = putVaruint(b, p, rejIdx[i]);
    b[p++] = rejReason[i];
  }
  return b;
}

/** BROADCAST frame around an op list: tag room seq client opList. Returns [frame, opListOffset]. */
function broadcastFrame(room: number, seq: number, client: number, opsLen: number): [Uint8Array, number] {
  const head = 1 + varuintLen(room) + varuintLen(seq) + varuintLen(client);
  const f = new Uint8Array(head + opsLen);
  f[0] = MsgTag.BROADCAST;
  let p = putVaruint(f, 1, room);
  p = putVaruint(f, p, seq);
  putVaruint(f, p, client);
  return [f, head];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Owner {
  private readonly init: OwnerInit;
  private readonly log: Logger;
  private readonly store: Store;
  private readonly stats: OwnerStats;
  private readonly fromGw: RingReader[];
  private readonly toGw: RingWriter[];
  private readonly journal: Journal<Pending>;
  private readonly rooms = new Map<string, Room>();
  private readonly roomsByNo = new Map<number, Room>();
  private readonly files = new Map<string, FileState>();
  private nextRoomNo = 1;
  private readonly scan: BatchScan = createBatchScan(256, 1024);
  private readonly replayScan: BatchScan = createBatchScan(256, 1024);
  private readonly blocks = new Map<string, { next: number; end: number; waiters: ((cid: number) => void)[] | null }>();
  private readonly pageDeltas = new Map<string, PageDelta>();
  /** New-clientId token buckets per (file, user). */
  private readonly allocBuckets = new Map<string, { tokens: number; last: number }>();
  private presRooms = new Set<Room>();
  private presRoomsSpare = new Set<Room>();
  private tickNo = 0;
  private indexBytes = 0;
  private ringBytes = 0;
  private readonly indexBudget: number;
  private readonly ringBudget: number;
  private timers: ReturnType<typeof setInterval>[] = [];
  private stopTick: () => void = () => {};
  private presBuf = new Uint8Array(64 * 1024);
  private refBuf = new Uint8Array(16 * 1024);
  private flushingPages = false;
  private stopped = false;
  // batched reads (ADR 0205)
  private loadQueue: Room[] = [];
  private loadRunning = false;
  private lookupQueue: { room: Room; clientId: number; from: number; done: (r: ClientRows | null) => void }[] = [];
  private lookupRunning = false;
  private indexLoadsWaiting = 0;

  constructor(init: OwnerInit, store: Store, commitSql: Sql, log: Logger, budgets: { indexBytes?: number; ringBytes?: number } = {}) {
    this.init = init;
    this.log = log;
    this.store = store;
    this.stats = new Stats(OWNER_STATS, init.stats);
    this.fromGw = init.fromGw.map((s) => new RingReader(s));
    this.toGw = init.toGw.map((s) => new RingWriter(s));
    this.indexBudget = budgets.indexBytes ?? Math.floor(STRUCT_INDEX_BUDGET_BYTES / init.owners);
    this.ringBudget = budgets.ringBytes ?? Math.floor(RING_BUDGET_BYTES / init.owners);
    this.journal = new Journal<Pending>(commitSql, store.lane, {
      onCommitted: (items, ms, rows) => this.onCommitted(items, ms, rows),
      onFailed: (items, err) => this.onCommitFailed(items, err),
    });
  }

  start(): void {
    for (let g = 0; g < this.fromGw.length; g++) {
      const gw = g;
      void this.fromGw[g].run((type, a, b, buf, off, len) => {
        try {
          this.dispatch(gw, type, a, b, buf, off, len);
        } catch (err) {
          this.log.error('gateway message failed', { err, type });
        }
      });
    }
    // 8 ms after the gateways' aligned flush, so a cursor waits for one tick, not two (presence p99 < 100 ms)
    this.stopTick = alignedInterval(PRESENCE_TICK_MS, OWNER_TICK_OFFSET_MS, () => this.presenceTick());
    this.timers.push(setInterval(() => void this.maintain(), 1000));
  }

  /** Commits everything accepted so far (drain). */
  async flush(): Promise<void> {
    await this.journal.flush();
    await this.flushPages();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stopTick();
    for (const t of this.timers) clearInterval(t);
    for (const r of this.fromGw) r.stop();
    await this.flush();
  }

  // ---------------------------------------------------------------- dispatch

  private dispatch(gw: number, type: number, a: number, b: number, buf: Uint8Array, off: number, len: number) {
    switch (type) {
      case G2O.OPS:
        return this.onOps(gw, a, b, buf, off, len);
      case G2O.PRESENCE:
        return this.onPresence(gw, a, b, buf, off, len);
      case G2O.SUBSCRIBE:
        return this.onSubscribe(gw, a, readSubscribe(buf, off));
      case G2O.UNSUBSCRIBE:
        return this.onUnsubscribe(gw, a, b);
      case G2O.ALLOC_CLIENT:
        return this.onAllocClient(gw, a, getAscii(buf, off, 36), getAscii(buf, off + 36, len - 36));
    }
  }

  private sendText(gw: number, conn: number, obj: unknown) {
    this.toGw[gw].write(O2G.SEND_TEXT, conn, 0, utf8Bytes(JSON.stringify(obj)));
  }

  private sendError(gw: number, conn: number, code: ErrorCodeT, message: string, extra: Partial<ServerError> = {}) {
    const e: ServerError = { type: 'error', code, message, fatal: false, ...extra };
    this.sendText(gw, conn, e);
  }

  private sendBin(m: Member, bytes: Uint8Array, start = 0, end = bytes.length) {
    if (!m.gone) this.toGw[m.gw].write(O2G.SEND_BIN, m.conn, 0, bytes, start, end);
  }

  /** Largest owner -> gateway backlog (bytes queued behind full rings). */
  private gwBacklog(): number {
    let max = 0;
    for (const w of this.toGw) if (w.backlogBytes > max) max = w.backlogBytes;
    return max;
  }

  // ---------------------------------------------------------------- rooms and subscriptions

  private fileState(fileId: string): FileState {
    let f = this.files.get(fileId);
    if (!f) this.files.set(fileId, (f = { floors: new Map(), rooms: 0 }));
    return f;
  }

  private onSubscribe(gw: number, conn: number, req: SubscribeReq) {
    let room = this.rooms.get(req.pageId);
    if (!room) {
      room = new Room(this.nextRoomNo++ * this.init.owners + this.init.index, req.pageId, this.init.gateways);
      this.rooms.set(req.pageId, room);
      this.roomsByNo.set(room.no, room);
      this.queueRoomLoad(room);
    }
    if (room.state === 'loading') {
      const r = room;
      room.waiting.push(() => this.subscribe(r, gw, conn, req));
      return;
    }
    this.subscribe(room, gw, conn, req);
  }

  /** Room loads are batched: one page + head query for every room opened meanwhile (ADR 0205). */
  private queueRoomLoad(room: Room) {
    this.loadQueue.push(room);
    if (this.loadRunning) return;
    this.loadRunning = true;
    setImmediate(() => void this.runRoomLoads());
  }

  private async runRoomLoads() {
    try {
      while (this.loadQueue.length && !this.stopped) {
        const batch = this.loadQueue.splice(0, 512);
        this.stats.inc('pageLookups');
        let infos: Map<string, PageInfo> | null = null;
        try {
          infos = await this.store.pageInfos(batch.map((r) => r.pageId));
        } catch (err) {
          this.log.error('room load failed', { err, rooms: batch.length });
        }
        for (const room of batch) this.finishRoomLoad(room, infos?.get(room.pageId) ?? null);
      }
    } finally {
      this.loadRunning = false;
    }
  }

  private finishRoomLoad(room: Room, info: PageInfo | null) {
    if (!info) room.state = 'gone';
    else {
      room.fileId = info.fileId;
      room.head = room.next = info.head;
      room.state = 'ready';
      room.file = this.fileState(info.fileId);
      room.file.rooms++;
    }
    const waiting = room.waiting;
    room.waiting = [];
    for (const w of waiting) w();
    if (room.state === 'gone') this.dropRoom(room);
    this.updateGauges();
  }

  /** Dedupe reads of resubscribing clients are batched across rooms (ADR 0205). */
  private queueClientLookup(room: Room, clientId: number, from: number, done: (r: ClientRows | null) => void) {
    this.lookupQueue.push({ room, clientId, from, done });
    if (this.lookupRunning) return;
    this.lookupRunning = true;
    setImmediate(() => void this.runClientLookups());
  }

  private async runClientLookups() {
    try {
      while (this.lookupQueue.length && !this.stopped) {
        const batch = this.lookupQueue.splice(0, 512);
        this.stats.inc('clientLookups');
        let res: ClientRows[] | null = null;
        try {
          res = await this.store.clientRowsBatch(batch.map((x) => ({ pageId: x.room.pageId, clientId: x.clientId, fromClientSeq: x.from })));
        } catch (err) {
          this.log.warn('dedupe journal read failed', { err, lookups: batch.length });
        }
        for (let i = 0; i < batch.length; i++) batch[i].done(res ? res[i] : null);
      }
    } finally {
      this.lookupRunning = false;
    }
  }

  private subscribe(room: Room, gw: number, conn: number, req: SubscribeReq) {
    const key = memberKey(gw, conn);
    if (room.state !== 'ready' || room.fileId !== req.fileId) {
      return this.sendError(gw, conn, ErrorCode.NOT_FOUND, 'page not found in this file', { req: req.req });
    }
    if (room.members.has(key)) return this.sendError(gw, conn, ErrorCode.PROTOCOL, 'already subscribed to this page', { req: req.req, room: room.no });
    if (room.members.size >= MAX_ROOM_SUBSCRIBERS) return this.sendError(gw, conn, ErrorCode.ROOM_FULL, 'room is full', { req: req.req });
    const write = (req.flags & SUB_WRITE) !== 0;
    if (!write && req.sinceSeq > room.head) return this.sendError(gw, conn, ErrorCode.SEQ_AHEAD, `sinceSeq ${req.sinceSeq} is ahead of ${room.head}`, { req: req.req });
    if (room.evictTimer) {
      clearTimeout(room.evictTimer);
      room.evictTimer = null;
    }
    const m: Member = {
      gw,
      conn,
      clientId: req.clientId,
      userId: req.userId,
      userBytes: uuidBytes(req.userId),
      name: req.name,
      color: req.color.trim(),
      flags: req.flags,
      live: false,
      catchUp: null,
      gone: false,
      pres: -1,
      presDirty: false,
      needRefresh: false,
      refreshFollow: 0,
      lastActive: 0,
    };
    room.members.set(key, m);
    this.stats.inc('members');
    if (req.pendingFrom >= 0 && req.clientId > 0 && req.flags & SUB_CAN_EDIT) {
      // Resume after reconnect/restart: learn which of this client's batches are durable before any op arrives.
      room.blocked++;
      this.queueClientLookup(room, req.clientId, req.pendingFrom, (r) => {
        if (r) {
          const cs = this.clientState(room, req.clientId);
          if (r.maxClientSeq > cs.maxSeq) cs.maxSeq = r.maxClientSeq;
          cs.journal = new Map(r.rows.map((x) => [x.clientSeq, { seq: x.seq, ops: x.ops }]));
        }
        room.blocked--;
        if (!m.gone) this.finishSubscribe(room, m, req);
        this.runQueue(room);
      });
      return;
    }
    this.finishSubscribe(room, m, req);
  }

  private finishSubscribe(room: Room, m: Member, req: SubscribeReq) {
    const write = (m.flags & SUB_WRITE) !== 0;
    const hidden = (m.flags & SUB_HIDDEN) !== 0;
    const w = this.toGw[m.gw];
    const subscribed = (peers: PeerInfo[], others: number) => {
      const json = utf8Bytes(JSON.stringify({ type: 'subscribed', req: req.req, pageId: room.pageId, room: room.no, peers, others }));
      const off = w.reserve(O2G.SUBSCRIBED, m.conn, room.no, 1 + json.length);
      w.target[off] = write ? 1 : 0;
      w.target.set(json, off + 1);
      w.commit();
    };
    if (write) {
      subscribed([], 0);
      w.write(O2G.SYNCED, m.conn, room.no, utf8Bytes(JSON.stringify({ type: 'synced', room: room.no, seq: room.head })));
      return;
    }
    const others = [...room.members.values()].filter((x) => x !== m && !(x.flags & SUB_HIDDEN) && !x.gone);
    others.sort((a, b) => b.lastActive - a.lastActive);
    const shown = others.slice(0, MAX_RELAYED_CURSORS);
    subscribed(shown.map(peerInfo), others.length - shown.length);
    if (!hidden) {
      m.pres = room.presFree.length ? room.presFree.pop()! : room.presNext++;
      room.ensurePres(m.pres);
      room.resetPres(m.pres);
      room.visible++;
      this.publishText(room, -1, { type: 'peer_joined', room: room.no, peer: peerInfo(m) });
    }
    const since = req.sinceSeq;
    if (since >= room.head) return this.goLive(room, m);
    const ring = room.ring;
    if (ring.count && ring.firstKey() <= since + 1) {
      const buf = ring.frameBuf();
      for (let i = ring.firstAfter(since); i < ring.count; i++) this.sendBin(m, buf, ring.frameOff(i), ring.frameOff(i) + ring.frameLen(i));
      return this.goLive(room, m);
    }
    m.catchUp = [];
    room.catchingUp++;
    room.tailWaiters.push({ member: m, since, req: req.req });
    if (!room.tailRunning) {
      room.tailRunning = true;
      setImmediate(() => void this.runTail(room));
    }
  }

  private endCatchUp(room: Room, m: Member) {
    if (m.catchUp) {
      m.catchUp = null;
      room.catchingUp--;
    }
  }

  /** One Postgres read per batch of waiting subscribers (reconnect storms share it). */
  private async runTail(room: Room) {
    while (room.tailWaiters.length) {
      const waiters = room.tailWaiters;
      room.tailWaiters = [];
      let from = Infinity;
      for (const t of waiters) from = Math.min(from, t.since);
      const until = room.head;
      const firstSeq = new Map<TailWaiter, number>();
      this.stats.inc('tailReads');
      try {
        await this.store.tail(room.pageId, from, until, async (rows) => {
          // never flood a gateway that is behind: its backlog would only grow on the heap (ADR 0204)
          while (this.gwBacklog() > TAIL_PAUSE_BYTES && !this.stopped) await sleep(5);
          for (const r of rows) {
            const [frame, off] = broadcastFrame(room.no, r.seq, r.clientId, r.ops.length);
            frame.set(r.ops, off);
            for (const t of waiters) {
              if (t.member.gone || r.seq <= t.since) continue;
              if (!firstSeq.has(t)) firstSeq.set(t, r.seq);
              this.sendBin(t.member, frame);
            }
          }
        });
        for (const t of waiters) {
          const m = t.member;
          if (m.gone) continue;
          const first = firstSeq.get(t);
          if (until > t.since && first !== t.since + 1) {
            // The journal no longer holds seq since+1: the client must refetch the snapshot.
            this.endCatchUp(room, m);
            this.sendError(m.gw, m.conn, ErrorCode.SNAPSHOT_STALE, `journal no longer holds seq ${t.since + 1}; refetch the snapshot`, { req: t.req, room: room.no });
            this.removeMember(room, memberKey(m.gw, m.conn), m);
            this.toGw[m.gw].signal(O2G.KICK, m.conn, room.no);
            continue;
          }
          const buffered = m.catchUp ?? [];
          this.endCatchUp(room, m);
          for (const f of buffered) this.sendBin(m, f);
          this.goLive(room, m);
        }
      } catch (err) {
        this.log.error('tail read failed', { err, pageId: room.pageId });
        for (const t of waiters) {
          if (t.member.gone) continue;
          this.endCatchUp(room, t.member);
          this.sendError(t.member.gw, t.member.conn, ErrorCode.BUSY, 'catch-up failed; resubscribe', { req: t.req, room: room.no, retryAfterMs: BUSY_RETRY_MS });
          this.removeMember(room, memberKey(t.member.gw, t.member.conn), t.member);
          this.toGw[t.member.gw].signal(O2G.KICK, t.member.conn, room.no);
        }
      }
    }
    room.tailRunning = false;
  }

  private goLive(room: Room, m: Member) {
    m.live = true;
    room.liveByGw[m.gw]++;
    room.live++;
    this.toGw[m.gw].write(O2G.SYNCED, m.conn, room.no, utf8Bytes(JSON.stringify({ type: 'synced', room: room.no, seq: room.head })));
    if (m.flags & SUB_HIDDEN) return;
    // initial presence: full state of the most recently active peers
    const peers = [...room.members.values()].filter((x) => x !== m && x.pres >= 0 && (room.full.flags[x.pres] & PF_RELAY) !== 0);
    if (!peers.length) return;
    peers.sort((a, b) => b.lastActive - a.lastActive);
    const list = peers.slice(0, MAX_RELAYED_CURSORS);
    const n = this.encodeInitial(room, list, Math.max(0, room.visible - 1 - list.length));
    if (n > 0) this.sendBin(m, this.presBuf, 0, n);
  }

  private onUnsubscribe(gw: number, conn: number, roomNo: number) {
    const room = this.roomsByNo.get(roomNo);
    if (!room) return;
    const key = memberKey(gw, conn);
    const m = room.members.get(key);
    if (m) this.removeMember(room, key, m);
  }

  private removeMember(room: Room, key: number, m: Member) {
    m.gone = true;
    room.members.delete(key);
    this.stats.inc('members', -1);
    this.endCatchUp(room, m);
    if (m.live) {
      room.liveByGw[m.gw]--;
      room.live--;
    }
    if (m.pres >= 0) {
      const f = room.full.flags[m.pres] & PF_FOLLOW ? room.full.follow[m.pres] : 0;
      if (f) this.unfollow(room, f);
      room.resetPres(m.pres);
      room.presFree.push(m.pres);
      m.pres = -1;
      room.visible--;
      this.publishText(room, -1, { type: 'peer_left', room: room.no, clientId: m.clientId });
    }
    if (room.members.size === 0 && !room.evictTimer) {
      room.evictTimer = setTimeout(() => {
        room.evictTimer = null;
        this.maybeEvict(room);
      }, ROOM_IDLE_EVICT_MS);
    }
  }

  private unfollow(room: Room, target: number) {
    const n = (room.followed.get(target) ?? 0) - 1;
    if (n > 0) room.followed.set(target, n);
    else room.followed.delete(target);
  }

  private maybeEvict(room: Room) {
    if (room.members.size > 0) return;
    if (room.inflight > 0 || room.queue.length || room.blocked || room.indexLoading || room.tailRunning) {
      room.evictTimer = setTimeout(() => {
        room.evictTimer = null;
        this.maybeEvict(room);
      }, 1000);
      return;
    }
    this.dropRoom(room);
  }

  private dropRoom(room: Room) {
    if (this.rooms.get(room.pageId) === room) this.rooms.delete(room.pageId);
    this.roomsByNo.delete(room.no);
    this.dropIndex(room);
    this.ringBytes -= room.ring.clear();
    this.presRooms.delete(room);
    if (room.file && --room.file.rooms === 0) this.files.delete(room.fileId);
    room.state = 'gone';
    this.updateGauges();
  }

  private publishText(room: Room, skipConnPlus1: number, obj: unknown) {
    if (room.live === 0) return;
    const bytes = utf8Bytes(JSON.stringify(obj));
    for (let g = 0; g < room.liveByGw.length; g++) if (room.liveByGw[g] > 0) this.toGw[g].write(O2G.PUBLISH_TEXT, skipConnPlus1 < 0 ? 0 : skipConnPlus1, room.no, bytes);
  }

  // ---------------------------------------------------------------- clientIds

  private onAllocClient(gw: number, conn: number, fileId: string, userId: string) {
    const reply = (cid: number) => {
      const w = this.toGw[gw];
      const off = w.reserve(O2G.CLIENT_ID, conn, 0, 4);
      putU32(w.target, off, cid >>> 0);
      w.commit();
    };
    // Each allocation consumes file id space (16M per file lifetime): cap new clientIds per user and file.
    // Reconnects present their grant and allocate nothing, so legitimate use stays far below this.
    const key = `${fileId}|${userId}`;
    const now = Date.now();
    let bucket = this.allocBuckets.get(key);
    if (!bucket) this.allocBuckets.set(key, (bucket = { tokens: ALLOC_BURST, last: now }));
    bucket.tokens = Math.min(ALLOC_BURST, bucket.tokens + ((now - bucket.last) * ALLOC_PER_MIN) / 60_000);
    bucket.last = now;
    if (bucket.tokens < 1) return reply(-2);
    bucket.tokens--;
    let b = this.blocks.get(fileId);
    if (b && b.next < b.end) return reply(b.next++);
    if (b?.waiters) return void b.waiters.push(reply);
    if (!b) this.blocks.set(fileId, (b = { next: 0, end: 0, waiters: null }));
    const blk = b;
    blk.waiters = [reply];
    this.store
      .allocClientBlock(fileId)
      .then((start) => {
        const waiters = blk.waiters ?? [];
        blk.waiters = null;
        if (start === null) {
          this.blocks.delete(fileId);
          for (const w of waiters) w(-1);
          return;
        }
        blk.next = start;
        blk.end = start + CLIENT_BLOCK;
        for (const w of waiters) w(blk.next < blk.end ? blk.next++ : -1);
      })
      .catch((err) => {
        this.log.error('clientId block allocation failed', { err });
        const waiters = blk.waiters ?? [];
        this.blocks.delete(fileId);
        for (const w of waiters) w(-1);
      });
  }

  // ---------------------------------------------------------------- ops

  private clientState(room: Room, clientId: number): ClientState {
    let cs = room.clients.get(clientId);
    if (!cs) room.clients.set(clientId, (cs = { maxSeq: 0, log: null, pending: new Map(), rebuilt: null, journal: null, lastUsed: 0 }));
    cs.lastUsed = Date.now();
    return cs;
  }

  private onOps(gw: number, conn: number, roomNo: number, buf: Uint8Array, off: number, len: number) {
    const t0 = performance.now();
    const room = this.roomsByNo.get(roomNo);
    const m = room?.members.get(memberKey(gw, conn));
    if (!room || !m) {
      return this.sendError(gw, conn, ErrorCode.NOT_FOUND, 'room not subscribed', { room: roomNo, clientSeq: getF64(buf, off + 4) });
    }
    if (!(m.flags & SUB_CAN_EDIT)) {
      return this.sendError(gw, conn, ErrorCode.READ_ONLY, 'this subscription cannot edit', { room: roomNo, clientSeq: getF64(buf, off + 4) });
    }
    if (room.blocked || room.queue.length || !room.index) {
      if (room.queue.length >= ROOM_QUEUE_MAX) return this.busy(room, m, getU32(buf, off), getF64(buf, off + 4), 'room queue is full', 0);
      room.queue.push({ member: m, data: buf.slice(off, off + len), t0 });
      if (!room.index && !room.indexLoading && !room.blocked) void this.loadIndex(room);
      return;
    }
    this.processOps(room, m, buf, off, len, t0);
  }

  private runQueue(room: Room) {
    while (room.queue.length && !room.blocked && room.index) {
      // A batch whose author already left is still sequenced; a resend after reconnect dedupes.
      const job = room.queue.shift()!;
      this.processOps(room, job.member, job.data, 0, job.data.length, job.t0);
    }
    if (room.queue.length && !room.index && !room.indexLoading && !room.blocked) void this.loadIndex(room);
  }

  /**
   * busy for clientSeq: sets this owner's floor for (file, clientId) and tells the author's gateway, which sets the
   * connection's floor (later batches are refused there) and sends the error with its retry delay (ADR 0204).
   */
  private busy(room: Room, m: Member, clientId: number, clientSeq: number, message: string, hintMs = 0) {
    this.stats.inc('busy');
    const floors = room.file!.floors;
    const f = floors.get(clientId);
    if (f === undefined || clientSeq < f) floors.set(clientId, clientSeq);
    if (m.gone) return;
    const msg = utf8Bytes(message);
    const w = this.toGw[m.gw];
    const off = w.reserve(O2G.BUSY, m.conn, room.no, 14 + msg.length);
    const t = w.target;
    putF64(t, off, clientSeq);
    putU32(t, off + 8, Math.min(60_000, Math.max(hintMs, BUSY_RETRY_MS)));
    putU16(t, off + 12, msg.length);
    t.set(msg, off + 14);
    w.commit();
  }

  /** Fills this.scan for the batch at buf[off..end): from the summary, or by re-scanning big batches (SR-03). */
  private loadScan(buf: Uint8Array, off: number, end: number, clientId: number, opsStart: number): number {
    const scan = this.scan;
    const r = readSummary(buf, off + 16, scan);
    if (!r.rescan) return r.base;
    this.stats.inc('rescans');
    const res = scanBatch(buf, opsStart, end, clientId, scan);
    // the gateway accepted the framing; the same bytes and clientId give the same verdicts
    return res.ok ? opsStart : -1;
  }

  /** Dedupe, structural check, sequencing; queues the batch for the journal. Payload at buf[off, off + len). */
  private processOps(room: Room, m: Member, buf: Uint8Array, off: number, len: number, t0: number) {
    const clientId = getU32(buf, off);
    const clientSeq = getF64(buf, off + 4);
    const sumLen = getU32(buf, off + 12);
    const opsStart = off + 16 + sumLen;
    this.stats.inc('batches');
    // order: after busy for clientSeq j, refuse every later batch of this client until j is resent
    const floors = room.file!.floors;
    if (floors.size) {
      const f = floors.get(clientId);
      if (f !== undefined) {
        if (clientSeq > f) return this.busy(room, m, clientId, clientSeq, `resend from clientSeq ${f}`);
        // only j itself lifts the floor: an older resend (a duplicate) must not let j+1.. overtake j
        if (clientSeq === f) floors.delete(clientId);
      }
    }
    const cs = this.clientState(room, clientId);
    if (clientSeq <= cs.maxSeq) return this.duplicate(room, m, cs, clientSeq, buf, off, off + len, opsStart);
    if (this.journal.overloaded(t0)) return this.busy(room, m, clientId, clientSeq, 'journal commit is lagging', this.journal.lagMs());
    if (this.gwBacklog() > GW_BACKLOG_BUSY_BYTES) {
      this.stats.inc('backpressureBusy');
      return this.busy(room, m, clientId, clientSeq, 'gateway backlog');
    }
    const scan = this.scan;
    const base = this.loadScan(buf, off, off + len, clientId, opsStart);
    if (base < 0) {
      this.log.error('batch failed to re-scan on the owner', { pageId: room.pageId, clientId, clientSeq });
      return this.sendError(m.gw, m.conn, ErrorCode.PROTOCOL, 'malformed op list', { room: room.no, clientSeq });
    }
    scan.client = clientId;
    const n = scan.count;
    const idx = room.index!;
    const before = idx.bytes;
    const tc = performance.now();
    idx.check(scan);
    if (n > 0) this.stats.observe('checkNs', ((performance.now() - tc) * 1e6) / n);
    if (idx.bytes !== before) {
      this.indexBytes += idx.bytes - before;
      room.indexBytes = idx.bytes;
    }
    room.lastOpAt = Date.now();
    // accepted op bytes, rejections
    const rejIdx: number[] = [];
    const rejReason: number[] = [];
    let accepted = 0;
    let acceptedBytes = 0;
    let deletes = 0;
    for (let i = 0; i < n; i++) {
      if (scan.verdict[i] === 0) {
        accepted++;
        acceptedBytes += scan.length[i];
        if (scan.opKind[i] === OpKind.DELETE) deletes++;
      } else {
        rejIdx.push(i);
        rejReason.push(scan.verdict[i]);
      }
    }
    this.stats.inc('opsAccepted', accepted);
    this.stats.inc('opsRejected', n - accepted);
    const seq = accepted > 0 ? ++room.next : 0;
    let frame: Uint8Array | null = null;
    let ops: Uint8Array = EMPTY;
    if (accepted > 0) {
      const opsLen = varuintLen(accepted) + acceptedBytes;
      const [f, fo] = broadcastFrame(room.no, seq, clientId, opsLen);
      let p = putVaruint(f, fo, accepted);
      for (let i = 0; i < n; i++) {
        if (scan.verdict[i] !== 0) continue;
        const s = opsStart + scan.offset[i] - base;
        f.set(buf.subarray(s, s + scan.length[i]), p);
        p += scan.length[i];
      }
      frame = f;
      ops = f.subarray(fo);
    }
    trimScan(scan);
    const item: Pending = {
      pageBytes: room.pageBytes,
      seq,
      clientId,
      clientSeq,
      userBytes: m.userBytes,
      ops,
      t0,
      room,
      member: m,
      frame,
      ack: encodeAck(room.no, clientSeq, seq, rejIdx, rejReason),
      accepted,
      deletes,
      rejectedCount: rejIdx.length,
      extra: null,
    };
    cs.maxSeq = clientSeq;
    cs.pending.set(clientSeq, item);
    room.inflight++;
    this.journal.add(item);
    this.stats.set('backlogBytes', this.journal.backlogBytes);
  }

  /** Committed ACK into the client's log: clean ones as (clientSeq, seq) only, others with their bytes. */
  private rememberCommitted(cs: ClientState, it: Pending) {
    cs.pending.delete(it.clientSeq);
    cs.log ??= new FrameLog(ACK_CACHE, ACK_CACHE_BYTES);
    if (it.rejectedCount === 0) cs.log.append(it.clientSeq, it.seq);
    else cs.log.append(it.clientSeq, it.seq, it.ack);
  }

  private rememberRebuilt(cs: ClientState, clientSeq: number, ack: Uint8Array) {
    cs.rebuilt ??= new Map();
    cs.rebuilt.set(clientSeq, ack);
    if (cs.rebuilt.size > REBUILT_CACHE) cs.rebuilt.delete(cs.rebuilt.keys().next().value!);
  }

  /** A resent batch (clientSeq <= highest processed): answer with the original verdict, never re-sequence. */
  private duplicate(room: Room, m: Member, cs: ClientState, clientSeq: number, buf: Uint8Array, off: number, end: number, opsStart: number) {
    this.stats.inc('duplicates');
    const pending = cs.pending.get(clientSeq);
    if (pending) {
      (pending.extra ??= []).push(m);
      return;
    }
    const log = cs.log;
    const i = log ? log.find(clientSeq) : -1;
    if (i >= 0) {
      const len = log!.frameLen(i);
      if (len > 0) return this.sendBin(m, log!.frameBuf(), log!.frameOff(i), log!.frameOff(i) + len);
      return this.sendBin(m, encodeAck(room.no, clientSeq, log!.val(i), NO_INTS, NO_INTS));
    }
    const prev = cs.rebuilt?.get(clientSeq);
    if (prev) return this.sendBin(m, prev);
    const scan = this.scan;
    const base = this.loadScan(buf, off, end, getU32(buf, off), opsStart);
    if (base < 0) return;
    const n = scan.count;
    const rejIdx: number[] = [];
    const rejReason: number[] = [];
    const row = cs.journal?.get(clientSeq);
    let seq = 0;
    if (row) {
      // Rebuild verdicts: accepted ops are, in order, a subsequence of the original batch (byte-identical).
      seq = row.seq;
      let [, jp] = readVaruint(row.ops, 0);
      for (let k = 0; k < n; k++) {
        const s = opsStart + scan.offset[k] - base;
        const l = scan.length[k];
        let same = jp + l <= row.ops.length;
        for (let q = 0; same && q < l; q++) if (row.ops[jp + q] !== buf[s + q]) same = false;
        if (same) jp += l;
        else {
          rejIdx.push(k);
          rejReason.push(scan.verdict[k] || Reject.NODE_MISSING);
        }
      }
    } else {
      // processed before but never journaled: every op was rejected the first time
      for (let k = 0; k < n; k++) {
        rejIdx.push(k);
        rejReason.push(scan.verdict[k] || Reject.NODE_MISSING);
      }
    }
    trimScan(scan);
    const ack = encodeAck(room.no, clientSeq, seq, rejIdx, rejReason);
    this.rememberRebuilt(cs, clientSeq, ack);
    this.sendBin(m, ack);
  }

  // ---------------------------------------------------------------- journal callbacks

  private onCommitted(items: Pending[], ms: number, rows: number) {
    if (rows > 0) {
      this.stats.inc('commits');
      this.stats.observe('commitMs', ms);
      this.stats.observe('commitRows', rows);
    }
    const now = performance.now();
    for (const it of items) {
      const room = it.room;
      room.inflight--;
      if (it.seq > 0 && it.frame) {
        this.stats.inc('batchesCommitted');
        room.head = it.seq;
        this.ringBytes += room.ring.append(it.seq, 0, it.frame);
        const d = this.pageDeltas.get(room.pageId);
        if (d) {
          d.head = it.seq;
          d.ops += it.accepted;
          d.bytes += it.ops.length;
          d.deletes += it.deletes;
          d.at = Date.now();
        } else this.pageDeltas.set(room.pageId, { head: it.seq, ops: it.accepted, bytes: it.ops.length, deletes: it.deletes, at: Date.now() });
        // one buffer per gateway with live subscribers; the author's gateway skips the author
        if (room.live > 0) {
          for (let g = 0; g < room.liveByGw.length; g++) {
            if (room.liveByGw[g] === 0) continue;
            const skip = g === it.member.gw && it.member.live && !it.member.gone ? it.member.conn + 1 : 0;
            this.toGw[g].write(O2G.PUBLISH_BIN, skip, room.no, it.frame);
          }
        }
        if (room.catchingUp > 0) for (const mm of room.members.values()) if (mm.catchUp) mm.catchUp.push(it.frame);
      }
      const cs = room.clients.get(it.clientId);
      if (cs && cs.pending.get(it.clientSeq) === it) this.rememberCommitted(cs, it);
      this.sendBin(it.member, it.ack);
      if (it.extra) for (const x of it.extra) this.sendBin(x, it.ack);
      this.stats.observe('ackMs', now - it.t0);
    }
    this.stats.set('backlogBytes', this.journal.backlogBytes);
  }

  /**
   * Non-transient COPY failure. A unique violation means another writer advanced a page (split brain or a
   * stale head): rooms whose durable head moved are reset (their batches answer busy, the clients resend
   * and dedupe against the journal); the others are retried.
   */
  private async onCommitFailed(items: Pending[], err: unknown): Promise<Pending[]> {
    this.stats.inc('commitErrors');
    this.log.error('journal commit failed', { err, batches: items.length });
    const pageIds = [...new Set(items.map((i) => i.room.pageId))];
    let heads: Map<string, number>;
    try {
      heads = await this.store.heads(pageIds);
    } catch {
      return items; // database unreachable: keep retrying; new batches get busy through the lag check
    }
    const bad = new Set<Room>();
    for (const it of items) if (it.seq > 0 && (heads.get(it.room.pageId) ?? 0) >= it.seq) bad.add(it.room);
    if (!bad.size && (err as { code?: string }).code !== '23505') {
      for (const it of items) bad.add(it.room); // permanent error not explained by a seq race: reset all
    }
    // Newer batches of the reset rooms are still queued behind: they were sequenced on the stale head too.
    const dropped = items.filter((it) => bad.has(it.room)).concat(this.journal.removeWhere((it) => bad.has(it.room)));
    const retry = items.filter((it) => !bad.has(it.room));
    const rollback = new Map<ClientState, number>();
    for (const it of dropped) {
      it.room.inflight--;
      const cs = it.room.clients.get(it.clientId);
      if (cs) {
        cs.pending.delete(it.clientSeq);
        const r = rollback.get(cs);
        if (r === undefined || it.clientSeq - 1 < r) rollback.set(cs, it.clientSeq - 1);
      }
      this.busy(it.room, it.member, it.clientId, it.clientSeq, 'commit conflict; resend');
      if (it.extra) for (const x of it.extra) this.busy(it.room, x, it.clientId, it.clientSeq, 'commit conflict; resend');
    }
    for (const [cs, max] of rollback) cs.maxSeq = Math.min(cs.maxSeq, max);
    for (const room of bad) {
      room.head = room.next = heads.get(room.pageId) ?? room.head;
      this.dropIndex(room);
      this.ringBytes -= room.ring.clear();
    }
    return retry;
  }

  // ---------------------------------------------------------------- structural index

  private async loadIndex(room: Room) {
    if (room.indexLoading || room.index) return;
    room.indexLoading = true;
    this.indexLoadsWaiting++;
    this.stats.set('indexWaiting', this.indexLoadsWaiting);
    try {
      this.makeIndexRoom(room);
      const head = room.head;
      const structure = await this.store.structure(room.pageId, head);
      const idx = structure ? structIndexFactory.fromStructure(structure.bytes) : structIndexFactory.empty();
      const scan = this.replayScan;
      await this.store.tail(
        room.pageId,
        structure?.seq ?? 0,
        head,
        (rows) => {
          for (const r of rows) {
            const res = scanBatch(r.ops, 0, r.ops.length, r.clientId, scan);
            if (res.ok) idx.replay(scan);
            else this.log.warn('journal row failed to scan during index replay', { pageId: room.pageId, seq: r.seq });
          }
        },
        256,
        'slow',
      );
      trimScan(scan);
      if (room.state === 'gone') return;
      room.index = idx;
      room.indexBytes = idx.bytes;
      this.indexBytes += idx.bytes;
      this.stats.inc('indexLoads');
      if (this.indexBytes > this.indexBudget) this.makeIndexRoom(room);
      if (this.indexBytes > this.indexBudget) {
        // Budget full of active rooms: shed this room's load until others go idle.
        this.dropIndex(room);
        for (const job of room.queue.splice(0)) {
          this.busy(room, job.member, getU32(job.data, 0), getF64(job.data, 4), 'structural index budget is full');
        }
      }
    } catch (err) {
      this.log.error('structural index load failed', { err, pageId: room.pageId });
      for (const job of room.queue.splice(0)) this.busy(room, job.member, getU32(job.data, 0), getF64(job.data, 4), 'structural index unavailable');
    } finally {
      room.indexLoading = false;
      this.indexLoadsWaiting--;
      this.stats.set('indexWaiting', this.indexLoadsWaiting);
      this.updateGauges();
    }
    this.runQueue(room);
  }

  /** Evicts least-recently-edited idle indexes until the budget has room (never `keep`). */
  private makeIndexRoom(keep: Room) {
    if (this.indexBytes <= this.indexBudget) return;
    const candidates = [...this.rooms.values()].filter((r) => r !== keep && r.index && r.inflight === 0 && !r.queue.length && !r.blocked);
    candidates.sort((a, b) => a.lastOpAt - b.lastOpAt);
    for (const r of candidates) {
      if (this.indexBytes <= this.indexBudget) break;
      this.dropIndex(r);
    }
  }

  private dropIndex(room: Room) {
    if (!room.index) return;
    this.indexBytes -= room.indexBytes;
    room.index = null;
    room.indexBytes = 0;
  }

  // ---------------------------------------------------------------- presence (ADR 0203)

  private onPresence(gw: number, conn: number, roomNo: number, buf: Uint8Array, off: number, len: number) {
    const room = this.roomsByNo.get(roomNo);
    const m = room?.members.get(memberKey(gw, conn));
    if (!room || !m || m.pres < 0) return;
    const slot = m.pres;
    const full = room.full;
    const oldFollow = full.flags[slot] & PF_FOLLOW ? full.follow[slot] : 0;
    const changed = full.mergeDiff(slot, buf, off, off + len);
    if (changed <= 0) {
      // an idle cursor resent, or an update that changes nothing: relay nothing
      if (changed === 0) this.stats.inc('presenceIdle');
      return;
    }
    let refresh = false;
    if (changed & PF_FOLLOW) {
      const nf = full.follow[slot];
      if (oldFollow) this.unfollow(room, oldFollow);
      if (nf) {
        room.followed.set(nf, (room.followed.get(nf) ?? 0) + 1);
        m.refreshFollow = nf;
        refresh = true;
      }
    }
    if (changed & PF_VIEWPORT) refresh = true;
    const relay = changed & PF_RELAY;
    if (relay) {
      room.dirty[slot] |= relay;
      if (relay & (PF_MOTION | PF_STATE)) m.lastActive = performance.now();
      if (!m.presDirty) {
        m.presDirty = true;
        room.presDirty.push(m);
      }
    }
    if (refresh && !m.needRefresh) {
      m.needRefresh = true;
      room.refresh.push(m);
    }
    this.presRooms.add(room);
  }

  private presenceTick() {
    this.tickNo++;
    if (!this.presRooms.size) return;
    const rooms = this.presRooms;
    this.presRooms = this.presRoomsSpare;
    for (const room of rooms) {
      if (room.state === 'gone') continue;
      if (room.live > LARGE_ROOM_SUBSCRIBERS && this.tickNo % LARGE_ROOM_TICK_DIVISOR !== 0) {
        this.presRooms.add(room);
        continue;
      }
      this.tickRoom(room);
    }
    rooms.clear();
    this.presRoomsSpare = rooms;
  }

  private ensurePresBuf(need: number) {
    if (this.presBuf.length < need) this.presBuf = new Uint8Array(Math.max(need, this.presBuf.length * 2));
  }

  /** One room tick: the common entries (changed peers) and per-gateway refresh groups, one record per gateway. */
  private tickRoom(room: Room) {
    const full = room.full;
    let list = room.presDirty;
    room.presDirty = [];
    if (list.length > MAX_RELAYED_CURSORS) list.sort((a, b) => b.lastActive - a.lastActive);
    const now = Date.now();
    let need = ROOM_HEADER;
    for (let i = 0, k = 0; i < list.length && k < MAX_RELAYED_CURSORS; i++) {
      const x = list[i];
      if (x.gone || x.pres < 0) continue;
      need += entryBound(full, x.pres);
      k++;
    }
    this.ensurePresBuf(need);
    const b = this.presBuf;
    let p = ROOM_HEADER;
    let nE = 0;
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (m.gone || m.pres < 0) {
        m.presDirty = false;
        continue;
      }
      if (nE >= MAX_RELAYED_CURSORS) {
        // the rest stay dirty and are relayed when they are among the most recently active
        room.presDirty.push(m);
        continue;
      }
      const slot = m.pres;
      const d = room.dirty[slot] & full.flags[slot] & PF_RELAY;
      let f = d;
      let keep = 0;
      let cat = 0;
      if (f & PF_VIEWPORT) {
        // viewports: every tick to followers, to everyone else at most every VIEWPORT_RELAY_MS (trailing edge)
        if (now - room.vpSentAt[slot] >= VIEWPORT_RELAY_MS) {
          cat |= CAT_VIEWPORT | CAT_VIEWPORT_ALL;
          room.vpSentAt[slot] = now;
        } else {
          keep = PF_VIEWPORT;
          if ((room.followed.get(m.clientId) ?? 0) > 0) cat |= CAT_VIEWPORT;
          else f &= ~PF_VIEWPORT;
        }
      }
      if (f & PF_MOTION) cat |= CAT_MOTION;
      if (f & PF_STATE) cat |= CAT_STATE;
      room.dirty[slot] = keep;
      if (keep) room.presDirty.push(m);
      else m.presDirty = false;
      if (f === 0) continue;
      const hasCur = (full.flags[slot] & PF_CURSOR) !== 0;
      const px = room.relX[slot];
      const py = room.relY[slot];
      // interest test position: the current cursor; for a hidden cursor, where it was last relayed
      const tx = hasCur ? full.cursorX(slot) : px;
      const ty = hasCur ? full.cursorY(slot) : py;
      p = writeEntry(b, p, m.clientId, full, slot, f, cat, tx, ty, px, py);
      nE++;
      if (f & PF_CURSOR) {
        room.relX[slot] = full.cursorX(slot);
        room.relY[slot] = full.cursorY(slot);
      } else if (f & PF_CURSOR_HIDDEN) {
        room.relX[slot] = NaN;
        room.relY[slot] = NaN;
      }
    }
    if (room.presDirty.length) this.presRooms.add(room);
    const refresh = room.refresh;
    if (refresh.length) room.refresh = [];
    if (room.live === 0 || (nE === 0 && !refresh.length)) {
      for (const r of refresh) r.needRefresh = false;
      return;
    }
    putU32(b, 0, Math.max(0, room.visible - MAX_RELAYED_CURSORS));
    putU16(b, 4, nE);
    const commonLen = p;
    for (let g = 0; g < room.liveByGw.length; g++) {
      if (room.liveByGw[g] === 0) continue;
      const groupsLen = refresh.length ? this.writeRefreshGroups(room, refresh, g) : 0;
      if (nE === 0 && groupsLen === 0) continue;
      const w = this.toGw[g];
      const off = w.reserveDirect(O2G.PRESENCE_ROOM, 0, room.no, commonLen + groupsLen);
      if (off < 0) {
        this.stats.inc('presenceShed');
        continue;
      }
      const t = w.target;
      t.set(b.subarray(0, commonLen), off);
      if (groupsLen) t.set(this.refBuf.subarray(0, groupsLen), off + commonLen);
      putU16(t, off + 6, REF.groups);
      w.commit();
      this.stats.inc('presenceBatches');
    }
    for (const r of refresh) {
      if (r.gone || r.pres < 0) {
        r.needRefresh = false;
        continue;
      }
      // remember the viewport the refresh was computed for
      const s = r.pres;
      if (full.flags[s] & PF_VIEWPORT) {
        for (let i = 0; i < 4; i++) room.lastVp[s * 4 + i] = full.viewport(s, i);
        room.lastVpSet[s] = 1;
      }
      r.needRefresh = false;
      r.refreshFollow = 0;
    }
  }

  /**
   * Refresh groups for the members of gateway g in `refresh` into refBuf; returns their byte length and leaves the
   * group count in REF.groups. A recipient gets the full state of peers whose cursor is in its new view but was not
   * in the view of its last refresh, and of a new followee (at most MAX_VISIBLE_CURSORS).
   */
  private writeRefreshGroups(room: Room, refresh: Member[], g: number): number {
    const full = room.full;
    let p = 0;
    let groups = 0;
    for (const r of refresh) {
      if (r.gw !== g || r.gone || r.pres < 0 || !r.live) continue;
      const s = r.pres;
      const hasVp = (full.flags[s] & PF_VIEWPORT) !== 0;
      if (!hasVp && !r.refreshFollow) continue;
      const vx = full.viewport(s, 0);
      const vy = full.viewport(s, 1);
      const vw = full.viewport(s, 2);
      const vh = full.viewport(s, 3);
      const had = room.lastVpSet[s] === 1;
      const lv = s * 4;
      // nothing new is in view for a first viewport: the joiner's initial batch carried the peers' state
      const scanView = hasVp && had;
      const head = p;
      let n = 0;
      p += 8;
      for (const x of room.members.values()) {
        if (n >= MAX_VISIBLE_CURSORS) break;
        if (x === r || x.pres < 0 || x.gone) continue;
        const xs = x.pres;
        const xf = full.flags[xs];
        let take = x.clientId === r.refreshFollow;
        if (!take && scanView && xf & PF_CURSOR) {
          const cx = full.cursorX(xs);
          const cy = full.cursorY(xs);
          take = inView(vx, vy, vw, vh, cx, cy) && !inView(room.lastVp[lv], room.lastVp[lv + 1], room.lastVp[lv + 2], room.lastVp[lv + 3], cx, cy);
        }
        if (!take) continue;
        const f = full.effectiveFlags(xs, true, PF_RELAY);
        if (!f) continue;
        this.ensureRefBuf(p + entryBound(full, xs));
        p = writeEntry(this.refBuf, p, x.clientId, full, xs, f, CAT_MOTION | CAT_STATE | CAT_VIEWPORT | CAT_VIEWPORT_ALL, NaN, NaN, NaN, NaN);
        n++;
      }
      if (n === 0) {
        p = head;
        continue;
      }
      putU32(this.refBuf, head, r.conn);
      putU16(this.refBuf, head + 4, n);
      putU16(this.refBuf, head + 6, 0);
      groups++;
      this.stats.inc('presenceRefresh', n);
    }
    REF.groups = groups;
    return p;
  }

  private ensureRefBuf(need: number) {
    if (this.refBuf.length >= need + 8) return;
    const g = new Uint8Array(Math.max(need + 8, this.refBuf.length * 2));
    g.set(this.refBuf);
    this.refBuf = g;
  }

  /** The joiner's initial PRESENCE_BATCH (full state of `list`) into presBuf; returns its length. */
  private encodeInitial(room: Room, list: Member[], others: number): number {
    const need = 16 + list.length * (8 + MAX_PRESENCE_BYTES);
    this.ensurePresBuf(need);
    const b = this.presBuf;
    b[0] = MsgTag.PRESENCE_BATCH;
    let p = putVaruint(b, 1, room.no);
    p = putVaruint(b, p, others);
    p = putVaruint(b, p, list.length);
    for (const m of list) {
      p = putVaruint(b, p, m.clientId);
      p = room.full.encode(m.pres, b, p, true, PF_RELAY);
    }
    return p;
  }

  // ---------------------------------------------------------------- maintenance

  private async maintain() {
    if (this.stopped) return;
    const now = Date.now();
    for (const room of this.rooms.values()) {
      if (room.index && now - room.lastOpAt > STRUCT_INDEX_IDLE_MS && room.inflight === 0 && !room.queue.length) this.dropIndex(room);
      if (room.clients.size) {
        let present: Set<number> | null = null;
        for (const [cid, cs] of room.clients) {
          if (now - cs.lastUsed < CLIENT_STATE_IDLE_MS) continue;
          present ??= new Set([...room.members.values()].map((m) => m.clientId));
          if (!present.has(cid) && cs.pending.size === 0) room.clients.delete(cid);
        }
      }
    }
    if (this.ringBytes > this.ringBudget) {
      const rs = [...this.rooms.values()].filter((r) => r.ring.allocated > 0).sort((a, b) => a.lastOpAt - b.lastOpAt);
      for (const r of rs) {
        if (this.ringBytes <= this.ringBudget) break;
        this.ringBytes -= r.ring.clear();
      }
    }
    for (const [k, b] of this.allocBuckets) if (now - b.last > 10 * 60_000) this.allocBuckets.delete(k);
    this.updateGauges();
    await this.flushPages();
  }

  private async flushPages() {
    if (this.flushingPages || !this.pageDeltas.size) return;
    this.flushingPages = true;
    const batch = new Map(this.pageDeltas);
    this.pageDeltas.clear();
    try {
      await this.store.updatePages(batch);
    } catch (err) {
      this.log.warn('pages update failed; will retry', { err });
      for (const [id, d] of batch) {
        const cur = this.pageDeltas.get(id);
        if (cur) {
          cur.ops += d.ops;
          cur.bytes += d.bytes;
          cur.deletes += d.deletes;
          cur.head = Math.max(cur.head, d.head);
        } else this.pageDeltas.set(id, d);
      }
    } finally {
      this.flushingPages = false;
    }
  }

  private updateGauges() {
    const h = getHeapStatistics();
    this.stats.set('heapUsed', h.used_heap_size);
    this.stats.set('external', h.external_memory);
    this.stats.set('rooms', this.rooms.size);
    let idx = 0;
    for (const r of this.rooms.values()) if (r.index) idx++;
    this.stats.set('indexes', idx);
    this.stats.set('indexBytes', this.indexBytes);
    this.stats.set('ringBytes', this.ringBytes);
    let backlog = 0;
    for (const w of this.toGw) backlog += w.backlogBytes;
    this.stats.set('ringBacklog', backlog);
  }
}

function peerInfo(m: Member): PeerInfo {
  return { clientId: m.clientId, userId: m.userId, name: m.name, color: m.color, kind: m.flags & SUB_AGENT ? 'agent' : 'human' };
}

/** Group count of the last writeRefreshGroups (module state). */
const REF = { groups: 0 };
const EMPTY = new Uint8Array(0);
const NO_INTS: number[] = [];
