// The realtime tier's only entry to document rules (ADR 0019): ScanBatch (gateway, stateless) and StructIndex
// (owner, structural), both from packages/doc so client and server rules come from one source. check-deps
// allows exactly '@linorahq/doc/scan', '@linorahq/doc/struct-index' and '@linorahq/doc/structure' here.

import type { BatchScan, ScanBatch, StructIndexFactory } from '@linorahq/shared';
import { createBatchScan as docCreateBatchScan, scanBatch as docScanBatch, trimBatchScan as docTrimBatchScan } from '@linorahq/doc/scan';
import { structIndexFactory as docStructIndexFactory } from '@linorahq/doc/struct-index';

export const scanBatch: ScanBatch = docScanBatch;
export const createBatchScan: (opCapacity?: number, extraCapacity?: number) => BatchScan = docCreateBatchScan;
export const structIndexFactory: StructIndexFactory = docStructIndexFactory;

/** Scan arrays above these sizes are shrunk back after the batch (SR-03: big batches must not pin memory). */
export const SCAN_TRIM_OPS = 1024;
export const SCAN_TRIM_EXTRAS = 65_536;

/** Shrinks a BatchScan's arrays after an unusually large batch (no-op when small). */
export function trimScan(s: BatchScan): void {
  if (s.opKind.length > SCAN_TRIM_OPS || s.extraId.length > SCAN_TRIM_EXTRAS) docTrimBatchScan(s, SCAN_TRIM_OPS, SCAN_TRIM_EXTRAS);
}

/**
 * Summaries carry the extras (DELETE / TRANSFORM / SET_GEOMETRY ids, CREATE_BULK / RESTORE nodes, 17 B each) only up
 * to this many. Above it the summary is just its header with F_RESCAN and the owner re-runs scanBatch over the op
 * bytes (deterministic for the same bytes and clientId), so a 1M-id batch never becomes a 17 MiB ring payload
 * (SR-03; the gateway-to-owner amplification was 18x).
 */
export const SUMMARY_EXTRAS_MAX = 65_536;
const F_RESCAN = 1;

/** Grows a BatchScan the owner fills by copying (scanBatch grows its own scans). Replaces arrays. */
export function ensureScanCapacity(s: BatchScan, ops: number, extra: number): void {
  if (ops > s.opKind.length) {
    const cap = Math.max(ops, s.opKind.length * 2);
    s.opKind = new Uint8Array(cap);
    s.verdict = new Uint8Array(cap);
    s.offset = new Uint32Array(cap);
    s.length = new Uint32Array(cap);
    s.id = new Float64Array(cap);
    s.nodeKind = new Uint8Array(cap);
    s.parent = new Float64Array(cap);
    s.allowedKinds = new Uint16Array(cap);
    s.extraStart = new Uint32Array(cap);
    s.extraLen = new Uint32Array(cap);
  }
  if (extra > s.extraId.length) {
    const cap = Math.max(extra, s.extraId.length * 2);
    s.extraId = new Float64Array(cap);
    s.extraParent = new Float64Array(cap);
    s.extraKind = new Uint8Array(cap);
  }
}

// ---------------------------------------------------------------- scan summary transport (gateway -> owner)
//
// Layout (byte offsets relative to the summary start; every section padded to 8 so the owner can copy
// raw bytes into its typed arrays):
//   count u32, extraCount u32, base u32 (op-list start in the original frame), pad u32
//   opKind[count] verdict[count] nodeKind[count]            (u8, padded to 8)
//   allowedKinds[count]                                     (u16, padded to 8)
//   offset[count] length[count] extraStart[count] extraLen[count] (u32, each padded to 8)
//   id[count] parent[count]                                 (f64)
//   extraId[extraCount] extraParent[extraCount]             (f64)
//   extraKind[extraCount]                                   (u8, padded to 8)

const pad8 = (n: number) => (n + 7) & ~7;

export function summaryLength(count: number, extra: number): number {
  if (extra > SUMMARY_EXTRAS_MAX) return 16;
  return 16 + pad8(count * 3) + pad8(count * 2) + 4 * pad8(count * 4) + count * 16 + extra * 16 + pad8(extra);
}

