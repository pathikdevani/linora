// RGBA8 packed little-endian: R | G<<8 | B<<16 | A<<24 (same layout as the engine's GPU buffer).

export function rgba(r: number, g: number, b: number, a = 255): number {
  return ((r & 255) | ((g & 255) << 8) | ((b & 255) << 16) | ((a & 255) << 24)) >>> 0;
}

export function alphaOf(c: number): number {
  return (c >>> 24) & 255;
}

/** "#RRGGBB" when opaque, "#RRGGBBAA" otherwise, "none" when fully transparent. */
export function colorToHex(c: number): string {
  const a = alphaOf(c);
  if (a === 0) return 'none';
  const h = (v: number) => v.toString(16).padStart(2, '0').toUpperCase();
  const rgb = `#${h(c & 255)}${h((c >>> 8) & 255)}${h((c >>> 16) & 255)}`;
  return a === 255 ? rgb : rgb + h(a);
}

/** Parses "#RGB", "#RRGGBB", "#RRGGBBAA" (hash optional) or "none". Returns null when malformed. */
export function hexToColor(s: string): number | null {
  let t = s.trim().toLowerCase();
  if (t === 'none' || t === 'transparent') return 0;
  t = t.replace(/^#/, '');
  if (t.length === 3) t = t[0] + t[0] + t[1] + t[1] + t[2] + t[2];
  if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/.test(t)) return null;
  const n = (i: number) => parseInt(t.slice(i, i + 2), 16);
  return rgba(n(0), n(2), n(4), t.length === 8 ? n(6) : 255);
}
