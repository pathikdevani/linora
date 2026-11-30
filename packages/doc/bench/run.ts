// WP-A bench: `node packages/doc/bench/run.ts [--only scan,index,apply,move,memory] [--runs N]`.
// Prints ns/op for ScanBatch and StructIndex.check, apply throughput, snapshot decode/encode times,
// and memoryReport() bytes/node per part for the generated 5M-shape and 4,000-page documents.
// Timings are medians of N runs (default 5) because the machine is shared.

import v8 from 'node:v8';
import { gzipSync } from 'node:zlib';
import { generateShapes, generateSite } from '../src/gen/index.ts';
import type { Doc } from '../src/doc.ts';
import { ByteReader, ByteWriter, NodeKind, OpKind, Prop, ROOT_ID, makeNodeId, readOps, writeOps, type Op } from '@linorahq/shared';
import { createBatchScan, createDoc, decodeSnapshot, scanBatch, structIndexFactory, writeStructure } from '../src/index.ts';

const args = process.argv.slice(2);
const only = (() => {
  const i = args.indexOf('--only');
  return i >= 0 ? new Set(args[i + 1].split(',')) : null;
})();
const RUNS = (() => {
  const i = args.indexOf('--runs');
  return i >= 0 ? Number(args[i + 1]) : 5;
})();
const want = (s: string) => only === null || only.has(s);

function median(xs: number[]): number {
  const s = xs.slice().sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function line(label: string, value: string): void {
  process.stdout.write(`${label.padEnd(58)} ${value}\n`);
}

function opsBytes(ops: Op[]): Uint8Array {
  const w = new ByteWriter(1 << 16);
  writeOps(w, ops);
  return w.finish();
}

const CLIENT = 7;

// ---------------------------------------------------------------- ScanBatch

function benchScan(): void {
  // a typical editor batch: SET x/y on 50 nodes (drag end), plus a create and a delete
  const ops: Op[] = [];
  for (let i = 0; i < 50; i++) ops.push({ k: OpKind.SET, id: makeNodeId(CLIENT, 1000 + i), props: [{ p: Prop.X, v: 10.25 + i }, { p: Prop.Y, v: 20.5 + i }] });
  ops.push({ k: OpKind.CREATE, id: makeNodeId(CLIENT, 99), kind: NodeKind.RECT, parent: ROOT_ID, key: 'a0V', props: [{ p: Prop.W, v: 100 }, { p: Prop.H, v: 50 }, { p: Prop.FILL, v: 0xff3366ff }] });
  ops.push({ k: OpKind.DELETE, ids: [makeNodeId(CLIENT, 5)] });
  const bytes = opsBytes(ops);
  const scan = createBatchScan();
  for (let i = 0; i < 50000; i++) scanBatch(bytes, 0, bytes.length, CLIENT, scan);
  const samples: number[] = [];
  for (let r = 0; r < RUNS; r++) {
    const calls = 40000;
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < calls; i++) scanBatch(bytes, 0, bytes.length, CLIENT, scan);
    samples.push(Number(process.hrtime.bigint() - t0) / (calls * ops.length));
  }
  line('ScanBatch ns/op (SET x,y batch of 52 ops, median)', `${median(samples).toFixed(1)} ns  [target <= 300]`);
  // allocation: V8's counter moves in allocation-buffer steps, so compare with an empty call measured
  // the same way over 1M calls
  const calls = 1_000_000;
  const tiny = opsBytes([ops[0], ops[50], ops[51]]);
  for (let i = 0; i < 50000; i++) scanBatch(tiny, 0, tiny.length, CLIENT, scan);
  let a0 = v8.getHeapStatistics().total_allocated_bytes;
  for (let i = 0; i < calls; i++) scanBatch(tiny, 0, tiny.length, CLIENT, scan);
  const perCall = (v8.getHeapStatistics().total_allocated_bytes - a0) / calls;
  let sink = 0;
  const noop = (b: Uint8Array, i: number) => b[i & 7] + 1;
  for (let i = 0; i < 50000; i++) sink += noop(tiny, i);
  a0 = v8.getHeapStatistics().total_allocated_bytes;
  for (let i = 0; i < calls; i++) sink += noop(tiny, i);
  const base = (v8.getHeapStatistics().total_allocated_bytes - a0) / calls;
  line('ScanBatch allocated bytes per call after warm-up (1M calls)', `${perCall.toFixed(2)} B vs empty-call baseline ${base.toFixed(2)} B${sink < 0 ? '' : ''}  [target 0]`);
}

