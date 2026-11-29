import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { WHATS_NEW_RELEASES, whatsNewFor, UNVERIFIED_RELEASE } from './whatsnew.ts';

/**
 * `whatsnew.pending.json` is the file the deploy stamps into build.json for
 * the build it installs. A malformed item would either crash the sheet or
 * ship an empty "what changed" block, so the shape is checked here - before
 * the commit that the deploy will refuse to read.
 */
const pending = JSON.parse(
  readFileSync(new URL('../../whatsnew.pending.json', import.meta.url), 'utf8')
) as { headline: string; items: { title: string; detail: string; reason: string }[] };

test('pending notes have a headline and at least one usable item', () => {
  assert.ok(pending.headline.trim().length > 0, 'headline must not be empty');
  assert.ok(pending.items.length > 0, 'at least one item');
});

test('every pending item is specific: title, detail and reason', () => {
  for (const [i, item] of pending.items.entries()) {
    assert.ok(item.title.trim().length > 3, `item ${i}: title`);
    assert.ok(item.detail.trim().length > 20, `item ${i}: detail must say what changed`);
    assert.ok(item.reason.trim().length > 10, `item ${i}: reason must say why`);
  }
});

test('pending notes never duplicate a build id from the bundle', () => {
  // The file is id-less on purpose: the deploy stamps the id of the build it
  // actually installs. A hand-written id here would bind prose to a guess.
  const raw = JSON.stringify(pending);
  for (const release of WHATS_NEW_RELEASES) {
    assert.ok(!raw.includes(release.buildId), `pending must not claim ${release.buildId}`);
  }
});

test('the newest bundled release is a real, exact build id', () => {
  const top = WHATS_NEW_RELEASES[0];
  assert.match(top.buildId, /^ci-[0-9a-f]{7,40}$/, 'build ids are ci-<sha>');
  assert.equal(whatsNewFor(top.buildId), top);
  assert.equal(whatsNewFor('pending'), UNVERIFIED_RELEASE, "'pending' is not a build");
});
