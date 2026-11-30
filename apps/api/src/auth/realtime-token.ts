// Realtime token minting (ADR 0011): 5-minute HMAC token bound to user + file + role (+ PAT scopes),
// verified in memory by the realtime gateway. Minted only after the caller's membership check passed:
// for POST /v1/realtime/token and for the API's own forwarding connections (same claims).

import { REALTIME_TOKEN_TTL_S, type RealtimeTokenClaims, type Role, type Scope } from '@linorahq/shared';
import { signToken, type TokenKeyring } from '@linorahq/server-common';
import type { Principal } from './credentials.ts';

export interface FileGrant {
  projectId: string;
  fileId: string;
  role: Role;
}

export function realtimeClaims(p: Principal, g: FileGrant, nowS: number): Omit<RealtimeTokenClaims, 'kid'> {
  const claims: Omit<RealtimeTokenClaims, 'kid'> = {
    typ: 'rt',
    v: 1,
    uid: p.user.id,
    fid: g.fileId,
    pid: g.projectId,
    role: g.role,
    sid: p.sid,
    name: p.user.name,
    kind: p.kind === 'pat' ? 'agent' : 'human',
    iat: nowS,
    exp: nowS + REALTIME_TOKEN_TTL_S,
  };
  if (p.scopes) claims.scp = [...p.scopes] as Scope[];
  return claims;
}

export function mintRealtimeToken(ring: TokenKeyring, p: Principal, g: FileGrant, nowS: number): { token: string; exp: number } {
  const claims = realtimeClaims(p, g, nowS);
  return { token: signToken(ring, claims), exp: claims.exp };
}
