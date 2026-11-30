// Slow consumers: a socket that stops reading is closed once its send buffer passes SEND_BUFFER_HARD_BYTES,
// while other sockets in the room keep getting ACKs and broadcasts (realtime.md acceptance).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect as tcpConnect, type Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import { DOC_RULES_VERSION, MsgTag, NodeKind, OpKind, Prop, PROTOCOL_VERSION, REALTIME_PATH, ROOT_ID, makeNodeId, type Op } from '@linorahq/shared';
import { databaseUnavailable } from '@linorahq/server-common/testing';
import { addMember, connect, mintToken, seedTenant, sleep, startHarness, key } from './helpers.ts';

const skip = await databaseUnavailable();

function frame(text: string): Buffer {
  const payload = Buffer.from(text);
  const mask = randomBytes(4);
  const head = payload.length < 126 ? Buffer.from([0x81, 0x80 | payload.length]) : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 255]);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([head, mask, masked]);
}

/** Minimal WebSocket client over TCP that can stop reading (pause) to simulate a stalled reader. */
async function rawClient(port: number, fileId: string, token: string): Promise<Socket> {
  const s = tcpConnect(port, '127.0.0.1');
  await new Promise((r) => s.once('connect', r));
  s.write(
    `GET ${REALTIME_PATH}?file=${fileId} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
      `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Protocol: linora.v1, linora-rt.${token}\r\n\r\n`,
  );
  await new Promise<void>((resolve, reject) => {
    let buf = '';
    const onData = (d: Buffer) => {
      buf += d.toString('latin1');
      if (buf.includes('\r\n\r\n')) {
        s.off('data', onData);
        buf.startsWith('HTTP/1.1 101') ? resolve() : reject(new Error(buf.split('\r\n')[0]));
      }
    };
    s.on('data', onData);
  });
  return s;
}

test('a stalled reader is closed at the hard send-buffer cap; the room keeps flowing', { skip: skip ?? false, timeout: 60_000 }, async () => {
  const h = await startHarness();
  try {
    const t = await seedTenant(h.db, 'editor');
    const slow = await rawClient(h.server.port, t.fileId, mintToken(h.ring, t, { role: 'viewer' }));
    let closed = false;
    slow.on('close', () => (closed = true));
    slow.on('error', () => {});
    slow.write(frame(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, rulesVersion: DOC_RULES_VERSION, client: { name: 'slow', kind: 'human', version: '0' } })));
    slow.write(frame(JSON.stringify({ type: 'subscribe', req: 1, pageId: t.pageId, sinceSeq: 0 })));
    await sleep(300);
    slow.pause(); // stop reading: kernel buffers fill, then the server's send buffer

    const authors = await Promise.all(Array.from({ length: 4 }, async () => connect(h, await addMember(h.db, t, 'editor'))));
    const rooms = await Promise.all(authors.map((a) => a.subscribe(t.pageId)));
    const text = 'x'.repeat(60 * 1024);
    let seqN = 0;
    const metric = () => Number(h.server.metrics().match(/linora_rt_slow_consumer_closes_total\{thread="gw0"\} (\d+)/)?.[1] ?? 0);
    const deadline = Date.now() + 30_000;
    let n = 0;
    while (metric() === 0 && Date.now() < deadline) {
      n++;
      await Promise.all(
        authors.map(async (a, i) => {
          const ops: Op[] = [];
          for (let k = 0; k < 16; k++) {
            const id = makeNodeId(a.clientId, ++seqN);
            ops.push({ k: OpKind.CREATE, id, kind: NodeKind.TEXT, parent: ROOT_ID, key: key(seqN), props: [{ p: Prop.TEXT, v: text }] });
          }
          for (;;) {
            a.sendOps(rooms[i].room, n, ops);
            const m = await a.next((x) => (x.kind === 'bin' && x.msg.tag === MsgTag.ACK && x.msg.clientSeq === n) || (x.kind === 'text' && x.msg.type === 'error' && x.msg.clientSeq === n), 10_000);
            if (m.kind === 'bin') break;
            assert.equal(m.msg.code, 'rate_limited');
            await sleep(m.msg.retryAfterMs); // resend the refused batch (the retry floor)
          }
          a.inbox.length = 0; // readers drop what they read
        }),
      );
    }
    assert.ok(metric() >= 1, 'slow consumer closed by the server');
    // the healthy sockets are still connected and keep working
    for (const a of authors) assert.equal(a.closed, null);
    const a0 = authors[0];
    a0.inbox.length = 0;
    for (;;) {
      a0.sendOps(rooms[0].room, 10_000, [{ k: OpKind.SET, id: makeNodeId(a0.clientId, 1), props: [{ p: Prop.X, v: 1 }] }]);
      const m = await a0.next((x) => (x.kind === 'bin' && x.msg.tag === MsgTag.ACK && x.msg.clientSeq === 10_000) || (x.kind === 'text' && x.msg.type === 'error' && x.msg.clientSeq === 10_000), 10_000);
      if (m.kind === 'bin') break;
      assert.equal(m.msg.code, 'rate_limited'); // the byte bucket may still be in debt from the flood
      await sleep(m.msg.retryAfterMs);
    }
    slow.resume();
    await sleep(200);
    assert.ok(closed || slow.destroyed || slow.readableEnded, 'raw socket observed the close');
    for (const a of authors) await a.close();
  } finally {
    await h.close();
  }
});
