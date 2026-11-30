// HTTP op forwarding and clientId allocation through the realtime tier (ADR 0022: one op pipeline).
// The API connects to the owning realtime instance with the public protocol, authenticated by a realtime
// token minted for the calling user, and subscribes pages in writer mode (`mode: 'write'`: no tail, no
// broadcasts or presence, invisible to peers). The realtime gateway then runs exactly the stages it runs
// for a browser socket: role/scope, ScanBatch, StructIndex, sequence, journal, broadcast, ACK.
//
// Connections are pooled per (credential, file, clientId grant) and closed after `idleMs`:
//  - allocClientId opens a connection without a grant; the realtime assigns a clientId (welcome) and
//    the connection stays pooled under that grant, so the caller's next batch reuses it.
//  - batches without a grant go to a per-(credential, file) default connection whose clientId and
//    clientSeq counter belong to the API.
// Ordering rule (realtime.md): after busy/rate_limited on clientSeq k, the server refuses every later
// batch of that clientId until k is resent. Callers with their own grant resend k and later in order;
// the API's default connection is dropped instead (its clientId is abandoned), so nothing gets stuck.

import {
  ByteWriter, DOC_RULES_VERSION, MAX_MESSAGE_BYTES, MsgTag, PROTOCOL_VERSION, REALTIME_PATH, REALTIME_SUBPROTOCOL,
  REALTIME_TOKEN_PROTOCOL_PREFIX, decodeMsg, type ClientHello, type ClientSubscribe, type Rejection, type ServerControl,
} from '@linorahq/shared';
import type { Logger, TokenKeyring } from '@linorahq/server-common';
import { HttpError, fail } from '../http.ts';
import type { Principal } from '../auth/credentials.ts';
import { mintRealtimeToken, type FileGrant } from '../auth/realtime-token.ts';

export interface SubmitRequest {
  pageId: string;
  /** codec.ts op list (n:varuint op*n). */
  ops: Uint8Array;
  clientGrant?: string;
  /** Required with clientGrant (caller-owned id space); assigned by the API otherwise. */
  clientSeq?: number;
}

export interface SubmitResult {
  seq: number;
  rejected: Rejection[];
}

export interface RealtimeLink {
  allocClientId(p: Principal, g: FileGrant): Promise<{ clientId: number; clientGrant: string }>;
  submit(p: Principal, g: FileGrant, req: SubmitRequest): Promise<SubmitResult>;
  /** Open pooled connections (metrics). */
  readonly size: number;
  close(): Promise<void>;
}

export interface WsLinkOptions {
  url: string;
  ring: TokenKeyring;
  log: Logger;
  idleMs?: number;
  maxConnections?: number;
  connectTimeoutMs?: number;
  ackTimeoutMs?: number;
}

interface Pending<T> {
  resolve: (v: T) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const OPS_HEADER_MAX = 1 + 10 + 10;

function realtimeError(code: string, message: string, retryAfterMs?: number): HttpError {
  const retryS = (retryAfterMs ?? 1000) / 1000;
  switch (code) {
    case 'busy':
      return fail.unavailable(`realtime busy: ${message}`, retryS);
    case 'rate_limited':
      return fail.rateLimited(retryS);
    case 'read_only':
    case 'forbidden':
      return fail.forbidden(message || 'read only');
    case 'unauthorized':
      return fail.unauthorized(message);
    case 'too_large':
      return fail.tooLarge(message || 'batch too large');
    case 'protocol_error':
      return fail.badRequest(`malformed op batch: ${message}`);
    case 'not_found':
      return fail.notFound(message || 'page not found');
    default:
      return fail.unavailable(`realtime: ${code} ${message}`.trim(), retryS);
  }
}

class Conn {
  key: string;
  readonly ws: WebSocket;
  readonly ready: Promise<void>;
  clientId = 0;
  clientGrant = '';
  /** API-assigned clientSeq (default connections only). */
  nextClientSeq = 1;
  lastUsed = Date.now();
  inflight = 0;
  closed = false;
  private nextReq = 1;
  private readonly rooms = new Map<string, Promise<number>>();
  private readonly subs = new Map<number, { pageId: string; room: number; p: Pending<number> }>();
  private readonly acks = new Map<number, Pending<SubmitResult>>();
  private welcome: Pending<void> | null = null;
  private readonly link: WsRealtimeLink;
  private readonly ackTimeoutMs: number;

