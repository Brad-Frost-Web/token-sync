// npm run build:extension — writes dist/extension/, ready to load unpacked
// (chrome://extensions → Load unpacked; about:debugging → Load Temporary Add-on).
//
// MV3 forbids remote code, so Eddie is copied in from the pinned packages
// rather than loaded from a CDN: the components' and recipes' self-contained
// CDN builds, and the bfw theme's tokens, base styles and fonts.

import { cpSync, existsSync, readFileSync, readdirSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tokensFrom } from '../cli/src/css.js';
import { createRequire } from 'node:module';
import { bundle, REPO_ROOT } from '../../tools/bundle.js';

const HERE = join(REPO_ROOT, 'packages/extension');
const require = createRequire(join(HERE, 'package.json'));
const packageRoot = (name) => dirname(require.resolve(`${name}/package.json`));

export function buildExtension(out = join(REPO_ROOT, 'dist/extension')) {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const script = (entry, file) => writeFileSync(join(out, file), bundle(join(HERE, 'src', entry)));
  script('background.js', 'background.js');
  script('popup.js', 'popup.js');
  cpSync(join(HERE, 'manifest.json'), join(out, 'manifest.json'));
  cpSync(join(HERE, 'popup.html'), join(out, 'popup.html'));
  cpSync(join(HERE, 'popup.html'), join(out, 'controls.html'));
  cpSync(join(HERE, 'panel.css'), join(out, 'panel.css'));

  const components = packageRoot('@brad-frost-web/eddie-web-components');
  cpSync(join(components, 'cdn'), join(out, 'eddie/components/cdn'), { recursive: true });
  // The controls window's customizer: the recipes' self-contained CDN build.
  cpSync(join(packageRoot('@brad-frost-web/eddie-recipes'), 'cdn'), join(out, 'eddie/recipes/cdn'), { recursive: true });
  const tokens = packageRoot('@brad-frost-web/eddie-design-tokens');
  for (const path of ['bfw/build/css', 'bfw/css', 'core/css', 'core/fonts']) {
    cpSync(join(tokens, path), join(out, 'eddie/tokens', path), { recursive: true });
  }

  const themes = {};
  const presets = {};
  const sheets = [];
  // Every theme's self-hosted faces (Madness Gothic, Anton SC, …), with URLs
  // relative to the extension root (#37). Remote @imports (a Typekit kit) are
  // left out: they only serve their own sites.
  const faces = [];
  for (const theme of readdirSync(tokens).sort()) {
    const file = join(tokens, theme, 'build/css', theme + '.css');
    if (!existsSync(file)) continue;
    const css = readFileSync(file, 'utf8');
    sheets.push(css);
    const fontsCss = join(tokens, theme, 'css', 'fonts.css');
    if (existsSync(fontsCss)) faces.push(readFileSync(fontsCss, 'utf8').replace(/^@import[^;]*;\s*$/gm, '').replaceAll('../../core/fonts/', 'eddie/tokens/core/fonts/'));
    presets[theme] = Object.fromEntries(Object.entries(tokensFrom(css)).filter(([name]) => name.startsWith('--ed-')));
    themes[theme] = Object.keys(presets[theme]).sort();
  }
  // Inject a self-contained applier: only the preset ID crosses the relay.
  const content = bundle(join(HERE, 'src/content.js'));
  const themeFonts = faces.join('\n');
  writeFileSync(join(out, 'content.js'), `(() => { const api = ${content}api.startContent({ presets: ${JSON.stringify(presets)}, themeFonts: ${JSON.stringify(themeFonts)} }); })();`);
  writeFileSync(join(out, 'theme-fonts.css'), themeFonts);
  writeFileSync(join(out, 'themes.css'), sheets.join('\n'));
  writeFileSync(join(out, 'tokens.json'), JSON.stringify(themes));

  return out;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  console.log(`built ${buildExtension()}`);
}
