// Fractional sibling keys (docs/architecture/document-core.md#fractional-keys). Strings over base-62
// `0-9A-Za-z` (ASCII order = byte order = numeric order): an integer part with a length prefix
// ('a'..'z' = 1..26 digits, 'Z'..'A' = negative integers of 1..26 digits) followed by a fraction with
// no trailing '0'. Never empty, at most MAX_KEY_BYTES. Siblings sort by (key, id).
//
// The doc stores keys inline in 8 bytes (packKey): up to 10 chars at 6 bits each, MSB first, padded
// with 0, so unsigned (hi, lo) comparison equals string comparison. Bit 0 flags keys longer than 10
// chars, whose full text lives in an arena; equal packed values then compare by full text.

import { MAX_KEY_BYTES } from '@linorahq/shared';

export const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const ZERO = '0';
const INTEGER_ZERO = 'a0';
const SMALLEST_INTEGER = 'A' + '0'.repeat(26);

/** 6-bit value + 1 per ASCII code (0 = not a base-62 digit). */
const CODE_VALUE = new Uint8Array(128);
for (let i = 0; i < DIGITS.length; i++) CODE_VALUE[DIGITS.charCodeAt(i)] = i + 1;

export class KeyError extends Error {}

function integerLength(head: string): number {
  if (head >= 'a' && head <= 'z') return head.charCodeAt(0) - 97 + 2;
  if (head >= 'A' && head <= 'Z') return 90 - head.charCodeAt(0) + 2;
  throw new KeyError(`invalid key head: ${head}`);
}

function integerPart(key: string): string {
  const n = integerLength(key[0]);
  if (n > key.length) throw new KeyError(`invalid key: ${key}`);
  return key.slice(0, n);
}

// ---------------------------------------------------------------- validation (one implementation)

const scratch = new Uint8Array(MAX_KEY_BYTES);

/**
 * True when bytes [start, start+len) are a valid key. This is the single key rule used by apply,
 * ScanBatch, the block codec and JSON helpers.
 */
export function isValidKeyBytes(b: Uint8Array, start: number, len: number): boolean {
  if (len < 2 || len > MAX_KEY_BYTES) return false;
  const head = b[start];
  let intLen: number;
  if (head >= 97 && head <= 122) intLen = head - 97 + 2;
  else if (head >= 65 && head <= 90) intLen = 90 - head + 2;
  else return false;
  if (intLen > len) return false;
  for (let i = 1; i < len; i++) {
    const c = b[start + i];
    if (c >= 128 || CODE_VALUE[c] === 0) return false;
  }
  if (len > intLen && b[start + len - 1] === 48) return false; // trailing '0' in the fraction
  if (head === 65 && len === 27) {
    // 'A' + 26 x '0' is reserved (nothing sorts below it)
    let allZero = true;
    for (let i = 1; i < 27; i++) {
      if (b[start + i] !== 48) {
        allZero = false;
        break;
      }
    }
    if (allZero) return false;
  }
  return true;
}

/** Writes an ASCII key string into the shared scratch; returns its length or -1 if not ASCII/too long. */
function toScratch(key: string): number {
  const n = key.length;
  if (n > MAX_KEY_BYTES) return -1;
  for (let i = 0; i < n; i++) {
    const c = key.charCodeAt(i);
    if (c >= 128) return -1;
    scratch[i] = c;
  }
  return n;
}

export function isValidKey(key: string): boolean {
  const n = toScratch(key);
  return n >= 0 && isValidKeyBytes(scratch, 0, n);
}

function validate(key: string): void {
  if (!isValidKey(key)) throw new KeyError(`invalid key: ${JSON.stringify(key)}`);
}

// ---------------------------------------------------------------- generation

