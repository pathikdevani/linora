// ScanBatch (ADR 0019): stateless validation of an op list, zero-copy over the received bytes, into a
// reusable BatchScan. No Op objects, no strings, no allocations per call once the scan's arrays are
// large enough. The rules are the object-form checks of validate.ts applied to wire bytes, in the
// same order (rules.ts); a property test asserts both give the same verdicts.
//
// Input: bytes[start, end) = `n:varuint op*n` (shared/codec writeOps), e.g. an OPS frame after
// tag + room + clientSeq, or a page_ops journal row. Framing failures are exactly the inputs on which
// shared/codec readOps throws (unknown op kind or value type, truncation, varuint over 2^53, varint
// over 32 bits, invalid UTF-8, DELETE / TRANSFORM / SET_GEOMETRY ids not strictly increasing, unknown
// SET_GEOMETRY column bits, more than MAX_OPS_PER_BATCH ops, trailing bytes), plus one scan-only limit:
// more than MAX_BATCH_EXTRAS ids and block nodes in one batch (SR-03). They return { ok: false } and
// the whole message is a protocol error.

import {
  GEOMETRY_COLS_ALL,
  MAX_OPS_PER_BATCH,
  OpKind,
  Prop,
  ROOT_ID,
  Reject,
  ValueType,
  COUNTER_LIMIT,
  type BatchScan,
  type RejectReason,
  type ScanBatch,
} from '@linorahq/shared';
import { Cursor } from './bytes.ts';
import { blk, checkKnownValue, checkUnknownValue, validateBlock } from './codec/block.ts';
import { isValidKeyBytes } from './keys.ts';
import { ALL_KINDS_MASK, MAX_BATCH_EXTRAS, PROP_MASK, PROP_TYPE, isCreatable, numberOk, propAllowed } from './rules.ts';
import { GEOMETRY_PROPS, MAX_TRANSLATE } from './validate.ts';

/** Preallocated scan arrays; they grow (by replacement) only when a bigger batch arrives. */
export function createBatchScan(opCapacity = 64, extraCapacity = 256): BatchScan {
  return {
    client: 0,
    count: 0,
    opKind: new Uint8Array(opCapacity),
    verdict: new Uint8Array(opCapacity),
    offset: new Uint32Array(opCapacity),
    length: new Uint32Array(opCapacity),
    id: new Float64Array(opCapacity),
    nodeKind: new Uint8Array(opCapacity),
    parent: new Float64Array(opCapacity),
    allowedKinds: new Uint16Array(opCapacity),
    extraStart: new Uint32Array(opCapacity),
    extraLen: new Uint32Array(opCapacity),
    extraCount: 0,
    extraId: new Float64Array(extraCapacity),
    extraParent: new Float64Array(extraCapacity),
    extraKind: new Uint8Array(extraCapacity),
  };
}

function growOps(s: BatchScan, n: number): void {
  const cap = Math.max(n, s.opKind.length * 2);
  const g = <T extends Uint8Array | Uint16Array | Uint32Array | Float64Array>(a: T): T => {
    const C = a.constructor as new (n: number) => T;
    return new C(cap);
  };
  s.opKind = g(s.opKind);
  s.verdict = g(s.verdict);
  s.offset = g(s.offset);
  s.length = g(s.length);
  s.id = g(s.id);
  s.nodeKind = g(s.nodeKind);
  s.parent = g(s.parent);
  s.allowedKinds = g(s.allowedKinds);
  s.extraStart = g(s.extraStart);
  s.extraLen = g(s.extraLen);
}

function growExtra(s: BatchScan, need: number): void {
  if (need <= s.extraId.length) return;
  const cap = Math.max(need, s.extraId.length * 2);
  const id = new Float64Array(cap);
  id.set(s.extraId.subarray(0, s.extraCount));
  s.extraId = id;
  const p = new Float64Array(cap);
  p.set(s.extraParent.subarray(0, s.extraCount));
  s.extraParent = p;
  const k = new Uint8Array(cap);
  k.set(s.extraKind.subarray(0, s.extraCount));
  s.extraKind = k;
}

/**
 * Shrinks a scan's arrays back to the given capacities when a big batch grew them (SR-03: they are
 * never shrunk by scanBatch). A no-op when they are already that small.
 */
export function trimBatchScan(s: BatchScan, opCap = 1024, extraCap = 65536): void {
  if (s.opKind.length > opCap) {
    const t = createBatchScan(opCap, 0);
    s.opKind = t.opKind;
    s.verdict = t.verdict;
    s.offset = t.offset;
    s.length = t.length;
    s.id = t.id;
    s.nodeKind = t.nodeKind;
    s.parent = t.parent;
    s.allowedKinds = t.allowedKinds;
    s.extraStart = t.extraStart;
    s.extraLen = t.extraLen;
    s.count = 0;
  }
  if (s.extraId.length > extraCap) {
    s.extraId = new Float64Array(extraCap);
    s.extraParent = new Float64Array(extraCap);
    s.extraKind = new Uint8Array(extraCap);
    s.extraCount = 0;
  }
}