// ---------------------------------------------------------------- StructIndex

/** Structure section of a synthetic page: 4,000 frames under the root, the rest under the frames. */
function syntheticStructure(n: number): { bytes: Uint8Array; ids: Float64Array } {
  const ids = new Float64Array(n);
  const parent = new Int32Array(n);
  const kind = new Uint8Array(n);
  ids[0] = 0;
  parent[0] = -1;
  kind[0] = NodeKind.PAGE;
  const frames = 4000;
  for (let i = 1; i < n; i++) {
    ids[i] = makeNodeId(CLIENT, i);
    if (i <= frames) {
      parent[i] = 0;
      kind[i] = NodeKind.FRAME;
    } else {
      parent[i] = 1 + ((i * 2654435761) % frames);
      kind[i] = i % 3 === 0 ? NodeKind.TEXT : NodeKind.RECT;
    }
  }
  return { bytes: writeStructure(1, ids, parent, kind, n, new Float64Array(0), new Uint32Array(0), 0), ids };
}

function benchIndex(): void {
  const n = 682_000;
  const { bytes, ids } = syntheticStructure(n);
  const t0 = performance.now();
  const index = structIndexFactory.fromStructure(bytes);
  const loadMs = performance.now() - t0;
  line('StructIndex load from structure section (682K nodes)', `${loadMs.toFixed(1)} ms`);
  line('StructIndex bytes per node after load', `${(index.bytes / n).toFixed(2)} B  [target 14]`);
  // batches of SET x,y on random existing (non-frame) nodes: the common live op
  const batches: Uint8Array[] = [];
  let seed = 1;
  const rnd = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296);
  for (let b = 0; b < 200; b++) {
    const ops: Op[] = [];
    for (let i = 0; i < 50; i++) ops.push({ k: OpKind.SET, id: ids[4001 + Math.floor(rnd() * (n - 4001))], props: [{ p: Prop.X, v: 1 }, { p: Prop.Y, v: 2 }] });
    batches.push(opsBytes(ops));
  }
  const scans = batches.map((b) => {
    const s = createBatchScan();
    scanBatch(b, 0, b.length, CLIENT, s);
    return s;
  });
  const verdicts = scans.map((s) => s.verdict.slice());
  for (let w = 0; w < 20; w++) for (let b = 0; b < scans.length; b++) index.check(scans[b]);
  const samples: number[] = [];
  for (let r = 0; r < RUNS; r++) {
    let ops = 0;
    const t1 = process.hrtime.bigint();
    for (let rep = 0; rep < 20; rep++) {
      for (let b = 0; b < scans.length; b++) {
        scans[b].verdict.set(verdicts[b]);
        index.check(scans[b]);
        ops += scans[b].count;
      }
    }
    samples.push(Number(process.hrtime.bigint() - t1) / ops);
  }
  for (const s of scans) for (let i = 0; i < s.count; i++) if (s.verdict[i] !== 0) throw new Error('bench batch rejected');
  line('StructIndex.check ns/op on 682K index (SET, median)', `${median(samples).toFixed(1)} ns  [target <= 200]`);
}

// ---------------------------------------------------------------- apply

