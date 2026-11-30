// API load benchmark (api.md acceptance: p99 < 20 ms for metadata routes at 1k RPS on one instance;
// snapshot streaming <= 1 MiB per concurrent download). Runs the real process (src/main.ts) against a
// fresh database, seeds users/projects/files through the API, then drives an open-loop constant-rate
// mix (latency measured from the scheduled send time, so queueing is not hidden). Repeats and reports
// the median run because the machine may be shared.
//   node --env-file-if-exists=.env apps/api/bench/load.ts [--rps 1000] [--seconds 15] [--runs 3]
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { request, Agent } from 'node:http';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { generateTokenKey } from '@linorahq/server-common';
import { createTestDatabase } from '@linorahq/server-common/testing';
import { SNAPSHOT_CHUNK_BYTES } from '@linorahq/shared';

const arg = (name: string, d: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : d;
};
const RPS = arg('rps', 1000);
const SECONDS = arg('seconds', 15);
const RUNS = arg('runs', 3);
const USERS = arg('users', 200);

const freePort = () => new Promise<number>((r) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const p = (s.address() as { port: number }).port;
    s.close(() => r(p));
  });
});

const agent = new Agent({ keepAlive: true, maxSockets: 256 });
let base = '';
function call(method: string, path: string, headers: Record<string, string>, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((res, rej) => {
    const h: Record<string, string> = { ...headers };
    if (body !== undefined) {
      h['content-type'] = 'application/json';
      h['content-length'] = String(Buffer.byteLength(body));
    }
    const req = request(base + path, { method, headers: h, agent }, (r) => {
      let text = '';
      r.setEncoding('utf8');
      r.on('data', (c) => (text += c));
      r.on('end', () => res({ status: r.statusCode!, text }));
    });
    req.on('error', rej);
    req.end(body);
  });
}

