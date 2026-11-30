// Byte-level helpers shared by the codecs, ScanBatch and the doc: a non-throwing read cursor that
// mirrors shared/src/codec.ts ByteReader exactly (same limits, same failures), a growable writer,
// and UTF-8 helpers. No per-call allocations on the read side (hot path of the realtime gateway).

interface Utf8Encoder {
  encode(s: string): Uint8Array;
  encodeInto(s: string, dest: Uint8Array): { read: number; written: number };
}
interface Utf8Decoder {
  decode(b: Uint8Array): string;
}
const G = globalThis as unknown as {
  TextEncoder: new () => Utf8Encoder;
  TextDecoder: new (label?: string, opts?: { fatal?: boolean }) => Utf8Decoder;
};
export const utf8Encoder: Utf8Encoder = new G.TextEncoder();
/** Same decoder settings as shared/codec (fatal; a leading BOM is stripped). */
export const utf8Decoder: Utf8Decoder = new G.TextDecoder('utf-8', { fatal: true });

const EMPTY = new Uint8Array(0);
const f32Scratch = new Float32Array(2);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
const f64Scratch = new Float64Array(1);
const u32x2Scratch = new Uint32Array(f64Scratch.buffer);
export const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

export const TWO_POW_32 = 2 ** 32;
export const TWO_POW_52 = 2 ** 52;
export const TWO_POW_53 = 2 ** 53;

/**
 * Reads [pos, end) of `buf`. Any failure sets `err` and returns 0; callers check `err` once per
 * logical unit. Semantics equal ByteReader (shared/codec): varuint <= 8 bytes and a safe integer,
 * varint (zigzag) < 2^32, strings must be valid UTF-8.
 */
export class Cursor {
  buf: Uint8Array = EMPTY;
  pos = 0;
  end = 0;
  err = false;

  reset(buf: Uint8Array, pos: number, end: number): this {
    this.buf = buf;
    this.pos = pos;
    this.end = end;
    this.err = false;
    return this;
  }

  fail(): number {
    this.err = true;
    this.pos = this.end;
    return 0;
  }

  u8(): number {
    if (this.pos >= this.end) return this.fail();
    return this.buf[this.pos++];
  }

  varuint(): number {
    const buf = this.buf;
    let pos = this.pos;
    const end = this.end;
    if (pos < end) {
      const b = buf[pos];
      if (b < 0x80) {
        this.pos = pos + 1;
        return b;
      }
    }
    let result = 0;
    let mul = 1;
    for (let i = 0; i < 8; i++) {
      if (pos >= end) return this.fail();
      const b = buf[pos++];
      result += (b & 0x7f) * mul;
      if (b < 0x80) {
        if (result > Number.MAX_SAFE_INTEGER) return this.fail();
        this.pos = pos;
        return result;
      }
      mul *= 128;
    }
    return this.fail();
  }

  /**
   * varuint written to arr[i]; returns false on error. Node ids exceed the Smi range, and returning
   * them from a call that V8 does not inline allocates a HeapNumber; storing in the callee does not.
   */
  varuintInto(arr: Float64Array, i: number): boolean {
    const buf = this.buf;
    let pos = this.pos;
    const end = this.end;
    let result = 0;
    let mul = 1;
    for (let k = 0; k < 8; k++) {
      if (pos >= end) {
        this.fail();
        return false;
      }
      const b = buf[pos++];
      result += (b & 0x7f) * mul;
      if (b < 0x80) {
        if (result > Number.MAX_SAFE_INTEGER) {
          this.fail();
          return false;
        }
        this.pos = pos;
        arr[i] = result;
        return true;
      }
      mul *= 128;
    }
    this.fail();
    return false;
  }

  varint(): number {
    const z = this.varuint();
    if (z >= TWO_POW_32) return this.fail();
    return (z >>> 1) ^ -(z & 1);
  }

  u32(): number {
    const p = this.pos;
    if (p + 4 > this.end) return this.fail();
    const b = this.buf;
    this.pos = p + 4;
    return (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
  }

  f32(): number {
    const p = this.pos;
    if (p + 4 > this.end) return this.fail();
    const b = this.buf;
    this.pos = p + 4;
    u32Scratch[0] = b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24);
    return f32Scratch[0];
  }

