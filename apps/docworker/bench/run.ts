// WP-G bench: `npm run bench -w @linorahq/docworker [-- --pages 4000 --runs 200]`.
// Seeds a per-run database with the generated 4,000-page website (WP-A generateSite, ~682K nodes) on one
// page, then measures, each in its own process so RSS numbers are the tier's alone:
//   A. compaction from the empty seq-0 snapshot + 4,000 CREATE_BULK journal rows (worst case);
//   B. compaction from the 682K-node snapshot + a 20,000-op tail (the ADR 0010 threshold);
//   C. the real doc worker (main.ts --mode=worker): cold materialization, warm query p50/p99 per query type,
//      RSS idle and under 8-way concurrent load, outline size with MCP defaults.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDoc, generateSite, type Doc } from '@linorahq/doc';
import { generateTokenKey, parseTokenKeys, signToken } from '@linorahq/server-common';
import { createTestDatabase } from '@linorahq/server-common/testing';
import { ByteWriter, DOC_RULES_VERSION, OpKind, Prop, formatNodeId, writeOps, type Op } from '@linorahq/shared';
import { addPage, seedTenant } from '../test/helpers.ts';

const args = process.argv.slice(2);
const arg = (name: string, dflt: number) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : dflt;
};
const PAGES = arg('pages', 4000);
const RUNS = arg('runs', 200);
const HERE = import.meta.dirname;
const MAIN = resolve(HERE, '../src/main.ts');

function line(label: string, value: string): void {
  process.stdout.write(`${label.padEnd(64)} ${value}\n`);
}

function pct(xs: number[], p: number): number {
  const s = xs.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

function enc(ops: readonly Op[]): Buffer {
  const w = new ByteWriter(1 << 16);
  writeOps(w, ops);
  return Buffer.from(w.finish());
}

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
    s.on('error', rej);
  });
}

function rssMb(pid: number): number {
  return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)]).toString().trim()) / 1024;
}

