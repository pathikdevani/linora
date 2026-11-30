// Client side of the wire for the generator.
// - Outgoing payloads are built with the reference codec (shared/src/codec.ts: ByteWriter, writeOps,
//   writePresence) into a reused writer, then wrapped in one masked WebSocket frame (zero mask key: valid per
//   RFC 6455 and free to apply).
// - Incoming frames are read in place with tiny parsers that pull only what the generator measures (seq,
//   clientSeq, rejections, timestamps). loadtest.test.mjs checks them against decodeMsg.
// - Timestamps: a millisecond clock relative to the run epoch.
//   Ops: split into two f32-exact integers, x = whole ms mod 1e6 (fits MAX_COORD, wraps every 16.7 min),
//   y = microseconds (0..999), carried as the X/Y of a SET on the editor's anchor node (op 0 of every steady batch).
//   Presence: the server relays a cursor only to viewers whose viewport contains it (ADR 0203), so a cursor must
//   stay inside its sender's region. x = rx * 20000 + (ms mod 10000), y = floor(ms / 10000) mod 10000 (whole ms,
//   f32-exact, wraps every 27.7 h); viewports are region-aligned 10000 x 10000 rects (profile.ts REGION_*).

import { Buffer } from 'node:buffer';
import { ByteWriter, MsgTag, OpKind, Prop, ValueType, writeOps, writePresence, type Op, type PresenceUpdate } from '@linorahq/shared';
import { REGION_SIZE, REGION_STRIDE } from './profile.ts';

const TS_WRAP = 1_000_000;

export function tsSplit(relMs: number): [number, number] {
  const ms = Math.floor(relMs);
  return [ms % TS_WRAP, Math.min(999, Math.floor((relMs - ms) * 1000))];
}

/** Latency (ms) of a timestamp (x, y) read at `nowRel`; assumes the true latency is below 16.7 min. */
export function tsLatencyMs(x: number, y: number, nowRel: number): number {
  const nowMs = Math.floor(nowRel);
  const back = (((nowMs % TS_WRAP) - x) % TS_WRAP + TS_WRAP) % TS_WRAP;
  return nowRel - (nowMs - back + y / 1000);
}

const CUR_LOW = REGION_SIZE; // 10,000 ms per x step
const CUR_WRAP = REGION_SIZE * REGION_SIZE; // 1e8 ms = 27.7 h

/** Cursor carrying the send time (whole ms on the run clock) inside region `rx` (y row 0). */
export function cursorTs(relMs: number, rx: number): { x: number; y: number } {
  const ms = Math.floor(relMs) % CUR_WRAP;
  return { x: rx * REGION_STRIDE + (ms % CUR_LOW), y: Math.floor(ms / CUR_LOW) };
}

/**
 * Latency (ms) of a cursorTs() cursor read at `nowRel`, whatever its region; assumes the true latency is below
 * 27.7 h. The send time has whole-ms resolution, so this reads up to 1 ms high.
 */
export function cursorLatencyMs(x: number, y: number, nowRel: number): number {
  const lo = ((x % REGION_STRIDE) + REGION_STRIDE) % REGION_STRIDE;
  const enc = (((y % REGION_STRIDE) + REGION_STRIDE) % REGION_STRIDE) * CUR_LOW + lo;
  const nowMs = Math.floor(nowRel);
  const back = (((nowMs % CUR_WRAP) - enc) % CUR_WRAP + CUR_WRAP) % CUR_WRAP;
  return nowRel - (nowMs - back);
}

/** Region-aligned viewport of region `rx`, shifted by (dx, dy) page units (pan jitter, |d| <= 500 keeps it in the region). */
export function regionViewport(rx: number, dx = 0, dy = 0): { x: number; y: number; w: number; h: number } {
  return { x: rx * REGION_STRIDE + dx, y: dy, w: REGION_SIZE, h: REGION_SIZE };
}

// ---------------------------------------------------------------- outgoing

const ZERO_MASK = 0;

/** Masked client frame (FIN set) around payload bytes. */
export function maskedFrame(opcode: number, payload: Uint8Array, len = payload.length): Buffer {
  const h = len < 126 ? 2 : len < 65536 ? 4 : 10;
  const out = Buffer.allocUnsafe(h + 4 + len);
  out[0] = 0x80 | opcode;
  if (h === 2) out[1] = 0x80 | len;
  else if (h === 4) {
    out[1] = 0x80 | 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = 0x80 | 127;
    out.writeUInt32BE(Math.floor(len / 2 ** 32), 2);
    out.writeUInt32BE(len >>> 0, 6);
  }
  out.writeUInt32BE(ZERO_MASK, h);
  out.set(payload.subarray(0, len), h + 4);
  return out;
}

export function textFrame(m: unknown): Buffer {
  return maskedFrame(1, Buffer.from(JSON.stringify(m), 'utf8'));
}

/** Encoded op list (`n op*n`, codec.ts) for storage and re-framing on resend/reconnect. */
export function encodeOpList(w: ByteWriter, ops: readonly Op[]): Uint8Array {
  w.len = 0;
  writeOps(w, ops);
  return w.buf.slice(0, w.len);
}

/** OPS = tag room clientSeq opList, as one masked binary frame. */
export function opsFrame(w: ByteWriter, room: number, clientSeq: number, opList: Uint8Array): Buffer {
  w.len = 0;
  w.u8(MsgTag.OPS);
  w.varuint(room);
  w.varuint(clientSeq);
  w.raw(opList);
  return maskedFrame(2, w.buf, w.len);
}

