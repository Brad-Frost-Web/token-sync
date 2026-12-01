// Load test for an audience room (#37): N phones and one display.
//
//   node tools/load-test.js --relay http://127.0.0.1:8788 --phones 1100 --seconds 20 [--rate 4] [--props 2]
//
// Creates a fresh room with the remote's allowlist, joins one display (as the
// extension does) and one presenter, then N quiet phones. Every phone drags
// for the whole run at the remote's own pace (4 sets a second), which is far
// worse than a real crowd. Reports how many phones got in, what the display
// received and how late, and whether a reset reached every phone.

import { AUDIENCE_ALLOW, REMOTE_PROPS } from '../packages/remote/src/remote.js';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);

  return i > -1 ? process.argv[i + 1] : fallback;
};
const relay = arg('relay', 'http://127.0.0.1:8788');
const phones = Number(arg('phones', 1100));
const seconds = Number(arg('seconds', 20));
const perSecond = Number(arg('rate', 4));
const propsPerSet = Number(arg('props', 2));
const room = arg('room', `load-${Date.now().toString(36)}`);
const socketUrl = `${relay.replace(/^http/, 'ws')}/rooms/${room}/socket`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const created = await fetch(`${relay}/rooms`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ room, allow: AUDIENCE_ALLOW }) });
if (created.status !== 201) throw new Error(`could not create room: ${created.status} ${await created.text()}`);
const { presenterKey } = await created.json();

function join({ key, quiet, onMsg = () => {}, onError = () => {} }) {
  return new Promise((resolve) => {
    const ws = new WebSocket(socketUrl);
    const timer = setTimeout(() => resolve(null), 15000);
    ws.addEventListener('open', () => ws.send(JSON.stringify({ kind: 'hello', ...(key ? { key } : {}), ...(quiet ? { quiet: true } : {}) })));
    ws.addEventListener('message', (event) => {
      const frame = JSON.parse(event.data);
      if (frame.kind === 'welcome') {
        clearTimeout(timer);
        resolve(ws);
      } else if (frame.kind === 'msg') onMsg(frame.msg);
      else if (frame.kind === 'error') onError(frame.error);
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

const latencies = [];
let displayFrames = 0;
let displayProps = 0;
const display = await join({
  onMsg: (msg) => {
    if (msg.op !== 'set') return;
    displayFrames += 1;
    displayProps += Object.keys(msg.props).length;
    latencies.push(Date.now() - msg.ts);
  },
});
const presenter = await join({ key: presenterKey });
if (!display || !presenter) throw new Error('display or presenter could not join');

let resets = 0;
let errors = 0;
const started = Date.now();
const crowd = [];
for (let i = 0; i < phones; i += 50) {
  const batch = await Promise.all(Array.from({ length: Math.min(50, phones - i) }, () => join({ quiet: true, onMsg: (m) => m.op === 'reset' && (resets += 1), onError: () => (errors += 1) })));
  crowd.push(...batch);
}
const joined = crowd.filter(Boolean);
console.log(`${joined.length} of ${phones} phones joined in ${Date.now() - started} ms`);

const colours = ['#c0392b', '#1b4dd8', '#2e7d32', '#6a1b9a', '#00796b', '#283593'];
const runUntil = Date.now() + seconds * 1000;
let sent = 0;
const loops = joined.map(async (ws, i) => {
  await sleep(Math.random() * 1000);
  while (Date.now() < runUntil) {
    // --props 82 is what Random in the theme customizer sends.
    const props = { [REMOTE_PROPS[0]]: colours[(i + sent) % colours.length], [REMOTE_PROPS[2]]: `${i % 24}px` };
    for (let k = 2; k < propsPerSet; k += 1) props[`--ed-theme-load-${k}`] = colours[(i + k + sent) % colours.length];
    ws.send(JSON.stringify({ kind: 'msg', msg: { v: 1, room, op: 'set', scope: '*', from: 'controller', props } }));
    sent += 1;
    await sleep(1000 / perSecond);
  }
});
await Promise.all(loops);
await sleep(500);
const sorted = [...latencies].sort((a, b) => a - b);
const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? NaN;
console.log(`phones sent ${sent} sets (${Math.round(sent / seconds)}/s); errors back to phones: ${errors}`);
console.log(`display got ${displayFrames} frames (${(displayFrames / seconds).toFixed(1)}/s), ${displayProps} props; latency p50 ${pct(50)} ms, p95 ${pct(95)} ms, max ${sorted.at(-1)} ms`);

presenter.send(JSON.stringify({ kind: 'msg', msg: { v: 1, room, op: 'reset', from: 'presenter' } }));
await sleep(3000);
console.log(`reset reached ${resets} of ${joined.length} phones`);
for (const ws of [...joined, display, presenter]) ws.close();
process.exit(0);
