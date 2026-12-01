import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ENV_PREFIX, environmentProps, splitEnvironment } from '../src/environment.js';

test('the environment travels as one property per axis (#37)', () => {
  const props = environmentProps({ direction: 'rtl', content: 'pseudo' });
  assert.equal(props[`${ENV_PREFIX}direction`], 'rtl');
  assert.equal(props[`${ENV_PREFIX}content`], 'pseudo');
  assert.equal(props[`${ENV_PREFIX}density`], 'comfortable');
});

test('a page splits the environment from the tokens, and drops values no axis has', () => {
  const { selection, rest } = splitEnvironment({ [`${ENV_PREFIX}direction`]: 'rtl', [`${ENV_PREFIX}density`]: 'huge', [`${ENV_PREFIX}nope`]: 'x', '--ed-a': '1px' });
  assert.deepEqual(selection, { direction: 'rtl' });
  assert.deepEqual(rest, { '--ed-a': '1px' });
});