function runChild(file: string, argv: string[]): Promise<Record<string, any>> {
  return new Promise((res, rej) => {
    const p = spawn(process.execPath, [file, ...argv], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('exit', (code) => (code === 0 ? res(JSON.parse(out.trim().split('\n').pop()!)) : rej(new Error(`${file} exited ${code}`))));
  });
}

const db = await createTestDatabase();
const blobDir = mkdtempSync(join(tmpdir(), 'linora-dw-bench-'));
let worker: ChildProcess | null = null;
try {
  const t = await seedTenant(db);
  const pageId = t.pageId;
  process.stdout.write(`seeding ${PAGES} website pages...\n`);
  const site = generateSite(PAGES, { client: 7 });
  const doc: Doc = createDoc(pageId, { trackChanges: false });
  let seq = 0;
  let rows: Record<string, unknown>[] = [];
  const flush = async () => {
    if (!rows.length) return;
    await db.sql`insert into page_ops ${db.sql(rows as never, 'page_id', 'seq', 'client_id', 'client_seq', 'user_id', 'rules_version', 'ops')}`;
    rows = [];
  };
  let journalBytes = 0;
  for (const block of site.blocks) {
    const ops: Op[] = [{ k: OpKind.CREATE_BULK, block }];
    doc.apply(ops, { origin: 'sequenced', client: 7 });
    doc.seq = ++seq;
    const b = enc(ops);
    journalBytes += b.length;
    rows.push({ page_id: pageId, seq, client_id: 7, client_seq: seq, user_id: t.userId, rules_version: DOC_RULES_VERSION, ops: b });
    if (rows.length >= 200) await flush();
  }
  await flush();
  await db.sql`update pages set head_seq = ${seq}, tail_ops = ${seq}, tail_bytes = ${journalBytes} where id = ${pageId}`;
  line('page nodes', `${doc.nodeCount.toLocaleString()} (root children ${doc.childCount(0)})`);
  line('journal (CREATE_BULK rows)', `${seq} rows, ${(journalBytes / 1048576).toFixed(1)} MiB`);

  // A. compaction from seq 0 + whole journal
  const a = await runChild(join(HERE, 'compact-child.ts'), [db.url, blobDir, pageId, 'blob']);
  line('A. compaction: empty snapshot + 4,000 bulk rows (682K nodes)', `${(a.ms.total / 1000).toFixed(2)} s, peak RSS ${a.maxRssMb.toFixed(0)} MB  [target < 5 s, < 600 MB]`);
  line('   phases ms (load/replay/encode/gzip/save)', `${[a.ms.load, a.ms.replay, a.ms.encode, a.ms.gzip, a.ms.save].map((x: number) => x.toFixed(0)).join(' / ')}`);
  line('   snapshot raw / gzip / structure gzip', `${(a.rawBytes / 1048576).toFixed(1)} / ${(a.storedBytes / 1048576).toFixed(1)} / ${(a.structBytes / 1048576).toFixed(1)} MiB`);
  const refHash = (await import('node:crypto')).createHash('sha256').update(doc.encodeSnapshot()).digest('hex');
  line('   content hash == in-memory replay', a.contentHash === refHash ? 'yes' : `NO (${a.contentHash} vs ${refHash})`);

  // B. 20,000-op tail of SETs (4,000 batches x 5) on random nodes, then compaction from the 682K snapshot
  const ids: number[] = [];
  doc.forEachPreorder(0, (h) => void (h > 0 && ids.push(doc.idOf(h))));
  let r = 12345;
  const rnd = () => ((r = (Math.imul(r, 1103515245) + 12345) >>> 0) / 4294967296);
  rows = [];
  let tailBytes = 0;
  const tailStart = seq;
  for (let b = 0; b < 4000; b++) {
    const ops: Op[] = [];
    for (let k = 0; k < 5; k++) ops.push({ k: OpKind.SET, id: ids[Math.floor(rnd() * ids.length)], props: [{ p: Prop.X, v: Math.fround(rnd() * 1000) }, { p: Prop.Y, v: Math.fround(rnd() * 1000) }] });
    doc.apply(ops, { origin: 'sequenced', client: 8 });
    doc.seq = ++seq;
    const e = enc(ops);
    tailBytes += e.length;
    rows.push({ page_id: pageId, seq, client_id: 8, client_seq: seq, user_id: t.userId, rules_version: DOC_RULES_VERSION, ops: e });
    if (rows.length >= 500) await flush();
  }
  await flush();
  await db.sql`update pages set head_seq = ${seq}, tail_ops = tail_ops + 20000, tail_bytes = tail_bytes + ${tailBytes} where id = ${pageId}`;
  const bRes = await runChild(join(HERE, 'compact-child.ts'), [db.url, blobDir, pageId, 'blob']);
  line('B. compaction: 682K snapshot + 20,000-op tail', `${(bRes.ms.total / 1000).toFixed(2)} s, peak RSS ${bRes.maxRssMb.toFixed(0)} MB  [target < 5 s, < 600 MB]`);
  line('   phases ms (load/replay/encode/gzip/save)', `${[bRes.ms.load, bRes.ms.replay, bRes.ms.encode, bRes.ms.gzip, bRes.ms.save].map((x: number) => x.toFixed(0)).join(' / ')}`);
  const refHash2 = (await import('node:crypto')).createHash('sha256').update(doc.encodeSnapshot()).digest('hex');
  line('   content hash == in-memory replay', bRes.contentHash === refHash2 ? 'yes' : 'NO');
  void tailStart;

  // C. worker process: a 2,000-op tail on top so materialization includes replay
  rows = [];
  for (let b = 0; b < 400; b++) {
    const ops: Op[] = [];
    for (let k = 0; k < 5; k++) ops.push({ k: OpKind.SET, id: ids[Math.floor(rnd() * ids.length)], props: [{ p: Prop.NAME, v: `Edited ${b}.${k}` }] });
    doc.apply(ops, { origin: 'sequenced', client: 8 });
    doc.seq = ++seq;
    rows.push({ page_id: pageId, seq, client_id: 8, client_seq: seq, user_id: t.userId, rules_version: DOC_RULES_VERSION, ops: enc(ops) });
  }
  await flush();
  const small = await addPage(db, t);
  const raw = generateTokenKey('b1');
  const ring = parseTokenKeys(raw);
  const port = await freePort();
  worker = spawn(process.execPath, [MAIN, '--mode=worker'], {
    env: { ...process.env, NODE_ENV: 'production', LINORA_LOG_LEVEL: 'warn', DATABASE_URL: db.url, LINORA_TOKEN_KEYS: raw, LINORA_BLOB_DIR: blobDir, LINORA_DOCWORKER_PORT: String(port), LINORA_DOCWORKER_METRICS_PORT: '-1', LINORA_DOCWORKER_MAX_BYTES: String(1024 * 1024 * 1024), LINORA_REALTIME_URL: '', LINORA_REALTIME_INTERNAL_URL: '' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const base = `http://127.0.0.1:${port}/v1/files/${t.fileId}/pages/`;
  const now = Math.floor(Date.now() / 1000);
  const token = signToken(ring, { typ: 'svc', v: 1, svc: 'api', fid: t.fileId, iat: now, exp: now + 3600 });
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const req = async (pid: string, path: string, body?: unknown): Promise<{ ms: number; status: number; text: string }> => {
    const t0 = performance.now();
    const res = await fetch(base + pid + '/' + path, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    return { ms: performance.now() - t0, status: res.status, text };
  };
  for (let i = 0; i < 100; i++) {
    try {
      if ((await req(small, 'summary')).status === 200) break;
    } catch {
      await new Promise((r2) => setTimeout(r2, 100));
    }
  }
  const idle = rssMb(worker.pid!);
  const cold = await req(pageId, 'summary');
  if (cold.status !== 200) throw new Error(`cold summary ${cold.status}: ${cold.text}`);
  line('C. cold materialization (snapshot + 2,000-op tail) via HTTP', `${cold.ms.toFixed(0)} ms  [target < 1.5 s]`);
  const loaded = rssMb(worker.pid!);
  line('   worker RSS idle / with the 682K page cached', `${idle.toFixed(0)} / ${loaded.toFixed(0)} MB`);

  const sample = ids.filter((_, i) => i % 6800 === 0).slice(0, 100).map(formatNodeId);
  const frameIds = [];
  for (let c = doc.firstChild(0); c >= 0 && frameIds.length < 20; c = doc.cols.nextSibling[c]) if (doc.kindOf(doc.idOf(c)) === 9) frameIds.push(formatNodeId(doc.idOf(c)));
  const queries: [string, string, unknown?][] = [
    ['summary', 'summary'],
    ['outline (MCP default: depth 2, 200 nodes)', 'outline'],
    ['outline (depth 2, 100 nodes)', 'outline?maxNodes=100'],
    ['outline of one frame (depth 3, 200)', `outline?root=${frameIds[3]}&depth=3`],
    ['search name substring "pricing", limit 100', 'nodes/search', { name: 'pricing', limit: 100 }],
    ['search text "the", limit 100', 'nodes/search', { text: 'the', limit: 100 }],
    ['search types [text], limit 100', 'nodes/search', { types: ['text'], limit: 100 }],
    ['search nameRegex "^Blog \\\\d+$"', 'nodes/search', { nameRegex: '^Blog \\d+$', limit: 100 }],
    ['search region 2000x2000 intersects', 'nodes/search', { region: { x: 0, y: 0, w: 2000, h: 2000 }, limit: 100 }],
    ['search within frame, maxDepth 2', 'nodes/search', { within: frameIds[5], maxDepth: 2, limit: 100 }],
    ['getNodes 100 ids, default fields', 'nodes/get', { ids: sample }],
    ['getNodes 1 frame + subtree, all fields', 'nodes/get', { ids: [frameIds[7]], childDepth: 64, fields: ['all'] }],
    ['changes since head-100', `changes?since=${seq - 100}`],
    ['render one frame PNG 512', `render?ids=${frameIds[2]}&maxSize=512`],
  ];
  const out: Record<string, { p50: number; p99: number }> = {};
  for (const [label, path, body] of queries) {
    for (let i = 0; i < 5; i++) await req(pageId, path, body);
    const xs: number[] = [];
    const n = path.startsWith('render') ? Math.min(RUNS, 30) : RUNS;
    for (let i = 0; i < n; i++) {
      const res = await req(pageId, path, body);
      if (res.status !== 200) throw new Error(`${label}: ${res.status} ${res.text.slice(0, 200)}`);
      xs.push(res.ms);
    }
    out[label] = { p50: pct(xs, 50), p99: pct(xs, 99) };
    line(`   warm ${label}`, `p50 ${pct(xs, 50).toFixed(1)} ms, p99 ${pct(xs, 99).toFixed(1)} ms`);
  }
  const ol = await req(pageId, 'outline');
  const olText = JSON.parse(ol.text).outline as string;
  line('   outline (MCP defaults) size', `${olText.split('\n').length} lines, ${olText.length} chars (~${Math.round(olText.length / 3.6)} tokens at 3.6 chars/token)`);
  const ol100 = JSON.parse((await req(pageId, 'outline?maxNodes=100')).text).outline as string;
  line('   outline (maxNodes 100) size', `${ol100.split('\n').length} lines, ${ol100.length} chars (~${Math.round(ol100.length / 3.6)} tokens)`);

  // RSS under 8-way concurrent load for ~5 s
  let maxRss = 0;
  const stopAt = Date.now() + 5000;
  let done = 0;
  const loop = async () => {
    let i = 0;
    while (Date.now() < stopAt) {
      const [, path, body] = queries[i++ % (queries.length - 1)];
      await req(pageId, path, body);
      done++;
    }
  };
  const sampler = setInterval(() => (maxRss = Math.max(maxRss, rssMb(worker!.pid!))), 200);
  await Promise.all(Array.from({ length: 8 }, loop));
  clearInterval(sampler);
  line('   RSS under 8-way load (max) / requests per s', `${maxRss.toFixed(0)} MB / ${(done / 5).toFixed(0)}`);
} finally {
  if (worker && worker.exitCode === null) {
    await new Promise<void>((r) => {
      worker!.once('exit', () => r());
      worker!.kill('SIGTERM');
    });
  }
  await db.drop();
}
