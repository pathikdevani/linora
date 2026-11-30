#!/usr/bin/env node
// tools/gen-third-party-notices.mjs: regenerates the dependency tables in THIRD_PARTY_NOTICES.md from
// package-lock.json. Zero dependencies. Everything between the `generated:start` and `generated:end` markers is
// rewritten; the prose around them is kept.
//
//   node tools/gen-third-party-notices.mjs           rewrite the tables
//   node tools/gen-third-party-notices.mjs --check   exit 1 if the file is out of date (for `npm run check`)
//
// Only the lockfile is read for the tables, so the output is the same on every platform (each machine installs
// different platform binaries). Where node_modules has a package installed, its package.json `license` is
// compared with the lockfile's and a mismatch is printed as a warning.
//
// Runtime = not marked `dev` in the lockfile: installed by `npm ci --omit=dev`, loaded by a server tier or bundled
// into the web build. "Used by" lists the workspaces whose `dependencies` reach the package.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const OUT = join(root, 'THIRD_PARTY_NOTICES.md');
const START = '<!-- generated:start (node tools/gen-third-party-notices.mjs) -->';
const END = '<!-- generated:end -->';
const PLATFORM_RE = /-(?:android|darwin|freebsd|linux|netbsd|openbsd|openharmony|sunos|aix|win32)-[a-z0-9_-]+$/;

/** Package name from a lockfile key such as `node_modules/a/node_modules/@s/b`. */
export const nameOf = (key) => key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);

/** Node's lookup: `<from>/node_modules/<dep>`, then each parent's node_modules, then the root one. */
export function resolveDep(packages, from, dep) {
  let dir = from;
  for (;;) {
    const key = dir ? `${dir}/node_modules/${dep}` : `node_modules/${dep}`;
    if (packages[key]) return key;
    if (!dir) return null;
    const i = dir.lastIndexOf('/node_modules/');
    dir = i >= 0 ? dir.slice(0, i) : '';
  }
}

/** Collects the lockfile's third-party packages, with the workspaces whose runtime dependencies reach each. */
export function collect(lock) {
  const packages = lock.packages ?? {};
  const workspaces = Object.keys(packages).filter((k) => k && !k.includes('node_modules/'));
  const usedBy = new Map();
  for (const ws of workspaces) {
    const entry = packages[ws];
    const stack = Object.keys({ ...entry.dependencies, ...entry.optionalDependencies, ...entry.peerDependencies }).map((d) => [ws, d]);
    const seen = new Set();
    while (stack.length) {
      const [from, dep] = stack.pop();
      const key = resolveDep(packages, from, dep);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const pkg = packages[key];
      if (pkg.link) continue; // another workspace: listed under its own name
      if (!usedBy.has(key)) usedBy.set(key, new Set());
      usedBy.get(key).add(ws);
      for (const d of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies })) stack.push([key, d]);
    }
  }
  const out = new Map();
  for (const [key, pkg] of Object.entries(packages)) {
    if (!key.includes('node_modules/') || pkg.link) continue;
    const name = nameOf(key);
    const id = `${name}@${pkg.version}`;
    const prev = out.get(id);
    const users = usedBy.get(key) ?? new Set();
    if (prev) {
      for (const u of users) prev.usedBy.add(u);
      prev.dev &&= !!pkg.dev;
      continue;
    }
    const github = typeof pkg.resolved === 'string' && pkg.resolved.startsWith('https://github.com/');
    out.set(id, { key, name, version: pkg.version, license: pkg.license ?? 'UNKNOWN', dev: !!pkg.dev, usedBy: new Set(users), github, resolved: pkg.resolved });
  }
  return [...out.values()];
}

/** Platform builds of one package (`lightningcss-darwin-arm64`, ...) become one row. */
export function group(pkgs) {
  const rows = new Map();
  for (const p of pkgs) {
    const base = p.name.replace(PLATFORM_RE, '');
    const platform = base !== p.name;
    const id = `${platform ? `${base}-*` : p.name}@${p.version}|${p.license}`;
    const row = rows.get(id) ?? { name: platform ? `${base}-*` : p.name, version: p.version, license: p.license, builds: 0, usedBy: new Set(), github: p.github, resolved: p.resolved };
    if (platform) row.builds++;
    for (const u of p.usedBy) row.usedBy.add(u);
    rows.set(id, row);
  }
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version, undefined, { numeric: true }));
}

const link = (r) => (r.github ? `[GitHub release](${r.resolved.replace(/\/archive\/refs\/tags\/.*$/, '')})` : `[npm](https://www.npmjs.com/package/${r.name.replace(/-\*$/, '')})`);
const counts = (rows) => {
  const c = new Map();
  for (const r of rows) c.set(r.license, (c.get(r.license) ?? 0) + Math.max(1, r.builds));
  return [...c].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([l, n]) => `${l} ${n}`).join(', ');
};

export function render(lock) {
  const pkgs = collect(lock);
  const runtime = group(pkgs.filter((p) => !p.dev));
  const dev = group(pkgs.filter((p) => p.dev));
  const name = (r) => (r.builds ? `\`${r.name}\` (${r.builds} platform builds)` : `\`${r.name}\``);
  const lines = [
    START,
    `### Runtime dependencies (${pkgs.filter((p) => !p.dev).length} packages: ${counts(runtime)})`,
    '',
    'Installed by `npm ci --omit=dev`; loaded by a server tier or bundled into the web build.',
    '',
    '| Package | Version | Licence | Used by | Source |',
    '|---|---|---|---|---|',
    ...runtime.map((r) => `| ${name(r)} | ${r.version} | ${r.license} | ${[...r.usedBy].sort().join(', ') || '-'} | ${link(r)} |`),
    '',
    `### Build and development tools (${pkgs.filter((p) => p.dev).length} packages: ${counts(dev)})`,
    '',
    'Used to build, test and benchmark. Not part of any built artifact.',
    '',
    '| Package | Version | Licence | Source |',
    '|---|---|---|---|',
    ...dev.map((r) => `| ${name(r)} | ${r.version} | ${r.license} | ${link(r)} |`),
    END,
  ];
  return lines.join('\n');
}

/** Lockfile licence vs the installed package.json, where installed. */
export function mismatches(lock, dir) {
  const found = [];
  for (const [key, pkg] of Object.entries(lock.packages ?? {})) {
    if (!key.includes('node_modules/') || pkg.link) continue;
    const file = join(dir, key, 'package.json');
    if (!existsSync(file)) continue;
    let installed;
    try {
      installed = JSON.parse(readFileSync(file, 'utf8')).license;
    } catch {
      continue;
    }
    if (typeof installed === 'string' && installed !== pkg.license) found.push(`${key}: lockfile ${pkg.license}, installed ${installed}`);
  }
  return found;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const check = process.argv.includes('--check');
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  for (const m of mismatches(lock, root)) process.stderr.write(`warning: ${m}\n`);
  const current = readFileSync(OUT, 'utf8');
  const a = current.indexOf(START);
  const b = current.indexOf(END);
  if (a < 0 || b < a) {
    process.stderr.write(`${posix.basename(OUT)}: markers not found\n`);
    process.exit(1);
  }
  const next = current.slice(0, a) + render(lock) + current.slice(b + END.length);
  if (check) {
    if (next !== current) {
      process.stderr.write('THIRD_PARTY_NOTICES.md is out of date: run node tools/gen-third-party-notices.mjs\n');
      process.exit(1);
    }
  } else if (next !== current) {
    writeFileSync(OUT, next);
    process.stdout.write(`wrote ${posix.basename(OUT)}\n`);
  }
}
