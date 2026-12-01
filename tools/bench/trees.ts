// Source trees for the bench: the working tree, or any git ref extracted with `git archive` (read-only
// git). Each tree is built with Vite (production build, relative base) so several builds can be served
// side by side from one static server (serve.ts) for interleaved A/B runs.
//
// A ref tree lives in <cache>/tree-<sha>/ with a `node_modules` symlink to the repo's node_modules
// (third-party imports and the tree's vite.config.ts resolve as usual). Workspace packages (@linorahq/*)
// resolve to each tree's own sources through a small Vite plugin (the working tree's too), never
// through node_modules, so a copied tree cannot pick up another tree's packages.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

export const REPO = resolve(import.meta.dirname, '../..');

export interface Tree {
  /** "working tree" or "<ref> (<sha>)". */
  label: string;
  /** Repo-shaped root (package.json with workspaces, or a pre-P0 single app). */
  root: string;
  /** Directory with the web app's index.html. */
  web: string;
  /** Commit for ref trees; null for the working tree. */
  sha: string | null;
}

/**
 * Ref trees and builds persist across runs, so they live in the user's own cache directory ($XDG_CACHE_HOME, else
 * ~/.cache), not under a fixed name in a shared temp directory that another local user could create first.
 */
export const defaultCacheDir = () => join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'linora-bench');

function git(argv: string[]): string {
  return execFileSync('git', argv, { cwd: REPO, encoding: 'utf8' }).trim();
}

function webDir(root: string): string {
  if (existsSync(join(root, 'apps/web/index.html'))) return join(root, 'apps/web');
  if (existsSync(join(root, 'index.html'))) return root;
  throw new Error(`no web app (apps/web/index.html or index.html) in ${root}`);
}

export function workingTree(): Tree {
  return { label: 'working tree', root: REPO, web: webDir(REPO), sha: null };
}

/** Extracts `ref` (any commit-ish) once into the cache; later calls reuse it. */
export function refTree(ref: string, cacheDir = defaultCacheDir()): Tree {
  const sha = git(['rev-parse', '--verify', `${ref}^{commit}`]);
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`bad commit for ${ref}: ${sha}`);
  const root = join(cacheDir, `tree-${sha.slice(0, 12)}`);
  if (!existsSync(join(root, '.complete'))) {
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
    // git archive, then tar -x: read-only for the repository; argument arrays, no shell.
    const archive = `${root}.tar`;
    try {
      execFileSync('git', ['archive', '--format=tar', '-o', archive, sha], { cwd: REPO, stdio: ['ignore', 'ignore', 'inherit'] });
      execFileSync('tar', ['-x', '-f', archive, '-C', root], { stdio: ['ignore', 'ignore', 'inherit'] });
    } finally {
      rmSync(archive, { force: true });
    }
    if (existsSync(join(REPO, 'node_modules')) && !existsSync(join(root, 'node_modules'))) symlinkSync(join(REPO, 'node_modules'), join(root, 'node_modules'), 'dir');
    writeFileSync(join(root, '.complete'), `${sha}\n`);
  }
  return { label: `${ref} (${sha.slice(0, 7)})`, root, web: webDir(root), sha };
}

type WorkspacePackage = { rel: string; dir: string; pkg: { name: string; exports?: Record<string, unknown> | string } };

/** The named workspace packages of a repo-shaped root, with their directory relative to it. */
function workspacePackages(root: string): WorkspacePackage[] {
  const pkgPath = join(root, 'package.json');
  if (!existsSync(pkgPath)) return [];
  const globs: string[] = JSON.parse(readFileSync(pkgPath, 'utf8')).workspaces ?? [];
  const dirs: string[] = [];
  for (const g of globs) {
    if (g.endsWith('/*')) {
      const parent = join(root, g.slice(0, -2));
      if (existsSync(parent)) for (const d of readdirSync(parent)) dirs.push(join(parent, d));
    } else dirs.push(join(root, g));
  }
  const out: WorkspacePackage[] = [];
  for (const dir of dirs) {
    const p = join(dir, 'package.json');
    if (!existsSync(p)) continue;
    const pkg = JSON.parse(readFileSync(p, 'utf8')) as Partial<WorkspacePackage['pkg']>;
    if (pkg.name) out.push({ rel: relative(root, dir), dir, pkg: pkg as WorkspacePackage['pkg'] });
  }
  return out;
}

