// RealtimeConnection: one WebSocket per (client, file), DOM-free (browsers and Node). sync.md
// "Connection lifecycle":
//   token (reused across reconnects, refreshed at 80% of its life) -> WS `linora.v1, linora-rt.<token>` ->
//   hello (+ pipelined subscribes) -> welcome{clientId, clientGrant, role} -> per page: subscribe{sinceSeq,
//   pendingFromClientSeq} -> tail BROADCASTs -> synced -> live.
// Reconnect: full-jitter backoff 1 s -> 30 s, honouring retryAfterMs; the clientId grant keeps the id space
// so unacked batches dedupe. Close codes (ADR 0202): 4001 refresh the token, 4003/4009 fatal, 4010 retry
// after retryAfterMs.
//
// Two ways to use a page subscription:
//   attach(pageId, sink) -> RoomLink   raw frames for a replica (ReplicaSession)
//   openRoom(pageId, ...) -> RoomChannel   batches with ACK promises, for peers without a replica (MCP)

import {
  ByteWriter,
  DOC_RULES_VERSION,
  IDLE_TIMEOUT_MS,
  MAX_INFLIGHT_BATCHES,
  MsgTag,
  PROTOCOL_VERSION,
  RECONNECT_BASE_MS,
  RECONNECT_MAX_MS,
  REALTIME_SUBPROTOCOL,
  REALTIME_TOKEN_PROTOCOL_PREFIX,
  Reject,
  decodeMsg,
  makeNodeId,
  writeOp,
  writePresence,
  type ClientControl,
  type ClientSeq,
  type FileId,
  type NodeId,
  type Op,
  type PageId,
  type PeerInfo,
  type PeerState,
  type PresenceUpdate,
  type Rejection,
  type RejectReason,
  type Role,
  type Seq,
  type ServerControl,
  type ServerError,
  type ServerFileEvent,
  type ServerWelcome,
} from '@linorahq/shared';
import { SOCKET_OPEN, defaultSocketFactory, realTimers, type SocketFactory, type SocketLike, type Timers } from './env.ts';
import { PeerMap, PresenceThrottle } from './presence.ts';
import type { RoomLink, RoomSink } from './session.ts';

export type ConnectionState = 'idle' | 'connecting' | 'open' | 'offline' | 'closed';
export type FileEventName = ServerFileEvent['event'];

export interface RealtimeToken {
  token: string;
  url: string;
  expiresAt: string;
}

export interface RealtimeConnectionOptions {
  fileId: FileId;
  /** POST /v1/realtime/token. Throw an Error with `status` 401/403 to stop reconnecting (fatal). */
  getRealtimeToken: () => Promise<RealtimeToken>;
  client: { name: string; kind: 'human' | 'agent'; version: string };
  socketFactory?: SocketFactory;
  timers?: Timers;
  /** [0, 1) source for backoff jitter (tests pass a seeded one). */
  random?: () => number;
}

export const PING_INTERVAL_MS = 25_000;
const CLOSE_UNAUTHORIZED = 4001;
const CLOSE_REVOKED = 4003;
const CLOSE_VERSION = 4009;
const CLOSE_GOING_AWAY = 4010;
const CLOSE_CLIENT_IDLE = 4000;

interface RoomEntry {
  pageId: PageId;
  sink: RoomSink;
  room: number;
  req: number;
  subscribed: boolean;
  throttle: PresenceThrottle;
  closed: boolean;
}

export class RealtimeConnection {
  readonly fileId: FileId;
  private readonly opts: RealtimeConnectionOptions;
  private readonly timers: Timers;
  private readonly random: () => number;
  private readonly socketFactory: SocketFactory;

  private _state: ConnectionState = 'idle';
  private socket: SocketLike | null = null;
  private token: (RealtimeToken & { refreshAt: number }) | null = null;
  private _welcome: ServerWelcome | null = null;
  private grant: string | undefined;
  private attempt = 0;
  private retryAfter = 0;
  private reconnectTimer: unknown = null;
  private pingTimer: unknown = null;
  private lastRx = 0;
  private reqSeq = 0;
  private clientSeq = 0;
  private counter = 0;
  private readonly rooms = new Map<PageId, RoomEntry>();
  private readonly byRoom = new Map<number, RoomEntry>();
  private welcomeWaiters: { resolve: (w: ServerWelcome) => void; reject: (e: Error) => void }[] = [];
  private readonly stateCbs = new Set<(s: ConnectionState) => void>();
  private readonly fileCbs = new Set<(e: FileEventName) => void>();
  private readonly fatalCbs = new Set<(code: string, message: string) => void>();
  private readonly roleCbs = new Set<(r: Role) => void>();
  /** Round-trip time of the last PING, ms. */
  rtt = 0;

