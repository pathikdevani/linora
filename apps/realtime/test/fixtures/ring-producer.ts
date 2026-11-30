// Worker: writes `count` messages of varying size (some fragmented) into a ring; payload byte i = (seq + i) & 255.
import { parentPort, workerData } from 'node:worker_threads';
import { RingWriter } from '../../src/ring.ts';

const { sab, count, big } = workerData as { sab: SharedArrayBuffer; count: number; big: number };
const w = new RingWriter(sab);
for (let seq = 0; seq < count; seq++) {
  const len = seq % 997 === 0 ? big : seq % 13;
  const off = w.reserve(7, seq, len, len);
  for (let i = 0; i < len; i++) w.target[off + i] = (seq + i) & 255;
  w.commit();
  if (seq % 5000 === 0) await new Promise((r) => setImmediate(r));
}
while (w.backlogBytes > 0) await new Promise((r) => setTimeout(r, 1));
parentPort!.postMessage('done');
