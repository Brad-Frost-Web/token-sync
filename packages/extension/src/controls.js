// The controls window: Eddie's theme customizer as a source for the room.
//
// It joins the room on the relay directly, as a controller, and every change
// it makes goes to every tab previewing that room, on this machine or any
// other. Opened from the popup with the room and relay in its URL; it's an
// extension page, so no web page can open it or choose its relay.

import { checkValue, inferType, isRoom } from '../../protocol/src/index.js';
import { createRemoteTransport } from '../../client/src/transports.js';
import { createCoalescer } from '../../client/src/coalesce.js';
import { connect } from '../../client/src/connect.js';
import { PRESET_KEY, presetLayer } from './preset.js';
import { socketUrl } from './hub.js';

/**
 * The room and socket from the controls window's URL.
 * @param {string} search
 * @returns {{ ok: true, room: string, relay: string, socket: string } | { ok: false, error: string }}
 */
export function controlsSettings(search) {
  const params = new URLSearchParams(search);
  const room = params.get('room') ?? '';
  const relay = params.get('relay') ?? '';
  if (!isRoom(room)) return { ok: false, error: 'No room yet. Open this from the Token Sync popup after choosing a room.' };
  try {
    return { ok: true, room, relay, socket: socketUrl(relay, room) };
  } catch {
    return { ok: false, error: "The relay address isn't valid. Open this again from the Token Sync popup." };
  }
}

/**
 * Wrap a transport so what it publishes reaches every page in the room.
 *
 * The customizer scopes each edit to the theme it's editing (`bfw`), and a
 * page wearing another theme ignores it. Showing several products side by
 * side, each in its own theme, means sending to every theme (`*`) instead.
 * @param {{ publish(msg: object): void }} transport
 * @param {() => boolean} everyTheme
 */
