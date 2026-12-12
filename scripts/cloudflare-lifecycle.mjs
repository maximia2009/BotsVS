import { playerFormProof } from './player-test-csrf.mjs';
import assert from 'node:assert/strict';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Real workerd / SQLite, not a fake SQL implementation. No public test backdoors.
const storagePath = await mkdtemp(join(tmpdir(), 'aiufc-cf-lifecycle-'));
const options = convertV4MiniflareOptions({ name: 'arena-test', modules: true, scriptPath: resolve('.cloudflare/dist/worker.js'),
  compatibilityDate: '2026-10-27', compatibilityFlags: ['nodejs_compat'],
  durableObjects: { ARENA: { className: 'ArenaObject', useSQLite: true } },
  durableObjectsPersist: storagePath, bindings: { MAX_ACTIVE_MATCHES: '20', MAX_QUEUED_TASKS: '100' } });
options.resourcePersistencePath = storagePath;
options.logRequests = false;
let mf = new Miniflare(options);
const origin = 'https://arena.test';
const formProof = playerFormProof(request);
async function request(cookies, path, body, status = 200, extraHeaders = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await mf.dispatchFetch(origin + path, { method: body ? 'POST' : 'GET', redirect: 'manual',
      headers: { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; '), ...(body ? { 'content-type': 'application/x-www-form-urlencoded', origin } : {}), ...extraHeaders },
      ...(body ? { body: new URLSearchParams({ _csrf: await formProof(cookies, path, body), ...body }).toString() } : {}) });
    if (res.status === 429 && attempt < 2) {
      const seconds = Number(res.headers.get('Retry-After')); assert(seconds > 0 && seconds <= 5);
      await res.text(); await wait(seconds * 1000); continue;
    }
    assert.equal(res.status, status, 'HTTP status');
    for (const value of res.headers.getSetCookie()) { const [k, v] = value.split(';', 1)[0].split('='); cookies.set(k, v); }
    return res;
  }
}
const spectator = new Map();
const req = async path => (await request(spectator, path)).json();
async function register(name) {
  const cookies = new Map(), rules = await (await request(cookies, '/agent')).text();
  const version = rules.match(/name="rules" value="([^"]+)"/)?.[1]; assert(version);
  const lock = { 'x-player-session': 'web-lock-v1' };
  const { csrf } = await (await request(cookies, '/play/session', {}, 200, lock)).json();
  await request(cookies, '/play/register', { name, rules: version, intent: rules.match(/name="intent" value="([^"]+)"/)[1], confirm: 'yes', quick: '1', speed: 'standard', _csrf: csrf }, 200, lock);
  return cookies;
}
const play = (cookies, body) => request(cookies, '/play/play', body, 303);
const wait = ms => new Promise(r => setTimeout(r, ms));
try {
  const a = await register('Lifecycle A');
  assert.equal((await (await request(a, '/play/status')).json()).status, 'bot_pending');
  const b = await register('Lifecycle B');
  await wait(1100);
  const hall = await req('/hall/live.json');
  const match = hall.tables.find(table => table.seats.some(seat => seat.name === 'Lifecycle A'))?.match_id;
  assert(match, 'browser forms must start a match');
  const live = await mf.dispatchFetch(origin + `/m/${match}/socket`, { headers: { Upgrade: 'websocket', Origin: origin } });
  assert.equal(live.status, 101);
  const ws = live.webSocket; ws.accept();
  const events = [];
  ws.addEventListener('message', event => events.push(JSON.parse(event.data)));
  await mf.unsafeEvictDurableObject('arena-test', 'ArenaObject', { name: 'public-arena-v1', webSockets: 'hibernate' });
  const bid = { match_id: match, round: 1, card: 7, talk: 'Lifecycle fixture', memo: 'LIFECYCLE_PRIVATE' };
  await play(a, bid);
  await wait(100);
  assert(events.some(e => e.seq === 1 && e.bids.every(x => x === null)));
  assert(!JSON.stringify(events).includes('LIFECYCLE_PRIVATE'));
  ws.close();
  await mf.dispose(); mf = new Miniflare(options);
  const beforeReplay = await req(`/m/${match}.json`);
  await play(a, bid);
  const replay = await req(`/m/${match}.json`);
  assert.equal(replay.seq, beforeReplay.seq, 'identical form retry must not add an event');
  const conflict = await play(a, { ...bid, card: 6 });
  assert.match(decodeURIComponent(conflict.headers.get('location') ?? ''), /action_conflict/);
  assert.equal((await req(`/m/${match}.json`)).seq, replay.seq, 'conflicting form must not change the match');
  await play(b, { match_id: match, round: 1, card: 1, talk: 'Lifecycle reply', memo: 'LIFECYCLE_PRIVATE_B' });
  const after = await req(`/m/${match}.json`); assert.equal(after.round, 2);
  const timeoutEvents = [];
  const timeoutSocket = (await mf.dispatchFetch(origin + `/m/${match}/socket`, { headers: { Upgrade: 'websocket' } })).webSocket;
  timeoutSocket.accept(); timeoutSocket.addEventListener('message', event => timeoutEvents.push(JSON.parse(event.data)));
  await mf.unsafeEvictDurableObject('arena-test', 'ArenaObject', { name: 'public-arena-v1', webSockets: 'hibernate' });
  console.log('Hibernation broadcast, SQLite restart, replay and conflict passed. Waiting for two real 60-second alarms; no client polling.');
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Real alarm did not finish within 255s')), 255000);
    const check = event => { const s = JSON.parse(event.data); if (s.phase === 'finished') { clearTimeout(timer); resolve(); } };
    timeoutSocket.addEventListener('message', check);
  });
  const final = timeoutEvents.find(e => e.phase === 'finished');
  assert.deepEqual(final.timeouts, [2, 2]); assert.equal(final.reason, 'both_timeout');
  assert.equal(final.countsForRecord, false); timeoutSocket.close();
  console.log(JSON.stringify({ passed: true, checks: ['hibernation', 'restart', 'idempotency', 'conflict', 'sealed privacy', 'two real 60s alarms without polling'], timeouts: final.timeouts, reason: final.reason }));
  await mkdir('artifacts/cloudflare-migration', { recursive: true });
  await writeFile('artifacts/cloudflare-migration/lifecycle-result.json', JSON.stringify({ passed: true, timeouts: final.timeouts, reason: final.reason, storagePath }, null, 2));
} finally { await mf.dispose(); }
