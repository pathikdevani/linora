// Connection authentication and authorization state (ADRs 0011, 0023; docs/architecture/security.md):
// - token from `Sec-WebSocket-Protocol: linora.v1, linora-rt.<token>`, verified in memory before any allocation;
// - realtime tokens ('rt', users) and service tokens ('svc', svc === 'docworker' only: hidden read-only);
// - denylist fed by linora_auth events (credential, membership, project and file revocations, role changes),
//   matched by token `iat` so a re-minted token after a re-add works again;
// - per-user and per-IP connection caps shared by all gateway threads (count-min sketch in a SAB).

import { verifyToken, type AuthEvent, type TokenKeyring } from '@linorahq/server-common';
import { REALTIME_SUBPROTOCOL, REALTIME_TOKEN_PROTOCOL_PREFIX, REALTIME_TOKEN_TTL_S, type Role } from '@linorahq/shared';

export const ROLE_VIEWER = 0;
export const ROLE_EDITOR = 1;
export const ROLE_OWNER = 2;
export const SCOPE_READ = 1;
export const SCOPE_WRITE = 2;
export const SCOPE_ADMIN = 4;
export const SCOPE_ALL = 7;

export const ROLE_NAMES: readonly Role[] = ['viewer', 'editor', 'owner'];

export function roleRank(r: Role): number {
  return r === 'owner' ? ROLE_OWNER : r === 'editor' ? ROLE_EDITOR : ROLE_VIEWER;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Placeholder user id of service subscribers (never a real user). */
export const SERVICE_USER_ID = '00000000-0000-0000-0000-000000000000';

export interface ConnAuth {
  service: boolean;
  uid: string;
  fid: string;
  pid: string;
  sid: string;
  role: number;
  scopes: number;
  name: string;
  agent: boolean;
  iat: number;
  exp: number;
}

export interface AuthFailure {
  status: 400 | 401 | 403;
  reason: string;
}

/** Extracts the token from the offered subprotocols; null when `linora.v1` or the token entry is missing. */
export function tokenFromProtocols(header: string): string | null {
  if (!header || header.length > 8192) return null;
  let hasProto = false;
  let token: string | null = null;
  for (const raw of header.split(',')) {
    const p = raw.trim();
    if (p === REALTIME_SUBPROTOCOL) hasProto = true;
    else if (p.startsWith(REALTIME_TOKEN_PROTOCOL_PREFIX)) token = p.slice(REALTIME_TOKEN_PROTOCOL_PREFIX.length);
  }
  return hasProto && token ? token : null;
}

function scopeBits(scp: readonly string[] | undefined): number {
  if (!scp) return SCOPE_ALL;
  let b = 0;
  for (const s of scp) b |= s === 'files:read' ? SCOPE_READ : s === 'files:write' ? SCOPE_WRITE : s === 'projects:admin' ? SCOPE_ADMIN : 0;
  return b;
}

const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;

/** Verifies the token for `fileParam` (the `?file=` the LB routed by). Never throws. */
export function authenticate(ring: TokenKeyring, protocols: string, fileParam: string, nowS: number, deny: Denylist): ConnAuth | AuthFailure {
  const file = fileParam.toLowerCase();
  if (!UUID_RE.test(file)) return { status: 400, reason: 'bad_file' };
  const token = tokenFromProtocols(protocols);
  if (!token) return { status: 401, reason: 'no_token' };
  let auth: ConnAuth;
  const rt = verifyToken(ring, token, 'rt', nowS);
  if (rt.ok) {
    const c = rt.claims;
    if (!isStr(c.uid, 64) || !isStr(c.fid, 64) || !isStr(c.pid, 64) || !isStr(c.sid, 128) || typeof c.iat !== 'number') return { status: 401, reason: 'bad_claims' };
    if (c.role !== 'owner' && c.role !== 'editor' && c.role !== 'viewer') return { status: 401, reason: 'bad_claims' };
    auth = {
      service: false,
      uid: c.uid.toLowerCase(),
      fid: c.fid.toLowerCase(),
      pid: c.pid.toLowerCase(),
      sid: c.sid,
      role: roleRank(c.role),
      scopes: scopeBits(c.scp),
      name: typeof c.name === 'string' ? c.name.slice(0, 200) : '',
      agent: c.kind === 'agent',
      iat: c.iat,
      exp: c.exp,
    };
  } else if (rt.reason === 'wrong_type') {
    const svc = verifyToken(ring, token, 'svc', nowS);
    if (!svc.ok) return { status: 401, reason: svc.reason };
    const c = svc.claims;
    // Each verifier accepts exactly one service: realtime only follows pages for doc workers.
    if (c.svc !== 'docworker' || !isStr(c.fid, 64)) return { status: 403, reason: 'wrong_service' };
    auth = {
      service: true,
      uid: SERVICE_USER_ID,
      fid: c.fid.toLowerCase(),
      pid: '',
      sid: `svc.${c.svc}`,
      role: ROLE_VIEWER,
      scopes: SCOPE_READ,
      name: c.svc,
      agent: true,
      iat: c.iat,
      exp: c.exp,
    };
  } else {
    return { status: 401, reason: rt.reason };
  }
  if (auth.fid !== file) return { status: 403, reason: 'wrong_file' };
  const role = deny.effectiveRole(auth);
  if (role < 0) return { status: 403, reason: 'revoked' };
  auth.role = role;
  return auth;
}

/** Whether a connection may send ops: role >= editor and (browser session or PAT with files:write). */
export function canEdit(role: number, scopes: number, service: boolean): boolean {
  return !service && role >= ROLE_EDITOR && (scopes & SCOPE_WRITE) !== 0;
}

// ---------------------------------------------------------------- denylist

interface RoleClamp {
  at: number;
  role: number;
}

/**
 * Tokens minted up to this many seconds after an event's receipt still count as issued before it (SR-09): `iat` is
 * the API host's clock, `at` this host's, both floored to seconds. A user re-added within 2 s of a removal waits 2 s.
 */
export const DENY_SKEW_S = 2;

/**
 * Revocations from linora_auth, kept for one token TTL (after that every affected token has expired). A token is
 * affected when it was issued at or before the event (`iat <= at + DENY_SKEW_S`): tokens minted later went through
 * the API's membership check again.
 */
export class Denylist {
  private readonly cred = new Map<string, number>();
  private readonly access = new Map<string, number>();
  private readonly project = new Map<string, number>();
  private readonly file = new Map<string, number>();
  private readonly roles = new Map<string, RoleClamp>();
  private readonly ttlS: number;

  constructor(ttlS = REALTIME_TOKEN_TTL_S) {
    this.ttlS = ttlS;
  }

  apply(e: AuthEvent, atS: number): void {
    switch (e.kind) {
      case 'cred_revoked':
        this.cred.set(e.sid, atS);
        break;
      case 'member_removed':
        this.access.set(`${e.userId}|${e.projectId}`, atS);
        break;
      case 'role_changed':
        this.roles.set(`${e.userId}|${e.projectId}`, { at: atS, role: roleRank(e.role) });
        break;
      case 'project_deleted':
        this.project.set(e.projectId, atS);
        break;
      case 'file_deleted':
        this.file.set(e.fileId, atS);
        break;
      case 'member_added':
        break;
    }
  }

  /** Role the connection may use now, or -1 when its token is revoked. */
  effectiveRole(a: ConnAuth): number {
    const hit = (m: Map<string, number>, k: string) => {
      const at = m.get(k);
      return at !== undefined && a.iat <= at + DENY_SKEW_S;
    };
    if (hit(this.cred, a.sid) || hit(this.file, a.fid)) return -1;
    if (!a.service && (hit(this.project, a.pid) || hit(this.access, `${a.uid}|${a.pid}`))) return -1;
    let role = a.role;
    const rc = this.roles.get(`${a.uid}|${a.pid}`);
    if (rc && a.iat <= rc.at + DENY_SKEW_S && rc.role < role) role = rc.role;
    return role;
  }

  prune(nowS: number): void {
    const old = nowS - this.ttlS - 5;
    for (const m of [this.cred, this.access, this.project, this.file]) for (const [k, at] of m) if (at < old) m.delete(k);
    for (const [k, v] of this.roles) if (v.at < old) this.roles.delete(k);
  }
}

// ---------------------------------------------------------------- connection caps (shared by gateways)

const CAP_SLOTS = 1 << 16;

function fnv(s: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Concurrent-connection counters per user and per IP across all gateway threads: a count-min sketch (two
 * hashed Int32 rows each) in a SharedArrayBuffer, updated with Atomics. Collisions can only make a cap
 * stricter for the colliding keys, never looser.
 */
export class ConnCaps {
  private readonly c: Int32Array;

  constructor(sab: SharedArrayBuffer) {
    this.c = new Int32Array(sab);
  }

  static buffer(): SharedArrayBuffer {
    return new SharedArrayBuffer(4 * CAP_SLOTS * 4);
  }

  /** Slots for a key in table 0 (users) or 1 (IPs): two indexes packed for release(). */
  slots(table: 0 | 1, key: string): [number, number] {
    const base = table * 2 * CAP_SLOTS;
    return [base + (fnv(key, 2166136261) & (CAP_SLOTS - 1)), base + CAP_SLOTS + (fnv(key, 0x9747b28c) & (CAP_SLOTS - 1))];
  }

  count(s: [number, number]): number {
    return Math.min(Atomics.load(this.c, s[0]), Atomics.load(this.c, s[1]));
  }

  /** Increments when under `limit` (0 = unlimited); false when the cap is reached. */
  tryAcquire(s: [number, number], limit: number): boolean {
    if (limit > 0 && this.count(s) >= limit) return false;
    Atomics.add(this.c, s[0], 1);
    Atomics.add(this.c, s[1], 1);
    return true;
  }

  release(a: number, b: number): void {
    Atomics.sub(this.c, a, 1);
    Atomics.sub(this.c, b, 1);
  }
}

/** FNV-1a of a file id: owner = fileHash(fileId) % owners (same function in every thread). */
export function fileHash(fileId: string): number {
  return fnv(fileId, 2166136261);
}
