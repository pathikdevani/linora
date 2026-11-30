// Heap snapshot attribution for the memory gate (docs/decisions/0024-single-copy-client-memory.md).
//
// Input: a V8 heap snapshot (the JSON that CDP `HeapProfiler.takeHeapSnapshot` streams). Output:
// object counts (the gate: JS object count must not scale with nodes), string bytes, and ArrayBuffer
// backing stores grouped by owner ("Scene.u8|Scene.f32|Scene.u32" = 440 MB), found by following
// `property`/`context` edges to a typed array (internal `buffer` edge) or ArrayBuffer (internal
// `backing_store` edge to a "system / JSArrayBufferData" native node whose self size is the store).
// Pure function, no I/O: unit-tested in heap.test.mjs.

export interface HeapSnapshotJson {
  snapshot: {
    meta: {
      node_fields: string[];
      node_types: [string[], ...unknown[]];
      edge_fields: string[];
      edge_types: [string[], ...unknown[]];
    };
  };
  nodes: number[];
  edges: number[];
  strings: string[];
}

export interface HeapOwner {
  owner: string;
  bytes: number;
  buffers: number;
}

export interface HeapSummary {
  nodes: number;
  edges: number;
  /** Sum of self sizes, including ArrayBuffer backing stores (native nodes). */
  totalBytes: number;
  /** Self size excluding ArrayBuffer backing stores: roughly the V8 heap proper. */
  heapBytes: number;
  /** JS-visible values: objects, arrays, closures, regexps, strings, numbers, symbols, bigints. */
  jsObjects: number;
  /** Of those, plain objects/arrays/closures/regexps (no strings or numbers). */
  objects: number;
  strings: number;
  stringBytes: number;
  arrayBuffers: number;
  arrayBufferBytes: number;
  /** Backing stores grouped by owner (largest first, top 30; the rest summed as "(other)"). */
  byOwner: HeapOwner[];
  byType: Record<string, { count: number; bytes: number }>;
  /** Most frequent constructors among "object" nodes (top 15): shows what scales with nodes. */
  topConstructors: { name: string; count: number; bytes: number }[];
}

const JS_TYPES = new Set(['object', 'array', 'closure', 'regexp', 'string', 'concatenated string', 'sliced string', 'number', 'symbol', 'bigint']);
const OBJECT_TYPES = new Set(['object', 'array', 'closure', 'regexp']);
const STRING_TYPES = new Set(['string', 'concatenated string', 'sliced string']);
const TYPED_ARRAY_RE = /^(?:Int8|Uint8|Uint8Clamped|Int16|Uint16|Int32|Uint32|Float16|Float32|Float64|BigInt64|BigUint64)Array$|^DataView$/;

