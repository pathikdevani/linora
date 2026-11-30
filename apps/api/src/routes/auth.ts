// signup, login, logout, me, realtimeToken (ADR 0011, 0023).

import { SESSION_TTL_S, type Principal } from '../auth/credentials.ts';
import { mintRealtimeToken } from '../auth/realtime-token.ts';
import { realtimeBaseFor } from '../config.ts';
import { authorize, principalOf, type App, type Ctx, type Handlers } from '../context.ts';
import { applyAuthEvent, notifyAuth } from '../events.ts';
import { fail, getCookie, serializeCookie, sessionCookies } from '../http.ts';
import { hashSecret, sessionCredentialId } from '@linorahq/server-common';
import type { UserDto } from '@linorahq/shared';

/** Header carrying the CSRF token on signup/login/me responses (the web client echoes it back). */
export const CSRF_HEADER = 'x-csrf-token';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function setSessionCookies(ctx: Ctx, token: string, csrf: string): void {
  const c = sessionCookies(ctx.app.cfg, ctx.req.headers.host);
  ctx.headers['set-cookie'] = [
    serializeCookie(c.session, token, { maxAgeS: SESSION_TTL_S, httpOnly: true, secure: c.secure }),
    serializeCookie(c.csrf, csrf, { maxAgeS: SESSION_TTL_S, httpOnly: false, secure: c.secure }),
  ];
  ctx.headers[CSRF_HEADER] = csrf;
}

/** Expires this request's session cookies (logout, revoking the current session). */
export function clearSessionCookies(ctx: Ctx): void {
  const c = sessionCookies(ctx.app.cfg, ctx.req.headers.host);
  ctx.headers['set-cookie'] = [
    serializeCookie(c.session, '', { maxAgeS: 0, httpOnly: true, secure: c.secure }),
    serializeCookie(c.csrf, '', { maxAgeS: 0, httpOnly: false, secure: c.secure }),
  ];
}

/** LINORA_SIGNUP=invite: only addresses on the allow-list (exact "bob@x.io" or "@domain"). */
export function signupAllowed(mode: 'open' | 'invite', allow: readonly string[], email: string): boolean {
  if (mode === 'open') return true;
  const e = email.toLowerCase();
  const at = e.lastIndexOf('@');
  return allow.some((a) => (a.startsWith('@') ? e.slice(at) === a : e === a));
}

function authRate(ctx: Ctx): void {
  const wait = ctx.app.limits.authIp.take(ctx.ipKey, ctx.now);
  if (wait > 0) throw fail.rateLimited(wait);
}

type UserRow = { id: string; email: string; name: string; createdAt: Date };
const userDto = (r: UserRow): UserDto => ({ id: r.id, email: r.email, name: r.name, createdAt: r.createdAt.toISOString() });

/** Ends the session presented in the request's cookie (session rotation on login). */
async function dropPresentedSession(app: App, ctx: Ctx): Promise<void> {
  const token = getCookie(ctx.req.headers.cookie, sessionCookies(app.cfg, ctx.req.headers.host).session);
  if (!token || token.length !== 43) return;
  const hash = hashSecret(token);
  const userId = await app.creds.deleteSession(app.sql, hash);
  if (userId) {
    const e = { kind: 'cred_revoked', userId, sid: sessionCredentialId(hash) } as const;
    await notifyAuth(app.sql, e);
    applyAuthEvent(e, app.creds, app.access);
  }
}

