// Gateway thread (ADR 0020, docs/architecture/realtime.md): one uWS app per thread. Owns sockets, verifies
// tokens at upgrade, enforces role/scope and token buckets on every frame, runs ScanBatch zero-copy over the
// received bytes, coalesces presence per tick, fans out owner broadcasts with native publish, and builds one
// interest-filtered PRESENCE_BATCH per recipient per room tick (ADR 0203). Overload control (ADR 0204): bounded
// ring backlogs, retry floors and floor probes held here (refused batches never reach an owner), server-driven
// exponential retryAfterMs, a per-thread send-buffer budget.

import { getHeapStatistics } from 'node:v8';
import uWS, { type HttpRequest, type HttpResponse, type TemplatedApp, type WebSocket, type us_listen_socket, type us_socket_context_t } from 'uWebSockets.js';
import { parseTokenKeys, signToken, verifyToken, type AuthEvent, type FileEvent, type Logger, type TokenKeyring } from '@linorahq/server-common';
import {
  CLIENT_GRANT_TTL_S,
  DOC_RULES_VERSION,
  DRAIN_SPREAD_MS,
  ErrorCode,
  IDLE_TIMEOUT_MS,
  MAX_INFLIGHT_BATCHES,
  MAX_MESSAGE_BYTES,
  MsgTag,
  OPS_BYTES_PER_SEC,
  OPS_MSGS_PER_SEC,
  PEER_COLORS,
  PRESENCE_MSGS_PER_SEC,
  PRESENCE_TICK_MS,
  PROTOCOL_VERSION,
  REALTIME_PATH,
  REALTIME_SUBPROTOCOL,
  SEND_BUFFER_HARD_BYTES,
  SEND_BUFFER_SOFT_BYTES,
  USER_CONNECTIONS,
  USER_IDS_PER_SEC,
  USER_OPS_PER_SEC,
  type ErrorCode as ErrorCodeT,
  type ServerError,
} from '@linorahq/shared';
import { authenticate, canEdit, ConnCaps, Denylist, fileHash, ROLE_NAMES, roleRank, SCOPE_READ, UUID_RE, type ConnAuth } from '../auth.ts';
import {
  CTL_CLOSE_ALL,
  CTL_RUN,
  CTL_SHUTDOWN,
  CTL_STOP_ACCEPTING,
  G2O,
  O2G,
  SUB_AGENT,
  SUB_CAN_EDIT,
  SUB_HIDDEN,
  SUB_WRITE,
  getF64,
  getU32,
  putF64,
  putU32,
  subscribeLength,
  utf8Bytes,
  writeSubscribe,
} from '../msgs.ts';
import { capKey, clientAddress, type Cidr } from '../net.ts';
import { BUILT, ENTRY_HEADER, PF_FOLLOW, PF_VIEWPORT, PresenceTable, ROOM_HEADER, alignedInterval, buildFrame, frameBound, getU16, type Recipient } from '../presence.ts';
import { RingReader, RingWriter } from '../ring.ts';
import { GATEWAY_STATS, Stats, type GatewayStats } from '../stats.ts';
import { createBatchScan, scanBatch, summaryLength, trimScan, writeSummary } from '../validation.ts';
import {
  CONN_AGENT,
  CONN_ALLOC,
  CONN_ALLOC_NEXT,
  CONN_CLOSING,
  CONN_HELLO,
  CONN_SERVICE,
  CONN_SOFT,
  Conns,
  FLOOR_BUSY,
  FLOOR_RATE_LIMITED,
  Intern,
  MAX_ROOMS_PER_CONN,
  RM_SYNCED,
  RM_WRITE,
  RoomMembers,
  type UserData,
} from './conns.ts';

/** Application close codes (4000-4999). Clients reconnect on all but 4001/4003/4009. */
export const Close = {
  UNAUTHORIZED: 4001,
  FORBIDDEN: 4003,
  SLOW_CONSUMER: 4008,
  VERSION_MISMATCH: 4009,
  GOING_AWAY: 4010,
  PROTOCOL: 4002,
  RATE_LIMITED: 4029,
} as const;

/** Send-buffer sweep period (hard cap close, soft cap presence pause, thread budget). */
const SWEEP_MS = 250;
/** need_client_id requests allowed per socket. */
const MAX_ALLOCS_PER_SOCKET = 4;
/** Largest JSON control frame accepted. */
const MAX_CONTROL_BYTES = 64 * 1024;
/**
 * New OPS get busy when this many bytes (including the new payload) would wait for an owner ring (ADR 0204). The
 * ring itself holds 4 MiB, so a gateway/owner pair queues at most ~12 MiB of ops on the heap.
 */
export const OWNER_BACKLOG_BUSY_BYTES = 8 * 1024 * 1024;
/**
 * Total user-space send buffers of this thread's sockets. Above it the sweep closes the sockets with the largest
 * buffers (they reconnect and catch up) until the total is back under 80% of it. 5 gateways = 1.25 GiB worst case.
 */
export const SEND_BUDGET_BYTES = 256 * 1024 * 1024;
/** Hard frame cap; frames between MAX_MESSAGE_BYTES and this get too_large, bigger ones close (uWS 1009). */
const MAX_PAYLOAD = MAX_MESSAGE_BYTES + 64 * 1024;
/**
 * Per-connection op burst: a whole in-flight window must fit, or a reconnecting client's resend of 64 batches would
 * trip the bucket and set a floor by itself (part of the WP-H livelock). Refill stays OPS_MSGS_PER_SEC.
 */
const OPS_BURST = Math.max(OPS_MSGS_PER_SEC, MAX_INFLIGHT_BATCHES);
/** Server-driven retry delays (ADR 0204): base << level, jittered to [half, full], capped. */
export const RETRY_BASE_MS = 250;
export const RETRY_MAX_MS = 8000;
const RETRY_MAX_LEVEL = 6;
/** A floor probe with no answer for this long stops holding later batches back. */
const PROBE_TIMEOUT_MS = 10_000;
/** Depleted per-user buckets are remembered this long after the user's last socket closes (SR-10). */
const USER_BUCKET_MEMORY_MS = 10_000;
/** Cached send views for presence frames up to this length (no allocation per send). */
const VIEW_CACHE_MAX = 16 * 1024;

export interface GatewayInit {
  index: number;
  host: string;
  port: number;
  /**
   * Port 0 with more than one gateway (gateway 0 only): bind an ephemeral port that the other gateways can share.
   * See Gateway.bind.
   */
  sharePort?: boolean;
  owners: number;
  toOwner: SharedArrayBuffer[];
  fromOwner: SharedArrayBuffer[];
  stats: SharedArrayBuffer;
  caps: SharedArrayBuffer;
  control: SharedArrayBuffer;
  maxConnPerIp: number;
  trustedProxies: Cidr[];
  tokenKeys: string;
}

/** uWS userData: the slot, plus upgrade-time data that is dropped in `open`. */
interface SocketData extends UserData {
  pre: { auth: ConnAuth; capU: [number, number]; capI: [number, number] } | null;
}

/** One open socket's access, for the periodic re-check (SR-04): [sid, userId, projectId, fileId, role rank]. */
export type CredTuple = [string, string, string, string, number];

const B_OPS = 0;
const B_BYTES = 1;
const B_PRES = 2;
const B_LAST = 3;
// per-user buckets: ops tokens, ops last, ids tokens, ids last
const U_OPS = 0;
const U_OPS_LAST = 1;
const U_IDS = 2;
const U_IDS_LAST = 3;
const U_N = 4;

