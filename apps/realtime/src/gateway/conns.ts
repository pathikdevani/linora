// Gateway connection table: per-socket state in typed arrays indexed by slot (ADR 0020: no per-message
// objects; per-socket JS state is the uWS userData object plus one array entry). Strings that repeat across
// sockets (user, file, project, credential, display name) are interned with refcounts.

import type { WebSocket } from 'uWebSockets.js';

/** Rooms (subscribed pages) one socket may hold at a time. */
export const MAX_ROOMS_PER_CONN = 16;
const SLOT_BITS = 20; // 1M sockets per gateway thread
const SLOT_MASK = (1 << SLOT_BITS) - 1;
const GEN_LIMIT = 1 << (32 - SLOT_BITS);

export const CONN_SERVICE = 1;
export const CONN_AGENT = 2;
export const CONN_HELLO = 4; // welcome sent
export const CONN_ALLOC = 8; // clientId allocation in flight
export const CONN_ALLOC_NEXT = 16; // allocation answers need_client_id (not hello)
export const CONN_SOFT = 32; // above the soft send-buffer cap: presence topics unsubscribed
export const CONN_CLOSING = 64;

export const RM_WRITE = 1;
export const RM_SYNCED = 2;

export const FLOOR_RATE_LIMITED = 1;
export const FLOOR_BUSY = 2;

/**
 * Live presence recipients of one room on this gateway (slots), for the per-recipient fan-out (ADR 0203).
 * Swap-remove; each socket's position is kept in Conns.rpos.
 */
export class RoomMembers {
  slots = new Int32Array(4);
  n = 0;

  add(s: number): number {
    if (this.n === this.slots.length) {
      const g = new Int32Array(this.slots.length * 2);
      g.set(this.slots);
      this.slots = g;
    }
    this.slots[this.n] = s;
    return this.n++;
  }

  /** Removes position i; returns the slot moved into i (-1 when none). */
  removeAt(i: number): number {
    const last = --this.n;
    if (i === last) return -1;
    const moved = this.slots[last];
    this.slots[i] = moved;
    return moved;
  }
}

export interface UserData {
  slot: number;
}

export class Intern {
  private readonly ids = new Map<string, number>();
  strs: string[] = [];
  refs: Int32Array = new Int32Array(64);
  private free: number[] = [];

  get(s: string): number {
    let i = this.ids.get(s);
    if (i === undefined) {
      i = this.free.length ? this.free.pop()! : this.strs.length;
      if (i >= this.refs.length) {
        const r = new Int32Array(this.refs.length * 2);
        r.set(this.refs);
        this.refs = r;
      }
      this.strs[i] = s;
      this.ids.set(s, i);
    }
    this.refs[i]++;
    return i;
  }

  find(s: string): number {
    return this.ids.get(s) ?? -1;
  }

  release(i: number): void {
    if (i < 0) return;
    if (--this.refs[i] === 0) {
      this.ids.delete(this.strs[i]);
      this.strs[i] = '';
      this.free.push(i);
    }
  }

  get size(): number {
    return this.ids.size;
  }
}

export class Conns {
  capacity = 0;
  count = 0;
  ws: (WebSocket<UserData> | undefined)[] = [];
  gen = new Uint16Array(0);
  flags = new Uint8Array(0);
  role = new Uint8Array(0);
  scopes = new Uint8Array(0);
  owner = new Uint8Array(0);
  clientId = new Int32Array(0);
  user = new Int32Array(0);
  file = new Int32Array(0);
  project = new Int32Array(0);
  cred = new Int32Array(0);
  name = new Int32Array(0);
  /** caps slots: user a, user b, ip a, ip b */
  caps = new Int32Array(0);
  /** token buckets: ops msgs, ops bytes, presence msgs, last refill (ms) */
  bucket = new Float64Array(0);
  /** clientSeq floor after rate_limited or busy (-1 = none): later batches are refused until it is resent. */
  retryFloor = new Float64Array(0);
  /** Error code of the floor: FLOOR_RATE_LIMITED or FLOOR_BUSY. */
  floorCode = new Uint8Array(0);
  /** The floor batch, forwarded alone (-1 = none): later batches wait at the gateway until it is answered (ADR 0204). */
  probe = new Float64Array(0);
  /** When the probe was forwarded (performance.now()). */
  probeAt = new Float64Array(0);
  /** Exponential retry level: consecutive refusals without an ACK in between. */
  retryLevel = new Uint8Array(0);
  /** Viewport of the socket's presence room (x, y, w, h page units) and the room it belongs to (-1 = none yet). */
  vp = new Float32Array(0);
  vpRoom = new Int32Array(0);
  /** clientId this socket follows (0 = none). */
  follow = new Int32Array(0);
  /** Position of the socket in each room's presence member list (parallel to `rooms`; -1 = not a member). */
  rpos = new Int32Array(0);
  rooms = new Int32Array(0);
  roomMode = new Uint8Array(0);
  /** Room of the pending presence delta (-1 = none). */
  presRoom = new Int32Array(0);
  /** clientId allocations made by this socket (need_client_id is capped per socket). */
  allocs = new Uint8Array(0);
  private freeSlots: number[] = [];

