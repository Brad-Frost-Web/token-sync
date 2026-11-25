// Shared toolbar and detached panel. Settings owns membership; the editor follows the active room.
import { controlsSettings, createEditor } from './controls.js';
import { permissionFor, siteOf } from './allowlist.js';
import { isRoom } from '../../protocol/src/index.js';

const $ = (id) => document.getElementById(id);
const LAST_KEY = 'token-sync:last';
const detached = location.pathname.endsWith('/controls.html');
const fixed = detached ? controlsSettings(location.search) : null;

async function ask(request) {
  const reply = await chrome.runtime.sendMessage(request);
  if (reply?.error) throw new Error(reply.error);
  return reply;
}

async function start() {
  if (detached && !fixed.ok) throw new Error(fixed.error);
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const site = detached ? null : siteOf(tab?.url ?? '');
  document.documentElement.toggleAttribute('data-window', detached);
  let session = null;
  let hubOpen = false;
  let editorOpen = false;
  let notice = '';
  let listKey;
  let permissionKey;
  let pendingRefresh = 0;
  const typedRoom = () => String($('room').value ?? '').trim();
  const typedRelay = () => String($('relay').value ?? '').trim();
  function indicator() {
    const connected = editorOpen && (detached || hubOpen);
    const label = connected ? 'Room connected' : 'Room disconnected';
    const dot = $('connection');
    dot.toggleAttribute('data-open', connected);
    dot.setAttribute('aria-label', label);
    dot.title = label;
  }
  const joinEditor = await createEditor((state) => { editorOpen = state === 'open'; indicator(); });
  const saved = (await chrome.storage.local.get(LAST_KEY))[LAST_KEY];
  const initial = await ask({ type: 'status' });
  $('room').value = (fixed?.ok && fixed.room) || initial.session?.room || saved?.room || '';
  $('relay').value = (fixed?.ok && fixed.relay) || initial.session?.relay || saved?.relay || $('relay').value;

  function view(settings) {
    $('settings').hidden = !settings;
    $('editor').hidden = settings;
    $('settings-button').text = settings ? 'Back to editor' : 'Settings';
    $('settings-button').setAttribute('aria-expanded', String(settings));
    window.scrollTo(0, 0);
  }
  function say(message) {
    notice = message;
    $('status').textContent = message;
  }
  async function render() {
    const revision = ++pendingRefresh;
    try {
      const { session: current, status, sites, lists } = await ask({ type: 'status' });
      const enrolled = current?.tabIds.includes(tab?.id);
      const allowed = enrolled && site && lists[current.room]?.includes(site) && await chrome.permissions.contains({ origins: [permissionFor(site)] });
      if (revision !== pendingRefresh) return;
      session = current;
      const room = fixed?.ok ? fixed.room : session?.room;
      const relay = fixed?.ok ? fixed.relay : session?.relay;
      hubOpen = status.state === 'open';
      joinEditor(room, relay);
      indicator();
      const switching = session && (typedRoom() !== session.room || typedRelay() !== session.relay);
      $('sync').hidden = Boolean(allowed && !switching);
      $('sync').disabled = !site || !isRoom(typedRoom()) || !typedRelay() || (allowed && !switching);
      $('sync').text = switching ? 'Switch room' : session ? 'Add this tab' : 'Connect this tab';
      $('stop').hidden = !enrolled;
      $('stop-all').hidden = !session || detached;
      $('controls').hidden = detached;
      $('controls').disabled = !session && !isRoom(typedRoom());
      $('form').hidden = detached;
      const active = session && session.room === room && session.relay === relay ? sites : [];
      const key = JSON.stringify(active);
      if (listKey !== key) {
        listKey = key;
        $('sites').replaceChildren(...active.map(origin => {
          const item = document.createElement('li');
          item.textContent = new URL(origin).host;
          return item;
        }));
        $('sites-empty').hidden = active.length > 0;
      }
      const allowedSites = lists[typedRoom()] ?? [];
      const nextKey = JSON.stringify(allowedSites);
      if (permissionKey !== nextKey) {
        permissionKey = nextKey;
        $('permissions').hidden = detached || !allowedSites.length;
        $('allowed').items = allowedSites;
        $('allowed').value = allowedSites[0] ?? '';
      }
      $('status').textContent = notice || (!detached && status.error) || (!detached && switching ? 'Switching rooms stops the current previews.' : detached ? `Room ${room}` : room ? '' : 'Choose a room to connect this tab.');
      $('offline').hidden = !!room;
    } catch (error) {
      if (revision === pendingRefresh) {
        hubOpen = false;
        indicator();
        say(error.message);
      }
    }
  }
  function action(request) {
    notice = '';
    return ask(request).then(render, error => say(error.message));
  }
  $('settings-button').addEventListener('click', () => view($('settings').hidden));
  $('form').addEventListener('submit', event => {
    event.preventDefault();
    if (!site || $('sync').disabled) return;
    const room = typedRoom(), relay = typedRelay();
    const permission = chrome.permissions.request({ origins: [permissionFor(site)] });
    action({ type: 'sync', tabId: tab.id, url: tab.url, room, relay });
    chrome.storage.local.set({ [LAST_KEY]: { room, relay } });
    permission.then(yes => yes ? render() : say('Site access was declined.'), error => say(error.message));
  });
  for (const id of ['room', 'relay']) $(id).addEventListener('input', () => { notice = ''; render(); });
  $('stop').addEventListener('click', () => action({ type: 'stop', tabId: tab.id }));
  $('stop-all').addEventListener('click', () => action({ type: 'stop' }));
  $('forget').addEventListener('click', () => action({ type: 'forget-site', room: typedRoom(), site: $('allowed').value }));
  $('controls').addEventListener('click', () => {
    const url = chrome.runtime.getURL(`controls.html?${new URLSearchParams({ room: typedRoom(), relay: typedRelay() })}`);
    chrome.windows.create({ url, type: 'popup', width: 480, height: 900 }).catch(() => chrome.tabs.create({ url }));
  });
  view(false);
  await render();
  setInterval(render, 1500);
}
start().catch(error => {
  $('token-status').textContent = `Could not open Token Sync: ${error.message}`;
});
