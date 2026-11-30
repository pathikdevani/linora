// Smoke test for the in-browser demo's static build (ADR 0404): `vite build --mode demo` into a temporary folder,
// then the rules GitHub Pages needs. index.html at the root, every asset referenced by a relative URL and present,
// nothing that talks to a server (the /v1 API, WebSocket, EventSource, XHR, fetch calls, beacons), no third-party
// URLs, nothing that needs cross-origin isolation, workers or a service worker, and a size budget. The browser
// run (requests recorded in headless Chrome) is tools/demo/check.ts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { gzipSync } from 'node:zlib';

const WEB = resolve(import.meta.dirname, '..');
const VITE = resolve(WEB, '../../node_modules/vite/bin/vite.js');
/** gzip budget for the demo's script (177 KB at 0.1.0: React, the editor, the engine, the doc core, the panels). */
const JS_GZIP_BUDGET = 200 * 1024;
/** The only absolute URLs allowed in the bundle: XML namespaces, React's error page, the banner's two links. */
const ALLOWED_URLS = [/^http:\/\/www\.w3\.org\//, /^https:\/\/react\.dev\/errors\//, /^https:\/\/github\.com\/pathikdevani\/linora$/, /^https:\/\/pathikdevani\.github\.io\/linora\/$/];

let out = '';
let html = '';
let js = '';
let css = '';
let jsFiles: string[] = [];

before(() => {
  out = mkdtempSync(join(tmpdir(), 'linora-demo-'));
  execFileSync(process.execPath, [VITE, 'build', '--mode', 'demo', '--outDir', out, '--logLevel', 'warn'], { cwd: WEB, stdio: 'pipe' });
  html = readFileSync(join(out, 'index.html'), 'utf8');
  const assets = readdirSync(join(out, 'assets'));
  jsFiles = assets.filter((f) => f.endsWith('.js'));
  js = jsFiles.map((f) => readFileSync(join(out, 'assets', f), 'utf8')).join('\n');
  css = assets
    .filter((f) => f.endsWith('.css'))
    .map((f) => readFileSync(join(out, 'assets', f), 'utf8'))
    .join('\n');
});

after(() => {
  if (out) rmSync(out, { recursive: true, force: true });
});

test('the demo builds to index.html with relative asset URLs only', () => {
  assert.ok(!existsSync(join(out, 'demo.html')), 'demo.html ships as index.html');
  assert.match(html, /<title>Linora demo<\/title>/);
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((u) => u !== 'data:,');
  assert.ok(refs.length >= 2, `asset references: ${refs.join(', ')}`);
  for (const ref of refs) {
    assert.match(ref, /^\.\/assets\//, `${ref} must be relative (the site serves the demo under /linora/demo/)`);
    assert.ok(existsSync(join(out, ref)), `${ref} is missing`);
  }
  assert.equal(jsFiles.length, 1, 'one script: the editor opens at once, nothing loads lazily');
  // the bundled font is emitted and loaded by a URL relative to the script, never from the site root
  assert.equal(readdirSync(join(out, 'assets')).filter((f) => f.endsWith('.woff2')).length, 2);
  assert.match(js, /new URL\(`Inter-Regular-[\w-]+\.woff2`,import\.meta\.url\)/);
  assert.doesNotMatch(js, /["'`]\/assets\//);
  assert.doesNotMatch(css, /url\(/, 'no CSS url() (fonts load through FontFace)');
});

test('the demo bundle has no server, socket or third-party code', () => {
  for (const needle of ['/v1', 'WebSocket', 'EventSource', 'XMLHttpRequest', 'sendBeacon', 'ws://', 'wss://', 'serviceWorker', 'SharedArrayBuffer', 'Worker(', 'importScripts', 'X-CSRF-Token', 'linora_session', 'realtime']) {
    assert.ok(!js.includes(needle), `the demo bundle contains "${needle}"`);
  }
  // the website generator's code-block text contains the word fetch( in a string; a call never follows a quote
  assert.doesNotMatch(js, /[^`'"]fetch\(/, 'the demo bundle calls fetch');
  const urls = new Set([...js.matchAll(/https?:\/\/[^\s"'`)\\]+/g)].map((m) => m[0]));
  for (const url of urls) assert.ok(ALLOWED_URLS.some((re) => re.test(url)), `unexpected URL in the demo bundle: ${url}`);
  assert.doesNotMatch(html, /https?:\/\//, 'index.html loads nothing from another origin');
});

test('the demo stays lean', () => {
  const size = gzipSync(js, { level: 9 }).length;
  assert.ok(size <= JS_GZIP_BUDGET, `demo script ${Math.round(size / 1024)} KB gzip > ${JS_GZIP_BUDGET / 1024} KB`);
  // React's development build would be about twice the size and slow; this is the production one
  assert.ok(!js.includes('react-dom.development') && !js.includes('Warning: '), 'React development build in the bundle');
});