type Arr = Uint8Array | Uint16Array | Uint32Array | Float64Array;

/** Byte views over a BatchScan's arrays, rebuilt only when scanBatch/ensure replaced an array (no per-batch views). */
class Views {
  private readonly arrs: (Arr | null)[] = [];
  private readonly views: Uint8Array[] = [];
  get(i: number, a: Arr): Uint8Array {
    if (this.arrs[i] !== a) {
      this.arrs[i] = a;
      this.views[i] = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    }
    return this.views[i];
  }
}

const FIELDS = ['opKind', 'verdict', 'nodeKind', 'allowedKinds', 'offset', 'length', 'extraStart', 'extraLen', 'id', 'parent', 'extraId', 'extraParent', 'extraKind'] as const;
const writeViews = new Views();
const readViews = new Views();

function putU32(out: Uint8Array, p: number, v: number) {
  out[p] = v;
  out[p + 1] = v >>> 8;
  out[p + 2] = v >>> 16;
  out[p + 3] = v >>> 24;
}
function getU32(src: Uint8Array, p: number): number {
  return (src[p] | (src[p + 1] << 8) | (src[p + 2] << 16) | (src[p + 3] << 24)) >>> 0;
}

/** Writes the scan summary at `off` in `out`; returns the end offset. */
export function writeSummary(out: Uint8Array, off: number, s: BatchScan, base: number): number {
  const c = s.count;
  const x = s.extraCount;
  putU32(out, off, c);
  putU32(out, off + 4, x);
  putU32(out, off + 8, base);
  if (x > SUMMARY_EXTRAS_MAX) {
    putU32(out, off + 12, F_RESCAN);
    return off + 16;
  }
  putU32(out, off + 12, 0);
  let p = off + 16;
  const put = (i: number, n: number, pad: number) => {
    const a = s[FIELDS[i]] as Arr;
    const len = n * a.BYTES_PER_ELEMENT;
    out.set(writeViews.get(i, a).subarray(0, len), p);
    p += pad < 0 ? len : pad;
  };
  put(0, c, -1);
  put(1, c, -1);
  put(2, c, pad8(c * 3) - 2 * c);
  put(3, c, pad8(c * 2));
  put(4, c, pad8(c * 4));
  put(5, c, pad8(c * 4));
  put(6, c, pad8(c * 4));
  put(7, c, pad8(c * 4));
  put(8, c, -1);
  put(9, c, -1);
  put(10, x, -1);
  put(11, x, -1);
  put(12, x, pad8(x));
  return p;
}

/**
 * Reads a summary into `s` (grown as needed). Returns the op-list base; offsets stay relative to it. With
 * `rescan` set, the summary carried no arrays: the caller re-runs scanBatch over the op bytes instead.
 */
export function readSummary(src: Uint8Array, off: number, s: BatchScan): { end: number; base: number; rescan: boolean } {
  const c = getU32(src, off);
  const x = getU32(src, off + 4);
  const base = getU32(src, off + 8);
  if (getU32(src, off + 12) & F_RESCAN) {
    RESULT.end = off + 16;
    RESULT.base = base;
    RESULT.rescan = true;
    return RESULT;
  }
  RESULT.rescan = false;
  ensureScanCapacity(s, c, x);
  s.count = c;
  s.extraCount = x;
  let p = off + 16;
  const take = (i: number, n: number, pad: number) => {
    const a = s[FIELDS[i]] as Arr;
    const len = n * a.BYTES_PER_ELEMENT;
    readViews.get(i, a).set(src.subarray(p, p + len));
    p += pad < 0 ? len : pad;
  };
  take(0, c, -1);
  take(1, c, -1);
  take(2, c, pad8(c * 3) - 2 * c);
  take(3, c, pad8(c * 2));
  take(4, c, pad8(c * 4));
  take(5, c, pad8(c * 4));
  take(6, c, pad8(c * 4));
  take(7, c, pad8(c * 4));
  take(8, c, -1);
  take(9, c, -1);
  take(10, x, -1);
  take(11, x, -1);
  take(12, x, pad8(x));
  RESULT.end = p;
  RESULT.base = base;
  return RESULT;
}

const RESULT = { end: 0, base: 0, rescan: false };