export const authHandlers: Handlers<'signup' | 'login' | 'logout' | 'me' | 'realtimeToken'> = {
  async signup(ctx) {
    authRate(ctx);
    const { app, body } = ctx;
    const email = body.email.trim();
    if (!EMAIL_RE.test(email)) throw fail.badRequest('$.email: not an email address', { '$.email': 'not an email address' });
    // SR-21: decided before any lookup, so a refused signup says nothing about existing accounts
    if (!signupAllowed(app.cfg.signup, app.cfg.signupAllowlist, email)) throw fail.forbidden('sign-up is by invitation on this server');
    const name = body.name.trim();
    if (!name) throw fail.badRequest('$.name: required', { '$.name': 'required' });
    const hash = await app.hasher.hash(body.password);
    const rows = await app.sql<UserRow[]>`insert into users (email, name, password_hash) values (${email}, ${name}, ${hash})
      on conflict (email) do nothing returning id, email, name, created_at as "createdAt"`;
    if (!rows.length) throw fail.emailTaken();
    await dropPresentedSession(app, ctx);
    const s = await app.creds.createSession(app.sql, rows[0].id, ctx.req.headers['user-agent'], ctx.ip);
    setSessionCookies(ctx, s.token, s.csrf);
    return { user: userDto(rows[0]) };
  },

  async login(ctx) {
    authRate(ctx);
    const { app, body } = ctx;
    const email = body.email.trim();
    // Lockout (SR-13): only failures consume, so a correct password works once a bucket refills.
    // - per (account, client /64): 10 failures, then 1 per minute. An attacker can lock out only themselves.
    // - per account from anywhere: 100 per hour, a loose cap on guessing spread over many addresses.
    // Fail closed (S2-S2): peek(refresh) reserves the bucket and reads 0 when a full map cannot track the key. A
    // failure that races a sync (the other replica's failures arrive during the hash check) still answers 401:
    // the overshoot is bounded (ADR 0306) and the next attempt is refused.
    const lower = email.toLowerCase();
    const failKey = `${lower}|${ctx.ipKey}`;
    const { loginFail, loginFailEmail } = app.limits;
    const left = loginFail.peek(failKey, ctx.now, true);
    if (left < 1) throw fail.rateLimited((1 - left) / loginFail.perSec);
    const leftAll = loginFailEmail.peek(lower, ctx.now, true);
    if (leftAll < 1) throw fail.rateLimited((1 - leftAll) / loginFailEmail.perSec);
    const [row] = await app.sql<(UserRow & { passwordHash: string })[]>`
      select id, email, name, created_at as "createdAt", password_hash as "passwordHash"
      from users where email = ${email}::citext and disabled_at is null`;
    const ok = row ? await app.hasher.verify(row.passwordHash, body.password) : await app.hasher.verifyDummy(body.password);
    if (!row || !ok) {
      loginFail.take(failKey, ctx.now);
      loginFailEmail.take(lower, ctx.now);
      await app.loginFailures.record(lower, row?.id ?? null, ctx.ip, ctx.now);
      throw fail.invalidCredentials();
    }
    await dropPresentedSession(app, ctx);
    const s = await app.creds.createSession(app.sql, row.id, ctx.req.headers['user-agent'], ctx.ip);
    if (app.hasher.needsRehash(row.passwordHash)) {
      const fresh = await app.hasher.hash(body.password);
      await app.sql`update users set password_hash = ${fresh} where id = ${row.id}`;
    }
    setSessionCookies(ctx, s.token, s.csrf);
    return { user: userDto(row) };
  },

  async logout(ctx) {
    const p = principalOf(ctx);
    const { app } = ctx;
    await app.sql.begin(async (tx) => {
      await app.creds.deleteSession(tx, p.tokenHash!);
      await notifyAuth(tx, { kind: 'cred_revoked', userId: p.user.id, sid: p.sid });
    });
    applyAuthEvent({ kind: 'cred_revoked', userId: p.user.id, sid: p.sid }, app.creds, app.access);
    clearSessionCookies(ctx);
  },

  async me(ctx) {
    const p: Principal = principalOf(ctx);
    if (p.csrf) ctx.headers[CSRF_HEADER] = p.csrf.toString('base64url');
    return { user: p.user };
  },

  async realtimeToken(ctx) {
    const p = principalOf(ctx);
    const { app, body } = ctx;
    const g = await authorize(app, p, { fileId: body.fileId }, 'viewer', ctx.now);
    const { token, exp } = mintRealtimeToken(app.cfg.tokenKeys, p, { ...g, fileId: body.fileId }, Math.floor(ctx.now / 1000));
    // ADR 0905: a browser on an allowed origin gets its own origin's socket (LINORA_REALTIME_SAME_ORIGIN); the
    // Origin header only selects a URL from config, it is never copied into the response.
    const base = realtimeBaseFor(app.cfg, ctx.req.headers.origin);
    return { token, expiresAt: new Date(exp * 1000).toISOString(), url: `${base}/v1/realtime?file=${encodeURIComponent(body.fileId)}` };
  },
};