  f64(): number {
    const p = this.pos;
    if (p + 8 > this.end) return this.fail();
    const b = this.buf;
    this.pos = p + 8;
    u32x2Scratch[0] = b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24);
    u32x2Scratch[1] = b[p + 4] | (b[p + 5] << 8) | (b[p + 6] << 16) | (b[p + 7] << 24);
    return f64Scratch[0];
  }

  /** Skips `n` bytes. */
  skip(n: number): boolean {
    if (n > this.end - this.pos) {
      this.fail();
      return false;
    }
    this.pos += n;
    return true;
  }

  /**
   * Length-prefixed string: validates UTF-8 and advances. Returns the byte length; the bytes start at
   * `this.pos - length` afterwards. Sets err on truncation or invalid UTF-8.
   */
  str(): number {
    const n = this.varuint();
    if (this.err) return 0;
    if (n > this.end - this.pos) return this.fail();
    const s = this.pos;
    if (!isValidUtf8(this.buf, s, s + n)) return this.fail();
    this.pos = s + n;
    return n;
  }
}

/** Strict UTF-8 validation with exactly TextDecoder({fatal:true})'s acceptance rules. */
export function isValidUtf8(b: Uint8Array, start: number, end: number): boolean {
  let i = start;
  while (i < end) {
    const c = b[i];
    if (c < 0x80) {
      i++;
      continue;
    }
    if (c < 0xc2) return false;
    if (c < 0xe0) {
      if (i + 1 >= end || (b[i + 1] & 0xc0) !== 0x80) return false;
      i += 2;
      continue;
    }
    if (c < 0xf0) {
      if (i + 2 >= end) return false;
      const c1 = b[i + 1];
      if ((c1 & 0xc0) !== 0x80 || (b[i + 2] & 0xc0) !== 0x80) return false;
      if (c === 0xe0 && c1 < 0xa0) return false; // overlong
      if (c === 0xed && c1 >= 0xa0) return false; // surrogates
      i += 3;
      continue;
    }
    if (c < 0xf5) {
      if (i + 3 >= end) return false;
      const c1 = b[i + 1];
      if ((c1 & 0xc0) !== 0x80 || (b[i + 2] & 0xc0) !== 0x80 || (b[i + 3] & 0xc0) !== 0x80) return false;
      if (c === 0xf0 && c1 < 0x90) return false; // overlong
      if (c === 0xf4 && c1 >= 0x90) return false; // > U+10FFFF
      i += 4;
      continue;
    }
    return false;
  }
  return true;
}

/**
 * True when bytes start with a UTF-8 BOM. The wire decoder (TextDecoder) strips a leading BOM, so a
 * string value starting with U+FEFF would change in transit; the rules reject such values (BAD_VALUE).
 */
export function startsWithBom(b: Uint8Array, start: number, len: number): boolean {
  return len >= 3 && b[start] === 0xef && b[start + 1] === 0xbb && b[start + 2] === 0xbf;
}

/** Same string as TextEncoder -> TextDecoder would produce (lone surrogates become U+FFFD). */
export function wellFormed(s: string): string {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdfff) return utf8Decoder.decode(utf8Encoder.encode(s));
  }
  return s;
}

/** UTF-8 byte length of a JS string as TextEncoder would encode it (lone surrogates -> U+FFFD). */
export function utf8Length(s: string): number {
  let n = 0;
  const len = s.length;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i++;
      } else n += 3;
    } else n += 3;
  }
  return n;
}

export function decodeUtf8(b: Uint8Array, start: number, end: number): string {
  if (end - start < 64) {
    // ASCII fast path for short strings (keys, names)
    let ascii = true;
    for (let i = start; i < end; i++) {
      if (b[i] >= 0x80) {
        ascii = false;
        break;
      }
    }
    if (ascii) {
      let s = '';
      for (let i = start; i < end; i++) s += String.fromCharCode(b[i]);
      return s;
    }
  }
  return utf8Decoder.decode(b.subarray(start, end));
}

/** Growable little-endian writer (encoders only; allocates). */
export class Writer {
  buf: Uint8Array;
  len = 0;

  constructor(initial = 1024) {
    this.buf = new Uint8Array(Math.max(16, initial));
  }

