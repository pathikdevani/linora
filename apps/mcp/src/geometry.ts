// 2D affine math matching packages/doc (Doc.localMatrix / worldMatrix): a node's local -> parent matrix is
// translate(x, y) * rotate(rotation) about its box center; a node's coordinate space for children is the
// product of its ancestors' matrices and its own. [a, b, c, d, e, f]: x' = a x + c y + e, y' = b x + d y + f.
// Rotation is radians, clockwise in y-down space (props.ts). MCP-facing rotation is degrees CCW.

export type Mat = [number, number, number, number, number, number];
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const IDENTITY: Mat = [1, 0, 0, 1, 0, 0];

export function localMatrix(x: number, y: number, w: number, h: number, rot: number): Mat {
  if (!rot) return [1, 0, 0, 1, x, y];
  const cx = w / 2;
  const cy = h / 2;
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  return [cos, sin, -sin, cos, x + cx - cos * cx + sin * cy, y + cy - sin * cx - cos * cy];
}

/** m1 * m2 (m2 applied first). */
export function mul(m1: Mat, m2: Mat): Mat {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

export function invert(m: Mat): Mat {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!det) return IDENTITY;
  const a = m[3] / det;
  const b = -m[1] / det;
  const c = -m[2] / det;
  const d = m[0] / det;
  return [a, b, c, d, -(a * m[4] + c * m[5]), -(b * m[4] + d * m[5])];
}

export function apply(m: Mat, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

/** Applies only the linear part (vectors / deltas). */
export function applyVec(m: Mat, dx: number, dy: number): [number, number] {
  return [m[0] * dx + m[2] * dy, m[1] * dx + m[3] * dy];
}

/** Rotation angle of a matrix (radians, clockwise in y-down). */
export function rotationOf(m: Mat): number {
  return Math.atan2(m[1], m[0]);
}

/** AABB of the box (0,0)-(w,h) under m. */
export function aabb(m: Mat, w: number, h: number): Box {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let i = 0; i < 4; i++) {
    const [X, Y] = apply(m, i & 1 ? w : 0, i & 2 ? h : 0);
    if (X < x0) x0 = X;
    if (Y < y0) y0 = Y;
    if (X > x1) x1 = X;
    if (Y > y1) y1 = Y;
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

export function union(boxes: readonly Box[]): Box | null {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const b of boxes) {
    x0 = Math.min(x0, b.x);
    y0 = Math.min(y0, b.y);
    x1 = Math.max(x1, b.x + b.w);
    y1 = Math.max(y1, b.y + b.h);
  }
  return x0 > x1 ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

export const degToRad = (deg: number) => (-deg * Math.PI) / 180;

/** Radians clockwise -> degrees counter-clockwise in (-180, 180]. */
export function radToDeg(rad: number): number {
  let d = (-rad * 180) / Math.PI;
  d = ((d % 360) + 360) % 360;
  if (d > 180) d -= 360;
  return Math.abs(d) < 1e-9 ? 0 : d;
}

/** Normalizes radians into (-PI, PI]. */
export function normRad(r: number): number {
  let x = r % (2 * Math.PI);
  if (x <= -Math.PI) x += 2 * Math.PI;
  if (x > Math.PI) x -= 2 * Math.PI;
  return x;
}

/** Line/arrow props from endpoints (parent space): w = length, h = 0, rotation = direction p0 -> p1. */
export function lineFromEndpoints(x1: number, y1: number, x2: number, y2: number): { x: number; y: number; width: number; height: number; rotation: number } {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  return { x: (x1 + x2) / 2 - len / 2, y: (y1 + y2) / 2, width: len, height: 0, rotation: len ? Math.atan2(dy, dx) : 0 };
}

/** Endpoints (parent space) of a line/arrow node. */
export function lineEndpoints(x: number, y: number, w: number, rot: number): { x1: number; y1: number; x2: number; y2: number } {
  const m = localMatrix(x, y, w, 0, rot);
  const [x1, y1] = apply(m, 0, 0);
  const [x2, y2] = apply(m, w, 0);
  return { x1, y1, x2, y2 };
}
