-- 0002_tier_roles.sql: least-privilege Postgres roles per tier (SR-07, ADR 0310).
-- Group roles (NOLOGIN) carry the privileges; ops creates one LOGIN user per tier that is a member
-- (deploy/postgres/roles.sql, passwords from the secret store) and gives each process its own DATABASE_URL.
-- The migrator (table owner) needs CREATEROLE, or ops creates these four roles before migrating.
-- Column grants enforce the write ownership of ADR 0021:
--   realtime  = page_ops (append), files.next_client_id, pages.head_seq/tail_*/last_op_at
--   compactor = page_snapshots, page_snapshot_chunks, compaction_leases, pages.snapshot_seq/node_count/tail_*,
--               retention deletes of page_ops, cleanup of expired sessions
--   docworker = read only
--   api       = everything else (accounts, sessions, tokens, projects, members, files, pages metadata, audit,
--               the seq-0 empty snapshot of a new page, ADR 0305)
-- Every later migration that adds a table must grant it here-style in the same file.

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['linora_api', 'linora_realtime', 'linora_docworker', 'linora_compactor'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      BEGIN
        EXECUTE format('CREATE ROLE %I NOLOGIN', r);
      EXCEPTION WHEN duplicate_object OR unique_violation THEN
        NULL;  -- created concurrently by another database's migration (roles are cluster-wide)
      END;
    END IF;
  END LOOP;
END
$$;

GRANT USAGE ON SCHEMA public TO linora_api, linora_realtime, linora_docworker, linora_compactor;

-- api
GRANT SELECT, INSERT ON users TO linora_api;
GRANT UPDATE (name, password_hash, disabled_at) ON users TO linora_api;
GRANT SELECT, INSERT, DELETE ON sessions TO linora_api;
GRANT UPDATE (last_seen_at, expires_at) ON sessions TO linora_api;
GRANT SELECT, INSERT ON api_tokens TO linora_api;
GRANT UPDATE (last_used_at, revoked_at) ON api_tokens TO linora_api;
GRANT SELECT, INSERT ON projects TO linora_api;
GRANT UPDATE (name, updated_at, deleted_at) ON projects TO linora_api;
GRANT SELECT, INSERT, DELETE ON project_members TO linora_api;
GRANT UPDATE (role) ON project_members TO linora_api;
GRANT SELECT, INSERT ON files TO linora_api;
GRANT UPDATE (name, updated_at, deleted_at) ON files TO linora_api;
GRANT SELECT, INSERT ON pages TO linora_api;
GRANT UPDATE (name, sort_key, updated_at, deleted_at) ON pages TO linora_api;
GRANT SELECT, INSERT ON page_snapshots, page_snapshot_chunks TO linora_api;
GRANT SELECT, INSERT ON audit_log TO linora_api;
GRANT USAGE ON SEQUENCE audit_log_id_seq TO linora_api;

-- realtime
GRANT SELECT ON pages, files, projects, project_members, page_snapshots, page_snapshot_chunks TO linora_realtime;
GRANT SELECT, INSERT ON page_ops TO linora_realtime;
GRANT UPDATE (head_seq, tail_ops, tail_bytes, last_op_at) ON pages TO linora_realtime;
GRANT UPDATE (next_client_id) ON files TO linora_realtime;

-- doc workers (queries): read only
GRANT SELECT ON pages, files, page_snapshots, page_snapshot_chunks, page_ops TO linora_docworker;

-- compactor
GRANT SELECT ON pages, files, page_ops TO linora_compactor;
GRANT SELECT, INSERT, DELETE ON page_snapshots, page_snapshot_chunks TO linora_compactor;
GRANT SELECT, INSERT, UPDATE, DELETE ON compaction_leases TO linora_compactor;
GRANT UPDATE (snapshot_seq, node_count, tail_ops, tail_bytes) ON pages TO linora_compactor;
GRANT DELETE ON page_ops TO linora_compactor;
GRANT SELECT (token_hash, expires_at), DELETE ON sessions TO linora_compactor;