export class Gateway {
  private readonly init: GatewayInit;
  private readonly log: Logger;
  private readonly ring: TokenKeyring;
  private readonly stats: GatewayStats;
  private readonly st: Float64Array;
  private readonly caps: ConnCaps;
  private readonly ctl: Int32Array;
  private readonly conns = new Conns();
  private readonly users = new Intern();
  private readonly files = new Intern();
  private readonly projects = new Intern();
  private readonly creds = new Intern();
  private readonly names = new Intern();
  /** Per-user buckets (U_N slots) indexed by interned user. */
  private userBucket = new Float64Array(128 * U_N);
  /** Depleted buckets of users whose last socket closed, so reconnecting does not refill them (SR-10). */
  private readonly userBucketMemory = new Map<string, Float64Array>();
  private readonly toOwner: RingWriter[];
  private readonly fromOwner: RingReader[];
  private readonly deny = new Denylist();
  private readonly presence = new PresenceTable(1024);
  /** Sockets with a pending presence delta (swapped with presNext every tick: no allocation). */
  private presDirty = new Int32Array(1024);
  private presDirtyN = 0;
  private presNext = new Int32Array(1024);
  /** Live presence recipients per room on this gateway. */
  private readonly presMembers = new Map<number, RoomMembers>();
  private readonly scan = createBatchScan(256, 1024);
  // per-recipient fan-out scratch (ADR 0203)
  private frameBuf = new Uint8Array(64 * 1024);
  private frameViews: (Uint8Array | undefined)[] = [];
  private inc = new Uint8Array(256);
  private entOff = new Int32Array(256);
  private groupConn = new Uint32Array(64);
  private groupOff = new Int32Array(64);
  private groupN = new Int32Array(64);
  private readonly recipient: Recipient = { client: 0, conn: 0, hasVp: false, vx: 0, vy: 0, vw: 0, vh: 0, follow: 0 };
  private app!: TemplatedApp;
  private listenSocket: us_listen_socket | null = null;
  private draining = false;
  private exiting = false;
  private sweeps = 0;
  /** Control messages pipelined behind `hello` while its clientId is being allocated (slot -> queue). */
  private readonly early = new Map<number, Record<string, unknown>[]>();
  private timers: ReturnType<typeof setInterval>[] = [];
  private stopTick: () => void = () => {};
  /** Test hook: the next upgrade handler blocks this long (drain-under-load regression test). */
  stallNextUpgradeMs = 0;
  /** Sweep scratch: candidates for budget closes. */
  private sweepSlots = new Int32Array(0);
  private sweepBytes = new Float64Array(0);
  port = 0;

  constructor(init: GatewayInit, log: Logger) {
    this.init = init;
    this.log = log;
    this.ring = parseTokenKeys(init.tokenKeys);
    this.stats = new Stats(GATEWAY_STATS, init.stats);
    this.st = this.stats.f64;
    this.caps = new ConnCaps(init.caps);
    this.ctl = new Int32Array(init.control);
    this.toOwner = init.toOwner.map((s) => new RingWriter(s));
    this.fromOwner = init.fromOwner.map((s) => new RingReader(s));
  }

  // ---------------------------------------------------------------- lifecycle

  listen(): Promise<number> {
    this.app = uWS.App();
    this.app.ws<SocketData>(REALTIME_PATH, {
      compression: uWS.DISABLED,
      maxPayloadLength: MAX_PAYLOAD,
      // uWS skips (drops) publishes to sockets over maxBackpressure, which would leave a gap in a client's op
      // stream. We close at SEND_BUFFER_HARD_BYTES ourselves (sweep + send results); uWS's own limit sits above
      // it and closes instead of dropping, as a last resort between sweeps.
      maxBackpressure: 2 * SEND_BUFFER_HARD_BYTES,
      closeOnBackpressureLimit: true,
      idleTimeout: Math.round(IDLE_TIMEOUT_MS / 1000),
      sendPingsAutomatically: true,
      upgrade: (res, req, ctx) => this.onUpgradeSafe(res, req, ctx),
      open: (ws) => this.onOpen(ws),
      message: (ws, msg, isBinary) => this.onMessage(ws, msg, isBinary),
      drain: (ws) => this.onDrain(ws),
      dropped: (ws) => this.closeSlow(ws.getUserData().slot),
      close: (ws) => this.onClose(ws),
    });
    this.app.get('/healthz', (res) => {
      const down = this.draining || Atomics.load(this.ctl, 0) !== CTL_RUN;
      res.writeStatus(down ? '503 Service Unavailable' : '200 OK').end(down ? 'draining' : 'ok');
    });
    this.app.any('/*', (res) => {
      res.writeStatus('404 Not Found').end();
    });
    for (let o = 0; o < this.fromOwner.length; o++) void this.fromOwner[o].run(this.onOwnerMsg);
    this.stopTick = alignedInterval(PRESENCE_TICK_MS, 0, () => this.presenceTick());
    this.timers.push(setInterval(() => this.sweep(), SWEEP_MS));
    void this.watchControl();
    return this.bind();
  }

  private listenOn(port: number): Promise<us_listen_socket | false> {
    return new Promise((resolve) => this.app.listen(this.init.host, port, (ls) => resolve(ls)));
  }

  /**
   * Binds the listen socket. uSockets sets SO_REUSEPORT only when it binds a nonzero port, so a socket bound to port 0
   * cannot be shared: the next gateway's bind to the same port fails with EADDRINUSE. With `sharePort`, gateway 0
   * learns a free port from a port-0 bind, closes that socket and binds the port again by number, now shareable; the
   * other gateways then join it. Another process may take the port in between, so this retries.
   */
  private async bind(): Promise<number> {
    const { host, port, sharePort, index } = this.init;
    for (let attempt = 0; attempt < (sharePort ? 5 : 1); attempt++) {
      let want = port;
      if (sharePort) {
        const probe = await this.listenOn(0);
        if (!probe) break;
        want = uWS.us_socket_local_port(probe);
        uWS.us_listen_socket_close(probe);
      }
      const ls = await this.listenOn(want);
      if (ls) {
        this.listenSocket = ls;
        this.port = uWS.us_socket_local_port(ls);
        return this.port;
      }
    }
    throw new Error(`gateway ${index}: cannot listen on ${host}:${port}`);
  }

  /** Follows the drain phase set by the main thread in shared memory, and acknowledges each phase there. */
  private async watchControl() {
    let seen = CTL_RUN;
    while (!this.exiting) {
      const phase = Atomics.load(this.ctl, 0);
      if (phase !== seen) {
        // phases only move forward; run every step in between
        for (let p = seen + 1; p <= phase; p++) this.runPhase(p);
        seen = phase;
        Atomics.store(this.ctl, 1 + this.init.index, phase);
        if (phase >= CTL_SHUTDOWN) return;
        continue;
      }
      const w = Atomics.waitAsync(this.ctl, 0, phase, 1000);
      if (w.async) await w.value;
    }
  }

  private runPhase(p: number) {
    try {
      if (p === CTL_STOP_ACCEPTING) this.stopAccepting();
      else if (p === CTL_CLOSE_ALL) this.closeAll();
      else if (p === CTL_SHUTDOWN) {
        this.shutdown();
        this.exiting = true;
        setImmediate(() => process.exit(0)); // ends this thread only, from outside any uWS handler
      }
    } catch (err) {
      this.log.error('drain phase failed', { err, phase: p });
    }
  }

  /** Drain phase 1: stop accepting sockets and ops (pending batches stay with their authors). */
  stopAccepting(): void {
    this.draining = true;
    if (this.listenSocket) uWS.us_listen_socket_close(this.listenSocket);
    this.listenSocket = null;
  }

  /** Drain phase 2: tell every socket to reconnect elsewhere (retry spread over DRAIN_SPREAD_MS) and close. */
  closeAll(): void {
    for (let s = 0; s < this.conns.capacity; s++) {
      const ws = this.conns.ws[s];
      if (!ws) continue;
      const retryAfterMs = Math.floor(Math.random() * DRAIN_SPREAD_MS);
      this.sendError(s, ErrorCode.GOING_AWAY, 'server is restarting', { fatal: true, retryAfterMs });
      this.end(s, Close.GOING_AWAY, 'going_away');
    }
  }

  shutdown(): void {
    this.stopTick();
    for (const t of this.timers) clearInterval(t);
    for (const r of this.fromOwner) r.stop();
    this.stopAccepting();
    this.app?.close();
  }

  // ---------------------------------------------------------------- upgrade / open / close

  /** uWS aborts the whole process when an upgrade handler returns without responding: always respond. */
  private onUpgradeSafe(res: HttpResponse, req: HttpRequest, ctx: us_socket_context_t) {
    try {
      this.onUpgrade(res, req, ctx);
    } catch (err) {
      this.log.error('upgrade failed', { err });
      try {
        res.writeStatus('500 Internal Server Error').end('internal', true);
      } catch {
        // already responded
      }
    }
  }

