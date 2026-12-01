// The phone remote's logic, kept out of the page so it can be tested.

import { isRoom } from '../../protocol/src/index.js';

/**
 * The properties the remote sets. A room made for an audience allows only
 * these (#37), so a crafted message can't reach any other token.
 */
export const REMOTE_PROPS = Object.freeze([
  '--ed-theme-button-primary-color-background-default',
  '--ed-theme-color-background-default',
  '--ed-theme-border-radius-md',
]);

/**
 * What an audience room lets non-presenters set (#37): any Eddie theme token,
 * any contract knob, the named theme the extension switches to, and the
 * customizer's environment (direction, density, pseudo-localized content). Nothing
 * outside Eddie's tokens, and every value still passes the protocol's checks.
 */
export const AUDIENCE_ALLOW = Object.freeze(['--ed-*', 'contract:*', '--token-sync-eddie-theme', '--token-sync-eddie-env-*']);

/** Pick one of each control at random: the remote's "Surprise me". */
export function surprise({ buttons, backgrounds, maxRadius = 24, random = Math.random }) {
  const pick = (list) => list[Math.floor(random() * list.length)];

  return {
    [REMOTE_PROPS[0]]: pick(buttons),
    [REMOTE_PROPS[1]]: pick(backgrounds),
    [REMOTE_PROPS[2]]: `${Math.round(random() * maxRadius)}px`,
  };
}

/**
 * Read the room and relay from the remote's URL:
 * remote/?room=<code>&relay=<https url>
 *
 * `defaultRelay`: where the remote is served by the relay itself (the hosted
 * Worker, #37), the link can leave out `relay` and the page's own origin is used.
 *
 * A link chooses the relay here, unlike the drop-in, because the remote only
 * ever sends: whoever opens a link joins the room that link names, on purpose.
 * @param {string} search
 * @param {string} [pageProtocol] the remote page's own protocol: an https page can't reach an http relay
 * @param {string | null} [defaultRelay]
 * @returns {{ ok: true, room: string, socket: string } | { ok: false, error: string }}
 */
export function remoteSettings(search, pageProtocol = 'http:', defaultRelay = null) {
  const params = new URLSearchParams(search);
  const room = params.get('room');
  const relay = params.get('relay') ?? defaultRelay;
  if (!room || !isRoom(room)) return { ok: false, error: 'This link is missing its room code. Ask the presenter for the remote link again.' };
  if (!relay) return { ok: false, error: 'This link is missing its relay. Ask the presenter for the remote link again.' };
  let url;
  try {
    url = new URL(relay);
  } catch {
    return { ok: false, error: "This link's relay address isn't valid. Ask the presenter for the remote link again." };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, error: "This link's relay address isn't valid. Ask the presenter for the remote link again." };
  if (pageProtocol === 'https:' && url.protocol === 'http:') {
    return { ok: false, error: "This link points at a relay that isn't secure (http), which a secure page can't reach. Ask the presenter for an https relay link." };
  }
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/rooms/${encodeURIComponent(room)}/socket`;
  url.search = '';
  url.hash = '';

  return { ok: true, room, socket: url.href };
}

/**
 * The one line the remote announces (politely) about where things stand.
 * Says why the controls stopped working, never just that they did.
 * @param {{ room: string, connection: 'connecting' | 'open' | 'closed', locked: boolean, everConnected?: boolean, failed?: boolean }} state
 *   `everConnected: false, failed: true` once an attempt has failed before
 *   the first successful join: a relay that's down at load reads as "can't
 *   reach", not as a lost connection.
 */
export function statusMessage({ room, connection, locked, everConnected = true, failed = false }) {
  if (!everConnected && failed && connection !== 'open') return `Can't reach room “${room}” yet. Still trying. If this keeps up, check the link with the presenter.`;
  if (connection === 'connecting') return `Joining room “${room}”…`;
  if (connection === 'closed') return 'Lost the connection. Trying again…';
  if (locked) return `The presenter has paused room “${room}”. Your controls will come back when they unpause it.`;

  return `You're in room “${room}”. Your changes show on the big screen.`;
}

/**
 * The link a presenter hands out for a room.
 * @param {{ base: string, room: string, relay: string }} options `base` is where the remote page lives
 */
export function remoteLink({ base, room, relay }) {
  const url = new URL(base);
  url.searchParams.set('room', room);
  url.searchParams.set('relay', relay);

  return url.href;
}

/** What a reset means to someone holding the remote. */
export const RESET_MESSAGE = 'The presenter reset the page on the big screen. The controls are back to the start.';

/** The relay base a room's HTTP endpoints hang off, keeping any path the relay lives under. */
export function relayEndpoint(relay, path) {
  const base = new URL(relay);
  base.pathname = `${base.pathname.replace(/\/+$/, '')}/${path}`;

  return base;
}
