// A minimal realtime peer for API tests: RFC 6455 framing over node:http upgrade (no dependency), the
// public handshake (subprotocol "linora.v1, linora-rt.<token>", HMAC verify, file binding), hello -> welcome with a
// signed clientId grant, writer-mode subscribe -> subscribed + synced, OPS -> ACK (or error frames).
// Verdicts come from a pluggable function; real validation lives in apps/realtime (WP-B).
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { AddressInfo } from 'node:net';
import {
  CLIENT_GRANT_TTL_S, MsgTag, REALTIME_TOKEN_PROTOCOL_PREFIX, decodeMsg, encodeMsg, type ClientControl, type Op, type RealtimeTokenClaims, type Rejection,
} from '@linorahq/shared';
import { signToken, verifyToken, type TokenKeyring } from '@linorahq/server-common';

export interface Received {
  claims: RealtimeTokenClaims;
  clientId: number;
  pageId: string;
  clientSeq: number;
  ops: Op[];
}

export type Verdict = { rejected: Rejection[] } | { error: string; retryAfterMs?: number };

export class FakeRealtime {
  server: Server;
  url = '';
  received: Received[] = [];
  hellos: ClientControl[] = [];
  connections = 0;
  upgradesRefused = 0;
  verdict: (b: Received) => Verdict = () => ({ rejected: [] });
  private nextClient = 1;
  private seq = new Map<string, number>();
  private readonly acked = new Map<string, { seq: number; rejected: Rejection[] }>();
  private readonly ring: TokenKeyring;
  private readonly sockets = new Set<Duplex>();

  constructor(ring: TokenKeyring) {
    this.ring = ring;
    this.server = createServer((_, res) => res.writeHead(426).end());
    this.server.on('upgrade', (req, socket) => this.upgrade(req.url ?? '', req.headers, socket));
  }

  async start(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.url;
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  /** Drops every connection (simulates a realtime restart / revocation close). */
  dropAll(code = 1001): void {
    for (const s of this.sockets) {
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(code);
      s.write(frame(8, payload));
      s.destroy();
    }
  }

  private upgrade(url: string, headers: Record<string, string | string[] | undefined>, socket: Duplex): void {
    const protos = String(headers['sec-websocket-protocol'] ?? '').split(',').map((p) => p.trim());
    const tok = protos.find((p) => p.startsWith(REALTIME_TOKEN_PROTOCOL_PREFIX))?.slice(REALTIME_TOKEN_PROTOCOL_PREFIX.length) ?? '';
    const v = verifyToken(this.ring, tok, 'rt');
    const file = new URL(url, 'http://x').searchParams.get('file');
    if (!protos.includes('linora.v1') || !v.ok || v.claims.fid !== file) {
      this.upgradesRefused++;
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    const accept = createHash('sha1').update(String(headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: linora.v1\r\n\r\n`);
    this.connections++;
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    const claims = v.claims;
    let clientId = 0;
    const rooms = new Map<number, string>();
    let buf = Buffer.alloc(0);
    const send = (opcode: number, data: Buffer) => socket.write(frame(opcode, data));
    const sendJson = (o: unknown) => send(1, Buffer.from(JSON.stringify(o)));
    socket.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const f = parseFrame(buf);
        if (!f) break;
        buf = buf.subarray(f.used);
        if (f.opcode === 8) {
          socket.end(frame(8, Buffer.alloc(0)));
          return;
        }
        if (f.opcode === 1) {
          const m = JSON.parse(f.payload.toString()) as ClientControl;
          if (m.type === 'hello') {
            this.hellos.push(m);
            if (m.clientGrant) {
              const g = verifyToken(this.ring, m.clientGrant, 'cg');
              clientId = g.ok && g.claims.fid === claims.fid && g.claims.uid === claims.uid ? g.claims.cid : this.nextClient++;
            } else clientId = this.nextClient++;
            const grant = signToken(this.ring, { typ: 'cg', v: 1, fid: claims.fid, uid: claims.uid, cid: clientId, exp: Math.floor(Date.now() / 1000) + CLIENT_GRANT_TTL_S });
            sendJson({ type: 'welcome', protocol: m.protocol, rulesVersion: m.rulesVersion, fileId: claims.fid, clientId, clientGrant: grant, user: { id: claims.uid, name: claims.name }, role: claims.role, color: '#000000', serverTime: Date.now() });
          } else if (m.type === 'subscribe') {
            const room = rooms.size + 1;
            rooms.set(room, m.pageId);
            sendJson({ type: 'subscribed', req: m.req, pageId: m.pageId, room, peers: [], others: 0 });
            sendJson({ type: 'synced', room, seq: this.seq.get(m.pageId) ?? 0 });
          }
        } else if (f.opcode === 2) {
          const msg = decodeMsg(new Uint8Array(f.payload));
          if (msg.tag !== MsgTag.OPS) continue;
          const pageId = rooms.get(msg.room);
          if (!pageId) {
            sendJson({ type: 'error', code: 'not_found', message: 'room', room: msg.room, clientSeq: msg.clientSeq, fatal: false });
            continue;
          }
          const dedupeKey = `${clientId}:${msg.clientSeq}`;
          const prior = this.acked.get(dedupeKey);
          if (prior) {
            send(2, Buffer.from(encodeMsg({ tag: MsgTag.ACK, room: msg.room, clientSeq: msg.clientSeq, seq: prior.seq, rejected: prior.rejected })));
            continue;
          }
          const rec: Received = { claims, clientId, pageId, clientSeq: msg.clientSeq, ops: msg.ops };
          if (claims.role === 'viewer' || (claims.scp && !claims.scp.includes('files:write'))) {
            sendJson({ type: 'error', code: 'read_only', message: 'viewer', room: msg.room, clientSeq: msg.clientSeq, fatal: false });
            continue;
          }
          const v2 = this.verdict(rec);
          if ('error' in v2) {
            sendJson({ type: 'error', code: v2.error, message: v2.error, room: msg.room, clientSeq: msg.clientSeq, retryAfterMs: v2.retryAfterMs, fatal: false });
            continue;
          }
          this.received.push(rec);
          const accepted = rec.ops.length - v2.rejected.length;
          const seq = accepted > 0 ? (this.seq.get(pageId) ?? 0) + 1 : 0;
          if (seq) this.seq.set(pageId, seq);
          this.acked.set(dedupeKey, { seq, rejected: v2.rejected });
          send(2, Buffer.from(encodeMsg({ tag: MsgTag.ACK, room: msg.room, clientSeq: msg.clientSeq, seq, rejected: v2.rejected })));
        }
      }
    });
  }
}

function frame(opcode: number, payload: Buffer): Buffer {
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x80 | opcode, n]) : n < 65536 ? Buffer.from([0x80 | opcode, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; })()]);
  return Buffer.concat([head, payload]);
}

function parseFrame(b: Buffer): { opcode: number; payload: Buffer; used: number } | null {
  if (b.length < 2) return null;
  const opcode = b[0] & 0x0f;
  const masked = (b[1] & 0x80) !== 0;
  let len = b[1] & 0x7f;
  let off = 2;
  if (len === 126) {
    if (b.length < 4) return null;
    len = b.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    if (b.length < 10) return null;
    len = Number(b.readBigUInt64BE(2));
    off = 10;
  }
  const maskOff = off;
  if (masked) off += 4;
  if (b.length < off + len) return null;
  const payload = Buffer.from(b.subarray(off, off + len));
  if (masked) for (let i = 0; i < len; i++) payload[i] ^= b[maskOff + (i & 3)];
  return { opcode, payload, used: off + len };
}
