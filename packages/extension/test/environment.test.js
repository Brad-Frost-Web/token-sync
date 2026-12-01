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

test('the presenter preloads every family the audience can pick, and every theme\'s own (#37)', async () => {
  const { AUDIENCE_FONTS, themeFamilies } = await import('../src/font-preload.js');
  assert.ok(AUDIENCE_FONTS.length > 100);
  assert.ok(AUDIENCE_FONTS.every((font) => typeof font.family === 'string' && font.category));
  assert.deepEqual(themeFamilies({ a: { '--ed-typography-font-family-x': 'Anton SC', '--ed-other': '1px' }, b: { '--ed-typography-font-family-y': "'Inter'" } }).sort(), ['Anton SC', 'Inter']);
});

test('the audience page pins Random to that same list', async () => {
  const { CATALOG_KEY, seedCatalog } = await import('../../remote/src/theme.js');
  const store = new Map();
  seedCatalog({ setItem: (k, v) => store.set(k, v) });
  const seeded = JSON.parse(store.get(CATALOG_KEY));
  const { AUDIENCE_FONTS } = await import('../src/font-preload.js');
  assert.equal(seeded.fonts.length, AUDIENCE_FONTS.length);
});

test('the checked-in audience fonts match the pinned recipe (run tools/audience-fonts.js if not)', async () => {
  const { STATIC_CATALOG } = await import('@brad-frost-web/eddie-recipes/recipes/tools/theme-customizer/google-fonts-catalog.js');
  const { AUDIENCE_FONTS } = await import('../src/audience-fonts.js');
  assert.deepEqual(AUDIENCE_FONTS.map((f) => f.family), STATIC_CATALOG.map((f) => f.family));
});
