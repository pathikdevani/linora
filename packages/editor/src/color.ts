// Colors are packed RGBA8 in a u32, little-endian: R | G<<8 | B<<16 | A<<24.

export function rgba(r: number, g: number, b: number, a = 255): number {
  return (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
}

export function alphaOf(c: number): number {
  return (c >>> 24) & 255;
}

export function toHex(c: number): string {
  const r = c & 255;
  const g = (c >>> 8) & 255;
  const b = (c >>> 16) & 255;
  return ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1).toUpperCase();
}

/** Parses "RRGGBB", "#RGB" etc. Returns the packed RGB part (alpha 0) or null. */
export function parseHex(s: string): number | null {
  let h = s.trim().replace(/^#/, '');
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  if (!/^[0-9a-fA-F]{6}$/.test(h)) return null;
  const n = parseInt(h, 16);
  return rgba((n >> 16) & 255, (n >> 8) & 255, n & 255, 0);
}

export function hexToRgba(hex: string, a = 255): number {
  const c = parseHex(hex) ?? 0;
  return (c | (a << 24)) >>> 0;
}
