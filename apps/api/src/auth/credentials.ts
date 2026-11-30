// Credentials: browser sessions (cookie) and personal access tokens (Bearer linora_pat_...). ADR 0011, 0023.
// Both secrets are 32 random bytes, stored only as SHA-256. Lookups are cached per replica for
// cacheTtlMs and dropped early on linora_auth `cred_revoked` (logout/revoke on any replica).

import { randomBytes } from 'node:crypto';
import { PAT_PREFIX, type Scope, type UserDto } from '@linorahq/shared';
import { hashSecret, patCredentialId, sessionCredentialId, type Queryable, type Sql } from '@linorahq/server-common';
import { TtlCache } from '../ratelimit.ts';

/** Who is calling. Sessions carry every scope; PATs carry their own scopes and project allow-list. */
export interface Principal {
  kind: 'session' | 'pat';
  user: UserDto;
  /** Credential id (realtime token `sid`, revocation key). */
  sid: string;
  /** null = all scopes (session). */
  scopes: readonly Scope[] | null;
  /** Empty = all of the user's projects. */
  projectIds: readonly string[];
  /** Session only: SHA-256 of the cookie token and the CSRF secret. */
  tokenHash?: Buffer;
  csrf?: Buffer;
  /** PAT only. */
  patId?: string;
}

export const SESSION_TTL_S = 30 * 24 * 3600;
/** Sliding expiry is written at most this often per session (no DB write per request). */
const SESSION_TOUCH_MS = 3600_000;
export const PAT_RE = /^linora_pat_[A-Za-z0-9_-]{43}$/;

interface SessionEntry {
  p: Principal;
  expiresAt: number;
  lastSeenAt: number;
}

interface PatEntry {
  p: Principal;
  expiresAt: number | null;
}

type UserRow = { userId: string; email: string; name: string; userCreatedAt: Date };
const userDto = (r: UserRow): UserDto => ({ id: r.userId, email: r.email, name: r.name, createdAt: r.userCreatedAt.toISOString() });

export function newSecret(): string {
  return randomBytes(32).toString('base64url');
}

export function newPatSecret(): string {
  return PAT_PREFIX + randomBytes(32).toString('base64url');
}

export class Credentials {
  private readonly sql: Sql;
  private readonly sessions: TtlCache<SessionEntry>;
  private readonly pats: TtlCache<PatEntry>;
  /** PAT ids used since the last flush; `last_used_at` is written in one statement per interval. */
  private readonly usedPats = new Set<string>();
  private readonly onError: (err: unknown) => void;

  constructor(sql: Sql, ttlMs: number, max: number, onError: (err: unknown) => void) {
    this.sql = sql;
    this.sessions = new TtlCache(ttlMs, max);
    this.pats = new TtlCache(ttlMs, max);
    this.onError = onError;
  }

  // ------------------------------------------------------------ sessions

  /** Creates a session row; returns the cookie token and CSRF token (both base64url). */
  async createSession(sql: Queryable, userId: string, userAgent: string | undefined, ip: string): Promise<{ token: string; csrf: string }> {
    const token = newSecret();
    const csrf = randomBytes(32);
    await sql`insert into sessions (token_hash, user_id, csrf_secret, expires_at, user_agent, ip)
      values (${hashSecret(token)}, ${userId}, ${csrf}, now() + make_interval(secs => ${SESSION_TTL_S}), ${userAgent?.slice(0, 512) ?? null}, ${ip})`;
    return { token, csrf: csrf.toString('base64url') };
  }

