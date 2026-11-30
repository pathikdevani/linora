#!/usr/bin/env node
// tools/check-deps.mjs: enforces docs/decisions/0002-layering-and-dependency-rules.md. Zero dependencies.
// Run by `npm run check`. Exit code 1 and one line per violation when a rule is broken.
//
// Checks, per workspace package:
//  1. @linorahq/* imports follow the ADR 0002 table, including "only" edges (allow-list of exported entry
//     subpaths, which must exist in the target's package.json "exports") and "types only" edges.
//  2. Relative imports stay inside the package and carry a file extension (legacy web files exempt).
//  3. Node builtins (node:*) only in Node packages, tests, benches and tool configs; always with "node:".
//  4. Third-party imports are declared in the package's package.json (tests/configs may use root devDependencies).
//  5. Every workspace under packages/ and apps/ has rules here (new packages must be added deliberately).
//  6. uWebSockets.js (prebuilt binaries from GitHub, not npm) stays pinned to an exact release tarball
//     with a lockfile integrity hash, which `npm ci` verifies.
//  7. Every other installed package in package-lock.json resolves from https://registry.npmjs.org/ with a
//     sha512 integrity hash (SR-22), so `npm ci` fails closed on any changed tarball.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';

/** ADR 0002 table. `only`: allowed subpaths (`@linorahq/doc/scan`); `typesOnly`: `import type` only. */
export const RULES = {
  '@linorahq/shared': { dir: 'shared', runtime: 'neutral', allow: [] },
  '@linorahq/doc': { dir: 'packages/doc', runtime: 'neutral', allow: ['@linorahq/shared'] },
  '@linorahq/sync-client': { dir: 'packages/sync-client', runtime: 'neutral', allow: ['@linorahq/shared', '@linorahq/doc'] },
  '@linorahq/engine': { dir: 'packages/engine', runtime: 'dom', allow: ['@linorahq/shared', '@linorahq/doc'] },
  '@linorahq/editor': { dir: 'packages/editor', runtime: 'dom', allow: ['@linorahq/shared', '@linorahq/doc', '@linorahq/engine', { pkg: '@linorahq/sync-client', typesOnly: true }] },
  '@linorahq/server-common': { dir: 'packages/server-common', runtime: 'node', allow: ['@linorahq/shared'] },
  '@linorahq/web': { dir: 'apps/web', runtime: 'dom', allow: ['@linorahq/shared', '@linorahq/doc', '@linorahq/engine', '@linorahq/editor', '@linorahq/sync-client'] },
  '@linorahq/realtime': {
    dir: 'apps/realtime',
    runtime: 'node',
    // ScanBatch, StructIndex and the structure-section codec only: the realtime tier never loads a document.
    allow: ['@linorahq/shared', '@linorahq/server-common', { pkg: '@linorahq/doc', only: ['scan', 'struct-index', 'structure'] }],
  },
  '@linorahq/api': { dir: 'apps/api', runtime: 'node', allow: ['@linorahq/shared', '@linorahq/server-common', { pkg: '@linorahq/doc', only: ['json', 'keys', 'empty'] }] },
  '@linorahq/docworker': { dir: 'apps/docworker', runtime: 'node', allow: ['@linorahq/shared', '@linorahq/server-common', '@linorahq/doc'] },
  '@linorahq/mcp': {
    dir: 'apps/mcp',
    runtime: 'node',
    allow: ['@linorahq/shared', { pkg: '@linorahq/doc', only: ['json', 'keys', 'inverse', 'gen', 'text'] }, { pkg: '@linorahq/sync-client', only: ['connection'] }, { pkg: '@linorahq/server-common', only: ['testing'] }],
  },
};

/** Legacy POC files moved from src/ in P0: extensionless relative imports allowed until WP-D/E move them. */
// The legacy POC files that used extensionless imports have all moved or been rewritten (E0 split, D shell).
export const LEGACY_EXTENSIONLESS = new Set([]);

const SOURCE_RE = /\.(?:ts|mts|cts|tsx|js|mjs|cjs)$/;
const SKIP_DIRS = new Set(['node_modules', 'dist', '.vite', 'coverage']);
const BUILTINS = new Set(builtinModules.filter((m) => !m.startsWith('_')));
const TOOLING_FILE_RE = /(?:^|\/)(?:vite|vitest|playwright)\.config\.[cm]?[jt]s$/;
const TEST_DIR_RE = /(?:^|\/)(?:test|bench)\//;

/**
 * Replaces comments with spaces (keeping newlines). Length-preserving, so offsets map back to `src`.
 * With `maskStrings`, string/template contents become "x" too, so keywords inside strings never match.
 */
