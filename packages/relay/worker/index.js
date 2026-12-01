// The hosted relay: a Cloudflare Worker routing to one Durable Object per room.
//
// Same HTTP and socket protocol as node/server.js, and the same rules, because
// both wrap src/room.js. What the Durable Object adds is a home for each room
// that survives eviction: the presenter key and the room's state are kept in
// its storage, and sockets use the hibernation API so an idle room costs
// nothing while people keep their connections open.
//
//   POST /rooms               → 201 { room, presenterKey }   (body { room? } to pick the code)
//   GET  /rooms/<room>        → 200 { room } if it exists, else 404
//   GET  /rooms/<room>/socket   WebSocket
//
// A room is deleted a day after its last connection closes.
//
// Audience scale (#37): `POST /rooms { room, allow }` fixes the properties
// non-presenters may set. Rooms batch: sets land in the room at once and go
// out merged every FLUSH_MS, to listeners only (a phone that says hello with
// `quiet: true` gets the room at hello, then resets and locks). One address
// may hold at most MAX_SOCKETS_PER_IP sockets in a room. The Worker also
// serves the phone remote and the presenter page as static assets (see
// wrangler.toml), so the audience link is this relay's own origin.
//
// Deploying is Brad's call (see README).

import { isRoom } from '../../protocol/src/index.js';
import { checkAllow, createRelayRoom, generatePresenterKey, generateRoomCode } from '../src/room.js';
import { AUDIENCE_ALLOW, REMOTE_PROPS } from '../../remote/src/remote.js';

const IDLE_MS = 24 * 60 * 60 * 1000;
/** How often a room hands out held sets: faster than a page shows them (3 a second). */
const FLUSH_MS = 100;
/** The room's snapshot is written to storage at most this often. */
const PERSIST_MS = 1000;
/** Sockets one address may hold in one room. Generous: a team can watch from one office. */
const MAX_SOCKETS_PER_IP = 30;
/** How often, at most, a room tells everyone how many audience phones are in it (#39). */
const PRESENCE_MS = 2000;
/** Properties non-presenters may set in a room each second, across everyone. */
const MAX_ROOM_PROPS_PER_SECOND = 5000;
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET, POST, PUT, OPTIONS' };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...CORS } });

export default {
  /** @param {Request} request @param {{ ROOMS: DurableObjectNamespace }} env */
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    // The bare origin goes to the theme page, keeping the room: a short link to read off a slide.
    if (request.method === 'GET' && url.pathname === '/') return Response.redirect(new URL(`/remote/theme${url.search}`, url).href, 302);

    if (request.method === 'POST' && url.pathname === '/rooms') {
      let requested;
      let allowList;
      try {
        const text = await request.text();
        if (text.length > 4096) return json(413, { error: 'body too large' });
        ({ room: requested, allow: allowList } = text ? JSON.parse(text) ?? {} : {});
      } catch {
        return json(400, { error: 'body must be JSON' });
      }
      if (requested !== undefined && !isRoom(requested)) return json(400, { error: 'room must be 1–64 letters, digits or hyphens' });
      const allow = checkAllow(allowList);
      if (!allow.ok) return json(400, { error: allow.error });
      // A generated code that happens to exist already is simply retried.
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const room = requested ?? generateRoomCode();
        const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
        const res = await stub.fetch('https://room/init', { method: 'POST', body: JSON.stringify({ room, presenterKey: generatePresenterKey(), allow: allow.allow }) });
        if (res.status === 201) return json(201, await res.json());
        if (requested !== undefined) return json(409, { error: 'that room already exists' });
      }

      return json(503, { error: 'could not find a free room code; try again' });
    }

    const match = /^\/rooms\/([^/]+)(\/socket)?$/.exec(url.pathname);
    if (match && isRoom(match[1]) && request.method === 'PUT' && !match[2]) {
      // A presenter re-opening a room sends its current allowlist (#37).
      let body;
      try {
        const text = await request.text();
        if (text.length > 4096) return json(413, { error: 'body too large' });
        body = JSON.parse(text);
      } catch {
        return json(400, { error: 'body must be JSON' });
      }
      const allow = checkAllow(body?.allow);
      if (!allow.ok) return json(400, { error: allow.error });
      const stub = env.ROOMS.get(env.ROOMS.idFromName(match[1]));
      const res = await stub.fetch('https://room/allow', { method: 'POST', body: JSON.stringify({ presenterKey: body?.presenterKey, allow: allow.allow }) });

      return res.ok ? json(200, { room: match[1], allow: allow.allow }) : json(res.status, { error: await res.text() });
    }
    if (match && isRoom(match[1])) {
      const stub = env.ROOMS.get(env.ROOMS.idFromName(match[1]));
      if (match[2]) return stub.fetch(new Request('https://room/socket', request));
      const res = await stub.fetch('https://room/exists');

      return res.status === 200 ? json(200, { room: match[1] }) : json(404, { error: 'no such room' });
    }

    return json(404, { error: 'not found' });
  },
};

