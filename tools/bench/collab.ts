// Multiplayer smoke test (WP-E1): two editors in one page on a LocalHub. Checks that ops reach the
// other replica, remote cursors and selections show, a peer's drag previews through the engine's
// remote slots (ADR 0501) before any op is sent, the committed move and undo propagate, and both
// replicas end byte-identical. Usage: node tools/bench/collab.ts [--port 5199] [--shots <dir>]
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { serveBuilds } from './serve.ts';
import { HARNESS_DIR, defaultCacheDir } from './trees.ts';

const { values: args } = parseArgs({ options: { port: { type: 'string', default: '5199' }, shots: { type: 'string' } } });
const out = join(defaultCacheDir(), `collab-${process.pid}`);
const { build } = await import('vite');
await build({ root: HARNESS_DIR, configFile: false, base: './', logLevel: 'warn', build: { outDir: out, emptyOutDir: true, rollupOptions: { input: { collab: join(HARNESS_DIR, 'collab.html') } } } });
const server = await serveBuilds({ app: out }, Number(args.port));
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await (await browser.newContext({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 })).newPage();
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => {
  // WebGL errors are console warnings, not exceptions (e.g. a uniform set through the other program's location)
  if (/WebGL|GL_INVALID/.test(m.text())) errors.push(m.text());
});
let fails = 0;
const check = (ok: boolean, what: string) => {
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${what}\n`);
  if (!ok) fails++;
};
const wait = (ms: number) => page.waitForTimeout(ms);
const shot = async (name: string) => {
  if (!args.shots) return;
  mkdirSync(resolve(args.shots), { recursive: true });
  writeFileSync(join(resolve(args.shots), `${name}.png`), await page.screenshot());
};
type E = { doc: { nodeCount: number; encodeSnapshot(): Uint8Array; firstChild(h: number): number; cols: { x: Float32Array } }; renderer: { remoteMask: number }; session: { peers(): Map<number, { cursor: unknown; drag: unknown; selection: { mode: string; ids?: number[] } }> }; selection: Int32Array };
const ed = (i: number) => `(globalThis.editors[${i}])`;
try {
  await page.goto(server.url('app') + 'collab.html');
  await page.waitForFunction(() => (globalThis as unknown as { editors?: unknown[] }).editors?.length === 2);
  await wait(300);
  // A draws a rectangle (left half)
  await page.keyboard.press('r');
  await page.mouse.move(300, 300);
  await page.mouse.down();
  await page.mouse.move(380, 360, { steps: 6 });
  await page.mouse.up();
  await wait(400);
  const counts = await page.evaluate(`[${ed(0)}.doc.nodeCount, ${ed(1)}.doc.nodeCount]`);
  check(JSON.stringify(counts) === '[2,2]', `A's new rectangle reached B (nodes ${JSON.stringify(counts)})`);
  // presence: A's cursor and selection visible to B
  await page.mouse.move(340, 330);
  await wait(300);
  const peer = await page.evaluate(`(() => { const p = [...${ed(1)}.session.peers().values()][0]; return p ? { cursor: !!p.cursor, sel: p.selection.mode === 'ids' ? p.selection.ids.length : -1 } : null; })()`);
  check(!!peer && (peer as { cursor: boolean }).cursor, `B sees A's cursor (${JSON.stringify(peer)})`);
  check(!!peer && (peer as { sel: number }).sel === 1, 'B sees A selecting one layer');
  // A drags the rectangle and holds: B previews through a remote slot, doc unchanged
  const x0 = (await page.evaluate(`${ed(1)}.doc.cols.x[${ed(1)}.doc.firstChild(0)]`)) as number;
  await page.mouse.move(340, 330);
  await page.mouse.down();
  await page.mouse.move(420, 380, { steps: 8 });
  await wait(400);
  const mid = (await page.evaluate(`({ mask: ${ed(1)}.renderer.remoteMask, x: ${ed(1)}.doc.cols.x[${ed(1)}.doc.firstChild(0)] })`)) as { mask: number; x: number };
  check(mid.mask !== 0, `B draws A's live drag with a remote slot (mask ${mid.mask})`);
  check(mid.x === x0, 'no op sent during the drag (B doc unchanged)');
  await shot('collab-drag');
  await page.mouse.up();
  await wait(500);
  const after = (await page.evaluate(`({ mask: ${ed(1)}.renderer.remoteMask, x: ${ed(1)}.doc.cols.x[${ed(1)}.doc.firstChild(0)] })`)) as { mask: number; x: number };
  check(Math.abs(after.x - (x0 + 80)) < 2, `B received the committed move (x ${x0} -> ${after.x})`);
  check(after.mask === 0, 'B released the remote slot after the drag');
  // undo on A propagates to B
  await page.keyboard.press('Meta+z');
  await wait(500);
  const undone = (await page.evaluate(`${ed(1)}.doc.cols.x[${ed(1)}.doc.firstChild(0)]`)) as number;
  check(undone === x0, `A's undo reached B (x ${undone})`);
  // B edits too: replicas converge byte-identical
  await page.mouse.move(1100, 300);
  await page.keyboard.press('o');
  await page.mouse.down();
  await page.mouse.move(1180, 380, { steps: 6 });
  await page.mouse.up();
  await wait(600);
  const same = await page.evaluate(`(() => { const a = ${ed(0)}.doc.encodeSnapshot(), b = ${ed(1)}.doc.encodeSnapshot(); return a.length === b.length && a.every((v, i) => v === b[i]); })()`);
  check(same === true, 'both replicas byte-identical after edits from both sides');
  await shot('collab-end');
  check(errors.length === 0, `no page errors or WebGL warnings${errors.length ? `: ${errors.slice(0, 3).join(' | ')}` : ''}`);
} finally {
  await browser.close();
  await server.close();
}
process.stdout.write(fails ? `collab smoke FAILED (${fails})\n` : 'collab smoke passed\n');
if (fails) process.exitCode = 1;