export function stripComments(src, maskStrings = false) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') (out += ' '), i++;
    } else if (c === '/' && d === '*') {
      out += '  ';
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) (out += src[i] === '\n' ? '\n' : ' '), i++;
      if (i < n) (out += '  '), (i += 2);
    } else if (c === '"' || c === "'" || c === '`') {
      out += c;
      i++;
      while (i < n && src[i] !== c) {
        if (src[i] === '\\' && i + 1 < n) (out += maskStrings ? 'xx' : src[i] + src[i + 1]), (i += 2);
        else if (c !== '`' && src[i] === '\n') break;
        else (out += maskStrings && src[i] !== '\n' ? 'x' : src[i]), i++;
      }
      if (i < n) (out += src[i]), i++;
    } else (out += c), i++;
  }
  return out;
}

/** Finds static imports/re-exports, side-effect imports and dynamic imports. */
export function scanImports(src) {
  const code = stripComments(src, true);
  const found = [];
  const lineOf = (idx) => code.slice(0, idx).split('\n').length;
  const typeOnlyClause = (clause) => {
    const m = /^\{([\s\S]*)\}$/.exec(clause.trim());
    if (!m) return false;
    const items = m[1].split(',').map((s) => s.trim()).filter(Boolean);
    return items.length > 0 && items.every((s) => /^type\s/.test(s));
  };
  const patterns = [
    // import x from 'y' | import type {..} from 'y' | import * as x from 'y'
    { re: /(?:^|[^\w$.])import\s+(type\s+)?((?:[\w$]+\s*,?\s*)?(?:\{[^}]*\}|\*\s*as\s+[\w$]+)?|[\w$]+)\s*from\s*(['"])([^'"\n]+)\3/dg, spec: 4, type: 1, clause: 2 },
    // export {..} from 'y' | export * from 'y' | export type {..} from 'y'
    { re: /(?:^|[^\w$.])export\s+(type\s+)?(\*(?:\s*as\s+[\w$]+)?|\{[^}]*\})\s*from\s*(['"])([^'"\n]+)\3/dg, spec: 4, type: 1, clause: 2 },
    // import 'side-effect'
    { re: /(?:^|[^\w$.])import\s*(['"])([^'"\n]+)\1/dg, spec: 2 },
    // import('dynamic')
    { re: /(?:^|[^\w$.])import\s*\(\s*(['"])([^'"\n]+)\1\s*\)/dg, spec: 2 },
  ];
  for (const p of patterns) {
    for (const m of code.matchAll(p.re)) {
      const typeOnly = p.type !== undefined && (!!m[p.type] || typeOnlyClause(m[p.clause] ?? ''));
      const [s0, s1] = m.indices[p.spec];
      found.push({ spec: src.slice(s0, s1), line: lineOf(m.index + m[0].length), typeOnly });
    }
  }
  return found;
}

function listSources(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name) || name.startsWith('.')) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...listSources(p));
    else if (SOURCE_RE.test(name)) out.push(p);
  }
  return out;
}

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const depNames = (pkg) => new Set(['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap((k) => Object.keys(pkg[k] ?? {})));
const bareName = (spec) => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);
const posix = (p) => p.split(sep).join('/');

/** Returns violations as strings ("file:line: message"). */
export function checkRepo(root, rules = RULES) {
  const violations = [];
  const rootPkg = readJson(join(root, 'package.json'));
  const rootDeps = depNames(rootPkg);
  const pkgJson = {};
  for (const [name, r] of Object.entries(rules)) {
    const p = join(root, r.dir, 'package.json');
    if (existsSync(p)) pkgJson[name] = readJson(p);
  }

  // 5. every workspace has rules
  const known = new Set(Object.values(rules).map((r) => r.dir));
  for (const parent of ['packages', 'apps']) {
    const d = join(root, parent);
    if (!existsSync(d)) continue;
    for (const name of readdirSync(d)) {
      const dir = `${parent}/${name}`;
      if (existsSync(join(root, dir, 'package.json')) && !known.has(dir)) violations.push(`${dir}: workspace has no rules in tools/check-deps.mjs (ADR 0002)`);
    }
  }

  for (const [self, rule] of Object.entries(rules)) {
    const pkgDir = join(root, rule.dir);
    const pkg = pkgJson[self];
    if (!pkg) continue;
    if (pkg.name !== self) violations.push(`${rule.dir}/package.json: name is "${pkg.name}", expected "${self}"`);
    const own = depNames(pkg);
    for (const file of listSources(pkgDir)) {
      const rel = posix(relative(root, file));
      const inPkg = posix(relative(pkgDir, file));
      const tooling = TOOLING_FILE_RE.test(inPkg);
      const testish = TEST_DIR_RE.test(inPkg);
      const at = (line) => `${rel}:${line}`;
      for (const imp of scanImports(readFileSync(file, 'utf8'))) {
        const { spec, line } = imp;
        if (spec.startsWith('.') || spec.startsWith('/')) {
          // 2. relative imports
          const target = resolve(dirname(file), spec);
          if (target !== pkgDir && !target.startsWith(pkgDir + sep)) {
            violations.push(`${at(line)}: relative import "${spec}" leaves ${rule.dir}; import the package by name`);
            continue;
          }
          if (!extname(spec)) {
            if (!LEGACY_EXTENSIONLESS.has(rel)) violations.push(`${at(line)}: relative import "${spec}" needs an explicit extension (.ts) (ADR 0002 rule 2)`);
          } else if (!existsSync(target)) violations.push(`${at(line)}: "${spec}" does not exist`);
        } else if (spec.startsWith('@linorahq/')) {
          // 1. layering
          const target = bareName(spec);
          const sub = spec.slice(target.length + 1);
          if (target === self) {
            violations.push(`${at(line)}: "${spec}" imports its own package by name; use a relative import`);
            continue;
          }
          if (!rules[target]) {
            violations.push(`${at(line)}: unknown workspace package "${target}"`);
            continue;
          }
          const edge = rule.allow.map((a) => (typeof a === 'string' ? { pkg: a } : a)).find((a) => a.pkg === target);
          if (!edge) {
            violations.push(`${at(line)}: ${self} may not import ${target} (ADR 0002)`);
            continue;
          }
          if (edge.typesOnly && !imp.typeOnly) violations.push(`${at(line)}: ${self} may import ${target} for types only (use "import type")`);
          if (edge.only && !edge.only.includes(sub)) {
            violations.push(`${at(line)}: ${self} may import only ${edge.only.map((s) => `${target}/${s}`).join(', ')} (got "${spec}")`);
            continue;
          }
          if (sub) {
            const exp = pkgJson[target]?.exports;
            const path = `./${sub.split('?')[0]}`; // Vite query suffixes (?url, ?raw) are not part of the subpath
            const ok = !!exp && typeof exp === 'object' && (path in exp || Object.keys(exp).some((k) => k.endsWith('/*') && path.length > k.length - 1 && path.startsWith(k.slice(0, -1))));
            if (!ok) violations.push(`${at(line)}: "${spec}" is not in ${target}'s package.json "exports"`);
          }
        } else {
          const name = bareName(spec);
          const isNode = spec.startsWith('node:') || BUILTINS.has(name);
          if (isNode) {
            // 3. runtime APIs
            if (!spec.startsWith('node:')) violations.push(`${at(line)}: use "node:${spec}" for Node builtins`);
            if (rule.runtime !== 'node' && !testish && !tooling) violations.push(`${at(line)}: ${self} runs without Node; "${spec}" is not allowed here (ADR 0002)`);
          } else if (!own.has(name) && !((testish || tooling) && rootDeps.has(name))) {
            // 4. declared third-party dependencies
            violations.push(`${at(line)}: "${name}" is not declared in ${rule.dir}/package.json`);
          }
        }
      }
    }
  }

  // 6. uWebSockets.js pin
  const lockPath = join(root, 'package-lock.json');
  if (existsSync(lockPath)) {
    const lock = readJson(lockPath);
    const uws = lock.packages?.['node_modules/uWebSockets.js'];
    if (uws && (!/^https:\/\/github\.com\/uNetworking\/uWebSockets\.js\/archive\/refs\/tags\/v\d+\.\d+\.\d+\.tar\.gz$/.test(uws.resolved ?? '') || !String(uws.integrity ?? '').startsWith('sha512-'))) {
      violations.push('package-lock.json: uWebSockets.js must resolve to an exact release tag tarball with a sha512 integrity');
    }
    // 7. registry + integrity for everything else (workspace links and bundled deps have neither)
    for (const [path, entry] of Object.entries(lock.packages ?? {})) {
      if (!path.includes('node_modules/') || entry.link || entry.inBundle || path === 'node_modules/uWebSockets.js') continue;
      if (!String(entry.resolved ?? '').startsWith('https://registry.npmjs.org/')) violations.push(`package-lock.json: ${path} must resolve from https://registry.npmjs.org/ (got ${entry.resolved ?? 'no "resolved"'})`);
      if (!String(entry.integrity ?? '').startsWith('sha512-')) violations.push(`package-lock.json: ${path} has no sha512 integrity`);
    }
  }
  return violations;
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, '..');
  const v = checkRepo(root);
  if (v.length) {
    process.stderr.write(`check-deps: ${v.length} violation(s)\n  ${v.join('\n  ')}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`check-deps: ok (${Object.keys(RULES).length} packages, ADR 0002)\n`);
  }
}
