// Needs Postgres (`npm run db:up`); skipped with a reason when DATABASE_URL does not answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate, MIGRATIONS_DIR, readMigrations } from '../src/migrate.ts';
import { createTestDatabase, databaseUnavailable } from '../src/testing.ts';

const skip = (await databaseUnavailable()) ?? false;

const TABLES = ['api_rate_buckets', 'api_tokens', 'audit_log', 'compaction_leases', 'files', 'page_ops', 'page_snapshot_chunks', 'page_snapshots', 'pages', 'project_members', 'projects', 'schema_migrations', 'sessions', 'users'];

test('migration files are well named and ordered', () => {
  const m = readMigrations();
  assert.ok(m.length >= 1);
  assert.equal(m[0].file, '0001_init.sql');
});

test('0001_init applies on a fresh database and re-running is a no-op', { skip }, async () => {
  const db = await createTestDatabase({ migrate: false });
  try {
    const first = await migrate(db.sql);
    assert.deepEqual(first.applied, readMigrations().map((m) => m.file));
    const rows = await db.sql<{ table_name: string }[]>`select table_name from information_schema.tables where table_schema = 'public' order by table_name`;
    assert.deepEqual(rows.map((r) => r.table_name), TABLES);
    const [role] = await db.sql<{ n: number }[]>`select count(*)::int as n from pg_enum e join pg_type t on t.oid = e.enumtypid where t.typname = 'project_role'`;
    assert.equal(role.n, 3);
    const second = await migrate(db.sql);
    assert.deepEqual(second.applied, []);
    assert.equal(second.alreadyApplied.length, first.applied.length);
  } finally {
    await db.drop();
  }
});

test('an applied migration that was edited is refused', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linora-mig-'));
  const db = await createTestDatabase({ migrate: false });
  try {
    cpSync(MIGRATIONS_DIR, dir, { recursive: true });
    await migrate(db.sql, dir);
    appendFileSync(join(dir, '0001_init.sql'), '\n-- edited\n');
    await assert.rejects(migrate(db.sql, dir), /checksum mismatch/);
  } finally {
    await db.drop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent runners apply each migration once', { skip }, async () => {
  const db = await createTestDatabase({ migrate: false });
  try {
    const [a, b] = await Promise.all([migrate(db.sql), migrate(db.sql)]);
    assert.equal(a.applied.length + b.applied.length, readMigrations().length);
  } finally {
    await db.drop();
  }
});