export function summarizeHeap(snap: HeapSnapshotJson, topOwners = 30): HeapSummary {
  const { meta } = snap.snapshot;
  const { nodes, edges, strings } = snap;
  const nf = meta.node_fields.length;
  const ef = meta.edge_fields.length;
  const nType = meta.node_fields.indexOf('type');
  const nName = meta.node_fields.indexOf('name');
  const nSelf = meta.node_fields.indexOf('self_size');
  const nEdges = meta.node_fields.indexOf('edge_count');
  const eType = meta.edge_fields.indexOf('type');
  const eName = meta.edge_fields.indexOf('name_or_index');
  const eTo = meta.edge_fields.indexOf('to_node');
  const nodeTypes = meta.node_types[0];
  const edgeTypes = meta.edge_types[0];
  const N = nodes.length / nf;

  const first = new Uint32Array(N + 1);
  for (let i = 0, e = 0; i < N; i++) {
    first[i] = e;
    e += nodes[i * nf + nEdges] * ef;
    first[i + 1] = e;
  }
  const typeOf = (i: number) => nodeTypes[nodes[i * nf + nType]];
  const nameOf = (i: number) => strings[nodes[i * nf + nName]];
  const selfOf = (i: number) => nodes[i * nf + nSelf];
  const edgeName = (k: number) => {
    const t = edgeTypes[edges[k + eType]];
    return t === 'element' || t === 'hidden' ? `[${edges[k + eName]}]` : strings[edges[k + eName]];
  };

  // Pass 1: per-node totals; ArrayBuffer -> backing store size; typed array -> its ArrayBuffer.
  const byType: Record<string, { count: number; bytes: number }> = {};
  const ctor = new Map<string, { count: number; bytes: number }>();
  const storeOf = new Map<number, number>(); // ArrayBuffer node -> backing store bytes
  const bufferOf = new Map<number, number>(); // typed array node -> ArrayBuffer node
  let totalBytes = 0;
  let storeBytes = 0;
  let jsObjects = 0;
  let objects = 0;
  let stringCount = 0;
  let stringBytes = 0;
  for (let i = 0; i < N; i++) {
    const t = typeOf(i);
    const s = selfOf(i);
    totalBytes += s;
    const bt = (byType[t] ??= { count: 0, bytes: 0 });
    bt.count++;
    bt.bytes += s;
    if (JS_TYPES.has(t)) jsObjects++;
    if (OBJECT_TYPES.has(t)) objects++;
    if (STRING_TYPES.has(t)) {
      stringCount++;
      stringBytes += s;
    }
    // ArrayBuffers (and their views) handed to Blink, e.g. uploaded with bufferSubData, appear as
    // "native" nodes; the rest as "object" nodes. Both carry the backing_store / buffer edges.
    if (t !== 'object' && t !== 'native') continue;
    const name = nameOf(i);
    if (t === 'object') {
      const c = ctor.get(name);
      if (c) {
        c.count++;
        c.bytes += s;
      } else ctor.set(name, { count: 1, bytes: s });
    }
    if (name === 'ArrayBuffer') {
      for (let k = first[i]; k < first[i + 1]; k += ef) {
        if (edgeName(k) !== 'backing_store') continue;
        const to = edges[k + eTo] / nf;
        storeOf.set(i, selfOf(to));
        storeBytes += selfOf(to);
      }
    } else if (TYPED_ARRAY_RE.test(name)) {
      for (let k = first[i]; k < first[i + 1]; k += ef) {
        if (edgeName(k) === 'buffer') bufferOf.set(i, edges[k + eTo] / nf);
      }
    }
  }

  // Pass 2: owners = named references (properties, closure context variables) to a typed array or
  // ArrayBuffer, labelled "<holder>.<name>"; several labels for one buffer are joined with "|".
  const labels = new Map<number, Set<string>>();
  for (let i = 0; i < N; i++) {
    const holder = nameOf(i);
    for (let k = first[i]; k < first[i + 1]; k += ef) {
      const et = edgeTypes[edges[k + eType]];
      if (et !== 'property' && et !== 'context') continue;
      const to = edges[k + eTo] / nf;
      const buf = storeOf.has(to) ? to : bufferOf.get(to);
      if (buf === undefined || !storeOf.has(buf)) continue;
      const h = et === 'context' ? '(closure)' : holder.startsWith('system / Context') ? '(closure)' : holder || '(anonymous)';
      let set = labels.get(buf);
      if (!set) labels.set(buf, (set = new Set()));
      set.add(`${h}.${edgeName(k)}`);
    }
  }
  const owners = new Map<string, HeapOwner>();
  for (const [buf, bytes] of storeOf) {
    const set = labels.get(buf);
    const owner = set ? [...set].sort().join('|') : '(unreferenced or internal)';
    const o = owners.get(owner);
    if (o) {
      o.bytes += bytes;
      o.buffers++;
    } else owners.set(owner, { owner, bytes, buffers: 1 });
  }
  const sorted = [...owners.values()].sort((a, b) => b.bytes - a.bytes);
  const byOwner = sorted.slice(0, topOwners);
  if (sorted.length > topOwners) {
    const rest = sorted.slice(topOwners);
    byOwner.push({ owner: '(other)', bytes: rest.reduce((a, o) => a + o.bytes, 0), buffers: rest.reduce((a, o) => a + o.buffers, 0) });
  }
  const topConstructors = [...ctor.entries()]
    .map(([name, v]) => ({ name, ...v }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 15);
  return {
    nodes: N,
    edges: edges.length / ef,
    totalBytes,
    heapBytes: totalBytes - storeBytes,
    jsObjects,
    objects,
    strings: stringCount,
    stringBytes,
    arrayBuffers: storeOf.size,
    arrayBufferBytes: storeBytes,
    byOwner,
    byType,
    topConstructors,
  };
}