  constructor(link: WsRealtimeLink, key: string, url: string, token: string, hello: ClientHello, connectTimeoutMs: number, ackTimeoutMs: number) {
    this.link = link;
    this.key = key;
    this.ackTimeoutMs = ackTimeoutMs;
    this.ws = new WebSocket(url, [REALTIME_SUBPROTOCOL, REALTIME_TOKEN_PROTOCOL_PREFIX + token]);
    this.ws.binaryType = 'arraybuffer';
    this.ready = new Promise<void>((resolve, reject) => {
      this.welcome = { resolve, reject, timer: setTimeout(() => this.fail(fail.unavailable('realtime connect timeout')), connectTimeoutMs) };
    });
    this.ws.onopen = () => this.ws.send(JSON.stringify(hello));
    this.ws.onmessage = (ev) => this.onMessage(ev.data as string | ArrayBuffer);
    this.ws.onerror = () => this.fail(fail.unavailable('realtime connection failed'));
    this.ws.onclose = (ev) => this.fail(ev.code === 4003 || ev.code === 4001 ? fail.forbidden('access revoked') : fail.unavailable(`realtime connection closed (${ev.code})`));
  }

  private onMessage(data: string | ArrayBuffer): void {
    if (typeof data === 'string') {
      let m: ServerControl;
      try {
        m = JSON.parse(data) as ServerControl;
      } catch {
        return;
      }
      this.onControl(m);
      return;
    }
    const buf = new Uint8Array(data);
    if (buf[0] !== MsgTag.ACK) return; // writer sockets get no broadcasts/presence; ignore anything else
    try {
      const ack = decodeMsg(buf);
      if (ack.tag !== MsgTag.ACK) return;
      const p = this.acks.get(ack.clientSeq);
      if (!p) return;
      this.acks.delete(ack.clientSeq);
      clearTimeout(p.timer);
      p.resolve({ seq: ack.seq, rejected: ack.rejected });
    } catch {
      this.fail(fail.unavailable('realtime sent a malformed ACK'));
    }
  }

  private onControl(m: ServerControl): void {
    switch (m.type) {
      case 'welcome':
        this.clientId = m.clientId;
        this.clientGrant = m.clientGrant;
        if (this.welcome) {
          clearTimeout(this.welcome.timer);
          this.welcome.resolve();
          this.welcome = null;
        }
        return;
      case 'subscribed': {
        const s = this.subs.get(m.req);
        if (s) s.room = m.room;
        return;
      }
      case 'synced':
        for (const [req, s] of this.subs) {
          if (s.room === m.room) {
            this.subs.delete(req);
            clearTimeout(s.p.timer);
            s.p.resolve(m.room);
          }
        }
        return;
      case 'file_event':
        if (m.event === 'access_revoked' || m.event === 'file_deleted') this.fail(fail.forbidden('access revoked'));
        return;
      case 'error': {
        const err = realtimeError(m.code, m.message, m.retryAfterMs);
        if (m.fatal) {
          this.fail(err);
          return;
        }
        if (m.req !== undefined) {
          const s = this.subs.get(m.req);
          if (s) {
            this.subs.delete(m.req);
            this.rooms.delete(s.pageId);
            clearTimeout(s.p.timer);
            s.p.reject(err);
          }
        }
        if (m.clientSeq !== undefined) {
          const p = this.acks.get(m.clientSeq);
          if (p) {
            this.acks.delete(m.clientSeq);
            clearTimeout(p.timer);
            p.reject(err);
          }
          // The API's default connection must not stay blocked behind a refused clientSeq.
          if ((m.code === 'busy' || m.code === 'rate_limited') && this.isDefault()) this.fail(err);
        }
        return;
      }
      default:
        return;
    }
  }

  isDefault(): boolean {
    return this.key.endsWith('|');
  }

  room(pageId: string): Promise<number> {
    let r = this.rooms.get(pageId);
    if (!r) {
      const req = this.nextReq++;
      r = new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.subs.delete(req);
          this.rooms.delete(pageId);
          reject(fail.unavailable('realtime subscribe timeout'));
        }, this.ackTimeoutMs);
        this.subs.set(req, { pageId, room: -1, p: { resolve, reject, timer } });
      });
      this.rooms.set(pageId, r);
      const sub: ClientSubscribe = { type: 'subscribe', req, pageId, sinceSeq: 0, mode: 'write' };
      this.ws.send(JSON.stringify(sub));
    }
    return r;
  }

  submit(room: number, clientSeq: number, ops: Uint8Array): Promise<SubmitResult> {
    if (this.acks.has(clientSeq)) return Promise.reject(fail.conflict(`clientSeq ${clientSeq} is already in flight`));
    const w = new ByteWriter(ops.length + OPS_HEADER_MAX);
    w.u8(MsgTag.OPS);
    w.varuint(room);
    w.varuint(clientSeq);
    w.raw(ops);
    const frame = w.finish();
    if (frame.length > MAX_MESSAGE_BYTES) return Promise.reject(fail.tooLarge(`batch encodes to ${frame.length} bytes; split it below ${MAX_MESSAGE_BYTES}`));
    return new Promise<SubmitResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.acks.delete(clientSeq);
        reject(fail.unavailable('realtime ACK timeout (resend with the same clientSeq to dedupe)'));
      }, this.ackTimeoutMs);
      this.acks.set(clientSeq, { resolve, reject, timer });
      this.ws.send(frame);
    });
  }

  fail(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.link.forget(this);
    if (this.welcome) {
      clearTimeout(this.welcome.timer);
      this.welcome.reject(err);
      this.welcome = null;
    }
    for (const s of this.subs.values()) {
      clearTimeout(s.p.timer);
      s.p.reject(err);
    }
    this.subs.clear();
    this.rooms.clear();
    for (const p of this.acks.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.acks.clear();
    try {
      this.ws.close(1000);
    } catch {
      // already closing
    }
  }
}

