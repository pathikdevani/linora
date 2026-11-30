// Columnar node-block writer for the generators: nodes are appended into typed arrays and written as
// one CREATE_BULK block (codec/block.ts format) with sequential sibling keys, so millions of nodes
// are produced without per-node objects or key strings.

import { NodeKind, Prop, ValueType } from '@linorahq/shared';
import { Writer, idDeltaZigzag } from '../bytes.ts';
import { BLOCK_VERSION } from '../codec/block.ts';
import { writeSequentialKey } from '../keys.ts';

export class GenBlockWriter {
  n = 0;
  private cap: number;
  id!: Float64Array;
  kind!: Uint8Array;
  /** 0 = the block parent, k = k-th node of this block (1-based). */
  parentRef!: Int32Array;
  /** Sequential key index (keys.ts writeSequentialKey) among the node's siblings. */
  keyIdx!: Float64Array;
  x!: Float32Array;
  y!: Float32Array;
  w!: Float32Array;
  h!: Float32Array;
  rotation!: Float32Array;
  fill!: Uint32Array;
  stroke!: Uint32Array;
  strokeWidth!: Float32Array;
  radius!: Float32Array;
  fontSize!: Float32Array;
  lineHeight!: Float32Array;
  fontWeight!: Uint16Array;
  textAlign!: Uint8Array;
  textSizing!: Uint8Array;
  text: (string | null)[] = [];
  name: (string | null)[] = [];
  points: (Float32Array | null)[] = [];

  constructor(capacity = 1024) {
    this.cap = 0;
    this.alloc(capacity);
  }

  private alloc(cap: number): void {
    const grow = <T extends Float64Array | Float32Array | Uint32Array | Uint16Array | Uint8Array | Int32Array>(a: T | undefined, C: new (n: number) => T): T => {
      const b = new C(cap);
      if (a) b.set(a.subarray(0, this.n) as never);
      return b;
    };
    this.id = grow(this.id, Float64Array);
    this.kind = grow(this.kind, Uint8Array);
    this.parentRef = grow(this.parentRef, Int32Array);
    this.keyIdx = grow(this.keyIdx, Float64Array);
    this.x = grow(this.x, Float32Array);
    this.y = grow(this.y, Float32Array);
    this.w = grow(this.w, Float32Array);
    this.h = grow(this.h, Float32Array);
    this.rotation = grow(this.rotation, Float32Array);
    this.fill = grow(this.fill, Uint32Array);
    this.stroke = grow(this.stroke, Uint32Array);
    this.strokeWidth = grow(this.strokeWidth, Float32Array);
    this.radius = grow(this.radius, Float32Array);
    this.fontSize = grow(this.fontSize, Float32Array);
    this.lineHeight = grow(this.lineHeight, Float32Array);
    this.fontWeight = grow(this.fontWeight, Uint16Array);
    this.textAlign = grow(this.textAlign, Uint8Array);
    this.textSizing = grow(this.textSizing, Uint8Array);
    this.cap = cap;
  }

  reset(): void {
    this.n = 0;
    this.text.length = 0;
    this.name.length = 0;
    this.points.length = 0;
  }

  /** Appends a node with default props; returns its index (its block ref is index + 1). */
  add(id: number, kind: number, parentRef: number, keyIdx: number): number {
    if (this.n === this.cap) this.alloc(this.cap * 2);
    const i = this.n++;
    this.id[i] = id;
    this.kind[i] = kind;
    this.parentRef[i] = parentRef;
    this.keyIdx[i] = keyIdx;
    this.x[i] = this.y[i] = this.w[i] = this.h[i] = this.rotation[i] = 0;
    this.fill[i] = this.stroke[i] = 0;
    this.strokeWidth[i] = this.radius[i] = this.lineHeight[i] = 0;
    this.fontSize[i] = 16;
    this.fontWeight[i] = 400;
    this.textAlign[i] = this.textSizing[i] = 0;
    this.text[i] = null;
    this.name[i] = null;
    this.points[i] = null;
    return i;
  }

