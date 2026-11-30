#!/usr/bin/env node
// deploy/build.mjs: compiles the server tiers to plain JS (ADR 0902). `npm run build:server`.
//
// Production Node then never loads its TypeScript stripper, which costs ~25 MB RSS per process and per worker
// thread (docs/ops/build.md has the measurements). Output, mirroring the repo layout:
//   dist/<workspace>/src/**.js       every src/ dir listed in tsconfig.build.json (tsc 7, emit only)
//   dist/<workspace>/package.json    the source manifest with "exports" pointing at .js, no scripts/devDeps
//   dist/node_modules/@linorahq/<name>     relative links to dist/<workspace>, shadowing the repo's links to src/
//   dist/db/migrations, dist/packages/doc/assets/fonts   runtime files read relative to a module
// Third-party packages resolve from the nearest node_modules above dist/ (the repo's, or the image's /app).
// Run a server with `node dist/apps/api/src/main.js` (root `start:*` scripts). Zero dependencies.

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { scanImports } from '../tools/check-deps.mjs';

const root = resolve(import.meta.dirname, '..');
const dist = join(root, 'dist');
const started = performance.now();

/** Runtime files that modules read by path (not by import), copied next to the compiled code. */
const RUNTIME_FILES = ['db/migrations', 'packages/doc/assets/fonts'];

const fail = (msg) => {
  process.stderr.write(`build:server: ${msg}\n`);
  process.exit(1);
};

// tsconfig.build.json is JSONC; its comments are whole lines.
const tsconfig = JSON.parse(readFileSync(join(root, 'tsconfig.build.json'), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
const workspaces = tsconfig.include.map((p) => p.replace(/\/src$/, ''));

// 1. Compile.
rmSync(dist, { recursive: true, force: true });
const tsc = spawnSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', join(root, 'tsconfig.build.json')], { stdio: 'inherit' });
if (tsc.status !== 0) fail(`tsc exited with ${tsc.status ?? tsc.signal}`);

function* jsFiles(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* jsFiles(p);
    else if (name.endsWith('.js')) yield p;
  }
}

// 2. Worker entry points are URLs, not imports, so tsc leaves `new URL('./x.ts', import.meta.url)` alone.
const WORKER_URL = /new URL\((['"`])(\.\.?\/[^'"`\n]+?)\.ts\1(\s*,\s*import\.meta\.url\s*\))/g;
let files = 0;
let bytes = 0;
const problems = [];
for (const ws of workspaces) {
  for (const file of jsFiles(join(dist, ws, 'src'))) {
    let src = readFileSync(file, 'utf8');
    const rewritten = src.replace(WORKER_URL, (_m, q, path, tail) => {
      if (!existsSync(resolve(dirname(file), `${path}.js`))) problems.push(`${relative(dist, file)}: worker URL ${path}.ts has no compiled ${path}.js`);
      return `new URL(${q}${path}.js${q}${tail}`;
    });
    if (rewritten !== src) writeFileSync(file, (src = rewritten));
    files++;
    bytes += Buffer.byteLength(src);
    // 3. Every relative import must exist and nothing may still point at TypeScript.
    for (const { spec, line } of scanImports(src)) {
      if (/\.[cm]?tsx?$/.test(spec)) problems.push(`${relative(dist, file)}:${line}: "${spec}" still imports TypeScript`);
      else if (spec.startsWith('.') && !existsSync(resolve(dirname(file), spec))) problems.push(`${relative(dist, file)}:${line}: "${spec}" does not exist in dist`);
    }
    for (const m of src.matchAll(/new (?:URL|Worker)\(\s*(['"`])([^'"`\n]+\.ts)\1/g)) problems.push(`${relative(dist, file)}: "${m[2]}" is a .ts path at runtime`);
  }
}

// 4. Manifests: exports -> .js, keep only what Node needs at runtime.
const toJs = (target) => (typeof target === 'string' ? target.replace(/^(\.\/src\/.*)\.ts$/, '$1.js') : target);
const names = [];
for (const ws of workspaces) {
  const pkg = JSON.parse(readFileSync(join(root, ws, 'package.json'), 'utf8'));
  const exportsMap = typeof pkg.exports === 'string' ? { '.': pkg.exports } : (pkg.exports ?? {});
  const exports = {};
  for (const [key, target] of Object.entries(exportsMap)) {
    if (typeof target !== 'string') fail(`${ws}/package.json: export "${key}" is not a plain path; teach deploy/build.mjs about conditions first`);
    exports[key] = toJs(target);
    const path = exports[key].replace(/\*$/, '');
    if (!existsSync(join(dist, ws, path)) && !RUNTIME_FILES.some((f) => join(ws, path).startsWith(f))) problems.push(`${ws}/package.json: export "${key}" -> ${exports[key]} is missing from dist`);
  }
  const out = { name: pkg.name, version: pkg.version, private: true, type: 'module', exports };
  if (pkg.dependencies) out.dependencies = pkg.dependencies;
  writeFileSync(join(dist, ws, 'package.json'), `${JSON.stringify(out, null, 2)}\n`);
  names.push([pkg.name, ws]);
}

// 5. Runtime files, the @linorahq links and a root manifest (ESM for anything at the top).
for (const f of RUNTIME_FILES) cpSync(join(root, f), join(dist, f), { recursive: true });
for (const [name, ws] of names) {
  const link = join(dist, 'node_modules', name);
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(relative(dirname(link), join(dist, ws)), link, 'dir');
}
writeFileSync(join(dist, 'package.json'), `${JSON.stringify({ name: 'linora-dist', private: true, type: 'module' }, null, 2)}\n`);

if (problems.length) fail(`${problems.length} problem(s):\n  ${problems.join('\n  ')}`);
const ms = Math.round(performance.now() - started);
process.stdout.write(`build:server: ${files} files, ${(bytes / 1024).toFixed(0)} KiB JS in dist/ (${workspaces.length} workspaces, ${ms} ms)\n`);
