import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tabTarget } from './focus-trap.ts';

const state = (over: Partial<Parameters<typeof tabTarget>[0]>) => ({
  shift: false,
  atFirst: false,
  atLast: false,
  inside: true,
  ...over
});

test('Tab in the middle of the dialog is left to the browser', () => {
  assert.equal(tabTarget(state({})), 'native');
});

test('Tab on the last node wraps to the first', () => {
  assert.equal(tabTarget(state({ atLast: true })), 'first');
});

test('Shift+Tab on the first node wraps to the last', () => {
  assert.equal(tabTarget(state({ shift: true, atFirst: true })), 'last');
});

test('Shift+Tab in the middle is left to the browser', () => {
  assert.equal(tabTarget(state({ shift: true })), 'native');
});

test('focus that escaped the dialog is pulled back to the near edge', () => {
  assert.equal(tabTarget(state({ inside: false })), 'first');
  assert.equal(tabTarget(state({ inside: false, shift: true })), 'last');
});

test('a single focusable node wraps onto itself, never out', () => {
  const only = { shift: false, atFirst: true, atLast: true, inside: true };
  assert.equal(tabTarget(only), 'first');
  assert.equal(tabTarget({ ...only, shift: true }), 'last');
});
