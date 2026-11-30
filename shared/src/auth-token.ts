// Signed stateless tokens (docs/decisions/0011-authentication-and-authorization.md).
//
// Format: base64url(JSON claims) + "." + base64url(HMAC-SHA256(key[kid], first part)).
// HMAC (not Ed25519) because only our own tiers verify them: ~1 us per verify vs ~50 us, which
// matters during a 100k-socket reconnect storm. Keys come from env (LINORA_TOKEN_KEYS="kid:base64,...");
// the newest kid signs, all listed kids verify (rotation). Signing/verifying lives in
// packages/server-common (node:crypto); this file pins the claims and limits.

import type { FileId, ProjectId, TokenId, UserId } from './ids.ts';
import type { Role } from './roles.ts';

/** Realtime token: authorises one WebSocket to one file. Minted by POST /v1/realtime/token. */
export interface RealtimeTokenClaims {
  typ: 'rt';
  v: 1;
  kid: string;
  /** User. */
  uid: UserId;
  /** File the socket may join (every page of it). */
  fid: FileId;
  /** Project of the file (tenant boundary, used in logs/metrics). */
  pid: ProjectId;
  role: Role;
  /** Credential the token was minted from: session id hash prefix or PAT id (revocation denylist key). */
  sid: string;
  /** PAT scopes when minted from a PAT; absent for browser sessions (= full role). */
  scp?: Scope[];
  /** Display name and kind for presence. */
  name: string;
  kind: 'human' | 'agent';
  iat: number;
  /** Unix seconds; iat + REALTIME_TOKEN_TTL_S. */
  exp: number;
}

/** clientId grant: lets a reconnecting socket reclaim its clientId (no DB, no server memory). */
export interface ClientGrantClaims {
  typ: 'cg';
  v: 1;
  kid: string;
  fid: FileId;
  uid: UserId;
  cid: number;
  exp: number;
}

/**
 * Internal service token: a doc worker follows one file's pages read-only (ADR 0021). Never minted for
 * users; signed by the calling tier with LINORA_TOKEN_KEYS, TTL REALTIME_TOKEN_TTL_S. Realtime treats these
 * sockets as hidden read-only subscribers: no ops, no presence, no peer_joined.
 */
export interface ServiceTokenClaims {
  typ: 'svc';
  v: 1;
  kid: string;
  /**
   * Calling tier: 'docworker' follows pages over realtime (read-only); 'api' calls doc-worker query endpoints.
   * Each verifier accepts exactly one value: realtime only 'docworker', doc workers only 'api'.
   */
  svc: 'docworker' | 'api';
  /** File the socket may join (the LB routes by file). */
  fid: FileId;
  iat: number;
  exp: number;
}

/** Personal access token scopes (least privilege for agents and scripts). */
export type Scope = 'files:read' | 'files:write' | 'projects:admin';
export const SCOPES: readonly Scope[] = ['files:read', 'files:write', 'projects:admin'];

/** PAT wire format: "linora_pat_" + 43 base64url chars (32 random bytes); stored as SHA-256 only. */
export const PAT_PREFIX = 'linora_pat_';

export interface PatInfo {
  id: TokenId;
  userId: UserId;
  scopes: Scope[];
  /** Restrict to these projects; empty = all the user's projects. */
  projectIds: ProjectId[];
  expiresAt: string | null;
}