  private onUpgrade(res: HttpResponse, req: HttpRequest, ctx: us_socket_context_t) {
    if (this.stallNextUpgradeMs > 0) {
      const until = performance.now() + this.stallNextUpgradeMs;
      this.stallNextUpgradeMs = 0;
      while (performance.now() < until);
    }
    const key = req.getHeader('sec-websocket-key');
    const protocols = req.getHeader('sec-websocket-protocol');
    const ext = req.getHeader('sec-websocket-extensions');
    const xff = req.getHeader('x-forwarded-for');
    const file = req.getQuery('file') ?? '';
    const reject = (status: string, reason: string) => {
      this.st[this.stats.i.upgradeRejected]++;
      res.writeStatus(status).writeHeader('Content-Type', 'text/plain').end(reason, true);
    };
    if (this.draining || Atomics.load(this.ctl, 0) !== CTL_RUN) return reject('503 Service Unavailable', 'draining');
    const nowS = Math.floor(Date.now() / 1000);
    const auth = authenticate(this.ring, protocols, file, nowS, this.deny);
    if (!('uid' in auth)) {
      return reject(auth.status === 400 ? '400 Bad Request' : auth.status === 401 ? '401 Unauthorized' : '403 Forbidden', auth.reason);
    }
    // SR-05: the PROXY v2 / X-Forwarded-For address only counts when the TCP peer is a trusted proxy
    const ip = capKey(clientAddress(res.getRemoteAddress(), res.getProxiedRemoteAddress(), xff, this.init.trustedProxies));
    const capU = this.caps.slots(0, auth.uid);
    const capI = this.caps.slots(1, ip);
    if (!auth.service && !this.caps.tryAcquire(capU, USER_CONNECTIONS)) return reject('429 Too Many Requests', 'user_connections');
    if (!this.caps.tryAcquire(capI, this.init.maxConnPerIp)) {
      if (!auth.service) this.caps.release(capU[0], capU[1]);
      return reject('429 Too Many Requests', 'ip_connections');
    }
    this.st[this.stats.i.upgrades]++;
    const data: SocketData = { slot: -1, pre: { auth, capU: auth.service ? [-1, -1] : capU, capI } };
    res.upgrade(data, key, REALTIME_SUBPROTOCOL, ext, ctx);
  }

  private onOpen(ws: WebSocket<SocketData>) {
    const ud = ws.getUserData();
    const pre = ud.pre!;
    const a = pre.auth;
    const c = this.conns;
    const s = c.alloc(ws);
    ud.slot = s;
    ud.pre = null; // per-socket JS state after open: this object with one number

    c.flags[s] = (a.service ? CONN_SERVICE : 0) | (a.agent ? CONN_AGENT : 0);
    c.role[s] = a.role;
    c.scopes[s] = a.scopes;
    c.user[s] = this.users.get(a.uid);
    c.file[s] = this.files.get(a.fid);
    c.project[s] = a.pid ? this.projects.get(a.pid) : -1;
    c.cred[s] = this.creds.get(a.sid);
    c.name[s] = this.names.get(a.name);
    c.owner[s] = fileHash(a.fid) % this.init.owners;
    c.caps[s * 4] = pre.capU[0];
    c.caps[s * 4 + 1] = pre.capU[1];
    c.caps[s * 4 + 2] = pre.capI[0];
    c.caps[s * 4 + 3] = pre.capI[1];
    const now = performance.now();
    const b = s * 4;
    c.bucket[b + B_OPS] = OPS_BURST;
    c.bucket[b + B_BYTES] = OPS_BYTES_PER_SEC;
    c.bucket[b + B_PRES] = PRESENCE_MSGS_PER_SEC;
    c.bucket[b + B_LAST] = now;
    const u = c.user[s];
    if ((u + 1) * U_N > this.userBucket.length) {
      const nb = new Float64Array(Math.max(this.userBucket.length * 2, (u + 1) * U_N * 2));
      nb.set(this.userBucket);
      this.userBucket = nb;
    }
    if (this.users.refs[u] === 1) {
      const ub = this.userBucket;
      const o = u * U_N;
      const kept = this.userBucketMemory.get(a.uid);
      if (kept) {
        // a reconnect must not refill a depleted bucket (SR-10): resume it, refilled for the time it was closed
        this.userBucketMemory.delete(a.uid);
        ub.set(kept, o);
      } else {
        ub[o + U_OPS] = USER_OPS_PER_SEC;
        ub[o + U_IDS] = USER_IDS_PER_SEC;
      }
      if (!kept) {
        ub[o + U_OPS_LAST] = now;
        ub[o + U_IDS_LAST] = now;
      }
    }
    ws.subscribe(`f${a.fid}`);
    this.stats.set('connections', c.count);
  }

  private onClose(ws: WebSocket<UserData>) {
    const s = ws.getUserData().slot;
    if (s < 0) return;
    const c = this.conns;
    const cb = s * 4;
    if (c.caps[cb] >= 0) this.caps.release(c.caps[cb], c.caps[cb + 1]);
    this.caps.release(c.caps[cb + 2], c.caps[cb + 3]);
    const connId = c.connId(s);
    const w = this.toOwner[c.owner[s]];
    const rb = s * MAX_ROOMS_PER_CONN;
    for (let i = 0; i < MAX_ROOMS_PER_CONN; i++) {
      const room = c.rooms[rb + i];
      if (room >= 0) {
        this.removePresMember(s, rb + i, room);
        w.signal(G2O.UNSUBSCRIBE, connId, room);
        c.rooms[rb + i] = -1;
      }
    }
    if (c.presRoom[s] >= 0) {
      this.presence.clear(s);
      c.presRoom[s] = -1;
    }
    if (c.flags[s] & CONN_SOFT) this.stats.inc('softBackpressure', -1);
    this.early.delete(s);
    const u = c.user[s];
    if (this.users.refs[u] === 1) this.rememberUserBucket(u);
    this.users.release(u);
    this.files.release(c.file[s]);
    this.projects.release(c.project[s]);
    this.creds.release(c.cred[s]);
    this.names.release(c.name[s]);
    c.free(s);
    this.stats.set('connections', c.count);
  }

  /** The user's last socket closes: keep a depleted bucket so the next socket resumes it (SR-10). */
  private rememberUserBucket(u: number) {
    const o = u * U_N;
    const ub = this.userBucket;
    if (ub[o + U_OPS] >= USER_OPS_PER_SEC && ub[o + U_IDS] >= USER_IDS_PER_SEC) return;
    if (this.userBucketMemory.size >= 100_000) {
      // bounded: drop the entries that have refilled by now (never a depleted one while it still is)
      const now = performance.now();
      for (const [k, v] of this.userBucketMemory) if (now - v[U_OPS_LAST] > USER_BUCKET_MEMORY_MS) this.userBucketMemory.delete(k);
      if (this.userBucketMemory.size >= 100_000) return;
    }
    this.userBucketMemory.set(this.users.strs[u], ub.slice(o, o + U_N));
  }

  private end(s: number, code: number, reason: string) {
    const c = this.conns;
    if (c.flags[s] & CONN_CLOSING) return;
    c.flags[s] |= CONN_CLOSING;
    c.ws[s]?.end(code, reason);
  }

  private closeSlow(s: number) {
    if (s < 0 || !this.conns.ws[s] || this.conns.flags[s] & CONN_CLOSING) return;
    this.stats.inc('slowConsumers');
    // The buffer is full: a JSON error would be dropped too. The close code carries the reason.
    this.conns.flags[s] |= CONN_CLOSING;
    this.conns.ws[s]!.close();
  }

  private onDrain(ws: WebSocket<UserData>) {
    const s = ws.getUserData().slot;
    if (s >= 0 && this.conns.flags[s] & CONN_SOFT && ws.getBufferedAmount() < SEND_BUFFER_SOFT_BYTES / 2) this.leaveSoft(s);
  }

  /**
   * Every SWEEP_MS: sockets above the hard cap are closed (slow_consumer: reconnect and catch up); sockets above
   * the soft cap stop receiving presence until they drain (ops still flow); when the thread's sockets together
   * buffer more than SEND_BUDGET_BYTES, the largest buffers are closed first (ADR 0204).
   */
  private sweep() {
    const c = this.conns;
    let total = 0;
    let over = 0;
    for (let s = 0; s < c.capacity; s++) {
      const ws = c.ws[s];
      if (!ws || c.flags[s] & CONN_CLOSING) continue;
      const buffered = ws.getBufferedAmount();
      total += buffered;
      if (buffered > SEND_BUFFER_HARD_BYTES) {
        this.closeSlow(s);
        continue;
      }
      if (buffered > SEND_BUFFER_SOFT_BYTES) over++;
      if (!(c.flags[s] & CONN_SOFT) && buffered > SEND_BUFFER_SOFT_BYTES) {
        c.flags[s] |= CONN_SOFT;
        this.stats.inc('softBackpressure');
      } else if (c.flags[s] & CONN_SOFT && buffered < SEND_BUFFER_SOFT_BYTES / 2) this.leaveSoft(s);
    }
    this.stats.set('sendBuffered', total);
    if (total > SEND_BUDGET_BYTES && over > 0) this.enforceBudget(total, over);
    let backlog = 0;
    for (const w of this.toOwner) backlog += w.backlogBytes;
    this.stats.set('ringBacklog', backlog);
    if (++this.sweeps % 4 === 0) {
      this.deny.prune(Math.floor(Date.now() / 1000));
      const h = getHeapStatistics();
      this.stats.set('heapUsed', h.used_heap_size);
      this.stats.set('external', h.external_memory);
    }
  }

