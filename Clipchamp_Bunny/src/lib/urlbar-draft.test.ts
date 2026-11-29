import assert from 'node:assert/strict';
import test from 'node:test';
import { nextDraft } from './urlbar-draft.ts';

const base = {
  prevTabId: 'a',
  tabId: 'a',
  url: 'https://a.test/',
  focused: true,
  draft: 'half typ'
};

test('a page load in the same tab never steals a focused draft', () => {
  assert.equal(nextDraft({ ...base, url: 'https://a.test/redirect' }).draft, 'half typ');
});

test('switching tabs while focused shows the NEW tab URL', () => {
  // Ctrl+Tab with the caret in the bar: the old draft belonged to tab a.
  assert.deepEqual(nextDraft({ ...base, tabId: 'b', url: 'https://b.test/' }), {
    draft: 'https://b.test/',
    tabId: 'b'
  });
});

test('an unfocused bar mirrors the active tab', () => {
  assert.equal(nextDraft({ ...base, focused: false }).draft, 'https://a.test/');
});

test('the first tab to appear is mirrored even while focused', () => {
  assert.equal(
    nextDraft({ ...base, prevTabId: null, tabId: 'b', url: 'https://b.test/' }).draft,
    'https://b.test/'
  );
});

test('closing the last tab clears the bar', () => {
  assert.equal(nextDraft({ ...base, prevTabId: 'a', tabId: null, url: '' }).draft, '');
});
