import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkRepo, scanImports, stripComments, RULES } from './check-deps.mjs';

test('scanImports finds every import form and type-only clauses', () => {
  const src = `
    import a from './a.ts';
    import type { B } from '@linorahq/sync-client';
    import { type C, type D } from '@linorahq/sync-client';
    import { E, type F } from '@linorahq/doc';
    import * as G from "node:fs";
    export { H } from './h.ts';
    export * from './i.ts';
    import './style.css';
    const j = await import('./j.ts');
    // import x from 'commented';
    /* import y from 'block'; */
    const s = 'http://example.com'; import k from 'k';
  `;
  const got = scanImports(src).map((i) => `${i.spec}${i.typeOnly ? ' (type)' : ''}`).sort();
  assert.deepEqual(got, ['./a.ts', './h.ts', './i.ts', './j.ts', './style.css', '@linorahq/doc', '@linorahq/sync-client (type)', '@linorahq/sync-client (type)', 'k', 'node:fs'].sort());
});

test('stripComments keeps strings and line numbers', () => {
  const out = stripComments("a // c\n'//x' /* y\n z */ b");
  assert.equal(out.split('\n').length, 3);
  assert.ok(out.includes("'//x'"));
  assert.ok(!out.includes('y'));
});

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'linora-deps-'));
  const pkgs = { 'package.json': JSON.stringify({ name: 'root', devDependencies: { vite: '1' } }) };
  for (const [name, r] of Object.entries(RULES)) {
    const exports = name === '@linorahq/doc' ? { '.': './src/index.ts', './scan': './src/scan.ts', './json': './src/json.ts' } : { '.': './src/index.ts' };
    const deps = name === '@linorahq/realtime' ? { dependencies: { 'uWebSockets.js': 'x' } } : {};
    pkgs[`${r.dir}/package.json`] = JSON.stringify({ name, exports, ...deps });
    pkgs[`${r.dir}/src/index.ts`] = 'export {};\n';
  }
  for (const [p, c] of Object.entries({ ...pkgs, ...files })) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  }
  return root;
}

test('a clean tree passes', () => {
  const root = fixture({
    'packages/doc/src/scan.ts': "import { ROOT_ID } from '@linorahq/shared';\nimport { x } from './index.ts';\n",
    'packages/editor/src/a.ts': "import type { DocSession } from '@linorahq/sync-client';\nimport { y } from '@linorahq/engine';\n",
    'apps/realtime/src/a.ts': "import uWS from 'uWebSockets.js';\nimport { scanBatch } from '@linorahq/doc/scan';\nimport { readFileSync } from 'node:fs';\nimport { createPool } from '@linorahq/server-common';\n",
    'apps/web/vite.config.ts': "import { defineConfig } from 'vite';\nimport { fileURLToPath } from 'node:url';\n",
    'packages/doc/test/a.test.ts': "import { test } from 'node:test';\n",
  });
  try {
    assert.deepEqual(checkRepo(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('violations are reported', () => {
  const root = fixture({
    'packages/doc/src/bad.ts': "import { x } from '@linorahq/engine';\nimport { readFileSync } from 'node:fs';\nimport { y } from './index';\nimport { z } from '../../engine/src/index.ts';\n",
    'packages/editor/src/bad.ts': "import { SyncClient } from '@linorahq/sync-client';\n",
    'apps/realtime/src/bad.ts': "import { createDoc } from '@linorahq/doc';\nimport { j } from '@linorahq/doc/json';\nimport fs from 'fs';\n",
    'apps/api/src/bad.ts': "import { scanBatch } from '@linorahq/doc/scan';\nimport express from 'express';\n",
    'apps/mcp/src/bad.ts': "import { k } from '@linorahq/doc/keys';\nimport { log } from '@linorahq/server-common';\n",
    'apps/extra/package.json': JSON.stringify({ name: '@linorahq/extra' }),
  });
  try {
    const v = checkRepo(root).join('\n');
    assert.match(v, /packages\/doc\/src\/bad\.ts:1: @linorahq\/doc may not import @linorahq\/engine/);
    assert.match(v, /packages\/doc\/src\/bad\.ts:2: @linorahq\/doc runs without Node/);
    assert.match(v, /bad\.ts:3: relative import ".\/index" needs an explicit extension/);
    assert.match(v, /bad\.ts:4: relative import "..\/..\/engine\/src\/index.ts" leaves packages\/doc/);
    assert.match(v, /editor\/src\/bad\.ts:1: @linorahq\/editor may import @linorahq\/sync-client for types only/);
    assert.match(v, /realtime\/src\/bad\.ts:1: @linorahq\/realtime may import only @linorahq\/doc\/scan, @linorahq\/doc\/struct-index, @linorahq\/doc\/structure \(got "@linorahq\/doc"\)/);
    assert.match(v, /realtime\/src\/bad\.ts:2: @linorahq\/realtime may import only/);
    assert.match(v, /realtime\/src\/bad\.ts:3: use "node:fs"/);
    assert.match(v, /api\/src\/bad\.ts:1: @linorahq\/api may import only @linorahq\/doc\/json/);
    assert.match(v, /api\/src\/bad\.ts:2: "express" is not declared in apps\/api\/package.json/);
    assert.match(v, /mcp\/src\/bad\.ts:1: "@linorahq\/doc\/keys" is not in @linorahq\/doc's package.json "exports"/);
    assert.match(v, /mcp\/src\/bad\.ts:2: @linorahq\/mcp may import only @linorahq\/server-common\/testing \(got "@linorahq\/server-common"\)/);
    assert.match(v, /apps\/extra: workspace has no rules/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lockfile entries must come from the registry with sha512 integrity (SR-22)', () => {
  const ok = { resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz', integrity: 'sha512-x' };
  const root = fixture({
    'package-lock.json': JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': {},
        'apps/api': {},
        'node_modules/@linorahq/api': { link: true, resolved: 'apps/api' },
        'node_modules/a': ok,
        'node_modules/a/node_modules/inner': { inBundle: true },
        'node_modules/uWebSockets.js': { resolved: 'https://github.com/uNetworking/uWebSockets.js/archive/refs/tags/v20.69.0.tar.gz', integrity: 'sha512-y' },
        'node_modules/git-dep': { resolved: 'git+ssh://git@github.com/x/y.git#abc', integrity: 'sha512-z' },
        'node_modules/no-hash': { resolved: 'https://registry.npmjs.org/no-hash/-/no-hash-1.0.0.tgz', integrity: 'sha1-old' },
      },
    }),
  });
  try {
    const v = checkRepo(root);
    assert.equal(v.length, 2, v.join('\n'));
    assert.match(v[0], /node_modules\/git-dep must resolve from https:\/\/registry\.npmjs\.org\//);
    assert.match(v[1], /node_modules\/no-hash has no sha512 integrity/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the repository passes', () => {
  assert.deepEqual(checkRepo(join(import.meta.dirname, '..')), []);
});
