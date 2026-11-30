#!/usr/bin/env node
// deploy/measure-rss.mjs: RSS of each server started from src/ (.ts, Node type-stripping) vs dist/ (plain JS,
// `npm run build:server`). Results are recorded in docs/ops/build.md (ADR 0902).
//
//   node --env-file-if-exists=.env deploy/measure-rss.mjs [--runs 3] [--only api,realtime] [--json out.json]
//
// Needs DATABASE_URL and LINORA_TOKEN_KEYS. Point DATABASE_URL at a scratch database: the compactor claims jobs.
// Servers listen on private ports (18787-18790, 19464-19467) so running dev servers are not disturbed.
// Each run starts src and dist alternately (ABBA across runs), waits for /healthz, samples RSS after 3 s idle,
// sends 300 light requests, and samples again. The table shows medians over runs. Zero dependencies.

import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const root = resolve(import.meta.dirname, '..');
const { values: args } = parseArgs({
  options: { runs: { type: 'string', default: '3' }, only: { type: 'string' }, json: { type: 'string' } },
});
const runs = Math.max(1, Number(args.runs));

const API = 'http://127.0.0.1:18787';
const SERVERS = [
  {
    name: 'api',
    entry: 'apps/api/src/main',
    env: { LINORA_API_HOST: '127.0.0.1', LINORA_API_PORT: '18787', LINORA_API_METRICS_PORT: '19465', LINORA_DOCWORKER_URLS: '', LINORA_REALTIME_URL: 'ws://127.0.0.1:18788' },
    ready: 'http://127.0.0.1:19465/healthz',
    warm: `${API}/v1/me`,
  },
  {
    name: 'realtime',
    entry: 'apps/realtime/src/main',
    env: { LINORA_REALTIME_HOST: '127.0.0.1', LINORA_REALTIME_PORT: '18788', LINORA_REALTIME_METRICS_PORT: '19464' },
    ready: 'http://127.0.0.1:18788/healthz',
    warm: 'http://127.0.0.1:19464/metrics',
  },
  {
    name: 'docworker',
    entry: 'apps/docworker/src/main',
    argv: ['--mode=worker'],
    env: { LINORA_DOCWORKER_HOST: '127.0.0.1', LINORA_DOCWORKER_PORT: '18790', LINORA_DOCWORKER_METRICS_PORT: '19466', LINORA_REALTIME_URL: '', LINORA_REALTIME_INTERNAL_URL: '' },
    ready: 'http://127.0.0.1:19466/healthz',
    warm: 'http://127.0.0.1:19466/metrics',
  },
  {
    name: 'compactor',
    entry: 'apps/docworker/src/main',
    argv: ['--mode=compactor'],
    env: { LINORA_DOCWORKER_HOST: '127.0.0.1', LINORA_COMPACTOR_METRICS_PORT: '19467' },
    ready: 'http://127.0.0.1:19467/healthz',
    warm: 'http://127.0.0.1:19467/metrics',
  },
  {
    name: 'mcp',
    entry: 'apps/mcp/src/main',
    env: { LINORA_MCP_TRANSPORT: 'http', LINORA_MCP_HOST: '127.0.0.1', LINORA_MCP_PORT: '18789', LINORA_URL: API },
    ready: 'http://127.0.0.1:18789/healthz',
    warm: 'http://127.0.0.1:18789/healthz',
  },
].filter((s) => !args.only || args.only.split(',').includes(s.name));

const VARIANTS = {
  src: (s) => [join(root, `${s.entry}.ts`)],
  // --no-strip-types: a stray .ts in dist fails loudly instead of silently loading the stripper.
  dist: (s) => ['--no-strip-types', join(root, 'dist', `${s.entry}.js`)],
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
/** RSS in MiB (/proc on Linux, ps elsewhere), the number an operator sees. */
const rssMiB = (pid) =>
  process.platform === 'linux'
    ? Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))[1]) / 1024
    : Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim()) / 1024;
async function sampleRss(pid) {
  const xs = [];
  for (let i = 0; i < 5; i++) xs.push(rssMiB(pid)), await sleep(100);
  return median(xs);
}

async function waitReady(url, child, ms = 30_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (child.exitCode !== null) throw new Error(`exited with ${child.exitCode} before ready`);
    try {
      const res = await fetch(url);
      await res.arrayBuffer();
      if (res.ok) return;
    } catch {}
    await sleep(100);
  }
  throw new Error(`not ready after ${ms} ms (${url})`);
}

async function measure(server, variant) {
  // production mode against a scratch database, which may use the dev password (ADR 0906)
  const env = { ...process.env, NODE_ENV: 'production', LINORA_ALLOW_DEV_SECRETS: '1', LINORA_LOG_LEVEL: 'warn', ...server.env };
  const child = spawn(process.execPath, [...VARIANTS[variant](server), ...(server.argv ?? [])], { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-2000)));
  const exited = new Promise((r) => child.once('exit', r));
  try {
    await waitReady(server.ready, child);
    await sleep(3000);
    const idle = await sampleRss(child.pid);
    for (let i = 0; i < 300; i++) {
      const res = await fetch(server.warm).catch(() => null);
      await res?.arrayBuffer();
    }
    await sleep(1000);
    const warm = await sampleRss(child.pid);
    return { idle, warm };
  } catch (err) {
    throw new Error(`${server.name} (${variant}): ${err.message}\n${stderr}`);
  } finally {
    child.kill('SIGTERM');
    const t = setTimeout(() => child.kill('SIGKILL'), 10_000);
    await exited;
    clearTimeout(t);
  }
}

const results = {};
for (let run = 0; run < runs; run++) {
  for (const server of SERVERS) {
    const order = run % 2 ? ['dist', 'src'] : ['src', 'dist'];
    for (const variant of order) {
      const r = await measure(server, variant);
      ((results[server.name] ??= { src: [], dist: [] })[variant]).push(r);
      process.stderr.write(`run ${run + 1}/${runs} ${server.name.padEnd(9)} ${variant.padEnd(4)} idle ${r.idle.toFixed(1)} MiB, warm ${r.warm.toFixed(1)} MiB\n`);
    }
  }
}

const rows = Object.entries(results).map(([name, r]) => {
  const m = (v, k) => median(r[v].map((x) => x[k]));
  return { name, srcIdle: m('src', 'idle'), distIdle: m('dist', 'idle'), srcWarm: m('src', 'warm'), distWarm: m('dist', 'warm') };
});
const f = (x) => x.toFixed(1);
const pct = (a, b) => `${(((b - a) / a) * 100).toFixed(0)}%`;
let out = `RSS, MiB (median of ${runs} runs; ${process.platform} ${process.arch}, Node ${process.version})\n\n`;
out += '| Server | src idle | dist idle | saved | src warm | dist warm | saved |\n|---|---|---|---|---|---|---|\n';
for (const r of rows) out += `| ${r.name} | ${f(r.srcIdle)} | ${f(r.distIdle)} | ${f(r.srcIdle - r.distIdle)} (${pct(r.srcIdle, r.distIdle)}) | ${f(r.srcWarm)} | ${f(r.distWarm)} | ${f(r.srcWarm - r.distWarm)} (${pct(r.srcWarm, r.distWarm)}) |\n`;
process.stdout.write(out);
if (args.json) writeFileSync(args.json, `${JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version, runs, rows, raw: results }, null, 2)}\n`);
