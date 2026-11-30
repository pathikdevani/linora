// Inline SVG icons (static strings, rendered with dangerouslySetInnerHTML: no per-icon components).

import { NodeKind } from '@linorahq/shared';

const svg = (body: string, size = 24) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round">${body}</svg>`;

export const ICONS = {
  move: svg('<path d="M6 4l12.5 7-5.6 1.4L10 18z"/>'),
  hand: svg(
    '<path d="M8.5 12.5V6.8a1.3 1.3 0 012.6 0V11m0-5.2V4.8a1.3 1.3 0 012.6 0V11m0-4.6a1.3 1.3 0 012.6 0V11m0-2.7a1.3 1.3 0 012.6 0v5.9a6 6 0 01-6 6h-.8a6 6 0 01-4.9-2.6l-2.4-3.5a1.4 1.4 0 012.3-1.6l1.3 1.6"/>',
  ),
  rect: svg('<rect x="4.5" y="5.5" width="15" height="13" rx="0.5"/>'),
  ellipse: svg('<circle cx="12" cy="12" r="7.5"/>'),
  triangle: svg('<path d="M12 4.8l7.8 13.7H4.2z"/>'),
  star: svg('<path d="M12 3.8l2.5 5.3 5.8.7-4.3 4 1.1 5.8L12 16.8l-5.1 2.8 1.1-5.8-4.3-4 5.8-.7z"/>'),
  line: svg('<path d="M5 19L19 5"/>'),
  arrow: svg('<path d="M5 19L19 5M11.5 5H19v7.5"/>'),
  pencil: svg('<path d="M4.5 19.5l1-4.2L16 4.8a1.8 1.8 0 012.6 0l.6.6a1.8 1.8 0 010 2.6L8.7 18.5z"/><path d="M14.5 6.3l3.2 3.2"/>'),
  path: svg('<path d="M4 17c3-9 6 3 9-4s5-5 7-3"/>'),
  text: svg('<path d="M6 7V5h12v2M12 5v14M9.5 19h5"/>'),
  frame: svg('<path d="M8 4v16M16 4v16M4 8h16M4 16h16"/>'),
  group: svg('<rect x="4.5" y="4.5" width="15" height="15" rx="1" stroke-dasharray="2.5 2"/>'),
};

const small = (s: string) => s.replace('width="24" height="24"', 'width="16" height="16"');

/** Layer-row icon by node kind. */
export const KIND_ICONS: Readonly<Record<number, string>> = {
  [NodeKind.RECT]: small(ICONS.rect),
  [NodeKind.ELLIPSE]: small(ICONS.ellipse),
  [NodeKind.LINE]: small(ICONS.line),
  [NodeKind.ARROW]: small(ICONS.arrow),
  [NodeKind.POLYGON]: small(ICONS.triangle),
  [NodeKind.STAR]: small(ICONS.star),
  [NodeKind.PATH]: small(ICONS.path),
  [NodeKind.TEXT]: small(ICONS.text),
  [NodeKind.FRAME]: small(ICONS.frame),
  [NodeKind.PAGE]: small(ICONS.frame),
  [NodeKind.GROUP]: small(ICONS.group),
};

export const EYE = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="2.8"/></svg>';
export const EYE_OFF = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3 3l18 18M10.6 5.6A10 10 0 0112 5.5C18.4 5.5 22 12 22 12a17 17 0 01-3.2 3.9M6.3 6.6C3.6 8.3 2 12 2 12s3.6 6.5 10 6.5c1.6 0 3-.4 4.2-1"/></svg>';
export const LOCK = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="5" y="10.5" width="14" height="10" rx="1.5"/><path d="M8 10.5V7.5a4 4 0 018 0v3"/></svg>';
export const UNLOCK = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="5" y="10.5" width="14" height="10" rx="1.5"/><path d="M8 10.5V7.5a4 4 0 017.6-1.7"/></svg>';
export const CHEVRON = '<svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor"><path d="M3 2l4 3-4 3z"/></svg>';