  constructor(opts: RealtimeConnectionOptions) {
    this.opts = opts;
    this.fileId = opts.fileId;
    this.timers = opts.timers ?? realTimers;
    this.random = opts.random ?? Math.random;
    this.socketFactory = opts.socketFactory ?? defaultSocketFactory();
  }

  get state(): ConnectionState {
    return this._state;
  }

  /** @internal The clock this connection runs on (shared with its room channels). */
  get clock(): Timers {
    return this.timers;
  }

  get welcome(): ServerWelcome | null {
    return this._welcome;
  }

  get clientId(): number {
    return this._welcome?.clientId ?? 0;
  }

  get role(): Role {
    return this._welcome?.role ?? 'viewer';
  }

  newId(): NodeId {
    return makeNodeId(this.clientId, ++this.counter);
  }

  connect(): Promise<ServerWelcome> {
    if (this._state === 'closed') return Promise.reject(new Error('connection closed'));
    if (this._state === 'open' && this._welcome) return Promise.resolve(this._welcome);
    const p = new Promise<ServerWelcome>((resolve, reject) => this.welcomeWaiters.push({ resolve, reject }));
    if (this._state === 'idle') void this.open();
    return p;
  }

  onState(cb: (s: ConnectionState) => void): () => void {
    this.stateCbs.add(cb);
    return () => this.stateCbs.delete(cb);
  }

  onFileEvent(cb: (e: FileEventName) => void): () => void {
    this.fileCbs.add(cb);
    return () => this.fileCbs.delete(cb);
  }

  /** Terminal problems: version_mismatch (reload the app), unauthorized (log in), access_revoked, forbidden. */
  onFatal(cb: (code: string, message: string) => void): () => void {
    this.fatalCbs.add(cb);
    return () => this.fatalCbs.delete(cb);
  }

  onRole(cb: (r: Role) => void): () => void {
    this.roleCbs.add(cb);
    return () => this.roleCbs.delete(cb);
  }

  close(): void {
    if (this._state === 'closed') return;
    this.setState('closed');
    this.clearTimers();
    const ws = this.socket;
    this.socket = null;
    if (ws) {
      ws.onclose = ws.onmessage = ws.onerror = ws.onopen = null;
      try {
        ws.close(1000, 'client closed');
      } catch {
        // already closing
      }
    }
    for (const e of [...this.rooms.values()]) {
      e.throttle.dispose();
      e.sink.onLinkClosed('closed');
    }
    this.rooms.clear();
    this.byRoom.clear();
    for (const w of this.welcomeWaiters.splice(0)) w.reject(new Error('connection closed'));
  }

  // ---------------------------------------------------------------- rooms

  /** Raw page subscription for a replica session. */
  attach(pageId: PageId, sink: RoomSink): RoomLink {
    if (this.rooms.has(pageId)) throw new Error(`page ${pageId} is already subscribed on this connection`);
    const entry: RoomEntry = {
      pageId,
      sink,
      room: -1,
      req: 0,
      subscribed: false,
      closed: false,
      throttle: new PresenceThrottle((p) => this.sendPresence(entry, p), this.timers),
    };
    this.rooms.set(pageId, entry);
    if (this._state === 'open') this.subscribe(entry);
    else if (this._state === 'idle') void this.open();
    const conn = this;
    return {
      get clientId() {
        return conn.clientId;
      },
      get role() {
        return conn.role;
      },
      get room() {
        return entry.room;
      },
      nextClientSeq: () => ++this.clientSeq,
      nextCounter: () => ++this.counter,
      sendOps: (clientSeq, count, opBytes) => {
        if (!entry.subscribed || !this.socket) return;
        const w = new ByteWriter(opBytes.length + 24);
        w.u8(MsgTag.OPS);
        w.varuint(entry.room);
        w.varuint(clientSeq);
        w.varuint(count);
        w.raw(opBytes);
        this.sendRaw(w.finish());
      },
      setPresence: (p) => entry.throttle.set(p),
      resubscribe: () => {
        if (entry.closed) return;
        if (entry.subscribed) this.sendControl({ type: 'unsubscribe', room: entry.room });
        this.forgetRoom(entry);
        if (this._state === 'open') this.subscribe(entry);
      },
      close: () => this.detach(entry),
    };
  }

