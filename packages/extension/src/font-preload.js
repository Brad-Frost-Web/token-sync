// Every font the audience can reach, loaded before they reach it (#37).
//
// The theme customizer's Random picks from its font catalog. The audience
// page pins that catalog to Eddie's static list (STATIC_CATALOG, about 170
// Google families), and the presenter's tabs load the same list, plus every
// theme's own families, as soon as they join the room. A font a phone picks is
// then already on the presenter's screen, so the change lands at once instead
// of after a round trip to Google.

import { AUDIENCE_FONTS } from './audience-fonts.js';

export { AUDIENCE_FONTS };

/** Each theme's own families, from its `--ed-typography-font-family-*` primitives. */
export function themeFamilies(presets) {
  const families = new Set();
  for (const preset of Object.values(presets)) {
    for (const [name, value] of Object.entries(preset)) if (name.startsWith('--ed-typography-font-family-') && typeof value === 'string') families.add(value.trim().replace(/^(["'])(.*)\1$/, '$2'));
  }

  return [...families];
}

/**
 * Request every family's stylesheet through the page's font loader, then ask
 * the browser to download each one (its Latin subset) right away.
 * @param {{ document: Document, fonts: { ensure(value: string): string[] }, families: string[] }} options
 */
export function preloadFonts({ document, fonts, families }) {
  for (const family of families) fonts.ensure(`"${family}"`);
  // Faces the page now has from the extension's own @font-face rules: fetch them too.
  for (const family of families) document?.fonts?.load?.(`1em "${family}"`)?.catch?.(() => {});
  if (typeof document?.querySelectorAll !== 'function') return;
  for (const link of document.querySelectorAll('link[data-token-sync-font]')) {
    if (link.dataset.tokenSyncPreloaded) continue;
    link.dataset.tokenSyncPreloaded = 'true';
    const family = link.dataset.tokenSyncFont;
    link.addEventListener('load', () => {
      document.fonts?.load?.(`1em "${family}"`).catch(() => {});
      document.fonts?.load?.(`bold 1em "${family}"`).catch(() => {});
    }, { once: true });
  }
}

/**
 * Put every theme's @font-face rules on the page, pointing at the font files
 * the extension carries (web_accessible_resources). Returns the <style>, or
 * null where there's nothing to add or no extension URL to point at.
 * @param {{ document: Document, chrome: { runtime?: { getURL?(path: string): string } }, css: string }} options
 */
export function injectThemeFonts({ document, chrome, css }) {
  const base = chrome?.runtime?.getURL?.('eddie/tokens/core/fonts/');
  if (!css || !base || typeof document?.createElement !== 'function' || !document.head) return null;
  const style = document.createElement('style');
  style.dataset.tokenSyncThemeFonts = '';
  style.textContent = css.replaceAll('eddie/tokens/core/fonts/', base);
  document.head.append(style);

  return style;
}
