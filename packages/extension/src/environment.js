// Eddie's environment axes on the presenter's page (#37): direction, density
// and pseudo-localized content, as the theme customizer previews them.
//
// The customizer applies its environment to its own page only. The audience
// page publishes the selection as one property per axis
// (`--token-sync-eddie-env-<axis>: <value>`), and the extension's content
// script turns those back into what the customizer would have done: `dir` and
// `lang` on <html>, the density's spacing tokens, and the page's light-DOM text
// rewritten, all reversible.

import { ENVIRONMENT_AXES, resolveEnvironment } from '../../../node_modules/@brad-frost-web/eddie-design-tokens/environment/axes.js';

export const ENV_PREFIX = '--token-sync-eddie-env-';

/** Split a room's props into the environment selection and everything else. */
export function splitEnvironment(props) {
  const selection = {};
  const rest = {};
  for (const [name, value] of Object.entries(props)) {
    if (name.startsWith(ENV_PREFIX)) {
      const axis = name.slice(ENV_PREFIX.length);
      if (ENVIRONMENT_AXES.some((a) => a.key === axis && a.values.some((v) => v.value === value))) selection[axis] = value;
    } else rest[name] = value;
  }

  return { selection, rest };
}

/** The props an environment selection publishes: one per axis. */
export function environmentProps(environment) {
  return Object.fromEntries(ENVIRONMENT_AXES.map((axis) => [`${ENV_PREFIX}${axis.key}`, environment?.[axis.key] ?? axis.defaultValue]));
}

/** Whether a selection asks for anything other than every axis's default. */
const isDefault = (selection) => ENVIRONMENT_AXES.every((axis) => (selection[axis.key] ?? axis.defaultValue) === axis.defaultValue);

/**
 * @param {{ document: Document }} options
 */
export function createEnvironment({ document }) {
  const html = document.documentElement;
  const managed = [...new Set(ENVIRONMENT_AXES.flatMap((axis) => axis.values.flatMap((v) => Object.keys(v.apply()?.attributes ?? {}))))];
  /** @type {Record<string, string | null> | null} */
  let originalAttributes = null;
  /** Each rewritten text node's own words, so a rewrite never compounds and can be undone. */
  const originalText = new Map();
  let lastKey = '';

  function restoreText() {
    for (const [node, text] of originalText) if (node.isConnected) node.nodeValue = text;
    originalText.clear();
  }

  function rewriteText(transforms) {
    if (!transforms.length) return restoreText();
    const walker = document.createTreeWalker(document.body, 4 /* NodeFilter.SHOW_TEXT */);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
      if (node.parentElement?.closest('script, style, noscript, textarea, code, pre')) continue;
      const own = originalText.get(node) ?? node.nodeValue ?? '';
      if (!own.trim()) continue;
      originalText.set(node, own);
      node.nodeValue = transforms.reduce((text, transform) => transform(text), own);
    }
  }

  function restore() {
    if (originalAttributes) for (const [name, value] of Object.entries(originalAttributes)) value === null ? html.removeAttribute(name) : html.setAttribute(name, value);
    originalAttributes = null;
    restoreText();
    lastKey = '';
  }

  return {
    /**
     * Put a selection on the page. Returns the custom properties it needs
     * (density), for the caller to apply with everything else.
     * @param {Record<string, string>} selection
     * @param {(name: string) => string} readToken
     */
    apply(selection, readToken) {
      if (isDefault(selection)) {
        restore();
        return {};
      }
      const { attributes, properties, transforms } = resolveEnvironment(selection, { readToken });
      const key = JSON.stringify(selection);
      if (key !== lastKey) {
        lastKey = key;
        originalAttributes ??= Object.fromEntries(managed.map((name) => [name, html.getAttribute(name)]));
        for (const [name, value] of Object.entries(originalAttributes)) value === null ? html.removeAttribute(name) : html.setAttribute(name, value);
        for (const [name, value] of Object.entries(attributes)) html.setAttribute(name, value);
        restoreText();
        rewriteText(transforms);
      }

      return properties;
    },
    restore,
  };
}
