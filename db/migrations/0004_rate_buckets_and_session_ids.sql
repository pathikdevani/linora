-- 0004_rate_buckets_and_session_ids.sql
--
-- 1. Global API rate limits (ADR 0306). Each API replica keeps token buckets in memory, takes from them on the
--    request path, and every ~250 ms upserts the consumption of the keys it touched here in ONE statement,
--    getting each key's global level back. UNLOGGED: no WAL, not replicated; a crash or failover empties it, which
--    only resets the limits. `key` = first 16 bytes of sha256(limiter | key): fixed size, no IPs or emails at
--    rest. `last_delta` carries the consumption of the upsert into ON CONFLICT (it is not read otherwise).
CREATE UNLOGGED TABLE api_rate_buckets (
  key        bytea PRIMARY KEY,
  tokens     float8 NOT NULL,
  at         timestamptz NOT NULL,
  rate       float8 NOT NULL,                        -- tokens per second
  burst      float8 NOT NULL,
  last_delta float8 NOT NULL
);
CREATE INDEX api_rate_buckets_at ON api_rate_buckets (at);
GRANT SELECT, INSERT, UPDATE, DELETE ON api_rate_buckets TO linora_api;

-- 2. Session ids (ADR 0307): GET /v1/me/sessions lists them and DELETE /v1/me/sessions/:sessionId revokes one.
--    The id is public (never the token or its hash); lookups go through sessions_user (user_id) and filter by id.
ALTER TABLE sessions ADD COLUMN id uuid NOT NULL DEFAULT gen_random_uuid();
