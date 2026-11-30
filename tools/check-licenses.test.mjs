// tools/check-licenses.mjs (ADR 0907): the licence gate over package-lock.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkLockfile, judge } from './check-licenses.mjs';

test('allowed licences and SPDX expressions pass', () => {
  for (const l of ['MIT', 'ISC', 'Apache-2.0', 'MPL-2.0', 'BSD-3-Clause', 'Unlicense', '0BSD', '(MIT OR Apache-2.0)', 'MIT AND ISC', '(MIT OR GPL-3.0-only)', 'Apache-2.0 WITH LLVM-exception', { type: 'MIT' }]) {
    assert.equal(judge(l), 'ok', JSON.stringify(l));
  }
});

test('copyleft, proprietary, missing and unknown licences fail', () => {
  assert.match(judge('GPL-3.0-only'), /^copyleft/);
  assert.match(judge('AGPL-3.0-or-later'), /^copyleft/);
  assert.match(judge('LGPL-2.1'), /^copyleft/);
  assert.match(judge('GPL-2.0+'), /^copyleft/);
  assert.match(judge('(MIT AND GPL-3.0-only)'), /^copyleft/, 'AND needs every part');
  assert.match(judge('SSPL-1.0'), /^copyleft/);
  assert.match(judge('UNLICENSED'), /proprietary/);
  assert.match(judge('SEE LICENSE IN LICENSE.md'), /custom licence file/);
  assert.match(judge(undefined), /no licence declared/);
  assert.match(judge(''), /no licence declared/);
  assert.match(judge('WTFPL'), /not on the allow-list/);
});

test('lockfile scan skips the root, workspaces and links, and names offenders by path', () => {
  const rows = checkLockfile({
    packages: {
      '': { name: 'root' },
      'apps/api': { name: '@linorahq/api' },
      'node_modules/@linorahq/api': { resolved: 'apps/api', link: true },
      'node_modules/a': { version: '1.0.0', license: 'MIT' },
      'node_modules/a/node_modules/b': { version: '2.0.0', license: 'GPL-3.0' },
      'node_modules/c': { version: '3.0.0' },
    },
  });
  assert.deepEqual(rows.map((r) => [r.id, r.verdict === 'ok']), [['a@1.0.0', true], ['b@2.0.0', false], ['c@3.0.0', false]]);
});

test('the CLI fails on a bad lockfile and passes on the repo lockfile', () => {
  const script = join(import.meta.dirname, 'check-licenses.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'licenses-'));
  const bad = join(dir, 'package-lock.json');
  writeFileSync(bad, JSON.stringify({ packages: { 'node_modules/x': { version: '1.0.0', license: 'AGPL-3.0' } } }));
  const fail = spawnSync(process.execPath, [script, bad], { encoding: 'utf8' });
  assert.equal(fail.status, 1);
  assert.match(fail.stderr, /x@1\.0\.0 \(node_modules\/x\): copyleft licence AGPL-3\.0/);
  const ok = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /packages ok/);
});
