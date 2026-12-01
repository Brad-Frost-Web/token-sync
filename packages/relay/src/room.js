// The relay's room: the one place the rules are enforced for real.
//
// Both relays — the Cloudflare Durable Object and the Node reference server —
// wrap this same core, so self-hosting changes nothing about the guarantees.
// It sends nothing itself: every call returns the frames to send and who gets
// them, and the host does the I/O. That keeps it testable without a socket.
//
// What the relay owns that a browser tab can't:
//
// - `ts`. Every message is stamped here; whatever a client sent is discarded.
// - Presenter powers. Only a connection that said hello with the room's
//   presenter key may reset, lock or unlock, or claim `from: 'presenter'`.
// - The lock. While locked, every non-presenter write is refused, whatever
//   role it claims to be.
// - Pace. Each connection may send at most `maxMessagesPerSecond`.
//
// Frames on the socket (JSON):
//   client → relay  { kind: 'hello', key? }  then  { kind: 'msg', msg }
//   relay → client  { kind: 'welcome', presenter }  { kind: 'msg', msg }  { kind: 'error', error }
//
// Catching up: after welcome, and whenever a client sends an empty snapshot
// (Eddie's request), the relay replies to that client alone with the room's
// writes, replayed as sets at the times they were made, then the lock state.
// A snapshot with props is refused: the relay holds the state, so nobody
// needs to answer for it.

import { createClock } from '../../client/src/transports.js';
import { MAX_PROPS, createRoomState, isSnapshotRequest, validateMessage } from '../../protocol/src/index.js';

/** Longest frame accepted, in UTF-16 code units (what `string.length` counts). */
export const MAX_FRAME_LENGTH = 16 * 1024;
/** Most distinct custom properties one room may hold, so a room's state (and its stored snapshot) stays bounded. */
export const MAX_ROOM_KEYS = 4000;
/** How often one connection may ask for the room's state with an empty snapshot. */
export const REQUEST_COOLDOWN_MS = 2000;

/** Most properties a room's allowlist may name. */
export const MAX_ALLOW = 64;

/**
 * Check a room's allowlist: the properties a non-presenter may set.
 * `undefined` or `null` means no list (anything the protocol accepts).
 * @returns {{ ok: true, allow: string[] | null } | { ok: false, error: string }}
 */
export function checkAllow(allow) {
  if (allow === undefined || allow === null) return { ok: true, allow: null };
  if (!Array.isArray(allow) || allow.length === 0 || allow.length > MAX_ALLOW) return { ok: false, error: `allow must be a list of 1–${MAX_ALLOW} property names` };
  if (!allow.every((name) => typeof name === 'string' && /^(--|contract:)[A-Za-z0-9_.-]{0,120}\*?$/.test(name) && name !== '--')) return { ok: false, error: 'allow may only name custom properties (--x) or contract: keys; a trailing * allows every name it starts' };

  return { ok: true, allow: [...new Set(allow)] };
}

/** Whether an allowlist (exact names, or prefixes ending in `*`) admits a name. */
export function allows(list, name) {
  return list.some((entry) => (entry.endsWith('*') ? name.startsWith(entry.slice(0, -1)) : entry === name));
}

/**
 * @typedef {{ presenter: boolean, ready: boolean, quiet?: boolean, tokens: number, refilled: number, warned?: boolean, askedAt?: number }} Client
 * @typedef {{ to: 'sender' | 'all' | 'listeners', frame: object }} Outbound
 *   `listeners`: every ready connection that didn't say hello as `quiet`.
 *   Sets go to listeners; resets and locks go to all.
 */

/**
 * @param {{
 *   room: string,
 *   presenterKey: string,
 *   now?: () => number,
 *   maxMessagesPerSecond?: number,
 *   restore?: object[],
 *   allow?: string[] | null,
 *   batch?: boolean,
 *   maxRoomPropsPerSecond?: number,
 * }} options `restore`: snapshot messages saved earlier (see `snapshot()`),
 *   for a host that was evicted and woke up again.
 *
 *   Audience scale (#37):
 *   - `allow`: the only properties a non-presenter may set. Others are
 *     refused one by one, like an unsafe value. The presenter may set any.
 *   - `batch`: hold accepted sets and hand them out merged when the host
 *     calls `flush()` (on a timer it owns), instead of one frame per write
 *     to every listener. With a thousand phones in a room, per-write
 *     fan-out is what falls over.
 *   - `maxRoomPropsPerSecond`: a budget for the whole room's non-presenter
 *     sets, counted in properties (a whole random theme costs hundreds, one
 *     slider one), on top of each connection's rate. Over it, sets are
 *     dropped without a reply (a reply to each would cost what the budget saves).
 */
