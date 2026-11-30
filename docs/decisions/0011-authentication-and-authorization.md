# 0011. Authentication and authorization

Status: Accepted (2026-11-27, revised). Security model: [0023](0023-security-model.md). Cookie names and the PAT prefix updated by [0028](0028-internal-names-without-shims-and-migration-baseline-reset.md) (2026-11-30).

## Decision
- **Humans:** email + password (argon2id) -> `linora_session` cookie (HttpOnly, Secure, SameSite=Lax, hashed at rest, 30-day sliding) + CSRF protections for the web app.
- **Agents and scripts:** personal access tokens with scopes and optional project allow-list, `Authorization: Bearer linora_pat_...` on REST.
- **Realtime:** clients exchange their session or PAT for a 5-minute HMAC-signed realtime token (`POST /v1/realtime/token`, claims in `shared/src/auth-token.ts`), sent in `Sec-WebSocket-Protocol` and verified in memory at the upgrade (no DB per socket). Tokens are reused across reconnects while valid and refreshed at 80% of their life. Reconnects use full-jitter exponential backoff (1 s -> 30 s); drains spread `going_away` over 60 s.
- **clientId grants:** signed `{fileId, userId, clientId, exp 24 h}` returned in `welcome`, so reconnects keep their node-id space without DB or server memory.
- **Roles:** project membership owner > editor > viewer. Files inherit the project role. Every REST route declares a minimum role and PAT scope; realtime re-checks role/scope from the token on every OPS frame.
- **Tenant isolation:** every query and op is scoped by project membership resolved from the path (`projectId`/`fileId`/`pageId` -> project). Ids in paths never grant access by themselves.
- **Revocation:** logout, PAT revoke, member removal and role change issue `NOTIFY linora_auth`; realtime closes or downgrades affected sockets within a second; a denylist covers the remaining token lifetime.

## Alternatives
Cookie auth on the WebSocket (would need a DB/session lookup per socket), JWT browser sessions (hard revocation), OAuth/SSO (later).
