import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isTypingTarget } from '../src/keymap.ts';

const el = (tagName: string, extra: Record<string, unknown> = {}) => ({ tagName, isContentEditable: false, ...extra }) as unknown as EventTarget;

test('shortcuts are left to text entry, not to checkboxes, buttons or color swatches', () => {
  assert.equal(isTypingTarget(el('TEXTAREA')), true); // includes the hidden in-place text editor
  assert.equal(isTypingTarget(el('SELECT')), true);
  assert.equal(isTypingTarget(el('DIV', { isContentEditable: true })), true);
  assert.equal(isTypingTarget(el('INPUT', { type: 'text' })), true);
  assert.equal(isTypingTarget(el('INPUT', { type: 'number' })), true);
  for (const type of ['checkbox', 'radio', 'button', 'color', 'range']) assert.equal(isTypingTarget(el('INPUT', { type })), false, type);
  assert.equal(isTypingTarget(el('BUTTON')), false);
  assert.equal(isTypingTarget(el('CANVAS')), false);
  assert.equal(isTypingTarget(null), false);
});
