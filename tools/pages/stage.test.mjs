import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { rewriteMarkdown, rewriteTarget, stage } from './stage.mjs';

const DIRS = new Set(['docs', 'docs/decisions', 'docs/guides', 'apps', 'apps/web', 'tools']);
const INDEXED = new Set(['docs', 'docs/guides']);
const opts = { repo: 'acme/tool', ref: 'main', fs: { isDir: (p) => DIRS.has(p), hasIndex: (p) => INDEXED.has(p) } };
const gh = 'https://github.com/acme/tool';

test('links inside docs/ stay relative; links that leave it point at GitHub', () => {
  const t = (target, file = 'docs/guides/mcp.md') => rewriteTarget(target, file, opts);
  assert.equal(t('../architecture/mcp.md#running'), '../architecture/mcp.md#running');
  assert.equal(t('../api/openapi.json'), '../api/openapi.json');
  assert.equal(t('../../README.md#quickstart'), `${gh}/blob/main/README.md#quickstart`);
  assert.equal(t('../CONTRIBUTING.md', 'docs/ROADMAP.md'), `${gh}/blob/main/CONTRIBUTING.md`);
  assert.equal(t('../tools/loadtest/results/run.md', 'docs/ROADMAP.md'), `${gh}/blob/main/tools/loadtest/results/run.md`);
  assert.equal(t('../apps/web', 'docs/README.md'), `${gh}/tree/main/apps/web`);
  assert.equal(t('/LICENSE'), `${gh}/blob/main/LICENSE`);
  assert.equal(t('../', 'docs/README.md'), gh);
  assert.equal(t('decisions/', 'docs/ROADMAP.md'), `${gh}/tree/main/docs/decisions`, 'a folder without an index page');
  assert.equal(t('../guides/', 'docs/architecture/mcp.md'), '../guides/', 'a folder with an index page');
  assert.equal(t('../', 'docs/guides/mcp.md'), '../', 'the site root');
  assert.equal(t('../../NOTICE%20file'), `${gh}/blob/main/NOTICE%20file`);
  for (const keep of ['https://example.com/x', 'mailto:a@example.com', '#anchor', '//cdn.example.com/x.js', '../../../outside.md']) assert.equal(t(keep), keep);
});

test('Markdown: inline links, reference definitions and images; code is left alone', () => {
  const src = [
    '# Title',
    'See [the README](../README.md), [ADRs](decisions/) and ![logo](../assets/x.png "Logo").',
    'Kept: `[not a link](../README.md)` and [ok](guides/mcp.md#a).',
    '[ref]: ../CONTRIBUTING.md "Contributing"',
    '```md',
    '[in a fence](../README.md)',
    '```',
    '~~~',
    '```',
    '[still fenced](../README.md)',
    '~~~',
    'After [the fence](../SECURITY.md).',
  ].join('\n');
  const { text, links, raw } = rewriteMarkdown(src, 'docs/ROADMAP.md', opts);
  const lines = text.split('\n');
  assert.equal(lines[0], '# Title');
  assert.equal(lines[1], `See [the README](${gh}/blob/main/README.md), [ADRs](${gh}/tree/main/docs/decisions) and ![logo](${gh}/raw/main/assets/x.png "Logo").`);
  assert.equal(lines[2], 'Kept: `[not a link](../README.md)` and [ok](guides/mcp.md#a).');
  assert.equal(lines[3], `[ref]: ${gh}/blob/main/CONTRIBUTING.md "Contributing"`);
  assert.equal(lines[5], '[in a fence](../README.md)');
  assert.equal(lines[9], '[still fenced](../README.md)', 'a ``` line inside a ~~~ fence does not close it');
  assert.equal(lines[11], `After [the fence](${gh}/blob/main/SECURITY.md).`);
  assert.equal(links, 5);
  assert.equal(raw, 0);
});

test('Liquid markers are kept as raw text, in prose and in code', () => {
  const src = "| Revision | `docker inspect -f '{{index .Config.Labels \"x\"}}' api` |\n```\n{% if x %}\n```\nplain";
  const { text, raw } = rewriteMarkdown(src, 'docs/ops/deploy.md', opts);
  assert.deepEqual(text.split('\n'), [
    "{% raw %}| Revision | `docker inspect -f '{{index .Config.Labels \"x\"}}' api` |{% endraw %}",
    '```',
    '{% raw %}{% if x %}{% endraw %}',
    '```',
    'plain',
  ]);
  assert.equal(raw, 2);
  assert.throws(() => rewriteMarkdown('a {% raw %}b{% endraw %}', 'docs/x.md', opts), /docs\/x\.md:1/);
});

test('stage copies docs/ and rewrites only what it must', () => {
  const root = mkdtempSync(join(tmpdir(), 'linora-pages-'));
  try {
    const put = (p, s) => {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), s);
    };
    put('README.md', '# Repo\n');
    put('docs/index.md', '# Home\n[Quickstart](../README.md#quickstart), [guide](guides/mcp.md)\n');
    put('docs/guides/mcp.md', '# Guide\nNo outside links.\n');
    put('docs/api/openapi.json', '{"openapi":"3.1.0"}\n');
    put('docs/README.md', '---\ntitle: Docs\n---\n# Docs\n');
    const out = join(root, 'out');
    const totals = stage({ root, out, repo: 'acme/tool', ref: 'main' });
    assert.deepEqual(totals, { files: 4, markdown: 3, links: 1, raw: 0 });
    assert.equal(readFileSync(join(out, 'index.md'), 'utf8'), `---\n---\n# Home\n[Quickstart](${gh}/blob/main/README.md#quickstart), [guide](guides/mcp.md)\n`);
    assert.equal(readFileSync(join(out, 'guides/mcp.md'), 'utf8'), '---\n---\n# Guide\nNo outside links.\n', 'every Markdown file gets front matter');
    assert.equal(readFileSync(join(out, 'README.md'), 'utf8'), '---\ntitle: Docs\n---\n# Docs\n', 'existing front matter is kept');
    assert.equal(readFileSync(join(out, 'api/openapi.json'), 'utf8'), '{"openapi":"3.1.0"}\n');
    assert.throws(() => stage({ root, out }), /not empty/);
    assert.throws(() => stage({ root, out: join(root, 'docs/site') }), /outside docs/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the real docs stage cleanly: every Markdown file is rewritten without errors', () => {
  const root = new URL('../..', import.meta.url).pathname;
  const out = mkdtempSync(join(tmpdir(), 'linora-pages-real-'));
  try {
    const totals = stage({ root, out });
    assert.ok(totals.markdown > 50, `${totals.markdown} Markdown files`);
    const home = readFileSync(join(out, 'index.md'), 'utf8');
    assert.match(home, /\]\(https:\/\/github\.com\/pathikdevani\/linora\/blob\/main\/README\.md#quickstart\)/);
    assert.match(home, /\]\(guides\/mcp\.md\)/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
