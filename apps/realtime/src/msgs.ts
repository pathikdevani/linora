// Internal ring messages between gateway and owner threads (fixed 16-byte ring header carries type, a, b;
// see ring.ts). Field `a` is a gateway connection id, `b` a room number, unless noted. Payload layouts are
// little-endian and written in place into the ring (no intermediate objects on the op path).

/** gateway -> owner */
export const G2O = {
  /** a=conn. payload: fileId + userId (36 ASCII each). Reply O2G.CLIENT_ID. */
  ALLOC_CLIENT: 1,
  /** a=conn. payload: see encodeSubscribe. Reply SUBSCRIBED + tail + SYNCED, or SEND_TEXT error. */
  SUBSCRIBE: 2,
  /** a=conn, b=room. The socket left the room (unsubscribe or close). */
  UNSUBSCRIBE: 3,
  /** a=conn, b=room. payload: see writeOpsPayload. */
  OPS: 4,
  /** a=conn, b=room. payload: merged presence delta (codec.ts presence layout, incl. the server-only follow field). */
  PRESENCE: 5,
} as const;

/** owner -> gateway */
export const O2G = {
  /** a=conn. payload: binary frame for that socket. */
  SEND_BIN: 64,
  /** a=conn. payload: UTF-8 JSON control message for that socket. */
  SEND_TEXT: 65,
  /** a=conn, b=room. payload: u8 mode (0 live, 1 write) + JSON `subscribed`. Gateway records the room. */
  SUBSCRIBED: 66,
  /** a=conn, b=room. payload: JSON `synced`. Gateway subscribes a live socket to the room topics. */
  SYNCED: 67,
  /** a=author conn + 1 (0 = none), b=room. payload: binary frame for the room's ops topic (author skipped). */
  PUBLISH_BIN: 68,
  /** a=conn to skip + 1 (0 = none), b=room. payload: JSON for the room's ops topic (peer_joined/left). */
  PUBLISH_TEXT: 69,
  /**
   * b=room. payload: the room's presence tick in the internal layout of presence.ts (writeRoomRecord): changed
   * entries with their interest data, plus refresh entries for this gateway's members. The gateway builds one
   * PRESENCE_BATCH per recipient (ADR 0203). Dropped, never queued, when the ring is full.
   */
  PRESENCE_ROOM: 70,
  /** a=conn. payload: i32 clientId (-1 = allocation failed, -2 = allocation rate exceeded for this user). */
  CLIENT_ID: 71,
  /** b=room. The owner dropped the room (page deleted): sockets leave it. */
  ROOM_GONE: 72,
  /** a=conn, b=room. The owner removed this subscription (snapshot_stale, failed catch-up): forget the room. */
  KICK: 73,
  /**
   * a=conn, b=room. payload: clientSeq f64 | hintMs u32 | message length u16 | UTF-8 message. The owner refused the
   * batch with busy: the gateway sets the connection's retry floor (later batches are refused there, without a
   * ring hop) and sends the error with its server-driven retryAfterMs (ADR 0204).
   */
  BUSY: 74,
} as const;

export const SUB_WRITE = 1; // subscribe mode 'write'
export const SUB_HIDDEN = 2; // invisible to peers (service subscriber or writer)
export const SUB_CAN_EDIT = 4; // role >= editor and files:write (owner re-checks before sequencing)
export const SUB_AGENT = 8; // peer kind 'agent'

// ---------------------------------------------------------------- tiny LE helpers (work on SAB views)

const f64 = new Float64Array(1);
const f64b = new Uint8Array(f64.buffer);

export function putU32(u8: Uint8Array, off: number, v: number): void {
  u8[off] = v;
  u8[off + 1] = v >>> 8;
  u8[off + 2] = v >>> 16;
  u8[off + 3] = v >>> 24;
}

export function getU32(u8: Uint8Array, off: number): number {
  return (u8[off] | (u8[off + 1] << 8) | (u8[off + 2] << 16) | (u8[off + 3] << 24)) >>> 0;
}

export function putF64(u8: Uint8Array, off: number, v: number): void {
  f64[0] = v;
  for (let i = 0; i < 8; i++) u8[off + i] = f64b[i];
}

