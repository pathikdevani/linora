// The in-browser demo's browser check (ADR 0404, web-app.md "In-browser demo"), in headless Chrome:
//
//   node tools/demo/check.ts [--no-build] [--perf] [--runs 3] [--channel chrome|chromium] [--port 5299] [--out <file.json>]
//
// 1. Builds the demo (`npm run build:demo`, apps/web/dist-demo) unless --no-build.
// 2. Serves it under /linora/demo/, like GitHub Pages: a plain static server with no custom headers (no
//    COOP/COEP, so no SharedArrayBuffer), /linora/demo redirecting to /linora/demo/, 404 for everything else.
// 3. Opens it in fresh browser contexts, records every request, response and WebSocket, and FAILS on any request
//    outside /linora/demo/ (the API, a socket, a third party), any failed response, any page error, a missing
//    sample scene, banner or perf panel, the bundled font not loading, or a cross-origin isolated page.
// 4. Clicks "Load 1M shapes" and "Load a 100-page website" and reads the times the demo reports.
// With --perf it also builds the full app (apps/web/dist, `vite build`) and serves it at / without an API (so it
// opens its offline canvas, the same editor), then measures both, interleaved, in fresh contexts per run:
// time to the first interactive frame (editor, toolbar and perf panel up), 1M shapes and a 4,000-page website
// generated and drawn (window.editor.addStress / addSite on an empty page, then two frames), and the pan/zoom
// benchmark with 1M shapes. Exit code 1 on any failure.

import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';

const { values: args } = parseArgs({
  options: {
    'no-build': { type: 'boolean', default: false },
    perf: { type: 'boolean', default: false },
    runs: { type: 'string', default: '3' },
    channel: { type: 'string', default: 'chrome' },
    port: { type: 'string', default: '5299' },
    out: { type: 'string' },
  },
});

const REPO = resolve(import.meta.dirname, '../..');
const WEB = join(REPO, 'apps/web');
const DEMO_DIR = join(WEB, 'dist-demo');
const APP_DIR = join(WEB, 'dist');
const BASE = '/linora/demo/';
const PORT = Number(args.port);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const RUNS = Math.max(1, Number(args.runs));
const VIEWPORT = { width: 1600, height: 1000 };

const say = (s: string) => process.stdout.write(s + '\n');
const failures: string[] = [];
const fail = (s: string) => {
  failures.push(s);
  say(`FAIL ${s}`);
};

// ---------------------------------------------------------------------------------------------- build + serve

