// LINORA_REQUIRE_DB strict mode: an unreachable database fails DB-backed tests instead of skipping them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { databaseUnavailable, requireDatabase } from '../src/testing.ts';

const DEAD = 'postgres://linora:linora@127.0.0.1:9/linora'; // discard port: nothing listens

test('without strict mode an unreachable database is a skip reason', async () => {
  const why = await databaseUnavailable(DEAD, { strict: false, connectTimeoutS: 1 });
  assert.match(why ?? '', /not reachable/);
  assert.match((await databaseUnavailable('', { strict: false })) ?? '', /DATABASE_URL is not set/);
});

test('strict mode throws (after retrying) for an unreachable or missing database', async () => {
  const t0 = performance.now();
  await assert.rejects(databaseUnavailable(DEAD, { strict: true, attempts: 2, connectTimeoutS: 1 }), /LINORA_REQUIRE_DB=1: Postgres not reachable/);
  assert.ok(performance.now() - t0 >= 400, 'retried with a pause');
  await assert.rejects(databaseUnavailable('', { strict: true }), /LINORA_REQUIRE_DB=1: DATABASE_URL is not set/);
  assert.equal(requireDatabase({ LINORA_REQUIRE_DB: '1' }), true);
  assert.equal(requireDatabase({ LINORA_REQUIRE_DB: 'true' }), true);
  assert.equal(requireDatabase({}), false);
});

test('a DB-backed test file fails (not skips) under LINORA_REQUIRE_DB=1 when Postgres is down', () => {
  const dir = mkdtempSync(join(tmpdir(), 'linora-strict-'));
  const file = join(dir, 'db.test.ts');
  const helper = new URL('../src/testing.ts', import.meta.url).pathname;
  writeFileSync(file, `import { test } from 'node:test';\nimport { databaseUnavailable } from ${JSON.stringify(helper)};\nconst skip = await databaseUnavailable();\ntest('needs the db', { skip: skip ?? false }, () => {});\n`);
  const run = (env: Record<string, string>) => {
    const e: Record<string, string | undefined> = { ...process.env, DATABASE_URL: DEAD, ...env };
    delete e.NODE_TEST_CONTEXT; // a nested runner would otherwise report to ours instead of stdout
    return spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], { encoding: 'utf8', env: e });
  };
  const lax = run({ LINORA_REQUIRE_DB: '' });
  assert.equal(lax.status, 0, lax.stdout + lax.stderr);
  assert.match(lax.stdout, /# skipped 1/);
  const strict = run({ LINORA_REQUIRE_DB: '1' });
  assert.notEqual(strict.status, 0, 'the gate fails');
  assert.match(strict.stdout + strict.stderr, /LINORA_REQUIRE_DB=1/);
  assert.doesNotMatch(strict.stdout, /# skipped 1/);
});

test('strictSkip: a skip for an environment reason fails in strict mode', async () => {
  const { strictSkip } = await import('../src/testing.ts');
  const prev = process.env.LINORA_REQUIRE_DB;
  const seen: string[] = [];
  try {
    delete process.env.LINORA_REQUIRE_DB;
    strictSkip({ skip: (m) => void seen.push(m ?? '') }, 'realtime did not start');
    assert.deepEqual(seen, ['realtime did not start']);
    process.env.LINORA_REQUIRE_DB = '1';
    assert.throws(() => strictSkip({ skip: () => assert.fail('must not skip') }, 'realtime did not start'), /strict mode \(LINORA_REQUIRE_DB=1\): realtime did not start/);
  } finally {
    if (prev === undefined) delete process.env.LINORA_REQUIRE_DB;
    else process.env.LINORA_REQUIRE_DB = prev;
  }
});