function benchApply(): void {
  const doc = createDoc('bench', { trackChanges: true });
  const n = 100_000;
  const creates: Op[] = [];
  for (let i = 0; i < n; i++) creates.push({ k: OpKind.CREATE, id: makeNodeId(CLIENT, i + 1), kind: NodeKind.RECT, parent: ROOT_ID, key: 'a0', props: [] });
  // distinct keys in ascending order
  const buf = new Uint8Array(16);
  for (let i = 0; i < n; i++) (creates[i] as { key: string }).key = keyAt(i, buf);
  doc.apply(creates, { origin: 'local', client: CLIENT });
  doc.drainChanges();
  const samples: number[] = [];
  for (let r = 0; r < RUNS; r++) {
    const sets: Op[] = [];
    for (let i = 0; i < n; i++) sets.push({ k: OpKind.SET, id: makeNodeId(CLIENT, i + 1), props: [{ p: Prop.X, v: r + i * 0.5 }] });
    const t0 = performance.now();
    const res = doc.apply(sets, { origin: 'sequenced', client: CLIENT });
    samples.push(performance.now() - t0);
    if (res.rejected.length) throw new Error('apply bench rejected ops');
    doc.drainChanges();
  }
  line('apply 100K SET props (median)', `${median(samples).toFixed(1)} ms  [target < 50]`);
}

import { writeSequentialKey } from '../src/keys.ts';
function keyAt(i: number, buf: Uint8Array): string {
  const len = writeSequentialKey(i, buf, 0);
  return String.fromCharCode(...buf.subarray(0, len));
}

// ---------------------------------------------------------------- memory, decode, encode

function report(label: string, doc: Doc, contentParts: string[], budget: number, contentBudgetMB: number | null): void {
  const rep = doc.memoryReport();
  const n = rep.nodes;
  let content = 0;
  for (const k of contentParts) content += rep.byPart[k] ?? 0;
  const perNode = (rep.total - content) / n;
  line(`${label}: nodes`, `${n}`);
  for (const [k, v] of Object.entries(rep.byPart)) {
    if (v === 0) continue;
    const tag = contentParts.includes(k) ? '  (content, counted separately)' : '';
    line(`  ${k}`, `${(v / n).toFixed(2)} B/node  ${(v / 1048576).toFixed(1)} MB${tag}`);
  }
  line(`${label}: memoryReport per node (excluding content parts)`, `${perNode.toFixed(2)} B  [target <= ${budget}]`);
  if (contentBudgetMB !== null) line(`${label}: content parts (${contentParts.join(' + ')})`, `${(content / 1048576).toFixed(2)} MB  [target <= ${contentBudgetMB} MB]`);
}

function load(label: string, blocks: Uint8Array[], client: number): Doc {
  const doc = createDoc('bench');
  const t0 = performance.now();
  for (const block of blocks) {
    const r = doc.apply([{ k: OpKind.CREATE_BULK, block }], { origin: 'local', client });
    if (r.rejected.length) throw new Error(`${label}: generated block rejected (${r.rejected[0].reason})`);
  }
  doc.drainChanges();
  line(`${label}: apply generated blocks`, `${(performance.now() - t0).toFixed(0)} ms (${blocks.length} CREATE_BULK ops)`);
  return doc;
}

function codecTimes(label: string, doc: Doc, decodeTarget: number | null): Doc {
  const enc: number[] = [];
  let snap: Uint8Array = new Uint8Array(0);
  for (let r = 0; r < RUNS; r++) {
    const t0 = performance.now();
    snap = doc.encodeSnapshot();
    enc.push(performance.now() - t0);
  }
  const dec: number[] = [];
  let decoded: Doc | null = null;
  for (let r = 0; r < RUNS; r++) {
    decoded = null;
    const t0 = performance.now();
    decoded = decodeSnapshot('bench', snap);
    dec.push(performance.now() - t0);
  }
  const gz = gzipSync(snap, { level: 6 }).length;
  const st = gzipSync(doc.encodeStructure(), { level: 6 }).length;
  line(`${label}: encodeSnapshot (median)`, `${median(enc).toFixed(0)} ms${decodeTarget !== null ? `  [target < ${decodeTarget}]` : ''}`);
  line(`${label}: decodeSnapshot (median)`, `${median(dec).toFixed(0)} ms${decodeTarget !== null ? `  [target < ${decodeTarget}]` : ''}`);
  line(`${label}: snapshot raw / gzip`, `${(snap.length / doc.nodeCount).toFixed(1)} / ${(gz / doc.nodeCount).toFixed(1)} B/node${decodeTarget !== null ? '  [gzip target <= 20]' : ''}`);
  line(`${label}: structure section gzip`, `${(st / doc.nodeCount).toFixed(1)} B/node`);
  return decoded!;
}

