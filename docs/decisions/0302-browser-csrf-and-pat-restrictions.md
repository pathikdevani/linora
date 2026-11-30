# 0302. CSRF token delivery, session-only token management, PAT restrictions

Status: Accepted (2026-11-27). Refines [0023](0023-security-model.md) items 2 and 4. [0905](0905-lan-mode-prod-like-stack.md) adds host-scoped non-Secure cookies for listed plain-HTTP LAN origins, and makes the prod-like edge forward Host (the same-origin check below never matched through it before). Cookie and header names updated by [0028](0028-internal-names-without-shims-and-migration-baseline-reset.md) (2026-11-30).

## Context
ADR 0023 requires a double-submit `X-CSRF-Token`, but does not say how the web app gets the token. `MeRes` has no field for it, and the contract is frozen. PATs are bearer credentials for agents and scripts. If a PAT could mint PATs, one leaked `files:read` token could escalate to `projects:admin`.

## Decision
- **CSRF token:** each session row stores a 256-bit `csrf_secret`.
  - The API returns it (base64url) in the `X-CSRF-Token` response header of signup, login and `GET /v1/me` (exposed to CORS-allowed origins), and in a readable `linora_csrf` cookie (`__Host-linora_csrf` in production).
  - Every cookie-authenticated non-GET request must send it back in `X-CSRF-Token`. It is compared in constant time with the stored secret, so this is a synchronizer token, stronger than a pure double-submit.
  - The request must also carry an `Origin` that is in `LINORA_ALLOWED_ORIGINS` or same-origin with `Host`.
  - JSON-only bodies remain required. signup/login check `Origin` when present (login CSRF).
- **Session-only routes:** `logout`, `listTokens`, `createToken` and `revokeToken` refuse PATs with 403. PATs are minted and revoked from a browser session only.
- **PAT allow-lists** may only name projects the user belongs to. A PAT with an allow-list cannot create projects, because the new tenant would sit outside its own list.
- **Cap:** at most 100 active PATs per user.
- **Session rotation:** login and signup delete the session presented in the request's cookie. Logout and PAT revoke NOTIFY `cred_revoked` with the credential id (`s.` + 12-byte hash prefix, or `p.` + token id) that realtime tokens carry as `sid`.

## Alternatives
- Adding `csrfToken` to `MeRes` (a contract change for something a header carries fine).
- HMAC-derived CSRF tokens (no stored secret, but the schema already has `csrf_secret`).
- Letting PATs mint narrower PATs (needs scope/allow-list subset rules, and is rarely useful for agents).

## Consequences
The web shell (WP-D) reads `X-CSRF-Token` after signup, login or `me` and sends it on every mutation. In dev it proxies `/v1` through Vite, so requests are same-origin. Agents need a human to create their PAT in the UI. That is the intended trust boundary.