  private enforceBudget(total: number, over: number) {
    const c = this.conns;
    if (this.sweepSlots.length < over) {
      this.sweepSlots = new Int32Array(over * 2);
      this.sweepBytes = new Float64Array(over * 2);
    }
    let n = 0;
    for (let s = 0; s < c.capacity && n < over; s++) {
      const ws = c.ws[s];
      if (!ws || c.flags[s] & CONN_CLOSING) continue;
      const b = ws.getBufferedAmount();
      if (b > SEND_BUFFER_SOFT_BYTES) {
        this.sweepSlots[n] = s;
        this.sweepBytes[n++] = b;
      }
    }
    const order = Array.from({ length: n }, (_, i) => i).sort((x, y) => this.sweepBytes[y] - this.sweepBytes[x]);
    const target = SEND_BUDGET_BYTES * 0.8;
    for (const i of order) {
      if (total <= target) break;
      total -= this.sweepBytes[i];
      this.stats.inc('budgetCloses');
      this.closeSlow(this.sweepSlots[i]);
    }
  }

  private leaveSoft(s: number) {
    this.conns.flags[s] &= ~CONN_SOFT;
    this.stats.inc('softBackpressure', -1);
  }

  // ---------------------------------------------------------------- sending

  private sendText(s: number, text: string): void {
    const ws = this.conns.ws[s];
    if (!ws || this.conns.flags[s] & CONN_CLOSING) return;
    this.st[this.stats.i.unicasts]++;
    curWs = ws;
    curText = text;
    ws.cork(sendCurrentText);
    curWs = null;
    curText = '';
    if (curResult === 2) this.closeSlow(s);
  }

  private sendBin(s: number, view: Uint8Array): void {
    const ws = this.conns.ws[s];
    if (!ws || this.conns.flags[s] & CONN_CLOSING) return;
    this.st[this.stats.i.unicasts]++;
    curWs = ws;
    curBuf = view;
    ws.cork(sendCurrentBinary);
    curWs = null;
    curBuf = EMPTY;
    if (curResult === 2) this.closeSlow(s);
  }

  private sendError(s: number, code: ErrorCodeT, message: string, extra: Partial<ServerError> = {}): void {
    const e: ServerError = { type: 'error', code, message, fatal: false, ...extra };
    this.sendText(s, JSON.stringify(e));
  }

  /** A non-fatal op refusal without building an object (floor echoes come in bursts under overload). */
  private sendRefusal(s: number, code: ErrorCodeT, message: string, room: number, clientSeq: number, retryAfterMs: number): void {
    this.sendText(s, `{"type":"error","code":"${code}","message":"${message}","fatal":false,"room":${room},"clientSeq":${clientSeq},"retryAfterMs":${retryAfterMs}}`);
  }

  // ---------------------------------------------------------------- client messages

  private onMessage(ws: WebSocket<UserData>, msg: ArrayBuffer, isBinary: boolean) {
    const s = ws.getUserData().slot;
    if (s < 0 || this.conns.flags[s] & CONN_CLOSING) return;
    this.st[this.stats.i.msgsIn]++;
    this.st[this.stats.i.bytesIn] += msg.byteLength;
    if (!isBinary) return this.onText(s, msg);
    const u8 = new Uint8Array(msg);
    if (u8.length === 0) return this.protocolError(s, 'empty frame');
    switch (u8[0]) {
      case MsgTag.OPS:
        return this.onOps(s, u8);
      case MsgTag.PRESENCE:
        return this.onPresence(s, u8);
      case MsgTag.PING: {
        if (u8.length !== 9) return this.protocolError(s, 'bad ping');
        if (!this.take(s, B_PRES, 1)) return;
        u8[0] = MsgTag.PONG;
        const r = ws.send(u8, true);
        if (r === 2) this.closeSlow(s);
        return;
      }
      default:
        return this.protocolError(s, `unknown message tag ${u8[0]}`);
    }
  }

  private protocolError(s: number, message: string, extra: Partial<ServerError> = {}) {
    this.stats.inc('protocolErrors');
    this.sendError(s, ErrorCode.PROTOCOL, message, extra);
  }

  /** Token bucket with debt: allowed while tokens >= 0 (a max-size message passes a full bucket once). */
  private take(s: number, which: number, cost: number): boolean {
    const c = this.conns;
    const b = s * 4;
    const now = performance.now();
    const elapsed = now - c.bucket[b + B_LAST];
    if (elapsed > 0) {
      c.bucket[b + B_OPS] = Math.min(OPS_BURST, c.bucket[b + B_OPS] + (elapsed * OPS_MSGS_PER_SEC) / 1000);
      c.bucket[b + B_BYTES] = Math.min(Math.max(OPS_BYTES_PER_SEC, MAX_MESSAGE_BYTES), c.bucket[b + B_BYTES] + (elapsed * OPS_BYTES_PER_SEC) / 1000);
      c.bucket[b + B_PRES] = Math.min(PRESENCE_MSGS_PER_SEC, c.bucket[b + B_PRES] + (elapsed * PRESENCE_MSGS_PER_SEC) / 1000);
      c.bucket[b + B_LAST] = now;
    }
    if (c.bucket[b + which] < 0) return false;
    c.bucket[b + which] -= cost;
    return true;
  }

  /** Per-user bucket (ops or ids), per gateway thread, with debt. */
  private takeUser(s: number, which: number, cost: number, rate: number): boolean {
    const o = this.conns.user[s] * U_N + which;
    const ub = this.userBucket;
    const now = performance.now();
    ub[o] = Math.min(rate, ub[o] + ((now - ub[o + 1]) * rate) / 1000);
    ub[o + 1] = now;
    if (ub[o] < 0) return false;
    ub[o] -= cost;
    return true;
  }

  private onText(s: number, msg: ArrayBuffer) {
    if (msg.byteLength > MAX_CONTROL_BYTES) {
      this.sendError(s, ErrorCode.TOO_LARGE, 'control message too large', { fatal: true });
      return this.end(s, Close.PROTOCOL, 'too_large');
    }
    let m: Record<string, unknown>;
    try {
      const v: unknown = JSON.parse(Buffer.from(msg).toString('utf8'));
      if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('not an object');
      m = v as Record<string, unknown>;
    } catch {
      return this.protocolError(s, 'invalid JSON control message');
    }
    if (!this.take(s, B_OPS, 1)) {
      this.stats.inc('rateLimited');
      return this.sendError(s, ErrorCode.RATE_LIMITED, 'too many control messages', { retryAfterMs: 1000, req: typeof m.req === 'number' ? m.req : undefined });
    }
    if (m.type !== 'hello' && (this.conns.flags[s] & (CONN_ALLOC | CONN_HELLO)) === CONN_ALLOC) {
      // pipelined after hello: hold until welcome (bounded)
      const q = this.early.get(s) ?? [];
      if (q.length >= 8) return this.protocolError(s, 'too many messages before welcome');
      q.push(m);
      this.early.set(s, q);
      return;
    }
    this.dispatchControl(s, m);
  }

  private dispatchControl(s: number, m: Record<string, unknown>) {
    switch (m.type) {
      case 'hello':
        return this.onHello(s, m);
      case 'subscribe':
        return this.onSubscribe(s, m);
      case 'unsubscribe':
        return this.onUnsubscribe(s, m);
      case 'need_client_id':
        return this.onNeedClientId(s);
      default:
        return this.protocolError(s, `unknown control message type`);
    }
  }

