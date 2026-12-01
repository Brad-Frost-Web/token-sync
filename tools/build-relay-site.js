// Copies the phone remote and the presenter page, with the modules they load,
// into packages/relay/site/ for the hosted Worker to serve as static assets
// (#37). The layout mirrors packages/, so the pages' relative imports work
// unchanged. Each page gets a meta tag telling it the relay is its own origin,
// so the audience link needs no relay= parameter.
//
//   node tools/build-relay-site.js

import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'packages/relay/site');
const META = '<meta name="token-sync-remote-relay" content="same-origin" />';

rmSync(out, { recursive: true, force: true });
for (const dir of ['client/src', 'protocol/src', 'remote/src']) {
  cpSync(join(root, 'packages', dir), join(out, dir), { recursive: true });
}
for (const page of ['index.html', 'presenter.html']) {
  const html = readFileSync(join(root, 'packages/remote', page), 'utf8');
  if (!html.includes('<meta charset="utf-8" />')) throw new Error(`build-relay-site: ${page} has no charset meta to anchor on`);
  mkdirSync(join(out, 'remote'), { recursive: true });
  writeFileSync(join(out, 'remote', page), html.replace('<meta charset="utf-8" />', `<meta charset="utf-8" />\n    ${META}`));
}
console.log(`Wrote ${out}`);
