// Live follow of cached pages over the realtime tier (ADR 0021): one WebSocket per file (up to 16 rooms
// each, the realtime per-socket limit), authenticated with a service token {svc:'docworker', fid} that
// realtime treats as a hidden read-only subscriber (no presence, no peer events, ops refused). Each cached
// page subscribes with sinceSeq = doc.seq, so the tail streams first, then `synced`, then live BROADCASTs.
// On close (realtime restart, deploy, slow_consumer) pages drop to non-live (queries catch up from the
// journal) and the link reconnects with full-jitter backoff and resubscribes from each doc's seq.

import { signToken, type Logger, type TokenKeyring } from '@linorahq/server-common';
import {
  DOC_RULES_VERSION,
  ErrorCode,
  MsgTag,
  PROTOCOL_VERSION,
  REALTIME_PATH,
  REALTIME_SUBPROTOCOL,
  REALTIME_TOKEN_PROTOCOL_PREFIX,
  REALTIME_TOKEN_TTL_S,
  RECONNECT_BASE_MS,
  RECONNECT_MAX_MS,
  decodeMsg,
  encodeMsg,
  type ServerControl,
} from '@linorahq/shared';
import type { Store } from '../store.ts';
import type { CachedPage } from './page.ts';

export const ROOMS_PER_SOCKET = 16;
const PING_MS = 25_000;
const VERSION_RETRY_MS = 60_000;

export interface FollowerEvents {
  /** The page cannot be followed any more (deleted, journal no longer covers its seq): evict it. */
  drop(page: CachedPage, why: string): void;
  /** Every page of the file must go (file deleted, access revoked). */
  dropFile(fileId: string, why: string): void;
}

export interface FollowerStats {
  links: number;
  livePages: number;
  reconnects: number;
  batches: number;
  gaps: number;
}

interface Sub {
  page: CachedPage;
  req: number;
  room: number;
}

class Link {
  readonly fileId: string;
  private readonly f: RealtimeFollower;
  private ws: WebSocket | null = null;
  private ready = false;
  private closed = false;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private ping: ReturnType<typeof setInterval> | null = null;
  private nextReq = 1;
  readonly subs = new Map<string, Sub>();
  private readonly byRoom = new Map<number, Sub>();
  private readonly byReq = new Map<number, Sub>();

  constructor(f: RealtimeFollower, fileId: string) {
    this.f = f;
    this.fileId = fileId;
  }

  get full(): boolean {
    return this.subs.size >= ROOMS_PER_SOCKET;
  }

  add(page: CachedPage): void {
    if (this.subs.has(page.pageId)) return;
    const sub: Sub = { page, req: 0, room: -1 };
    this.subs.set(page.pageId, sub);
    if (this.ready) this.subscribe(sub);
    else if (!this.ws && !this.timer) this.connect();
  }

  remove(page: CachedPage): void {
    const sub = this.subs.get(page.pageId);
    if (!sub) return;
    this.subs.delete(page.pageId);
    this.byReq.delete(sub.req);
    if (sub.room >= 0) {
      this.byRoom.delete(sub.room);
      if (this.ready) this.sendJson({ type: 'unsubscribe', room: sub.room });
    }
    page.live = false;
    if (this.subs.size === 0) this.close();
  }

  private connect(): void {
    if (this.closed) return;
    this.timer = null;
    const now = Math.floor(Date.now() / 1000);
    const token = signToken(this.f.ring, { typ: 'svc', v: 1, svc: 'docworker', fid: this.fileId, iat: now, exp: now + REALTIME_TOKEN_TTL_S });
    let ws: WebSocket;
    try {
      ws = new WebSocket(`${this.f.baseUrl}${REALTIME_PATH}?file=${this.fileId}`, [REALTIME_SUBPROTOCOL, `${REALTIME_TOKEN_PROTOCOL_PREFIX}${token}`]);
    } catch (err) {
      this.f.log.warn('realtime connect failed', { fileId: this.fileId, err });
      this.retry(RECONNECT_BASE_MS);
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      this.sendJson({ type: 'hello', protocol: PROTOCOL_VERSION, rulesVersion: DOC_RULES_VERSION, client: { name: 'docworker', kind: 'agent', version: '1' } });
      this.ping = setInterval(() => this.sendBin(encodeMsg({ tag: MsgTag.PING, t: Date.now() })), PING_MS);
    };
    ws.onmessage = (ev) => {
      try {
        if (typeof ev.data === 'string') this.onControl(JSON.parse(ev.data) as ServerControl);
        else this.onBinary(new Uint8Array(ev.data as ArrayBuffer));
      } catch (err) {
        this.f.log.warn('realtime message failed', { fileId: this.fileId, err });
      }
    };
    ws.onclose = (ev) => this.onClose(ev.code, ev.reason);
    ws.onerror = () => {
      // onclose follows
    };
  }

