-- 0003_realtime_credential_reads.sql: realtime re-validates open sockets (SR-04, R1) against the credential and
-- account tables, in one batched query on every LISTEN reconnect and every few minutes. Read-only, and only the
-- columns it needs: no secrets beyond the session token hash it already holds a prefix of (the `sid` claim).
-- Session credentials are matched by the 12-byte token_hash prefix in `sid` (PK range scan).

GRANT SELECT (token_hash, user_id, expires_at) ON sessions TO linora_realtime;
GRANT SELECT (id, user_id, revoked_at, expires_at, project_ids) ON api_tokens TO linora_realtime;
GRANT SELECT (id, disabled_at) ON users TO linora_realtime;