function heapObjects(): number {
  const snap = JSON.parse(readHeap()) as { snapshot: { meta: { node_fields: string[] }; node_count: number } };
  return snap.snapshot.node_count;
}

function readHeap(): string {
  const chunks: string[] = [];
  const stream = v8.getHeapSnapshot();
  let c: Buffer | null;
  while ((c = stream.read() as Buffer | null) !== null) chunks.push(c.toString('utf8'));
  return chunks.join('');
}

function benchMemory(): void {
  const objectsBefore = want('objects') ? heapObjects() : 0;
  // 5M random shapes
  let t0 = performance.now();
  const shapes = generateShapes(5_000_000, { client: CLIENT });
  line('5M shapes: generate blocks', `${(performance.now() - t0).toFixed(0)} ms`);
  let doc: Doc | null = load('5M shapes', shapes.blocks, CLIENT);
  shapes.blocks.length = 0;
  const genRep = doc.memoryReport();
  line('5M shapes: memoryReport per node after generation (1.25x growth slack)', `${(genRep.total / genRep.nodes).toFixed(2)} B`);
  let decoded: Doc | null = codecTimes('5M shapes', doc, null);
  doc = null;
  report('5M shapes (after snapshot load)', decoded, [], 57.8, null);
  if (want('objects')) {
    const objs = heapObjects();
    line('5M shapes: JS heap objects with the doc loaded (total / delta)', `${objs} / ${objs - objectsBefore}  [target < 100K]`);
  }
  decoded = null;
  // 4,000 website pages
  t0 = performance.now();
  const site = generateSite(4000, { client: CLIENT });
  line('4,000 pages: generate blocks', `${(performance.now() - t0).toFixed(0)} ms (${site.nodes} nodes)`);
  let sdoc: Doc | null = load('4,000 pages', site.blocks, CLIENT);
  site.blocks.length = 0;
  const sdec = codecTimes('4,000 pages', sdoc, 300);
  sdoc = null;
  report('4,000 pages (after snapshot load)', sdec, ['text', 'recordIndex', 'names', 'points'], 53.6, 21);
  if (want('objects')) {
    const objs = heapObjects();
    line('4,000 pages: JS heap objects with the doc loaded (total / delta)', `${objs} / ${objs - objectsBefore}  [target < 100K]`);
  }
}

// ---------------------------------------------------------------- bulk move (ADR 0103)

/**
 * Moving 200K top-level nodes of a 1M-shape page: one TRANSFORM vs one SET {x, y} per node, through
 * every stage a move goes through (encode, gateway scan, owner index check, replica decode + apply,
 * author apply with inverse) plus the undo entry each path keeps.
 */
