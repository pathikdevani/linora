// Plain-SQL migration runner (ADR 0009/0010): applies db/migrations/NNNN_name.sql in order, each in its
// own transaction, recorded in schema_migrations with a SHA-256 checksum. An applied file that changed
// is an error (CONTRIBUTING: new schema changes are new files). Concurrent runners serialize on an
// advisory lock. CLI: `npm run db:migrate` (needs DATABASE_URL, e.g. from .env).

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createPool, type Sql } from './db.ts';
import { createLogger, type Logger } from './log.ts';
import { envReader } from './config.ts';

/** Repo migrations directory (db/migrations). */
export const MIGRATIONS_DIR = resolve(import.meta.dirname, '../../../db/migrations');
const FILE_RE = /^(\d{4})_([a-z0-9_]+)\.sql$/;
/** pg_advisory_xact_lock key shared by every runner (a fixed value; changing it would let two versions run at once). */
const LOCK_KEY = 0x63666d67;

export interface Migration {
  version: string;
  name: string;
  file: string;
  sql: string;
  checksum: string;
}

export function readMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  const out: Migration[] = [];
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith('.sql')) continue;
    const m = FILE_RE.exec(file);
    if (!m) throw new Error(`migration file "${file}" must be named NNNN_lower_snake.sql`);
    if (out.some((x) => x.version === m[1])) throw new Error(`duplicate migration version ${m[1]}`);
    const sql = readFileSync(join(dir, file), 'utf8');
    out.push({ version: m[1], name: m[2], file, sql, checksum: createHash('sha256').update(sql).digest('hex') });
  }
  return out;
}

export interface MigrateResult {
  applied: string[];
  alreadyApplied: string[];
}

export async function migrate(sql: Sql, dir: string = MIGRATIONS_DIR, log?: Logger): Promise<MigrateResult> {
  const migrations = readMigrations(dir);
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(${LOCK_KEY})`;
    await tx`create table if not exists schema_migrations (
      version    text primary key,
      name       text not null,
      checksum   text not null,
      applied_at timestamptz not null default now()
    )`;
  });
  const result: MigrateResult = { applied: [], alreadyApplied: [] };
  for (const m of migrations) {
    const done = await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${LOCK_KEY})`;
      const [row] = await tx<{ checksum: string }[]>`select checksum from schema_migrations where version = ${m.version}`;
      if (row) {
        if (row.checksum !== m.checksum) throw new Error(`migration ${m.file} was edited after it was applied (checksum mismatch); add a new migration instead`);
        return true;
      }
      const t0 = performance.now();
      await tx.unsafe(m.sql);
      await tx`insert into schema_migrations (version, name, checksum) values (${m.version}, ${m.name}, ${m.checksum})`;
      log?.info('migration applied', { file: m.file, ms: Math.round(performance.now() - t0) });
      return false;
    });
    (done ? result.alreadyApplied : result.applied).push(m.file);
  }
  return result;
}

if (import.meta.main) {
  const log = createLogger({ name: 'migrate' });
  const env = envReader();
  const url = env.required('DATABASE_URL');
  env.done();
  const sql = createPool({ url, name: 'migrate', max: 1, log });
  try {
    const r = await migrate(sql, MIGRATIONS_DIR, log);
    log.info('migrations complete', { applied: r.applied, alreadyApplied: r.alreadyApplied.length });
  } catch (err) {
    log.error('migration failed', { err });
    process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 5 });
  }
}