export function createRelayRoom({ room, presenterKey, now = () => Date.now(), maxMessagesPerSecond = 20, restore = [], allow = null, batch = false, maxRoomPropsPerSecond = Infinity }) {
  const clock = createClock(now);
  const state = createRoomState();
  let allowed = allow ? [...allow] : null;
  /** Accepted sets not yet handed out, merged by scope and role: key → message. */
  let pending = new Map();
  const roomBucket = { tokens: maxRoomPropsPerSecond, refilled: now() };
  for (const msg of restore) {
    clock.observe(msg.ts);
    state.apply(msg);
  }

  /** A fresh connection. Hosts keep one of these per socket. */
  function connect() {
    return /** @type {Client} */ ({ presenter: false, ready: false, tokens: maxMessagesPerSecond, refilled: now() });
  }

  /** The room so far, for one client: real writes as sets, so they win over stale values by their times. */
  const catchUp = ({ withReset = true } = {}) => state.snapshotMessages(room, { asSets: true, withReset }).map((msg) => ({ to: 'sender', frame: { kind: 'msg', msg } }));

  const error = (message) => [{ to: 'sender', frame: { kind: 'error', error: message } }];

  /** Token bucket: refill at `rate` a second, spend `cost` (at most a full bucket). */
  function spend(bucket, rate, cost = 1) {
    const t = now();
    bucket.tokens = Math.min(rate, bucket.tokens + ((t - bucket.refilled) / 1000) * rate);
    bucket.refilled = t;
    const price = Math.min(cost, rate);
    if (bucket.tokens < price) return false;
    bucket.tokens -= price;

    return true;
  }

  /** Hand out held sets: one merged message per scope and role, split to fit the protocol. */
  function flush() {
    if (pending.size === 0) return [];
    const held = pending;
    pending = new Map();
    const out = [];
    for (const msg of held.values()) {
      const entries = Object.entries(msg.props);
      for (let i = 0; i < entries.length; i += MAX_PROPS) {
        out.push({ to: 'listeners', frame: { kind: 'msg', msg: { ...msg, props: Object.fromEntries(entries.slice(i, i + MAX_PROPS)) } } });
      }
    }

    return out;
  }

  function hold(msg) {
    const key = `${msg.scope ?? '*'}\u0000${msg.from}`;
    const prior = pending.get(key);
    if (!prior) return void pending.set(key, { ...msg, props: { ...msg.props } });
    Object.assign(prior.props, msg.props);
    prior.ts = msg.ts;
    if (msg.fonts) prior.fonts = [...new Set([...(prior.fonts ?? []), ...msg.fonts])].slice(-8);
  }

  /**
   * Handle one frame from a connection.
   * @param {Client} client
   * @param {string} raw
   * @returns {Outbound[]}
   */
  function receive(client, raw) {
    // Every frame spends from the bucket, junk included, so even error
    // replies go out at a bounded rate.
    if (!spend(client, maxMessagesPerSecond)) return client.warned ? [] : ((client.warned = true), error(`slow down: at most ${maxMessagesPerSecond} messages a second`));
    client.warned = false;
    if (typeof raw !== 'string') return error('frames must be text');
    if (raw.length > MAX_FRAME_LENGTH) return error(`frames may be at most ${MAX_FRAME_LENGTH} characters`);
    let frame;
    try {
      frame = JSON.parse(raw);
    } catch {
      return error('frames must be JSON');
    }

    if (frame?.kind === 'hello') {
      if (client.ready) return error('already said hello');
      client.ready = true;
      client.presenter = typeof frame.key === 'string' && frame.key.length > 0 && frame.key === presenterKey;
      // A quiet connection (a phone remote) only sends: it gets the room at
      // hello, and resets and locks, but not everyone else's every change.
      client.quiet = frame.quiet === true;

      const welcome = { to: 'sender', frame: { kind: 'welcome', presenter: client.presenter } };
      // A quiet phone only needs to know whether it may send: the lock, not
      // the whole room, which a thousand phones joining would multiply.
      if (client.quiet) return [welcome, ...catchUp({ withReset: false }).filter((o) => o.frame.msg.op !== 'set')];

      return [welcome, ...catchUp()];
    }
    if (!client.ready) return error('say hello first');
    if (frame?.kind !== 'msg') return error('unknown frame kind');

    const { ts: _clientTs, ...sent } = frame.msg ?? {};
    // The room's budget is checked before any parsing work beyond the frame,
    // so a crowd over it costs the relay as little as possible.
    if (sent.op === 'set' && !client.presenter) {
      const cost = sent.props && typeof sent.props === 'object' ? Math.max(1, Object.keys(sent.props).length) : 1;
      if (!spend(roomBucket, maxRoomPropsPerSecond, cost)) return [];
    }
    const check = validateMessage(sent, { requireTs: false });
    if (!check.ok) return error(check.errors.join('; '));
    // Bad props are dropped one by one; the sender hears which.
    const unstamped = check.message;
    const refused = [...check.refused];
    if (allowed && unstamped.op === 'set' && !client.presenter) {
      for (const name of Object.keys(unstamped.props)) {
        if (allows(allowed, name)) continue;
        delete unstamped.props[name];
        refused.push({ name, reason: 'not open to the audience in this room' });
      }
      if (Object.keys(unstamped.props).length === 0) return error(`refused ${refused.map((r) => `${r.name}: ${r.reason}`).join('; ')}`);
    }
    const refusedNote = refused.length ? error(`refused ${refused.map((r) => `${r.name}: ${r.reason}`).join('; ')}`) : [];
    if (unstamped.room !== room) return error('wrong room');
    if (isSnapshotRequest(unstamped)) {
      // A request costs the whole room in egress, so one per client per
      // REQUEST_COOLDOWN_MS; the rate limit alone would allow twenty a second.
      const t = now();
      if (t - (client.askedAt ?? -Infinity) < REQUEST_COOLDOWN_MS) return [];
      client.askedAt = t;
      // No reset: an Eddie display clears everything it wrote on any reset,
      // so one in every answer would flash its page back to the base theme.
      return catchUp({ withReset: false });
    }
    if (unstamped.op === 'snapshot') return error('snapshots come from the relay');
    if (unstamped.from === 'presenter' && !client.presenter) return error('only the presenter may speak as presenter');
    if (state.locked && unstamped.op === 'set' && !client.presenter) return error('the room is locked');

    if (unstamped.op === 'set') {
      // Cleared keys still count against the cap, so a cleared key coming back adds nothing.
      const added = Object.keys(unstamped.props).filter((key) => !state.has(key, unstamped.scope)).length;
      if (state.size() + added > MAX_ROOM_KEYS) return error(`a room may hold at most ${MAX_ROOM_KEYS} properties, counting each theme's edits to one separately`);
    }

    const msg = { ...unstamped, ts: clock.stamp() };
    // The room state also refuses a controller's set while locked; the check
    // above covers sources and anyone else claiming a role they can't prove.
    const outcome = state.apply(msg);
    if (!outcome.applied) return error(outcome.reason ?? 'not applied');

    if (msg.op === 'set') {
      if (batch) {
        hold(msg);

        return refusedNote;
      }

      return [...refusedNote, { to: 'listeners', frame: { kind: 'msg', msg } }];
    }

    // A reset or lock goes to everyone, after anything held, so it lands in order.
    return [...refusedNote, ...flush(), { to: 'all', frame: { kind: 'msg', msg } }];
  }

  return {
    room,
    connect,
    receive,
    flush,
    /** Change the allowlist (a presenter re-opening the room with a newer list). Pass a checked list. */
    setAllow(list) {
      allowed = list ? [...list] : null;
    },
    /** Whether a key is this room's presenter key. */
    isPresenterKey: (key) => typeof key === 'string' && key.length > 0 && key === presenterKey,
    /** Whether sets are waiting for `flush()`. */
    get pending() {
      return pending.size > 0;
    },
    /** Messages a host can store, and pass back as `restore` after a restart. */
    snapshot: () => state.snapshotMessages(room, { asSets: true }),
    get locked() {
      return state.locked;
    },
  };
}

/** A short, unambiguous room code: no 0/O, 1/l/I. */
export function generateRoomCode(random = () => crypto.getRandomValues(new Uint8Array(6))) {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';

  return [...random()].map((byte) => alphabet[byte % alphabet.length]).join('');
}

/** A presenter key: 128 random bits, URL-safe. */
export function generatePresenterKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));

  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