function build() {
  const env = { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}` };
  say('building the demo (npm run build:demo)');
  execFileSync('npm', ['run', 'build:demo'], { cwd: REPO, env, stdio: 'inherit' });
  if (args.perf) {
    say('building the full app (vite build)');
    execFileSync('npx', ['vite', 'build'], { cwd: WEB, env, stdio: 'inherit' });
  }
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
};

/** Static files only, like GitHub Pages: the demo under BASE, the full app (--perf) at /. No custom headers. */
function serve(): Promise<Server> {
  const server = createServer((req, res) => {
    let path: string;
    try {
      path = decodeURIComponent((req.url ?? '/').split('?')[0]);
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain' }).end('bad path');
      return;
    }
    if (path === BASE.slice(0, -1)) {
      res.writeHead(301, { location: BASE }).end();
      return;
    }
    let root: string;
    let rel: string;
    if (path.startsWith(BASE)) {
      root = DEMO_DIR;
      rel = path.slice(BASE.length);
    } else if (args.perf && !path.startsWith('/v1') && !path.startsWith('/linora/')) {
      root = APP_DIR;
      rel = path.slice(1);
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      return;
    }
    // resolve() gives an absolute, normalized path; it must stay inside root (no "..", no absolute rel). Checked
    // again after a directory gets its index.html, so every path that reaches the file system has passed the check.
    let file = resolve(root, rel || 'index.html');
    if (!file.startsWith(root + sep)) {
      res.writeHead(403).end();
      return;
    }
    if (existsSync(file) && statSync(file).isDirectory()) file = resolve(file, 'index.html');
    if (!file.startsWith(root + sep)) {
      res.writeHead(403).end();
      return;
    }
    if (!existsSync(file)) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    createReadStream(file).pipe(res);
  });
  return new Promise((ok, no) => {
    server.once('error', no);
    server.listen(PORT, '127.0.0.1', () => ok(server));
  });
}

// ---------------------------------------------------------------------------------------------- page helpers

interface Win {
  editor?: {
    addStress(n: number, mix: string): number;
    addSite(n: number): { nodes: number; prims: number; ms: number } | null;
    runBenchmark(mode: 'view', done: (r: { fps: number; cpuAvg: number; gpuAvg: number; objects: number }) => void): boolean;
    scene: { liveCount: number; primCount: number };
    renderer: { renderer: string };
  };
  __marks?: { ready?: number; frame?: number };
}

/**
 * Runs before any page script: on every animation frame, notes when the editor, its toolbar and the perf panel
 * are all up (`ready`), then the time of the next frame (`frame`, the first interactive frame on screen).
 */
function markFirstInteractiveFrame() {
  const w = globalThis as unknown as Win;
  const m: NonNullable<Win['__marks']> = (w.__marks = {});
  const tick = () => {
    const now = performance.now();
    if (m.ready !== undefined) {
      m.frame = now;
      return;
    }
    if (w.editor && document.querySelector('#toolbar') && document.querySelector('#perf .stats')) m.ready = now;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

const twoFrames = () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));

interface Traffic {
  requests: string[];
  sockets: string[];
  failed: string[];
  errors: string[];
}

async function open(browser: Browser, url: string): Promise<{ ctx: BrowserContext; page: Page; traffic: Traffic; tti: number }> {
  const ctx = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 2 });
  const traffic: Traffic = { requests: [], sockets: [], failed: [], errors: [] };
  ctx.on('request', (r) => traffic.requests.push(r.url()));
  ctx.on('requestfailed', (r) => traffic.failed.push(`${r.url()} (${r.failure()?.errorText ?? 'failed'})`));
  ctx.on('response', (r) => {
    if (r.status() >= 400) traffic.failed.push(`${r.url()} (HTTP ${r.status()})`);
  });
  await ctx.addInitScript(markFirstInteractiveFrame);
  const page = await ctx.newPage();
  page.on('websocket', (ws) => traffic.sockets.push(ws.url()));
  page.on('pageerror', (e) => traffic.errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') traffic.errors.push(m.text());
  });
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => (globalThis as unknown as Win).__marks?.frame !== undefined, null, { timeout: 60_000 });
  const tti = await page.evaluate(() => (globalThis as unknown as Win).__marks!.frame!);
  return { ctx, page, traffic, tti };
}

/** Generates on the current page through window.editor and waits two frames (the GPU upload is drawn). */
async function generate(page: Page, what: 'shapes' | 'site'): Promise<{ ms: number; layers: number }> {
  return page.evaluate(
    async ({ what }) => {
      const ed = (globalThis as unknown as Win).editor!;
      const t0 = performance.now();
      if (what === 'shapes') ed.addStress(1_000_000, 'mixed');
      else ed.addSite(4000);
      await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
      return { ms: performance.now() - t0, layers: ed.scene.liveCount };
    },
    { what },
  );
}

async function panZoom(page: Page) {
  return page.evaluate(
    () =>
      new Promise<{ fps: number; cpuAvg: number; gpuAvg: number; objects: number }>((ok, no) => {
        if (!(globalThis as unknown as Win).editor!.runBenchmark('view', ok)) no(new Error('nothing to benchmark'));
      }),
  );
}

const median = (v: number[]) => {
  const s = [...v].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const r1 = (v: number) => Math.round(v * 10) / 10;

// ---------------------------------------------------------------------------------------------- checks

/** Network proof + boot checks + the banner's two buttons, on one fresh context. */
async function checkDemo(browser: Browser) {
  // the folder URL without its trailing slash redirects, like GitHub Pages
  const { ctx, page, traffic, tti } = await open(browser, `${ORIGIN}${BASE.slice(0, -1)}`);
  const state = await page.evaluate(() => {
    const w = globalThis as unknown as Win;
    return {
      url: location.href,
      isolated: globalThis.crossOriginIsolated,
      sab: typeof SharedArrayBuffer,
      layers: w.editor!.scene.liveCount,
      banner: document.querySelector('.demo-bar')?.textContent ?? '',
      pages: [...document.querySelectorAll('.ln-page-name')].map((e) => e.textContent),
      perf: !!document.querySelector('#perf .stats'),
      account: !!document.querySelector('#shell, .ln-avatar, .ln-status'),
      fonts: [...document.fonts].filter((f) => f.family.includes('Linora Inter')).map((f) => f.status),
      gpu: w.editor!.renderer.renderer,
    };
  });
  say(`opened ${state.url} in ${r1(tti)} ms (first interactive frame); GPU: ${state.gpu}`);
  if (state.url !== `${ORIGIN}${BASE}`) fail(`expected the redirect to ${BASE}, got ${state.url}`);
  if (state.isolated) fail('the page is cross-origin isolated (the check server must send no COOP/COEP)');
  if (state.sab !== 'undefined') fail('SharedArrayBuffer is available, so this run does not prove the demo works without it');
  if (state.layers < 50) fail(`the sample scene is missing (${state.layers} layers)`);
  if (!state.banner.includes('runs entirely in your browser; nothing is saved')) fail(`banner text: ${state.banner}`);
  if (!state.banner.includes('Load 1M shapes') || !state.banner.includes('Load a 100-page website')) fail('banner buttons missing');
  if (!state.perf) fail('the perf panel is not visible');
  if (state.account) fail('account, status or presence UI is on the page');
  if (state.pages.join() !== 'Welcome') fail(`pages: ${state.pages.join(', ')}`);
  say(`sample scene: ${state.layers} layers; pages: ${state.pages.join(', ')}`);

  const clicks: Record<string, number> = {};
  for (const [label, page_] of [
    ['Load 1M shapes', '1M shapes'],
    ['Load a 100-page website', '100-page website'],
  ] as const) {
    await page.getByRole('button', { name: label }).click();
    const toast = page.locator('#toast', { hasText: 'generated and drawn in' });
    await toast.waitFor({ timeout: 120_000 });
    const text = (await toast.textContent()) ?? '';
    const s = Number(/in ([\d.]+) s/.exec(text)?.[1]);
    clicks[label] = s * 1000;
    const info = await page.evaluate(() => ({
      layers: (globalThis as unknown as Win).editor!.scene.liveCount,
      active: document.querySelector('.ln-page.active .ln-page-name')?.textContent,
    }));
    say(`"${label}": ${text} (page "${info.active}", ${info.layers.toLocaleString()} layers)`);
    if (info.active !== page_) fail(`"${label}" opened page "${info.active}", expected "${page_}"`);
    await page.waitForFunction(() => !document.querySelector('.demo-btn:disabled'), null, { timeout: 30_000 });
  }

  // fonts after the scene's text has been drawn
  const fonts = await page.evaluate(() => [...document.fonts].filter((f) => f.family.includes('Linora Inter')).map((f) => f.status));
  if (fonts.length !== 2 || fonts.some((s) => s !== 'loaded')) fail(`bundled font: ${fonts.join(', ') || 'not registered'}`);

  const outside = traffic.requests.filter((u) => !u.startsWith(`${ORIGIN}${BASE}`) && u !== `${ORIGIN}${BASE.slice(0, -1)}`);
  say(`requests: ${traffic.requests.length} (${[...new Set(traffic.requests.map((u) => u.replace(ORIGIN, '')))].join(', ')})`);
  say(`websockets: ${traffic.sockets.length}`);
  for (const u of outside) fail(`request outside ${BASE}: ${u}`);
  for (const u of traffic.sockets) fail(`WebSocket opened: ${u}`);
  for (const u of traffic.failed) fail(`failed: ${u}`);
  for (const e of traffic.errors) fail(`page error: ${e}`);
  await ctx.close();
  return { tti, clicks, requests: traffic.requests.length, sampleLayers: state.layers, gpu: state.gpu };
}

type AppName = 'demo' | 'app';
const URLS: Record<AppName, string> = { demo: `${ORIGIN}${BASE}`, app: `${ORIGIN}/` };

/**
 * Gets an empty page and lets it settle (a person clicks after the page has drawn). The demo opens on its sample
 * scene, so it generates on a new page, as its banner buttons do; the app's offline canvas starts empty.
 */
async function emptyPage(page: Page, app: AppName) {
  if (app === 'demo') {
    await page.getByRole('button', { name: 'Add page' }).click();
    await page.keyboard.press('Escape'); // keep the default name
    await page.waitForFunction(() => (globalThis as unknown as Win).editor!.scene.liveCount === 0);
  }
  await page.waitForTimeout(500);
}

async function perfRun(browser: Browser, app: AppName) {
  const a = await open(browser, URLS[app]);
  await emptyPage(a.page, app);
  const shapes = await generate(a.page, 'shapes');
  const view = await panZoom(a.page);
  const v1 = a.traffic.requests.filter((u) => u.includes('/v1/')).length;
  await a.ctx.close();
  const b = await open(browser, URLS[app]);
  await emptyPage(b.page, app);
  const site = await generate(b.page, 'site');
  await b.ctx.close();
  return { tti: a.tti, shapesMs: shapes.ms, shapesLayers: shapes.layers, siteMs: site.ms, siteLayers: site.layers, viewFps: view.fps, viewCpu: view.cpuAvg, v1Requests: v1 };
}

// ---------------------------------------------------------------------------------------------- main

if (!args['no-build']) build();
for (const dir of args.perf ? [DEMO_DIR, APP_DIR] : [DEMO_DIR]) if (!existsSync(join(dir, 'index.html'))) throw new Error(`${dir} has no build`);
const server = await serve();
const browser = await chromium.launch({ channel: args.channel === 'chromium' ? undefined : args.channel, headless: true });
const result: Record<string, unknown> = { date: new Date().toISOString(), browser: `${args.channel} ${browser.version()}` };
try {
  result.demo = await checkDemo(browser);
  if (args.perf) {
    const rows: Record<AppName, Awaited<ReturnType<typeof perfRun>>[]> = { demo: [], app: [] };
    for (let i = 0; i < RUNS; i++) {
      for (const app of (i % 2 ? ['app', 'demo'] : ['demo', 'app']) as AppName[]) {
        const r = await perfRun(browser, app);
        rows[app].push(r);
        say(`run ${i + 1} ${app}: first frame ${r1(r.tti)} ms, 1M shapes ${r1(r.shapesMs)} ms, 4,000 pages ${r1(r.siteMs)} ms (${r.siteLayers.toLocaleString()} layers), pan/zoom ${r1(r.viewFps)} fps, CPU ${r.viewCpu.toFixed(2)} ms`);
      }
    }
    const summary: Record<string, Record<string, number>> = {};
    for (const app of ['demo', 'app'] as AppName[]) {
      const rs = rows[app];
      summary[app] = {
        firstFrameMs: r1(median(rs.map((r) => r.tti))),
        shapes1MMs: r1(median(rs.map((r) => r.shapesMs))),
        site4000Ms: r1(median(rs.map((r) => r.siteMs))),
        panZoomFps: r1(median(rs.map((r) => r.viewFps))),
        panZoomCpuMs: Math.round(median(rs.map((r) => r.viewCpu)) * 100) / 100,
        v1Requests: Math.max(...rs.map((r) => r.v1Requests)),
      };
    }
    result.perf = { runs: RUNS, viewport: VIEWPORT, dpr: 2, rows, median: summary };
    say(`median of ${RUNS}: ${JSON.stringify(summary)}`);
    if (summary.demo.v1Requests) fail('the demo requested /v1 during the perf runs');
  }
} finally {
  await browser.close();
  server.close();
}
if (args.out) {
  mkdirSync(dirname(resolve(args.out)), { recursive: true });
  writeFileSync(resolve(args.out), JSON.stringify(result, null, 2) + '\n');
}
say(failures.length ? `\n${failures.length} failure(s)` : '\nPASS');
process.exit(failures.length ? 1 : 0);