  /** Page subscription with ACK promises, for peers without a replica (the MCP agent). */
  openRoom(pageId: PageId, opts: { sinceSeq: Seq; events?: RoomChannelEvents }): Promise<RoomChannel> {
    const ch = new Channel(this, pageId, opts.sinceSeq, opts.events ?? {});
    return ch.ready.then(() => ch);
  }

  private detach(entry: RoomEntry): void {
    if (entry.closed) return;
    entry.closed = true;
    entry.throttle.dispose();
    if (entry.subscribed && this.socket) this.sendControl({ type: 'unsubscribe', room: entry.room });
    this.forgetRoom(entry);
    this.rooms.delete(entry.pageId);
  }

  private forgetRoom(entry: RoomEntry): void {
    if (entry.room >= 0 && this.byRoom.get(entry.room) === entry) this.byRoom.delete(entry.room);
    entry.subscribed = false;
    entry.room = -1;
    entry.req = 0;
    entry.throttle.setEnabled(false);
  }

  private subscribe(entry: RoomEntry): void {
    if (!this.socket) return;
    entry.req = ++this.reqSeq;
    const from = entry.sink.resumeFrom();
    const msg: ClientControl = { type: 'subscribe', req: entry.req, pageId: entry.pageId, sinceSeq: from.sinceSeq, mode: 'live' };
    if (from.pendingFromClientSeq !== undefined) msg.pendingFromClientSeq = from.pendingFromClientSeq;
    entry.sink.onConnecting();
    this.sendControl(msg);
  }

  private retrySubscribe(entry: RoomEntry, wait: number): void {
    const ws = this.socket;
    this.timers.setTimeout(() => {
      if (entry.closed || entry.subscribed || entry.req !== 0 || this.socket !== ws || this._state !== 'open') return;
      this.subscribe(entry);
    }, wait);
  }

  private sendPresence(entry: RoomEntry, p: PresenceUpdate): void {
    if (!entry.subscribed) return;
    const w = new ByteWriter(64);
    w.u8(MsgTag.PRESENCE);
    w.varuint(entry.room);
    writePresence(w, p);
    this.sendRaw(w.finish());
  }

  // ---------------------------------------------------------------- socket lifecycle