  async sessionPrincipal(token: string, now: number): Promise<Principal | null> {
    if (token.length !== 43 || !/^[A-Za-z0-9_-]+$/.test(token)) return null;
    const hash = hashSecret(token);
    const sid = sessionCredentialId(hash);
    const hit = this.sessions.get(sid, now);
    if (hit && hit.p.tokenHash!.equals(hash)) {
      if (hit.expiresAt <= now) {
        this.sessions.delete(sid);
        return null;
      }
      if (now - hit.lastSeenAt > SESSION_TOUCH_MS) this.touch(hit, now);
      return hit.p;
    }
    const [row] = await this.sql<(UserRow & { csrf: Buffer; expiresAt: Date; lastSeenAt: Date })[]>`
      select s.user_id as "userId", s.csrf_secret as csrf, s.expires_at as "expiresAt", s.last_seen_at as "lastSeenAt",
             u.email, u.name, u.created_at as "userCreatedAt"
      from sessions s join users u on u.id = s.user_id
      where s.token_hash = ${hash} and s.expires_at > now() and u.disabled_at is null`;
    if (!row) return null;
    const entry: SessionEntry = {
      p: { kind: 'session', user: userDto(row), sid, scopes: null, projectIds: [], tokenHash: hash, csrf: row.csrf },
      expiresAt: row.expiresAt.getTime(),
      lastSeenAt: row.lastSeenAt.getTime(),
    };
    this.sessions.set(sid, entry, now);
    if (now - entry.lastSeenAt > SESSION_TOUCH_MS) this.touch(entry, now);
    return entry.p;
  }

  private touch(e: SessionEntry, now: number): void {
    e.lastSeenAt = now;
    e.expiresAt = now + SESSION_TTL_S * 1000;
    this.sql`update sessions set last_seen_at = now(), expires_at = now() + make_interval(secs => ${SESSION_TTL_S})
      where token_hash = ${e.p.tokenHash!}`.catch(this.onError);
  }

  /** Deletes the session; returns its user id when it existed. */
  async deleteSession(sql: Queryable, tokenHash: Buffer): Promise<string | null> {
    this.sessions.delete(sessionCredentialId(tokenHash));
    const [row] = await sql<{ userId: string }[]>`delete from sessions where token_hash = ${tokenHash} returning user_id as "userId"`;
    return row?.userId ?? null;
  }

  // ------------------------------------------------------------ personal access tokens

  async patPrincipal(secret: string, now: number): Promise<Principal | null> {
    if (!PAT_RE.test(secret)) return null;
    const hash = hashSecret(secret);
    const key = hash.toString('base64url');
    const hit = this.pats.get(key, now);
    if (hit) {
      if (hit.expiresAt !== null && hit.expiresAt <= now) {
        this.pats.delete(key);
        return null;
      }
      this.usedPats.add(hit.p.patId!);
      return hit.p;
    }
    const [row] = await this.sql<(UserRow & { id: string; scopes: Scope[]; projectIds: string[]; expiresAt: Date | null })[]>`
      select t.id, t.user_id as "userId", t.scopes, t.project_ids as "projectIds", t.expires_at as "expiresAt",
             u.email, u.name, u.created_at as "userCreatedAt"
      from api_tokens t join users u on u.id = t.user_id
      where t.token_hash = ${hash} and t.revoked_at is null and (t.expires_at is null or t.expires_at > now()) and u.disabled_at is null`;
    if (!row) return null;
    const p: Principal = { kind: 'pat', user: userDto(row), sid: patCredentialId(row.id), scopes: row.scopes, projectIds: row.projectIds, patId: row.id };
    this.pats.set(key, { p, expiresAt: row.expiresAt ? row.expiresAt.getTime() : null }, now);
    this.usedPats.add(row.id);
    return p;
  }

  /** Writes `last_used_at` for every PAT used since the previous flush (one statement). */
  async flushPatUsage(): Promise<void> {
    if (!this.usedPats.size) return;
    const ids = [...this.usedPats];
    this.usedPats.clear();
    await this.sql`update api_tokens set last_used_at = now() where id = any(${ids}::uuid[])`;
  }

  // ------------------------------------------------------------ invalidation (linora_auth)

  revoke(sid: string): void {
    this.sessions.delete(sid);
    this.pats.deleteWhere((_, e) => e.p.sid === sid);
  }

  clear(): void {
    this.sessions.clear();
    this.pats.clear();
  }
}
