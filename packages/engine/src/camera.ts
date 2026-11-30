import type { Box } from './prims.ts';

export const MIN_ZOOM = 0.0005;
export const MAX_ZOOM = 256;

/** screen = (world - (x, y)) * zoom, in CSS pixels. */
export class Camera {
  x = 0;
  y = 0;
  zoom = 1;
  vw = 1;
  vh = 1;
  dpr = 1;

  toWorldX(sx: number): number {
    return this.x + sx / this.zoom;
  }
  toWorldY(sy: number): number {
    return this.y + sy / this.zoom;
  }
  toScreenX(wx: number): number {
    return (wx - this.x) * this.zoom;
  }
  toScreenY(wy: number): number {
    return (wy - this.y) * this.zoom;
  }

  zoomAt(sx: number, sy: number, factor: number) {
    const wx = this.toWorldX(sx);
    const wy = this.toWorldY(sy);
    this.zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, this.zoom * factor));
    this.x = wx - sx / this.zoom;
    this.y = wy - sy / this.zoom;
  }

  centerOn(wx: number, wy: number, zoom = this.zoom) {
    this.zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
    this.x = wx - this.vw / (2 * this.zoom);
    this.y = wy - this.vh / (2 * this.zoom);
  }

  fit(b: Box, pad = 64) {
    const w = Math.max(b.maxX - b.minX, 1);
    const h = Math.max(b.maxY - b.minY, 1);
    const z = Math.min((this.vw - 2 * pad) / w, (this.vh - 2 * pad) / h, 1);
    this.centerOn((b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2, z);
  }
}
