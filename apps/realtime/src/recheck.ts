// Periodic re-check of every open socket's access (SR-04). Tokens are verified only at upgrade and linora_auth events can
// be lost while the LISTEN connection reconnects, so the main thread re-validates, in batched queries, the
// (credential, user, project, file, role) of every open user socket: on every LISTEN reconnect and every
// LINORA_REALTIME_RECHECK_S. Each failed check becomes the linora_auth event that would have closed or downgraded it.
//
// Reads only granted columns (linora_realtime, migration 0003): sessions(token_hash, user_id, expires_at),
// api_tokens(id, user_id, revoked_at, expires_at, project_ids), users(id, disabled_at), plus project_members,
// projects and files.

import type { AuthEvent, Sql } from '@linorahq/server-common';
import type { Role } from '@linorahq/shared';
import { ROLE_NAMES, roleRank, UUID_RE } from './auth.ts';
import type { CredTuple } from './gateway/gateway.ts';

const CHUNK = 2000;

interface Row {
  i: number;
  cred_ok: boolean;
  user_ok: boolean | null;
  role: Role | null;
  project_ok: boolean | null;
  file_ok: boolean | null;
}

/** Hex of the 12-byte token-hash prefix in a session credential id ("s." + base64url), or '' when malformed. */
function sessionPrefixHex(sid: string): string {
  const b = Buffer.from(sid.slice(2), 'base64url');
  return b.length === 12 ? b.toString('hex') : '';
}

/**
 * Checks the tuples against the database; returns the events to apply (deduplicated). A tuple whose credential is
 * not a session or PAT id (unknown shape) is left alone.
 */
export async function recheckAccess(sql: Sql, tuples: readonly CredTuple[]): Promise<AuthEvent[]> {
  const events = new Map<string, AuthEvent>();
  const add = (k: string, e: AuthEvent) => {
    if (!events.has(k)) events.set(k, e);
  };
  for (let start = 0; start < tuples.length; start += CHUNK) {
    const part = tuples.slice(start, start + CHUNK).filter((t) => UUID_RE.test(t[1]) && UUID_RE.test(t[2]) && UUID_RE.test(t[3]));
    if (!part.length) continue;
    const kinds = part.map((t) => (t[0].startsWith('s.') && sessionPrefixHex(t[0]) ? 's' : t[0].startsWith('p.') && UUID_RE.test(t[0].slice(2)) ? 'p' : '-'));
    const hps = part.map((t, i) => (kinds[i] === 's' ? sessionPrefixHex(t[0]) : ''));
    const tids = part.map((t, i) => (kinds[i] === 'p' ? t[0].slice(2) : '00000000-0000-0000-0000-000000000000'));
    const rows = await sql<Row[]>`
      select v.i::int as i,
             case v.kind
               when 's' then exists (
                 select 1 from sessions s
                  where s.token_hash >= decode(v.hp, 'hex')
                    and s.token_hash <= decode(v.hp || repeat('ff', 20), 'hex')
                    and s.user_id = v.uid and s.expires_at > now())
               when 'p' then exists (
                 select 1 from api_tokens t
                  where t.id = v.tid and t.user_id = v.uid and t.revoked_at is null
                    and (t.expires_at is null or t.expires_at > now())
                    and (cardinality(t.project_ids) = 0 or v.pid = any(t.project_ids)))
               else true
             end as cred_ok,
             (select u.disabled_at is null from users u where u.id = v.uid) as user_ok,
             (select m.role::text from project_members m where m.project_id = v.pid and m.user_id = v.uid) as role,
             (select p.deleted_at is null from projects p where p.id = v.pid) as project_ok,
             (select f.deleted_at is null and f.project_id = v.pid from files f where f.id = v.fid) as file_ok
        from unnest(${kinds}::text[], ${hps}::text[], ${tids}::uuid[], ${part.map((t) => t[1])}::uuid[],
                    ${part.map((t) => t[2])}::uuid[], ${part.map((t) => t[3])}::uuid[])
             with ordinality as v(kind, hp, tid, uid, pid, fid, i)`;
    for (const r of rows) {
      const [sid, userId, projectId, fileId, role] = part[r.i - 1];
      if (!r.cred_ok || r.user_ok === false || r.user_ok === null) add(`c|${sid}`, { kind: 'cred_revoked', userId, sid });
      else if (r.project_ok !== true) add(`p|${projectId}`, { kind: 'project_deleted', projectId });
      else if (r.file_ok !== true) add(`f|${fileId}`, { kind: 'file_deleted', projectId, fileId });
      else if (r.role === null) add(`m|${userId}|${projectId}`, { kind: 'member_removed', userId, projectId });
      else if (roleRank(r.role) < role) add(`r|${userId}|${projectId}`, { kind: 'role_changed', userId, projectId, role: ROLE_NAMES[roleRank(r.role)] });
    }
  }
  return [...events.values()];
}
