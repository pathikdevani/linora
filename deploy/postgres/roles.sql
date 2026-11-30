-- deploy/postgres/roles.sql: one LOGIN role per tier (SR-07, docs/ops/deploy.md#database-roles).
-- Migration 0002 grants table and column rights to the NOLOGIN group roles linora_api, linora_realtime,
-- linora_docworker and linora_compactor. This script creates those groups if they are missing (so the migrator
-- needs no CREATEROLE), one login per group, and lets only those logins and the owner connect. Run it as the
-- database owner or a superuser, before or after `migrate`. Re-running it is safe and sets (rotates) the passwords.
--
--   psql "$OWNER_DATABASE_URL" -v ON_ERROR_STOP=1 -v db=linora \
--     -v api_pw="$API_PW" -v realtime_pw="$RT_PW" -v docworker_pw="$DW_PW" -v compactor_pw="$CP_PW" \
--     -f deploy/postgres/roles.sql
--
-- Each tier then gets its own DATABASE_URL, e.g. postgres://linora_api_login:<api_pw>@db:5432/linora.
-- Migrations keep running as the owner. Dev and tests keep the single superuser from docker-compose.yml.

\set ON_ERROR_STOP on

SELECT format('CREATE ROLE %I NOLOGIN', g)
FROM unnest(ARRAY['linora_api', 'linora_realtime', 'linora_docworker', 'linora_compactor']) AS g
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = g)
\gexec

SELECT format('CREATE ROLE %I LOGIN IN ROLE %I', l, g)
FROM (VALUES ('linora_api_login', 'linora_api'), ('linora_realtime_login', 'linora_realtime'),
             ('linora_docworker_login', 'linora_docworker'), ('linora_compactor_login', 'linora_compactor')) AS v(l, g)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = l)
\gexec

ALTER ROLE linora_api_login       LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'api_pw';
ALTER ROLE linora_realtime_login  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'realtime_pw';
ALTER ROLE linora_docworker_login LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'docworker_pw';
ALTER ROLE linora_compactor_login LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'compactor_pw';

-- Connection budgets per login: size them to replicas x pool (realtime: 7 per instance, docs/architecture/realtime.md).
-- ALTER ROLE linora_realtime_login CONNECTION LIMIT 64;

REVOKE CONNECT ON DATABASE :"db" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"db" TO linora_api_login, linora_realtime_login, linora_docworker_login, linora_compactor_login;