/**
 * A room opened from the first presenter console (#37) allows only the three
 * slider tokens, or the customizer list without the environment axes; the
 * customizer page needs more. Those exact lists are read as today's audience
 * list, so a room made before the upgrade works without its key.
 */
function upgradeAllow(allow) {
  if (!Array.isArray(allow)) return allow ?? null;
  const same = (a, b) => a.length === b.length && a.every((name) => b.includes(name));
  const older = [[...REMOTE_PROPS], AUDIENCE_ALLOW.filter((name) => name !== '--token-sync-eddie-env-*')];

  return older.some((list) => same(allow, list)) ? [...AUDIENCE_ALLOW] : allow;
}

/** A socket that's already closing can throw on send; one bad peer must not stop the broadcast. */
function send(ws, text) {
  try {
    ws.send(text);
  } catch {
    // Its close handler will tidy up.
  }
}

export class TokenSyncRoom {
  /** @param {DurableObjectState} ctx @param {{ MAX_SOCKETS_PER_IP?: string }} [env] */
  constructor(ctx, env = {}) {
    this.ctx = ctx;
    this.maxSocketsPerIp = Number(env.MAX_SOCKETS_PER_IP) || MAX_SOCKETS_PER_IP;
    /** @type {ReturnType<typeof createRelayRoom> | null} */
    this.core = null;
    /**
     * Each socket's rate-limit state, kept in memory: writing it to the
     * socket's attachment on every message costs more than the message. The
     * attachment holds only what hello settled (ready, presenter, quiet), so
     * after hibernation a socket comes back with a fresh bucket.
     * @type {Map<WebSocket, object>}
     */
    this.clients = new Map();
    this.flushTimer = null;
    this.presenceTimer = null;
    this.persistedAt = 0;
    this.dirty = false;
  }

  /** Rebuild the room core from storage — after creation, or after waking from hibernation. */
  async load() {
    if (this.core) return this.core;
    const [room, presenterKey, restore, allow] = await Promise.all([
      this.ctx.storage.get('room'),
      this.ctx.storage.get('presenterKey'),
      this.ctx.storage.get('snapshot'),
      this.ctx.storage.get('allow'),
    ]);
    if (!room || !presenterKey) return null;
    this.core = createRelayRoom({ room, presenterKey, restore: restore ?? [], allow: upgradeAllow(allow), batch: true, maxRoomPropsPerSecond: MAX_ROOM_PROPS_PER_SECOND });

    return this.core;
  }

  /** This socket's state: from memory, or rebuilt from its attachment after a wake. */
  client(ws) {
    let client = this.clients.get(ws);
    if (!client) {
      client = { ...this.core.connect(), ...(ws.deserializeAttachment() ?? {}) };
      this.clients.set(ws, client);
    }

    return client;
  }

  /** @param {Request} request */
  async fetch(request) {
    const { pathname } = new URL(request.url);

    if (pathname === '/init') {
      if (await this.ctx.storage.get('presenterKey')) return new Response('exists', { status: 409 });
      const { room, presenterKey, allow } = await request.json();
      await this.ctx.storage.put({ room, presenterKey, allow: allow ?? null });
      await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);

      return new Response(JSON.stringify({ room, presenterKey }), { status: 201 });
    }