  constructor(initial = 1024) {
    this.grow(initial);
  }

  private grow(cap: number) {
    const g = <T extends Uint8Array | Uint16Array | Int32Array | Float32Array | Float64Array>(a: T, per = 1): T => {
      const b = new (a.constructor as new (n: number) => T)(cap * per);
      b.set(a as never);
      return b;
    };
    this.gen = g(this.gen);
    this.flags = g(this.flags);
    this.role = g(this.role);
    this.scopes = g(this.scopes);
    this.owner = g(this.owner);
    this.clientId = g(this.clientId);
    this.user = g(this.user);
    this.file = g(this.file);
    this.project = g(this.project);
    this.cred = g(this.cred);
    this.name = g(this.name);
    this.caps = g(this.caps, 4);
    this.bucket = g(this.bucket, 4);
    this.retryFloor = g(this.retryFloor);
    this.floorCode = g(this.floorCode);
    this.probe = g(this.probe);
    this.probeAt = g(this.probeAt);
    this.retryLevel = g(this.retryLevel);
    this.vp = g(this.vp, 4);
    this.vpRoom = g(this.vpRoom);
    this.follow = g(this.follow);
    this.rpos = g(this.rpos, MAX_ROOMS_PER_CONN);
    this.rooms = g(this.rooms, MAX_ROOMS_PER_CONN);
    this.roomMode = g(this.roomMode, MAX_ROOMS_PER_CONN);
    this.presRoom = g(this.presRoom);
    this.allocs = g(this.allocs);
    for (let i = cap - 1; i >= this.capacity; i--) this.freeSlots.push(i);
    this.capacity = cap;
  }

  alloc(ws: WebSocket<UserData>): number {
    if (!this.freeSlots.length) {
      if (this.capacity * 2 > SLOT_MASK + 1) throw new Error('gateway connection table full');
      this.grow(this.capacity * 2);
    }
    const s = this.freeSlots.pop()!;
    this.ws[s] = ws;
    this.flags[s] = 0;
    this.clientId[s] = -1;
    this.retryFloor[s] = -1;
    this.floorCode[s] = 0;
    this.probe[s] = -1;
    this.retryLevel[s] = 0;
    this.vpRoom[s] = -1;
    this.follow[s] = 0;
    this.presRoom[s] = -1;
    this.allocs[s] = 0;
    this.rooms.fill(-1, s * MAX_ROOMS_PER_CONN, (s + 1) * MAX_ROOMS_PER_CONN);
    this.rpos.fill(-1, s * MAX_ROOMS_PER_CONN, (s + 1) * MAX_ROOMS_PER_CONN);
    this.count++;
    return s;
  }

  free(s: number): void {
    this.ws[s] = undefined;
    this.gen[s] = (this.gen[s] + 1) % GEN_LIMIT;
    this.flags[s] = 0;
    this.freeSlots.push(s);
    this.count--;
  }

  /** Stable id for ring messages: slot + generation, so late owner replies never reach a reused slot. */
  connId(s: number): number {
    return (s | (this.gen[s] << SLOT_BITS)) >>> 0;
  }

  /** Slot for a connId, or -1 if that socket is gone. */
  slotOf(connId: number): number {
    const s = connId & SLOT_MASK;
    return s < this.capacity && this.ws[s] !== undefined && this.gen[s] === connId >>> SLOT_BITS ? s : -1;
  }

  roomIndex(s: number, room: number): number {
    const b = s * MAX_ROOMS_PER_CONN;
    for (let i = 0; i < MAX_ROOMS_PER_CONN; i++) if (this.rooms[b + i] === room) return b + i;
    return -1;
  }

  roomCount(s: number): number {
    const b = s * MAX_ROOMS_PER_CONN;
    let n = 0;
    for (let i = 0; i < MAX_ROOMS_PER_CONN; i++) if (this.rooms[b + i] >= 0) n++;
    return n;
  }

  addRoom(s: number, room: number, mode: number): boolean {
    if (this.roomIndex(s, room) >= 0) return true;
    const b = s * MAX_ROOMS_PER_CONN;
    for (let i = 0; i < MAX_ROOMS_PER_CONN; i++) {
      if (this.rooms[b + i] < 0) {
        this.rooms[b + i] = room;
        this.roomMode[b + i] = mode;
        return true;
      }
    }
    return false;
  }
}