  private onControl(m: ServerControl): void {
    switch (m.type) {
      case 'welcome':
        this.ready = true;
        this.attempt = 0;
        for (const sub of this.subs.values()) this.subscribe(sub);
        return;
      case 'subscribed': {
        const sub = this.byReq.get(m.req);
        if (!sub || this.subs.get(sub.page.pageId) !== sub) {
          this.sendJson({ type: 'unsubscribe', room: m.room });
          return;
        }
        sub.room = m.room;
        this.byRoom.set(m.room, sub);
        return;
      }
      case 'synced': {
        const sub = this.byRoom.get(m.room);
        if (sub) {
          sub.page.live = true;
          if (sub.page.seq < m.seq) void sub.page.catchUp(this.f.store, m.seq);
        }
        return;
      }
      case 'file_event':
        if (m.event === 'file_deleted' || m.event === 'access_revoked') this.f.events.dropFile(this.fileId, m.event);
        return;
      case 'error':
        this.onError(m);
        return;
      default:
        return;
    }
  }

  private onError(m: Extract<ServerControl, { type: 'error' }>): void {
    const sub = m.req !== undefined ? this.byReq.get(m.req) : m.room !== undefined ? this.byRoom.get(m.room) : undefined;
    if (m.code === ErrorCode.VERSION_MISMATCH) {
      this.f.log.error('realtime rules/protocol version differs from this doc worker; following paused', { fileId: this.fileId, message: m.message });
      this.ws?.close();
      return;
    }
    if (sub && (m.code === ErrorCode.NOT_FOUND || m.code === ErrorCode.SNAPSHOT_STALE || m.code === ErrorCode.SEQ_AHEAD)) {
      this.remove(sub.page);
      this.f.events.drop(sub.page, m.code);
      return;
    }
    if (sub && m.code === ErrorCode.ROOM_FULL) {
      // stays cached, served with journal catch-ups
      this.remove(sub.page);
      return;
    }
    if (m.fatal) this.f.log.warn('realtime closed the follower', { fileId: this.fileId, code: m.code, message: m.message });
  }

  private onBinary(buf: Uint8Array): void {
    if (buf[0] !== MsgTag.BROADCAST) return; // PONG and anything else
    const msg = decodeMsg(buf);
    if (msg.tag !== MsgTag.BROADCAST) return;
    const sub = this.byRoom.get(msg.room);
    if (!sub) return;
    const r = sub.page.liveBatch(msg.seq, msg.client, msg.ops, this.f.store);
    this.f.stats.batches++;
    if (r === 'gap') this.f.stats.gaps++;
  }

  private subscribe(sub: Sub): void {
    sub.req = this.nextReq++;
    sub.room = -1;
    this.byReq.set(sub.req, sub);
    this.sendJson({ type: 'subscribe', req: sub.req, pageId: sub.page.pageId, sinceSeq: sub.page.seq });
  }

  private onClose(code: number, reason: string): void {
    this.ws = null;
    this.ready = false;
    if (this.ping) clearInterval(this.ping);
    this.ping = null;
    this.byRoom.clear();
    this.byReq.clear();
    for (const sub of this.subs.values()) {
      sub.page.live = false;
      sub.room = -1;
    }
    if (this.closed || this.subs.size === 0) return;
    this.f.stats.reconnects++;
    this.f.log.info('realtime follower disconnected', { fileId: this.fileId, code, reason });
    this.retry(code === 4009 ? VERSION_RETRY_MS : 0);
  }

  private retry(minMs: number): void {
    if (this.closed || this.timer) return;
    const cap = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.attempt);
    this.attempt = Math.min(this.attempt + 1, 10);
    this.timer = setTimeout(() => this.connect(), Math.max(minMs, Math.random() * cap));
  }

  private sendJson(m: unknown): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  private sendBin(b: Uint8Array): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(b);
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.ping) clearInterval(this.ping);
    this.ping = null;
    for (const sub of this.subs.values()) sub.page.live = false;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = null;
      ws.onmessage = null;
      try {
        ws.close(1000);
      } catch {
        // already closing
      }
    }
    this.f.linkClosed(this);
  }
}

export class RealtimeFollower {
  readonly baseUrl: string;
  readonly ring: TokenKeyring;
  readonly store: Store;
  readonly log: Logger;
  readonly events: FollowerEvents;
  readonly stats: FollowerStats = { links: 0, livePages: 0, reconnects: 0, batches: 0, gaps: 0 };
  private readonly links = new Map<string, Link[]>();

  constructor(baseUrl: string, ring: TokenKeyring, store: Store, log: Logger, events: FollowerEvents) {
    this.baseUrl = baseUrl;
    this.ring = ring;
    this.store = store;
    this.log = log;
    this.events = events;
  }

  follow(page: CachedPage): void {
    let list = this.links.get(page.fileId);
    if (!list) this.links.set(page.fileId, (list = []));
    for (const l of list) if (l.subs.has(page.pageId)) return;
    let link = list.find((l) => !l.full);
    if (!link) {
      link = new Link(this, page.fileId);
      list.push(link);
      this.stats.links++;
    }
    link.add(page);
  }

  unfollow(page: CachedPage): void {
    const list = this.links.get(page.fileId);
    if (!list) return;
    for (const l of list) if (l.subs.has(page.pageId)) l.remove(page);
  }

  linkClosed(link: Link): void {
    const list = this.links.get(link.fileId);
    if (!list) return;
    const i = list.indexOf(link);
    if (i >= 0) {
      list.splice(i, 1);
      this.stats.links--;
    }
    if (!list.length) this.links.delete(link.fileId);
  }

  close(): void {
    for (const list of [...this.links.values()]) for (const l of [...list]) l.close();
  }
}
