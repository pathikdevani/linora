// TextMeasurer over the bundled Inter metrics (ADR 0014). Every peer (browser, MCP, doc workers)
// computes the same boxes: advances in font units, greedy word wrap at spaces, '\n' forces a break,
// weight >= 600 uses the bold advances, lineHeight 0 = round(1.4 x fontSize). Code points outside the
// atlas range measure as '?' (what the engine draws for them). The author of a text edit writes the
// resulting w/h in the same SET op, so peers never re-measure to agree.
//
// The line breaker works on UTF-8 bytes (forEachLine, zero allocations: the engine derives glyphs
// from TextView with it); string helpers are built on the same core, so breaks are identical.

import type { TextMeasurer } from '@linorahq/shared';
import { utf8Decoder, utf8Encoder } from '../bytes.ts';
import { FONT_METRICS } from './metrics.ts';

export { FONT_METRICS };

const M = FONT_METRICS;
const REGULAR = Float64Array.from(M.regular);
const BOLD = Float64Array.from(M.bold);
const QUESTION = 63 - M.first;

/** Auto line height factor for lineHeight = 0 (props.ts). */
export const AUTO_LINE_HEIGHT = 1.4;

/** Advance of a code point in font units (others than U+0020..U+007E measure as '?'). */
export function advanceUnits(codePoint: number, fontWeight: number): number {
  const a = fontWeight >= 600 ? BOLD : REGULAR;
  return a[codePoint >= M.first && codePoint <= M.last ? codePoint - M.first : QUESTION];
}

export function lineHeightPx(fontSize: number, lineHeight: number): number {
  return lineHeight > 0 ? lineHeight : Math.round(fontSize * AUTO_LINE_HEIGHT);
}

/** Width in px of bytes [start, end) as one line (UTF-8; one advance per code point). */
export function bytesWidth(b: Uint8Array, start: number, end: number, fontSize: number, fontWeight: number): number {
  const a = fontWeight >= 600 ? BOLD : REGULAR;
  let units = 0;
  for (let i = start; i < end; i++) {
    const c = b[i];
    if (c >= 0x80 && c < 0xc0) continue; // continuation byte: same code point
    units += a[c >= M.first && c <= M.last ? c - M.first : QUESTION];
  }
  return (units * fontSize) / M.unitsPerEm;
}

/**
 * Breaks UTF-8 text bytes [start, end) into lines: paragraphs at '\n', then (maxWidth !== null)
 * greedy word wrap at single spaces. Calls `line(byteStart, byteEnd, widthPx)` per line, in order.
 * Words wider than maxWidth stay on their own line; an empty paragraph is one empty line.
 */
export function forEachLine(
  b: Uint8Array,
  start: number,
  end: number,
  fontSize: number,
  fontWeight: number,
  maxWidth: number | null,
  line: (byteStart: number, byteEnd: number, widthPx: number) => void,
): void {
  let p = start;
  for (;;) {
    let pe = p;
    while (pe < end && b[pe] !== 10) pe++;
    if (maxWidth === null) line(p, pe, bytesWidth(b, p, pe, fontSize, fontWeight));
    else {
      const space = bytesWidth(SPACE, 0, 1, fontSize, fontWeight);
      // current line [ls, le) with width cw; empty while ls === le
      let ls = p;
      let le = p;
      let cw = 0;
      let w = p;
      for (;;) {
        let we = w;
        while (we < pe && b[we] !== 32) we++;
        const ww = bytesWidth(b, w, we, fontSize, fontWeight);
        if (le > ls && cw + space + ww > maxWidth) {
          line(ls, le, cw);
          ls = w;
          le = we;
          cw = ww;
        } else if (le > ls) {
          le = we;
          cw += space + ww;
        } else {
          ls = w;
          le = we;
          cw = ww;
        }
        if (we >= pe) break;
        w = we + 1;
      }
      line(ls, le, cw);
    }
    if (pe >= end) return;
    p = pe + 1;
  }
}

const SPACE = new Uint8Array([32]);

/** Width of a single line (no wrapping) in px. */
export function textWidth(s: string, fontSize: number, fontWeight: number): number {
  const b = utf8Encoder.encode(s);
  return bytesWidth(b, 0, b.length, fontSize, fontWeight);
}

/** Lines of `s` (same rule as forEachLine). */
export function wrapLines(s: string, fontSize: number, fontWeight: number, maxWidth: number | null): string[] {
  const b = utf8Encoder.encode(s);
  const out: string[] = [];
  forEachLine(b, 0, b.length, fontSize, fontWeight, maxWidth, (ls, le) => out.push(utf8Decoder.decode(b.subarray(ls, le))));
  return out;
}

export function createTextMeasurer(): TextMeasurer {
  return {
    measure(text, fontSize, fontWeight, lineHeight, maxWidth) {
      const b = utf8Encoder.encode(text);
      let w = 0;
      let lines = 0;
      forEachLine(b, 0, b.length, fontSize, fontWeight, maxWidth, (_s, _e, lw) => {
        if (lw > w) w = lw;
        lines++;
      });
      return { w, h: lines * lineHeightPx(fontSize, lineHeight), lines };
    },
  };
}