  /** Encodes the nodes as one block under `rootParent` (props equal to their defaults are omitted). */
  finish(rootParent: number): Uint8Array {
    const n = this.n;
    const w = new Writer(64 + n * 40);
    w.u8(BLOCK_VERSION);
    w.varuint(n);
    w.varuint(rootParent);
    for (let i = 0; i < n; i++) w.varuint(i === 0 ? this.id[0] : idDeltaZigzag(this.id[i - 1], this.id[i]));
    w.ensure(n);
    for (let i = 0; i < n; i++) w.buf[w.len++] = this.kind[i];
    for (let i = 0; i < n; i++) w.varuint(this.parentRef[i]);
    for (let i = 0; i < n; i++) {
      w.ensure(32);
      const at = w.len++;
      const len = writeSequentialKey(this.keyIdx[i], w.buf, w.len);
      w.buf[at] = len;
      w.len += len;
    }
    const cols: { p: number; t: number; has: (i: number) => boolean; put: (i: number) => void }[] = [
      { p: Prop.NAME, t: ValueType.STRING, has: (i) => !!this.name[i], put: (i) => w.str(this.name[i]!) },
      { p: Prop.X, t: ValueType.F32, has: (i) => this.x[i] !== 0, put: (i) => w.f32(this.x[i]) },
      { p: Prop.Y, t: ValueType.F32, has: (i) => this.y[i] !== 0, put: (i) => w.f32(this.y[i]) },
      { p: Prop.W, t: ValueType.F32, has: (i) => this.w[i] !== 0, put: (i) => w.f32(this.w[i]) },
      { p: Prop.H, t: ValueType.F32, has: (i) => this.h[i] !== 0, put: (i) => w.f32(this.h[i]) },
      { p: Prop.ROTATION, t: ValueType.F32, has: (i) => this.rotation[i] !== 0, put: (i) => w.f32(this.rotation[i]) },
      { p: Prop.FILL, t: ValueType.U32, has: (i) => this.fill[i] !== 0, put: (i) => w.u32(this.fill[i]) },
      { p: Prop.STROKE, t: ValueType.U32, has: (i) => this.stroke[i] !== 0, put: (i) => w.u32(this.stroke[i]) },
      { p: Prop.STROKE_WIDTH, t: ValueType.F32, has: (i) => this.strokeWidth[i] !== 0, put: (i) => w.f32(this.strokeWidth[i]) },
      { p: Prop.CORNER_RADIUS, t: ValueType.F32, has: (i) => this.radius[i] !== 0, put: (i) => w.f32(this.radius[i]) },
      {
        p: Prop.POINTS,
        t: ValueType.F32_ARRAY,
        has: (i) => (this.points[i]?.length ?? 0) > 0,
        put: (i) => {
          const a = this.points[i]!;
          w.varuint(a.length);
          for (let k = 0; k < a.length; k++) w.f32(a[k]);
        },
      },
      { p: Prop.TEXT, t: ValueType.STRING, has: (i) => !!this.text[i], put: (i) => w.str(this.text[i]!) },
      { p: Prop.FONT_SIZE, t: ValueType.F32, has: (i) => this.kind[i] === NodeKind.TEXT && this.fontSize[i] !== 16, put: (i) => w.f32(this.fontSize[i]) },
      { p: Prop.FONT_WEIGHT, t: ValueType.I32, has: (i) => this.kind[i] === NodeKind.TEXT && this.fontWeight[i] !== 400, put: (i) => w.varint(this.fontWeight[i]) },
      { p: Prop.TEXT_ALIGN, t: ValueType.I32, has: (i) => this.textAlign[i] !== 0, put: (i) => w.varint(this.textAlign[i]) },
      { p: Prop.LINE_HEIGHT, t: ValueType.F32, has: (i) => this.lineHeight[i] !== 0, put: (i) => w.f32(this.lineHeight[i]) },
      { p: Prop.TEXT_SIZING, t: ValueType.I32, has: (i) => this.textSizing[i] !== 0, put: (i) => w.varint(this.textSizing[i]) },
    ];
    const bm = new Uint8Array((n + 7) >>> 3);
    const nColsAt = w.len;
    w.u8(0);
    let nCols = 0;
    for (const col of cols) {
      bm.fill(0);
      let count = 0;
      for (let i = 0; i < n; i++) {
        if (col.has(i)) {
          bm[i >>> 3] |= 1 << (i & 7);
          count++;
        }
      }
      if (count === 0) continue;
      nCols++;
      w.varuint(col.p);
      w.u8(col.t);
      if (count === n) w.u8(0);
      else {
        w.u8(1);
        w.raw(bm);
      }
      for (let i = 0; i < n; i++) if (count === n || bm[i >>> 3] & (1 << (i & 7))) col.put(i);
    }
    w.buf[nColsAt] = nCols; // < 128 columns
    return w.finish();
  }
}
