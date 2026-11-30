// Personal access tokens: list, create (shown once), revoke (closes sockets via linora_auth). ADR 0023 item 4.
// Token management needs a browser session (router: SESSION_ONLY), so a leaked PAT cannot mint others.

import { type Scope } from '@linorahq/shared';
import { hashSecret, patCredentialId } from '@linorahq/server-common';
import { newPatSecret } from '../auth/credentials.ts';
import { writeAudit } from '../audit.ts';
import { principalOf, type Handlers } from '../context.ts';
import { applyAuthEvent, notifyAuth } from '../events.ts';
import { fail } from '../http.ts';

/** Active (unrevoked, unexpired) tokens per user. */
export const MAX_TOKENS_PER_USER = 100;

type TokenRow = { id: string; name: string; scopes: Scope[]; projectIds: string[]; createdAt: Date; lastUsedAt: Date | null; expiresAt: Date | null };
const tokenDto = (r: TokenRow) => ({
  id: r.id,
  name: r.name,
  scopes: r.scopes,
  projectIds: r.projectIds,
  createdAt: r.createdAt.toISOString(),
  lastUsedAt: r.lastUsedAt ? r.lastUsedAt.toISOString() : null,
  expiresAt: r.expiresAt ? r.expiresAt.toISOString() : null,
});

export const tokenHandlers: Handlers<'listTokens' | 'createToken' | 'revokeToken'> = {
  async listTokens(ctx) {
    const p = principalOf(ctx);
    const rows = await ctx.app.sql<TokenRow[]>`
      select id, name, scopes, project_ids as "projectIds", created_at as "createdAt", last_used_at as "lastUsedAt", expires_at as "expiresAt"
      from api_tokens where user_id = ${p.user.id} and revoked_at is null order by created_at desc limit ${MAX_TOKENS_PER_USER * 2}`;
    return rows.map(tokenDto);
  },

  async createToken(ctx) {
    const p = principalOf(ctx);
    const { app, body } = ctx;
    const scopes = [...new Set(body.scopes)];
    const projectIds = [...new Set(body.projectIds ?? [])];
    const secret = newPatSecret();
    const row = await app.sql.begin(async (tx) => {
      if (projectIds.length) {
        const [m] = await tx<{ n: number }[]>`select count(*)::int as n from project_members m join projects pr on pr.id = m.project_id
          where m.user_id = ${p.user.id} and m.project_id = any(${projectIds}::uuid[]) and pr.deleted_at is null`;
        if (m.n !== projectIds.length) throw fail.badRequest('$.projectIds: you are not a member of every listed project', { '$.projectIds': 'not a member of every listed project' });
      }
      const [c] = await tx<{ n: number }[]>`select count(*)::int as n from api_tokens
        where user_id = ${p.user.id} and revoked_at is null and (expires_at is null or expires_at > now())`;
      if (c.n >= MAX_TOKENS_PER_USER) throw fail.conflict(`at most ${MAX_TOKENS_PER_USER} active tokens; revoke one first`);
      const expires = body.expiresInDays ? tx`now() + make_interval(days => ${body.expiresInDays})` : tx`null`;
      const [r] = await tx<TokenRow[]>`
        insert into api_tokens (user_id, name, token_hash, scopes, project_ids, expires_at)
        values (${p.user.id}, ${body.name}, ${hashSecret(secret)}, ${scopes}::text[], ${projectIds}::uuid[], ${expires})
        returning id, name, scopes, project_ids as "projectIds", created_at as "createdAt", last_used_at as "lastUsedAt", expires_at as "expiresAt"`;
      await writeAudit(tx, { projectId: null, actorId: p.user.id, action: 'token.create', target: r.id, detail: { name: body.name, scopes, projectIds, expiresInDays: body.expiresInDays ?? null }, ip: ctx.ip });
      return r;
    });
    return { token: tokenDto(row), secret };
  },

  async revokeToken(ctx) {
    const p = principalOf(ctx);
    const { app } = ctx;
    const tokenId = ctx.params.tokenId;
    const e = { kind: 'cred_revoked', userId: p.user.id, sid: patCredentialId(tokenId) } as const;
    await app.sql.begin(async (tx) => {
      const rows = await tx`update api_tokens set revoked_at = now() where id = ${tokenId} and user_id = ${p.user.id} and revoked_at is null returning id`;
      if (!rows.length) throw fail.notFound();
      await writeAudit(tx, { projectId: null, actorId: p.user.id, action: 'token.revoke', target: tokenId, ip: ctx.ip });
      await notifyAuth(tx, e);
    });
    applyAuthEvent(e, app.creds, app.access);
  },
};