  private onHello(s: number, m: Record<string, unknown>) {
    const c = this.conns;
    if (c.flags[s] & (CONN_HELLO | CONN_ALLOC)) return this.protocolError(s, 'duplicate hello');
    if (m.protocol !== PROTOCOL_VERSION || m.rulesVersion !== DOC_RULES_VERSION) {
      this.sendError(s, ErrorCode.VERSION_MISMATCH, `server runs protocol ${PROTOCOL_VERSION} rules ${DOC_RULES_VERSION}; reload`, { fatal: true });
      return this.end(s, Close.VERSION_MISMATCH, 'version_mismatch');
    }
    if (c.flags[s] & CONN_SERVICE) {
      c.clientId[s] = 0;
      return this.welcome(s);
    }
    if (typeof m.clientGrant === 'string') {
      const g = verifyToken(this.ring, m.clientGrant, 'cg');
      if (g.ok && g.claims.fid === this.files.strs[c.file[s]] && g.claims.uid === this.users.strs[c.user[s]] && Number.isInteger(g.claims.cid) && g.claims.cid > 0) {
        c.clientId[s] = g.claims.cid;
        return this.welcome(s);
      }
    }
    this.allocClientId(s, false);
  }

  private onNeedClientId(s: number) {
    const c = this.conns;
    if (!(c.flags[s] & CONN_HELLO) || c.flags[s] & (CONN_SERVICE | CONN_ALLOC)) return this.protocolError(s, 'need_client_id before welcome or while allocating');
    // a 2^29 counter space lasts a client for ever; more than a few requests per socket is abuse
    if (c.allocs[s] >= MAX_ALLOCS_PER_SOCKET) {
      this.stats.inc('rateLimited');
      return this.sendError(s, ErrorCode.RATE_LIMITED, 'too many clientId requests on this socket');
    }
    this.allocClientId(s, true);
  }

  private allocClientId(s: number, next: boolean) {
    const c = this.conns;
    c.flags[s] |= CONN_ALLOC | (next ? CONN_ALLOC_NEXT : 0);
    c.allocs[s]++;
    const fid = this.files.strs[c.file[s]];
    const uid = this.users.strs[c.user[s]];
    const w = this.toOwner[c.owner[s]];
    const off = w.reserve(G2O.ALLOC_CLIENT, c.connId(s), 0, fid.length + uid.length);
    for (let i = 0; i < fid.length; i++) w.target[off + i] = fid.charCodeAt(i);
    for (let i = 0; i < uid.length; i++) w.target[off + fid.length + i] = uid.charCodeAt(i);
    w.commit();
  }

  private grant(s: number): string {
    const c = this.conns;
    if (c.flags[s] & CONN_SERVICE) return '';
    return signToken(this.ring, {
      typ: 'cg',
      v: 1,
      fid: this.files.strs[c.file[s]],
      uid: this.users.strs[c.user[s]],
      cid: c.clientId[s],
      exp: Math.floor(Date.now() / 1000) + CLIENT_GRANT_TTL_S,
    });
  }

  private welcome(s: number) {
    this.sendWelcome(s);
    const q = this.early.get(s);
    if (q) {
      this.early.delete(s);
      for (const m of q) this.dispatchControl(s, m);
    }
  }

  private sendWelcome(s: number) {
    const c = this.conns;
    c.flags[s] |= CONN_HELLO;
    const cid = c.clientId[s];
    this.sendText(
      s,
      JSON.stringify({
        type: 'welcome',
        protocol: PROTOCOL_VERSION,
        rulesVersion: DOC_RULES_VERSION,
        fileId: this.files.strs[c.file[s]],
        clientId: cid,
        clientGrant: this.grant(s),
        user: { id: this.users.strs[c.user[s]], name: this.names.strs[c.name[s]] },
        role: ROLE_NAMES[c.role[s]],
        color: PEER_COLORS[cid % PEER_COLORS.length],
        serverTime: Date.now(),
      }),
    );
  }

  private onSubscribe(s: number, m: Record<string, unknown>) {
    const c = this.conns;
    const req = m.req;
    if (typeof req !== 'number' || !Number.isInteger(req) || req < 0 || req > 0x7fffffff) return this.protocolError(s, 'subscribe.req must be a non-negative integer');
    if (!(c.flags[s] & CONN_HELLO)) return this.protocolError(s, 'subscribe before welcome', { req });
    const pageId = typeof m.pageId === 'string' ? m.pageId.toLowerCase() : '';
    const since = m.sinceSeq;
    const pending = m.pendingFromClientSeq;
    const mode = m.mode ?? 'live';
    if (!UUID_RE.test(pageId) || typeof since !== 'number' || !Number.isSafeInteger(since) || since < 0) return this.protocolError(s, 'bad subscribe', { req });
    if (pending !== undefined && (typeof pending !== 'number' || !Number.isSafeInteger(pending) || pending < 0)) return this.protocolError(s, 'bad pendingFromClientSeq', { req });
    if (mode !== 'live' && mode !== 'write') return this.protocolError(s, 'bad subscribe mode', { req });
    const service = (c.flags[s] & CONN_SERVICE) !== 0;
    // SR-24: reading a page needs files:read (the API never mints rt tokens without it; defence in depth)
    if (!(c.scopes[s] & SCOPE_READ)) return this.sendError(s, ErrorCode.FORBIDDEN, 'subscribe needs the files:read scope', { req });
    const editor = canEdit(c.role[s], c.scopes[s], service);
    // writer mode (ADR 0303) stays editor-only: role >= editor and files:write
    if (mode === 'write' && !editor) {
      this.stats.inc('readOnly');
      return this.sendError(s, ErrorCode.READ_ONLY, 'write mode needs editor role and files:write', { req });
    }
    if (c.roomCount(s) >= MAX_ROOMS_PER_CONN) return this.protocolError(s, `at most ${MAX_ROOMS_PER_CONN} subscriptions per socket`, { req });
    const flags = (mode === 'write' ? SUB_WRITE | SUB_HIDDEN : 0) | (service ? SUB_HIDDEN : 0) | (editor ? SUB_CAN_EDIT : 0) | (c.flags[s] & CONN_AGENT ? SUB_AGENT : 0);
    const name = utf8Bytes(this.names.strs[c.name[s]]);
    const w = this.toOwner[c.owner[s]];
    const off = w.reserve(G2O.SUBSCRIBE, c.connId(s), 0, subscribeLength(name));
    writeSubscribe(
      w.target,
      off,
      {
        req,
        sinceSeq: since,
        pendingFrom: typeof pending === 'number' ? pending : -1,
        clientId: c.clientId[s],
        flags,
        fileId: this.files.strs[c.file[s]],
        pageId,
        userId: this.users.strs[c.user[s]],
        color: PEER_COLORS[c.clientId[s] % PEER_COLORS.length],
      },
      name,
    );
    w.commit();
  }

  private onUnsubscribe(s: number, m: Record<string, unknown>) {
    const c = this.conns;
    const room = m.room;
    if (typeof room !== 'number' || !Number.isInteger(room)) return this.protocolError(s, 'bad unsubscribe');
    const ri = c.roomIndex(s, room);
    if (ri < 0) return this.protocolError(s, 'not subscribed to room', { room });
    this.leaveRoom(s, ri);
  }

  private leaveRoom(s: number, ri: number) {
    const c = this.conns;
    const room = c.rooms[ri];
    this.forgetRoom(s, ri);
    this.toOwner[c.owner[s]].signal(G2O.UNSUBSCRIBE, c.connId(s), room);
  }

  /** Drops the socket's room locally: topics, presence membership and pending presence (no owner message). */
  private forgetRoom(s: number, ri: number) {
    const c = this.conns;
    const room = c.rooms[ri];
    const ws = c.ws[s];
    if (ws && c.roomMode[ri] & RM_SYNCED && !(c.roomMode[ri] & RM_WRITE)) ws.unsubscribe(`o${room}`);
    this.removePresMember(s, ri, room);
    c.rooms[ri] = -1;
    c.roomMode[ri] = 0;
    if (c.presRoom[s] === room) {
      this.presence.clear(s);
      c.presRoom[s] = -1;
    }
    if (c.vpRoom[s] === room) {
      c.vpRoom[s] = -1;
      c.follow[s] = 0;
    }
  }

  private addPresMember(s: number, ri: number, room: number) {
    const c = this.conns;
    if (c.rpos[ri] >= 0) return;
    let list = this.presMembers.get(room);
    if (!list) this.presMembers.set(room, (list = new RoomMembers()));
    c.rpos[ri] = list.add(s);
  }