/**
 * "<scope>/doc" -> <tree>/packages/doc/src/index.ts, "<scope>/doc/scan" -> its "./scan" export, from the tree's own
 * package.json files. Each export is keyed by the tree's own package name and also by the working tree's name for
 * the same directory: the harness and the session module import the working tree's names, and a ref tree from
 * before a package was renamed would otherwise resolve them through node_modules, i.e. to the working tree's
 * sources, and the bench would compare a tree with itself.
 */
export function workspaceMap(root: string): Map<string, string> {
  const map = new Map<string, string>();
  const current = new Map(workspacePackages(REPO).map((w) => [w.rel, w.pkg.name]));
  for (const { rel, dir, pkg } of workspacePackages(root)) {
    const names = new Set([pkg.name, current.get(rel) ?? pkg.name]);
    const exp = typeof pkg.exports === 'string' ? { '.': pkg.exports } : (pkg.exports ?? {});
    for (const [sub, target] of Object.entries(exp)) {
      const file = typeof target === 'string' ? target : ((target as Record<string, string>)?.import ?? (target as Record<string, string>)?.default);
      if (typeof file !== 'string') continue;
      for (const name of names) map.set(sub === '.' ? name : `${name}/${sub.replace(/^\.\//, '')}`, join(dir, file));
    }
  }
  return map;
}

/** The bench harness page (tools/bench/harness): the editor alone on a local session. */
export const HARNESS_DIR = join(REPO, 'tools/bench/harness');

export type BenchApp = 'harness' | 'web';

/** Source of `virtual:linora-bench-session` for a tree: a local session where its packages provide one. */
function sessionModule(tree: Tree): string {
  const read = (p: string) => (existsSync(join(tree.root, p)) ? readFileSync(join(tree.root, p), 'utf8') : '');
  const local = /createLocalSession/.test(read('packages/sync-client/src/index.ts')) && /createDoc/.test(read('packages/doc/src/index.ts'));
  return local
    ? "import { createLocalSession } from '@linorahq/sync-client';\nimport { createDoc } from '@linorahq/doc';\nexport const makeSession = () => createLocalSession(createDoc('bench'));\n"
    : 'export const makeSession = () => undefined;\n';
}

/**
 * Production build of `tree` into `outDir` (relative asset URLs, so it can be served under any prefix).
 * app 'harness' (default) builds tools/bench/harness of the working tree against the tree's packages;
 * 'web' builds the tree's own apps/web. `minify: false` keeps class and variable names, so heap
 * snapshot owners read "RenderScene.primStart" (memory mode).
 */
export async function buildTree(tree: Tree, outDir: string, opts: { minify?: boolean; app?: BenchApp } = {}): Promise<{ ms: number }> {
  const t0 = Date.now();
  const { build } = await import('vite');
  const harness = (opts.app ?? 'harness') === 'harness';
  const root = harness ? HARNESS_DIR : tree.web;
  const cfg = join(root, 'vite.config.ts');
  // every tree resolves @linorahq/* to its own packages (a copied tree's node_modules may link elsewhere)
  const ws = workspaceMap(tree.root);
  const VIRTUAL = 'virtual:linora-bench-session';
  const plugins: unknown[] = [
    {
      name: 'linora-bench-session',
      resolveId: (id: string) => (id === VIRTUAL ? '\0linora-bench-session' : null),
      load: (id: string) => (id === '\0linora-bench-session' ? sessionModule(tree) : null),
    },
  ];
  if (ws.size) plugins.unshift({ name: 'linora-bench-ref-workspace', enforce: 'pre', resolveId: (id: string) => ws.get(id) ?? null });
  mkdirSync(dirname(outDir), { recursive: true });
  await build({
    root,
    configFile: !harness && existsSync(cfg) ? cfg : false,
    base: './',
    logLevel: 'warn',
    build: { outDir, emptyOutDir: true, reportCompressedSize: false, ...(opts.minify === false ? { minify: false } : {}) },
    plugins: plugins as never[],
  });
  return { ms: Date.now() - t0 };
}
