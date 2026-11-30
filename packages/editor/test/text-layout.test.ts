import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TextAlign, TextSizing } from '@linorahq/shared';
import { createTextMeasurer, textWidth, wrapLines } from '@linorahq/doc/text';
import { alignAnchor, anchoredOrigin, caretPos, indexAt, layoutText, lineOf, measureBox, selectionRects, wordAt, type TextStyle } from '../src/text/layout.ts';

const style = (o: Partial<TextStyle> = {}): TextStyle => ({ fontSize: 16, fontWeight: 400, lineHeight: 0, textAlign: TextAlign.LEFT, textSizing: TextSizing.AUTO_WIDTH, ...o });
const near = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('lines break exactly like @linorahq/doc/text (shared with the engine)', () => {
  const s = 'one two three four five six seven';
  const st = style({ textSizing: TextSizing.AUTO_HEIGHT });
  const L = layoutText(s, st, 100);
  const ref = wrapLines(s, 16, 400, 100);
  assert.deepEqual(
    L.lines.map((l) => s.slice(l.start, l.end)),
    ref,
  );
  // every break consumes exactly one char
  for (let i = 1; i < L.lines.length; i++) assert.equal(L.lines[i].start, L.lines[i - 1].end + 1);
  assert.equal(L.lh, Math.round(16 * 1.4));
});

test('auto width ignores the box width; newlines break', () => {
  const L = layoutText('ab cd\nef', style(), 1);
  assert.deepEqual(
    L.lines.map((l) => [l.start, l.end]),
    [
      [0, 5],
      [6, 8],
    ],
  );
});

test('caret x matches text widths, alignment offsets the line', () => {
  const s = 'Hello world';
  const L = layoutText(s, style(), 0);
  near(caretPos(L, 5).x, textWidth('Hello', 16, 400));
  near(caretPos(L, s.length).x, textWidth(s, 16, 400));
  const w = 300;
  const C = layoutText(s, style({ textAlign: TextAlign.CENTER, textSizing: TextSizing.FIXED }), w);
  near(caretPos(C, 0).x, (w - textWidth(s, 16, 400)) / 2);
  const R = layoutText(s, style({ textAlign: TextAlign.RIGHT, textSizing: TextSizing.FIXED }), w);
  near(caretPos(R, s.length).x, w);
});

test('caret lines: an index at a line end stays on that line, the next line starts after the break', () => {
  const L = layoutText('ab\ncd', style(), 0);
  assert.equal(lineOf(L, 2), 0);
  assert.equal(lineOf(L, 3), 1);
  assert.equal(caretPos(L, 3).y, L.lh);
  near(caretPos(L, 3).x, 0);
});

test('indexAt picks the nearest boundary; clamps lines', () => {
  const s = 'Hello';
  const L = layoutText(s, style(), 0);
  const wH = textWidth('H', 16, 400);
  assert.equal(indexAt(L, wH * 0.4, 5), 0);
  assert.equal(indexAt(L, wH * 0.6, 5), 1);
  assert.equal(indexAt(L, 1e6, 5), 5);
  assert.equal(indexAt(L, -5, -100), 0);
  assert.equal(indexAt(L, 1e6, 1e6), 5);
});

test('surrogate pairs count as one char ("?" width) and keep UTF-16 indices', () => {
  const s = 'a😀b';
  const L = layoutText(s, style(), 0);
  assert.equal(L.lines[0].end, 4);
  near(caretPos(L, 3).x, textWidth('a?', 16, 400));
  assert.equal(indexAt(L, 1e6, 0), 4);
});

test('selection rects cover each line of the range', () => {
  const L = layoutText('ab\ncd', style(), 0);
  const r = selectionRects(L, 1, 4);
  assert.equal(r.length, 2);
  near(r[0].x, textWidth('a', 16, 400));
  assert.equal(r[1].y, L.lh);
  near(r[1].w, textWidth('c', 16, 400));
});

test('measureBox follows the sizing rule (ADR 0014)', () => {
  const m = createTextMeasurer();
  const aw = measureBox('one two three', style(), 5, 5);
  const ref = m.measure('one two three', 16, 400, 0, null);
  assert.deepEqual(aw, { w: ref.w, h: ref.h });
  const ah = measureBox('one two three', style({ textSizing: TextSizing.AUTO_HEIGHT }), 40, 5);
  assert.equal(ah.w, 40);
  assert.equal(ah.h, m.measure('one two three', 16, 400, 0, 40).h);
  assert.deepEqual(measureBox('x', style({ textSizing: TextSizing.FIXED }), 7, 9), { w: 7, h: 9 });
});

test('anchoredOrigin keeps the alignment edge, rotated too', () => {
  // unrotated: left keeps x, center shifts by half, right by the whole change
  assert.deepEqual(anchoredOrigin(10, 20, 100, 30, 0, 140, 30, alignAnchor(TextAlign.LEFT)), { x: 10, y: 20 });
  const c = anchoredOrigin(10, 20, 100, 30, 0, 140, 30, alignAnchor(TextAlign.CENTER));
  near(c.x, -10);
  near(c.y, 20);
  near(anchoredOrigin(10, 20, 100, 30, 0, 140, 30, 1).x, -30);
  // rotated 90°: the top-left corner (left anchor) stays at the same parent-space point
  const r = Math.PI / 2;
  const corner = (x: number, y: number, w: number, h: number) => {
    const cx = x + w / 2;
    const cy = y + h / 2;
    return [cx + Math.cos(r) * (-w / 2) - Math.sin(r) * (-h / 2), cy + Math.sin(r) * (-w / 2) + Math.cos(r) * (-h / 2)];
  };
  const o = anchoredOrigin(10, 20, 100, 30, r, 160, 60, 0);
  const [ax, ay] = corner(10, 20, 100, 30);
  const [bx, by] = corner(o.x, o.y, 160, 60);
  near(ax, bx, 1e-9);
  near(ay, by, 1e-9);
});

test('wordAt', () => {
  assert.deepEqual(wordAt('one two', 1), [0, 3]);
  assert.deepEqual(wordAt('one two', 3), [0, 3]);
  assert.deepEqual(wordAt('one two', 5), [4, 7]);
  assert.deepEqual(wordAt('', 0), [0, 0]);
});
