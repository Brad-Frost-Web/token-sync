// What the extension runs in the synced tab: the applier, and nothing else.
//
// Messages come from the background over a port; the same client code as the
// drop-in validates them, keeps last-write-wins state and applies them with
// every guardrail (setProperty only, refusals, damping, hold \ to compare),
// and Eddie's contract on Eddie pages.
// Injected again after each navigation; a second injection into the same
// page is a no-op.

import { connect, createApplier, createFontLoader, createWipe, holdToCompare } from '../../client/src/index.js';
import { createNotifier, lazyEddieAdapter } from '../../script/src/eddie.js';
import { createEddieAdapter } from '../../adapter-eddie/src/adapter.js';
import { PRESET_KEY, presetLayer } from './preset.js';
import { createEnvironment, splitEnvironment } from './environment.js';
import { AUDIENCE_FONTS, injectThemeFonts, preloadFonts, themeFamilies } from './font-preload.js';
import { PORT_NAME } from './constants.js';

const HEARTBEAT_MS = 20000;
const RECONNECT_ATTEMPTS = 5;

export function startContent({ chrome = globalThis.chrome, document = globalThis.document, window = globalThis.window, timers = globalThis, presets = {}, themeFonts = '' } = {}) {
  if (globalThis.tokenSyncExtension) return globalThis.tokenSyncExtension;
  const listeners = new Set();
  let session = null;
  let stopComparing = () => {};
  let port = null;
  let heartbeat = null;
  let stopped = false;
  let attempts = 0;

  const wipe = createWipe({ document });
  // On an Eddie page, Eddie's contract: knobs expand and stay legible, and
  // what was nudged shows on the page (the same as token-sync-eddie.js).
  const readComputed = (name) => globalThis.getComputedStyle?.(document.documentElement)?.getPropertyValue(name) ?? '';
  // Google Fonts for a font-family token this page doesn't have (spec §10 Q3),
  // only what was applied, gone when the tab leaves the room.
  // No cap here: this runs only on the presenter's own tabs, and a room can
  // pass through dozens of families in a talk (the drop-in keeps its cap).
  const fonts = createFontLoader({ document, max: Infinity });
  const eddie = lazyEddieAdapter({ readComputed });
  let presetId;
  let presetAdapter;
  // Direction, density and pseudo-localized text from the audience page's
  // environment controls (#37).
  const environment = createEnvironment({ document });
  let themeFontStyle = null;
  function resolveTheme(props) {
    const { [PRESET_KEY]: theme, ...overrides } = props;
    if (!Object.hasOwn(presets, theme)) {
      presetId = undefined;
      return eddie.resolve(overrides);
    }
    if (!presetId) eddie.resolve({});
    const preset = presets[theme];
    if (presetId !== theme) {
      presetId = theme;
      // Contract colors and type scale reference primitives in the preset.
      // Subsequent knob edits are solved against the selected theme.
      presetAdapter = createEddieAdapter({ readComputed(name) {
        let value = preset[name];
        const seen = new Set();
        while (value && !seen.has(value)) {
          seen.add(value);
          const alias = /^var\((--[\w-]+)\)$/.exec(value);
          if (!alias) return value;
          value = preset[alias[1]];
        }
        return '';
      } });
    }
    const result = presetAdapter.resolve(overrides);
    return { ...result, props: { ...preset, ...result.props } };
  }
  const applier = createApplier({
    root: document.documentElement,
    onApply: ({ changed }) => {
      for (const name of changed) if (/font-family/.test(name)) fonts.ensure(readComputed(name));
    },
    resolve(all) {
      const { selection, rest } = splitEnvironment(all);
      const result = resolveTheme(rest);
      // Density scales the spacing roles as this theme defines them.
      const readToken = (name) => {
        let value = result.props[name] ?? readComputed(name);
        const seen = new Set();
        for (let alias; value && (alias = /^var\((--[\w-]+)\)$/.exec(value.trim())) && !seen.has(alias[1]); ) {
          seen.add(alias[1]);
          value = result.props[alias[1]] ?? readComputed(alias[1]);
        }
        return value ?? '';
      };
      const density = environment.apply(selection, readToken);
      return Object.keys(density).length ? { ...result, props: { ...result.props, ...density } } : result;
    },
    onResolved: createNotifier(document),
    transition: (update, { cause }) => (cause === 'hold' ? wipe(update) : update()),
    onRefuse: ({ name, value, reason }) => console.warn(`token-sync: refused ${name}: ${value} — ${reason}`),
  });

  function leave() {
    stopped = true;
    timers.clearInterval(heartbeat);
    stopComparing();
    session?.close();
    session = null;
    fonts.remove();
    environment.restore();
    themeFontStyle?.remove();
    themeFontStyle = null;
    delete document.documentElement.dataset.tokenSync;
    globalThis.tokenSyncExtension = null;
  }

  function open() {
    port = chrome.runtime.connect({ name: PORT_NAME });
    port.onMessage.addListener(onFrame);
    // The background went away. If it was stopped for being idle it comes
    // back on the next connect, and replays the room: try a few times before
    // putting the page back.
    port.onDisconnect.addListener(() => {
      timers.clearInterval(heartbeat);
      if (stopped) return;
      attempts += 1;
      if (attempts > RECONNECT_ATTEMPTS) leave();
      else timers.setTimeout(open, 250 * attempts);
    });
    // Messages on the port keep the background alive while this tab is synced.
    heartbeat = timers.setInterval(() => {
      try {
        port.postMessage({ kind: 'beat' });
      } catch {
        // The disconnect handler deals with it.
      }
    }, HEARTBEAT_MS);
  }

  function onFrame(frame) {
    attempts = 0;
    if (frame?.kind === 'config' && !session) {
      session = connect({
        room: frame.room,
        role: 'controller',
        applier,
        baseline: presetLayer(presets),
        keyFor: eddie.keyFor,
        transport: {
          publish: (msg) => msg, // this page only applies
          subscribe: (fn) => {
            listeners.add(fn);

            return () => listeners.delete(fn);
          },
          close: () => listeners.clear(),
        },
        onError: ({ errors }) => console.warn(`token-sync: dropped a message — ${errors.join('; ')}`),
      });
      stopComparing = holdToCompare(applier, { target: window });
      // Every theme's own faces (Madness Gothic, Anton SC, …), served from the
      // extension itself, so a theme's display font isn't a Google lookup.
      themeFontStyle = injectThemeFonts({ document, chrome, css: themeFonts });
      // Every font the audience can pick, ready before they pick it.
      // A preload that fails must never stop the room from applying.
      try {
        preloadFonts({ document, fonts, families: [...themeFamilies(presets), ...AUDIENCE_FONTS.map((font) => font.family)] });
      } catch (error) {
        console.warn(`token-sync: couldn't preload fonts — ${error.message}`);
      }
      document.documentElement.dataset.tokenSync = frame.room;
    } else if (frame?.kind === 'msg') {
      for (const fn of listeners) fn(frame.msg);
    } else if (frame?.kind === 'stop') {
      leave();
      port.disconnect();
    }
  }

  open();
  globalThis.tokenSyncExtension = { leave };

  return globalThis.tokenSyncExtension;
}
