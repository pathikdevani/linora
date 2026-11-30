// Your own browser sessions: list, revoke one, revoke all others (ADR 0307). Session-only routes (router:
// SESSION_ONLY): a PAT can neither see where its owner is signed in nor sign them out. Every revocation is
// audited and sends linora_auth `cred_revoked` with the session's credential id, the same NOTIFY path as logout and
// PAT revoke: every API replica drops its cached session and realtime closes the sockets minted from it.

import { sessionCredentialId } from '@linorahq/server-common';
import { writeAudit } from '../audit.ts';
import { principalOf, type Ctx, type Handlers } from '../context.ts';
import { applyAuthEvent, notifyAuth } from '../events.ts';
import { fail } from '../http.ts';
import { clearSessionCookies } from './auth.ts';

/** Listed sessions per user (newest activity first); older ones still exist and still count for revoke-others. */
export const MAX_LISTED_SESSIONS = 200;

type SessionRow = { id: string; current: boolean; createdAt: Date; lastSeenAt: Date; expiresAt: Date; userAgent: string | null; ip: string | null };

export const sessionHandlers: Handlers<'listSessions' | 'revokeSession' | 'revokeOtherSessions'> = {
  async listSessions(ctx) {
    const p = principalOf(ctx);
    const rows = await ctx.app.sql<SessionRow[]>`
      select id, token_hash = ${p.tokenHash!} as current, created_at as "createdAt", last_seen_at as "lastSeenAt",
             expires_at as "expiresAt", user_agent as "userAgent", host(ip) as ip
        from sessions where user_id = ${p.user.id} and expires_at > now()
       order by last_seen_at desc limit ${MAX_LISTED_SESSIONS}`;
    return rows.map((r) => ({
      id: r.id,
      current: r.current,
      createdAt: r.createdAt.toISOString(),
      lastSeenAt: r.lastSeenAt.toISOString(),
      expiresAt: r.expiresAt.toISOString(),
      userAgent: r.userAgent,
      ip: r.ip,
    }));
  },

  async revokeSession(ctx) {
    const p = principalOf(ctx);
    const { app } = ctx;
    const sessionId = ctx.params.sessionId;
    const revoked = await app.sql.begin(async (tx) => {
      // only the caller's own sessions: anything else is indistinguishable from a missing id (404)
      const [row] = await tx<{ tokenHash: Buffer }[]>`delete from sessions where id = ${sessionId} and user_id = ${p.user.id} returning token_hash as "tokenHash"`;
      if (!row) throw fail.notFound();
      const current = row.tokenHash.equals(p.tokenHash!);
      const e = { kind: 'cred_revoked', userId: p.user.id, sid: sessionCredentialId(row.tokenHash) } as const;
      await writeAudit(tx, { projectId: null, actorId: p.user.id, action: 'session.revoke', target: sessionId, detail: { current }, ip: ctx.ip });
      await notifyAuth(tx, e);
      return { e, current };
    });
    applyAuthEvent(revoked.e, app.creds, app.access);
    if (revoked.current) clearSessionCookies(ctx);
  },

  async revokeOtherSessions(ctx) {
    const p = principalOf(ctx);
    const { app } = ctx;
    const events = await app.sql.begin(async (tx) => {
      const rows = await tx<{ tokenHash: Buffer }[]>`
        delete from sessions where user_id = ${p.user.id} and token_hash <> ${p.tokenHash!} returning token_hash as "tokenHash"`;
      const out = rows.map((r) => ({ kind: 'cred_revoked', userId: p.user.id, sid: sessionCredentialId(r.tokenHash) }) as const);
      // one NOTIFY per session (payloads are capped at 8000 bytes; realtime matches each credential id)
      for (const e of out) await notifyAuth(tx, e);
      await writeAudit(tx, { projectId: null, actorId: p.user.id, action: 'session.revoke_others', target: null, detail: { count: out.length }, ip: ctx.ip });
      return out;
    });
    for (const e of events) applyAuthEvent(e, app.creds, app.access);
    return { revoked: events.length };
  },
};
