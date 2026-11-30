// NOTIFY senders (inside the caller's transaction, so they fire on commit) and the linora_auth listener
// that keeps this replica's credential and membership caches honest. Payload shapes: @linorahq/server-common
// auth-events (shared with the realtime tier).

import {
  AUTH_CHANNEL, FILE_CHANNEL, encodeAuthEvent, encodeFileEvent, parseAuthEvent, type AuthEvent, type FileEvent, type Logger, type Queryable, type Sql,
} from '@linorahq/server-common';
import type { Access } from './access.ts';
import type { Credentials } from './auth/credentials.ts';

export async function notifyAuth(tx: Queryable, e: AuthEvent): Promise<void> {
  await tx`select pg_notify(${AUTH_CHANNEL}, ${encodeAuthEvent(e)})`;
}

export async function notifyFile(tx: Queryable, e: FileEvent): Promise<void> {
  await tx`select pg_notify(${FILE_CHANNEL}, ${encodeFileEvent(e)})`;
}

export function applyAuthEvent(e: AuthEvent, creds: Credentials, access: Access): void {
  switch (e.kind) {
    case 'cred_revoked':
      creds.revoke(e.sid);
      return;
    case 'member_removed':
    case 'role_changed':
    case 'member_added':
      access.memberChanged(e.userId, e.projectId);
      return;
    case 'project_deleted':
      access.projectDeleted(e.projectId);
      return;
    case 'file_deleted':
      access.fileDeleted(e.fileId);
      return;
  }
}

/**
 * LISTENs on linora_auth with postgres.js's dedicated listener connection (auto-reconnects). Every
 * (re)connect clears the caches, because events sent while disconnected are lost.
 */
export async function listenAuth(sql: Sql, creds: Credentials, access: Access, log: Logger): Promise<() => Promise<void>> {
  const sub = await sql.listen(
    AUTH_CHANNEL,
    (payload) => {
      const e = parseAuthEvent(payload);
      if (e) applyAuthEvent(e, creds, access);
      else log.warn('ignored malformed linora_auth payload', { bytes: payload.length });
    },
    () => {
      creds.clear();
      access.clear();
    },
  );
  return () => sub.unlisten();
}
