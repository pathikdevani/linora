// SR-12: the unsafe() lint passes on the repo and catches a violation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve(import.meta.dirname, '../scripts/check-sql.mjs');

test('the repo has no unsafe() outside the migration runner and test helpers', () => {
  assert.match(execFileSync(process.execPath, [SCRIPT], { encoding: 'utf8' }), /no unsafe\(\)/);
});

test('a raw unsafe() call in production code fails the check with file:line', () => {
  const root = mkdtempSync(join(tmpdir(), 'linora-checksql-'));
  mkdirSync(join(root, 'apps/evil/src'), { recursive: true });
  writeFileSync(join(root, 'apps/evil/src/x.ts'), "// unsafe( in a comment is fine\nconst r = await sql.unsafe(`select * from users where email = '${email}'`);\n");
  mkdirSync(join(root, 'packages/server-common/src'), { recursive: true });
  writeFileSync(join(root, 'packages/server-common/src/migrate.ts'), 'await tx.unsafe(m.sql);\n');
  const r = spawnSync(process.execPath, [SCRIPT, root], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /apps\/evil\/src\/x\.ts:2:/);
  assert.doesNotMatch(r.stderr, /migrate\.ts:\d|x\.ts:1:/, 'allow-listed files and comments are not reported');
});
