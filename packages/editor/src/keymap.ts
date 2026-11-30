// Keyboard shortcuts (editor.md). Keys typed into inputs, textareas and contenteditable elements are left
// to them; benchmarks ignore the keyboard.

import { KIND_MASK, NodeKind } from '@linorahq/shared';
import type { Editor } from './editor.ts';

/** Elements that take typed keys (checkboxes, buttons and color swatches do not). */
export function isTypingTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || !el.tagName) return false;
  if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable) return true;
  return el.tagName === 'INPUT' && !/^(checkbox|radio|button|submit|reset|range|color|file)$/i.test((el as HTMLInputElement).type);
}

export function onKeyDown(ed: Editor, e: KeyboardEvent) {
  if (isTypingTarget(e.target)) return;
  if (ed.bench) return;
  const mod = e.metaKey || e.ctrlKey;
  const k = e.key.toLowerCase();
  if (e.code === 'Space') {
    e.preventDefault();
    ed.setSpaceDown(true);
    return;
  }
  if (mod) {
    let handled = true;
    if (e.code === 'BracketRight') ed.zOrder(e.shiftKey ? 'front' : 'forward');
    else if (e.code === 'BracketLeft') ed.zOrder(e.shiftKey ? 'back' : 'backward');
    else if (k === 'z') e.shiftKey ? ed.redo() : ed.undo();
    else if (k === 'y') ed.redo();
    else if (k === 'a') ed.selectAll();
    else if (k === 'd') ed.duplicate();
    else if (k === 'c') ed.copy();
    else if (k === 'x') ed.cut();
    else if (k === 'v') ed.paste();
    else if (k === '=' || k === '+') ed.zoomBy(2);
    else if (k === '-') ed.zoomBy(0.5);
    else if (k === '0') ed.zoomTo(1);
    else handled = false;
    if (handled) e.preventDefault();
    return;
  }
  if (ed.drag && k !== 'escape') return;
  if (e.shiftKey && e.code === 'Digit0') return ed.zoomTo(1);
  if (e.shiftKey && e.code === 'Digit1') return ed.fitAll();
  if (e.shiftKey && e.code === 'Digit2') return ed.fitSelection();
  if (e.shiftKey && k === 'l') return ed.setTool('arrow');
  switch (k) {
    case 'v':
      return ed.setTool('move');
    case 'h':
      return ed.setTool('hand');
    case 'r':
      return ed.setTool('rect');
    case 'o':
      return ed.setTool('ellipse');
    case 'l':
      return ed.setTool('line');
    case 'p':
      return ed.setTool('pencil');
    case 't':
      return ed.setTool('text');
    case 'f':
    case 'a':
      return ed.setTool('frame');
    case 'enter': {
      // Enter on a single text layer edits it with all text selected
      const sel = ed.selection;
      if (sel.length === 1 && (ed.doc.cols.kindFlags[sel[0]] & KIND_MASK) === NodeKind.TEXT) {
        e.preventDefault();
        ed.startTextEdit(sel[0], { select: 'all' });
      }
      return;
    }
    case 'escape':
      return ed.escape();
    case 'backspace':
    case 'delete':
      e.preventDefault();
      return ed.deleteSelection();
    case '=':
    case '+':
      return ed.zoomBy(2);
    case '-':
      return ed.zoomBy(0.5);
    case 'arrowleft':
    case 'arrowright':
    case 'arrowup':
    case 'arrowdown': {
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      const dx = k === 'arrowleft' ? -step : k === 'arrowright' ? step : 0;
      const dy = k === 'arrowup' ? -step : k === 'arrowdown' ? step : 0;
      return ed.translateSelection(dx, dy, 'Nudge');
    }
  }
}

export function onKeyUp(ed: Editor, e: KeyboardEvent) {
  if (e.code === 'Space') ed.setSpaceDown(false);
}
