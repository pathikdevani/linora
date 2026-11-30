#!/usr/bin/env node
// SR-12 lint (security.md "SQL injection"): postgres.js `unsafe()` runs a raw SQL string, so it is banned in
// production code. Only the migration runner (applies reviewed migration files) and the test helper (creates
// and drops per-run databases and roles from generated names) may use it. Scans apps/*/src and packages/*/src.
// Usage: node packages/server-common/scripts/check-sql.mjs [repoRoot]   (exit 1 with file:line per violation)

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const ROOT = resolve(process.argv[2] ?? join(import.meta.dirname, '../../..'));
const ALLOWED = new Set(['packages/server-common/src/migrate.ts', 'packages/server-common/src/testing.ts']);
const PATTERN = /\bunsafe\s*\(/;
const EXT = /\.(ts|mts|cts|js|mjs|cjs)$/;

function* files(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) yield* files(p);
    else if (EXT.test(name)) yield p;
  }
}

const violations = [];
for (const group of ['apps', 'packages']) {
  let entries;
  try {
    entries = readdirSync(join(ROOT, group));
  } catch {
    continue;
  }
  for (const pkg of entries) {
    for (const f of files(join(ROOT, group, pkg, 'src'))) {
      const rel = relative(ROOT, f).split('\\').join('/');
      if (ALLOWED.has(rel)) continue;
      const lines = readFileSync(f, 'utf8').split('\n');
      lines.forEach((line, i) => {
        const code = line.replace(/\/\/.*$/, '');
        if (PATTERN.test(code)) violations.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
    }
  }
}
if (violations.length) {
  console.error(`check-sql: unsafe() is banned outside ${[...ALLOWED].join(', ')} (SR-12); use the sql\`...\` tagged template:\n  ${violations.join('\n  ')}`);
  process.exit(1);
}
console.log('check-sql: no unsafe() outside the migration runner and test helpers');
