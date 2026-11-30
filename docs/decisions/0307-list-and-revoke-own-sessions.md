# 0307. List and revoke your own sessions

Status: Accepted (2026-11-28). Extends [0302](0302-browser-csrf-and-pat-restrictions.md) (session-only routes) and [0011](0011-authentication-and-authorization.md) (revocation). Contract: `listSessions`, `revokeSession` and `revokeOtherSessions` in `shared/src/api.ts` (additive).

## Context
A stolen session cookie could be ended only by the thief's own logout. security.md's threat model promised "sessions listed and revocable", but the contract had no route. Sessions had no public id either: their primary key is the SHA-256 of the cookie token.

## Decision
- **Routes** (browser session only, like token management: a PAT can neither see where its owner is signed in nor sign them out). CSRF applies as for any cookie mutation.
  - `GET /v1/me/sessions`: active sessions of the caller, newest activity first, at most 200. Fields: `id`, `current`, `createdAt`, `lastSeenAt` (written at most hourly), `expiresAt`, `userAgent`, `ip` (at sign-in). No token, hash or CSRF secret.
  - `DELETE /v1/me/sessions/:sessionId`: deletes the session only if it is the caller's; anything else is 404. Revoking the current session also clears its cookies.
  - `POST /v1/me/sessions/revoke-others`: deletes every session of the caller except the current one and returns `{revoked}`.
- **Id:** `sessions.id uuid` (migration 0004, `gen_random_uuid()`). It is not a secret and cannot be turned into the cookie. Lookups go through the existing `sessions_user` index and filter by id, so no new index is needed.
- **Revocation reuses the existing path:** in the deleting transaction, one `linora_auth` `cred_revoked` NOTIFY per session, with its credential id (`s.` + 12-byte hash prefix). Every API replica drops the cached session, and realtime closes sockets whose token carries that `sid` and refuses its tokens. This is the same as logout and PAT revoke.
- **Audit:** `session.revoke` (target = session id, `detail.current`) and `session.revoke_others` (`detail.count`), written in the same transaction (user-level: `project_id` NULL).

## Alternatives
- **Session id = credential id (hash prefix):** path params are UUIDs everywhere (the router maps malformed ids to 404), and a hash prefix in URLs and logs is needless exposure.
- **A new `user_sessions_revoked` event kind:** fewer NOTIFYs for revoke-others, but realtime would need a new event and a per-user sweep. Users have few sessions.
- **Allowing PATs:** an agent token able to sign its owner out of every browser is a DoS vector, with no use case.

## Consequences
- Measured: a revoked session is refused by another replica after 2 ms, and its realtime socket closes 10 ms after the revoke (`apps/api/test/sessions.test.ts`, `pipeline.test.ts`). `tenancy.test.ts` covers the new routes: 401 anonymous, 404 foreign, 403 PAT.
- The web app (ED1) can build a "Where you're signed in" panel from these three routes.
