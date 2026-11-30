-- 0001_init.sql: initial schema. Contract for every server tier (docs/architecture/persistence.md).
-- Written during the architecture phase; first executed and verified by Phase 0 (docs/platform/PLAN.md).
-- Owner after Phase 0: WP-C (API). Other tiers request changes through a new migration.
-- Write ownership per table (ADR 0021): realtime = page_ops, files.next_client_id, pages.head_seq/tail_*;
-- compactor = page_snapshots, page_snapshot_chunks, pages.snapshot_seq/node_count, compaction_leases;
-- API service = everything else.

CREATE EXTENSION IF NOT EXISTS citext;

CREATE TYPE project_role AS ENUM ('owner', 'editor', 'viewer');

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         citext NOT NULL UNIQUE,
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  password_hash text NOT NULL,                       -- argon2id PHC string
  created_at    timestamptz NOT NULL DEFAULT now(),
  disabled_at   timestamptz
);

CREATE TABLE sessions (
  token_hash   bytea PRIMARY KEY,                    -- sha256(cookie token)
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  csrf_secret  bytea NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  user_agent   text,
  ip           inet
);
CREATE INDEX sessions_user ON sessions (user_id);
CREATE INDEX sessions_expires ON sessions (expires_at);

CREATE TABLE api_tokens (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  token_hash   bytea NOT NULL UNIQUE,                -- sha256("linora_pat_...")
  scopes       text[] NOT NULL CHECK (scopes <@ ARRAY['files:read', 'files:write', 'projects:admin']),
  project_ids  uuid[] NOT NULL DEFAULT '{}',         -- empty = all of the user's projects
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  expires_at   timestamptz,
  revoked_at   timestamptz
);
CREATE INDEX api_tokens_user ON api_tokens (user_id);

CREATE TABLE projects (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

CREATE TABLE project_members (
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role       project_role NOT NULL,
  added_by   uuid REFERENCES users (id) ON DELETE SET NULL,
  added_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX project_members_user ON project_members (user_id);

CREATE TABLE files (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id     uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  name           text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  created_by     uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  deleted_at     timestamptz,
  next_client_id bigint NOT NULL DEFAULT 1 CHECK (next_client_id < 16777216)  -- 0 = system; reserved in blocks of 1024
);
CREATE INDEX files_project ON files (project_id) WHERE deleted_at IS NULL;

CREATE TABLE pages (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  file_id      uuid NOT NULL REFERENCES files (id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  sort_key     text COLLATE "C" NOT NULL,            -- fractional key, byte order
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  head_seq     bigint NOT NULL DEFAULT 0,            -- realtime owners update in batches (<= 1/s per page)
  snapshot_seq bigint NOT NULL DEFAULT 0,
  node_count   integer NOT NULL DEFAULT 1,           -- as of snapshot_seq
  tail_ops     integer NOT NULL DEFAULT 0,           -- ops since snapshot_seq (compaction trigger)
  tail_bytes   bigint NOT NULL DEFAULT 0,
  last_op_at   timestamptz
);
CREATE INDEX pages_file ON pages (file_id, sort_key) WHERE deleted_at IS NULL;
CREATE INDEX pages_compaction ON pages (tail_ops) WHERE deleted_at IS NULL AND tail_ops > 0;

-- Op journal: one row per accepted batch, appended with COPY by realtime room owners.
-- No foreign key (COPY throughput); rows of deleted pages are purged by the compactor's cleanup job.
CREATE TABLE page_ops (
  page_id       uuid NOT NULL,
  seq           bigint NOT NULL,
  client_id     bigint NOT NULL,
  client_seq    bigint NOT NULL,
  user_id       uuid NOT NULL,
  rules_version smallint NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  ops           bytea NOT NULL,                      -- accepted ops, codec.ts op-list encoding
  PRIMARY KEY (page_id, seq)
);
CREATE INDEX page_ops_client ON page_ops (page_id, client_id, client_seq);

CREATE TABLE page_snapshots (
  page_id       uuid NOT NULL REFERENCES pages (id) ON DELETE CASCADE,
  seq           bigint NOT NULL,
  format        smallint NOT NULL,                   -- snapshot format version
  codec         smallint NOT NULL,                   -- 1 = gzip
  rules_version smallint NOT NULL,
  node_count    integer NOT NULL,
  raw_bytes     bigint NOT NULL,
  stored_bytes  bigint NOT NULL,
  struct_bytes  bigint NOT NULL,
  blob_key      text,                                -- NULL = stored in page_snapshot_chunks
  content_hash  bytea NOT NULL,                      -- sha256 of canonical uncompressed snapshot
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (page_id, seq)
);

CREATE TABLE page_snapshot_chunks (
  page_id uuid NOT NULL,
  seq     bigint NOT NULL,
  part    smallint NOT NULL,                         -- 0 = snapshot, 1 = structure section
  idx     integer NOT NULL,
  data    bytea NOT NULL,                            -- <= 1 MiB of the gzip stream
  PRIMARY KEY (page_id, seq, part, idx),
  FOREIGN KEY (page_id, seq) REFERENCES page_snapshots (page_id, seq) ON DELETE CASCADE
);
ALTER TABLE page_snapshot_chunks ALTER COLUMN data SET STORAGE EXTERNAL;  -- already gzip: no TOAST compression

CREATE TABLE compaction_leases (
  page_id      uuid PRIMARY KEY REFERENCES pages (id) ON DELETE CASCADE,
  worker       text NOT NULL,
  leased_until timestamptz NOT NULL
);

CREATE TABLE audit_log (
  id         bigserial PRIMARY KEY,
  at         timestamptz NOT NULL DEFAULT now(),
  project_id uuid,                                   -- NULL for user-level events (tokens, logins)
  actor_id   uuid,
  action     text NOT NULL,                          -- member.add, member.role, member.remove, token.create, token.revoke, project.delete, file.delete, login.failed
  target     text,
  detail     jsonb NOT NULL DEFAULT '{}',
  ip         inet
);
CREATE INDEX audit_project ON audit_log (project_id, id DESC);
CREATE INDEX audit_actor ON audit_log (actor_id, id DESC);