    const core = await this.load();
    if (!core) return new Response('no such room', { status: 404 });
    if (pathname === '/exists') return new Response('ok');

    if (pathname === '/allow') {
      const { presenterKey, allow } = await request.json();
      if (!core.isPresenterKey(presenterKey)) return new Response('only the presenter may change the allowlist', { status: 403 });
      await this.ctx.storage.put('allow', allow ?? null);
      core.setAllow(allow ?? null);

      return new Response('ok');
    }

    if (pathname === '/socket') {
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('expected a WebSocket', { status: 426 });
      // Tagged by address, so one machine can't open thousands of sockets.
      const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
      if (this.ctx.getWebSockets(ip).length >= this.maxSocketsPerIp) return new Response('too many connections from this address', { status: 429 });
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, [ip]);
      server.serializeAttachment({ ready: false, presenter: false, quiet: false });
      await this.ctx.storage.deleteAlarm();

      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response('not found', { status: 404 });
  }

  /** Send frames from the room core to whoever they're for. */
  deliver(outbound, sender) {
    for (const { to, frame } of outbound) {
      const text = JSON.stringify(frame);
      if (to === 'sender') {
        send(sender, text);
        continue;
      }
      this.dirty = true;
      for (const other of this.ctx.getWebSockets()) {
        const c = this.client(other);
        if (c.ready && (to === 'all' || !c.quiet)) send(other, text);
      }
    }
  }

  /** Hand out held sets, and write the room to storage at most once a PERSIST_MS. */
  async tick() {
    this.flushTimer = null;
    if (!this.core) return;
    this.deliver(this.core.flush());
    if (this.dirty && Date.now() - this.persistedAt >= PERSIST_MS) {
      this.dirty = false;
      this.persistedAt = Date.now();
      await this.ctx.storage.put('snapshot', this.core.snapshot());
    }
    // Keep ticking while there's anything left to hand out or write.
    if (this.core.pending || this.dirty) this.schedule();
  }

  schedule() {
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.tick(), FLUSH_MS);
  }

  /**
   * Tell every ready socket how many audience phones (quiet sockets) are in
   * the room. Batched: joins and leaves within PRESENCE_MS share one count.
   */
  schedulePresence() {
    if (this.presenceTimer) return;
    this.presenceTimer = setTimeout(() => {
      this.presenceTimer = null;
      if (!this.core) return;
      const sockets = this.ctx.getWebSockets();
      let count = 0;
      for (const ws of sockets) {
        const c = this.client(ws);
        if (c.ready && c.quiet) count += 1;
      }
      const text = JSON.stringify({ kind: 'presence', count });
      for (const ws of sockets) if (this.client(ws).ready) send(ws, text);
    }, PRESENCE_MS);
  }

  /** @param {WebSocket} ws @param {string | ArrayBuffer} message */
  async webSocketMessage(ws, message) {
    const core = await this.load();
    if (!core) return ws.close(4404, 'no such room');
    const client = this.client(ws);
    const wasReady = client.ready;
    const outbound = core.receive(client, typeof message === 'string' ? message : '');
    if (!wasReady && client.ready) {
      ws.serializeAttachment({ ready: true, presenter: client.presenter, quiet: client.quiet });
      this.schedulePresence();
    }
    this.deliver(outbound, ws);
    if (core.pending || this.dirty) this.schedule();
  }

  /** @param {WebSocket} ws @param {number} code @param {string} reason */
  async webSocketClose(ws, code, reason) {
    this.clients.delete(ws);
    if (this.core) this.schedulePresence();
    // 1005 ("no status") and 1006 ("abnormal") describe what happened; they
    // may not be sent back. Answer those with a normal close.
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      // Already closed: nothing to answer.
    }
    // The alarm checks for open sockets before deleting anything.
    await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
  }

  /** A socket that ended in an error gets the same clean-up as one that closed. */
  async webSocketError(ws) {
    await this.webSocketClose(ws, 1011, 'error');
  }

  async alarm() {
    if (this.ctx.getWebSockets().length === 0) {
      await this.ctx.storage.deleteAll();
      this.core = null;
    }
  }
}
