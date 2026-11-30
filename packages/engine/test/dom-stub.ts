// Minimal `document` for Node tests: font.ts builds its SDF atlas with Canvas2D at import time. Glyphs
// get fixed metrics and no ink, which is enough for the engine's data structures. Import it first.
const ctx2d = {
  font: '',
  fillStyle: '',
  textBaseline: '',
  measureText: (s: string) => ({ width: 24 * s.length, fontBoundingBoxAscent: 44, fontBoundingBoxDescent: 12, actualBoundingBoxAscent: 25 }),
  fillText: () => {},
  getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
};
const g = globalThis as unknown as { document?: unknown };
g.document ??= { createElement: () => ({ width: 0, height: 0, getContext: () => ctx2d }) };
export {};