  private async open(): Promise<void> {
    if (this._state === 'closed') return;
    this.setState('connecting');
    let tok: RealtimeToken & { refreshAt: number };
    try {
      tok = await this.ensureToken();
    } catch (err) {
      if ((this._state as ConnectionState) === 'closed') return;
      const status = (err as { status?: number }).status;
      if (status === 401) return this.fatal('unauthorized', 'not signed in');
      if (status === 403 || status === 404) return this.fatal('forbidden', 'no access to this file');
      this.scheduleReconnect();
      return;
    }
    if ((this._state as ConnectionState) === 'closed') return;
    let url = tok.url;
    if (!/[?&]file=/.test(url)) url += `${url.includes('?') ? '&' : '?'}file=${encodeURIComponent(this.fileId)}`;
    let ws: SocketLike;
    try {
      ws = this.socketFactory(url, [REALTIME_SUBPROTOCOL, REALTIME_TOKEN_PROTOCOL_PREFIX + tok.token]);
    } catch {
      this.token = null;
      this.scheduleReconnect();
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.socket = ws;
    let welcomed = false;
    ws.onopen = () => {
      this.lastRx = this.timers.now();
      const hello: ClientControl = { type: 'hello', protocol: PROTOCOL_VERSION, rulesVersion: DOC_RULES_VERSION, client: this.opts.client };
      if (this.grant) hello.clientGrant = this.grant;
      this.sendControl(hello);
    };
    ws.onmessage = (ev) => {
      if (this.socket !== ws) return;
      this.lastRx = this.timers.now();
      const data = ev.data;
      if (typeof data === 'string') {
        let msg: ServerControl;
        try {
          msg = JSON.parse(data) as ServerControl;
        } catch {
          return;
        }
        if (msg.type === 'welcome') welcomed = true;
        this.onControl(msg);
      } else {
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
        this.onBinary(bytes);
      }
    };
    ws.onerror = () => {
      // onclose follows
    };
    ws.onclose = (ev) => {
      if (this.socket !== ws) return;
      this.socket = null;
      this.onSocketClosed(ev.code, welcomed);
    };
  }

  private async ensureToken(): Promise<RealtimeToken & { refreshAt: number }> {
    const now = this.timers.now();
    if (this.token && now < this.token.refreshAt) return this.token;
    const t = await this.opts.getRealtimeToken();
    const ttl = Math.max(0, Date.parse(t.expiresAt) - Date.now());
    this.token = { ...t, refreshAt: this.timers.now() + ttl * 0.8 };
    return this.token;
  }

  private onSocketClosed(code: number, welcomed: boolean): void {
    this.stopPing();
    for (const e of this.rooms.values()) {
      const was = e.subscribed || e.req !== 0;
      this.forgetRoom(e);
      if (was || welcomed) e.sink.onDisconnected();
    }
    if (this._state === 'closed') return;
    if (code === CLOSE_REVOKED) return this.fatal('access_revoked', 'access to this file was revoked');
    if (code === CLOSE_VERSION) return this.fatal('version_mismatch', 'the app is out of date; reload');
    if (code === CLOSE_UNAUTHORIZED || !welcomed) this.token = null;
    this.setState('offline');
    if (code === CLOSE_GOING_AWAY && this.retryAfter > 0) {
      const wait = this.retryAfter;
      this.retryAfter = 0;
      this.reconnectTimer = this.timers.setTimeout(() => {
        this.reconnectTimer = null;
        void this.open();
      }, wait);
      return;
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this._state === 'closed' || this.reconnectTimer !== null) return;
    if (this._state !== 'offline') this.setState('offline');
    const cap = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.attempt);
    const wait = Math.max(this.retryAfter, this.random() * cap);
    this.retryAfter = 0;
    this.attempt++;
    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimer = null;
      void this.open();
    }, wait);
  }

  /**
   * Reconnects at once when the connection is offline and waiting out its backoff (the tab became
   * visible, the network came back): clears the reconnect timer, resets the backoff and opens now. A
   * no-op while connecting or open, and after close or a fatal error.
   */
  retryNow(): void {
    if (this._state !== 'offline' || this.socket !== null) return;
    if (this.reconnectTimer !== null) {
      this.timers.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.attempt = 0;
    this.retryAfter = 0;
    void this.open();
  }

  /** Drops the socket and reconnects at once (role changes re-read the role from a fresh token). */
  private reconnectNow(refreshToken: boolean): void {
    if (refreshToken) this.token = null;
    const ws = this.socket;
    if (ws) {
      try {
        ws.close(1000, 'reconnect');
      } catch {
        // ignore
      }
    }
  }

  private fatal(code: string, message: string): void {
    for (const cb of this.fatalCbs) cb(code, message);
    for (const w of this.welcomeWaiters.splice(0)) w.reject(Object.assign(new Error(message), { code }));
    for (const e of [...this.rooms.values()]) e.sink.onLinkClosed(code);
    this.close();
  }

  private startPing(): void {
    this.stopPing();
    const tick = () => {
      this.pingTimer = this.timers.setTimeout(tick, PING_INTERVAL_MS);
      if (!this.socket) return;
      if (this.timers.now() - this.lastRx > IDLE_TIMEOUT_MS) {
        try {
          this.socket.close(CLOSE_CLIENT_IDLE, 'idle');
        } catch {
          // ignore
        }
        return;
      }
      const w = new ByteWriter(9);
      w.u8(MsgTag.PING);
      w.f64(this.timers.now());
      this.sendRaw(w.finish());
    };
    this.pingTimer = this.timers.setTimeout(tick, PING_INTERVAL_MS);
  }

  private stopPing(): void {
    if (this.pingTimer !== null) {
      this.timers.clearTimeout(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private clearTimers(): void {
    this.stopPing();
    if (this.reconnectTimer !== null) {
      this.timers.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private sendControl(msg: ClientControl): void {
    const ws = this.socket;
    if (ws && ws.readyState === SOCKET_OPEN) ws.send(JSON.stringify(msg));
  }

  private sendRaw(bytes: Uint8Array): void {
    const ws = this.socket;
    if (ws && ws.readyState === SOCKET_OPEN) ws.send(bytes);
  }

  private setState(s: ConnectionState): void {
    if (s === this._state) return;
    this._state = s;
    for (const cb of this.stateCbs) cb(s);
  }

  // ---------------------------------------------------------------- incoming

  private onControl(msg: ServerControl): void {
    switch (msg.type) {
      case 'welcome': {
        const prevRole = this._welcome?.role;
        if (this._welcome && this._welcome.clientId !== msg.clientId) this.counter = 0;
        this._welcome = msg;
        this.grant = msg.clientGrant;
        this.attempt = 0;
        this.setState('open');
        this.startPing();
        for (const w of this.welcomeWaiters.splice(0)) w.resolve(msg);
        if (prevRole && prevRole !== msg.role) for (const e of this.rooms.values()) e.sink.onRole(msg.role);
        if (prevRole !== msg.role) for (const cb of this.roleCbs) cb(msg.role);
        for (const e of this.rooms.values()) if (!e.subscribed && e.req === 0) this.subscribe(e);
        return;
      }
      case 'subscribed': {
        const e = [...this.rooms.values()].find((x) => x.req === msg.req);
        if (!e) return;
        e.room = msg.room;
        e.subscribed = true;
        this.byRoom.set(msg.room, e);
        e.throttle.setEnabled(true);
        e.sink.onSubscribed(msg.peers, msg.others);
        return;
      }
      case 'synced':
        this.byRoom.get(msg.room)?.sink.onSynced(msg.seq);
        return;
      case 'peer_joined':
        this.byRoom.get(msg.room)?.sink.onPeerJoined(msg.peer);
        return;
      case 'peer_left':
        this.byRoom.get(msg.room)?.sink.onPeerLeft(msg.clientId);
        return;
      case 'client_id':
        this.grant = msg.clientGrant;
        if (this._welcome) this._welcome = { ...this._welcome, clientId: msg.clientId, clientGrant: msg.clientGrant };
        this.counter = 0;
        return;
      case 'file_event':
        for (const cb of this.fileCbs) cb(msg.event);
        if (msg.event === 'role_changed') this.reconnectNow(true);
        return;
      case 'error':
        this.onError(msg);
        return;
    }
  }

  private onError(err: ServerError): void {
    const entry = err.room !== undefined ? this.byRoom.get(err.room) : err.req !== undefined ? [...this.rooms.values()].find((x) => x.req === err.req) : undefined;
    if (err.retryAfterMs !== undefined) this.retryAfter = err.retryAfterMs;
    if (entry) {
      if (err.req !== undefined && !entry.subscribed) {
        entry.req = 0; // the subscribe failed
        // a transient failure (catch-up failed, owner busy): subscribe again after retryAfterMs
        if (err.code === 'busy' || err.code === 'rate_limited' || err.code === 'internal') this.retrySubscribe(entry, err.retryAfterMs ?? 1000);
      }
      entry.sink.onRoomError(err);
      return;
    }
    switch (err.code) {
      case 'version_mismatch':
        this.fatal('version_mismatch', err.message);
        return;
      case 'unauthorized':
        this.token = null;
        return;
      case 'forbidden':
        if (err.fatal) this.fatal('forbidden', err.message);
        return;
      default:
        // going_away / slow_consumer / internal: the socket closes and we reconnect (retryAfterMs honoured)
        return;
    }
  }

  private onBinary(bytes: Uint8Array): void {
    let m;
    try {
      m = decodeMsg(bytes);
    } catch {
      return;
    }
    switch (m.tag) {
      case MsgTag.ACK:
        this.byRoom.get(m.room)?.sink.onAck(m.clientSeq, m.seq, m.rejected);
        return;
      case MsgTag.BROADCAST:
        this.byRoom.get(m.room)?.sink.onBroadcast(m.seq, m.client, m.ops);
        return;
      case MsgTag.PRESENCE_BATCH:
        this.byRoom.get(m.room)?.sink.onPresence(m.others, m.entries);
        return;
      case MsgTag.PONG:
        this.rtt = this.timers.now() - m.t;
        return;
      default:
        return;
    }
  }
}

// ---------------------------------------------------------------- RoomChannel (no replica)

export interface RoomChannelEvents {
  /** Includes this client's own batches replayed in a catch-up tail (client === clientId). */
  broadcast?(seq: Seq, client: number, ops: Op[]): void;
  peers?(): void;
  synced?(seq: Seq): void;
  error?(err: ServerError): void;
  state?(s: 'syncing' | 'live' | 'offline' | 'closed'): void;
}

export interface RoomChannel {
  readonly pageId: PageId;
  readonly room: number;
  readonly seq: Seq;
  peers(): ReadonlyMap<number, PeerState>;
  readonly others: number;
  /** Resolves with the server verdicts once durable; rejects only if the room closes for good, read_only or protocol_error. */
  send(ops: readonly Op[]): Promise<{ seq: Seq; rejected: Rejection[] }>;
  setPresence(p: PresenceUpdate): void;
  resubscribe(sinceSeq: Seq): void;
  close(): void;
}

interface ChannelBatch {
  clientSeq: ClientSeq;
  count: number;
  bytes: Uint8Array;
  resolve: (v: { seq: Seq; rejected: Rejection[] }) => void;
  reject: (e: Error) => void;
}

class Channel implements RoomChannel, RoomSink {
  readonly pageId: PageId;
  readonly ready: Promise<void>;
  seq: Seq;
  private readonly conn: RealtimeConnection;
  private readonly events: RoomChannelEvents;
  private readonly link: RoomLink;
  private readonly peerMap = new PeerMap();
  private readonly inflight: ChannelBatch[] = [];
  private readonly queue: ChannelBatch[] = [];
  private live = false;
  private blockedFrom = 0;
  private retryTimer: unknown = null;
  private closed = false;
  private readyResolve!: () => void;
  private readyReject!: (e: Error) => void;
  private readyDone = false;

  constructor(conn: RealtimeConnection, pageId: PageId, sinceSeq: Seq, events: RoomChannelEvents) {
    this.conn = conn;
    this.pageId = pageId;
    this.seq = sinceSeq;
    this.events = events;
    this.ready = new Promise((res, rej) => {
      this.readyResolve = res;
      this.readyReject = rej;
    });
    this.link = conn.attach(pageId, this);
  }

  get room(): number {
    return this.link.room;
  }

  get others(): number {
    return this.peerMap.others;
  }

  peers(): ReadonlyMap<number, PeerState> {
    return this.peerMap.peers;
  }

  send(ops: readonly Op[]): Promise<{ seq: Seq; rejected: Rejection[] }> {
    if (this.closed) return Promise.reject(new Error('room closed'));
    const w = new ByteWriter(256);
    for (const op of ops) writeOp(w, op);
    const bytes = w.finish();
    return new Promise((resolve, reject) => {
      this.queue.push({ clientSeq: 0, count: ops.length, bytes, resolve, reject });
      this.pump();
    });
  }

  setPresence(p: PresenceUpdate): void {
    if (this.peerMap.setLocal(p)) this.events.peers?.();
    this.link.setPresence(p);
  }

  resubscribe(sinceSeq: Seq): void {
    this.seq = sinceSeq;
    this.live = false;
    this.link.resubscribe();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.retryTimer !== null) this.conn.clock.clearTimeout(this.retryTimer);
    this.link.close();
    this.failAll(new Error('room closed'));
    this.events.state?.('closed');
  }

  private pump(): void {
    if (!this.live || this.blockedFrom) return;
    while (this.queue.length && this.inflight.length < MAX_INFLIGHT_BATCHES) {
      const b = this.queue.shift()!;
      b.clientSeq = this.link.nextClientSeq();
      this.inflight.push(b);
      this.link.sendOps(b.clientSeq, b.count, b.bytes);
    }
  }

  private failAll(err: Error): void {
    for (const b of this.inflight.splice(0)) b.reject(err);
    for (const b of this.queue.splice(0)) b.reject(err);
    if (!this.readyDone) {
      this.readyDone = true;
      this.readyReject(err);
    }
  }

  // RoomSink
  onConnecting(): void {}
  onSubscribed(peers: readonly PeerInfo[], others: number): void {
    this.peerMap.self = this.conn.clientId;
    this.peerMap.reset(peers, others);
    this.events.state?.('syncing');
    this.events.peers?.();
  }
  onSynced(seq: Seq): void {
    if (seq > this.seq) this.seq = seq;
    this.live = true;
    if (!this.readyDone) {
      this.readyDone = true;
      this.readyResolve();
    }
    this.events.synced?.(seq);
    this.events.state?.('live');
    for (const b of this.inflight) this.link.sendOps(b.clientSeq, b.count, b.bytes);
    this.pump();
  }
  onAck(clientSeq: ClientSeq, seq: Seq, rejected: readonly Rejection[]): void {
    const i = this.inflight.findIndex((b) => b.clientSeq === clientSeq);
    if (i < 0) return;
    const [b] = this.inflight.splice(i, 1);
    if (seq > this.seq) this.seq = seq;
    b.resolve({ seq, rejected: rejected.slice() });
    if (this.blockedFrom && clientSeq >= this.blockedFrom) this.unblock();
    this.pump();
  }

  private unblock(): void {
    const from = this.blockedFrom;
    this.blockedFrom = 0;
    if (this.retryTimer !== null) {
      this.conn.clock.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (!this.live) return;
    for (const b of this.inflight) if (b.clientSeq > from) this.link.sendOps(b.clientSeq, b.count, b.bytes);
  }
  onBroadcast(seq: Seq, client: number, ops: Op[]): void {
    if (seq <= this.seq) return;
    this.seq = seq;
    this.events.broadcast?.(seq, client, ops);
  }
  onPresence(others: number, entries: readonly { client: number; presence: PresenceUpdate }[]): void {
    if (this.peerMap.applyBatch(others, entries)) this.events.peers?.();
  }
  onPeerJoined(peer: PeerInfo): void {
    this.peerMap.join(peer);
    this.events.peers?.();
  }
  onPeerLeft(clientId: number): void {
    if (this.peerMap.leave(clientId)) this.events.peers?.();
  }
  onDisconnected(): void {
    this.live = false;
    this.blockedFrom = 0;
    this.peerMap.clear();
    this.events.peers?.();
    this.events.state?.('offline');
  }
  onRoomError(err: ServerError): void {
    switch (err.code) {
      case 'busy':
      case 'rate_limited': {
        // resend only j after retryAfterMs; the later batches the floor refused follow j's ACK (ADR 0202)
        const j = err.clientSeq;
        if (j === undefined || (this.blockedFrom && j > this.blockedFrom)) break;
        this.blockedFrom = j;
        if (this.retryTimer !== null) this.conn.clock.clearTimeout(this.retryTimer);
        this.retryTimer = this.conn.clock.setTimeout(() => {
          this.retryTimer = null;
          if (!this.live || this.blockedFrom !== j) return;
          const b = this.inflight.find((x) => x.clientSeq === j);
          if (b) this.link.sendOps(b.clientSeq, b.count, b.bytes);
          else this.unblock();
        }, err.retryAfterMs ?? 1000);
        break;
      }
      case 'read_only':
        this.failAll(Object.assign(new Error(err.message || 'read only'), { code: err.code }));
        break;
      case 'protocol_error':
      case 'too_large': {
        const i = err.clientSeq === undefined ? -1 : this.inflight.findIndex((b) => b.clientSeq === err.clientSeq);
        if (i >= 0) {
          const [b] = this.inflight.splice(i, 1);
          const rejected: Rejection[] = [];
          for (let k = 0; k < b.count; k++) rejected.push({ index: k, reason: Reject.BAD_VALUE as RejectReason });
          b.reject(Object.assign(new Error(err.message || err.code), { code: err.code, rejected }));
        }
        break;
      }
      case 'not_found':
      case 'forbidden':
      case 'room_full':
        this.events.error?.(err);
        this.close();
        return;
      default:
        break;
    }
    this.events.error?.(err);
  }
  onRole(): void {}
  onLinkClosed(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.failAll(Object.assign(new Error(reason), { code: reason }));
    this.events.state?.('closed');
  }
  resumeFrom(): { sinceSeq: Seq; pendingFromClientSeq?: ClientSeq } {
    return this.inflight.length ? { sinceSeq: this.seq, pendingFromClientSeq: this.inflight[0].clientSeq } : { sinceSeq: this.seq };
  }
}
