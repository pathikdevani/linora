#!/usr/bin/env node
// tools/pages/stage.mjs: stages docs/ as the source of the project website, https://pathikdevani.github.io/linora/
// (GitHub Pages; .github/workflows/pages.yml builds it with GitHub's Jekyll). Zero dependencies.
//
//   node tools/pages/stage.mjs <out-dir> [--repo owner/name] [--ref main]
//
// Copies docs/ to <out-dir> (which must not exist or be empty) and rewrites each Markdown file so that it
// reads the same on the site as on GitHub:
// - Relative links to files inside docs/ stay as written. GitHub's Jekyll (jekyll-relative-links) turns links
//   to .md files into page links, anchors included, and copies every other file as is.
// - Relative links that leave docs/ (README.md, CONTRIBUTING.md, source files) and links to folders without an
//   index page point at GitHub instead: blob, tree or (for images) raw URLs on --ref, anchors kept.
// - Lines with Liquid markers ({{ or {%), such as Go templates in shell examples, are wrapped in raw tags,
//   so Jekyll prints them as written instead of evaluating them.
// - Files without front matter get an empty one, so every Markdown file becomes a page. (GitHub's
//   optional-front-matter plugin skips README, LICENSE, CONTRIBUTING and similar names, and also publishes each
//   .md source next to its page.)
// Inline code and fenced code blocks keep their links as written. The test is stage.test.mjs (npm test).

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, posix, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

export const DEFAULT_REPO = 'pathikdevani/linora';
export const DEFAULT_REF = 'main';
/** Files that make a folder's URL serve a page (jekyll-readme-index turns README.md into the index). */
const INDEX_FILES = ['index.md', 'index.html', 'README.md'];
/** Images outside docs/ load from GitHub's raw URLs (a blob URL is an HTML page). */
const IMAGE_RE = /\.(?:png|jpe?g|gif|svg|webp|avif)$/i;

const RAW_OPEN = '{% raw %}';
const EMPTY_FRONT_MATTER = '---\n---\n';
const RAW_CLOSE = '{% endraw %}';

/**
 * The site's version of one link target. `file`: the Markdown file's repo path (docs/...). `fs`: {isDir, hasIndex}
 * over repo paths. Returns the target unchanged unless it must point at GitHub.
 */
export function rewriteTarget(target, file, { repo, ref, fs }) {
  if (/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(target)) return target;
  const cut = target.search(/[?#]/);
  const path = cut < 0 ? target : target.slice(0, cut);
  const suffix = cut < 0 ? '' : target.slice(cut);
  if (!path) return target;
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    // keep it as written
  }
  const joined = decoded.startsWith('/') ? decoded.slice(1) : posix.join(posix.dirname(file), decoded);
  const resolved = posix.normalize(joined).replace(/\/+$/, '');
  if (resolved === '..' || resolved.startsWith('../')) return target;
  const inDocs = resolved === 'docs' || resolved.startsWith('docs/');
  const dir = fs.isDir(resolved);
  if (inDocs && !(dir && !fs.hasIndex(resolved))) return target;
  const web = `https://github.com/${repo}`;
  if (resolved === '' || resolved === '.') return `${web}${suffix}`;
  const encoded = resolved.split('/').map(encodeURIComponent).join('/');
  const kind = dir ? 'tree' : IMAGE_RE.test(resolved) ? 'raw' : 'blob';
  return `${web}/${kind}/${ref}/${encoded}${suffix}`;
}

/** Rewrites the link targets in one line of prose; inline code spans are left alone. */
function rewriteLine(line, rewrite) {
  const refDef = line.match(/^(\s{0,3}\[[^\]]+\]:\s*<?)(\S+?)(>?(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*)$/);
  if (refDef) return refDef[1] + rewrite(refDef[2]) + refDef[3];
  return line
    .split(/(`+[^`]*`+)/)
    .map((part, i) => (i % 2 ? part : part.replace(/(\]\(\s*<?)([^)\s>]+)(>?(?:\s+"[^"]*")?\s*\))/g, (_, a, t, b) => a + rewrite(t) + b)))
    .join('');
}

/**
 * The site's version of one Markdown file. Returns {text, links, raw}: the new text, the number of links
 * pointed at GitHub and the number of lines wrapped in raw tags.
 */
export function rewriteMarkdown(text, file, opts) {
  let links = 0;
  let raw = 0;
  let fence = null;
  const rewrite = (t) => {
    const next = rewriteTarget(t, file, opts);
    if (next !== t) links++;
    return next;
  };
  const out = text.split('\n').map((line, i) => {
    const marker = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
    } else if (!fence) line = rewriteLine(line, rewrite);
    if (line.includes('{{') || line.includes('{%')) {
      if (/\{%-?\s*endraw/.test(line)) throw new Error(`${file}:${i + 1}: a raw block cannot be wrapped in another; rephrase the line`);
      raw++;
      return RAW_OPEN + line + RAW_CLOSE;
    }
    return line;
  });
  return { text: out.join('\n'), links, raw };
}

function walk(root) {
  const out = [];
  const visit = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, e.name);
      if (e.isDirectory()) visit(abs);
      else out.push(relative(root, abs).split(sep).join('/'));
    }
  };
  visit(root);
  return out.sort();
}

/** Copies `<root>/docs` to `out` and rewrites its Markdown files. Returns counts for the summary. */
export function stage({ root, out, repo = DEFAULT_REPO, ref = DEFAULT_REF }) {
  const src = join(root, 'docs');
  if (!existsSync(src)) throw new Error(`${src} does not exist`);
  if (existsSync(out) && readdirSync(out).length) throw new Error(`${out} is not empty`);
  const abs = resolve(out);
  if (abs === resolve(src) || abs.startsWith(resolve(src) + sep)) throw new Error('the output must be outside docs/');
  mkdirSync(out, { recursive: true });
  cpSync(src, out, { recursive: true });
  const fs = {
    isDir: (p) => {
      try {
        return statSync(join(root, p)).isDirectory();
      } catch {
        return false;
      }
    },
    hasIndex: (p) => INDEX_FILES.some((n) => existsSync(join(root, p, n))),
  };
  const totals = { files: 0, markdown: 0, links: 0, raw: 0 };
  for (const rel of walk(out)) {
    totals.files++;
    if (!rel.endsWith('.md')) continue;
    totals.markdown++;
    const path = join(out, rel);
    const source = readFileSync(path, 'utf8');
    const { text, links, raw } = rewriteMarkdown(source, `docs/${rel}`, { repo, ref, fs });
    totals.links += links;
    totals.raw += raw;
    writeFileSync(path, /^---\r?\n/.test(source) ? text : EMPTY_FRONT_MATTER + text);
  }
  return totals;
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { repo: { type: 'string', default: process.env.GITHUB_REPOSITORY || DEFAULT_REPO }, ref: { type: 'string', default: DEFAULT_REF } },
  });
  if (positionals.length !== 1) {
    process.stderr.write('usage: node tools/pages/stage.mjs <out-dir> [--repo owner/name] [--ref main]\n');
    process.exit(2);
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(values.repo) || !/^[\w./-]+$/.test(values.ref)) {
    process.stderr.write(`stage: bad --repo or --ref\n`);
    process.exit(2);
  }
  const root = resolve(import.meta.dirname, '../..');
  const t = stage({ root, out: positionals[0], repo: values.repo, ref: values.ref });
  process.stdout.write(`stage: ${t.files} files (${t.markdown} Markdown) from docs/ to ${positionals[0]}; ${t.links} links point at github.com/${values.repo}, ${t.raw} lines kept as raw text\n`);
}