function quantile(sorted: number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

async function metric(port: number, name: string): Promise<number> {
  const r = await fetch(`http://127.0.0.1:${port}/metrics`);
  const m = new RegExp(`^${name} (\\S+)$`, 'm').exec(await r.text());
  return m ? Number(m[1]) : NaN;
}

async function main() {
  const db = await createTestDatabase();
  const port = await freePort();
  const mport = await freePort();
  base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    LINORA_LOG_LEVEL: 'warn',
    DATABASE_URL: db.url,
    LINORA_TOKEN_KEYS: generateTokenKey('bench'),
    LINORA_API_PORT: String(port),
    LINORA_API_HOST: '127.0.0.1',
    LINORA_API_METRICS_PORT: String(mport),
    LINORA_ALLOWED_ORIGINS: 'http://bench.test',
    LINORA_COOKIE_SECURE: 'false',
    LINORA_API_RATE_IP_PER_SEC: '1000000',
    LINORA_API_RATE_IP_BURST: '1000000',
    LINORA_API_RATE_TOKEN_PER_SEC: '100000',
    LINORA_API_RATE_TOKEN_BURST: '100000',
    LINORA_API_AUTH_BURST: '10000',
    LINORA_ARGON2_CONCURRENCY: '2',
  };
  const child: ChildProcess = spawn(process.execPath, [resolve(import.meta.dirname, '../src/main.ts')], { env, stdio: ['ignore', 'inherit', 'inherit'] });
  try {
    for (let i = 0; i < 100; i++) {
      try {
        await fetch(`http://127.0.0.1:${mport}/healthz`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    // ---- seed through the public API
    console.log(`api RSS at start: ${((await metric(mport, 'process_resident_memory_bytes')) / 2 ** 20).toFixed(0)} MB`);
    const t0 = performance.now();
    type Seed = { pat: string; projectId: string; fileId: string; pageId: string };
    const seeds: Seed[] = await Promise.all(Array.from({ length: USERS }, async (_, i) => {
      const su = await fetch(`${base}/v1/auth/signup`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://bench.test' }, body: JSON.stringify({ email: `b${i}@bench.test`, password: 'bench password 1', name: `B${i}` }) });
      const cookie = su.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
      const csrf = su.headers.get('x-csrf-token')!;
      const h = { 'content-type': 'application/json', origin: 'http://bench.test', cookie, 'x-csrf-token': csrf };
      const tok = await (await fetch(`${base}/v1/tokens`, { method: 'POST', headers: h, body: JSON.stringify({ name: 'bench', scopes: ['files:read', 'files:write', 'projects:admin'] }) })).json();
      const auth = { authorization: `Bearer ${tok.secret}` };
      const p = JSON.parse((await call('POST', '/v1/projects', auth, JSON.stringify({ name: `P${i}` }))).text);
      let f: { file: { id: string }; pages: { id: string }[] } | null = null;
      for (let k = 0; k < 5; k++) f = JSON.parse((await call('POST', `/v1/projects/${p.id}/files`, auth, JSON.stringify({ name: `F${k}` }))).text);
      for (let k = 0; k < 4; k++) await call('POST', `/v1/files/${f!.file.id}/pages`, auth, JSON.stringify({ name: `Page ${k + 2}` }));
      return { pat: tok.secret, projectId: p.id, fileId: f!.file.id, pageId: f!.pages[0].id };
    }));
    console.log(`seeded ${USERS} users x (1 project, 5 files, 5 pages) in ${((performance.now() - t0) / 1000).toFixed(1)} s; api RSS after the signup burst (argon2id, ${env.LINORA_ARGON2_CONCURRENCY} x 64 MiB): ${((await metric(mport, 'process_resident_memory_bytes')) / 2 ** 20).toFixed(0)} MB`);

    // ---- metadata mix (reads dominate; ~6% writes)
    const mix: { w: number; name: string; make: (s: Seed, i: number) => [string, string, string?] }[] = [
      { w: 30, name: 'getFile', make: (s) => ['GET', `/v1/files/${s.fileId}`] },
      { w: 15, name: 'listProjects', make: () => ['GET', '/v1/projects'] },
      { w: 15, name: 'listFiles', make: (s) => ['GET', `/v1/projects/${s.projectId}/files`] },
      { w: 10, name: 'me', make: () => ['GET', '/v1/me'] },
      { w: 15, name: 'realtimeToken', make: (s) => ['POST', '/v1/realtime/token', JSON.stringify({ fileId: s.fileId })] },
      { w: 9, name: 'listMembers', make: (s) => ['GET', `/v1/projects/${s.projectId}/members`] },
      { w: 4, name: 'updateFile', make: (s, i) => ['PATCH', `/v1/files/${s.fileId}`, JSON.stringify({ name: `F${i}` })] },
      { w: 2, name: 'updatePage', make: (s, i) => ['PATCH', `/v1/files/${s.fileId}/pages/${s.pageId}`, JSON.stringify({ name: `Page ${i}` })] },
    ];
    const table: number[] = [];
    mix.forEach((m, idx) => { for (let k = 0; k < m.w; k++) table.push(idx); });

    const results: { p50: number; p99: number; max: number; errors: number; achieved: number; rssMb: number; cpuPct: number }[] = [];
    for (let run = 0; run < RUNS + 1; run++) {
      const warm = run === 0;
      const total = (warm ? 3 : SECONDS) * RPS;
      const lat = new Float64Array(total);
      let errors = 0;
      let done = 0;
      const cpu0 = await metric(mport, 'process_cpu_seconds_total');
      const start = performance.now();
      await new Promise<void>((finish) => {
        let sent = 0;
        const tick = () => {
          const due = Math.min(total, Math.floor(((performance.now() - start) / 1000) * RPS));
          for (; sent < due; sent++) {
            const i = sent;
            const scheduled = start + (i / RPS) * 1000;
            const s = seeds[i % seeds.length];
            const m = mix[table[i % table.length]];
            const [method, path, body] = m.make(s, i);
            call(method, path, { authorization: `Bearer ${s.pat}` }, body).then((r) => {
              lat[i] = performance.now() - scheduled;
              if (r.status >= 400) errors++;
            }, () => {
              lat[i] = performance.now() - scheduled;
              errors++;
            }).finally(() => {
              if (++done === total) finish();
            });
          }
          if (sent < total) setTimeout(tick, 1);
        };
        tick();
      });
      const wall = (performance.now() - start) / 1000;
      if (warm) continue;
      const sorted = Array.from(lat).sort((a, b) => a - b);
      const cpu1 = await metric(mport, 'process_cpu_seconds_total');
      const rss = await metric(mport, 'process_resident_memory_bytes');
      const r = { p50: quantile(sorted, 0.5), p99: quantile(sorted, 0.99), max: sorted[sorted.length - 1], errors, achieved: total / wall, rssMb: rss / 2 ** 20, cpuPct: ((cpu1 - cpu0) / wall) * 100 };
      results.push(r);
      console.log(`run ${run}: ${r.achieved.toFixed(0)} req/s  p50 ${r.p50.toFixed(2)} ms  p99 ${r.p99.toFixed(2)} ms  max ${r.max.toFixed(1)} ms  errors ${errors}  api RSS ${r.rssMb.toFixed(0)} MB  api CPU ${r.cpuPct.toFixed(0)}%`);
    }
    results.sort((a, b) => a.p99 - b.p99);
    const med = results[Math.floor(results.length / 2)];
    console.log(`MEDIAN of ${RUNS}: ${RPS} RPS target, p50 ${med.p50.toFixed(2)} ms, p99 ${med.p99.toFixed(2)} ms, errors ${med.errors}, RSS ${med.rssMb.toFixed(0)} MB, CPU ${med.cpuPct.toFixed(0)}% of one core`);

    // ---- snapshot streaming memory: 64 concurrent slow downloads of an 8 MiB PG-chunked snapshot
    const s0 = seeds[0];
    const payload = randomBytes(8 * SNAPSHOT_CHUNK_BYTES);
    const gz = gzipSync(payload, { level: 0 });
    await db.sql`insert into page_snapshots (page_id, seq, format, codec, rules_version, node_count, raw_bytes, stored_bytes, struct_bytes, blob_key, content_hash)
      values (${s0.pageId}, 1, 1, 1, 1, 1, ${payload.length}, ${gz.length}, 0, null, ${Buffer.alloc(32)})`;
    for (let i = 0, idx = 0; i < gz.length; i += SNAPSHOT_CHUNK_BYTES, idx++) {
      await db.sql`insert into page_snapshot_chunks (page_id, seq, part, idx, data) values (${s0.pageId}, 1, 0, ${idx}, ${gz.subarray(i, i + SNAPSHOT_CHUNK_BYTES)})`;
    }
    const rss0 = await metric(mport, 'process_resident_memory_bytes');
    let peak = rss0;
    let peakAb = 0;
    const poll = setInterval(async () => {
      peak = Math.max(peak, await metric(mport, 'process_resident_memory_bytes'));
      peakAb = Math.max(peakAb, await metric(mport, 'nodejs_array_buffers_bytes'));
    }, 20);
    const N = 64;
    await Promise.all(Array.from({ length: N }, () => new Promise<void>((res, rej) => {
      const req = request(`${base}/v1/files/${s0.fileId}/pages/${s0.pageId}/snapshot`, { headers: { authorization: `Bearer ${s0.pat}` }, agent: false }, (r) => {
        let n = 0;
        r.on('data', (c: Buffer) => {
          n += c.length;
          r.pause();
          setTimeout(() => r.resume(), 2);
        });
        r.on('end', () => (n === gz.length ? res() : rej(new Error(`short read ${n}`))));
      });
      req.on('error', rej);
      req.end();
    })));
    clearInterval(poll);
    console.log(`snapshot streaming: ${N} concurrent slow downloads of ${(gz.length / 2 ** 20).toFixed(1)} MiB: API RSS +${((peak - rss0) / 2 ** 20).toFixed(1)} MiB (${((peak - rss0) / N / 2 ** 20).toFixed(2)} MiB per download), peak ArrayBuffers ${(peakAb / 2 ** 20).toFixed(1)} MiB (${(peakAb / N / 2 ** 20).toFixed(2)} MiB per download)`);
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((r) => child.once('exit', r));
    }
    agent.destroy();
    await db.drop();
  }
}

await main();