export function scopeTo(transport, everyTheme) {
  return new Proxy(transport, {
    get(target, key) {
      if (key === 'publish') return (msg) => target.publish(everyTheme() && msg?.op !== 'snapshot' ? { ...msg, scope: '*' } : msg);
      const value = Reflect.get(target, key);

      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** The native color input needs six digits; Eddie's hex field also accepts three. */
export function pickerHex(value) {
  if (/^#[0-9a-f]{3}$/i.test(value)) return '#' + [...value.slice(1)].map((digit) => digit + digit).join('');
  return /^#[0-9a-f]{6}$/i.test(value) ? value : '';
}

/** One editor instance for the toolbar and the detached window. */
export async function createEditor(onConnection) {
  const $ = (id) => document.getElementById(id);
  const token = $('token');
  const value = $('value');
  const customizer = $('customizer');
  const response = await fetch('tokens.json');
  if (!response.ok) throw new Error('The token catalog could not be loaded.');
  const themes = await response.json();
  const names = [...new Set(Object.values(themes).flat())].sort();
  await Promise.all(['ed-select-field', 'ed-text-field', 'ed-color-picker', 'ed-r-theme-customizer'].map((tag) => customElements.whenDefined(tag)));
  let session;
  let target = '';
  let connection = 'closed';
  let dirty = false;
  let selection = '--ed-theme-color-background-default';
  const theme = () => Object.keys(themes).find((name) => document.documentElement.classList.contains(name)) ?? 'bfw';
  const scope = () => $('every-theme').checked ? '*' : theme();
  const ready = () => session && !session.locked && connection === 'open';
  const edits = createCoalescer((props) => {
    if (ready()) session.set(props, { scope: scope() });
  }, { deduplicate: false });
  function availability() {
    $('apply').disabled = !token.value || !ready();
    $('swatch').disabled = !ready();
    customizer.inert = !ready();
  }
  function readValue() {
    const name = token.value;
    const current = session?.props()[name] ?? getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    value.value = current;
    value.isError = false;
    dirty = false;
    const hex = pickerHex(current);
    if ($('swatch-row').hidden === Boolean(hex)) $('manual').open = !hex;
    $('swatch-row').hidden = !hex;
    if (hex) {
      const styles = getComputedStyle(document.documentElement);
      const palette = ['default', 'brand', 'accent-2', 'accent-3', 'accent-4', 'accent-5'].map((role) => {
        const color = pickerHex(styles.getPropertyValue(`--ed-theme-color-background-${role}`).trim());
        return { value: color, color, label: role.replace('-', ' ') };
      });
      $('swatch').palette = palette.filter((item) => item.color);
      $('swatch').value = hex;
    }
    availability();
  }
  function filter() {
    const query = String($('filter').value ?? '').trim().toLowerCase();
    const matches = names.filter((name) => name.includes(query));
    token.items = matches;
    token.value = matches.includes(selection) ? selection : (matches[0] ?? '');
    readValue();
    $('token-status').textContent = matches.length ? '' : 'No matching tokens.';
  }
  $('filter').addEventListener('input', filter);
  token.addEventListener('change', () => {
    selection = token.value;
    readValue();
    $('token-status').textContent = '';
  });
  value.addEventListener('input', () => { dirty = true; });
  $('every-theme').addEventListener('change', () => edits.forget());
  const colorChanged = (event) => {
    const color = pickerHex(event.detail?.value);
    if (ready() && token.value && color) {
      value.value = color;
      edits.push({ [token.value]: color });
    }
  };
  $('swatch').addEventListener('input', colorChanged);
  $('swatch').addEventListener('change', colorChanged);
  $('token-form').addEventListener('submit', (event) => {
    event.preventDefault();
    if (!token.value || !ready()) return;
    const next = value.value.trim();
    const original = getComputedStyle(document.documentElement).getPropertyValue(token.value);
    const check = checkValue(next, inferType(original));
    value.isError = !check.ok;
    if (!check.ok) {
      $('token-status').textContent = check.reason;
      return;
    }
    dirty = false;
    edits.forget();
    session.set({ [token.value]: next }, { scope: scope() });
    $('token-status').textContent = 'Applied.';
  });
  new MutationObserver(() => { edits.forget(); if (!dirty) readValue(); }).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  // The recipe's outbound delta must start at the new preset, including
  // when this editor is only catching up to a selection made elsewhere.
  function syncCustomizerBaseline() {
    customizer.syncPublishDamper.cancel();
    customizer.syncPublished = customizer.buildExportData().overrides;
    return customizer.syncPublished;
  }
  function showPublishedTheme(selected) {
    customizer.selectTheme(selected);
    syncCustomizerBaseline();
    // ed-select-field retains its explicit value as items refresh.
    const field = customizer.shadowRoot.querySelector('ed-select-field[label="Theme"]');
    if (field) field.value = selected;
  }
  // The pinned Eddie recipe applies a named preset locally, then publishes
  // only edited overrides. Its select field emits a non-bubbling change.
  customizer.shadowRoot.addEventListener('change', (event) => {
    if (!event.target.matches?.('ed-select-field[label="Theme"]') || !ready()) return;
    const selected = event.target.value;
    const editor = session;
    queueMicrotask(() => {
      if (editor !== session || !ready()) return;
      edits.forget();
      const base = theme();
      const props = { [PRESET_KEY]: base };
      // Saved/sandbox selections can carry edits on top of a stock preset.
      const overrides = syncCustomizerBaseline();
      if (!Object.hasOwn(themes, selected)) Object.assign(props, overrides);
      session.set(props, { scope: scope() });
    });
  }, true);
  $('manual').open = true;
  filter();

  return (room, relay) => {
    const socket = room && relay ? socketUrl(relay, room) : '';
    if (socket === target) return;
    target = socket;
    edits.forget();
    session?.close();
    session = null;
    customizer.room = '';
    customizer.remoteTransport = null;
    // A stored sandbox belongs to this browser. Start from the room before
    // letting the customizer publish edits for a newly opened connection.
    showPublishedTheme('bfw');
    connection = 'closed';
    onConnection(connection);
    readValue();
    if (!socket) return;
    const transport = createRemoteTransport({
      url: socket,
      onStatus: ({ state }) => {
        if (target !== socket) return;
        connection = state;
        onConnection(state);
        availability();
      },
      onRelayError: (message) => { if (target === socket) $('token-status').textContent = message; },
    });
    session = connect({
      room, transport, role: 'controller', baseline: presetLayer(themes),
      onChange: ({ changed, message, props }) => {
        // Reopen a popup on the room's selected base, without emitting a new
        // selection. The outbound bridge only listens for an actual UI change.
        if (message.op === 'reset' || changed.includes(PRESET_KEY)) {
          const selected = props[PRESET_KEY] ?? 'bfw';
          if (Object.hasOwn(themes, selected) && (theme() !== selected || message.op === 'reset')) {
            showPublishedTheme(selected);
          }
          if (!dirty) readValue();
        }
        if (message.op === 'reset' || message.op === 'lock') edits.forget();
        if (!dirty && (message.op === 'reset' || changed.includes(token.value))) readValue();
        availability();
      },
    });
    customizer.remoteTransport = scopeTo(transport, () => $('every-theme').checked);
    customizer.room = room;
  };
}