function benchMove(): void {
  const N = 200_000;
  const shapes = generateShapes(1_000_000, { client: CLIENT });
  const doc = load('move: 1M shapes', shapes.blocks, CLIENT);
  const replica = decodeSnapshot('bench', doc.encodeSnapshot(), { trackChanges: true });
  const index = structIndexFactory.fromStructure(doc.encodeStructure());
  const ids: number[] = [];
  for (let h = doc.firstChild(0); h >= 0 && ids.length < N; h = doc.next[h]) ids.push(doc.idOf(h));
  ids.sort((a, b) => a - b);
  const idArr = Float64Array.from(ids);
  const transformOf = (r: number): Op[] => [{ k: OpKind.TRANSFORM, ids: idArr, dx: r % 2 ? -12.5 : 12.5, dy: r % 2 ? -3.25 : 3.25 }];
  const setsOf = (d: Doc, r: number): Op[] => {
    const dx = r % 2 ? -12.5 : 12.5;
    const dy = r % 2 ? -3.25 : 3.25;
    const out: Op[] = new Array(N);
    for (let i = 0; i < N; i++) {
      const h = d.handleOf(ids[i]);
      out[i] = { k: OpKind.SET, id: ids[i], props: [{ p: Prop.X, v: d.x[h] + dx }, { p: Prop.Y, v: d.y[h] + dy }] };
    }
    return out;
  };
  const scan = createBatchScan();
  const time = (fn: () => void): number => {
    const t0 = performance.now();
    fn();
    return performance.now() - t0;
  };
  for (const [label, make] of [
    ['TRANSFORM', (r: number) => transformOf(r)],
    ['SET x/y per node', (r: number) => setsOf(doc, r)],
  ] as const) {
    const enc: number[] = [];
    const sc: number[] = [];
    const chk: number[] = [];
    const dec: number[] = [];
    const rep: number[] = [];
    const loc: number[] = [];
    const build: number[] = [];
    let wireBytes = 0;
    let messages = 0;
    let undoBytes = 0;
    let relUndoBytes = 0;
    for (let r = 0; r < RUNS * 2; r++) {
      let ops: Op[] = [];
      build.push(time(() => (ops = make(r))));
      // the SET path needs one message per MAX_OPS_PER_BATCH (50K) ops, as the sync client sends it
      const chunks: Op[][] = [];
      for (let i = 0; i < ops.length; i += 50_000) chunks.push(ops.slice(i, i + 50_000));
      let msgs: Uint8Array[] = [];
      enc.push(time(() => (msgs = chunks.map(opsBytes))));
      wireBytes = msgs.reduce((a, b) => a + b.length, 0);
      messages = msgs.length;
      let tScan = 0;
      let tCheck = 0;
      for (const b of msgs) {
        tScan += time(() => {
          if (!scanBatch(b, 0, b.length, CLIENT, scan).ok) throw new Error('scan failed');
        });
        tCheck += time(() => index.check(scan));
      }
      sc.push(tScan);
      chk.push(tCheck);
      let res: ReturnType<Doc['apply']> | null = null;
      loc.push(time(() => (res = doc.apply(ops, { origin: 'local', client: CLIENT, inverse: true }))));
      if (res!.rejected.length) throw new Error(`${label}: rejected`);
      let tDec = 0;
      let tRep = 0;
      for (const b of msgs) {
        let decoded: Op[] = [];
        tDec += time(() => (decoded = readOps(new ByteReader(b))));
        tRep += time(() => replica.apply(decoded, { origin: 'sequenced', client: CLIENT }));
      }
      dec.push(tDec);
      rep.push(tRep);
      doc.drainChanges();
      replica.drainChanges();
      undoBytes = opsBytes(res!.inverse!).length;
      relUndoBytes = label === 'TRANSFORM' ? opsBytes([{ k: OpKind.TRANSFORM, ids: idArr, dx: -12.5, dy: -3.25 }]).length : undoBytes;
    }
    const m = (xs: number[]) => median(xs).toFixed(1);
    line(`move 200K nodes, ${label}: OPS payload`, `${(wireBytes / 1024).toFixed(0)} KiB in ${messages} message(s) (${(wireBytes / N).toFixed(2)} B/node)`);
    line(`  build ops (editor) / encode`, `${m(build)} / ${m(enc)} ms`);
    line(`  ScanBatch (gateway) / StructIndex.check (owner)`, `${m(sc)} / ${m(chk)} ms`);
    line(`  author apply, local + inverse`, `${m(loc)} ms`);
    line(`  replica decode + apply, sequenced`, `${m(dec)} + ${m(rep)} ms`);
    line(`  undo entry on the wire (exact inverse / undo sent)`, `${(undoBytes / 1024).toFixed(0)} / ${(relUndoBytes / 1024).toFixed(0)} KiB`);
  }
  if (!bytesEq(doc.encodeSnapshot(), replica.encodeSnapshot())) throw new Error('move: replica diverged');
}

function bytesEq(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

if (want('scan')) benchScan();
if (want('index')) benchIndex();
if (want('apply')) benchApply();
if (want('move')) benchMove();
if (want('memory')) benchMemory();