export class WsRealtimeLink implements RealtimeLink {
  private readonly pool = new Map<string, Conn>();
  private readonly url: string;
  private readonly ring: TokenKeyring;
  private readonly log: Logger;
  private readonly idleMs: number;
  private readonly maxConnections: number;
  private readonly connectTimeoutMs: number;
  private readonly ackTimeoutMs: number;
  private readonly sweeper: ReturnType<typeof setInterval>;

  constructor(o: WsLinkOptions) {
    this.url = o.url;
    this.ring = o.ring;
    this.log = o.log;
    this.idleMs = o.idleMs ?? 10_000;
    this.maxConnections = o.maxConnections ?? 1000;
    this.connectTimeoutMs = o.connectTimeoutMs ?? 5_000;
    this.ackTimeoutMs = o.ackTimeoutMs ?? 10_000;
    this.sweeper = setInterval(() => this.sweep(Date.now()), Math.min(1000, this.idleMs));
    this.sweeper.unref();
  }

  get size(): number {
    return this.pool.size;
  }

  forget(c: Conn): void {
    if (this.pool.get(c.key) === c) this.pool.delete(c.key);
  }

  private sweep(now: number): void {
    for (const c of this.pool.values()) if (c.inflight === 0 && now - c.lastUsed > this.idleMs) c.fail(new Error('idle'));
  }

  private open(key: string, p: Principal, g: FileGrant, clientGrant: string | undefined): Conn {
    if (this.pool.size >= this.maxConnections) {
      let lru: Conn | null = null;
      for (const c of this.pool.values()) if (c.inflight === 0 && (!lru || c.lastUsed < lru.lastUsed)) lru = c;
      if (!lru) throw fail.unavailable('too many concurrent op forwards');
      lru.fail(new Error('evicted'));
    }
    const { token } = mintRealtimeToken(this.ring, p, g, Math.floor(Date.now() / 1000));
    const hello: ClientHello = {
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      rulesVersion: DOC_RULES_VERSION,
      client: { name: 'linora-api', kind: p.kind === 'pat' ? 'agent' : 'human', version: '1' },
    };
    if (clientGrant) hello.clientGrant = clientGrant;
    const url = `${this.url}${REALTIME_PATH}?file=${encodeURIComponent(g.fileId)}`;
    const c = new Conn(this, key, url, token, hello, this.connectTimeoutMs, this.ackTimeoutMs);
    c.ready.catch((err: Error) => this.log.debug('realtime link connection failed', { err: err.message }));
    return c;
  }

  async allocClientId(p: Principal, g: FileGrant): Promise<{ clientId: number; clientGrant: string }> {
    const c = this.open(`${p.sid}|${g.fileId}|new`, p, g, undefined);
    c.inflight++;
    try {
      await c.ready;
    } finally {
      c.inflight--;
      c.lastUsed = Date.now();
    }
    // Keep it for the caller's next batch, which will carry this grant.
    c.key = `${p.sid}|${g.fileId}|${c.clientGrant}`;
    this.pool.get(c.key)?.fail(new Error('replaced'));
    this.pool.set(c.key, c);
    return { clientId: c.clientId, clientGrant: c.clientGrant };
  }

  async submit(p: Principal, g: FileGrant, req: SubmitRequest): Promise<SubmitResult> {
    const key = `${p.sid}|${g.fileId}|${req.clientGrant ?? ''}`;
    let c = this.pool.get(key);
    if (!c || c.closed) {
      c = this.open(key, p, g, req.clientGrant);
      this.pool.set(key, c);
    }
    c.inflight++;
    try {
      await c.ready;
      const room = await c.room(req.pageId);
      const clientSeq = req.clientSeq ?? c.nextClientSeq++;
      return await c.submit(room, clientSeq, req.ops);
    } finally {
      c.inflight--;
      c.lastUsed = Date.now();
    }
  }

  async close(): Promise<void> {
    clearInterval(this.sweeper);
    for (const c of [...this.pool.values()]) c.fail(fail.unavailable('shutting down'));
    this.pool.clear();
  }
}
