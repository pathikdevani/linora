// A GpuSink that records uploads in CPU arrays (tests only; the real one is the WebGL renderer).
import type { GpuSink } from '../src/derive.ts';
import { CHUNK, IMP_SLOTS, STRIDE_BYTES } from '../src/prims.ts';

export class FakeGpu implements GpuSink {
  primCap = 0;
  chunkCap = 0;
  inst = new Uint8Array(0);
  flags = new Uint8Array(0);
  imp = new Uint8Array(0);
  impFlags = new Uint8Array(0);
  uploads = 0;

  ensureCapacity(needPrims: number, needChunks: number, keepPrims: number): number {
    if (needPrims <= this.primCap && needChunks <= this.chunkCap) return this.primCap;
    const cap = Math.max(CHUNK, Math.ceil(Math.max(needPrims, needChunks * CHUNK, this.primCap * 1.25) / CHUNK) * CHUNK);
    const g = (a: Uint8Array, n: number, keep: number) => {
      const b = new Uint8Array(n);
      b.set(a.subarray(0, Math.min(keep, a.length)));
      return b;
    };
    this.inst = g(this.inst, cap * STRIDE_BYTES, keepPrims * STRIDE_BYTES);
    this.flags = g(this.flags, cap * 4, keepPrims * 4);
    this.imp = g(this.imp, (cap / CHUNK) * IMP_SLOTS * STRIDE_BYTES, Math.ceil(keepPrims / CHUNK) * IMP_SLOTS * STRIDE_BYTES);
    this.impFlags = g(this.impFlags, (cap / CHUNK) * IMP_SLOTS * 4, Math.ceil(keepPrims / CHUNK) * IMP_SLOTS * 4);
    this.primCap = cap;
    this.chunkCap = cap / CHUNK;
    return cap;
  }
  uploadInstances(first: number, count: number, inst: Uint8Array, flags: Uint8Array) {
    this.inst.set(inst.subarray(0, count * STRIDE_BYTES), first * STRIDE_BYTES);
    this.flags.set(flags.subarray(0, count * 4), first * 4);
    this.uploads++;
  }
  uploadFlags(first: number, count: number, flags: Uint8Array) {
    this.flags.set(flags.subarray(0, count * 4), first * 4);
  }
  moveChunks(c: number, k: number, n: number) {
    const P = CHUNK * STRIDE_BYTES;
    const I = IMP_SLOTS * STRIDE_BYTES;
    this.inst.copyWithin((c + k) * P, c * P, n * P);
    this.flags.copyWithin((c + k) * CHUNK * 4, c * CHUNK * 4, n * CHUNK * 4);
    this.imp.copyWithin((c + k) * I, c * I, n * I);
    this.impFlags.copyWithin((c + k) * IMP_SLOTS * 4, c * IMP_SLOTS * 4, n * IMP_SLOTS * 4);
    for (let i = (c + 1) * CHUNK; i < (c + k) * CHUNK; i++) this.flags[i * 4] = 2;
    for (let i = (c + 1) * IMP_SLOTS; i < (c + k) * IMP_SLOTS; i++) this.impFlags[i * 4] = 2;
  }
  bakes = 0;
  bakeTranslate(inst: Int32Array, nInst: number, imp: Int32Array, nImp: number, dx: number, dy: number, selectedOnly: boolean) {
    this.bakes++;
    const fx = Math.fround(dx);
    const fy = Math.fround(dy);
    const move = (buf: Uint8Array, flags: Uint8Array, s: number, e: number) => {
      const f = new Float32Array(buf.buffer);
      for (let i = s; i < e; i++) {
        if (selectedOnly && !(flags[i * 4] & 1)) continue;
        f[i * 10] = Math.fround(f[i * 10] + fx);
        f[i * 10 + 1] = Math.fround(f[i * 10 + 1] + fy);
      }
    };
    if (selectedOnly) {
      move(this.inst, this.flags, 0, this.primCap);
      move(this.imp, this.impFlags, 0, this.chunkCap * IMP_SLOTS);
      return;
    }
    for (let i = 0; i < nInst; i++) move(this.inst, this.flags, inst[i * 2], inst[i * 2 + 1]);
    for (let i = 0; i < nImp; i++) move(this.imp, this.impFlags, imp[i * 2] * IMP_SLOTS, imp[i * 2 + 1] * IMP_SLOTS);
  }
  uploadImpostors(c0: number, n: number, imp: Uint8Array, impFlags: Uint8Array, flagsOnly: boolean) {
    if (!flagsOnly) this.imp.set(imp.subarray(0, n * IMP_SLOTS * STRIDE_BYTES), c0 * IMP_SLOTS * STRIDE_BYTES);
    this.impFlags.set(impFlags.subarray(0, n * IMP_SLOTS * 4), c0 * IMP_SLOTS * 4);
  }
}
