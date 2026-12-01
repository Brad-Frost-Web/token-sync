// The audience theme page (#37): Eddie's full theme customizer on a phone,
// as a quiet controller in a relay room. Pick any of Brad's themes, press
// Random, tweak anything: the change shows on the presenter's screen, in the
// tabs the extension has in the room, and nowhere else.
//
// Built by tools/build-relay-site.js into site/remote/theme.js (one classic
// script), next to the Eddie assets the extension build copies in.

import { createRemoteTransport } from '../../client/src/transports.js';
import { connect } from '../../client/src/connect.js';
import { PRESET_KEY, presetLayer } from '../../extension/src/preset.js';
import { environmentProps } from '../../extension/src/environment.js';
import { AUDIENCE_FONTS } from '../../extension/src/font-preload.js';

/** The customizer's font catalog, in its own cache's shape (#37). */
export const CATALOG_KEY = 'ed-r-theme-customizer:catalog:v1';

/**
 * Pin Random to the fonts the presenter's tabs preload: the customizer reads
 * its catalog from this cache before fetching Google's whole list, so seeding
 * it keeps every pick to a family that's already on the big screen.
 */
export function seedCatalog(storage = globalThis.localStorage) {
  try {
    storage.setItem(CATALOG_KEY, JSON.stringify({ fetchedAt: Date.now(), fonts: AUDIENCE_FONTS }));
  } catch {
    // Private mode or full storage: Random falls back to Google's list.
  }
}

// Before the customizer loads: this script runs first (see theme.html).
if (typeof document !== 'undefined') seedCatalog();
import { remoteSettings, statusMessage } from './remote.js';

/**
 * Publish every edit for every theme (`*`): the presenter's tabs show
 * different products in different themes, and each should follow.
 * @param {{ publish(msg: object): object }} transport
 */
export function everyTheme(transport) {
  return new Proxy(transport, {
    get(target, key) {
      if (key === 'publish') return (msg) => target.publish(msg?.op !== 'snapshot' ? { ...msg, scope: '*' } : msg);
      const value = Reflect.get(target, key);

      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** "1,086 live", for the tag beside the title (#39). */
export function liveMessage(count) {
  return `${new Intl.NumberFormat('en-US').format(count)} live`;
}

/**
 * Two fixes the pinned customizer has no switch for yet, filed upstream on
 * Eddie: hide its room card (this page says nothing about rooms unless
 * something's wrong) and give each color's label room for one line.
 */
export const CUSTOMIZER_CSS = `
.ed-r-theme-customizer__room { display: none; }
.ed-r-theme-customizer__color-grid { grid-template-columns: repeat(auto-fit, minmax(13rem, 1fr)); }
`;

async function main() {
  const $ = (id) => document.getElementById(id);
  const status = $('status');
  const say = (text) => {
    if (status.textContent !== text) status.textContent = text;
  };
  const customizer = $('customizer');
  const sameOrigin = document.querySelector('meta[name="token-sync-remote-relay"]')?.content === 'same-origin';
  const settings = remoteSettings(location.search, location.protocol, sameOrigin ? location.origin : null);
  if (!settings.ok) return say(settings.error);

  const response = await fetch('../tokens.json');
  if (!response.ok) return say("The theme list didn't load. Reload the page to try again.");
  const themes = await response.json();
  await customElements.whenDefined('ed-r-theme-customizer');
  await customizer.updateComplete;
  if (customizer.shadowRoot && 'adoptedStyleSheets' in customizer.shadowRoot) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CUSTOMIZER_CSS);
    customizer.shadowRoot.adoptedStyleSheets = [...customizer.shadowRoot.adoptedStyleSheets, sheet];
  }

  let connection = 'connecting';
  let locked = false;
  let everConnected = false;
  let failed = false;
  const show = () => {
    // Quiet when all is well: the status line only speaks up when the
    // controls can't reach the screen (joining, reconnecting, paused).
    const fine = connection === 'open' && !locked;
    say(fine ? '' : statusMessage({ room: settings.room, connection, locked, everConnected, failed }));
    status.hidden = fine;
    customizer.inert = connection !== 'open' || locked;
  };
  show();

  const theme = () => Object.keys(themes).find((name) => document.documentElement.classList.contains(name)) ?? 'bfw';
  // How many people are here, from the relay's count of audience phones (#39).
  // Not a live region: a count that changes every couple of seconds would
  // talk over everything else a screen reader says.
  const live = $('live');
  const showLive = (count) => {
    live.text = liveMessage(count);
    live.hidden = false;
  };
  const transport = createRemoteTransport({
    url: settings.socket,
    // Only sends: in a room of a thousand phones, nobody needs everyone else's every change.
    quiet: true,
    onPresence: showLive,
    onStatus: ({ state }) => {
      if (state === 'open') everConnected = true;
      if (state === 'closed' && !everConnected) failed = true;
      if (state === 'connecting' && failed && !everConnected) return;
      connection = state;
      show();
    },
    onRelayError: (message) => console.warn(`token-sync: the room didn't take that: ${message}`),
  });
  const session = connect({
    room: settings.room,
    transport,
    role: 'controller',
    baseline: presetLayer(themes),
    onChange: ({ locked: now, message }) => {
      if (now !== locked) {
        locked = now;
        show();
      }
      if (message.op === 'reset' && everConnected) say('The presenter reset the page. Pick a theme or press Random to start again.');
    },
  });

  // The pinned Eddie recipe applies a named theme locally, then publishes
  // only edited overrides. Send the theme's name too, so the presenter's
  // tabs switch to it (the extension carries every theme's values).
  const baseline = () => {
    customizer.syncPublishDamper?.cancel();
    customizer.syncPublished = customizer.buildExportData().overrides;

    return customizer.syncPublished;
  };
  customizer.shadowRoot.addEventListener('change', (event) => {
    if (!event.target.matches?.('ed-select-field[label="Theme"]') || connection !== 'open' || locked) return;
    const selected = event.target.value;
    queueMicrotask(() => {
      const props = { [PRESET_KEY]: theme() };
      const overrides = baseline();
      if (!Object.hasOwn(themes, selected)) Object.assign(props, overrides);
      session.set(props, { scope: '*' });
    });
  }, true);

  customizer.remoteTransport = everyTheme(transport);
  customizer.room = settings.room;

  // The customizer previews its environment (direction, density, content) on
  // this page only. Publish it too, so the presenter's tabs follow (#37).
  let sentEnvironment = '';
  const publishEnvironment = () => {
    const props = environmentProps(customizer.environment);
    const key = JSON.stringify(props);
    if (key === sentEnvironment || connection !== 'open' || locked) return;
    sentEnvironment = key;
    session.set(props, { scope: '*' });
  };
  for (const method of ['applyEnvironment', 'resetEnvironment']) {
    const original = customizer[method]?.bind(customizer);
    if (!original) continue;
    customizer[method] = (...args) => {
      const out = original(...args);
      publishEnvironment();
      return out;
    };
  }

}

function start() {
  if (!document.getElementById('customizer')) return;
  main().catch((error) => {
    const status = document.getElementById('status');
    if (status) status.textContent = `Something went wrong: ${error.message}. Reload the page to try again.`;
  });
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
}
