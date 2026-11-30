// Process startup with several gateway threads (src/main.ts as a child process, like production).
// - An ephemeral port (LINORA_REALTIME_PORT=0, used by tests and tools) must be shareable by every gateway. uSockets sets
//   SO_REUSEPORT only on a nonzero port, so gateway 1 used to fail to bind gateway 0's ephemeral port. Linux runs 5
//   gateways by default, so the crash test's child failed to start there and passed on macOS (1 gateway).
// - A failed start must stop the gateways cleanly and exit 1. It used to wait 10 s and then terminate a gateway that still
//   held its uWS listen socket, which aborts the process in the worker teardown ("uv_loop_close() while having open
//   handles", SIGABRT).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { generateTokenKey, parseTokenKeys } from '@linorahq/server-common';
import { createTestDatabase, databaseUnavailable } from '@linorahq/server-common/testing';
import { REALTIME_PATH } from '@linorahq/shared';
import { Client, mintToken, seedTenant } from './helpers.ts';

const skip = await databaseUnavailable();
const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));

interface Run {
  child: ChildProcess;
  lines: Record<string, any>[];
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  line(msg: string, ms?: number): Promise<Record<string, any>>;
}

function run(env: Record<string, string>): Run {
  const child = spawn(process.execPath, [MAIN], {
    env: { ...process.env, NODE_ENV: 'test', LINORA_LOG_LEVEL: 'info', LINORA_REALTIME_METRICS_PORT: '-1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines: Record<string, any>[] = [];
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => child.once('exit', (code, signal) => r({ code, signal })));
  let exited = false;
  void exit.then(() => (exited = true));
  for (const s of [child.stdout!, child.stderr!]) {
    createInterface({ input: s }).on('line', (l) => {
      try {
        lines.push(JSON.parse(l));
      } catch {
        lines.push({ text: l });
      }
    });
  }
  return {
    child,
    lines,
    exit,
    async line(msg, ms = 20_000) {
      const until = Date.now() + ms;
      for (;;) {
        const hit = lines.find((l) => l.msg === msg);
        if (hit) return hit;
        if (exited || Date.now() > until) throw new Error(`no "${msg}" log line; got ${JSON.stringify(lines).slice(0, 2000)}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    },
  };
}

test('several gateways share an ephemeral port (LINORA_REALTIME_PORT=0)', { skip: skip ?? false, timeout: 60_000 }, async () => {
  const db = await createTestDatabase();
  const keys = generateTokenKey('k1');
  const ring = parseTokenKeys(keys);
  let r: Run | null = null;
  try {
    const t = await seedTenant(db, 'editor');
    r = run({ DATABASE_URL: db.url, LINORA_TOKEN_KEYS: keys, LINORA_REALTIME_PORT: '0', LINORA_REALTIME_GATEWAYS: '3' });
    const listening = await r.line('realtime listening');
    assert.equal(listening.gateways, 3);
    assert.ok(listening.port > 0);
    // every gateway joined the port; the kernel spreads these sockets over them
    const clients = await Promise.all(
      Array.from({ length: 6 }, () => Client.connect(`ws://127.0.0.1:${listening.port}${REALTIME_PATH}?file=${t.fileId}`, mintToken(ring, t))),
    );
    for (const c of clients) assert.ok((await c.hello()).clientId > 0);
    await Promise.all(clients.map((c) => c.close()));
    r.child.kill('SIGTERM');
    assert.deepEqual(await r.exit, { code: 0, signal: null });
    r = null;
  } finally {
    r?.child.kill('SIGKILL');
    await db.drop();
  }
});

test('a failed start stops the gateways cleanly and exits 1, without aborting in the worker teardown', { skip: skip ?? false, timeout: 60_000 }, async () => {
  const db = await createTestDatabase();
  // The /metrics port is taken, so startup fails on the main thread after every gateway is listening.
  const taken = createServer();
  await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
  const metricsPort = (taken.address() as { port: number }).port;
  let r: Run | null = null;
  try {
    const t0 = Date.now();
    r = run({
      DATABASE_URL: db.url,
      LINORA_TOKEN_KEYS: generateTokenKey('k1'),
      LINORA_REALTIME_PORT: '0',
      LINORA_REALTIME_GATEWAYS: '3',
      LINORA_REALTIME_METRICS_PORT: String(metricsPort),
    });
    const { code, signal } = await r.exit;
    const ms = Date.now() - t0;
    const out = JSON.stringify(r.lines);
    r = null;
    assert.deepEqual({ code, signal }, { code: 1, signal: null }, `exit code 1, not an abort; output: ${out.slice(0, 2000)}`);
    assert.match(out, /EADDRINUSE/);
    assert.doesNotMatch(out, /uv_loop_close/);
    assert.ok(ms < 8000, `exited after ${ms} ms (a gateway was left to the 10 s terminate fallback)`);
  } finally {
    r?.child.kill('SIGKILL');
    taken.close();
    await db.drop();
  }
});