export function getF64(u8: Uint8Array, off: number): number {
  for (let i = 0; i < 8; i++) f64b[i] = u8[off + i];
  return f64[0];
}

/** ASCII only (uuids, already validated). */
export function putAscii(u8: Uint8Array, off: number, s: string): number {
  for (let i = 0; i < s.length; i++) u8[off + i] = s.charCodeAt(i);
  return off + s.length;
}

export function getAscii(u8: Uint8Array, off: number, len: number): string {
  let s = '';
  for (let i = 0; i < len; i++) s += String.fromCharCode(u8[off + i]);
  return s;
}

const utf8 = new TextEncoder();
const utf8d = new TextDecoder();

export function utf8Bytes(s: string): Uint8Array {
  return utf8.encode(s);
}

/** Decodes UTF-8 from a (possibly shared) view by copying first (TextDecoder rejects shared memory). */
export function getUtf8(u8: Uint8Array, off: number, len: number): string {
  return utf8d.decode(u8.slice(off, off + len));
}

// ---------------------------------------------------------------- SUBSCRIBE

export interface SubscribeReq {
  req: number;
  sinceSeq: number;
  /** -1 = absent. */
  pendingFrom: number;
  clientId: number;
  flags: number;
  fileId: string;
  pageId: string;
  userId: string;
  name: string;
  color: string;
}

const UUID_LEN = 36;

export function subscribeLength(nameBytes: Uint8Array): number {
  return 4 + 8 + 8 + 4 + 1 + UUID_LEN * 3 + 7 + 2 + nameBytes.length;
}

export function writeSubscribe(u8: Uint8Array, off: number, s: Omit<SubscribeReq, 'name'>, nameBytes: Uint8Array): void {
  putU32(u8, off, s.req);
  putF64(u8, off + 4, s.sinceSeq);
  putF64(u8, off + 12, s.pendingFrom);
  putU32(u8, off + 20, s.clientId);
  u8[off + 24] = s.flags;
  let p = off + 25;
  p = putAscii(u8, p, s.fileId);
  p = putAscii(u8, p, s.pageId);
  p = putAscii(u8, p, s.userId);
  p = putAscii(u8, p, s.color.padEnd(7, ' ').slice(0, 7));
  u8[p] = nameBytes.length & 0xff;
  u8[p + 1] = nameBytes.length >>> 8;
  u8.set(nameBytes, p + 2);
}

export function readSubscribe(u8: Uint8Array, off: number): SubscribeReq {
  let p = off + 25;
  const fileId = getAscii(u8, p, UUID_LEN);
  p += UUID_LEN;
  const pageId = getAscii(u8, p, UUID_LEN);
  p += UUID_LEN;
  const userId = getAscii(u8, p, UUID_LEN);
  p += UUID_LEN;
  const color = getAscii(u8, p, 7);
  p += 7;
  const nameLen = u8[p] | (u8[p + 1] << 8);
  return {
    req: getU32(u8, off),
    sinceSeq: getF64(u8, off + 4),
    pendingFrom: getF64(u8, off + 12),
    clientId: getU32(u8, off + 20),
    flags: u8[off + 24],
    fileId,
    pageId,
    userId,
    color,
    name: getUtf8(u8, p + 2, nameLen),
  };
}

// ---------------------------------------------------------------- drain control (main <-> gateways, SAB)
//
// Int32Array over a SharedArrayBuffer: [phase, ack of gateway 0, ack of gateway 1, ...]. The main thread stores the
// phase and notifies; each gateway acts on it from its own event loop and stores the phase in its ack slot. Upgrades
// read the phase directly, so a gateway refuses new sockets the moment a drain starts, even while its event loop is
// busy, and the main thread never needs to terminate a gateway thread mid-handler (ADR 0205: a terminate inside a
// uWS upgrade handler aborted the whole process).
export const CTL_RUN = 0;
export const CTL_STOP_ACCEPTING = 1;
export const CTL_CLOSE_ALL = 2;
export const CTL_SHUTDOWN = 3;

export function controlBuffer(gateways: number): SharedArrayBuffer {
  return new SharedArrayBuffer(4 * (1 + gateways));
}
