// Copies the phone remote and the presenter page, with the modules they load,
// into packages/relay/site/ for the hosted Worker to serve as static assets
// (#37). The layout mirrors packages/, so the pages' relative imports work
// unchanged. Each page gets a meta tag telling it the relay is its own origin,
// so the audience link needs no relay= parameter.
//
//   node tools/build-relay-site.js

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildExtension } from '../packages/extension/build.js';
import { bundle } from './bundle.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'packages/relay/site');
const META = '<meta name="token-sync-remote-relay" content="same-origin" />';

rmSync(out, { recursive: true, force: true });
for (const dir of ['client/src', 'protocol/src', 'remote/src']) {
  cpSync(join(root, 'packages', dir), join(out, dir), { recursive: true });
}
// The theme page needs what the extension popup carries: Eddie's components,
// the customizer recipe, every theme's tokens, and the theme catalog.
const extension = buildExtension(mkdtempSync(join(tmpdir(), 'token-sync-ext-')));
for (const item of ['eddie', 'themes.css', 'tokens.json', 'theme-fonts.css']) cpSync(join(extension, item), join(out, item), { recursive: true });
rmSync(extension, { recursive: true, force: true });
// The audience page runs a newer Eddie than the extension (#39): the
// customizer's standalone position and the page banner arrived in 0.82.
const remoteRequire = createRequire(join(root, 'packages/remote/package.json'));
for (const name of ['eddie-web-components', 'eddie-recipes']) {
  const pkg = dirname(remoteRequire.resolve(`@brad-frost-web/${name}/package.json`));
  const target = join(out, 'eddie', name === 'eddie-recipes' ? 'recipes' : 'components', 'cdn');
  rmSync(target, { recursive: true, force: true });
  cpSync(join(pkg, 'cdn'), target, { recursive: true });
}
mkdirSync(join(out, 'remote'), { recursive: true });
writeFileSync(join(out, 'remote/theme.js'), bundle(join(root, 'packages/remote/src/theme.js')));

for (const page of ['index.html', 'presenter.html', 'theme.html']) {
  const html = readFileSync(join(root, 'packages/remote', page), 'utf8');
  if (!html.includes('<meta charset="utf-8" />')) throw new Error(`build-relay-site: ${page} has no charset meta to anchor on`);
  mkdirSync(join(out, 'remote'), { recursive: true });
  writeFileSync(join(out, 'remote', page), html.replace('<meta charset="utf-8" />', `<meta charset="utf-8" />\n    ${META}`));
}
console.log(`Wrote ${out}`);
