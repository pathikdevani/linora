// Drain under load (WP-H bug 5): the server runs as a child process with live, busy clients, and the gateway is
// blocked inside an upgrade handler for longer than the old 5 s drain timeout when SIGTERM-style close() starts.
// Before: "drain failed; terminating", worker.terminate() aborted the uWS upgrade handler and the process died in
// std::terminate. Now the drain phases travel through shared memory, upgrades see them at once, and a gateway is
// never terminated while it may be inside a handler: the process exits 0 and every live client gets going_away.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { generateTokenKey, parseTokenKeys } from '@linorahq/server-common';
import { createTestDatabase, databaseUnavailable } from '@linorahq/server-common/testing';
import { NodeKind, OpKind, REALTIME_PATH, ROOT_ID, makeNodeId } from '@linorahq/shared';
import { Client, addMember, key, mintToken, seedTenant, sleep, upgradeStatus } from './helpers.ts';

const skip = await databaseUnavailable();
const FIXTURE = fileURLToPath(new URL('./fixtures/drain-server.ts', import.meta.url));

test('drain while clients are busy and the gateway is stuck in an upgrade handler: clean exit, going_away to all', { skip: skip ?? false, timeout: 90_000 }, async (ctx) => {
  const db = await createTestDatabase();
  const keys = generateTokenKey('k1');
  const ring = parseTokenKeys(keys);
  const child = spawn(process.execPath, [FIXTURE], { env: { ...process.env, DATABASE_URL: db.url, LINORA_TOKEN_KEYS: keys, STALL_MS: '7000', NODE_ENV: 'test' }, stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => child.once('exit', (code, signal) => r({ code, signal })));
  const lines: Record<string, unknown>[] = [];
  let wake: (() => void) | null = null;
  createInterface({ input: child.stdout! }).on('line', (l) => {
    try {
      lines.push(JSON.parse(l));
      wake?.();
    } catch {
      /* log line */
    }
  });
  const waitLine = async (k: string, ms = 20_000) => {
    const until = Date.now() + ms;
    for (;;) {
      const hit = lines.find((l) => k in l);
      if (hit) return hit;
      if (Date.now() > until) throw new Error(`child did not print ${k}`);
      await new Promise<void>((r) => {
        wake = r;
        setTimeout(r, 100);
      });
    }
  };
  const clients: Client[] = [];
  let stop = false;
  try {
    const port = (await waitLine('port')).port as number;
    const t = await seedTenant(db, 'editor');
    const url = `ws://127.0.0.1:${port}${REALTIME_PATH}?file=${t.fileId}`;
    for (let i = 0; i < 20; i++) {
      const m = await addMember(db, t, 'editor');
      const c = await Client.connect(url, mintToken(ring, m));
      await c.hello();
      clients.push(c);
    }
    const rooms = await Promise.all(clients.map((c) => c.subscribe(t.pageId)));
    // load: presence at 20 Hz and a batch every 100 ms per client while the drain runs
    const load = (async () => {
      let n = 0;
      while (!stop) {
        n++;
        clients.forEach((c, i) => {
          if (c.closed) return;
          c.sendPresence(rooms[i].room, { cursor: { x: n, y: i } });
          if (n % 2 === 0) c.sendOps(rooms[i].room, n, [{ k: OpKind.CREATE, id: makeNodeId(c.clientId, n), kind: NodeKind.RECT, parent: ROOT_ID, key: key(n), props: [] }]);
          c.inbox.length = 0;
        });
        await sleep(50);
      }
    })();
    await sleep(500);
    child.stdin!.write('stall\n');
    await waitLine('stalled');
    // this upgrade lands in the blocked handler (it answers 503 draining once the stall ends)
    const stuck = upgradeStatus(port, t.fileId, `linora.v1, linora-rt.${mintToken(ring, t)}`).catch(() => 0);
    await sleep(300);
    const t0 = Date.now();
    child.stdin!.write('drain\n');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const exit = await Promise.race([exited, new Promise<null>((r) => (timer = setTimeout(() => r(null), 60_000)))]);
    clearTimeout(timer);
    stop = true;
    await load;
    assert.ok(exit, 'the child exited');
    assert.deepEqual(exit, { code: 0, signal: null }, 'clean exit, no native abort');
    assert.ok(lines.some((l) => 'drained' in l), 'close() finished');
    ctx.diagnostic(`drain took ${Date.now() - t0} ms with the gateway blocked 7 s in an upgrade handler`);
    assert.ok([0, 503].includes(await stuck), 'the stalled upgrade was refused (draining) or cut by the exit');
    await sleep(200);
    const away = clients.filter((c) => c.closed?.code === 4010).length;
    assert.equal(away, clients.length, `${away}/${clients.length} clients got going_away (4010)`);
  } finally {
    stop = true;
    for (const c of clients) c.ws.close();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    await db.drop();
  }
});
