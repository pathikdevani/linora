// Test helpers for server tiers (import from '@linorahq/server-common/testing'; never from production code).
// ADR 0018: tests use a separate database per run, created from DATABASE_URL and dropped afterwards.

import { randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { createPool, type Sql } from './db.ts';
import { migrate, MIGRATIONS_DIR } from './migrate.ts';
import { S3BlobStore, type S3Config } from './blob/s3.ts';

export interface TestDatabase {
  name: string;
  url: string;
  sql: Sql;
  /**
   * LOGIN users that are members of the tier roles of migration 0002 (SR-07), for running a tier with least
   * privilege. Created on first call, dropped by drop(). Needs a DATABASE_URL user with CREATEROLE (dev: yes).
   */
  tierLogins(): Promise<Record<Tier, string>>;
  /** Closes the pool and drops the database (and its tier logins). */
  drop(): Promise<void>;
}

/** Group roles of db/migrations/0002_tier_roles.sql. */
export type Tier = 'api' | 'realtime' | 'docworker' | 'compactor';
export const TIERS: readonly Tier[] = ['api', 'realtime', 'docworker', 'compactor'];

let seq = 0;

/** LINORA_REQUIRE_DB=1 (CI and P3 gates): an unreachable database fails DB-backed tests instead of skipping them. */
export function requireDatabase(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const v = (env.LINORA_REQUIRE_DB ?? '').trim().toLowerCase();
  return v === '1' || v === 'true';
}

/**
 * Skips a test for an environment reason (a child tier did not start), except in strict mode (LINORA_REQUIRE_DB=1),
 * where the reason fails the test: a gate must never pass because a dependency crashed and its tests skipped.
 */
export function strictSkip(t: { skip(message?: string): void }, why: string): void {
  if (requireDatabase()) throw new Error(`strict mode (LINORA_REQUIRE_DB=1): ${why}`);
  t.skip(why);
}

export interface AvailabilityOptions {
  /** Strict mode (default: LINORA_REQUIRE_DB): throw instead of returning a skip reason. */
  strict?: boolean;
  /** Connection attempts before giving up (default 1, strict 3: a loaded machine can be slow, never flaky). */
  attempts?: number;
  /** Seconds per connection attempt (default 2, strict 5). */
  connectTimeoutS?: number;
}

/**
 * Why the database is unusable (for `test(..., { skip })`), or null when DATABASE_URL answers. Every package's
 * DB-backed tests call this once at module level, so strict mode (LINORA_REQUIRE_DB=1) turns a missing or
 * unreachable database into a failed test file, never into silently skipped tests (gates must not pass on skips).
 */
export async function databaseUnavailable(url: string | undefined = process.env.DATABASE_URL, opts: AvailabilityOptions = {}): Promise<string | null> {
  const strict = opts.strict ?? requireDatabase();
  const attempts = opts.attempts ?? (strict ? 3 : 1);
  const timeout = opts.connectTimeoutS ?? (strict ? 5 : 2);
  let why: string;
  if (!url) why = 'DATABASE_URL is not set (copy .env.example to .env and run `npm run db:up`)';
  else {
    why = '';
    for (let i = 0; i < attempts; i++) {
      const sql = postgres(url, { max: 1, connect_timeout: timeout, onnotice: false });
      try {
        await sql`select 1`;
        return null;
      } catch (err) {
        why = `Postgres not reachable at DATABASE_URL (${(err as Error).message}); run \`npm run db:up\``;
      } finally {
        await sql.end({ timeout: 1 });
      }
      if (i + 1 < attempts) await new Promise((r) => setTimeout(r, 500 * (i + 1)));
    }
  }
  if (strict) throw new Error(`LINORA_REQUIRE_DB=1: ${why} (DB-backed tests fail instead of skipping in strict mode)`);
  return why;
}

/** Creates linora_test_<pid>_<n> next to DATABASE_URL's database and applies all migrations to it. */
export async function createTestDatabase(opts: { url?: string; migrate?: boolean } = {}): Promise<TestDatabase> {
  const base = opts.url ?? process.env.DATABASE_URL;
  if (!base) throw new Error('DATABASE_URL is not set');
  const name = `linora_test_${process.pid}_${seq++}`;
  const admin = postgres(base, { max: 1, onnotice: false });
  try {
    await admin.unsafe(`create database ${name}`);
  } finally {
    await admin.end({ timeout: 5 });
  }
  const u = new URL(base);
  u.pathname = `/${name}`;
  const url = u.toString();
  const sql = createPool({ url, name: 'test', max: 4 });
  if (opts.migrate !== false) await migrate(sql, MIGRATIONS_DIR);
  let logins: Record<Tier, string> | null = null;
  const loginNames: string[] = [];
  return {
    name,
    url,
    sql,
    async tierLogins() {
      if (logins) return logins;
      const out = {} as Record<Tier, string>;
      for (const tier of TIERS) {
        const role = `${name}_${tier}`;
        const pw = randomBytes(18).toString('base64url');
        // identifiers are generated here (name + fixed tier); the password is base64url: no quoting issues
        await sql.unsafe(`create role ${role} login password '${pw}' in role linora_${tier}`);
        loginNames.push(role);
        const u2 = new URL(url);
        u2.username = role;
        u2.password = pw;
        out[tier] = u2.toString();
      }
      return (logins = out);
    },
    async drop() {
      await sql.end({ timeout: 5 });
      const a = postgres(base, { max: 1, onnotice: false });
      try {
        await a.unsafe(`drop database if exists ${name} with (force)`);
        for (const role of loginNames) await a.unsafe(`drop role if exists ${role}`);
      } finally {
        await a.end({ timeout: 5 });
      }
    },
  };
}

// ---------------------------------------------------------------- S3 (ADR 0308)

/** LINORA_REQUIRE_S3=1 (CI): S3-backed tests fail instead of skipping when the store is not configured or down. */
export function requireS3(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const v = (env.LINORA_REQUIRE_S3 ?? '').trim().toLowerCase();
  return v === '1' || v === 'true';
}

/** S3 settings for tests from LINORA_S3_ENDPOINT / LINORA_S3_ACCESS_KEY_ID / LINORA_S3_SECRET_ACCESS_KEY (bucket set per run). */
export function testS3Config(env: Readonly<Record<string, string | undefined>> = process.env): Omit<S3Config, 'bucket'> | null {
  const endpoint = env.LINORA_S3_ENDPOINT?.trim();
  const accessKeyId = env.LINORA_S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.LINORA_S3_SECRET_ACCESS_KEY?.trim();
  if (!endpoint || !accessKeyId || !secretAccessKey) return null;
  return { endpoint, region: env.LINORA_S3_REGION?.trim() || 'us-east-1', credentials: { accessKeyId, secretAccessKey }, forcePathStyle: (env.LINORA_S3_FORCE_PATH_STYLE ?? '1') !== '0' };
}

let bucketSeq = 0;

export interface TestBucket {
  store: S3BlobStore;
  config: S3Config;
  /** Deletes every object and the bucket. */
  drop(): Promise<void>;
}

/** Why S3 tests cannot run (skip reason), or null. Strict mode throws instead. */
export async function s3Unavailable(): Promise<string | null> {
  const cfg = testS3Config();
  let why: string | null = null;
  if (!cfg) why = 'LINORA_S3_ENDPOINT / LINORA_S3_ACCESS_KEY_ID / LINORA_S3_SECRET_ACCESS_KEY not set (npm run s3:up, then export them)';
  else {
    const probe = new S3BlobStore({ ...cfg, bucket: 'linora-probe', maxAttempts: 1, timeoutMs: 3000 });
    try {
      await probe.list().catch((err: Error) => {
        // a missing probe bucket still proves the store answers and accepts our signature
        if (!/NoSuchBucket/.test(err.message)) throw err;
      });
    } catch (err) {
      why = `S3 not reachable at ${cfg.endpoint} (${(err as Error).message})`;
    } finally {
      probe.close();
    }
  }
  if (why && requireS3()) throw new Error(`LINORA_REQUIRE_S3=1: ${why}`);
  return why;
}

/** A fresh bucket per test file (like createTestDatabase). */
export async function createTestBucket(over: Partial<S3Config> = {}): Promise<TestBucket> {
  const base = testS3Config();
  if (!base) throw new Error('S3 test settings missing');
  const config: S3Config = { ...base, bucket: `linora-test-${process.pid}-${bucketSeq++}-${randomBytes(3).toString('hex')}`, ...over };
  const store = new S3BlobStore(config);
  await store.ensureBucket();
  return {
    store,
    config,
    async drop() {
      for (let i = 0; i < 100; i++) {
        const keys = await store.list();
        if (!keys.length) break;
        for (const k of keys) await store.remove(k);
      }
      await store.deleteBucket();
      store.close();
    },
  };
}