const OK = { ok: true } as const;

/** Outcome of scanIds besides framing: 1 = an id above 2^53 (BAD_VALUE), 2 = ROOT listed. */
let idFlags = 0;

/**
 * Reads `m` strictly increasing ids (first absolute, then deltas >= 1) into scan.extraId at the
 * current extraCount; false on framing errors. Sets idFlags.
 */
function scanIds(c: Cursor, scan: BatchScan, m: number): boolean {
  growExtra(scan, scan.extraCount + m);
  const ex = scan.extraId;
  const e0 = scan.extraCount;
  let unsafe = false;
  let root = false;
  for (let j = 0; j < m; j++) {
    if (j === 0) {
      if (!c.varuintInto(ex, e0)) return false;
    } else {
      const d = c.varuint();
      if (c.err || d === 0) return false;
      ex[e0 + j] = ex[e0 + j - 1] + d;
    }
    if (ex[e0 + j] > Number.MAX_SAFE_INTEGER) unsafe = true;
    if (ex[e0 + j] === ROOT_ID) root = true;
  }
  idFlags = unsafe ? 1 : root ? 2 : 0;
  return true;
}
const cur = new Cursor();

/** Result of the per-prop wire check (module state keeps scanProp allocation-free). */
let propVerdict = 0;

/**
 * Parses one `prop` at the cursor and checks it like validate.ts checkPropValue. Returns the prop id
 * (or -1 on framing error) and leaves the verdict in `propVerdict`.
 */
function scanProp(c: Cursor): number {
  const p = c.varuint();
  const t = c.u8();
  if (c.err) return -1;
  const validId = p >= 1 && p <= 1023;
  const known = validId ? PROP_TYPE[p] : 0;
  let v = 0;
  if (!validId || (known !== 0 && t !== known)) {
    v = Reject.BAD_VALUE;
    if (!skipWire(c, t)) return -1;
  } else if (known !== 0) {
    if (t === ValueType.PARENT_INDEX) {
      // parent varuint + key str; the caller checks ROOT/duplicate/key syntax
      c.varuint();
      c.str();
    } else v = checkKnownValue(c, p, t);
  } else v = checkUnknownValue(c, t);
  if (c.err) return -1;
  propVerdict = v;
  return p;
}

function skipWire(c: Cursor, t: number): boolean {
  if (t < ValueType.F32 || t > ValueType.F32_ARRAY) {
    c.fail();
    return false;
  }
  // known-prop checks double as framing for every type
  if (t === ValueType.STRING || t === ValueType.PARENT_INDEX) checkUnknownValue(c, t);
  else checkKnownValue(c, 0, t);
  return !c.err;
}

function fail(at: number): { ok: false; reason: RejectReason; at: number } {
  return { ok: false, reason: Reject.BAD_VALUE, at };
}