export function presenceFrame(w: ByteWriter, room: number, p: PresenceUpdate): Buffer {
  w.len = 0;
  w.u8(MsgTag.PRESENCE);
  w.varuint(room);
  writePresence(w, p);
  return maskedFrame(2, w.buf, w.len);
}

export function pingFrame(w: ByteWriter, t: number): Buffer {
  w.len = 0;
  w.u8(MsgTag.PING);
  w.f64(t);
  return maskedFrame(2, w.buf, w.len);
}

/** Masked pong echoing a server ping's payload. */
export function pongFrame(b: Uint8Array, s: number, e: number): Buffer {
  return maskedFrame(10, b.subarray(s, e));
}

// ---------------------------------------------------------------- incoming (server frames are unmasked)

/** Position after the last read*() call (module state: parsing allocates nothing). */
export let P = 0;

export function readVaruint(b: Uint8Array, p: number): number {
  let r = 0;
  let m = 1;
  for (let i = 0; i < 8; i++) {
    const x = b[p++];
    r += (x & 0x7f) * m;
    if (!(x & 0x80)) {
      P = p;
      return r;
    }
    m *= 128;
  }
  P = p;
  return NaN;
}

function f32(b: Buffer, p: number): number {
  return b.readFloatLE(p);
}

/** Fields of the last parsed BROADCAST / ACK / PRESENCE_BATCH. */
export const parsed = {
  room: 0,
  seq: 0,
  client: 0,
  clientSeq: 0,
  /** Timestamp of op 0 when it is a SET whose first two props are X and Y (F32); NaN otherwise. */
  tsX: NaN,
  tsY: NaN,
  nRej: 0,
  others: 0,
  nEntries: 0,
};
/** ACK rejections: index, reason pairs (first 256). */
export const rejIndex = new Uint32Array(256);
export const rejReason = new Uint8Array(256);
/** PRESENCE_BATCH entries: client, cursor flag and cursor x/y. */
export let entClient = new Float64Array(128);
export let entHasCursor = new Uint8Array(128);
export let entX = new Float64Array(128);
export let entY = new Float64Array(128);

/** BROADCAST = tag room seq client n op*n; reads the header and op 0's timestamp. */
export function parseBroadcast(b: Buffer, s: number, e: number): boolean {
  parsed.tsX = NaN;
  parsed.tsY = NaN;
  parsed.room = readVaruint(b, s + 1);
  parsed.seq = readVaruint(b, P);
  parsed.client = readVaruint(b, P);
  const n = readVaruint(b, P);
  if (P > e) return false;
  if (n < 1 || b[P] !== OpKind.SET) return true;
  readVaruint(b, P + 1); // node id
  const nProps = readVaruint(b, P);
  if (nProps < 2) return true;
  const p0 = readVaruint(b, P);
  if (p0 !== Prop.X || b[P] !== ValueType.F32 || P + 5 > e) return true;
  const x = f32(b, P + 1);
  const p1 = readVaruint(b, P + 5);
  if (p1 !== Prop.Y || b[P] !== ValueType.F32 || P + 5 > e) return true;
  parsed.tsX = x;
  parsed.tsY = f32(b, P + 1);
  return true;
}

/** ACK = tag room clientSeq seq nRej (index reason)*nRej. */
export function parseAck(b: Buffer, s: number, e: number): boolean {
  parsed.room = readVaruint(b, s + 1);
  parsed.clientSeq = readVaruint(b, P);
  parsed.seq = readVaruint(b, P);
  const n = readVaruint(b, P);
  parsed.nRej = n;
  for (let i = 0; i < n && P < e; i++) {
    const idx = readVaruint(b, P);
    const reason = b[P++];
    if (i < 256) {
      rejIndex[i] = idx;
      rejReason[i] = reason;
    }
  }
  return P <= e;
}

function growEntries(n: number) {
  let cap = entClient.length;
  while (cap < n) cap *= 2;
  entClient = new Float64Array(cap);
  entHasCursor = new Uint8Array(cap);
  entX = new Float64Array(cap);
  entY = new Float64Array(cap);
}

/** PRESENCE_BATCH = tag room others n (client presence)*n; entries go to ent* arrays. False when malformed. */
export function parsePresenceBatch(b: Buffer, s: number, e: number): boolean {
  parsed.room = readVaruint(b, s + 1);
  parsed.others = readVaruint(b, P);
  const n = readVaruint(b, P);
  if (!(n >= 0) || n > e - P) return false;
  if (n > entClient.length) growEntries(n);
  parsed.nEntries = n;
  let p = P;
  for (let i = 0; i < n; i++) {
    entClient[i] = readVaruint(b, p);
    p = P;
    if (p >= e) return false;
    const fl = b[p++];
    if (fl & 1) {
      if (p + 8 > e) return false;
      entHasCursor[i] = 1;
      entX[i] = f32(b, p);
      entY[i] = f32(b, p + 4);
      p += 8;
    } else entHasCursor[i] = 0;
    if (fl & 4) {
      const mode = b[p++];
      if (mode === 0) {
        const k = readVaruint(b, p);
        p = P;
        if (!(k >= 0) || k > e - p) return false; // a corrupt count must not spin for billions of iterations
        for (let j = 0; j < k; j++) {
          readVaruint(b, p);
          p = P;
        }
      } else {
        readVaruint(b, p);
        p = P + 16;
      }
    }
    if (fl & 8) p += 16;
    if (fl & 16) p += 24;
    if (fl & 64) p += 1;
    if (p > e) return false;
  }
  P = p;
  return p === e;
}

/** PONG = tag t:f64. */
export function parsePong(b: Buffer, s: number): number {
  return b.readDoubleLE(s + 1);
}