  private removePresMember(s: number, ri: number, room: number) {
    const c = this.conns;
    const pos = c.rpos[ri];
    if (pos < 0) return;
    c.rpos[ri] = -1;
    const list = this.presMembers.get(room);
    if (!list) return;
    const moved = list.removeAt(pos);
    if (moved >= 0) {
      const mri = c.roomIndex(moved, room);
      if (mri >= 0) c.rpos[mri] = pos;
    }
    if (list.n === 0) this.presMembers.delete(room);
  }

  // ---------------------------------------------------------------- OPS (hot path)

  /** Server-driven retry delay for the socket's current level (ADR 0204). */
  private retryDelay(s: number): number {
    const base = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** this.conns.retryLevel[s]);
    return Math.round(base / 2 + (Math.random() * base) / 2);
  }

  /** Sets (or lowers) the retry floor; a new floor raises the retry level. */
  private setFloor(s: number, clientSeq: number, code: number): void {
    const c = this.conns;
    const f = c.retryFloor[s];
    if (f >= 0 && f <= clientSeq) return;
    c.retryFloor[s] = clientSeq;
    c.floorCode[s] = code;
    if (c.probe[s] >= clientSeq) c.probe[s] = -1;
    if (c.retryLevel[s] < RETRY_MAX_LEVEL) c.retryLevel[s]++;
  }

  private onOps(s: number, u8: Uint8Array) {
    const c = this.conns;
    // header: tag room:varuint clientSeq:varuint
    let p = 1;
    let room = 0;
    let mul = 1;
    for (let i = 0; ; i++) {
      if (p >= u8.length || i > 7) return this.protocolError(s, 'bad OPS header');
      const b = u8[p++];
      room += (b & 0x7f) * mul;
      if (!(b & 0x80)) break;
      mul *= 128;
    }
    let clientSeq = 0;
    mul = 1;
    for (let i = 0; ; i++) {
      if (p >= u8.length || i > 7) return this.protocolError(s, 'bad OPS header', { room });
      const b = u8[p++];
      clientSeq += (b & 0x7f) * mul;
      if (!(b & 0x80)) break;
      mul *= 128;
    }
    if (!canEdit(c.role[s], c.scopes[s], (c.flags[s] & CONN_SERVICE) !== 0)) {
      this.stats.inc('readOnly');
      return this.sendError(s, ErrorCode.READ_ONLY, 'this connection cannot edit (role or token scope)', { room, clientSeq });
    }
    if (this.draining) return; // the author keeps the batch pending and resends after reconnecting
    if (u8.length > MAX_MESSAGE_BYTES) return this.sendError(s, ErrorCode.TOO_LARGE, `OPS frame over ${MAX_MESSAGE_BYTES} bytes; split it`, { room, clientSeq });
    if (c.roomIndex(s, room) < 0) return this.sendError(s, ErrorCode.NOT_FOUND, 'room not subscribed on this socket', { room, clientSeq });
    // Retry floor (ADR 0202) and floor probe (ADR 0204): after a refusal of j, nothing after j passes until j is
    // resent; j then travels alone, and later batches wait here until j is answered. So refused traffic never
    // reaches an owner, however a client resends.
    const floor = c.retryFloor[s];
    if (floor >= 0) {
      if (clientSeq > floor) return this.refuse(s, room, clientSeq, floor);
      if (clientSeq === floor) {
        c.retryFloor[s] = -1;
        c.probe[s] = clientSeq;
        c.probeAt[s] = performance.now();
      }
    } else if (c.probe[s] >= 0 && clientSeq > c.probe[s]) {
      if (performance.now() - c.probeAt[s] < PROBE_TIMEOUT_MS) {
        // The first batch refused behind the probe becomes the floor: once j is answered, nothing after this one may
        // overtake it (a client that sent j..k in one burst must resend from here, in order).
        c.retryFloor[s] = clientSeq;
        return this.refuse(s, room, clientSeq, c.probe[s]);
      }
      c.probe[s] = -1;
    }
    if (!this.take(s, B_OPS, 1) || !this.take(s, B_BYTES, u8.length)) {
      this.stats.inc('rateLimited');
      this.setFloor(s, clientSeq, FLOOR_RATE_LIMITED);
      const b = s * 4;
      const wait = Math.max((-c.bucket[b + B_OPS] * 1000) / OPS_MSGS_PER_SEC, (-c.bucket[b + B_BYTES] * 1000) / OPS_BYTES_PER_SEC, 0);
      return this.sendRefusal(s, ErrorCode.RATE_LIMITED, 'connection op rate exceeded', room, clientSeq, Math.max(Math.ceil(wait), this.retryDelay(s)));
    }
    const scan = this.scan;
    const t0 = performance.now();
    const res = scanBatch(u8, p, u8.length, c.clientId[s], scan);
    const dt = performance.now() - t0;
    if (!res.ok) {
      trimScan(scan);
      return this.protocolError(s, `malformed op list at byte ${res.at}`, { room, clientSeq });
    }
    const n = scan.count;
    const extras = scan.extraCount;
    if (n > 0) this.stats.observe('scanNs', (dt * 1e6) / Math.max(n, n + extras / 8));
    // per-user caps: ops by count, node ids by count (SR-03: one DELETE of 1M ids is not "one op")
    if (!this.takeUser(s, U_OPS, n, USER_OPS_PER_SEC) || (extras > 0 && !this.takeUser(s, U_IDS, extras, USER_IDS_PER_SEC))) {
      this.stats.inc('rateLimited');
      this.setFloor(s, clientSeq, FLOOR_RATE_LIMITED);
      trimScan(scan);
      return this.sendRefusal(s, ErrorCode.RATE_LIMITED, 'user op rate exceeded', room, clientSeq, Math.max(1000, this.retryDelay(s)));
    }
    // ring payload: clientId u32 | clientSeq f64 | summaryLen u32 | summary | op list bytes
    const sumLen = summaryLength(n, extras);
    const opsLen = u8.length - p;
    const payload = 16 + sumLen + opsLen;
    const w = this.toOwner[c.owner[s]];
    if (w.backlogBytes + payload > OWNER_BACKLOG_BUSY_BYTES && w.backlogBytes > 0) {
      // the owner is behind: refuse here (the batch stays with its author) instead of queueing on the heap
      this.stats.inc('backlogBusy');
      this.setFloor(s, clientSeq, FLOOR_BUSY);
      trimScan(scan);
      return this.sendRefusal(s, ErrorCode.BUSY, 'server busy', room, clientSeq, this.retryDelay(s));
    }
    let rejected = 0;
    for (let i = 0; i < n; i++) if (scan.verdict[i] !== 0) rejected++;
    this.st[this.stats.i.opsBatches]++;
    this.st[this.stats.i.opsScanned] += n;
    this.st[this.stats.i.opsStatelessRejected] += rejected;
    const off = w.reserve(G2O.OPS, c.connId(s), room, payload);
    const t = w.target;
    putU32(t, off, c.clientId[s]);
    putF64(t, off + 4, clientSeq);
    putU32(t, off + 12, sumLen);
    writeSummary(t, off + 16, scan, p);
    t.set(u8.subarray(p), off + 16 + sumLen);
    w.commit();
    trimScan(scan);
  }

  /** Refusal of a batch above a floor or an unanswered probe: same code as the floor, no level bump. */
  private refuse(s: number, room: number, clientSeq: number, from: number) {
    this.st[this.stats.i.floorRefused]++;
    const code = this.conns.floorCode[s] === FLOOR_BUSY ? ErrorCode.BUSY : ErrorCode.RATE_LIMITED;
    this.sendRefusal(s, code, `resend from clientSeq ${from}`, room, clientSeq, this.retryDelay(s));
  }

  // ---------------------------------------------------------------- presence (in)

  private onPresence(s: number, u8: Uint8Array) {
    const c = this.conns;
    if (c.flags[s] & CONN_SERVICE) return void this.st[this.stats.i.presenceDropped]++;
    let p = 1;
    let room = 0;
    let mul = 1;
    for (let i = 0; ; i++) {
      if (p >= u8.length || i > 7) return this.protocolError(s, 'bad PRESENCE header');
      const b = u8[p++];
      room += (b & 0x7f) * mul;
      if (!(b & 0x80)) break;
      mul *= 128;
    }
    const ri = c.roomIndex(s, room);
    if (ri < 0 || c.roomMode[ri] & RM_WRITE || !this.take(s, B_PRES, 1)) return void this.st[this.stats.i.presenceDropped]++;
    if (c.presRoom[s] >= 0 && c.presRoom[s] !== room) this.flushPresence(s);
    if (this.presence.mergeDiff(s, u8, p, u8.length) < 0) return void this.st[this.stats.i.presenceDropped]++;
    this.st[this.stats.i.presenceIn]++;
    // the socket's own viewport and follow target drive what it receives (ADR 0203)
    const t = this.presence;
    if (t.flags[s] & PF_VIEWPORT) {
      const v = s * 4;
      c.vp[v] = t.viewport(s, 0);
      c.vp[v + 1] = t.viewport(s, 1);
      c.vp[v + 2] = t.viewport(s, 2);
      c.vp[v + 3] = t.viewport(s, 3);
      c.vpRoom[s] = room;
    }
    if (t.flags[s] & PF_FOLLOW) c.follow[s] = t.follow[s];
    if (c.presRoom[s] < 0) this.markDirty(s);
    c.presRoom[s] = room;
  }

  private markDirty(s: number) {
    if (this.presDirtyN === this.presDirty.length) {
      const g = new Int32Array(this.presDirty.length * 2);
      g.set(this.presDirty);
      this.presDirty = g;
      this.presNext = new Int32Array(g.length);
    }
    this.presDirty[this.presDirtyN++] = s;
  }

  /** Sends the socket's merged delta to its owner. False when the ring is full (the delta is kept for next tick). */
  private flushPresence(s: number): boolean {
    const c = this.conns;
    const room = c.presRoom[s];
    if (room < 0) return true;
    const len = this.presence.encodedLength(s);
    const w = this.toOwner[c.owner[s]];
    const off = w.reserveDirect(G2O.PRESENCE, c.connId(s), room, len);
    if (off < 0) {
      this.st[this.stats.i.presenceDeferred]++;
      return false;
    }
    this.presence.encode(s, w.target, off);
    w.commit();
    this.presence.clear(s);
    c.presRoom[s] = -1;
    return true;
  }

  private presenceTick() {
    const n = this.presDirtyN;
    if (!n) return;
    const list = this.presDirty;
    const next = this.presNext;
    let k = 0;
    for (let i = 0; i < n; i++) {
      const s = list[i];
      if (!this.conns.ws[s] || this.conns.presRoom[s] < 0) continue;
      // shed under overload: a delta that does not fit stays merged in its slot and goes next tick
      if (!this.flushPresence(s)) next[k++] = s;
    }
    this.presDirty = next;
    this.presNext = list;
    this.presDirtyN = k;
  }

  // ---------------------------------------------------------------- presence (out): one frame per recipient

  private frameView(len: number): Uint8Array {
    if (len > VIEW_CACHE_MAX) return this.frameBuf.subarray(0, len);
    return (this.frameViews[len] ??= new Uint8Array(this.frameBuf.buffer, 0, len));
  }

  private ensureFanoutScratch(recLen: number, entries: number, groups: number) {
    const need = frameBound(recLen);
    if (this.frameBuf.length < need) {
      this.frameBuf = new Uint8Array(Math.max(need, this.frameBuf.length * 2));
      this.frameViews = [];
    }
    if (this.inc.length < entries) {
      this.inc = new Uint8Array(entries * 2);
      this.entOff = new Int32Array(entries * 2);
    }
    if (this.groupConn.length < groups) {
      this.groupConn = new Uint32Array(groups * 2);
      this.groupOff = new Int32Array(groups * 2);
      this.groupN = new Int32Array(groups * 2);
    }
  }

  /**
   * Room presence tick from an owner (ADR 0203): for each live recipient on this gateway, the entries it may see
   * (never its own; motion only in its viewport or from its followee, capped), plus refresh entries meant for it,
   * in one PRESENCE_BATCH. Allocates nothing per recipient.
   */
  private onPresenceRoom(room: number, rec: Uint8Array, off: number, len: number) {
    const list = this.presMembers.get(room);
    if (!list) return;
    const end = off + len;
    const nE = getU16(rec, off + 4);
    const nG = getU16(rec, off + 6);
    // locate the refresh groups once per record
    let p = off + ROOM_HEADER;
    for (let i = 0; i < nE; i++) p += ENTRY_HEADER + getU16(rec, p + 8);
    let maxGroup = 0;
    this.ensureFanoutScratch(len, nE + 64, nG);
    for (let g = 0; g < nG; g++) {
      if (p + 8 > end) return;
      this.groupConn[g] = getU32(rec, p);
      const k = getU16(rec, p + 4);
      this.groupN[g] = k;
      p += 8;
      this.groupOff[g] = p;
      for (let i = 0; i < k; i++) p += ENTRY_HEADER + getU16(rec, p + 8);
      if (k > maxGroup) maxGroup = k;
    }
    if (p > end) return;
    this.ensureFanoutScratch(len, nE + maxGroup, nG);
    const c = this.conns;
    const r = this.recipient;
    for (let i = 0; i < list.n; i++) {
      const s = list.slots[i];
      const ws = c.ws[s];
      if (!ws || c.flags[s] & (CONN_CLOSING | CONN_SOFT)) {
        this.st[this.stats.i.presenceSkipped]++;
        continue;
      }
      r.client = c.clientId[s];
      r.conn = c.connId(s);
      r.hasVp = c.vpRoom[s] === room;
      if (r.hasVp) {
        const v = s * 4;
        r.vx = c.vp[v];
        r.vy = c.vp[v + 1];
        r.vw = c.vp[v + 2];
        r.vh = c.vp[v + 3];
      }
      r.follow = r.hasVp ? c.follow[s] : 0;
      let gOff = 0;
      let gN = 0;
      for (let g = 0; g < nG; g++) {
        if (this.groupConn[g] === r.conn) {
          gOff = this.groupOff[g];
          gN = this.groupN[g];
          break;
        }
      }
      const flen = buildFrame(rec, off, room, r, nE, gOff, gN, this.frameBuf, this.inc, this.entOff);
      if (flen === 0) {
        this.st[this.stats.i.presenceSkipped]++;
        continue;
      }
      this.st[this.stats.i.presenceFramesOut]++;
      this.st[this.stats.i.presenceEntriesOut] += BUILT.entries;
      curWs = ws;
      curBuf = this.frameView(flen);
      ws.cork(sendCurrentBinary);
      curWs = null;
      curBuf = EMPTY;
      if (curResult === 2) this.closeSlow(s);
    }
  }

  // ---------------------------------------------------------------- owner messages

  private readonly onOwnerMsg = (type: number, a: number, b: number, buf: Uint8Array, off: number, len: number): void => {
    try {
      this.handleOwnerMsg(type, a, b, buf, off, len);
    } catch (err) {
      this.log.error('owner message failed', { err, type });
    }
  };

  private handleOwnerMsg(type: number, a: number, b: number, buf: Uint8Array, off: number, len: number) {
    const c = this.conns;
    switch (type) {
      case O2G.SEND_BIN: {
        const s = c.slotOf(a);
        if (s < 0) return;
        if (buf[off] === MsgTag.ACK) this.onAckOut(s, buf, off, len);
        this.sendBin(s, buf.subarray(off, off + len));
        return;
      }
      case O2G.SEND_TEXT: {
        const s = c.slotOf(a);
        if (s >= 0) this.sendText(s, Buffer.from(buf.slice(off, off + len)).toString('utf8'));
        return;
      }
      case O2G.BUSY: {
        const s = c.slotOf(a);
        if (s < 0) return;
        const clientSeq = getF64(buf, off);
        const hint = getU32(buf, off + 8);
        const mlen = buf[off + 12] | (buf[off + 13] << 8);
        const message = Buffer.from(buf.slice(off + 14, off + 14 + mlen)).toString('utf8');
        this.st[this.stats.i.busyRelayed]++;
        if (c.probe[s] === clientSeq) c.probe[s] = -1;
        this.setFloor(s, clientSeq, FLOOR_BUSY);
        // the owner's hint (its commit lag) never pushes a retry past RETRY_MAX_MS: recovery stays prompt once load drops
        this.sendError(s, ErrorCode.BUSY, message, { room: b, clientSeq, retryAfterMs: Math.min(RETRY_MAX_MS, Math.max(hint, this.retryDelay(s))) });
        return;
      }
      case O2G.SUBSCRIBED: {
        const s = c.slotOf(a);
        if (s < 0) return;
        const mode = buf[off] ? RM_WRITE : 0;
        if (!c.addRoom(s, b, mode)) return;
        this.sendText(s, Buffer.from(buf.slice(off + 1, off + len)).toString('utf8'));
        return;
      }
      case O2G.SYNCED: {
        const s = c.slotOf(a);
        if (s < 0) return;
        const ri = c.roomIndex(s, b);
        if (ri < 0) return;
        c.roomMode[ri] |= RM_SYNCED;
        const ws = c.ws[s]!;
        if (!(c.roomMode[ri] & RM_WRITE)) {
          ws.subscribe(`o${b}`);
          if (!(c.flags[s] & CONN_SERVICE)) this.addPresMember(s, ri, b);
        }
        this.sendText(s, Buffer.from(buf.slice(off, off + len)).toString('utf8'));
        return;
      }
      case O2G.PUBLISH_BIN:
      case O2G.PUBLISH_TEXT: {
        const binary = type === O2G.PUBLISH_BIN;
        const topic = `o${b}`;
        const data = binary ? buf.subarray(off, off + len) : Buffer.from(buf.slice(off, off + len)).toString('utf8');
        const skip = a > 0 ? c.slotOf(a - 1) : -1;
        const ws = skip >= 0 ? c.ws[skip] : undefined;
        this.st[this.stats.i.publishes]++;
        if (ws && ws.isSubscribed(topic)) ws.publish(topic, data, binary);
        else this.app.publish(topic, data, binary);
        return;
      }
      case O2G.PRESENCE_ROOM:
        return this.onPresenceRoom(b, buf, off, len);
      case O2G.CLIENT_ID: {
        const s = c.slotOf(a);
        if (s < 0) return;
        const next = (c.flags[s] & CONN_ALLOC_NEXT) !== 0;
        c.flags[s] &= ~(CONN_ALLOC | CONN_ALLOC_NEXT);
        const cid = getU32(buf, off) | 0;
        if (cid === -2) {
          this.stats.inc('rateLimited');
          this.sendError(s, ErrorCode.RATE_LIMITED, 'too many new clientIds for this user and file; reconnect with your clientGrant', { fatal: !next, retryAfterMs: 60_000 });
          if (!next) this.end(s, Close.RATE_LIMITED, 'rate_limited');
          return;
        }
        if (cid <= 0) {
          this.sendError(s, ErrorCode.INTERNAL, 'could not allocate a clientId', { fatal: !next });
          if (!next) this.end(s, 1011, 'internal');
          return;
        }
        c.clientId[s] = cid;
        if (next) this.sendText(s, JSON.stringify({ type: 'client_id', clientId: cid, clientGrant: this.grant(s) }));
        else this.welcome(s);
        return;
      }
      case O2G.KICK: {
        const s = c.slotOf(a);
        if (s < 0) return;
        const ri = c.roomIndex(s, b);
        if (ri >= 0) this.forgetRoom(s, ri);
        return;
      }
      case O2G.ROOM_GONE: {
        for (let s = 0; s < c.capacity; s++) {
          if (!c.ws[s]) continue;
          const ri = c.roomIndex(s, b);
          if (ri >= 0) this.leaveRoom(s, ri);
        }
        return;
      }
    }
  }

  /** An ACK to this socket answers its floor probe and lowers its retry level. */
  private onAckOut(s: number, buf: Uint8Array, off: number, len: number) {
    const c = this.conns;
    if (c.retryLevel[s] > 0) c.retryLevel[s]--;
    if (c.probe[s] < 0) return;
    // ACK = tag room:varuint clientSeq:varuint ...
    let p = off + 1;
    const end = off + len;
    while (p < end && buf[p] & 0x80) p++;
    p++;
    let cs = 0;
    let mul = 1;
    for (let i = 0; i < 8 && p < end; i++) {
      const x = buf[p++];
      cs += (x & 0x7f) * mul;
      if (!(x & 0x80)) break;
      mul *= 128;
    }
    if (cs >= c.probe[s]) c.probe[s] = -1;
  }

  // ---------------------------------------------------------------- linora_auth / linora_file / re-check (from main)

  /** Applies a revocation or role change to the denylist and to live sockets; returns sockets affected. */
  applyAuth(e: AuthEvent, atS: number, recheck = false): number {
    this.deny.apply(e, atS);
    const c = this.conns;
    let hits = 0;
    const credIdx = e.kind === 'cred_revoked' ? this.creds.find(e.sid) : -2;
    if (credIdx === -1) return 0; // no socket on this thread holds the credential: skip the slot scan (S2-S3)
    const userIdx = 'userId' in e ? this.users.find(e.userId) : -2;
    const projIdx = 'projectId' in e ? this.projects.find(e.projectId) : -2;
    const fileIdx = e.kind === 'file_deleted' ? this.files.find(e.fileId) : -2;
    for (let s = 0; s < c.capacity; s++) {
      if (!c.ws[s] || c.flags[s] & CONN_CLOSING) continue;
      switch (e.kind) {
        case 'cred_revoked':
          if (credIdx >= 0 && c.cred[s] === credIdx) {
            hits++;
            this.sendError(s, ErrorCode.UNAUTHORIZED, 'credential revoked', { fatal: true });
            this.end(s, Close.UNAUTHORIZED, 'revoked');
          }
          break;
        case 'member_removed':
          if (userIdx >= 0 && projIdx >= 0 && c.user[s] === userIdx && c.project[s] === projIdx) {
            hits++;
            this.fileEvent(s, 'access_revoked');
            this.end(s, Close.FORBIDDEN, 'access_revoked');
          }
          break;
        case 'project_deleted':
          if (projIdx >= 0 && c.project[s] === projIdx) {
            hits++;
            this.fileEvent(s, 'file_deleted');
            this.end(s, Close.FORBIDDEN, 'file_deleted');
          }
          break;
        case 'file_deleted':
          if (fileIdx >= 0 && c.file[s] === fileIdx) {
            hits++;
            this.fileEvent(s, 'file_deleted');
            this.end(s, Close.FORBIDDEN, 'file_deleted');
          }
          break;
        case 'role_changed':
          if (userIdx >= 0 && projIdx >= 0 && c.user[s] === userIdx && c.project[s] === projIdx) {
            const r = roleRank(e.role);
            if (recheck && r >= c.role[s]) break; // a re-check only ever lowers
            hits++;
            if (r < c.role[s]) c.role[s] = r;
            this.fileEvent(s, 'role_changed');
          }
          break;
        case 'member_added':
          break;
      }
    }
    this.stats.inc(recheck ? 'recheckCloses' : 'revocationCloses', hits);
    return hits;
  }

  /** Distinct access tuples of this thread's user sockets, for the periodic re-check (SR-04). */
  credentials(): CredTuple[] {
    const c = this.conns;
    const seen = new Map<string, CredTuple>();
    for (let s = 0; s < c.capacity; s++) {
      if (!c.ws[s] || c.flags[s] & (CONN_CLOSING | CONN_SERVICE)) continue;
      const k = `${c.cred[s]}|${c.user[s]}|${c.project[s]}|${c.file[s]}`;
      const t = seen.get(k);
      if (t) t[4] = Math.max(t[4], c.role[s]);
      else seen.set(k, [this.creds.strs[c.cred[s]], this.users.strs[c.user[s]], c.project[s] >= 0 ? this.projects.strs[c.project[s]] : '', this.files.strs[c.file[s]], c.role[s]]);
    }
    return [...seen.values()];
  }

  private fileEvent(s: number, event: 'role_changed' | 'access_revoked' | 'file_deleted') {
    this.sendText(s, JSON.stringify({ type: 'file_event', fileId: this.files.strs[this.conns.file[s]], event }));
  }

  /** linora_file: pages_changed / file_renamed to every socket of the file (one publish). */
  applyFileEvent(e: FileEvent): void {
    if (this.files.find(e.fileId) < 0) return;
    this.stats.inc('publishes');
    this.app.publish(`f${e.fileId}`, JSON.stringify({ type: 'file_event', fileId: e.fileId, event: e.event }), false);
  }
}

// reusable cork callback state (no closure per send)
let curWs: WebSocket<UserData> | null = null;
let curBuf: Uint8Array = new Uint8Array(0);
let curText = '';
let curResult = 0;
const EMPTY = new Uint8Array(0);
function sendCurrentBinary() {
  curResult = curWs!.send(curBuf, true);
}
function sendCurrentText() {
  curResult = curWs!.send(curText, false);
}
