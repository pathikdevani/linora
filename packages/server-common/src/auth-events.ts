// Postgres NOTIFY payloads between the API service (sender) and the realtime tier / other API replicas
// (listeners). ADR 0011 revocation, ADR 0021 topology, docs/architecture/security.md.
//
// The API sends every event inside the transaction that changes the rows (`select pg_notify(...)`), so a
// listener sees it only after commit. Listeners must treat a reconnect of their LISTEN connection as
// "events may have been missed" (realtime: re-check every open socket's credential, membership, role and
// file against the database, SR-04 / ADR 0205, also every LINORA_REALTIME_RECHECK_S; API: drop caches).
//
// Payloads are small JSON objects (Postgres caps NOTIFY payloads at 8000 bytes). `parseAuthEvent` /
// `parseFileEvent` never throw and return null for anything malformed, so a bad payload cannot crash a
// listener.

import { createHash } from 'node:crypto';
import type { FileId, ProjectId, Role, TokenId, UserId } from '@linorahq/shared';

/** Access changes: realtime closes or downgrades sockets; API replicas drop cached credentials/roles. */
export const AUTH_CHANNEL = 'linora_auth';
/** File metadata changes: realtime pushes `file_event` to every socket of the file. */
export const FILE_CHANNEL = 'linora_file';

export type AuthEvent =
  /** Logout or PAT revoke. `sid` = credential id (realtime token `sid` claim). */
  | { kind: 'cred_revoked'; userId: UserId; sid: string }
  | { kind: 'member_removed'; userId: UserId; projectId: ProjectId }
  | { kind: 'role_changed'; userId: UserId; projectId: ProjectId; role: Role }
  /** Only for API cache invalidation (a cached "not a member" must not outlive the add). */
  | { kind: 'member_added'; userId: UserId; projectId: ProjectId; role: Role }
  | { kind: 'project_deleted'; projectId: ProjectId }
  | { kind: 'file_deleted'; projectId: ProjectId; fileId: FileId };

export type AuthEventKind = AuthEvent['kind'];

export interface FileEvent {
  fileId: FileId;
  event: 'pages_changed' | 'file_renamed';
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SID_RE = /^[sp]\.[A-Za-z0-9_-]{1,64}$/;
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);
const isRole = (v: unknown): v is Role => v === 'owner' || v === 'editor' || v === 'viewer';

export function encodeAuthEvent(e: AuthEvent): string {
  return JSON.stringify(e);
}

export function encodeFileEvent(e: FileEvent): string {
  return JSON.stringify(e);
}

function parseObject(payload: string): Record<string, unknown> | null {
  if (typeof payload !== 'string' || payload.length > 8000) return null;
  try {
    const v: unknown = JSON.parse(payload);
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Validates shape and id formats; returns a fresh object with only the known fields. */
export function parseAuthEvent(payload: string): AuthEvent | null {
  const o = parseObject(payload);
  if (!o) return null;
  switch (o.kind) {
    case 'cred_revoked':
      return isUuid(o.userId) && typeof o.sid === 'string' && SID_RE.test(o.sid) ? { kind: o.kind, userId: o.userId, sid: o.sid } : null;
    case 'member_removed':
      return isUuid(o.userId) && isUuid(o.projectId) ? { kind: o.kind, userId: o.userId, projectId: o.projectId } : null;
    case 'role_changed':
    case 'member_added':
      return isUuid(o.userId) && isUuid(o.projectId) && isRole(o.role) ? { kind: o.kind, userId: o.userId, projectId: o.projectId, role: o.role } : null;
    case 'project_deleted':
      return isUuid(o.projectId) ? { kind: o.kind, projectId: o.projectId } : null;
    case 'file_deleted':
      return isUuid(o.projectId) && isUuid(o.fileId) ? { kind: o.kind, projectId: o.projectId, fileId: o.fileId } : null;
    default:
      return null;
  }
}

export function parseFileEvent(payload: string): FileEvent | null {
  const o = parseObject(payload);
  if (!o || !isUuid(o.fileId) || (o.event !== 'pages_changed' && o.event !== 'file_renamed')) return null;
  return { fileId: o.fileId, event: o.event };
}

// ---------------------------------------------------------------- credential ids (realtime token `sid`)

/** SHA-256 of a bearer secret (session cookie token or "linora_pat_..." PAT); the only form stored at rest. */
export function hashSecret(secret: string): Buffer {
  return createHash('sha256').update(secret, 'utf8').digest();
}

/** Credential id of a browser session: "s." + base64url of the first 12 bytes of sha256(cookie token). */
export function sessionCredentialId(tokenHash: Uint8Array): string {
  return `s.${Buffer.from(tokenHash.buffer, tokenHash.byteOffset, 12).toString('base64url')}`;
}

/** Credential id of a personal access token: "p." + token id. */
export function patCredentialId(tokenId: TokenId): string {
  return `p.${tokenId}`;
}