  ensure(n: number): void {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.len + n) cap *= 2;
    const b = new Uint8Array(cap);
    b.set(this.buf.subarray(0, this.len));
    this.buf = b;
  }

  u8(v: number): void {
    this.ensure(1);
    this.buf[this.len++] = v;
  }

  u16(v: number): void {
    this.ensure(2);
    this.buf[this.len++] = v & 255;
    this.buf[this.len++] = (v >>> 8) & 255;
  }

  varuint(v: number): void {
    this.ensure(8);
    const b = this.buf;
    if (v < 0x80000000) {
      while (v > 0x7f) {
        b[this.len++] = (v & 0x7f) | 0x80;
        v >>>= 7;
      }
    } else {
      while (v > 0x7f) {
        b[this.len++] = (v % 128) | 0x80;
        v = Math.floor(v / 128);
      }
    }
    b[this.len++] = v;
  }

  varint(v: number): void {
    this.varuint(((v << 1) ^ (v >> 31)) >>> 0);
  }

  u32(v: number): void {
    this.ensure(4);
    const b = this.buf;
    const p = this.len;
    b[p] = v & 255;
    b[p + 1] = (v >>> 8) & 255;
    b[p + 2] = (v >>> 16) & 255;
    b[p + 3] = (v >>> 24) & 255;
    this.len = p + 4;
  }

  f32(v: number): void {
    f32Scratch[0] = v;
    this.u32(u32Scratch[0]);
  }

  f64(v: number): void {
    f64Scratch[0] = v;
    this.u32(u32x2Scratch[0]);
    this.u32(u32x2Scratch[1]);
  }

  raw(src: Uint8Array, start = 0, end = src.length): void {
    const n = end - start;
    this.ensure(n);
    this.buf.set(src.subarray(start, end), this.len);
    this.len += n;
  }

  /** varuint length + raw bytes. */
  bytes(src: Uint8Array, start = 0, end = src.length): void {
    this.varuint(end - start);
    this.raw(src, start, end);
  }

  str(s: string): void {
    let ascii = s.length <= 128;
    if (ascii) {
      for (let i = 0; i < s.length; i++) {
        if (s.charCodeAt(i) >= 0x80) {
          ascii = false;
          break;
        }
      }
    }
    if (ascii) {
      this.varuint(s.length);
      this.ensure(s.length);
      for (let i = 0; i < s.length; i++) this.buf[this.len++] = s.charCodeAt(i);
      return;
    }
    const n = utf8Length(s);
    this.varuint(n);
    this.ensure(n);
    utf8Encoder.encodeInto(s, this.buf.subarray(this.len, this.len + n));
    this.len += n;
  }

  /** Copy of the written bytes. */
  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }

  /** The written bytes without a copy when the buffer is at most 25% larger, else a copy. */
  finishTight(): Uint8Array {
    return (this.buf.length - this.len) * 4 <= this.len ? this.buf.subarray(0, this.len) : this.buf.slice(0, this.len);
  }
}

/** f32 bit pattern of a number (after rounding to f32). */
export function f32Bits(v: number): number {
  f32Scratch[0] = v;
  return u32Scratch[0];
}

export function bitsToF32(bits: number): number {
  u32Scratch[0] = bits;
  return f32Scratch[0];
}

/**
 * Zigzag delta between two node ids (< 2^53), wrapped into [-2^52, 2^52) so the zigzag value is
 * always a safe integer. Used by the node block id column.
 */
export function idDeltaZigzag(prev: number, id: number): number {
  let d = id - prev;
  if (d >= TWO_POW_52) d -= TWO_POW_53;
  else if (d < -TWO_POW_52) d += TWO_POW_53;
  return d >= 0 ? d * 2 : -d * 2 - 1;
}

/** Inverse of idDeltaZigzag (exact for every input in [0, 2^53)). */
export function idFromZigzag(prev: number, z: number): number {
  const d = z % 2 === 0 ? z / 2 : -(z + 1) / 2;
  if (d > 0 && prev >= TWO_POW_53 - d) return prev - TWO_POW_53 + d;
  if (d < 0 && prev < -d) return prev + d + TWO_POW_53;
  return prev + d;
}

type AnyTyped = Uint8Array | Uint16Array | Uint32Array | Int32Array | Float32Array | Float64Array;

/** New typed array of the same type with length `n`, holding a copy of the first min(len) items. */
export function resized<T extends AnyTyped>(a: T, n: number): T {
  const C = a.constructor as new (n: number) => T;
  const b = new C(n);
  if (a.length <= n) b.set(a as never);
  else b.set(a.subarray(0, n) as never);
  return b;
}

/** Capacity after growth: at least `need`, at least 1.25x the current capacity. */
export function grownCapacity(cap: number, need: number): number {
  return Math.max(need, Math.ceil(cap * 1.25), 16);
}