export const scanBatch: ScanBatch = (bytes, start, end, client, scan) => {
  const c = cur.reset(bytes, start, end);
  const n = c.varuint();
  if (c.err) return fail(start);
  if (n > MAX_OPS_PER_BATCH || n > end - c.pos) return fail(start);
  if (n > scan.opKind.length) growOps(scan, n);
  scan.client = client;
  scan.count = n;
  scan.extraCount = 0;
  // Per-op fields are written straight into the typed arrays: keeping ids in shared locals across
  // the op-kind branches makes V8 box them (one HeapNumber per op).
  const ids = scan.id;
  const parents = scan.parent;
  for (let i = 0; i < n; i++) {
    const opStart = c.pos;
    const k = c.u8();
    let verdict = 0;
    let nodeKind = 0;
    let allowed = ALL_KINDS_MASK;
    const extraStart = scan.extraCount;
    let extraLen = 0;
    ids[i] = 0;
    parents[i] = -1;
    switch (k) {
      case OpKind.CREATE: {
        c.varuintInto(ids, i);
        nodeKind = c.u8();
        c.varuintInto(parents, i);
        const keyLen = c.str();
        const keyStart = c.pos - keyLen;
        const nProps = c.varuint();
        if (c.err || nProps > end - c.pos) return fail(opStart);
        if (!isCreatable(nodeKind)) verdict = Reject.BAD_KIND;
        else if (Math.floor(ids[i] / COUNTER_LIMIT) !== client) verdict = Reject.FOREIGN_ID; // clientOf, inlined (no boxed argument)
        else if (!isValidKeyBytes(bytes, keyStart, keyLen)) verdict = Reject.BAD_KEY;
        let notAllowed = false;
        for (let j = 0; j < nProps; j++) {
          const p = scanProp(c);
          if (p < 0) return fail(opStart);
          if (verdict !== 0) continue;
          if (propVerdict !== 0) verdict = propVerdict;
          else if (p === Prop.PARENT_INDEX) verdict = Reject.BAD_VALUE;
          else if (PROP_TYPE[p] !== 0 && !propAllowed(p, nodeKind)) notAllowed = true;
        }
        if (verdict === 0 && notAllowed) verdict = Reject.NOT_ALLOWED;
        break;
      }
      case OpKind.SET: {
        c.varuintInto(ids, i);
        const nProps = c.varuint();
        if (c.err || nProps > end - c.pos) return fail(opStart);
        const isRoot = ids[i] === ROOT_ID;
        let seenPi = false;
        for (let j = 0; j < nProps; j++) {
          const pStart = c.pos;
          const p = scanProp(c);
          if (p < 0) return fail(opStart);
          if (verdict !== 0) continue;
          if (propVerdict !== 0) {
            verdict = propVerdict;
            continue;
          }
          if (p === Prop.PARENT_INDEX) {
            if (isRoot) verdict = Reject.ROOT_IMMUTABLE;
            else if (seenPi) verdict = Reject.BAD_VALUE;
            else {
              seenPi = true;
              // re-read the value: varuint parent, then the key bytes
              const c2 = subCursor.reset(bytes, pStart, c.pos);
              c2.varuint();
              c2.u8();
              c2.varuintInto(parents, i);
              const kl = c2.varuint();
              if (!isValidKeyBytes(bytes, c2.pos, kl)) verdict = Reject.BAD_KEY;
            }
          }
          if (PROP_TYPE[p] !== 0) allowed &= PROP_MASK[p];
        }
        if (verdict !== 0) parents[i] = -1;
        break;
      }
      case OpKind.DELETE:
      case OpKind.TRANSFORM:
      case OpKind.SET_GEOMETRY: {
        const m = c.varuint();
        if (c.err || m > end - c.pos || scan.extraCount + m > MAX_BATCH_EXTRAS) return fail(opStart);
        if (!scanIds(c, scan, m)) return fail(opStart);
        verdict = idFlags === 1 ? Reject.BAD_VALUE : idFlags === 2 ? Reject.ROOT_IMMUTABLE : 0;
        if (k === OpKind.TRANSFORM) {
          const dx = c.f64();
          const dy = c.f64();
          if (c.err) return fail(opStart);
          if (verdict === 0 && !(dx >= -MAX_TRANSLATE && dx <= MAX_TRANSLATE && dy >= -MAX_TRANSLATE && dy <= MAX_TRANSLATE)) verdict = Reject.BAD_VALUE;
        } else if (k === OpKind.SET_GEOMETRY) {
          const cols = c.u8();
          if (c.err || (cols & ~GEOMETRY_COLS_ALL) !== 0) return fail(opStart);
          if (verdict === 0 && cols === 0) verdict = Reject.BAD_VALUE;
          for (let b = 0; b < 5; b++) {
            if ((cols & (1 << b)) === 0) continue;
            if (m * 4 > end - c.pos) return fail(opStart);
            const p = GEOMETRY_PROPS[b];
            for (let j = 0; j < m; j++) {
              const v = c.f32();
              if (verdict === 0 && !numberOk(p, v)) verdict = Reject.BAD_VALUE;
            }
          }
        }
        extraLen = m;
        scan.extraCount += m;
        break;
      }
      case OpKind.CREATE_BULK:
      case OpKind.RESTORE: {
        const len = c.varuint();
        if (c.err || len > end - c.pos) return fail(opStart);
        const bs = c.pos;
        c.pos += len;
        verdict = validateBlock(bytes, bs, bs + len, client, k === OpKind.CREATE_BULK);
        if (verdict === 0) {
          const m = blk.n;
          if (scan.extraCount + m > MAX_BATCH_EXTRAS) return fail(opStart);
          growExtra(scan, scan.extraCount + m);
          const e0 = scan.extraCount;
          for (let j = 0; j < m; j++) {
            scan.extraId[e0 + j] = blk.ids[j];
            scan.extraParent[e0 + j] = blk.parentId[j];
            scan.extraKind[e0 + j] = blk.kinds[j];
          }
          extraLen = m;
          scan.extraCount += m;
        }
        break;
      }
      default:
        return fail(opStart);
    }
    scan.opKind[i] = k;
    scan.verdict[i] = verdict;
    scan.offset[i] = opStart;
    scan.length[i] = c.pos - opStart;
    scan.nodeKind[i] = nodeKind;
    scan.allowedKinds[i] = allowed;
    scan.extraStart[i] = extraStart;
    scan.extraLen[i] = extraLen;
  }
  if (c.pos !== end) return fail(c.pos);
  return OK;
};

const subCursor = new Cursor();