function midpoint(a: string, b: string | null): string {
  if (b !== null) {
    let n = 0;
    while ((a[n] ?? ZERO) === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const da = a ? DIGITS.indexOf(a[0]) : 0;
  const db = b !== null ? DIGITS.indexOf(b[0]) : DIGITS.length;
  if (db - da > 1) return DIGITS[Math.round(0.5 * (da + db))];
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return DIGITS[da] + midpoint(a.slice(1), null);
}

function incrementInteger(x: string): string | null {
  const head = x[0];
  const digs = x.slice(1).split('');
  let carry = true;
  for (let i = digs.length - 1; carry && i >= 0; i--) {
    const d = DIGITS.indexOf(digs[i]) + 1;
    if (d === DIGITS.length) digs[i] = ZERO;
    else {
      digs[i] = DIGITS[d];
      carry = false;
    }
  }
  if (!carry) return head + digs.join('');
  if (head === 'Z') return INTEGER_ZERO;
  if (head === 'z') return null;
  const h = String.fromCharCode(head.charCodeAt(0) + 1);
  if (h > 'a') digs.push(ZERO);
  else digs.pop();
  return h + digs.join('');
}

function decrementInteger(x: string): string | null {
  const head = x[0];
  const digs = x.slice(1).split('');
  let borrow = true;
  for (let i = digs.length - 1; borrow && i >= 0; i--) {
    const d = DIGITS.indexOf(digs[i]) - 1;
    if (d === -1) digs[i] = DIGITS[DIGITS.length - 1];
    else {
      digs[i] = DIGITS[d];
      borrow = false;
    }
  }
  if (!borrow) return head + digs.join('');
  if (head === 'a') return 'Z' + DIGITS[DIGITS.length - 1];
  if (head === 'A') return null;
  const h = String.fromCharCode(head.charCodeAt(0) - 1);
  if (h < 'Z') digs.push(DIGITS[DIGITS.length - 1]);
  else digs.pop();
  return h + digs.join('');
}

/**
 * A key strictly between `a` and `b` (null = open end). Throws KeyError for invalid input or a >= b.
 * Deterministic: every peer computes the same key for the same inputs.
 */
export function keyBetween(a: string | null, b: string | null): string {
  if (a !== null) validate(a);
  if (b !== null) validate(b);
  if (a !== null && b !== null && a >= b) throw new KeyError(`${a} >= ${b}`);
  if (a === null) {
    if (b === null) return INTEGER_ZERO;
    const ib = integerPart(b);
    const fb = b.slice(ib.length);
    if (ib === SMALLEST_INTEGER) return ib + midpoint('', fb);
    if (ib < b) return ib;
    const res = decrementInteger(ib);
    if (res === null) throw new KeyError('cannot decrement any more');
    return res;
  }
  if (b === null) {
    const ia = integerPart(a);
    const fa = a.slice(ia.length);
    const i = incrementInteger(ia);
    return i === null ? ia + midpoint(fa, null) : i;
  }
  const ia = integerPart(a);
  const fa = a.slice(ia.length);
  const ib = integerPart(b);
  const fb = b.slice(ib.length);
  if (ia === ib) return ia + midpoint(fa, fb);
  const i = incrementInteger(ia);
  if (i === null) throw new KeyError('cannot increment any more');
  if (i < b) return i;
  return ia + midpoint(fa, null);
}

/**
 * `n` ascending keys strictly between `a` and `b`, spread so they stay short (appending 5M keys
 * gives <= 5-char keys). Appends after the last key or before the first walk integers; inserts
 * between two keys bisect recursively.
 */
export function nKeysBetween(a: string | null, b: string | null, n: number): string[] {
  if (n <= 0) return [];
  if (n === 1) return [keyBetween(a, b)];
  if (b === null) {
    const out: string[] = new Array(n);
    let c = keyBetween(a, null);
    out[0] = c;
    for (let i = 1; i < n; i++) out[i] = c = keyBetween(c, null);
    return out;
  }
  if (a === null) {
    const out: string[] = new Array(n);
    let c = keyBetween(null, b);
    out[n - 1] = c;
    for (let i = n - 2; i >= 0; i--) out[i] = c = keyBetween(null, c);
    return out;
  }
  const mid = Math.floor(n / 2);
  const c = keyBetween(a, b);
  const out = nKeysBetween(a, c, mid);
  out.push(c);
  for (const k of nKeysBetween(c, b, n - mid - 1)) out.push(k);
  return out;
}

/**
 * Fast sequential integer keys for bulk generation: the i-th key after 'a0' in increment order
 * ('a0', 'a1', ..., 'az', 'b10', ...), written as ASCII into `out` at `pos`. Returns the length.
 * Equals repeated keyBetween(prev, null) starting from keyBetween(null, null).
 */
export function writeSequentialKey(i: number, out: Uint8Array, pos: number): number {
  // keyBetween(prev, null) increments the integer part: 'a' + 1 digit covers 62 values, then the head
  // moves to 'b' + 2 digits starting at '00' (3,844 values), 'c' + 3 digits, and so on.
  let digits = 1;
  let span = 62;
  let v = i;
  while (v >= span && digits < 26) {
    v -= span;
    digits++;
    span *= 62;
  }
  if (v >= span) throw new KeyError('sequential key overflow');
  out[pos] = 97 + digits - 1;
  for (let d = digits; d >= 1; d--) {
    out[pos + d] = DIGITS.charCodeAt(v % 62);
    v = Math.floor(v / 62);
  }
  return digits + 1;
}

// ---------------------------------------------------------------- inline packing

/** Packed form written into (out[o], out[o+1]) = (hi, lo) for key bytes. Flags long keys (> 10). */
export function packKeyBytes(b: Uint8Array, start: number, len: number, out: Uint32Array, o: number): void {
  let hi = 0;
  let lo = 0;
  for (let i = 0; i < 10; i++) {
    const v = i < len ? CODE_VALUE[b[start + i]] : 0;
    hi = ((hi << 6) | (lo >>> 26)) >>> 0;
    lo = ((lo << 6) | v) >>> 0;
  }
  hi = ((hi << 4) | (lo >>> 28)) >>> 0;
  lo = ((lo << 4) | (len > 10 ? 1 : 0)) >>> 0;
  out[o] = hi;
  out[o + 1] = lo;
}

export function packKey(key: string, out: Uint32Array, o: number): void {
  const n = toScratch(key);
  if (n < 0) throw new KeyError('non-ASCII key');
  packKeyBytes(scratch, 0, n, out, o);
}

/** Decodes the first (up to 10) chars of a packed key. */
export function unpackKeyPrefix(hi: number, lo: number): string {
  let s = '';
  for (let i = 0; i < 10; i++) {
    const bit = 63 - 6 * i - 5; // lowest bit of char i
    let v: number;
    if (bit >= 32) v = (hi >>> (bit - 32)) & 63;
    else if (bit + 6 <= 32) v = (lo >>> bit) & 63;
    else v = ((hi << (32 - bit)) | (lo >>> bit)) & 63;
    if (v === 0) break;
    s += DIGITS[v - 1];
  }
  return s;
}

/** Three-way compare of packed keys (unsigned). 0 means "equal prefix and flags". */
export function comparePacked(hiA: number, loA: number, hiB: number, loB: number): number {
  if (hiA !== hiB) return hiA < hiB ? -1 : 1;
  if (loA !== loB) return loA < loB ? -1 : 1;
  return 0;
}
